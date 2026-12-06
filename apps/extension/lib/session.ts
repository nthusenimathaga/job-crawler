// Sign-in and every api call. Runs only in the service worker, which can be stopped at any moment, so the session
// lives in storage and nothing here relies on staying in memory.
import {
  Alerts,
  Application,
  ApplicationList,
  AutofillStep,
  Billing,
  Checkout,
  CollectedJobsSaved,
  CoverLetter,
  CvFileResponse,
  CvUploadResponse,
  type ErrorResponse,
  FollowUpEmail,
  type FormField,
  JobDetail,
  JobList,
  MeResponse,
  PageGuide,
  PageJobSaved,
  type PageJobRequest,
  type PageOutline,
  PingResult,
  PRIVACY_POLICY_VERSION,
  Profile,
  ProfileList,
  Settings,
  SuggestedAnswer,
  TokenResponse,
} from '@job-crawler/contracts';
import { z } from 'zod';
import type { ApplicationRef, ErrorCode, Inputs, JobRef, ProfileRef } from './messages';
import { makePkce } from './pkce';

export class SessionError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const Stored = z.object({ accessToken: z.string(), expiresAt: z.number(), refreshToken: z.string() });
type Stored = z.infer<typeof Stored>;
const KEY = 'session';
/** An access token this close to expiring is refreshed first. */
const EARLY_MS = 30_000;

export interface SessionDeps {
  apiUrl: string;
  extensionId: string;
  storage: {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
  };
  /** chrome.identity.launchWebAuthFlow: resolves with the URL the flow ended on. */
  launchWebAuthFlow(url: string): Promise<string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
}

export function createSession({ apiUrl, extensionId, storage, launchWebAuthFlow, ...deps }: SessionDeps) {
  const http = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = deps.now ?? Date.now;
  // A used refresh token is dead and using it twice ends the session, so there's only ever one refresh running.
  let refreshing: Promise<Stored> | undefined;

  async function load(): Promise<Stored | null> {
    const parsed = Stored.safeParse((await storage.get(KEY))[KEY]);
    return parsed.success ? parsed.data : null;
  }

  async function save(tokens: TokenResponse): Promise<Stored> {
    const stored: Stored = {
      accessToken: tokens.accessToken,
      expiresAt: now() + tokens.expiresIn * 1000,
      refreshToken: tokens.refreshToken,
    };
    await storage.set({ [KEY]: stored });
    return stored;
  }

  async function request(path: string, init: RequestInit): Promise<Response> {
    try {
      return await http(`${apiUrl}${path}`, init);
    } catch {
      throw new SessionError('unreachable', 'Job Crawler can’t be reached. Check your connection and try again.');
    }
  }

  async function failure(res: Response): Promise<SessionError> {
    const body = (await res.json().catch(() => null)) as ErrorResponse | null;
    const code = body?.error?.code;
    return new SessionError(
      code === 'plan_limit' || code === 'rate_limited' ? code : 'failed',
      body?.error?.message ?? 'Something went wrong. Try again.',
    );
  }

  const post = (path: string, body: unknown) =>
    request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  function refresh(refreshToken: string): Promise<Stored> {
    refreshing ??= (async () => {
      const res = await post('/auth/refresh', { refreshToken });
      if (res.status === 401) {
        await storage.remove(KEY);
        throw new SessionError('signed_out', 'Sign in again');
      }
      if (!res.ok) throw await failure(res);
      return save(TokenResponse.parse(await res.json()));
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  /** An api call as the signed-in user: refreshes first when needed, and once more if the api says 401. */
  async function authed(path: string, init: RequestInit = {}): Promise<Response> {
    let session = await load();
    if (!session) throw new SessionError('signed_out', 'Sign in');
    if (session.expiresAt - EARLY_MS <= now()) session = await refresh(session.refreshToken);
    const send = (token: string) =>
      request(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
    let res = await send(session.accessToken);
    if (res.status === 401) {
      session = await refresh(session.refreshToken);
      res = await send(session.accessToken);
    }
    if (res.status === 401) {
      await storage.remove(KEY);
      throw new SessionError('signed_out', 'Sign in again');
    }
    return res;
  }

  async function read<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
    const res = await authed(path);
    if (!res.ok) throw await failure(res);
    return schema.parse(await res.json());
  }

  /** A change; the answer is parsed when a schema is given. */
  async function send<S extends z.ZodType>(
    method: string,
    path: string,
    body?: unknown,
    schema?: S,
  ): Promise<z.output<S> | undefined> {
    const res = await authed(
      path,
      body === undefined
        ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    );
    if (!res.ok) throw await failure(res);
    return schema ? schema.parse(await res.json()) : undefined;
  }

  const me = () => read('/me', MeResponse);
  const profilePath = ({ profileId }: ProfileRef) => `/profiles/${encodeURIComponent(profileId)}`;
  const applicationPath = ({ applicationId }: ApplicationRef) => `/applications/${encodeURIComponent(applicationId)}`;
  const jobPath = ({ profileId, jobId }: JobRef) =>
    `/profiles/${encodeURIComponent(profileId)}/jobs/${encodeURIComponent(jobId)}`;

  return {
    /** The signed-in user, or null. */
    async get(): Promise<MeResponse | null> {
      try {
        return await me();
      } catch (err) {
        if (err instanceof SessionError && err.code === 'signed_out') return null;
        throw err;
      }
    },

    /** launchWebAuthFlow → the api → Google → back with a one-time code, exchanged with the PKCE verifier. */
    async signIn(): Promise<MeResponse> {
      const { verifier, challenge } = await makePkce();
      const start = new URL('/auth/google/start', apiUrl);
      start.searchParams.set('challenge', challenge);
      start.searchParams.set('extension', extensionId);
      let ended: string | undefined;
      try {
        ended = await launchWebAuthFlow(start.toString());
      } catch {
        // The user closed the window, or the flow couldn't finish.
        throw new SessionError('cancelled', 'Sign-in was cancelled');
      }
      const code = ended ? new URL(ended).searchParams.get('code') : null;
      if (!code) throw new SessionError('cancelled', 'Sign-in was cancelled');
      const res = await post('/auth/exchange', { code, verifier, deviceName: 'Chrome extension' });
      if (!res.ok) throw await failure(res);
      await save(TokenResponse.parse(await res.json()));
      return me();
    },

    /** Agrees to the current privacy policy, which the api asks for before anything else. */
    async consent(): Promise<MeResponse> {
      await send('POST', '/me/consent', { version: PRIVACY_POLICY_VERSION });
      return me();
    },

    /** Forgets the session here even if the api can't be told. */
    async signOut(): Promise<void> {
      const session = await load();
      await storage.remove(KEY);
      if (session) await post('/auth/logout', { refreshToken: session.refreshToken }).catch(() => {});
    },

    /** The authenticated Mastra endpoint. */
    async pingMastra(): Promise<PingResult> {
      const res = await authed('/mastra/workflows/ping/start-async', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputData: {} }),
      });
      if (!res.ok) throw await failure(res);
      const run = (await res.json()) as { status?: string; result?: unknown };
      return PingResult.parse(run.result);
    },

    profiles: () => read('/profiles', ProfileList),

    getProfile: (ref: ProfileRef): Promise<Profile> => read(profilePath(ref), Profile),

    createProfile: async ({ name }: Inputs['profiles.create']): Promise<Profile> =>
      (await send('POST', '/profiles', { name }, Profile))!,

    updateProfile: async ({ data, ...ref }: Inputs['profiles.update']): Promise<Profile> =>
      (await send('PATCH', profilePath(ref), { data }, Profile))!,

    activateProfile: async (ref: ProfileRef): Promise<Profile> =>
      (await send('POST', `${profilePath(ref)}/activate`, {}, Profile))!,

    deleteProfile: async (ref: ProfileRef): Promise<void> => {
      await send('DELETE', profilePath(ref));
    },

    cvUploadUrl: async ({ fileName, size, ...ref }: Inputs['profiles.cvUploadUrl']): Promise<CvUploadResponse> =>
      (await send('POST', `${profilePath(ref)}/cv`, { fileName, size }, CvUploadResponse))!,

    cvUploaded: async ({ fileName, ...ref }: Inputs['profiles.cvUploaded']): Promise<Profile> =>
      (await send('POST', `${profilePath(ref)}/cv/uploaded`, { fileName }, Profile))!,

    cvText: async ({ text, ...ref }: Inputs['profiles.cvText']): Promise<Profile> =>
      (await send('POST', `${profilePath(ref)}/cv/text`, { text }, Profile))!,

    listJobs({ profileId, filter, limit, offset }: Inputs['jobs.list']): Promise<JobList> {
      const query = new URLSearchParams({ filter, limit: String(limit), offset: String(offset) });
      return read(`/profiles/${encodeURIComponent(profileId)}/jobs?${query}`, JobList);
    },

    getJob: (job: JobRef): Promise<JobDetail> => read(jobPath(job), JobDetail),

    cvFile: (ref: ProfileRef): Promise<CvFileResponse> => read(`${profilePath(ref)}/cv/file`, CvFileResponse),

    startAutofill: async ({
      profileId,
      jobId,
      fields,
    }: ProfileRef & { jobId: string | null; fields: FormField[] }): Promise<AutofillStep> =>
      (await send('POST', `${profilePath({ profileId })}/autofill`, { jobId, fields }, AutofillStep))!,

    answerAutofill: async ({ runId, answer, save }: { runId: string; answer: string; save: boolean }) =>
      (await send('POST', `/autofill/${encodeURIComponent(runId)}/answer`, { answer, save }, AutofillStep))!,

    suggestAnswer: async ({ jobId, question, ...profile }: Inputs['autofill.suggest']): Promise<SuggestedAnswer> =>
      (await send('POST', `${profilePath(profile)}/answer-suggestion`, { jobId, question }, SuggestedAnswer))!,

    saveAnswer: async ({ question, answer, ...profile }: ProfileRef & { question: string; answer: string }) => {
      await send('PUT', `${profilePath(profile)}/saved-answers`, { question, answer });
    },

    saveCollected: async ({ jobs, ...profile }: ProfileRef & { jobs: PageJobRequest[] }): Promise<CollectedJobsSaved> =>
      (await send('POST', `${profilePath(profile)}/jobs/collected`, { jobs }, CollectedJobsSaved))!,

    pageGuide: async (outline: PageOutline): Promise<PageGuide> =>
      (await send('POST', '/page-guide', { outline }, PageGuide))!,

    writeCoverLetter: async ({ fresh, ...job }: Inputs['coverLetters.write']): Promise<CoverLetter> =>
      (await send('POST', `${profilePath(job)}/cover-letter`, { jobId: job.jobId, fresh }, CoverLetter))!,

    saveCoverLetter: async ({ text, ...job }: JobRef & { text: string }): Promise<void> => {
      await send('PUT', `${profilePath(job)}/cover-letter`, { jobId: job.jobId, text });
    },

    getSettings: (): Promise<Settings> => read('/settings', Settings),

    billing: (): Promise<Billing> => read('/billing', Billing),
    checkout: async (): Promise<Checkout> => (await send('POST', '/billing/checkout', undefined, Checkout))!,
    cancelBilling: async (): Promise<Billing> => (await send('POST', '/billing/cancel', undefined, Billing))!,

    updateSettings: async (input: Inputs['settings.update']): Promise<Settings> =>
      (await send('PUT', '/settings', input, Settings))!,

    alerts: (since: string): Promise<Alerts> => read(`/alerts?since=${encodeURIComponent(since)}`, Alerts),

    /** Delete my data. The account is gone, and with it the session here. */
    async deleteAccount(): Promise<void> {
      await send('DELETE', '/me');
      await storage.remove(KEY);
    },

    rankJobs: async (ref: ProfileRef): Promise<void> => {
      await send('POST', `${profilePath(ref)}/jobs/rank`);
    },

    savePageJob: async ({ job, ...ref }: Inputs['jobs.fromPage']): Promise<PageJobSaved> =>
      (await send('POST', `${profilePath(ref)}/jobs/from-page`, job, PageJobSaved))!,

    listApplications: (): Promise<ApplicationList> => read('/applications', ApplicationList),

    createApplication: async (input: Inputs['applications.create']): Promise<Application> =>
      (await send('POST', '/applications', input, Application))!,

    updateApplication: async ({ applicationId, ...patch }: Inputs['applications.update']): Promise<Application> =>
      (await send('PATCH', applicationPath({ applicationId }), patch, Application))!,

    deleteApplication: async (ref: ApplicationRef): Promise<void> => {
      await send('DELETE', applicationPath(ref));
    },

    applicationCoverLetter: (ref: ApplicationRef): Promise<CoverLetter> =>
      read(`${applicationPath(ref)}/cover-letter`, CoverLetter),

    followUpEmail: async (ref: ApplicationRef): Promise<FollowUpEmail> =>
      (await send('POST', `${applicationPath(ref)}/follow-up-email`, {}, FollowUpEmail))!,

    async setJobFeedback({ action, ...job }: Inputs['jobs.setFeedback']): Promise<void> {
      const res = await authed(
        `${jobPath(job)}/feedback`,
        action
          ? { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) }
          : { method: 'DELETE' },
      );
      if (!res.ok) throw await failure(res);
    },
  };
}
