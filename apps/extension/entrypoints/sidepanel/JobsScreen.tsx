import { JOB_LIST_FILTERS, type JobList, type JobSummary, type Profile, type Settings } from '@job-crawler/contracts';
import { type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { ask } from '@/lib/ask';
import { jobPlace, joined, postedAgo, sourceLabel } from '@/lib/job-display';
import { pageJob, type RawPage, readPage } from '@/lib/page-job';
import { JobDetailScreen } from './JobDetailScreen';
import { CollectCard } from './Collect';
import {
  AppHeader,
  CollectIcon,
  Notice,
  type Problem,
  ProblemLine,
  SavePageIcon,
  SearchIcon,
  TrashIcon,
} from './parts';
import { ANY_SITE } from './SettingsScreen';

type Filter = (typeof JOB_LIST_FILTERS)[number];

const PAGE_SIZE = 50;
const FILTER_LABELS: Record<Filter, string> = { all: 'All', high: 'High fit', saved: 'Saved' };
const NOTHING_HERE: Record<Filter, { title: string; body: string }> = {
  all: { title: 'No jobs yet', body: 'Your jobs show here once they’ve been ranked, which happens within a day.' },
  high: { title: 'No high-fit jobs yet', body: 'Jobs scoring 70 or more show here.' },
  saved: { title: 'No saved jobs yet', body: 'Open a job and save it to keep it here.' },
};

interface JobsScreenProps {
  profile: Profile;
  /** The account row and navigation, at the foot of the list. */
  footer: ReactNode;
  onSignedOut(): void;
}

/** The ranked list, best fit first, and the job open on top of it. The list stays mounted so it keeps its place. */
export function JobsScreen({ profile, footer, onSignedOut }: JobsScreenProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [list, setList] = useState<JobList | undefined>(undefined);
  const [loading, setLoading] = useState<'page' | 'more' | null>('page');
  const [error, setError] = useState('');
  const [openJobId, setOpenJobId] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [note, setNote] = useState<Problem>('');
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  /** The job just removed, for Undo. */
  const [removed, setRemoved] = useState<JobSummary | null>(null);

  // Only the answer to the latest request counts: an older one is for a tab no longer showing.
  const latest = useRef(0);
  const scroller = useRef<HTMLElement>(null);
  const scrollTop = useRef(0);
  const opener = useRef<HTMLElement | null>(null);

  const load = useCallback(
    (chosen: Filter, offset = 0) => {
      const request = ++latest.current;
      return ask('jobs.list', { profileId: profile.id, filter: chosen, limit: PAGE_SIZE, offset }).then((reply) => {
        if (request !== latest.current) return;
        setLoading(null);
        if (reply.ok) {
          setError('');
          setList((shown) => {
            if (!offset || !shown) return reply.data;
            // A ranking between two pages can move a job onto the next one.
            const have = new Set(shown.jobs.map((job) => job.id));
            return {
              counts: reply.data.counts,
              jobs: [...shown.jobs, ...reply.data.jobs.filter((job) => !have.has(job.id))],
            };
          });
        } else if (reply.code === 'signed_out') onSignedOut();
        else setError(reply.message);
      });
    },
    [profile.id, onSignedOut],
  );

  useEffect(() => {
    void load('all');
  }, [load]);

  useEffect(() => {
    void ask('settings.get').then((reply) => reply.ok && setSettings(reply.data));
  }, []);

  /** A search now, whatever the schedule in Settings: scores arrive once the worker has run. */
  async function search() {
    setNote('');
    setRemoved(null);
    setSearching(true);
    const reply = await ask('jobs.rank', { profileId: profile.id });
    setSearching(false);
    if (reply.ok) setNote('Searching. New matches show here in a few minutes.');
    else if (reply.code === 'signed_out') onSignedOut();
    else setNote(reply);
  }

  /** Takes a job off this profile's list ("not for me", so ranking learns from it too), with Undo. */
  async function remove(job: JobSummary) {
    setNote('');
    setRemoved(null);
    const reply = await ask('jobs.setFeedback', { profileId: profile.id, jobId: job.id, action: 'not_for_me' });
    if (!reply.ok) {
      if (reply.code === 'signed_out') onSignedOut();
      else setNote(reply.message);
      return;
    }
    setList(
      (shown) =>
        shown && {
          counts: {
            all: shown.counts.all - 1,
            high: shown.counts.high - (job.tier === 'High' ? 1 : 0),
            saved: shown.counts.saved - (job.saved ? 1 : 0),
          },
          jobs: shown.jobs.filter((other) => other.id !== job.id),
        },
    );
    setRemoved(job);
  }

  /** Puts the removed job back as it was: saved, or neither. */
  async function undo() {
    if (!removed) return;
    const job = removed;
    setRemoved(null);
    const reply = await ask('jobs.setFeedback', {
      profileId: profile.id,
      jobId: job.id,
      action: job.saved ? 'saved' : null,
    });
    if (reply.ok) reload(filter);
    else if (reply.code === 'signed_out') onSignedOut();
    else setNote(reply.message);
  }

  /** "Pages I visit": reads the job on this window's tab and saves it, for the worker to score. */
  async function saveFromTab() {
    setNote('Reading the page…');
    setRemoved(null);
    setBusy(true);
    try {
      const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
      if (!(await browser.permissions.contains(ANY_SITE)) && !(await browser.permissions.request(ANY_SITE))) {
        setNote('Job Crawler can only save jobs from your tabs once you allow it to read them.');
        return;
      }
      if (tab?.id === undefined || !tab.url || !/^https?:/.test(tab.url)) {
        setNote('Open a job ad in this window first.');
        return;
      }
      const [result] = await browser.scripting
        .executeScript({ target: { tabId: tab.id }, func: readPage })
        .catch(() => []);
      const job = result?.result ? pageJob(result.result as RawPage) : null;
      if (!job) {
        setNote('There’s no job ad on that page that Job Crawler can read.');
        return;
      }
      const reply = await ask('jobs.fromPage', { profileId: profile.id, job });
      if (reply.ok) setNote(`Saved “${job.title}”. It’s scored in a minute or two, then shows under Saved.`);
      else if (reply.code === 'signed_out') onSignedOut();
      else setNote(reply);
    } finally {
      setBusy(false);
    }
  }

  /** Signed-in lists: the service worker reads the job links on this tab, then opens each job in the background. */
  async function collectFromTab() {
    setNote('Reading the list…');
    setRemoved(null);
    setBusy(true);
    try {
      const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
      if (!(await browser.permissions.contains(ANY_SITE)) && !(await browser.permissions.request(ANY_SITE))) {
        setNote('Job Crawler can only collect jobs from your tabs once you allow it to read them.');
        return;
      }
      if (tab?.id === undefined || !tab.url || !/^https?:/.test(tab.url)) {
        setNote('Open a list of jobs in this window first.');
        return;
      }
      const reply = await ask('collect.fromTab', { profileId: profile.id, tabId: tab.id });
      if (!reply.ok) {
        if (reply.code === 'signed_out') onSignedOut();
        else setNote(reply);
      } else if (reply.data.found) setNote('');
      else if (reply.data.signIn) setNote(`Sign in on ${reply.data.host} first, then collect again.`);
      else if (reply.data.listed) setNote('Job Crawler has already collected every job on this list.');
      else setNote('Job Crawler can’t find a list of jobs on that page.');
    } finally {
      setBusy(false);
    }
  }

  function reload(chosen: Filter) {
    setRemoved(null);
    setFilter(chosen);
    setLoading('page');
    setError('');
    void load(chosen);
  }

  function showMore() {
    setLoading('more');
    void load(filter, list?.jobs.length ?? 0);
  }

  function open(jobId: string, event: MouseEvent<HTMLElement>) {
    opener.current = event.currentTarget;
    scrollTop.current = scroller.current?.scrollTop ?? 0;
    setOpenJobId(jobId);
  }

  function close(changed: boolean) {
    setOpenJobId(null);
    // Saved and not-for-me change the counts and can take the job off this list.
    if (changed) reload(filter);
  }

  useLayoutEffect(() => {
    if (openJobId || !scroller.current) return;
    scroller.current.scrollTop = scrollTop.current;
    opener.current?.focus({ preventScroll: true });
  }, [openJobId]);

  const jobs = list?.jobs ?? [];
  const counts = list?.counts;
  const total = counts?.[filter] ?? 0;

  return (
    <>
      <div className="screen" hidden={openJobId !== null}>
        <AppHeader>
          <span className="profile-chip">{profile.name}</span>
        </AppHeader>
        <div className="filters">
          <div className="filter-row">
            {/* Best fit first. Pressing the filter already chosen loads the list again. */}
            <div className="segments" role="group" aria-label="Show">
              {JOB_LIST_FILTERS.map((id) => (
                <button key={id} className="segment" aria-pressed={filter === id} onClick={() => reload(id)}>
                  {FILTER_LABELS[id]}
                  {counts && <span className="count"> {counts[id]}</span>}
                </button>
              ))}
            </div>
            {settings?.sources.pages && (
              <button
                className="tool-button"
                aria-label="Save job from this tab"
                data-tip="Save the job on this tab"
                disabled={busy}
                onClick={() => void saveFromTab()}
              >
                <SavePageIcon />
              </button>
            )}
            {settings?.sources.pages && (
              <button
                className="tool-button"
                aria-label="Collect jobs from this list"
                data-tip="Collect every job on the list on this tab"
                disabled={busy}
                onClick={() => void collectFromTab()}
              >
                <CollectIcon />
              </button>
            )}
            <button
              className="tool-button"
              aria-label="Search now"
              data-tip="Search for new jobs now"
              disabled={searching}
              onClick={() => void search()}
            >
              <SearchIcon size={16} />
            </button>
          </div>
          <ProblemLine problem={note} className="small muted" />
          <CollectCard />
          {removed && (
            <p className="removed" role="status">
              <span className="removed-text">Removed “{removed.title}”</span>
              <button className="quiet" onClick={() => void undo()}>
                Undo
              </button>
            </p>
          )}
        </div>
        <main className="content" ref={scroller}>
          {loading === 'page' ? (
            <Notice>Loading jobs…</Notice>
          ) : error && !jobs.length ? (
            <Notice action={{ label: 'Try again', run: () => reload(filter) }}>{error}</Notice>
          ) : !jobs.length ? (
            <Notice title={NOTHING_HERE[filter].title}>{NOTHING_HERE[filter].body}</Notice>
          ) : (
            <>
              <ul className="job-list">
                {jobs.map((job) => (
                  <li key={job.id} className="job-item">
                    <JobCard job={job} onOpen={(event) => open(job.id, event)} />
                    <button
                      className="card-remove"
                      aria-label={`Remove ${job.title} from my jobs`}
                      onClick={() => void remove(job)}
                    >
                      <TrashIcon />
                    </button>
                  </li>
                ))}
              </ul>
              {error && <p role="status">{error}</p>}
              {jobs.length < total && (
                <button className="secondary" disabled={loading === 'more'} onClick={showMore}>
                  {loading === 'more' ? 'Loading…' : 'Show more'}
                </button>
              )}
            </>
          )}
        </main>
        {footer}
      </div>
      {openJobId && (
        <JobDetailScreen profileId={profile.id} jobId={openJobId} onBack={close} onSignedOut={onSignedOut} />
      )}
    </>
  );
}

function JobCard({ job, onOpen }: { job: JobSummary; onOpen(event: MouseEvent<HTMLElement>): void }) {
  return (
    <button className="job-card" onClick={onOpen}>
      <span className="score-box" data-tier={job.tier}>
        <span className="score-number">{job.score}</span>
        <span className="score-tier">{job.tier}</span>
      </span>
      <span className="job-text">
        <span className="job-title">{job.title}</span>
        <span className="job-where">{joined(job.company, jobPlace(job.location, job.remote))}</span>
        {job.reason && <span className="job-reason">{job.reason}</span>}
        <span className="job-meta">
          <span className="source">{sourceLabel(job.source)}</span>
          <span className="posted">{postedAgo(job.postedAt)}</span>
        </span>
      </span>
    </button>
  );
}
