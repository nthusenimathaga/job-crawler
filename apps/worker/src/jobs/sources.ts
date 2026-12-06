// The job sources: each fetches its listings and turns them into the shape of the `jobs` table. A source or a page that
// fails costs only itself. API keys travel in URLs and headers, so an error names the source and status, nothing more.
import { type NewJob as NewJobType, NewJob } from '@job-crawler/contracts';
import { htmlToText, isInSouthAfrica, saysRemote } from '@job-crawler/core';
import { z } from 'zod';

/** Covers reading the answer too: a big board with its ads is many megabytes. */
const TIMEOUT_MS = 120_000;
/** Requests at once to one source. */
const CONCURRENCY = 3;

export interface Fetched {
  jobs: NewJobType[];
  /** Which pages failed: "adzuna: HTTP 429". */
  failures: string[];
}

export interface Board {
  platform: 'greenhouse' | 'lever' | 'ashby';
  slug: string;
  company: string;
}

export interface SourceOptions {
  /** JSearch through RapidAPI. Off without it. */
  jsearchKey?: string;
  /** Off without both. */
  adzuna?: { appId: string; appKey: string };
  boards?: Board[];
  /** Tavily web search. Off without it, or without Claude to read the pages it finds. */
  tavilyKey?: string;
  /** What to search JSearch, Adzuna and Tavily for: they have no "everything" call. */
  terms?: string[];
  fetchImpl?: typeof fetch;
}

/** Runs `work` on each item, a few at a time. */
export async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

async function getJson(
  fetchImpl: typeof fetch,
  label: string,
  url: string,
  headers?: Record<string, string>,
  body?: unknown,
) {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error(`${label}: unreachable`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${label}: HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new Error(`${label}: unreadable answer`);
  }
}

/** What passes the schema: a listing with no title, or a link that isn't a web address, is left out. */
export function valid(candidates: unknown[]): NewJobType[] {
  return candidates.flatMap((candidate) => {
    const job = NewJob.safeParse(candidate);
    return job.success ? [job.data] : [];
  });
}

/** Fetches one page per item, keeping what arrives. */
async function collect<T>(items: T[], fetchPage: (item: T) => Promise<unknown[]>): Promise<Fetched> {
  const result: Fetched = { jobs: [], failures: [] };
  await eachLimited(items, CONCURRENCY, async (item) => {
    try {
      result.jobs.push(...valid(await fetchPage(item)));
    } catch (err) {
      result.failures.push((err as Error).message);
    }
  });
  return result;
}

const dropEmpty = (parts: (string | null | undefined)[]) => parts.map((p) => p?.trim()).filter(Boolean);
const wholeRand = (value: number | null | undefined) => (value && value > 0 ? Math.round(value) : null);
const fromMs = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

// --- JSearch ---

// search-v2: the same job fields as the old /search (which now answers 404), under data.jobs.
const JSearchJobFields = z.looseObject({
  job_id: z.string(),
  job_title: z.string().nullish(),
  employer_name: z.string().nullish(),
  job_description: z.string().nullish(),
  job_apply_link: z.string().nullish(),
  job_google_link: z.string().nullish(),
  job_location: z.string().nullish(),
  job_city: z.string().nullish(),
  job_state: z.string().nullish(),
  job_country: z.string().nullish(),
  job_is_remote: z.boolean().nullish(),
  job_min_salary: z.number().nullish(),
  job_max_salary: z.number().nullish(),
  job_salary_currency: z.string().nullish(),
  job_salary_period: z.string().nullish(),
  job_posted_at_datetime_utc: z.string().nullish(),
});
const JSearchPage = z.object({
  data: z.object({ jobs: z.array(JSearchJobFields).default([]) }).default({ jobs: [] }),
});
type JSearchJob = z.infer<typeof JSearchJobFields>;

/** Rand a year, as `jobs` holds it. Only what can be turned into that honestly. */
function jsearchSalary(job: JSearchJob, value: number | null | undefined) {
  if (job.job_salary_currency && job.job_salary_currency.toUpperCase() !== 'ZAR') return null;
  const perYear = { YEAR: 1, MONTH: 12 }[job.job_salary_period?.toUpperCase() ?? ''];
  return perYear && value ? wholeRand(value * perYear) : null;
}

export function normaliseJSearch(job: JSearchJob): unknown {
  return {
    source: 'jsearch',
    externalId: job.job_id,
    url: job.job_google_link ?? job.job_apply_link,
    applyUrl: job.job_apply_link,
    title: job.job_title?.trim(),
    company: job.employer_name?.trim(),
    location: job.job_location?.trim() || dropEmpty([job.job_city, job.job_state, job.job_country]).join(', '),
    remote: job.job_is_remote ?? false,
    salaryMin: jsearchSalary(job, job.job_min_salary),
    salaryMax: jsearchSalary(job, job.job_max_salary),
    description: htmlToText(job.job_description ?? ''),
    postedAt: job.job_posted_at_datetime_utc ?? null,
  };
}

export function fetchJSearch(apiKey: string, terms: string[], fetchImpl: typeof fetch = fetch): Promise<Fetched> {
  return collect(terms, async (term) => {
    const url = new URL('https://jsearch.p.rapidapi.com/search-v2');
    url.search = new URLSearchParams({
      query: `${term} in South Africa`,
      country: 'za',
      page: '1',
      num_pages: '1',
      date_posted: 'week',
    }).toString();
    const body = await getJson(fetchImpl, 'jsearch', url.toString(), {
      'x-rapidapi-key': apiKey,
      'x-rapidapi-host': 'jsearch.p.rapidapi.com',
    });
    return JSearchPage.parse(body).data.jobs.map(normaliseJSearch);
  });
}

// --- Adzuna ---

const AdzunaPage = z.object({
  results: z
    .array(
      z.looseObject({
        id: z.union([z.string(), z.number()]),
        title: z.string().nullish(),
        description: z.string().nullish(),
        redirect_url: z.string().nullish(),
        created: z.string().nullish(),
        company: z.object({ display_name: z.string().nullish() }).nullish(),
        location: z.object({ display_name: z.string().nullish() }).nullish(),
        salary_min: z.number().nullish(),
        salary_max: z.number().nullish(),
        // "1" when the figure is Adzuna's own estimate, not the employer's.
        salary_is_predicted: z.union([z.string(), z.number()]).nullish(),
      }),
    )
    .default([]),
});
type AdzunaJob = z.infer<typeof AdzunaPage>['results'][number];

export function normaliseAdzuna(job: AdzunaJob): unknown {
  const stated = String(job.salary_is_predicted ?? '0') !== '1';
  return {
    source: 'adzuna',
    externalId: String(job.id),
    url: job.redirect_url,
    applyUrl: job.redirect_url,
    title: htmlToText(job.title ?? ''),
    company: job.company?.display_name?.trim(),
    location: job.location?.display_name?.trim() ?? '',
    remote: saysRemote(`${job.title ?? ''} ${job.location?.display_name ?? ''}`),
    salaryMin: stated ? wholeRand(job.salary_min) : null,
    salaryMax: stated ? wholeRand(job.salary_max) : null,
    description: htmlToText(job.description ?? ''),
    postedAt: job.created ?? null,
  };
}

export function fetchAdzuna(
  { appId, appKey }: { appId: string; appKey: string },
  terms: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Fetched> {
  return collect(terms, async (term) => {
    const url = new URL('https://api.adzuna.com/v1/api/jobs/za/search/1');
    url.search = new URLSearchParams({
      app_id: appId,
      app_key: appKey,
      what: term,
      results_per_page: '50',
      max_days_old: '7',
      sort_by: 'date',
      'content-type': 'application/json',
    }).toString();
    const body = await getJson(fetchImpl, 'adzuna', url.toString());
    return AdzunaPage.parse(body).results.map(normaliseAdzuna);
  });
}

// --- Company boards ---

const GreenhouseBoard = z.object({
  jobs: z.array(
    z.looseObject({
      id: z.union([z.string(), z.number()]),
      title: z.string().nullish(),
      absolute_url: z.string().nullish(),
      company_name: z.string().nullish(),
      location: z.object({ name: z.string().nullish() }).nullish(),
      content: z.string().nullish(),
      first_published: z.string().nullish(),
      updated_at: z.string().nullish(),
    }),
  ),
});
type GreenhouseJob = z.infer<typeof GreenhouseBoard>['jobs'][number];

export function normaliseGreenhouse(job: GreenhouseJob, board: Board): unknown {
  const location = job.location?.name?.trim() ?? '';
  return {
    source: 'greenhouse',
    externalId: `${board.slug}:${job.id}`,
    url: job.absolute_url,
    applyUrl: job.absolute_url,
    title: job.title?.trim(),
    company: board.company,
    location,
    remote: saysRemote(location),
    salaryMin: null,
    salaryMax: null,
    description: htmlToText(job.content ?? ''),
    postedAt: job.first_published ?? job.updated_at ?? null,
  };
}

const LeverBoard = z.array(
  z.looseObject({
    id: z.string(),
    text: z.string().nullish(),
    hostedUrl: z.string().nullish(),
    applyUrl: z.string().nullish(),
    createdAt: z.number().nullish(),
    workplaceType: z.string().nullish(),
    descriptionPlain: z.string().nullish(),
    additionalPlain: z.string().nullish(),
    lists: z.array(z.object({ text: z.string().nullish(), content: z.string().nullish() })).nullish(),
    categories: z.object({ location: z.string().nullish(), allLocations: z.array(z.string()).nullish() }).nullish(),
  }),
);
type LeverJob = z.infer<typeof LeverBoard>[number];

export function normaliseLever(job: LeverJob, board: Board): unknown {
  const places = job.categories?.allLocations?.length ? job.categories.allLocations : [job.categories?.location];
  const location = dropEmpty(places).join('; ');
  const lists = (job.lists ?? []).map((list) => `${list.text ?? ''}\n${htmlToText(list.content ?? '')}`);
  return {
    source: 'lever',
    externalId: `${board.slug}:${job.id}`,
    url: job.hostedUrl,
    applyUrl: job.applyUrl ?? job.hostedUrl,
    title: job.text?.trim(),
    company: board.company,
    location,
    remote: job.workplaceType === 'remote' || saysRemote(location),
    salaryMin: null,
    salaryMax: null,
    description: dropEmpty([job.descriptionPlain, ...lists, job.additionalPlain]).join('\n'),
    postedAt: fromMs(job.createdAt),
  };
}

const AshbyBoard = z.object({
  jobs: z.array(
    z.looseObject({
      id: z.string(),
      title: z.string().nullish(),
      location: z.string().nullish(),
      secondaryLocations: z.array(z.object({ location: z.string().nullish() })).nullish(),
      address: z.object({ postalAddress: z.object({ addressCountry: z.string().nullish() }).nullish() }).nullish(),
      isRemote: z.boolean().nullish(),
      workplaceType: z.string().nullish(),
      isListed: z.boolean().nullish(),
      jobUrl: z.string().nullish(),
      applyUrl: z.string().nullish(),
      descriptionPlain: z.string().nullish(),
      publishedAt: z.string().nullish(),
    }),
  ),
});
type AshbyJob = z.infer<typeof AshbyBoard>['jobs'][number];

export function normaliseAshby(job: AshbyJob, board: Board): unknown {
  const named = dropEmpty([job.location, ...(job.secondaryLocations ?? []).map((l) => l.location)]).join('; ');
  // "Remote" alone says nothing, but the country on the posting can: PostHog's say "US | EU".
  const country = job.address?.postalAddress?.addressCountry?.trim();
  const location = named.toLowerCase() === 'remote' && country ? `${named}, ${country}` : named;
  return {
    source: 'ashby',
    externalId: `${board.slug}:${job.id}`,
    url: job.jobUrl,
    applyUrl: job.applyUrl ?? job.jobUrl,
    title: job.title?.trim(),
    company: board.company,
    location,
    // isRemote is also true on many jobs tied to an office. workplaceType, when given, is the one to trust.
    remote: job.workplaceType ? job.workplaceType.toLowerCase() === 'remote' : (job.isRemote ?? saysRemote(location)),
    salaryMin: null,
    salaryMax: null,
    description: job.descriptionPlain?.trim() ?? '',
    postedAt: job.publishedAt ?? null,
  };
}

/**
 * Remote jobs, and jobs in South Africa. A company's offices elsewhere are no use to this product's users and cost a
 * vector each, and most jobs on a global company's board are there.
 */
export const reachable = (job: NewJobType) => job.remote || isInSouthAfrica(job.location);

async function boardPage(fetchImpl: typeof fetch, board: Board): Promise<unknown[]> {
  const { platform, slug } = board;
  const label = `${platform}/${slug}`;
  if (platform === 'greenhouse') {
    const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
    return GreenhouseBoard.parse(await getJson(fetchImpl, label, url)).jobs.map((j) => normaliseGreenhouse(j, board));
  }
  if (platform === 'lever') {
    const url = `https://api.lever.co/v0/postings/${slug}?mode=json`;
    return LeverBoard.parse(await getJson(fetchImpl, label, url)).map((j) => normaliseLever(j, board));
  }
  const url = `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
  return AshbyBoard.parse(await getJson(fetchImpl, label, url))
    .jobs.filter((j) => j.isListed !== false)
    .map((j) => normaliseAshby(j, board));
}

export async function fetchBoards(boards: Board[], fetchImpl: typeof fetch = fetch): Promise<Fetched> {
  const result = await collect(boards, async (board) => {
    try {
      return await boardPage(fetchImpl, board);
    } catch (err) {
      // A board that changed shape: the same as one that's down, and a ZodError's message would quote the listing.
      throw err instanceof z.ZodError ? new Error(`${board.platform}/${board.slug}: unexpected shape`) : err;
    }
  });
  return { jobs: result.jobs.filter(reachable), failures: result.failures };
}

// --- Tavily (web search) ---

/** Where to search: the whole country, then the big cities, as each search brings back at most 20 pages. */
export const TAVILY_PLACES = ['South Africa', 'Johannesburg', 'Cape Town', 'Durban', 'Pretoria'];
/**
 * Sites whose pages are mostly one advert each. An open search mostly finds the job boards' lists ("25+ Bookkeeping
 * Jobs in Johannesburg"), which hold no single job; on 2026-12-01 a search kept to these found 4 to 11 adverts in 20.
 * PNet, Careers24 and CareerJunction stay out, as the plan doesn't take from them.
 */
export const ADVERT_SITES = [
  'za.talent.com',
  'myjobmag.co.za',
  'jobmail.co.za',
  'executiveplacements.com',
  'jobvine.co.za',
  'jobs.accaglobal.com',
  'myworkdayjobs.com',
  'successfactors.com',
  'successfactors.eu',
  'zohorecruit.com',
  'smartrecruiters.com',
  'bamboohr.com',
  'recruitee.com',
  'jobs.lever.co',
  'greenhouse.io',
  'ashbyhq.com',
];

/**
 * Sites the person asked to come first: remote and AI-work boards. They are searched on every run, before the rest, and
 * their pages are read first. Each is searched for the work it lists, anywhere: the reader keeps the remote jobs and
 * any in South Africa. Somewhere.com lists no jobs of its own today, so its searches may find none.
 */
export const PRIORITY_SITES: { site: string; queries: string[] }[] = [
  {
    site: 'himalayas.app',
    queries: ['remote jobs open to South Africa', 'remote AI jobs', 'remote software engineer jobs'],
  },
  { site: 'workingnomads.com', queries: ['remote artificial intelligence jobs', 'remote software developer jobs'] },
  { site: 'wellfound.com', queries: ['remote jobs', 'remote AI engineer jobs'] },
  { site: 'turing.com', queries: ['remote developer jobs', 'AI training jobs'] },
  { site: 'alignerr.com', queries: ['AI training jobs', 'AI tutor jobs'] },
  // Mercor turns away automated visits, so only the job pages the search engine already holds can be found.
  { site: 'work.mercor.com', queries: ['remote AI jobs', 'AI expert jobs'] },
  { site: 'somewhere.com', queries: ['remote jobs South Africa'] },
];

/** One search: the words, the sites it keeps to, if any, and whether it looks beyond South Africa. */
export interface TavilyQuery {
  query: string;
  sites?: string[];
  /** Pages from anywhere, not only South African ones: the remote boards are mostly abroad. */
  anywhere?: boolean;
}

/** Every priority site's searches, on its site alone. */
export const priorityQueries = (sites = PRIORITY_SITES): TavilyQuery[] =>
  sites.flatMap(({ site, queries }) => queries.map((query) => ({ query, sites: [site], anywhere: true })));
/** Of the page's text, what the reader is shown: enough to tell an advert from a list, and to read its details. */
const PAGE_TEXT_CHARS = 2_500;
/** Of the page's text, what is kept as the job's description. */
const DESCRIPTION_CHARS = 8_000;

/** A page that answered a search: not yet known to be a job advert. */
export interface WebResult {
  url: string;
  title: string;
  /** What the reader is shown. */
  text: string;
  /** What is kept as the description, if it turns out to be an advert. */
  description: string;
  postedAt: string | null;
}

const TavilyAnswer = z.object({
  results: z
    .array(
      z.looseObject({
        url: z.string(),
        title: z.string().nullish(),
        content: z.string().nullish(),
        raw_content: z.string().nullish(),
        published_date: z.string().nullish(),
      }),
    )
    .default([]),
});

/**
 * Every search, in a fixed order: for each term, the advert sites in each place, then the whole web for adverts that
 * give a closing date, which finds employers' own careers pages.
 */
export function tavilyQueries(terms: string[], places: string[] = TAVILY_PLACES): TavilyQuery[] {
  return terms.flatMap((term) => [
    ...places.map((place) => ({ query: `${term} ${place}`, sites: ADVERT_SITES })),
    { query: `${term} vacancy South Africa "closing date" apply` },
  ]);
}

/**
 * The share of the searches one run makes. Ingestion runs four times a day; each run takes the next quarter, so every
 * search is made once a day for a quarter of the credits.
 */
export function tavilyShare<T>(queries: T[], now: Date, parts = 4): T[] {
  const part = Math.floor(now.getTime() / ((24 * 3_600_000) / parts)) % parts;
  return queries.filter((_, index) => index % parts === part);
}

/** The address without what only tracks the click: the same advert reached from two searches is one. */
export function canonicalUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|ref$|source$)/i.test(key)) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

const tidyText = (text: string) =>
  text
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();

const dateOrNull = (value: string | null | undefined) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Searches the web for recent South African job adverts. Pages answering several searches come back once. */
export async function searchTavily(
  apiKey: string,
  queries: TavilyQuery[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ results: WebResult[]; failures: string[] }> {
  const found = new Map<string, WebResult>();
  const failures: string[] = [];
  await eachLimited(queries, CONCURRENCY, async ({ query, sites, anywhere }) => {
    try {
      const body = await getJson(
        fetchImpl,
        'tavily',
        'https://api.tavily.com/search',
        { authorization: `Bearer ${apiKey}` },
        {
          query,
          topic: 'general',
          search_depth: 'basic',
          max_results: 20,
          // No time_range: most adverts carry no date Tavily can read, and a week's limit left 6 pages of 60. The reader
          // leaves out closed adverts, and ranking leaves out old ones.
          ...(anywhere ? {} : { country: 'south africa' }),
          include_raw_content: 'text',
          include_published_date: true,
          ...(sites ? { include_domains: sites } : {}),
        },
      );
      for (const result of TavilyAnswer.parse(body).results) {
        const url = canonicalUrl(result.url);
        if (!url || found.has(url)) continue;
        const page = tidyText(result.raw_content || result.content || '');
        found.set(url, {
          url,
          title: tidyText(result.title ?? ''),
          text: page.slice(0, PAGE_TEXT_CHARS),
          description: page.slice(0, DESCRIPTION_CHARS),
          postedAt: dateOrNull(result.published_date),
        });
      }
    } catch (err) {
      failures.push(err instanceof z.ZodError ? 'tavily: unexpected shape' : (err as Error).message);
    }
  });
  return { results: [...found.values()], failures };
}

/** What the reader says of one page. */
export interface WebJobFields {
  isJobAd: boolean;
  title: string;
  company: string;
  location: string;
  remote: boolean;
  salaryMin: number;
  salaryMax: number;
}

/** A page the reader took for an advert, in the shape of the `jobs` table. */
export function normaliseWebJob(result: WebResult, fields: WebJobFields, externalId: string): unknown {
  const location = fields.location.trim();
  return {
    source: 'tavily',
    externalId,
    url: result.url,
    applyUrl: result.url,
    title: fields.title.trim(),
    company: fields.company.trim(),
    location,
    remote: fields.remote || saysRemote(location),
    salaryMin: wholeRand(fields.salaryMin),
    salaryMax: wholeRand(fields.salaryMax),
    description: result.description,
    postedAt: result.postedAt,
  };
}
