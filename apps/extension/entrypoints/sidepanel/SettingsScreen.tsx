// Sources and settings from docs/Job Crawler Extension UI.html: which sources fill the jobs list, when jobs are searched,
// when to notify, how old a job may be, and the account, with Delete my data. Each change is saved as it is made.
import {
  ALERT_SCORES,
  type Billing,
  JOB_AGE_DAYS,
  type SearchSchedule,
  type Settings,
  type SettingsSources,
  type SettingsUpdate,
} from '@job-crawler/contracts';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import { ask } from '@/lib/ask';
import { MySites } from './Collect';
import { Notice } from './parts';
import { PlanSection } from './PlanSection';

const SOURCES: { id: keyof SettingsSources; name: string; note: string }[] = [
  { id: 'jsearch', name: 'JSearch', note: 'LinkedIn, Indeed, Glassdoor & more' },
  { id: 'adzuna', name: 'Adzuna', note: 'Jobs with salary data' },
  { id: 'boards', name: 'Company career boards', note: 'Greenhouse, Lever, Ashby' },
  { id: 'web', name: 'Web search', note: 'Job ads from across the web, via Tavily' },
  { id: 'pages', name: 'Pages I visit', note: 'Save jobs from any tab' },
];
const SEARCHES: Record<SearchSchedule, string> = {
  morning: 'Every morning',
  twice: 'Twice a day',
  manual: 'Only when I ask',
};
/** Saving a job from any tab needs to read that tab: Chrome asks once, when the switch is turned on. */
export const ANY_SITE = { origins: ['https://*/*', 'http://*/*'] };

interface SettingsScreenProps {
  email: string;
  footer: ReactNode;
  /** Opened from an Upgrade link: the plan is brought into view. */
  toPlan?: boolean;
  onSignOut(): void;
  onSignedOut(): void;
}

export function SettingsScreen({ email, footer, toPlan = false, onSignOut, onSignedOut }: SettingsScreenProps) {
  const [settings, setSettings] = useState<Settings | undefined>(undefined);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState<'no' | 'asking' | 'busy'>('no');
  const [billing, setBilling] = useState<Billing | undefined>(undefined);

  const load = useCallback(
    () =>
      ask('settings.get').then((reply) => {
        if (reply.ok) {
          setError('');
          setSettings(reply.data);
        } else if (reply.code === 'signed_out') onSignedOut();
        else setError(reply.message);
      }),
    [onSignedOut],
  );

  const loadBilling = useCallback(
    () =>
      ask('billing.get').then((reply) => {
        if (reply.ok) setBilling(reply.data);
        else if (reply.code === 'signed_out') onSignedOut();
      }),
    [onSignedOut],
  );

  useEffect(() => {
    void load();
    void loadBilling();
  }, [load, loadBilling]);

  async function change(update: SettingsUpdate) {
    setSettings((shown) => shown && { ...shown, ...update, sources: { ...shown.sources, ...update.sources } });
    const reply = await ask('settings.update', update);
    if (reply.ok) {
      setError('');
      setSettings(reply.data);
    } else if (reply.code === 'signed_out') onSignedOut();
    else {
      setError(reply.message);
      void load();
    }
  }

  async function toggle(id: keyof SettingsSources, on: boolean) {
    // The click is what lets Chrome ask, so the permission comes before anything else.
    if (id === 'pages' && on && !(await browser.permissions.request(ANY_SITE).catch(() => false))) {
      setError('Job Crawler can only save jobs from your tabs once you allow it to read them.');
      return;
    }
    await change({ sources: { [id]: on } });
  }

  async function deleteEverything() {
    setDeleting('busy');
    const reply = await ask('account.delete');
    if (reply.ok || reply.code === 'signed_out') onSignedOut();
    else {
      setDeleting('asking');
      setError(reply.message);
    }
  }

  return (
    <div className="screen">
      <header className="bar">
        <h1 className="screen-title">Settings</h1>
      </header>
      <main className="content">
        {error && <p role="status">{error}</p>}
        {!settings ? (
          error ? (
            <Notice action={{ label: 'Try again', run: () => void load() }}>{error}</Notice>
          ) : (
            <Notice>Loading…</Notice>
          )
        ) : (
          <>
            <section className="panel settings" aria-labelledby="sources-title">
              <h3 id="sources-title">Job sources</h3>
              {SOURCES.map((source) => {
                const on = settings.sources[source.id];
                return (
                  <div className="setting" key={source.id}>
                    <div className="setting-text">
                      <span className="setting-name">{source.name}</span>
                      <span className="muted small">{source.note}</span>
                    </div>
                    <button
                      className="switch"
                      role="switch"
                      aria-checked={on}
                      aria-label={`${source.name} source`}
                      onClick={() => void toggle(source.id, !on)}
                    >
                      <span className="knob" />
                    </button>
                  </div>
                );
              })}
            </section>

            {settings.sources.pages && <MySites />}

            <section className="panel settings" aria-labelledby="search-title">
              <h3 id="search-title">Search &amp; alerts</h3>
              <label className="setting">
                <span>Search automatically</span>
                <select
                  value={settings.search}
                  onChange={(e) => void change({ search: e.target.value as SearchSchedule })}
                >
                  {Object.entries(SEARCHES).map(([value, label]) =>
                    // Twice a day is the unlimited plan's.
                    value === 'twice' && billing?.plan !== 'unlimited' ? (
                      <option key={value} value={value} disabled>
                        {label} (Unlimited)
                      </option>
                    ) : (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ),
                  )}
                </select>
              </label>
              <label className="setting">
                <span>Notify me when a job scores over</span>
                <select
                  value={settings.alertScore ?? 'never'}
                  onChange={(e) =>
                    void change({
                      alertScore:
                        e.target.value === 'never' ? null : (Number(e.target.value) as Settings['alertScore']),
                    })
                  }
                >
                  {ALERT_SCORES.map((score) => (
                    <option key={score} value={score}>
                      {score}
                    </option>
                  ))}
                  <option value="never">Never</option>
                </select>
              </label>
              <label className="setting">
                <span>Hide jobs older than</span>
                <select
                  value={settings.maxJobAgeDays}
                  onChange={(e) => void change({ maxJobAgeDays: Number(e.target.value) as Settings['maxJobAgeDays'] })}
                >
                  {JOB_AGE_DAYS.map((days) => (
                    <option key={days} value={days}>
                      {days} days
                    </option>
                  ))}
                </select>
              </label>
            </section>
          </>
        )}

        {billing && (
          <PlanSection
            billing={billing}
            onBilling={setBilling}
            spotlight={toPlan}
            reload={() => void loadBilling()}
            onSignedOut={onSignedOut}
          />
        )}

        <section className="panel settings" aria-labelledby="account-title">
          <h3 id="account-title">Account</h3>
          <p className="muted small account-line">Signed in with Google · {email}</p>
          {deleting === 'no' ? (
            <div className="row">
              <button className="secondary account-button" onClick={onSignOut}>
                Sign out
              </button>
              <button className="secondary account-button delete-data" onClick={() => setDeleting('asking')}>
                Delete my data
              </button>
            </div>
          ) : (
            <div className="confirm-delete" role="alert">
              <p>
                This deletes your account: profiles, CVs, job scores, saved answers, cover letters and your tracker, and
                cancels your subscription if you have one. It can’t be undone.
              </p>
              <div className="row">
                <button className="secondary account-button" onClick={() => setDeleting('no')}>
                  Keep my data
                </button>
                <button className="danger account-button" disabled={deleting === 'busy'} onClick={deleteEverything}>
                  {deleting === 'busy' ? 'Deleting…' : 'Delete everything'}
                </button>
              </div>
            </div>
          )}
        </section>
      </main>
      {footer}
    </div>
  );
}
