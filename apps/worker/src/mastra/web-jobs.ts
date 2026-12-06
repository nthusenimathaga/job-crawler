// Jobs from web search: Tavily finds pages, the web-job-reader agent picks out the job adverts among them and reads their
// details. A page already held is only marked as still listed, so each page is read by Claude once.
import { createHash } from 'node:crypto';
import type { NewJob } from '@job-crawler/contracts';
import { type Db, schema } from '@job-crawler/db';
import { PRIVATE_ROUTING, WEB_JOB_READER_INSTRUCTIONS, webJobReaderPrompt } from '@job-crawler/llm';
import { Agent } from '@mastra/core/agent';
import type { MastraModelConfig } from '@mastra/core/llm';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  eachLimited,
  type Fetched,
  normaliseWebJob,
  priorityQueries,
  reachable,
  searchTavily,
  tavilyQueries,
  tavilyShare,
  valid,
  type WebResult,
} from '../jobs/sources';

const { jobs } = schema;

/** Pages per call to Claude. */
const PAGES_PER_CALL = 8;
/** Calls to Claude at once. */
const CONCURRENCY = 5;
/** New pages read in one run, which bounds what a run can cost. The rest wait for the next run's searches. */
export const MAX_NEW_PAGES = 400;
/** Room for one short answer per page. */
const MAX_OUTPUT_TOKENS = 4_000;

export const createWebJobReader = (model: MastraModelConfig) =>
  new Agent({ id: 'web-job-reader', name: 'web-job-reader', instructions: WEB_JOB_READER_INSTRUCTIONS, model });
export type WebJobReader = ReturnType<typeof createWebJobReader>;

// No bounds in the schema: Claude's structured output refuses them.
export const WebJobReaderOutput = z.object({
  pages: z.array(
    z.object({
      number: z.number(),
      isJobAd: z.boolean(),
      title: z.string(),
      company: z.string(),
      location: z.string(),
      remote: z.boolean(),
      salaryMin: z.number(),
      salaryMax: z.number(),
    }),
  ),
});
type ReadPage = z.infer<typeof WebJobReaderOutput>['pages'][number];

/** The id a page is held under: its address, hashed to a fixed length. */
export const webJobId = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 32);

/** One call: what the reader makes of a batch of pages. Pages it skipped come back as not adverts. */
export async function readPages(reader: WebJobReader, pages: WebResult[]): Promise<(ReadPage | undefined)[]> {
  const result = await reader.generate([{ role: 'user', content: webJobReaderPrompt(pages) }], {
    ...PRIVATE_ROUTING,
    structuredOutput: { schema: WebJobReaderOutput },
    modelSettings: { maxOutputTokens: MAX_OUTPUT_TOKENS },
  });
  const byNumber = new Map(WebJobReaderOutput.parse(result.object).pages.map((page) => [page.number, page]));
  return pages.map((_, index) => byNumber.get(index));
}

export interface WebJobsDeps {
  db: Db;
  apiKey: string;
  reader: WebJobReader;
  terms: string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/**
 * The priority sites' searches, every run, then this run's share of the rest → the adverts among the pages not seen
 * before. The priority sites' pages come first, so the cap on new pages never leaves them out.
 */
export async function fetchWebJobs({
  db,
  apiKey,
  reader,
  terms,
  fetchImpl,
  now = () => new Date(),
}: WebJobsDeps): Promise<Fetched> {
  const first = await searchTavily(apiKey, priorityQueries(), fetchImpl);
  const rest = await searchTavily(apiKey, tavilyShare(tavilyQueries(terms), now()), fetchImpl);
  const seen = new Set(first.results.map((result) => result.url));
  const results = [...first.results, ...rest.results.filter((result) => !seen.has(result.url))];
  const failures = [...first.failures, ...rest.failures];
  if (results.length === 0) return { jobs: [], failures };

  // Pages held already: still listed, and not worth a second read.
  const ids = results.map((result) => webJobId(result.url));
  const held = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const rows = await db
      .update(jobs)
      .set({ lastSeenAt: sql`now()` })
      .where(and(eq(jobs.source, 'tavily'), inArray(jobs.externalId, batch)))
      .returning({ externalId: jobs.externalId });
    for (const row of rows) held.add(row.externalId);
  }
  // Pages the reader has seen and found to be no advert aren't held, so they are read again; the cap keeps that cheap.
  const fresh = results.filter((result) => !held.has(webJobId(result.url))).slice(0, MAX_NEW_PAGES);

  const batches: WebResult[][] = [];
  for (let i = 0; i < fresh.length; i += PAGES_PER_CALL) batches.push(fresh.slice(i, i + PAGES_PER_CALL));
  const found: NewJob[] = [];
  let failedCalls = 0;
  await eachLimited(batches, CONCURRENCY, async (batch) => {
    try {
      const read = await readPages(reader, batch);
      const candidates = batch.flatMap((page, index) => {
        const fields = read[index];
        return fields?.isJobAd ? [normaliseWebJob(page, fields, webJobId(page.url))] : [];
      });
      found.push(...valid(candidates).filter(reachable));
    } catch {
      // The pages' text is not repeated in the report: a failure says only how many calls failed.
      failedCalls++;
    }
  });
  if (failedCalls) failures.push(`web-job-reader: ${failedCalls} of ${batches.length} calls failed`);
  return { jobs: found, failures };
}
