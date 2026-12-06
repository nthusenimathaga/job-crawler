import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { southAfricanDay } from '@job-crawler/core';
import { createAutofill } from '@/lib/autofill';
import { createCollector, readLinks, type RawLinks } from '@/lib/collect';
import { type RawPage, readPage } from '@/lib/page-job';
import type { InputOf, Message, Reply, Requests, RequestType } from '@/lib/messages';
import type { PageRequest } from '@/lib/page';
import { checkAlerts, NOTIFY_ALARM } from '@/lib/alerts';
import { createSession, SessionError } from '@/lib/session';

/** How long a job page may take to load before its form is looked for anyway. */
const LOAD_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** While a collection runs: a look in every minute, in case Chrome stopped the service worker. */
const COLLECT_ALARM = 'jobcrawler.collect';
/** My sites' lists, collected again. */
const SITES_ALARM = 'jobcrawler.sites';
const SITES_EVERY_MINUTES = 360;

async function waitForLoad(tabId: number) {
  const end = Date.now() + LOAD_TIMEOUT_MS;
  while ((await browser.tabs.get(tabId)).status !== 'complete' && Date.now() < end) await sleep(250);
}

/** What a function run in the tab returned, or null when it couldn't run there (no permission, a closed tab). */
async function runIn<T>(tabId: number, func: () => T | Promise<T>): Promise<T | null> {
  const [result] = await browser.scripting.executeScript({ target: { tabId }, func }).catch(() => []);
  return (result?.result as T | undefined) ?? null;
}

export default defineBackground(() => {
  const session = createSession({
    apiUrl: import.meta.env.WXT_API_URL,
    extensionId: browser.runtime.id,
    storage: browser.storage.local,
    launchWebAuthFlow: (url) => browser.identity.launchWebAuthFlow({ url, interactive: true }),
  });

  const collector = createCollector({
    get: async <T>(key: string) => (await browser.storage.local.get(key))[key] as T | undefined,
    set: (key, value) => browser.storage.local.set({ [key]: value }),
    async show(url, windowId) {
      if (windowId !== null) {
        const [tab] = await browser.tabs.query({ windowId }).catch(() => []);
        if (tab?.id !== undefined) {
          await browser.tabs.update(tab.id, { url });
          return { windowId, tabId: tab.id };
        }
      }
      // Out of the way: a minimized window of its own, so the person's tabs stay as they are.
      const created = await browser.windows.create({ url, focused: false, state: 'minimized' });
      return { windowId: created!.id!, tabId: created!.tabs![0]!.id! };
    },
    closeWindow: (windowId) => browser.windows.remove(windowId),
    waitForLoad,
    // The function itself goes to the page: it can't call anything from here.
    readLinks: (tabId) => runIn<RawLinks>(tabId, readLinks),
    readJob: (tabId) => runIn<RawPage>(tabId, readPage),
    saveJobs: (profileId, jobs) => session.saveCollected({ profileId, jobs }),
    async activeProfile() {
      const { profiles } = await session.profiles();
      return (profiles.find((profile) => profile.isActive) ?? profiles[0])?.id ?? null;
    },
    async notify(id, title, message) {
      await browser.notifications.create(id, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icon/128.png'),
        title,
        message,
      });
    },
    watch: async (on) => {
      if (on) await browser.alarms.create(COLLECT_ALARM, { periodInMinutes: 1 });
      else await browser.alarms.clear(COLLECT_ALARM);
    },
    sleep,
    now: () => new Date(),
  });

  const autofill = createAutofill({
    waitForLoad,
    async inject(tabId) {
      const results = await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['/content-scripts/autofill.js'],
      });
      return results.map((result) => result.frameId);
    },
    ask: <T>(tabId: number, frameId: number, request: PageRequest) =>
      browser.tabs.sendMessage(tabId, request, { frameId }) as Promise<T>,
    getProfile: (profileId) => session.getProfile({ profileId }),
    cvFile: (profileId) => session.cvFile({ profileId }),
    async fetchBytes(url) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`CV download: HTTP ${res.status}`);
      return res.arrayBuffer();
    },
    startAutofill: (input) => session.startAutofill(input),
    answerAutofill: (input) => session.answerAutofill(input),
    saveAnswer: (input) => session.saveAnswer(input),
    saveCoverLetter: (input) => session.saveCoverLetter(input),
    guide: (outline) => session.pageGuide(outline),
    async openTab(url, openerTabId) {
      const opener = await browser.tabs.get(openerTabId);
      const tab = await browser.tabs.create({ url, openerTabId, index: opener.index + 1, windowId: opener.windowId });
      return tab.id!;
    },
    sleep,
  });

  const handlers: { [T in RequestType]: (input: InputOf<T>) => Promise<Requests[T]> } = {
    'session.get': () => session.get(),
    'session.signIn': () => session.signIn(),
    'session.signOut': () => session.signOut().then(() => null),
    'session.consent': () => session.consent(),
    'mastra.ping': () => session.pingMastra(),
    'profiles.list': () => session.profiles(),
    'profiles.get': (input) => session.getProfile(input),
    'profiles.create': (input) => session.createProfile(input),
    'profiles.update': (input) => session.updateProfile(input),
    'profiles.activate': (input) => session.activateProfile(input),
    'profiles.delete': (input) => session.deleteProfile(input).then(() => null),
    'profiles.cvUploadUrl': (input) => session.cvUploadUrl(input),
    'profiles.cvUploaded': (input) => session.cvUploaded(input),
    'profiles.cvText': (input) => session.cvText(input),
    'jobs.list': (input) => session.listJobs(input),
    'jobs.get': (input) => session.getJob(input),
    'jobs.setFeedback': (input) => session.setJobFeedback(input).then(() => null),
    'autofill.start': (input) => autofill.start(input),
    'autofill.answer': (input) => autofill.answer(input),
    'autofill.suggest': (input) => session.suggestAnswer(input),
    'autofill.put': (input) => autofill.put(input),
    'autofill.act': (input) => autofill.act(input),
    'coverLetters.write': (input) => session.writeCoverLetter(input),
    'autofill.cover': (input) => autofill.cover(input),
    'applications.list': () => session.listApplications(),
    'applications.create': (input) => session.createApplication(input),
    'applications.update': (input) => session.updateApplication(input),
    'applications.delete': (input) => session.deleteApplication(input).then(() => null),
    'applications.coverLetter': (input) => session.applicationCoverLetter(input),
    'applications.followUpEmail': (input) => session.followUpEmail(input),
    'settings.get': () => session.getSettings(),
    'settings.update': (input) => session.updateSettings(input),
    'account.delete': () => session.deleteAccount().then(() => null),
    'billing.get': () => session.billing(),
    'billing.checkout': async () => {
      const { url } = await session.checkout();
      await browser.tabs.create({ url });
      return null;
    },
    'billing.cancel': () => session.cancelBilling(),
    'jobs.rank': (input) => session.rankJobs(input).then(() => null),
    'jobs.fromPage': (input) => session.savePageJob(input),
    'collect.fromTab': (input) => collector.fromTab(input),
    'collect.stop': () => collector.stop().then(() => null),
    'collect.clear': () => collector.clear().then(() => null),
    'collect.sites': () => collector.sites(),
    'collect.keep': () => collector.keep(),
    'collect.removeSite': ({ url }) => collector.removeSite(url),
  };

  // The toolbar icon opens the side panel.
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

  // Notifications: new jobs over the person's alert score, and follow-ups due, checked every hour.
  void browser.alarms.get(NOTIFY_ALARM).then((alarm) => {
    if (!alarm) void browser.alarms.create(NOTIFY_ALARM, { delayInMinutes: 1, periodInMinutes: 60 });
  });
  // My sites, collected again every few hours; and a collection that was going when Chrome stopped this worker.
  void browser.alarms.get(SITES_ALARM).then((alarm) => {
    if (!alarm) void browser.alarms.create(SITES_ALARM, { delayInMinutes: 5, periodInMinutes: SITES_EVERY_MINUTES });
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === COLLECT_ALARM) void collector.drain().catch(() => {});
    if (alarm.name === SITES_ALARM) {
      void (async () => {
        if ((await session.get()) !== null) await collector.collectSites();
      })().catch(() => {});
    }
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== NOTIFY_ALARM) return;
    void checkAlerts({
      signedIn: async () => (await session.get()) !== null,
      alerts: (since) => session.alerts(since),
      storage: browser.storage.local,
      notify: (id, title, message) =>
        browser.notifications.create(id, {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          title,
          message,
        }),
      today: () => southAfricanDay(),
    }).catch(() => {
      // Offline, or signed out mid-check: the next hour tries again.
    });
  });
  // A notification opens the panel, where the job or the tracker is.
  browser.notifications.onClicked.addListener((id) => {
    void browser.notifications.clear(id);
    void browser.windows.getLastFocused().then((window) => {
      if (window.id !== undefined) return browser.sidePanel.open({ windowId: window.id });
    });
  });

  browser.runtime.onMessage.addListener((message: Message, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id || !(message?.type in handlers)) return false;
    const handler = handlers[message.type] as (input: unknown) => Promise<unknown>;
    handler(message.input).then(
      (data): void => sendResponse({ ok: true, data } satisfies Reply<unknown>),
      (err: unknown): void =>
        sendResponse({
          ok: false,
          code: err instanceof SessionError ? err.code : 'failed',
          message: err instanceof SessionError ? err.message : 'Something went wrong. Try again.',
        } satisfies Reply<unknown>),
    );
    return true;
  });
});
