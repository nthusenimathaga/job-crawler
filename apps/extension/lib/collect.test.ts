import { describe, expect, it, vi } from 'vitest';
import {
  cleanJobUrl,
  type CollectDeps,
  type CollectRun,
  createCollector,
  MAX_PER_RUN,
  pickJobLinks,
  type RawLinks,
  RUN_KEY,
  SITES_KEY,
} from './collect';
import type { PageJobRequest } from '@job-crawler/contracts';
import type { RawPage } from './page-job';

const link = (href: string, text = 'Senior Data Analyst', furniture = false) => ({ href, text, furniture });

describe('cleanJobUrl', () => {
  it('drops what only tracks the click, and keeps what names the job', () => {
    expect(
      cleanJobUrl('https://www.linkedin.com/jobs/view/4012345678/?refId=abc&trackingId=x%3D&trk=flagship#top'),
    ).toBe('https://www.linkedin.com/jobs/view/4012345678/');
    expect(cleanJobUrl('https://boards.example.com/job?id=42&utm_source=mail')).toBe(
      'https://boards.example.com/job?id=42',
    );
  });

  it('is null for what is not a web page', () => {
    expect(cleanJobUrl('mailto:jobs@example.com')).toBeNull();
    expect(cleanJobUrl('javascript:void(0)')).toBeNull();
    expect(cleanJobUrl('not a url')).toBeNull();
  });
});

describe('pickJobLinks', () => {
  it('finds the jobs on a LinkedIn-like list and leaves the menus out', () => {
    const raw: RawLinks = {
      url: 'https://www.linkedin.com/jobs/search/?keywords=data',
      title: 'Jobs',
      signIn: false,
      links: [
        link('https://www.linkedin.com/jobs/', 'Jobs', true),
        link('https://www.linkedin.com/feed/', 'Home', true),
        link('https://www.linkedin.com/jobs/view/1111/?trk=a', 'Data Analyst'),
        link('https://www.linkedin.com/jobs/view/2222/?trk=b', 'Data Engineer'),
        link('https://www.linkedin.com/jobs/view/2222/?trk=c', 'Data Engineer'),
        link('https://www.linkedin.com/jobs/view/3333/', 'BI Developer'),
        link('https://www.linkedin.com/company/acme/', 'Acme'),
        link('https://www.linkedin.com/jobs/search/?keywords=data&start=25', 'Next'),
      ],
    };
    expect(pickJobLinks(raw)).toEqual([
      'https://www.linkedin.com/jobs/view/1111/',
      'https://www.linkedin.com/jobs/view/2222/',
      'https://www.linkedin.com/jobs/view/3333/',
    ]);
  });

  it('finds jobs whose addresses carry names (Himalayas-like)', () => {
    const raw: RawLinks = {
      url: 'https://himalayas.app/jobs/countries/south-africa',
      title: 'Remote jobs',
      signIn: false,
      links: [
        link('https://himalayas.app/companies/acme/jobs/data-analyst', 'Data Analyst'),
        link('https://himalayas.app/companies/globex/jobs/ml-engineer', 'ML Engineer'),
        link('https://himalayas.app/companies/acme', 'Acme'),
        link('https://himalayas.app/companies/globex', 'Globex'),
        link('https://himalayas.app/jobs/countries/kenya', 'Kenya'),
      ],
    };
    expect(pickJobLinks(raw)).toEqual([
      'https://himalayas.app/companies/acme/jobs/data-analyst',
      'https://himalayas.app/companies/globex/jobs/ml-engineer',
    ]);
  });

  it('is empty on a page with no list of jobs', () => {
    const raw: RawLinks = {
      url: 'https://example.com/',
      title: 'Home',
      signIn: true,
      links: [link('https://example.com/careers/one', 'One job'), link('https://example.com/about', 'About us')],
    };
    expect(pickJobLinks(raw)).toEqual([]);
  });
});

const posting = (title: string): RawPage => ({
  url: `https://jobs.example.com/jobs/${title}`,
  title,
  heading: title,
  siteName: 'Example',
  ldJson: [
    JSON.stringify({
      '@type': 'JobPosting',
      title,
      hiringOrganization: { name: 'Acme' },
      description: `<p>${'Analyse data and report on it to the business every week. '.repeat(6)}</p>`,
    }),
  ],
  text: '',
});

const list = (count: number, host = 'jobs.example.com'): RawLinks => ({
  url: `https://${host}/jobs`,
  title: 'Jobs',
  signIn: false,
  links: Array.from({ length: count }, (_, i) => link(`https://${host}/jobs/${i + 1}`, `Job number ${i + 1}`)),
});

/** A collector on fake storage and tabs: each address shows the page `pages` gives for it. */
function setup(pages: (url: string) => RawPage | null, over: Partial<CollectDeps> = {}) {
  const store = new Map<string, unknown>();
  let shownUrl = '';
  const saved: string[][] = [];
  const deps: CollectDeps = {
    get: async <T>(key: string) => store.get(key) as T | undefined,
    set: async (key, value) => void store.set(key, value),
    show: async (url, windowId) => {
      shownUrl = url;
      return { windowId: windowId ?? 7, tabId: 9 };
    },
    closeWindow: vi.fn(async () => {}),
    waitForLoad: async () => {},
    readLinks: async () => list(3),
    readJob: async () => pages(shownUrl),
    saveJobs: vi.fn(async (_profileId: string, jobs: PageJobRequest[]) => {
      saved.push(jobs.map((job) => job.title));
      return { saved: jobs.length, limited: false };
    }),
    activeProfile: async () => 'profile-1',
    notify: vi.fn(async () => {}),
    watch: vi.fn(async () => {}),
    sleep: async () => {},
    now: () => new Date('2026-12-06T10:00:00Z'),
    ...over,
  };
  const collector = createCollector(deps);
  const run = () => store.get(RUN_KEY) as CollectRun | null;
  // fromTab starts the reading without waiting: wait for it here.
  const collect = async () => {
    const found = await collector.fromTab({ profileId: 'profile-1', tabId: 1 });
    await collector.drain();
    await vi.waitFor(() => expect(deps.watch).toHaveBeenLastCalledWith(false));
    return found;
  };
  return { store, deps, collector, run, saved, collect };
}

describe('the collector', () => {
  it('reads each job on the list and sends them to be ranked', async () => {
    const { run, saved, collect, deps } = setup((url) => posting(url.split('/').pop()!));
    expect(await collect()).toEqual({ found: 3, listed: 3, signIn: false, host: 'jobs.example.com' });
    expect(saved).toEqual([['1', '2', '3']]);
    expect(run()).toMatchObject({ status: 'done', read: 3, added: 3, failed: 0, queue: [] });
    expect(deps.closeWindow).toHaveBeenCalledWith(7);
  });

  it('sends in batches of ten, and takes no more than a run’s share', async () => {
    const { run, saved, collect } = setup((url) => posting(url.split('/').pop()!), {
      readLinks: async () => list(MAX_PER_RUN + 10),
    });
    expect((await collect()).found).toBe(MAX_PER_RUN);
    expect(saved.map((batch) => batch.length)).toEqual([10, 10, 10, 10, 10]);
    expect(run()).toMatchObject({ status: 'done', added: MAX_PER_RUN });
  });

  it('skips the jobs it has read before', async () => {
    const { collector, collect, saved } = setup((url) => posting(url.split('/').pop()!));
    await collect();
    await collector.clear();
    expect(await collect()).toEqual({ found: 0, listed: 3, signIn: false, host: 'jobs.example.com' });
    expect(saved).toHaveLength(1);
  });

  it('counts pages without a job as read, and sends the rest', async () => {
    const { run, saved, collect } = setup((url) => (url.endsWith('/2') ? null : posting(url.split('/').pop()!)));
    await collect();
    expect(saved).toEqual([['1', '3']]);
    expect(run()).toMatchObject({ status: 'done', read: 3, added: 2, failed: 1 });
  });

  it('stops on a sign-in page, keeps what it read, and says so', async () => {
    const { run, saved, collect, deps } = setup((url) =>
      url.endsWith('/2') ? { ...posting('2'), signIn: true } : posting(url.split('/').pop()!),
    );
    await collect();
    expect(saved).toEqual([['1']]);
    expect(run()).toMatchObject({
      status: 'signed_out',
      read: 1,
      added: 1,
      queue: ['https://jobs.example.com/jobs/2', 'https://jobs.example.com/jobs/3'],
    });
    expect(deps.notify).toHaveBeenCalledWith(
      'collect-signed-out-jobs.example.com',
      'Sign in to jobs.example.com',
      expect.any(String),
    );
  });

  it('stops at the day’s share', async () => {
    const { run, collect } = setup((url) => posting(url.split('/').pop()!), {
      readLinks: async () => list(15),
      saveJobs: async () => ({ saved: 4, limited: true }),
    });
    await collect();
    expect(run()).toMatchObject({ status: 'limited', read: 10, added: 4 });
  });

  it('stops when asked, and sends what it read', async () => {
    const made = setup((url) => posting(url.split('/').pop()!), {
      // Stopped from the panel while the first page was read.
      waitForLoad: async () => {
        if (made.run()?.read === 0) await made.collector.stop();
      },
    });
    await made.collect();
    expect(made.saved).toEqual([['1']]);
    expect(made.run()).toMatchObject({ status: 'stopped', read: 1, added: 1 });
  });

  it('marks the run stopped when the api can’t be reached', async () => {
    const { run, collect } = setup((url) => posting(url.split('/').pop()!), {
      saveJobs: async () => {
        throw new Error('offline');
      },
    });
    await collect();
    expect(run()).toMatchObject({ status: 'stopped', added: 0 });
  });

  it('keeps a list as one of My sites, collects it again on the schedule, and says when it is signed out', async () => {
    let signedIn = true;
    const { store, collector, collect, deps } = setup((url) => posting(url.split('/').pop()!), {
      readLinks: async () => (signedIn ? list(3) : { ...list(0), signIn: true }),
    });
    await collect();
    await collector.keep();
    expect(store.get(SITES_KEY)).toEqual([
      expect.objectContaining({ url: 'https://jobs.example.com/jobs', host: 'jobs.example.com', lastAdded: 3 }),
    ]);

    signedIn = false;
    await collector.collectSites();
    await collector.collectSites();
    expect(store.get(SITES_KEY)).toEqual([expect.objectContaining({ signedOut: true, lastAdded: 0 })]);
    // Once, not every time.
    expect(deps.notify).toHaveBeenCalledTimes(1);

    expect(await collector.removeSite('https://jobs.example.com/jobs')).toEqual([]);
  });
});
