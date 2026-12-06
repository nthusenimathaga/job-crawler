// The autofill assistant from docs/Job Crawler Extension UI.html: the form found and how much of it is filled, each
// field's state, and the question the workflow is waiting on. The person reviews and presses Submit on the page.
// Where the form asks for a cover letter, a card writes one for the job to review and edit first (the mockup has no
// such card). Once the person has submitted on the page, "I submitted" adds the application to the tracker.
// An application is often several pages, sites and tabs deep: the panel follows the flow to each new page and tab and
// reads it again, and the page guide says what each page is and offers to press the way on (never Submit).
import {
  type FormBuilder,
  type FormField,
  hasAnswerGap,
  MAX_COVER_LETTER_CHARS,
  type PageGuide,
  type PageKind,
} from '@job-crawler/contracts';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { ask } from '@/lib/ask';
import { type AutofillView, editable, type FormView, progress, type RowStatus } from '@/lib/autofill';
import type { PageChanged } from '@/lib/page';
import { BackIcon, isLimit, Notice, type Problem, ProblemLine, problemText, SearchIcon } from './parts';
import { ANY_SITE } from './SettingsScreen';

const BUILDERS: Record<FormBuilder, string> = {
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  workday: 'Workday',
  ashby: 'Ashby',
  successfactors: 'SuccessFactors',
  pnet: 'PNet',
  careers24: 'Careers24',
  generic: 'Application',
};
const STATUS: Record<RowStatus, string> = {
  filled: 'Filled',
  ai: 'AI draft · review',
  needs_you: 'Needs you',
  left: 'Left for you',
};
/** Up to this many options show as buttons; more, as a list. */
const MAX_BUTTONS = 6;
/** After the panel presses a button that doesn't load a new page (a pop-up closing), the page is read again. */
const AFTER_ACT_MS = 1500;
const KINDS: Record<PageKind, string> = {
  application: 'Application form',
  job_ad: 'Job ad',
  sign_in: 'Sign in first',
  create_account: 'Account needed',
  gate: 'Something in the way',
  profile: 'Site profile',
  assessment: 'Test or interview',
  review: 'Last check',
  done: 'Applied',
  other: 'Not the form yet',
};

export interface AutofillJob {
  id: string;
  title: string;
  company: string;
  applyUrl: string;
}

interface AutofillScreenProps {
  profileId: string;
  job: AutofillJob;
  /** The tab the job page opened in; the flow can move on to others. */
  tabId: number;
  onBack(): void;
  /** In the tracker now, applied for on this day. */
  onApplied?(appliedOn: string): void;
  onSignedOut(): void;
}

/**
 * Asks for a site, or for every site when the page's is unknown; Chrome shows its prompt only the first time. Needs the
 * click that called it.
 */
const allow = (origin: string | 'all') =>
  browser.permissions.request(origin === 'all' ? ANY_SITE : { origins: [`${origin}/*`] }).catch(() => false);

export function AutofillScreen({
  profileId,
  job,
  tabId: firstTab,
  onBack,
  onApplied,
  onSignedOut,
}: AutofillScreenProps) {
  const [view, setView] = useState<AutofillView | undefined>(undefined);
  const [error, setError] = useState<Problem>('');
  const [busy, setBusy] = useState(true);
  // One scan at a time; a page that moves on during one is scanned once it ends.
  const scanning = useRef(false);
  const again = useRef(false);
  // The tab the flow is on, and the site it was headed to when the panel opened it: for asking to be allowed there.
  const tab = useRef(firstTab);
  const headedTo = useRef<string | null>(null);
  const trail = useRef<number[]>([]);
  // A page started loading in the tab since the last one finished.
  const navigating = useRef(false);
  const afterAct = useRef<ReturnType<typeof setTimeout>>(undefined);

  /**
   * The page's form, read and filled; null when a scan is already running. `queue`: the page has changed since that
   * scan began, so it runs again once it ends.
   */
  const read = useCallback(
    async (queue: boolean) => {
      if (scanning.current) {
        if (queue) again.current = true;
        return null;
      }
      scanning.current = true;
      let reply;
      do {
        again.current = false;
        reply = await ask('autofill.start', { profileId, jobId: job.id, tabId: tab.current });
      } while (again.current);
      scanning.current = false;
      return reply;
    },
    [profileId, job.id],
  );

  const scan = useCallback(
    (queue = false) =>
      read(queue).then((reply) => {
        if (!reply) return;
        setBusy(false);
        if (reply.ok) {
          setError('');
          setView(reply.data);
        } else if (reply.code === 'signed_out') onSignedOut();
        else setError(reply);
      }),
    [read, onSignedOut],
  );

  useEffect(() => {
    void scan();
  }, [scan]);

  /** The page in front is a new one: read it, once any scan running now ends. */
  const moved = useCallback(() => {
    clearTimeout(afterAct.current);
    setBusy(true);
    setView(undefined);
    void scan(true);
  }, [scan]);

  /** The flow went on to another tab: the panel goes with it. `host`: where the panel sent it, when it did. */
  const follow = useCallback(
    (tabId: number, host: string | null) => {
      if (tabId === tab.current) return;
      // The tab it came from, to go back to when this one closes.
      trail.current.push(tab.current);
      tab.current = tabId;
      headedTo.current = host;
      navigating.current = false;
      moved();
    },
    [moved],
  );

  useEffect(() => {
    // A form shown a page at a time (Workday), or a site drawn by scripts: the content script says the page moved on.
    const changed = (message: PageChanged, sender: { tab?: { id?: number } }) => {
      if (message?.type !== 'jobcrawler.page-changed' || sender.tab?.id !== tab.current) return false;
      moved();
      return false;
    };
    // A page loaded in the tab: the next step, a sign-in done, or a redirect to another site. A scan running now waits
    // for the load itself.
    const updated = (tabId: number, info: { status?: string }) => {
      if (tabId !== tab.current) return;
      if (info.status === 'loading') {
        navigating.current = true;
        clearTimeout(afterAct.current);
      } else if (info.status === 'complete' && navigating.current) {
        navigating.current = false;
        if (!scanning.current) moved();
      }
    };
    // "Apply" opened the application in a new tab. A pop-up window (a "Sign in with Google" one) is left alone: it closes
    // by itself, and the page behind it moves on.
    const created = async (opened: { id?: number; openerTabId?: number; windowId?: number }) => {
      if (opened.id === undefined || opened.openerTabId !== tab.current) return;
      const win = opened.windowId === undefined ? null : await browser.windows.get(opened.windowId).catch(() => null);
      if (win?.type === 'normal') follow(opened.id, null);
    };
    // The tab the flow was on closed (a sign-in tab, once done): back to the one it came from.
    const removed = (tabId: number) => {
      if (tabId !== tab.current) return;
      const back = trail.current.pop();
      if (back === undefined) return;
      tab.current = back;
      headedTo.current = null;
      navigating.current = false;
      moved();
    };
    browser.runtime.onMessage.addListener(changed);
    browser.tabs.onUpdated.addListener(updated);
    browser.tabs.onCreated.addListener(created);
    browser.tabs.onRemoved.addListener(removed);
    return () => {
      browser.runtime.onMessage.removeListener(changed);
      browser.tabs.onUpdated.removeListener(updated);
      browser.tabs.onCreated.removeListener(created);
      browser.tabs.onRemoved.removeListener(removed);
      clearTimeout(afterAct.current);
    };
  }, [moved, follow]);

  /**
   * Presses the guide's way on for the person. A link to another site asks to be allowed there first (the click lets
   * Chrome ask); the page opens either way.
   */
  async function goOn(frameId: number, next: NonNullable<PageGuide['next']>) {
    setError('');
    if (next.opensHost && !(await allow(`https://${next.opensHost}`))) {
      setError(`Job Crawler can only help on ${next.opensHost} once you allow it there.`);
    }
    setBusy(true);
    const reply = await ask('autofill.act', { tabId: tab.current, frameId, ref: next.ref });
    if (!reply.ok) {
      setBusy(false);
      if (reply.code === 'signed_out') onSignedOut();
      else setError(reply.message);
    } else if (!reply.data.done) {
      setBusy(false);
      setError('That button isn’t on the page any more. Scan again.');
    } else if (reply.data.tabId !== tab.current) follow(reply.data.tabId, next.opensHost);
    else {
      headedTo.current = next.opensHost ?? headedTo.current;
      // A new page loading reads itself; a pop-up closing doesn't load one.
      afterAct.current = setTimeout(() => {
        if (!scanning.current) moved();
      }, AFTER_ACT_MS);
    }
  }

  /** The site to ask for when the page can't be read: where the flow was headed, or the job's own; all when unknown. */
  const askFor = (): string | 'all' =>
    headedTo.current ? `https://${headedTo.current}` : tab.current === firstTab ? new URL(job.applyUrl).origin : 'all';

  async function scanAgain(origin?: string | 'all') {
    // The click is what lets Chrome ask, so the permission comes before anything else.
    if (origin && !(await allow(origin))) {
      setError('Job Crawler can only fill the form once you allow it on that site.');
      return;
    }
    setBusy(true);
    setError('');
    await scan();
  }

  /** Keeps the letter and puts it in the form; the panel's error line says what went wrong. */
  async function putLetter(form: FormView, text: string) {
    setBusy(true);
    setError('');
    const reply = await ask('autofill.cover', { view: form, jobId: job.id, text });
    setBusy(false);
    if (reply.ok) setView(reply.data);
    else if (reply.code === 'signed_out') onSignedOut();
    else setError(reply.message);
  }

  const [tracked, setTracked] = useState<'no' | 'saving' | 'yes'>('no');

  async function submitted() {
    setTracked('saving');
    setError('');
    const reply = await ask('applications.create', { jobId: job.id, profileId });
    if (reply.ok) {
      setTracked('yes');
      onApplied?.(reply.data.appliedAt);
    } else {
      setTracked('no');
      if (reply.code === 'signed_out') onSignedOut();
      else setError(reply.message);
    }
  }

  /** A draft answer to the question, or null when it couldn't be had: the error line says why. */
  async function suggest(question: string): Promise<string | null> {
    setError('');
    const reply = await ask('autofill.suggest', { profileId, jobId: job.id, question });
    if (reply.ok) return reply.data.answer;
    if (reply.code === 'signed_out') onSignedOut();
    else setError(reply.message);
    return null;
  }

  /** The person's answer to an open question, in its field. */
  async function put(form: FormView, fieldId: string, value: string, save: boolean) {
    setBusy(true);
    setError('');
    const reply = await ask('autofill.put', { view: form, fieldId, value, save });
    setBusy(false);
    if (reply.ok) setView(reply.data);
    else if (reply.code === 'signed_out') onSignedOut();
    else setError(reply.message);
  }

  async function answer(form: FormView, value: string, save: boolean) {
    setBusy(true);
    setError('');
    const reply = await ask('autofill.answer', { view: form, answer: value, save });
    setBusy(false);
    if (reply.ok) setView(reply.data);
    else if (reply.code === 'signed_out') onSignedOut();
    else setError(reply.message);
  }

  return (
    <div className="screen">
      <header className="bar autofill-bar">
        <button className="icon back" aria-label="Back to job" onClick={onBack}>
          <BackIcon />
        </button>
        <div className="autofill-title">
          <span className="autofill-job">Apply · {job.title}</span>
          <span className="muted small">{job.company} · on this tab</span>
        </div>
      </header>
      <main className="content detail">
        <ProblemLine problem={error} />
        {!view ? (
          error ? (
            !isLimit(error) && (
              <Notice action={{ label: 'Try again', run: () => void scan() }}>{problemText(error)}</Notice>
            )
          ) : (
            <Notice>Looking for the application form…</Notice>
          )
        ) : view.status === 'form' ? (
          <>
            {view.guide && (view.guide.next || view.guide.kind !== 'application') && (
              <GuideCard guide={view.guide} busy={busy} onNext={(next) => void goOn(view.frameId, next)} />
            )}
            <FormProgress
              view={view}
              busy={busy}
              onAnswer={(value, save) => void answer(view, value, save)}
              onPut={(fieldId, value, save) => void put(view, fieldId, value, save)}
              onSuggest={suggest}
              cover={
                view.rows.some((row) => row.cover) && (
                  <CoverLetterCard
                    profileId={profileId}
                    jobId={job.id}
                    busy={busy}
                    used={view.rows.some((row) => row.cover && row.status === 'filled')}
                    onUse={(text) => void putLetter(view, text)}
                    onSignedOut={onSignedOut}
                  />
                )
              }
            />
          </>
        ) : view.status === 'no_form' && view.guide && !view.embedded ? (
          <GuideCard
            guide={view.guide}
            busy={busy}
            onNext={(next) => void goOn(view.frameId, next)}
            onScan={() => void scanAgain()}
          />
        ) : (
          <NoForm view={view} busy={busy} askFor={askFor} onScan={scanAgain} />
        )}
      </main>
      <div className="detail-foot">
        {tracked === 'yes' ? (
          <p className="small center tracked" role="status">
            ✓ Added to your tracker
          </p>
        ) : (
          <button className="primary" disabled={tracked === 'saving'} onClick={() => void submitted()}>
            {tracked === 'saving' ? 'Adding…' : 'I submitted — add to tracker'}
          </button>
        )}
        <p className="small muted center">
          {view?.status === 'form' && (view.builder === 'workday' || view.builder === 'pnet' || view.guide?.next)
            ? 'Review each page, then continue on the page. Job Crawler fills the next one.'
            : 'Review, then submit on the page.'}
        </p>
      </div>
    </div>
  );
}

function FormProgress({
  view,
  busy,
  onAnswer,
  onPut,
  onSuggest,
  cover,
}: {
  view: FormView;
  busy: boolean;
  onAnswer(value: string, save: boolean): void;
  onPut(fieldId: string, value: string, save: boolean): void;
  onSuggest(question: string): Promise<string | null>;
  cover: ReactNode;
}) {
  const { done, total } = progress(view.rows);
  // The open question being answered or edited in the panel.
  const [editing, setEditing] = useState<string | null>(null);
  const open = view.rows.find((row) => row.fieldId === editing && editable(row));
  return (
    <>
      <section className="panel">
        <div className="found">
          <span className="found-label">✓ {BUILDERS[view.builder]} form found</span>
          <strong>
            {done} / {total} fields
          </strong>
        </div>
        <div className="progress-track" aria-hidden="true">
          <span className="progress-bar" style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} />
        </div>
      </section>

      <section className="panel rows" aria-label="Fields">
        {view.rows.length === 0 && <p className="small muted">Nothing to fill on this page.</p>}
        {view.rows.map((row) =>
          editable(row) ? (
            <button
              className="fill-row editable"
              key={row.fieldId}
              aria-expanded={editing === row.fieldId}
              onClick={() => setEditing(editing === row.fieldId ? null : row.fieldId)}
            >
              <span className="fill-label">{row.label}</span>
              <span className="fill-status" data-status={row.status}>
                {row.status === 'left' ? 'Answer' : (row.note ?? STATUS[row.status])}
                <span className="fill-edit" aria-hidden="true">
                  ›
                </span>
              </span>
            </button>
          ) : (
            <div className="fill-row" key={row.fieldId}>
              <span className="fill-label">{row.label}</span>
              <span className="fill-status" data-status={row.status}>
                {row.note ?? STATUS[row.status]}
              </span>
            </div>
          ),
        )}
      </section>

      {open && (
        <AnswerBox
          key={open.fieldId}
          kicker={
            open.status === 'ai'
              ? 'AI draft · edit it'
              : open.status === 'left'
                ? 'Answer this question'
                : 'Your answer'
          }
          label={open.label}
          initial={open.value ?? ''}
          busy={busy}
          onSuggest={() => onSuggest(open.label)}
          onUse={(value, save) => {
            setEditing(null);
            onPut(open.fieldId, value, save);
          }}
        />
      )}
      {view.question && (
        <Question
          key={view.question.id}
          field={view.question}
          busy={busy}
          onAnswer={onAnswer}
          onSuggest={() => onSuggest(view.question!.label)}
        />
      )}
      {cover}
    </>
  );
}

interface CoverLetterCardProps {
  profileId: string;
  jobId: string;
  busy: boolean;
  /** The letter is in the form already. */
  used: boolean;
  onUse(text: string): void;
  onSignedOut(): void;
}

function CoverLetterCard({ profileId, jobId, busy, used, onUse, onSignedOut }: CoverLetterCardProps) {
  const [text, setText] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<Problem>('');

  async function write(fresh: boolean) {
    setWriting(true);
    setError('');
    const reply = await ask('coverLetters.write', { profileId, jobId, fresh });
    setWriting(false);
    if (reply.ok) setText(reply.data.text);
    else if (reply.code === 'signed_out') onSignedOut();
    else setError(reply);
  }

  return (
    <section className="panel question cover-letter" aria-labelledby="cover-label">
      <span className="question-kicker">
        {used ? 'Cover letter · in the form' : 'This form asks for a cover letter'}
      </span>
      <span className="question-label" id="cover-label">
        Cover letter
      </span>
      <ProblemLine problem={error} />
      {text === null ? (
        <button className="primary" disabled={busy || writing} onClick={() => void write(false)}>
          {writing ? 'Writing…' : 'Write cover letter'}
        </button>
      ) : (
        <form
          className="answer"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) onUse(text);
          }}
        >
          <textarea
            aria-label="Your cover letter"
            rows={12}
            maxLength={MAX_COVER_LETTER_CHARS}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button className="primary" disabled={busy || writing || !text.trim()}>
            Use this letter
          </button>
          <button type="button" className="choice" disabled={busy || writing} onClick={() => void write(true)}>
            {writing ? 'Writing…' : 'Write again'}
          </button>
        </form>
      )}
    </section>
  );
}

interface AnswerBoxProps {
  kicker: string;
  label: string;
  initial: string;
  busy: boolean;
  /** A draft from the profile and the job: '' when the question is the person's own, null when it failed. */
  onSuggest(): Promise<string | null>;
  onUse(value: string, save: boolean): void;
}

/**
 * An open question answered in the panel: typed, or suggested by the AI from the profile and the job and then edited.
 * An answer with a [bracketed] gap left in it can't go into the form.
 */
function AnswerBox({ kicker, label, initial, busy, onSuggest, onUse }: AnswerBoxProps) {
  const [value, setValue] = useState(initial);
  const [save, setSave] = useState(true);
  const [suggesting, setSuggesting] = useState(false);
  const [theirs, setTheirs] = useState(false);
  const gap = hasAnswerGap(value);
  // Opened from a row near the bottom, the box would start out of sight.
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    // Newer Chrome returns a promise here, which an effect mustn't.
    void box.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  async function suggest() {
    setSuggesting(true);
    setTheirs(false);
    const draft = await onSuggest();
    setSuggesting(false);
    if (draft === null) return;
    if (draft) setValue(draft);
    else setTheirs(true);
  }

  return (
    <section className="panel question" aria-labelledby="question-label" ref={box}>
      <span className="question-kicker">{kicker}</span>
      <span className="question-label" id="question-label">
        {label}
      </span>
      <form
        className="answer"
        onSubmit={(event) => {
          event.preventDefault();
          if (value.trim() && !gap) onUse(value.trim(), save);
        }}
      >
        <textarea aria-label="Your answer" rows={6} value={value} onChange={(e) => setValue(e.target.value)} />
        {gap && <p className="small answer-note">Fill in the [bracketed] parts with your own details first.</p>}
        {theirs && <p className="small answer-note">This one is yours to answer, so there’s no suggestion for it.</p>}
        <div className="answer-actions">
          <button type="button" className="secondary" disabled={busy || suggesting} onClick={() => void suggest()}>
            {suggesting ? 'Suggesting…' : value.trim() ? 'Suggest again' : 'Suggest an answer'}
          </button>
          <button className="primary" disabled={busy || suggesting || !value.trim() || gap}>
            Use this answer
          </button>
        </div>
      </form>
      <label className="save-answer">
        <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
        Save this answer to my profile
      </label>
    </section>
  );
}

function Question({
  field,
  busy,
  onAnswer,
  onSuggest,
}: {
  field: FormField;
  busy: boolean;
  onAnswer(value: string, save: boolean): void;
  onSuggest(): Promise<string | null>;
}) {
  const [save, setSave] = useState(true);
  const [value, setValue] = useState('');
  const choice = field.kind === 'select' || field.kind === 'radio' || field.kind === 'checkbox';
  // An open question gets the same box as one answered from its row, with a suggestion to start from.
  if (!choice) {
    return (
      <AnswerBox
        kicker="Question for you"
        label={field.label}
        initial=""
        busy={busy}
        onSuggest={onSuggest}
        onUse={onAnswer}
      />
    );
  }
  const buttons = field.options.length > 0 && field.options.length <= MAX_BUTTONS;

  return (
    <section className="panel question" aria-labelledby="question-label">
      <span className="question-kicker">Question for you</span>
      <span className="question-label" id="question-label">
        {field.label}
      </span>
      {buttons ? (
        <div className="choices">
          {field.options.map((option) => (
            <button className="choice" key={option} disabled={busy} onClick={() => onAnswer(option, save)}>
              {option}
            </button>
          ))}
        </div>
      ) : (
        <form
          className="answer"
          onSubmit={(event) => {
            event.preventDefault();
            if (value.trim()) onAnswer(value, save);
          }}
        >
          <select aria-label="Your answer" value={value} onChange={(e) => setValue(e.target.value)}>
            <option value="">Choose…</option>
            {field.options.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
          <button className="primary" disabled={busy || !value.trim()}>
            Use this answer
          </button>
        </form>
      )}
      <label className="save-answer">
        <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
        Save this answer to my profile
      </label>
    </section>
  );
}

interface GuideCardProps {
  guide: PageGuide;
  busy: boolean;
  onNext(next: NonNullable<PageGuide['next']>): void;
  /** On a page with no form: look again once the person has done their part. */
  onScan?(): void;
}

/** What the page guide made of this page, and the way on: a button the panel presses on the page for the person. */
function GuideCard({ guide, busy, onNext, onScan }: GuideCardProps) {
  return (
    <section className="panel guide" aria-labelledby="guide-kind">
      <span className="question-kicker" id="guide-kind">
        {KINDS[guide.kind]}
      </span>
      <p className="guide-message">{guide.message}</p>
      {guide.next && (
        <>
          <button className="primary" disabled={busy} onClick={() => onNext(guide.next!)}>
            {guide.next.label} ›
          </button>
          <p className="small muted">
            {guide.next.opensHost
              ? `Opens ${guide.next.opensHost}. Job Crawler follows and reads each page.`
              : 'Job Crawler presses this on the page, then reads the next one.'}
          </p>
        </>
      )}
      {onScan && (
        <button className={guide.next ? 'quiet' : 'secondary'} disabled={busy} onClick={onScan}>
          Scan again
        </button>
      )}
    </section>
  );
}

interface NoFormProps {
  view: Exclude<AutofillView, FormView>;
  busy: boolean;
  /** The site to ask for when this page can't be read. */
  askFor(): string | 'all';
  onScan(origin?: string | 'all'): void;
}

function NoForm({ view, busy, askFor, onScan }: NoFormProps) {
  const embedded = view.status === 'no_form' ? view.embedded : null;
  if (view.status === 'no_access') {
    const site = askFor();
    return (
      <section className="panel no-form">
        <div className="no-form-icon">
          <SearchIcon />
        </div>
        <h2>Job Crawler can’t read this page</h2>
        <p>
          {site === 'all'
            ? 'The application moved on to another site. If it’s a sign-in page, sign in first: Job Crawler reads the page you land on. Otherwise, allow Job Crawler on the sites you apply on.'
            : `Allow Job Crawler on ${new URL(site).host} to read and fill this page.`}
        </p>
        <button className="primary" disabled={busy} onClick={() => onScan(site)}>
          Allow and scan again
        </button>
      </section>
    );
  }
  return (
    <section className="panel no-form">
      <div className="no-form-icon">
        <SearchIcon />
      </div>
      {embedded ? (
        <>
          <h2>The form is in a frame from {new URL(embedded).host}</h2>
          <p>Allow Job Crawler there to fill it.</p>
          <button className="primary" disabled={busy} onClick={() => onScan(embedded)}>
            Allow and scan again
          </button>
        </>
      ) : (
        <>
          <h2>No application form on this page</h2>
          <p>Open the application form, then scan again.</p>
          <button className="primary" disabled={busy} onClick={() => onScan()}>
            Scan again
          </button>
        </>
      )}
    </section>
  );
}
