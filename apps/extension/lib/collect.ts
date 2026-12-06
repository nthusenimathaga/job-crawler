// "Collect jobs from this list": jobs on sites the person is signed in to, which no crawler on a server can see. The
// service worker reads the list on their tab, then opens each job in a minimized window of their own browser, one at a
// time with a pause, reads it as "Save job from this tab" does, and sends the jobs to the api to be ranked. Lists kept
// as My sites are collected again every few hours while Chrome is open. Progress lives in storage, so the panel can
// show it and a service worker that was stopped picks it up again.
import { type CollectedJobsSaved, MAX_COLLECTED_BATCH, type PageJobRequest } from '@job-crawler/contracts';
import { pageJob, type RawPage } from './page-job';

/** Jobs read in one go: the rest of a long list waits for the next. */
export const MAX_PER_RUN = 50;
/** Addresses remembered as read, so a list collected again sends only what is new. */
const MAX_SEEN = 5_000;
/** How long a page gets to draw itself after loading, and again when it came out thin. */
const SETTLE_MS = 2_000;
const RETRY_MS = 3_000;
/** Between one job page and the next: slow enough that a site doesn't take it for a bot. */
const PAUSE_MS = 3_000;
/** A description this short is a page still drawing. */
const THIN_CHARS = 200;

export const RUN_KEY = 'collect.run';
export const SITES_KEY = 'collect.sites';
const SEEN_KEY = 'collect.seen';
const WINDOW_KEY = 'collect.window';

export type RunStatus = 'running' | 'done' | 'stopped' | 'signed_out' | 'limited';

export interface CollectRun {
  profileId: string;
  /** The list collected from: its address and the site's name. */
  list: { url: string; title: string; host: string };
  /** Job pages still to read. */
  queue: string[];
  total: number;
  read: number;
  added: number;
  failed: number;
  status: RunStatus;
  endedAt: string | null;
}

/** A list the person keeps: collected again on a schedule. */
export interface MySite {
  url: string;
  title: string;
  host: string;
  lastRun: string | null;
  lastAdded: number;
  /** The last visit found a sign-in page instead of the list. */
  signedOut: boolean;
}

/** What the injected reader brings back from a list page. */
export interface RawLinks {
  url: string;
  title: string;
  signIn: boolean;
  links: { href: string; text: string; furniture: boolean }[];
}

/**
 * Runs in the page (scripting.executeScript `func`), so it uses nothing from outside itself. Scrolls the page, and any
 * scrolling list in it, until no more links appear, then reads every link.
 */
export async function readLinks(rounds = 8): Promise<RawLinks> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const count = () => document.querySelectorAll('a[href]').length;
  const scrollers: Element[] = [document.scrollingElement ?? document.documentElement];
  for (const el of document.querySelectorAll('body *')) {
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 100) scrollers.push(el);
  }
  for (let round = 0; round < rounds; round++) {
    const before = count();
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    await sleep(1200);
    if (count() === before) break;
  }
  const furniture = 'nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"]';
  return {
    url: location.href,
    title: document.title,
    signIn: [...document.querySelectorAll('input[type="password"]')].some((el) => el.getClientRects().length > 0),
    links: [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].map((a) => ({
      href: a.href,
      text: (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      furniture: !!a.closest(furniture),
    })),
  };
}

const TRACKING =
  /^(utm_.*|ref|refid|trackingid|trk|trkinfo|ebp|position|pagenum|originalsubdomain|lipi|fbclid|gclid|source)$/i;

/** A job page's address without what only tracks the click, or null when it isn't a web page. */
export function cleanJobUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  return url.toString();
}

/** Path words a job's address is built from; any other part of the path stands for a name or an id. */
const PATH_WORDS =
  /^(jobs?|careers?|positions?|openings?|vacanc(y|ies)|view|apply|listings?|roles?|opportunit(y|ies)|explore|companies|company|posts?|o|en|details?)$/i;
const JOB_WORD = /^(jobs?|careers?|positions?|openings?|vacanc(y|ies)|listings?|roles?|opportunit(y|ies))$/i;

/** The shape of an address: its host, and its path with names and ids as stars. */
function shape(url: URL): { key: string; jobby: boolean } {
  const parts = url.pathname.split('/').filter(Boolean);
  const words = parts.map((part) => (PATH_WORDS.test(part) ? part.toLowerCase() : '*'));
  return { key: `${url.host}/${words.join('/')}`, jobby: parts.some((part) => JOB_WORD.test(part)) };
}

/**
 * The job links on a list: of the links outside the menus, the largest set that share an address shape with a job word
 * in it ("/jobs/view/*", "/companies/* /jobs/*"), each once. A list's items repeat a shape; a menu's links don't.
 */
export function pickJobLinks(raw: RawLinks): string[] {
  const page = cleanJobUrl(raw.url);
  const groups = new Map<string, string[]>();
  for (const link of raw.links) {
    if (link.furniture || link.text.length < 3) continue;
    const url = cleanJobUrl(link.href);
    if (!url || url === page) continue;
    const parsed = new URL(url);
    const { key, jobby } = shape(parsed);
    // A star after the job word: one job's page, not the list itself.
    if (!jobby || !key.endsWith('*')) continue;
    const group = groups.get(key) ?? [];
    if (!group.includes(url)) group.push(url);
    groups.set(key, group);
  }
  const best = [...groups.values()].sort((a, b) => b.length - a.length)[0] ?? [];
  return best.length >= 2 ? best : [];
}

export interface CollectDeps {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  /** Opens the address in the collector's minimized window, or moves its tab there → the tab. */
  show(url: string, windowId: number | null): Promise<{ windowId: number; tabId: number }>;
  closeWindow(windowId: number): Promise<void>;
  waitForLoad(tabId: number): Promise<void>;
  readLinks(tabId: number): Promise<RawLinks | null>;
  readJob(tabId: number): Promise<RawPage | null>;
  saveJobs(profileId: string, jobs: PageJobRequest[]): Promise<CollectedJobsSaved>;
  /** The profile jobs are ranked for: the active one. */
  activeProfile(): Promise<string | null>;
  notify(id: string, title: string, message: string): Promise<void>;
  /** Asked to look in again in a minute while a run is going, in case the service worker is stopped. */
  watch(on: boolean): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

const hostOf = (url: string) => new URL(url).host.replace(/^www\./, '');

export function createCollector(deps: CollectDeps) {
  let draining = false;

  const getRun = async () => (await deps.get<CollectRun>(RUN_KEY)) ?? null;
  const getSites = async () => (await deps.get<MySite[]>(SITES_KEY)) ?? [];

  async function unseen(urls: string[]) {
    const seen = (await deps.get<Record<string, number>>(SEEN_KEY)) ?? {};
    return urls.filter((url) => !(url in seen));
  }

  async function markSeen(url: string) {
    const seen = (await deps.get<Record<string, number>>(SEEN_KEY)) ?? {};
    seen[url] = deps.now().getTime();
    const entries = Object.entries(seen);
    const kept = entries.length > MAX_SEEN ? entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_SEEN) : entries;
    await deps.set(SEEN_KEY, Object.fromEntries(kept));
  }

  /** Puts new job pages in line: in the run going now, or a new one. → how many were new. */
  async function enqueue(profileId: string, list: CollectRun['list'], urls: string[]): Promise<number> {
    const run = await getRun();
    const fresh = (await unseen(urls)).filter((url) => !run?.queue.includes(url));
    const room = run?.status === 'running' ? MAX_PER_RUN - run.queue.length : MAX_PER_RUN;
    const taken = fresh.slice(0, Math.max(0, room));
    if (run?.status === 'running') {
      await deps.set(RUN_KEY, { ...run, queue: [...run.queue, ...taken], total: run.total + taken.length });
    } else if (taken.length) {
      const next: CollectRun = {
        profileId,
        list,
        queue: taken,
        total: taken.length,
        read: 0,
        added: 0,
        failed: 0,
        status: 'running',
        endedAt: null,
      };
      await deps.set(RUN_KEY, next);
    }
    return taken.length;
  }

  /** The job on the tab, given time to draw itself; null when there's none. */
  async function readJobOn(tabId: number) {
    await deps.waitForLoad(tabId);
    await deps.sleep(SETTLE_MS);
    let raw = await deps.readJob(tabId);
    let job = raw && !raw.signIn ? pageJob(raw) : null;
    if (raw && !raw.signIn && (!job || job.description.length < THIN_CHARS)) {
      await deps.sleep(RETRY_MS);
      raw = (await deps.readJob(tabId)) ?? raw;
      job = raw.signIn ? null : pageJob(raw);
    }
    return { job, signIn: !!raw?.signIn };
  }

  /** Reads the job pages in line, one at a time, sending them in batches. One drain at a time. */
  async function drain() {
    if (draining) return;
    draining = true;
    let windowId = (await deps.get<number>(WINDOW_KEY)) ?? null;
    let buffer: PageJobRequest[] = [];
    try {
      const flush = async (run: CollectRun) => {
        if (!buffer.length) return run;
        const sent = buffer;
        buffer = [];
        const result = await deps.saveJobs(run.profileId, sent);
        return {
          ...run,
          added: run.added + result.saved,
          status: result.limited ? 'limited' : run.status,
        } as CollectRun;
      };
      await deps.watch(true);
      for (;;) {
        let run = await getRun();
        if (!run || run.status !== 'running') break;
        const url = run.queue[0];
        if (!url) {
          run = await flush(run);
          await deps.set(RUN_KEY, {
            ...run,
            status: run.status === 'running' ? 'done' : run.status,
            endedAt: deps.now().toISOString(),
          });
          break;
        }
        const shown = await deps.show(url, windowId);
        windowId = shown.windowId;
        await deps.set(WINDOW_KEY, windowId);
        const { job, signIn } = await readJobOn(shown.tabId);
        // The person was signed out on the way: what is left waits until they sign in again.
        if (signIn) {
          run = await flush(run);
          await deps.set(RUN_KEY, { ...run, status: 'signed_out', endedAt: deps.now().toISOString() });
          await deps.notify(
            `collect-signed-out-${run.list.host}`,
            `Sign in to ${run.list.host}`,
            'Job Crawler stopped collecting jobs there: you’re signed out. Sign in, then collect again.',
          );
          break;
        }
        await markSeen(url);
        if (job) buffer.push(job);
        // Stopped from the panel while this page was read: what was read still counts.
        const now = (await getRun()) ?? run;
        run = {
          ...now,
          queue: now.queue.filter((queued) => queued !== url),
          read: now.read + 1,
          failed: now.failed + (job ? 0 : 1),
        };
        if (buffer.length >= MAX_COLLECTED_BATCH || run.status !== 'running') run = await flush(run);
        await deps.set(RUN_KEY, run);
        if (run.status === 'running' && run.queue.length) await deps.sleep(PAUSE_MS);
      }
    } catch {
      // Offline, or signed out of Job Crawler: the run stops where it got to, and can be started again.
      const run = await getRun();
      if (run?.status === 'running') {
        await deps.set(RUN_KEY, { ...run, status: 'stopped', endedAt: deps.now().toISOString() });
      }
    } finally {
      const run = await getRun();
      if (run && buffer.length) {
        const result = await deps.saveJobs(run.profileId, buffer).catch(() => null);
        if (result) await deps.set(RUN_KEY, { ...run, added: run.added + result.saved });
      }
      if (windowId !== null) await deps.closeWindow(windowId).catch(() => {});
      await deps.set(WINDOW_KEY, null);
      await deps.watch(false);
      draining = false;
    }
  }

  return {
    drain,

    /** The jobs on the list in this tab, put in line to be read. → how many, and whether the page was a sign-in. */
    async fromTab({ profileId, tabId }: { profileId: string; tabId: number }) {
      const raw = await deps.readLinks(tabId);
      if (!raw) return { found: 0, listed: 0, signIn: false, host: '' };
      const host = hostOf(raw.url);
      const links = pickJobLinks(raw);
      if (!links.length) return { found: 0, listed: 0, signIn: raw.signIn, host };
      const found = await enqueue(profileId, { url: raw.url, title: raw.title, host }, links);
      if (found) void drain().catch(() => {});
      return { found, listed: links.length, signIn: false, host };
    },

    async stop() {
      const run = await getRun();
      if (run?.status === 'running')
        await deps.set(RUN_KEY, { ...run, status: 'stopped', endedAt: deps.now().toISOString() });
    },

    /** Forgets the last run, once the person has seen how it went. */
    async clear() {
      const run = await getRun();
      if (run && run.status !== 'running') await deps.set(RUN_KEY, null);
    },

    sites: getSites,

    /** Keeps the list of the last run as one of My sites. */
    async keep(): Promise<MySite[]> {
      const run = await getRun();
      const sites = await getSites();
      if (!run || sites.some((site) => site.url === run.list.url)) return sites;
      const next = [
        ...sites,
        { ...run.list, lastRun: run.endedAt, lastAdded: run.added, signedOut: run.status === 'signed_out' },
      ];
      await deps.set(SITES_KEY, next);
      return next;
    },

    async removeSite(url: string): Promise<MySite[]> {
      const next = (await getSites()).filter((site) => site.url !== url);
      await deps.set(SITES_KEY, next);
      return next;
    },

    /** The schedule: each of My sites' lists read again, and its new jobs put in line. */
    async collectSites() {
      const sites = await getSites();
      const profileId = await deps.activeProfile();
      if (!sites.length || !profileId || draining) return;
      let windowId: number | null = null;
      const updated: MySite[] = [];
      try {
        for (const site of sites) {
          const shown = await deps.show(site.url, windowId);
          windowId = shown.windowId;
          await deps.waitForLoad(shown.tabId);
          await deps.sleep(SETTLE_MS);
          const raw = await deps.readLinks(shown.tabId);
          const links = raw ? pickJobLinks(raw) : [];
          const signedOut = !!raw?.signIn && !links.length;
          if (signedOut && !site.signedOut) {
            await deps.notify(
              `collect-signed-out-${site.host}`,
              `Sign in to ${site.host}`,
              'Job Crawler couldn’t collect jobs there: you’re signed out. Sign in, and it collects them next time.',
            );
          }
          const found = links.length
            ? await enqueue(profileId, { url: site.url, title: site.title, host: site.host }, links)
            : 0;
          updated.push({ ...site, signedOut, lastRun: deps.now().toISOString(), lastAdded: found });
        }
      } finally {
        if (windowId !== null) await deps.closeWindow(windowId).catch(() => {});
        // Sites removed while this ran stay removed.
        const now = await getSites();
        await deps.set(
          SITES_KEY,
          now.map((site) => updated.find((u) => u.url === site.url) ?? site),
        );
      }
      await drain();
    },
  };
}
