// "Collect jobs from this list" in the panel: how the collection on the jobs screen is going, and My sites in Settings.
// The service worker does the collecting (lib/collect.ts); the panel reads its progress from storage as it changes.
import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import { ask } from '@/lib/ask';
import { type CollectRun, type MySite, RUN_KEY, SITES_KEY } from '@/lib/collect';

/** A value in the extension's storage, kept up to date as the service worker changes it. */
function useStored<T>(key: string): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    void browser.storage.local.get(key).then((stored) => setValue((stored[key] as T | undefined) ?? null));
    const changed = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area === 'local' && key in changes) setValue((changes[key]!.newValue as T | undefined) ?? null);
    };
    browser.storage.onChanged.addListener(changed);
    return () => browser.storage.onChanged.removeListener(changed);
  }, [key]);
  return value;
}

/** The collection going now, or the last one's report until the person closes it. */
export function CollectCard() {
  const run = useStored<CollectRun>(RUN_KEY);
  const sites = useStored<MySite[]>(SITES_KEY) ?? [];
  const [kept, setKept] = useState(false);
  if (!run) return null;
  const { host } = run.list;
  const isKept = kept || sites.some((site) => site.url === run.list.url);
  const added = `${run.added} job${run.added === 1 ? '' : 's'}`;

  if (run.status === 'running') {
    return (
      <section className="collect" role="status" aria-label="Collecting jobs">
        <div className="collect-line">
          <span>
            Collecting from <strong>{host}</strong> · {run.read} of {run.total} read · {added} added
          </span>
          <button className="quiet" onClick={() => void ask('collect.stop')}>
            Stop
          </button>
        </div>
        <div className="progress-track" aria-hidden="true">
          <span
            className="progress-bar"
            style={{ width: `${Math.round((run.read / Math.max(1, run.total)) * 100)}%` }}
          />
        </div>
      </section>
    );
  }

  const report = {
    done: `Added ${added} from ${host}. They’re ranked in a few minutes, then show in your list.`,
    stopped: `Stopped. Added ${added} from ${host}.`,
    signed_out: `${host} signed you out, so collecting stopped after ${added}. Sign in there, then collect again.`,
    limited: `Added ${added}. That’s today’s share of collected jobs: the rest can wait for tomorrow.`,
  }[run.status];
  return (
    <section className="collect" role="status" aria-label="Collected jobs">
      <p className="collect-line">
        <span>{report}</span>
        <button className="quiet" aria-label="Close" onClick={() => void ask('collect.clear')}>
          ✕
        </button>
      </p>
      {!isKept && run.status !== 'signed_out' && (
        <button
          className="secondary"
          onClick={() => {
            setKept(true);
            void ask('collect.keep');
          }}
        >
          Collect from this list every 6 hours
        </button>
      )}
      {isKept && <p className="small muted">This list is in My sites, in Settings.</p>}
    </section>
  );
}

/** Settings: the lists collected again every few hours, while Chrome is open. */
export function MySites() {
  const sites = useStored<MySite[]>(SITES_KEY) ?? [];
  return (
    <section className="panel settings" aria-labelledby="sites-title">
      <h3 id="sites-title">My sites</h3>
      {sites.length === 0 ? (
        <p className="muted small">
          Lists on sites you’re signed in to. Open one, press Collect jobs from this list on Jobs, and keep it here to
          collect from it every 6 hours while Chrome is open.
        </p>
      ) : (
        sites.map((site) => (
          <div className="setting" key={site.url}>
            <div className="setting-text">
              <span className="setting-name">{site.host}</span>
              <span className="muted small">
                {site.signedOut
                  ? 'Signed out: sign in there to keep collecting'
                  : site.lastRun
                    ? `Last time: ${site.lastAdded} new`
                    : 'Not collected yet'}
              </span>
            </div>
            <button
              className="quiet"
              aria-label={`Remove ${site.host}`}
              onClick={() => void ask('collect.removeSite', { url: site.url })}
            >
              Remove
            </button>
          </div>
        ))
      )}
    </section>
  );
}
