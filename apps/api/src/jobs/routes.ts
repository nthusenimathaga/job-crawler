import type { CollectedJobsSaved, JobData, JobDetail, JobName, PageJobSaved } from '@job-crawler/contracts';
import {
  COLLECTED_JOBS_PER_DAY,
  CollectedJobsRequest,
  PageJobRequest,
  JobFeedbackRequest,
  JobId,
  type JobList,
  JobListQuery,
  type JobSummary,
  ProfileId,
} from '@job-crawler/contracts';
import { dedupeKey, MAX_JOB_AGE_DAYS, sourcesFor, TIER_FLOORS } from '@job-crawler/core';
import { type Db, loadSettings, schema } from '@job-crawler/db';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { Router } from 'express';
import { takeAllowance } from '../billing/limits';
import { HttpError } from '../errors';

const { applications, jobFeedback, jobs, jobScores, profiles } = schema;

const noProfile = () => new HttpError(404, 'not_found', 'No such profile');
const noJob = () => new HttpError(404, 'not_found', 'No such job');

export interface JobDeps {
  db: Db;
  /** Queues a ranking ("Only when I ask") and a saved page's scoring. Without it, both answer 503. */
  sendJob?<N extends JobName>(name: N, data: JobData<N>): Promise<string | null>;
  now?: () => Date;
}

/**
 * /profiles/:id/jobs. Mounted after requireAuth. Jobs are shared, but what a profile thinks of them isn't: every route
 * first checks that the signed-in user owns the profile. Ranking happens on the worker's schedule, never from here.
 */
export function jobRoutes({ db, sendJob, now = () => new Date() }: JobDeps): Router {
  const router = Router();

  async function ownProfileId(req: { auth?: { userId: string }; params: Record<string, unknown> }): Promise<string> {
    const id = ProfileId.safeParse(req.params['id']);
    if (!id.success) throw noProfile();
    const [row] = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(eq(profiles.id, id.data), eq(profiles.userId, req.auth!.userId)));
    if (!row) throw noProfile();
    return row.id;
  }

  function jobIdOf(req: { params: Record<string, unknown> }): string {
    const id = JobId.safeParse(req.params['jobId']);
    if (!id.success) throw noJob();
    return id.data;
  }

  const iso = (date: Date | null) => date?.toISOString() ?? null;

  router.get('/profiles/:id/jobs', async (req, res) => {
    const profileId = await ownProfileId(req);
    const { filter, limit, offset } = JobListQuery.parse(req.query);
    const userId = req.auth!.userId;
    const settings = await loadSettings(db, userId);
    const sources = sourcesFor(settings.sources);
    const newest = new Date(now().getTime() - settings.maxJobAgeDays * 86_400_000).toISOString();

    const saved = sql`${jobFeedback.action} = 'saved'`;
    const oldest = new Date(now().getTime() - MAX_JOB_AGE_DAYS * 86_400_000).toISOString();
    // Not for me is gone from the list. A job that has closed goes too, unless the person saved it.
    // So do the sources switched off in settings, and jobs older than the person wants to see, unless saved.
    // A job they have applied for lives in the tracker instead, so it isn't applied for twice.
    const visible = and(
      eq(jobScores.profileId, profileId),
      sql`(${jobFeedback.action} is null or ${saved})`,
      sql`(${saved} or ${jobs.lastSeenAt} > ${oldest}::timestamptz)`,
      // Age from when Job Crawler first found it, as ranking counts it.
      sql`(${saved} or ${jobs.createdAt} > ${newest}::timestamptz)`,
      sources.length ? inArray(jobs.source, sources) : sql`false`,
      or(isNull(jobs.addedBy), eq(jobs.addedBy, userId)),
      sql`not exists (select 1 from ${applications} where ${applications.userId} = ${userId} and ${applications.jobId} = ${jobs.id})`,
    );
    const from = () =>
      db
        .select({
          all: sql<number>`count(*)::int`,
          high: sql<number>`(count(*) filter (where ${jobScores.score} >= ${TIER_FLOORS.High}))::int`,
          saved: sql<number>`(count(*) filter (where ${saved}))::int`,
        })
        .from(jobScores)
        .innerJoin(jobs, eq(jobs.id, jobScores.jobId))
        .leftJoin(jobFeedback, and(eq(jobFeedback.profileId, profileId), eq(jobFeedback.jobId, jobs.id)))
        .where(visible);
    const [counts] = await from();

    const chosen =
      filter === 'high' ? sql`${jobScores.score} >= ${TIER_FLOORS.High}` : filter === 'saved' ? saved : undefined;
    const rows = await db
      .select({
        id: jobs.id,
        source: jobs.source,
        title: jobs.title,
        company: jobs.company,
        location: jobs.location,
        remote: jobs.remote,
        salaryMin: jobs.salaryMin,
        salaryMax: jobs.salaryMax,
        postedAt: jobs.postedAt,
        score: jobScores.score,
        tier: jobScores.tier,
        reasons: jobScores.reasons,
        action: jobFeedback.action,
      })
      .from(jobScores)
      .innerJoin(jobs, eq(jobs.id, jobScores.jobId))
      .leftJoin(jobFeedback, and(eq(jobFeedback.profileId, profileId), eq(jobFeedback.jobId, jobs.id)))
      .where(and(visible, chosen))
      .orderBy(desc(jobScores.score), asc(jobs.id))
      .limit(limit)
      .offset(offset);

    const body: JobList = {
      jobs: rows.map(({ reasons, action, postedAt, ...row }): JobSummary => ({
        ...row,
        postedAt: iso(postedAt),
        reason: reasons[0] ?? null,
        saved: action === 'saved',
      })),
      counts: counts!,
    };
    res.json(body);
  });

  router.get('/profiles/:id/jobs/:jobId', async (req, res) => {
    const profileId = await ownProfileId(req);
    const jobId = jobIdOf(req);
    const [row] = await db
      .select({
        id: jobs.id,
        source: jobs.source,
        url: jobs.url,
        applyUrl: jobs.applyUrl,
        title: jobs.title,
        company: jobs.company,
        location: jobs.location,
        remote: jobs.remote,
        salaryMin: jobs.salaryMin,
        salaryMax: jobs.salaryMax,
        description: jobs.description,
        postedAt: jobs.postedAt,
        score: jobScores.score,
        tier: jobScores.tier,
        reasons: jobScores.reasons,
        missingKeywords: jobScores.missingKeywords,
        feedback: jobFeedback.action,
        appliedOn: applications.appliedAt,
      })
      .from(jobs)
      .leftJoin(jobScores, and(eq(jobScores.profileId, profileId), eq(jobScores.jobId, jobs.id)))
      .leftJoin(jobFeedback, and(eq(jobFeedback.profileId, profileId), eq(jobFeedback.jobId, jobs.id)))
      .leftJoin(applications, and(eq(applications.userId, req.auth!.userId), eq(applications.jobId, jobs.id)))
      .where(and(eq(jobs.id, jobId), or(isNull(jobs.addedBy), eq(jobs.addedBy, req.auth!.userId))));
    if (!row) throw noJob();
    const body: JobDetail = {
      ...row,
      postedAt: iso(row.postedAt),
      reasons: row.reasons ?? [],
      missingKeywords: row.missingKeywords ?? [],
    };
    res.json(body);
  });

  // Saved / not for me. It feeds the next ranking, not this one: scores change on the worker's schedule.
  router.put('/profiles/:id/jobs/:jobId/feedback', async (req, res) => {
    const profileId = await ownProfileId(req);
    const jobId = jobIdOf(req);
    const { action } = JobFeedbackRequest.parse(req.body);
    const [job] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), or(isNull(jobs.addedBy), eq(jobs.addedBy, req.auth!.userId))));
    if (!job) throw noJob();
    await db
      .insert(jobFeedback)
      .values({ profileId, jobId, action })
      .onConflictDoUpdate({ target: [jobFeedback.profileId, jobFeedback.jobId], set: { action } });
    res.status(204).end();
  });

  router.delete('/profiles/:id/jobs/:jobId/feedback', async (req, res) => {
    const profileId = await ownProfileId(req);
    await db.delete(jobFeedback).where(and(eq(jobFeedback.profileId, profileId), eq(jobFeedback.jobId, jobIdOf(req))));
    res.status(204).end();
  });

  const unavailable = () => new HttpError(503, 'unavailable', 'Jobs can’t be searched right now. Try again later.');

  // "Only when I ask": the refresh button asks for a ranking now. Scores are kept, so only new jobs cost a call.
  router.post('/profiles/:id/jobs/rank', async (req, res) => {
    const profileId = await ownProfileId(req);
    if (!sendJob) throw unavailable();
    await takeAllowance(db, req.auth!.userId, 'searches');
    await sendJob('jobs.rank', { profileId });
    res.status(202).end();
  });

  /** A job read off a page in the person's browser, kept as theirs alone. → its id. */
  async function savePageJob(userId: string, input: PageJobRequest) {
    const company = input.company || new URL(input.url).hostname.replace(/^www\./, '');
    const fields = {
      url: input.url,
      applyUrl: input.url,
      title: input.title,
      company,
      location: input.location,
      remote: /\bremote\b/i.test(input.location),
      description: input.description,
      lastSeenAt: now(),
      dedupeKey: dedupeKey({ company, title: input.title, location: input.location }),
      embedding: null,
    };
    const [job] = await db
      .insert(jobs)
      .values({ source: 'page', externalId: `${userId}:${input.url}`, addedBy: userId, ...fields })
      .onConflictDoUpdate({ target: [jobs.source, jobs.externalId], set: fields })
      .returning({ id: jobs.id });
    return job!.id;
  }

  // "Pages I visit": the job on the person's tab, theirs alone, saved, and scored by the worker shortly.
  router.post('/profiles/:id/jobs/from-page', async (req, res) => {
    const profileId = await ownProfileId(req);
    if (!sendJob) throw unavailable();
    const userId = req.auth!.userId;
    const jobId = await savePageJob(userId, PageJobRequest.parse(req.body));
    await db
      .insert(jobFeedback)
      .values({ profileId, jobId, action: 'saved' })
      .onConflictDoUpdate({ target: [jobFeedback.profileId, jobFeedback.jobId], set: { action: 'saved' } });
    await sendJob('jobs.page-saved', { profileId });
    res.status(201).json({ jobId } satisfies PageJobSaved);
  });

  // Jobs collected from a list in the person's browser: added for them alone, up to a day's share, then ranked.
  router.post('/profiles/:id/jobs/collected', async (req, res) => {
    const profileId = await ownProfileId(req);
    if (!sendJob) throw unavailable();
    const userId = req.auth!.userId;
    const input = CollectedJobsRequest.parse(req.body);
    const since = new Date(now().getTime() - 86_400_000);
    const [today] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(eq(jobs.source, 'page'), eq(jobs.addedBy, userId), gt(jobs.createdAt, since)));
    const room = Math.max(0, COLLECTED_JOBS_PER_DAY - (today?.count ?? 0));
    const taken = input.jobs.slice(0, room);
    for (const job of taken) await savePageJob(userId, job);
    if (taken.length) await sendJob('jobs.page-saved', { profileId });
    res
      .status(201)
      .json({ saved: taken.length, limited: taken.length < input.jobs.length } satisfies CollectedJobsSaved);
  });

  return router;
}
