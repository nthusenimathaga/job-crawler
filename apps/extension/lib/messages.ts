import type {
  Application,
  ApplicationList,
  ApplicationUpdate,
  Billing,
  CoverLetter,
  FollowUpEmail,
  NewApplication,
  PageJobRequest,
  PageJobSaved,
  Settings,
  SettingsUpdate,
  CvUploadResponse,
  JobDetail,
  JobFeedbackAction,
  JobList,
  JobListQuery,
  MeResponse,
  PingResult,
  Profile,
  ProfileData,
  ProfileList,
  SuggestedAnswer,
} from '@job-crawler/contracts';
import type { AutofillView, FormView } from './autofill';
import type { MySite } from './collect';

// The panel asks; the service worker answers. The panel never sees a token and never calls the api itself.
export interface Requests {
  'session.get': MeResponse | null;
  'session.signIn': MeResponse;
  'session.signOut': null;
  /** Agrees to the current privacy policy. */
  'session.consent': MeResponse;
  'mastra.ping': PingResult;
  'profiles.list': ProfileList;
  'profiles.get': Profile;
  'profiles.create': Profile;
  'profiles.update': Profile;
  'profiles.activate': Profile;
  'profiles.delete': null;
  'profiles.cvUploadUrl': CvUploadResponse;
  'profiles.cvUploaded': Profile;
  'profiles.cvText': Profile;
  'jobs.list': JobList;
  'jobs.get': JobDetail;
  'jobs.setFeedback': null;
  'autofill.start': AutofillView;
  'autofill.answer': FormView;
  'autofill.suggest': SuggestedAnswer;
  'autofill.put': FormView;
  /** The tab the flow is on now, and whether the button was still there to press. */
  'autofill.act': { tabId: number; done: boolean };
  'coverLetters.write': CoverLetter;
  'autofill.cover': FormView;
  'applications.list': ApplicationList;
  'applications.create': Application;
  'applications.update': Application;
  'applications.delete': null;
  'applications.coverLetter': CoverLetter;
  'applications.followUpEmail': FollowUpEmail;
  'settings.get': Settings;
  'settings.update': Settings;
  /** Delete my data: the account and everything in it, then signed out. */
  'account.delete': null;
  /** The plan and today's use. */
  'billing.get': Billing;
  /** Opens PayFast's checkout in a new tab. */
  'billing.checkout': null;
  /** Cancels the unlimited plan's subscription: paid time is kept. */
  'billing.cancel': Billing;
  'jobs.rank': null;
  'jobs.fromPage': PageJobSaved;
  /** The job links on the list in the tab, put in line to be read. `signIn`: the tab showed a sign-in page instead. */
  'collect.fromTab': { found: number; listed: number; signIn: boolean; host: string };
  'collect.stop': null;
  /** Forgets the last run's report. */
  'collect.clear': null;
  'collect.sites': MySite[];
  /** Keeps the last run's list as one of My sites. */
  'collect.keep': MySite[];
  'collect.removeSite': MySite[];
}
export type RequestType = keyof Requests;

export interface ProfileRef {
  profileId: string;
}
export interface JobRef {
  profileId: string;
  jobId: string;
}
export interface ApplicationRef {
  applicationId: string;
}
/** What a request carries, for those that carry anything. */
export interface Inputs {
  'profiles.get': ProfileRef;
  'profiles.create': { name: string };
  'profiles.update': ProfileRef & { data: ProfileData };
  'profiles.activate': ProfileRef;
  'profiles.delete': ProfileRef;
  /** The panel PUTs the file itself: a File can't be sent to the service worker. The URL carries no token. */
  'profiles.cvUploadUrl': ProfileRef & { fileName: string; size: number };
  'profiles.cvUploaded': ProfileRef & { fileName: string };
  'profiles.cvText': ProfileRef & { text: string };
  'jobs.list': JobListQuery & { profileId: string };
  'jobs.get': JobRef;
  /** A null action takes the feedback back. */
  'jobs.setFeedback': JobRef & { action: JobFeedbackAction | null };
  /** The tab the panel opened, or was on. The panel asks for the site's permission first: that needs a click. */
  'autofill.start': ProfileRef & { tabId: number; jobId: string | null };
  /** The panel keeps the view: the service worker can be stopped between questions. */
  'autofill.answer': { view: FormView; answer: string; save: boolean };
  /** A draft answer to one open question, from the profile and the job, for the person to edit. */
  'autofill.suggest': ProfileRef & { jobId: string | null; question: string };
  /** The person's answer to an open question, in place of what was in the field. */
  'autofill.put': { view: FormView; fieldId: string; value: string; save: boolean };
  /** Presses the page guide's way on, for the person: never a button that submits. */
  'autofill.act': { tabId: number; frameId: number; ref: string };
  /** The letter kept for the job, or a new one when fresh. */
  'coverLetters.write': JobRef & { fresh: boolean };
  /** Keeps the letter as the person left it, and puts it in the form's cover letter fields. */
  'autofill.cover': { view: FormView; jobId: string; text: string };
  'applications.create': NewApplication;
  'applications.update': ApplicationRef & ApplicationUpdate;
  'applications.delete': ApplicationRef;
  'applications.coverLetter': ApplicationRef;
  'applications.followUpEmail': ApplicationRef;
  'settings.update': SettingsUpdate;
  /** "Only when I ask": a ranking now. */
  'jobs.rank': ProfileRef;
  /** The panel reads the tab (it has a DOM, the service worker doesn't) and sends what it found. */
  'jobs.fromPage': ProfileRef & { job: PageJobRequest };
  'collect.fromTab': ProfileRef & { tabId: number };
  'collect.removeSite': { url: string };
}
export type InputOf<T extends RequestType> = T extends keyof Inputs ? Inputs[T] : undefined;
export interface Message<T extends RequestType = RequestType> {
  type: T;
  input: InputOf<T>;
}

/** plan_limit: the free plan's daily share is used up. rate_limited: the day's AI allowance is, on any plan. */
export type ErrorCode = 'signed_out' | 'cancelled' | 'unreachable' | 'plan_limit' | 'rate_limited' | 'failed';
export type Reply<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };
