// "Collect jobs from this list", in the built extension against the real api, on a saved-down signed-in list
// (e2e/pages/collect, served by the test server). The pages share the api's origin, which the extension may already
// read, so Chrome's permission prompt for "Pages I visit" isn't needed: the panel's button asks for it, so the test asks
// the service worker straight. There is no worker here, so the jobs are saved but not ranked.
// Runs before jobs.spec.ts, which ends by deleting the seeded profile.
import path from 'node:path';
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test';
import type { browser } from 'wxt/browser';
import { DEV_EXTENSION_ID, E2E_PORT } from '../playwright.config';

declare const chrome: typeof browser;

const extension = path.resolve(import.meta.dirname, '../.output/e2e/chrome-mv3-dev');
const panel = `chrome-extension://${DEV_EXTENSION_ID}/sidepanel.html`;
const LIST = `http://localhost:${E2E_PORT}/e2e-pages/collect/list.html`;
let context: BrowserContext;
let page: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 400, height: 900 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  page = await context.newPage();
  await page.goto(panel);
  await page.getByRole('checkbox', { name: /I agree to the privacy policy/ }).check();
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  // "Pages I visit" on, as the Settings switch would after Chrome's prompt.
  await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'settings.update', input: { sources: { pages: true } } }),
  );
  await page.reload();
});

test.afterAll(async () => {
  // Off again, as the tests after these expect it.
  await page?.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'settings.update', input: { sources: { pages: false } } }),
  );
  await context?.close();
});

const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
const card = () => page.locator('.collect');

/** Has the service worker collect from the list open in a tab → its reply. */
async function collect() {
  return page.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const { profiles } = (await chrome.runtime.sendMessage({ type: 'profiles.list' })).data ?? { profiles: [] };
    const profileId = (profiles.find((p: { isActive: boolean }) => p.isActive) ?? profiles[0])?.id;
    return chrome.runtime.sendMessage({ type: 'collect.fromTab', input: { profileId, tabId: tab!.id } });
  }, LIST);
}

test('collects each job on a signed-in list, leaving the menus out', async () => {
  await page.getByRole('button', { name: 'Jobs', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Collect jobs from this list' })).toBeVisible();

  const list = await context.newPage();
  await list.goto(LIST);
  await page.bringToFront();
  expect(await collect()).toEqual({
    ok: true,
    data: { found: 3, listed: 3, signIn: false, host: `localhost:${E2E_PORT}` },
  });

  await expect(card()).toContainText(`Collecting from localhost:${E2E_PORT}`);
  await shot('collect-running');
  await expect(card()).toContainText(`Added 3 jobs from localhost:${E2E_PORT}`, { timeout: 40_000 });
  // The jobs were read in a window of their own, closed when done: the person's tabs are as they were.
  expect(context.pages().filter((open) => open.url().includes('/collect/jobs/'))).toEqual([]);
  await shot('collect-done');
});

test('keeps the list as one of My sites, and collects only what is new', async () => {
  await card().getByRole('button', { name: 'Collect from this list every 6 hours' }).click();
  await expect(card()).toContainText('This list is in My sites, in Settings.');

  expect(await collect()).toEqual({
    ok: true,
    data: { found: 0, listed: 3, signIn: false, host: `localhost:${E2E_PORT}` },
  });

  await card().getByRole('button', { name: 'Close' }).click();
  await expect(card()).toHaveCount(0);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const sites = page.locator('section').filter({ has: page.getByRole('heading', { name: 'My sites' }) });
  await expect(sites).toContainText(`localhost:${E2E_PORT}`);
  await expect(sites).toContainText('Last time: 3 new');
  await sites.getByRole('button', { name: `Remove localhost:${E2E_PORT}` }).click();
  await expect(sites).toContainText('Open one, press Collect jobs from this list on Jobs');
});
