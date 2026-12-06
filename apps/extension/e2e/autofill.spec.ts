// Autofill, in the built extension against the real api, Postgres, Mastra and local bucket, on saved-down Greenhouse
// and Lever forms (e2e/pages, served by the test server). There is no model here, so every required question the
// saved answers don't cover is asked: what the form-filler drafts is tested in apps/api.
// Runs first: jobs.spec.ts ends by deleting the seeded profile.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { addDays, southAfricanDay } from '@job-crawler/core';
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test';
import { DEV_EXTENSION_ID } from '../playwright.config';

const extension = path.resolve(import.meta.dirname, '../.output/e2e/chrome-mv3-dev');
const panel = `chrome-extension://${DEV_EXTENSION_ID}/sidepanel.html`;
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
});

test.afterAll(() => context?.close());

const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
const row = (label: string) => page.locator('.fill-row').filter({ hasText: label });
const question = () => page.locator('.question:not(.cover-letter)');
const coverCard = () => page.locator('.cover-letter');
const LETTER = /I kept the books for four shops\.[\s\S]*Thandi Nkosi$/;

/** Has the stand-in writer write the letter, then puts it in the form, edited when given → the letter used. */
async function useCoverLetter(edit?: (text: string) => string) {
  await coverCard().getByRole('button', { name: 'Write cover letter' }).click();
  const box = coverCard().getByRole('textbox', { name: 'Your cover letter' });
  await expect(box).toHaveValue(LETTER);
  const text = edit ? edit(await box.inputValue()) : await box.inputValue();
  await box.fill(text);
  await coverCard().getByRole('button', { name: 'Use this letter' }).click();
  await expect(coverCard()).toContainText('Cover letter · in the form');
  return text;
}

/** Opens a job from the list and presses autofill → the job page it opened. */
async function autofill(title: string): Promise<Page> {
  const item = page.getByRole('listitem').filter({ hasText: title });
  // 50 jobs a page, the low scores in no fixed order: it may be on the next.
  if (!(await item.isVisible())) await page.getByRole('button', { name: 'Show more' }).click();
  await item.getByRole('button').first().click();
  const opened = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Open job page & autofill' }).click();
  const job = await opened;
  await job.waitForLoadState();
  return job;
}

async function backToJobs() {
  await page.getByRole('button', { name: 'Back to job' }).click();
  await page.getByRole('button', { name: 'Back to jobs' }).click();
}

test('fills a Greenhouse form from the profile, attaches the CV, and asks the rest one at a time', async () => {
  const job = await autofill('Financial Accountant');
  await expect(page.getByText('✓ Greenhouse form found')).toBeVisible();

  await expect(job.locator('#first_name')).toHaveValue('Thandi');
  await expect(job.locator('#last_name')).toHaveValue('Nkosi');
  await expect(job.locator('#email')).toHaveValue('thandi@example.com');
  await expect(job.locator('#phone')).toHaveValue('+27 82 555 0101');
  await expect(job.locator('#question_101')).toHaveValue('https://www.linkedin.com/in/thandi-nkosi');
  await expect(job.locator('.file-name[data-for="resume"]')).toHaveText('Thandi Nkosi CV.pdf');
  expect(await job.locator('#resume').evaluate((el: HTMLInputElement) => el.files?.[0]?.size)).toBeGreaterThan(0);

  await expect(row('Resume/CV')).toContainText('Thandi Nkosi CV.pdf');
  await expect(row('First Name')).toContainText('Filled');
  await expect(row('Gender')).toContainText('Left for you');
  await expect(row('Cover Letter')).toContainText('Left for you');
  // Nothing in the page's survey was touched.
  await expect(job.locator('#gender').locator('..').locator('.select__single-value')).toHaveText('');

  // Required questions, one at a time; saved for next time unless unticked.
  await expect(question()).toContainText('Will you now or in the future require visa sponsorship?');
  await expect(row('visa sponsorship')).toContainText('Needs you');
  await expect(row('previously worked')).toContainText('Needs you');
  await shot('greenhouse-question');
  await question().getByRole('button', { name: 'No' }).click();
  await expect(question()).toContainText('Have you previously worked at or consulted for Kitebird Labs?');
  await question().getByRole('checkbox', { name: 'Save this answer to my profile' }).uncheck();
  await question().getByRole('button', { name: 'No' }).click();
  await expect(question()).toHaveCount(0);

  const selected = (id: string) => job.locator(`#${id}`).locator('..').locator('.select__single-value');
  await expect(selected('question_102')).toHaveText('No');
  await expect(selected('question_103')).toHaveText('No');
  await expect(row('visa sponsorship')).toContainText('Filled');
  // Optional, and nothing drafted it: the person's, to answer in the panel.
  await expect(row('month-end close')).toContainText('Answer');
  await expect(row('Country')).toContainText('Left for you');
  await expect(page.getByText('8 / 12 fields')).toBeVisible();
  await expect(job.getByRole('button', { name: 'Submit application' })).toBeVisible();
  await shot('greenhouse-done');

  // An open question: a suggested answer to start from, its gap filled in by the person, then into the form.
  await row('month-end close').click();
  await question().getByRole('button', { name: 'Suggest an answer' }).click();
  const box = question().getByRole('textbox', { name: 'Your answer' });
  await expect(box).toHaveValue('I closed the month in five days by [how you sped it up].');
  const use = question().getByRole('button', { name: 'Use this answer' });
  await expect(use).toBeDisabled();
  await expect(question()).toContainText('Fill in the [bracketed] parts');
  await shot('greenhouse-suggest');
  await box.fill('I closed the month in five days by reconciling daily.');
  await use.click();
  await expect(question()).toHaveCount(0);
  await expect(job.locator('#question_104')).toHaveValue('I closed the month in five days by reconciling daily.');
  await expect(row('month-end close')).toContainText('Filled');
  await expect(page.getByText('9 / 12 fields')).toBeVisible();

  // Opened again, it holds what went in, to edit.
  await row('month-end close').click();
  await expect(box).toHaveValue('I closed the month in five days by reconciling daily.');
  await row('month-end close').click();
  await expect(question()).toHaveCount(0);

  // The cover letter: written, edited, and attached as a text file the field accepts.
  const letter = await useCoverLetter((text) => text.replace('four shops', 'four shops in Durban'));
  await expect(job.locator('.file-name[data-for="cover_letter"]')).toHaveText('Thandi Nkosi Cover letter.txt');
  expect(
    await job.locator('#cover_letter').evaluate((el: HTMLInputElement) => el.files?.[0]?.text() ?? Promise.resolve('')),
  ).toBe(letter);
  await expect(row('Cover Letter')).toContainText('Cover letter');
  await expect(page.getByText('10 / 12 fields')).toBeVisible();
  await shot('greenhouse-cover');

  // Submitted on the page: into the tracker.
  await page.getByRole('button', { name: 'I submitted — add to tracker' }).click();
  await expect(page.getByText('✓ Added to your tracker')).toBeVisible();

  // Applied: the job says so instead of offering to apply again, and leaves the jobs list for the tracker.
  await page.getByRole('button', { name: 'Back to job' }).click();
  await expect(page.getByRole('status').filter({ hasText: '✓ Applied' })).toContainText('in your tracker');
  await expect(page.getByRole('button', { name: /Open job page & autofill/ })).toHaveCount(0);
  await shot('applied');
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await expect(page.locator('.job-title', { hasText: 'Financial Accountant' })).toHaveCount(0);
});

test('fills a Lever form, reusing the answer saved on the last one', async () => {
  const job = await autofill('Senior Finance Business Partner');
  await expect(page.getByText('✓ Lever form found')).toBeVisible();

  await expect(job.locator('input[name="name"]')).toHaveValue('Thandi Nkosi');
  await expect(job.locator('input[name="email"]')).toHaveValue('thandi@example.com');
  await expect(job.locator('input[name="org"]')).toHaveValue('Bluegum Retail');
  await expect(job.locator('input[name="location"]')).toHaveValue('Durban, KwaZulu-Natal, South Africa');
  await expect(job.locator('input[name="urls[LinkedIn]"]')).toHaveValue('https://www.linkedin.com/in/thandi-nkosi');
  expect(await job.locator('input[name="resume"]').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe(
    'Thandi Nkosi CV.pdf',
  );
  // Saved on the Greenhouse form: not asked again.
  await expect(job.getByRole('radio', { name: 'No' })).toBeChecked();

  // Not saved last time, and a different company anyway: asked.
  await expect(question()).toContainText('Have you ever been previously employed by Lumen Health?');
  await question().getByRole('button', { name: 'No', exact: true }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.getByRole('checkbox', { name: 'No', exact: true })).toBeChecked();
  await expect(job.getByRole('checkbox', { name: 'Yes - Intern' })).not.toBeChecked();

  await expect(row('Which best describes you?')).toContainText('Left for you');
  await expect(job.locator('select[name="eeo[gender]"]')).toHaveValue('');

  // Lever's "Additional information" box is where its cover letter goes.
  await expect(row('Additional information')).toContainText('Left for you');
  const letter = await useCoverLetter();
  await expect(job.locator('textarea[name="comments"]')).toHaveValue(letter);
  await expect(row('Additional information')).toContainText('Cover letter');
  await shot('lever-done');
  await backToJobs();
});

test('fills a Workday application a page at a time, as the person continues', async () => {
  const job = await autofill('Bookkeeper');
  await expect(page.getByText('✓ Workday form found')).toBeVisible();
  const box = (id: string) => job.locator(`[data-fkit-id="${id}"]`);
  const exactRow = (label: string) =>
    page.locator('.fill-row').filter({ has: page.locator('.fill-label', { hasText: new RegExp(`^${label}$`) }) });

  // My Information: the name from the profile, the phone without the code the page shows beside it.
  await expect(box('name--legalName--firstName').locator('input')).toHaveValue('Thandi');
  await expect(box('name--legalName--lastName').locator('input')).toHaveValue('Nkosi');
  await expect(box('phoneNumber--phoneNumber').locator('input')).toHaveValue('825550101');
  // Already chosen on the page: kept.
  await expect(exactRow('Country')).toContainText('Filled');
  await expect(exactRow('Country Phone Code')).toContainText('Filled');
  await expect(box('country--country').locator('button')).toHaveText('South Africa');

  await expect(question()).toContainText('Have you worked for Protea Foods before?');
  await question().getByRole('button', { name: 'No' }).click();
  await expect(question()).toContainText('How Did You Hear About Us?');
  await question().getByRole('textbox', { name: 'Your answer' }).fill('LinkedIn');
  await question().getByRole('button', { name: 'Use this answer' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.getByRole('radio', { name: 'No' })).toBeChecked();
  await expect(box('source--source').locator('[data-automation-id="selectedItem"]')).toHaveText('LinkedIn');
  await expect(page.getByText('Review each page, then continue on the page.')).toBeVisible();
  await shot('workday-my-information');

  // My Experience: read again once the person continues.
  await job.getByRole('button', { name: 'Save and Continue' }).click();
  await expect(row('Upload a file')).toContainText('Thandi Nkosi CV.pdf');
  await expect(
    box('resumeAttachments--attachments').locator('[data-automation-id="file-upload-item-name"]'),
  ).toHaveText('Thandi Nkosi CV.pdf');
  await expect(box('socialNetworkAccounts--linkedInAccount').locator('input')).toHaveValue(
    'https://www.linkedin.com/in/thandi-nkosi',
  );

  // Application Questions: the answer saved on the Greenhouse form.
  await job.getByRole('button', { name: 'Save and Continue' }).click();
  await expect(row('visa sponsorship')).toContainText('Filled');
  await expect(box('primaryQuestionnaire--q1').locator('button')).toHaveText('No');
  await expect(row('When can you start?')).toContainText('Left for you');
  await expect(row('Why do you want to join')).toContainText('Answer');

  // Voluntary Disclosures: the person's own, consent included.
  await job.getByRole('button', { name: 'Save and Continue' }).click();
  await expect(row('Gender')).toContainText('Left for you');
  await expect(row('I Agree')).toContainText('Left for you');
  await expect(box('personalInfoPerson--gender').locator('button')).toHaveText('Select One');
  await expect(box('termsAndConditions--acceptTermsAndAgreements').locator('input')).not.toBeChecked();

  await job.getByRole('button', { name: 'Save and Continue' }).click();
  await expect(page.getByText('Nothing to fill on this page.')).toBeVisible();
  await shot('workday-review');
  await backToJobs();
});

test('fills an Ashby form: toggle buttons, a location search, and the survey left alone', async () => {
  const job = await autofill('Clerk 6');
  await expect(page.getByText('✓ Ashby form found')).toBeVisible({ timeout: 10_000 });
  await expect(job.locator('#_systemfield_name')).toHaveValue('Thandi Nkosi');
  await expect(job.locator('#_systemfield_email')).toHaveValue('thandi@example.com');
  await expect(job.locator('[id="2f73c135"]')).toHaveValue('https://www.linkedin.com/in/thandi-nkosi');
  await expect(job.locator('.ashby-application-form-input-autocomplete')).toHaveValue(
    'Durban, KwaZulu-Natal, South Africa',
  );
  await expect(job.locator('.file-name')).toHaveText('Thandi Nkosi CV.pdf');
  // The visa answer saved on the Greenhouse form.
  await expect(job.getByRole('button', { name: 'No' })).toHaveAttribute('aria-pressed', 'true');
  await expect(row('visa sponsorship')).toContainText('Filled');

  await expect(question()).toContainText('What notice period are you on?');
  await question().getByRole('textbox', { name: 'Your answer' }).fill('One month');
  await question().getByRole('button', { name: 'Use this answer' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.locator('[id="f890254e"]')).toHaveValue('One month');
  await expect(row('gender identity')).toContainText('Left for you');
  await expect(job.getByRole('radio', { name: 'Woman' })).not.toBeChecked();
  await shot('ashby-done');
  await backToJobs();
});

test('fills any other application form through the fallback, leaving consents and equity questions', async () => {
  const job = await autofill('Payroll Administrator');
  await expect(page.getByText('✓ Application form found')).toBeVisible({ timeout: 10_000 });
  await expect(job.locator('#fname')).toHaveValue('Thandi');
  await expect(job.locator('#sname')).toHaveValue('Nkosi');
  await expect(job.locator('input[name="email_address"]')).toHaveValue('thandi@example.com');
  await expect(job.locator('#cell')).toHaveValue('+27 82 555 0101');
  expect(await job.locator('#cv').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('Thandi Nkosi CV.pdf');

  await expect(question()).toContainText('Do you have a valid driver');
  await question().getByRole('button', { name: 'Yes' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.getByRole('radio', { name: 'Yes' })).toBeChecked();
  // No model here: the optional salary question stays the person's.
  await expect(row('Expected salary')).toContainText('Left for you');
  await expect(row('Race')).toContainText('Left for you');
  await expect(row('POPIA')).toContainText('Left for you');
  await expect(job.locator('input[name="popia"]')).not.toBeChecked();
  await expect(job.locator('#race')).toHaveValue('');
  await shot('generic-done');
  await backToJobs();
});

test('fills a Careers24 application: uploads the CV, and asks the ad’s question', async () => {
  const job = await autofill('Clerk 7');
  await expect(page.getByText('✓ Careers24 form found')).toBeVisible({ timeout: 10_000 });
  await expect(job.locator('[data-control="cvs"] label')).toHaveText('Thandi Nkosi CV.pdf');
  await expect(row('CV')).toContainText('Thandi Nkosi CV.pdf');
  await expect(row('Cover note')).toContainText('Left for you');
  await expect(question()).toContainText('Pastel Payroll');
  await question().getByRole('button', { name: 'No' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.locator('#Answers_0_')).toHaveValue('No');

  // The cover note: typed into the textarea under the page's editor.
  const letter = await useCoverLetter();
  await expect(job.locator('#CoverNote')).toHaveValue(letter);
  await expect(row('Cover note')).toContainText('Cover letter');

  await shot('careers24-done');
  await backToJobs();
});

test('fills a SuccessFactors application: picklists, radios without inputs, and the CV through its dialog', async () => {
  const job = await autofill('Clerk 9');
  await expect(page.getByText('✓ SuccessFactors form found')).toBeVisible({ timeout: 10_000 });
  await expect(job.locator('input[name="firstName"]')).toHaveValue('Thandi');
  await expect(job.locator('input[name="lastName"]')).toHaveValue('Nkosi');
  await expect(job.locator('input[name="contactEmail"]')).toHaveValue('thandi@example.com');
  await expect(job.locator('input[name="cellPhone"]')).toHaveValue('+27 82 555 0101');
  await expect(job.locator('[id="12:_attachDownloadLabelLink"]')).toHaveText('Thandi Nkosi CV.pdf');
  await expect(row('Resume')).toContainText('Thandi Nkosi CV.pdf');
  await expect(row('Cover Letter')).toContainText('Left for you');
  // The licence answer saved on the employer's own form.
  const radio = (question: string, option: string) =>
    job.locator('.RCMFormField', { hasText: question }).locator('[role="radio"]', { hasText: option });
  await expect(radio('driver', 'Yes')).toHaveAttribute('aria-checked', 'true');

  await expect(question()).toContainText('Country of Residence');
  await question().getByRole('button', { name: 'South Africa' }).click();
  await expect(question()).toContainText('Are you a South African citizen?');
  await question().getByRole('button', { name: 'Yes' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.locator('input[aria-label="Country of Residence"]')).toHaveValue('South Africa');
  await expect(radio('citizen', 'Yes')).toHaveAttribute('aria-checked', 'true');
  await expect(row('Race')).toContainText('Left for you');
  await expect(job.locator('input[aria-label="Race"]')).toHaveValue('');
  await expect(row('I acknowledge')).toContainText('Left for you');
  await expect(job.locator('input[name="disclaimerAcknowledge"]')).not.toBeChecked();
  await shot('successfactors-done');
  await backToJobs();
});

test('fills a PNet application: the phone without its code, the CV, and the screening question', async () => {
  const job = await autofill('Clerk 8');
  await expect(page.getByText('✓ PNet form found')).toBeVisible({ timeout: 10_000 });
  await expect(job.locator('[data-testid="input-phoneNumber-main"]')).toHaveValue('825550101');
  await expect(job.locator('[data-testid="fileName"]')).toHaveText('Thandi Nkosi CV.pdf');
  await expect(row('CV')).toContainText('Thandi Nkosi CV.pdf');
  await expect(row('Upload a cover letter')).toContainText('Left for you');
  await expect(row('Let recruiters find my profile')).toContainText('Left for you');
  await expect(question()).toContainText('Are you willing to work shifts?');
  await question().getByRole('button', { name: 'Yes' }).click();
  await expect(question()).toHaveCount(0);
  await expect(job.getByRole('radio', { name: 'Yes' })).toBeChecked();
  await expect(job.locator('input[name="candidateConsents.candidateSearchable"]')).not.toBeChecked();
  await shot('pnet-done');
  await backToJobs();
});

const guide = () => page.locator('.guide');

test('says what a page without a form is, and reads the next page by itself', async () => {
  const job = await autofill('Management Accountant');
  // It looks for a while first: forms are often drawn late.
  await expect(guide()).toContainText('Job ad', { timeout: 10_000 });
  await expect(guide().getByRole('button', { name: 'Apply for this job ›' })).toBeVisible();
  await shot('no-form');
  // The person goes on to the form: the panel follows without being asked.
  await job.goto(job.url().replace('no-form.html', 'greenhouse.html'));
  await expect(page.getByText('✓ Greenhouse form found')).toBeVisible({ timeout: 10_000 });
  // The answer saved on the first form.
  await expect(row('visa sponsorship')).toContainText('Filled');
  await backToJobs();
});

test('follows an application to a new tab, waits out the sign-in, and fills a form no adapter knows', async () => {
  const board = await autofill('Clerk 10');
  await expect(guide()).toContainText('Job ad', { timeout: 10_000 });
  // The panel presses Apply for the person; the board opens the application in a new tab, which it follows.
  const opened = context.waitForEvent('page');
  await guide().getByRole('button', { name: 'Apply now ›' }).click();
  const portal = await opened;
  await expect(portal).toHaveURL(/flow\/signin\.html$/);
  await expect(guide()).toContainText('Sign in first', { timeout: 10_000 });
  // Signing in is the person's: nothing is offered to press, and nothing is typed in.
  await expect(guide().getByRole('button', { name: /›$/ })).toHaveCount(0);
  await expect(portal.locator('#user')).toHaveValue('');
  await shot('flow-sign-in');
  // A "Sign in with…" pop-up window doesn't take the panel away from the page behind it.
  const popup = context.waitForEvent('page');
  await portal.getByRole('button', { name: 'Sign in with Example ID' }).click();
  await (await popup).close();
  await expect(guide()).toContainText('Sign in first');

  await portal.locator('#user').fill('thandi@example.com');
  await portal.locator('#pass').fill('not-a-real-password');
  await portal.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(portal).toHaveURL(/flow\/apply\.html/);
  await expect(page.getByText('✓ Application form found')).toBeVisible({ timeout: 15_000 });
  await expect(portal.locator('#name')).toHaveValue('Thandi Nkosi');
  await expect(portal.locator('#city')).toHaveValue('Durban');
  await expect(row('Why do you want to work here?')).toContainText('Answer');
  // The way on to the next step, never a submit.
  await expect(guide().getByRole('button', { name: 'Continue ›' })).toBeVisible();
  await shot('flow-form');
  // The application's tab closed: the panel goes back to the tab it came from.
  await portal.close();
  await expect(guide()).toContainText('Job ad', { timeout: 10_000 });
  await board.close();
  await backToJobs();
});

test('tracks what was submitted and what was added by hand: follow-ups, status, notes, export', async () => {
  await page.getByRole('button', { name: 'Tracker' }).click();
  const list = page.getByRole('list', { name: 'All applications' });
  const item = (title: string) => list.getByRole('listitem').filter({ hasText: title });
  const tile = (status: string) => page.locator(`.tile[data-status="${status}"] strong`);
  await expect(item('Financial Accountant')).toContainText('Kitebird Labs');
  await expect(item('Financial Accountant').getByRole('combobox')).toHaveValue('applied');
  await expect(tile('applied')).toHaveText('1');
  // A week to go before its follow-up.
  await expect(page.locator('.due')).toHaveCount(0);

  // Added by hand, three weeks after applying: its follow-up is due.
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByLabel('Role').fill('Bookkeeper');
  await page.getByLabel('Company').fill('Protea Foods');
  await page.getByLabel('Applied on').fill(addDays(southAfricanDay(), -21));
  await page.getByRole('button', { name: 'Save' }).click();
  const due = page.locator('.due');
  await expect(due).toContainText('Protea Foods · Bookkeeper');
  await expect(due).toContainText('Applied 21 days ago · no reply');
  await expect(tile('applied')).toHaveText('2');
  await shot('tracker');

  // A follow-up email to copy and send.
  await due.getByRole('button', { name: 'Draft email' }).click();
  await page.getByRole('button', { name: 'Write follow-up email' }).click();
  const email = page.getByRole('textbox', { name: 'Your follow-up email' });
  await expect(email).toHaveValue(/I’m still keen on the role\.[\s\S]*Thandi Nkosi$/);
  await page.getByRole('button', { name: 'Copy email' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  await shot('follow-up-email');
  await page.getByRole('button', { name: 'Back to tracker' }).click();
  await due.getByRole('button', { name: 'Mark done' }).click();
  await expect(due).toHaveCount(0);

  await item('Bookkeeper').getByRole('combobox').selectOption('interview');
  await expect(tile('interview')).toHaveText('1');
  await expect(tile('applied')).toHaveText('1');

  // The submitted one kept its cover letter; notes are the person's.
  await item('Financial Accountant').getByRole('button').first().click();
  await page.getByRole('button', { name: 'Show the letter' }).click();
  await expect(page.locator('.letter')).toContainText('four shops in Durban');
  await page.getByLabel('Notes').fill('Spoke to Ms Dlamini, the recruiter.');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(item('Financial Accountant')).toBeVisible();

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  const csv = await readFile((await (await download).path())!, 'utf8');
  expect(csv).toContain('Bookkeeper,Protea Foods,Interview,');
  expect(csv).toContain('Financial Accountant,Kitebird Labs,Applied,');
  expect(csv).toContain('Spoke to Ms Dlamini, the recruiter.');

  await item('Bookkeeper').getByRole('button').first().click();
  await page.getByRole('button', { name: 'Delete application' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(item('Bookkeeper')).toHaveCount(0);
  await expect(tile('interview')).toHaveText('0');

  // Deleted from its row, after asking: Keep leaves it, Delete takes it off.
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByLabel('Role').fill('Payroll Clerk');
  await page.getByLabel('Company').fill('Orbit Freight');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(tile('applied')).toHaveText('2');
  await page.getByRole('button', { name: 'Delete Payroll Clerk at Orbit Freight' }).click();
  await expect(list.getByRole('group', { name: 'Delete?' })).toContainText('Delete Payroll Clerk?');
  await shot('tracker-delete');
  await page.getByRole('button', { name: 'Keep' }).click();
  await expect(item('Payroll Clerk')).toContainText('Orbit Freight');
  await page.getByRole('button', { name: 'Delete Payroll Clerk at Orbit Freight' }).click();
  await list.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(item('Payroll Clerk')).toHaveCount(0);
  await expect(tile('applied')).toHaveText('1');

  // Taken off the tracker, the job is back on the jobs list, to apply for again.
  await item('Financial Accountant').getByRole('button').first().click();
  await page.getByRole('button', { name: 'Delete application' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(tile('applied')).toHaveText('0');
  await page.getByRole('button', { name: 'Jobs', exact: true }).click();
  await expect(page.locator('.job-title', { hasText: 'Financial Accountant' })).toBeVisible();
});

test('fits the narrowest side panel', async () => {
  await page.setViewportSize({ width: 320, height: 900 });
  await autofill('Financial Accountant');
  await expect(page.getByText('✓ Greenhouse form found')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  await shot('narrow');
  await page.getByRole('button', { name: 'I submitted — add to tracker' }).click();
  await expect(page.getByText('✓ Added to your tracker')).toBeVisible();
  await page.getByRole('button', { name: 'Back to job' }).click();
  await expect(page.getByRole('status').filter({ hasText: '✓ Applied' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByRole('button', { name: 'Tracker' }).click();
  const list = page.getByRole('list', { name: 'All applications' });
  await expect(list).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  await shot('tracker-narrow');
  // Off the tracker again, for the tests that list the jobs.
  await list.getByRole('listitem').filter({ hasText: 'Financial Accountant' }).getByRole('button').first().click();
  await page.getByRole('button', { name: 'Delete application' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(list.getByRole('listitem').filter({ hasText: 'Financial Accountant' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Jobs', exact: true }).click();
  await page.setViewportSize({ width: 400, height: 900 });
});
