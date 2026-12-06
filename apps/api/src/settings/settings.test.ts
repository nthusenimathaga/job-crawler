import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Alerts,
  DEFAULT_SETTINGS,
  EMPTY_PROFILE_DATA,
  type JobData,
  JobList,
  type JobName,
  type JobSource,
  ErrorResponse,
  COLLECTED_JOBS_PER_DAY,
  CollectedJobsSaved,
  PageJobSaved,
  Settings,
} from '@job-crawler/contracts';
import { createDatabase, type Database, ping, schema } from '@job-crawler/db';
import { createTestDatabase, postgresAvailable, type TestDatabase } from '@job-crawler/db/testing';
import type { Storage } from '@job-crawler/storage';
import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { makeUnlimited } from '../test-billing';
import { CONSENTED } from '../test-consent';
import { AccessTokens } from '../auth/tokens';

const available = await postgresAvailable();
const SECRET = 'x'.repeat(32);
const PUBLIC_URL = 'http://api.test';
const NOW = new Date('2026-11-09T08:00:00Z');
const DAY = 86_400_000;
const { applications, jobFeedback, jobs, jobScores, profiles, users } = schema;

describe.skipIf(!available)('settings, alerts and delete my data (Postgres)', () => {
  let testDb: TestDatabase;
  let database: Database;
  let server: Server;
  let base: string;
  const objects = new Map<string, string>();
  const sent: { name: string; data: unknown }[] = [];

  const storage = {
    bucket: 'test',
    presignPut: async () => 'https://bucket.test/put',
    presignGet: async () => 'https://bucket.test/get',
    get: async (key) => (objects.has(key) ? Buffer.from(objects.get(key)!) : null),
    head: async () => null,
    put: async (key, body) => void objects.set(key, String(body)),
    delete: async (key) => void objects.delete(key),
    deletePrefix: async (prefix) => {
      let count = 0;
      for (const key of [...objects.keys()].filter((k) => k.startsWith(prefix))) {
        objects.delete(key);
        count++;
      }
      return count;
    },
    ensureBucket: async () => {},
    allowBrowserAccess: async () => {},
  } satisfies Storage;

  const sendJob = async <N extends JobName>(name: N, data: JobData<N>) => {
    sent.push({ name, data });
    return 'job-id';
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase(testDb.url, { max: 3 });
    const app = createApp({
      logger: pino({ level: 'silent' }),
      version: 'test',
      checkDb: () => ping(database.db),
      auth: { db: database.db, publicUrl: PUBLIC_URL, jwtSecret: SECRET, extensionIds: ['a'.repeat(32)] },
      profiles: { db: database.db, storage, sendJob },
      jobs: { db: database.db, sendJob, now: () => NOW },
      applications: { db: database.db, storage, now: () => NOW },
      settings: { db: database.db, storage, now: () => NOW },
    });
    await new Promise<void>((resolve) => (server = app.listen(0, () => resolve())));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await database?.close();
    await testDb?.drop();
  });

  async function signIn() {
    const [user] = await database.db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com`, ...CONSENTED })
      .returning();
    const [profile] = await database.db
      .insert(profiles)
      .values({ userId: user!.id, name: 'Finance', isActive: true, data: EMPTY_PROFILE_DATA })
      .returning();
    const token = await new AccessTokens(SECRET, PUBLIC_URL).sign({ userId: user!.id, sessionId: crypto.randomUUID() });
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { userId: user!.id, profileId: profile!.id, call };
  }

  /** A job scored for the profile. */
  async function scored(
    profileId: string,
    { source = 'jsearch', score = 70, foundDaysAgo = 1, scoredAt = NOW, addedBy = null as string | null } = {},
  ) {
    const [job] = await database.db
      .insert(jobs)
      .values({
        source: source as JobSource,
        externalId: crypto.randomUUID(),
        url: 'https://example.com/job',
        applyUrl: 'https://example.com/apply',
        title: `Clerk ${source} ${score}`,
        company: 'Acme',
        location: 'Durban',
        remote: false,
        description: 'Clerk work.',
        postedAt: new Date(NOW.getTime() - foundDaysAgo * DAY),
        createdAt: new Date(NOW.getTime() - foundDaysAgo * DAY),
        lastSeenAt: NOW,
        dedupeKey: crypto.randomUUID(),
        addedBy,
      })
      .returning();
    await database.db.insert(jobScores).values({
      profileId,
      jobId: job!.id,
      baseScore: score,
      score,
      tier: score >= 75 ? 'High' : 'Medium',
      reasons: ['Fits'],
      missingKeywords: [],
      profileHash: 'h',
      createdAt: scoredAt,
    });
    return job!.id;
  }

  const listed = async (call: (m: string, p: string) => Promise<Response>, profileId: string) =>
    JobList.parse(await (await call('GET', `/profiles/${profileId}/jobs`)).json()).jobs.map((j) => j.id);

  it('starts from the mockup’s choices, and keeps what is changed', async () => {
    const { call, userId } = await signIn();
    expect(Settings.parse(await (await call('GET', '/settings')).json())).toEqual(DEFAULT_SETTINGS);
    // Twice a day is the unlimited plan's.
    const free = await call('PUT', '/settings', { search: 'twice' });
    expect(free.status).toBe(402);
    expect(ErrorResponse.parse(await free.json()).error.code).toBe('plan_limit');
    await makeUnlimited(database.db, userId);
    const res = await call('PUT', '/settings', { sources: { adzuna: false }, search: 'twice', alertScore: null });
    expect(Settings.parse(await res.json())).toEqual({
      ...DEFAULT_SETTINGS,
      sources: { ...DEFAULT_SETTINGS.sources, adzuna: false },
      search: 'twice',
      alertScore: null,
    });
    expect(Settings.parse(await (await call('GET', '/settings')).json()).search).toBe('twice');
    for (const body of [{ alertScore: 70 }, { maxJobAgeDays: 3 }, { search: 'hourly' }]) {
      expect((await call('PUT', '/settings', body)).status).toBe(400);
    }
  });

  it('lists only the sources switched on, within the age chosen, and nobody else’s saved pages', async () => {
    const { userId, profileId, call } = await signIn();
    const other = await signIn();
    const jsearch = await scored(profileId);
    const adzuna = await scored(profileId, { source: 'adzuna' });
    const board = await scored(profileId, { source: 'greenhouse' });
    const old = await scored(profileId, { foundDaysAgo: 20 });
    const mine = await scored(profileId, { source: 'page', addedBy: userId });
    const theirs = await scored(profileId, { source: 'page', addedBy: other.userId });

    // Pages are off at first; 14 days.
    expect(new Set(await listed(call, profileId))).toEqual(new Set([jsearch, adzuna, board]));
    await call('PUT', '/settings', { sources: { adzuna: false, pages: true }, maxJobAgeDays: 30 });
    expect(new Set(await listed(call, profileId))).toEqual(new Set([jsearch, board, old, mine]));
    expect(theirs).toBeDefined();
    // Another's page isn't there to open either.
    expect((await call('GET', `/profiles/${profileId}/jobs/${theirs}`)).status).toBe(404);
    // A saved job stays, however old.
    await call('PUT', '/settings', { maxJobAgeDays: 7 });
    await call('PUT', `/profiles/${profileId}/jobs/${old}/feedback`, { action: 'saved' });
    expect(new Set(await listed(call, profileId))).toEqual(new Set([jsearch, board, old, mine]));
  });

  it('saves the job on a page for its person alone, and asks the worker to score it', async () => {
    const { userId, profileId, call } = await signIn();
    sent.length = 0;
    const page = {
      url: 'https://careers.example.co.za/jobs/42',
      title: 'Creditors Clerk',
      company: '',
      location: 'Cape Town',
      description: 'Reconcile supplier statements.',
    };
    const res = await call('POST', `/profiles/${profileId}/jobs/from-page`, page);
    expect(res.status).toBe(201);
    const { jobId } = PageJobSaved.parse(await res.json());
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job).toMatchObject({
      source: 'page',
      addedBy: userId,
      company: 'careers.example.co.za',
      title: 'Creditors Clerk',
    });
    const [feedback] = await database.db.select().from(jobFeedback).where(eq(jobFeedback.jobId, jobId));
    expect(feedback).toMatchObject({ profileId, action: 'saved' });
    expect(sent).toEqual([{ name: 'jobs.page-saved', data: { profileId } }]);

    // Saved again: the same job.
    const again = PageJobSaved.parse(await (await call('POST', `/profiles/${profileId}/jobs/from-page`, page)).json());
    expect(again.jobId).toBe(jobId);
    expect((await call('POST', `/profiles/${profileId}/jobs/from-page`, { ...page, url: 'javascript:x' })).status).toBe(
      400,
    );

    expect((await call('POST', `/profiles/${profileId}/jobs/rank`)).status).toBe(202);
    expect(sent.at(-1)).toEqual({ name: 'jobs.rank', data: { profileId } });
    const other = await signIn();
    expect((await other.call('POST', `/profiles/${profileId}/jobs/rank`)).status).toBe(404);
  });

  it('adds the jobs collected from a list for their person alone, unsaved, up to a day’s share', async () => {
    const { userId, profileId, call } = await signIn();
    sent.length = 0;
    const job = (n: number) => ({
      url: `https://work.example.com/jobs/${n}`,
      title: `AI Trainer ${n}`,
      company: 'Example AI',
      location: 'Remote',
      description: 'Review model answers.',
    });
    const res = await call('POST', `/profiles/${profileId}/jobs/collected`, { jobs: [job(1), job(2)] });
    expect(res.status).toBe(201);
    expect(CollectedJobsSaved.parse(await res.json())).toEqual({ saved: 2, limited: false });
    const rows = await database.db.select().from(jobs).where(eq(jobs.addedBy, userId));
    expect(rows.map((r) => [r.source, r.title, r.remote]).sort()).toEqual([
      ['page', 'AI Trainer 1', true],
      ['page', 'AI Trainer 2', true],
    ]);
    // Ranked like any other job, not saved.
    expect(await database.db.select().from(jobFeedback).where(eq(jobFeedback.profileId, profileId))).toEqual([]);
    expect(sent).toEqual([{ name: 'jobs.page-saved', data: { profileId } }]);

    // A day's share: the jobs past it aren't added.
    await database.db.execute(sql`
      insert into jobs (source, external_id, url, apply_url, title, company, location, remote, description, dedupe_key, added_by)
      select 'page', ${userId} || ':filler' || n, 'https://x.example/' || n, 'https://x.example/' || n, 'Filler', 'X', '', false, 'd', 'filler' || n, ${userId}::uuid
      from generate_series(1, ${COLLECTED_JOBS_PER_DAY - 3}) as n`);
    const full = await call('POST', `/profiles/${profileId}/jobs/collected`, { jobs: [job(3), job(4)] });
    expect(CollectedJobsSaved.parse(await full.json())).toEqual({ saved: 1, limited: true });
    expect((await call('POST', `/profiles/${profileId}/jobs/collected`, { jobs: [] })).status).toBe(400);
    const other = await signIn();
    expect((await other.call('POST', `/profiles/${profileId}/jobs/collected`, { jobs: [job(5)] })).status).toBe(404);
  });

  it('alerts on new jobs over the alert score, and on follow-ups due', async () => {
    const { profileId, call } = await signIn();
    const since = new Date(NOW.getTime() - 3_600_000);
    await scored(profileId, { score: 90, scoredAt: new Date(since.getTime() - 60_000) }); // before
    const fresh = await scored(profileId, { score: 88, scoredAt: new Date(NOW.getTime() - 60_000) });
    await scored(profileId, { score: 75, scoredAt: NOW }); // not over 75
    await scored(profileId, { source: 'adzuna', score: 95, scoredAt: NOW });
    await call('PUT', '/settings', { sources: { adzuna: false } });
    await call('POST', '/applications', { title: 'Bookkeeper', company: 'Protea', appliedAt: '2026-10-01' });
    await call('POST', '/applications', { title: 'Clerk', company: 'Acme', appliedAt: '2026-10-01', status: 'closed' });

    const res = await call('GET', `/alerts?since=${encodeURIComponent(since.toISOString())}`);
    const alerts = Alerts.parse(await res.json());
    expect(alerts.jobs.map((j) => j.id)).toEqual([fresh]);
    expect(alerts.followUpsDue).toBe(1);
    expect(alerts.checkedAt).toBe(NOW.toISOString());

    await call('PUT', '/settings', { alertScore: null });
    const none = Alerts.parse(
      await (await call('GET', `/alerts?since=${encodeURIComponent(since.toISOString())}`)).json(),
    );
    expect(none.jobs).toEqual([]);
    expect((await call('GET', '/alerts')).status).toBe(400);
  });

  it('deletes everything of the person’s, and nothing of anyone else’s', async () => {
    const { userId, profileId, call } = await signIn();
    const other = await signIn();
    await scored(profileId, { source: 'page', addedBy: userId });
    const shared = await scored(profileId);
    await call('POST', '/applications', { title: 'Bookkeeper', company: 'Protea' });
    await call('PUT', '/settings', { search: 'manual' });
    objects.set(`cv/${userId}/${profileId}/cv`, 'CV');
    objects.set(`cover/${userId}/${profileId}/x.txt`, 'Letter');
    objects.set(`applications/${userId}/y.txt`, 'Letter');
    objects.set(`cv/${other.userId}/${other.profileId}/cv`, 'Their CV');
    await database.db.execute(sql`create schema if not exists mastra`);
    await database.db.execute(
      sql`create table if not exists mastra.test_runs ("runId" text, "resourceId" text, snapshot text)`,
    );
    await database.db.execute(
      sql`insert into mastra.test_runs values ('a', ${userId}, 'answers'), ('b', ${other.userId}, 'theirs')`,
    );

    expect((await call('DELETE', '/me')).status).toBe(204);

    expect(await database.db.select().from(users).where(eq(users.id, userId))).toEqual([]);
    expect(await database.db.select().from(profiles).where(eq(profiles.userId, userId))).toEqual([]);
    expect(await database.db.select().from(applications).where(eq(applications.userId, userId))).toEqual([]);
    expect(await database.db.select().from(jobs).where(eq(jobs.addedBy, userId))).toEqual([]);
    // Shared jobs stay for everyone else.
    expect(await database.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, shared))).toHaveLength(1);
    expect([...objects.keys()].filter((key) => key.includes(userId))).toEqual([]);
    expect(objects.has(`cv/${other.userId}/${other.profileId}/cv`)).toBe(true);
    const { rows } = await database.db.execute<{ runId: string }>(sql`select "runId" from mastra.test_runs`);
    expect(rows.map((r) => r.runId)).toEqual(['b']);
    // Signed out: the user is gone, and so are their sessions.
    expect((await call('GET', '/me')).status).toBe(401);
    expect((await other.call('GET', '/settings')).status).toBe(200);
  });
});
