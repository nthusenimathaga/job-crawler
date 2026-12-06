# Job Crawler

**A Chrome extension that finds jobs in South Africa, ranks them against your CV, and fills in the application for
you to check and submit.** [jobcrawler.online](https://jobcrawler.online)

Every morning Job Crawler searches job boards, company career pages and the open web, scores each new job against the
person's profile with the reasons it fits and what's missing, and shows the best ones in a side panel beside the page
they're reading. On an application form, one button fills in their details, attaches their CV and drafts answers to the
questions. The person always presses Submit.

It's one TypeScript monorepo: the extension, an API, a background worker, the landing page and the scripts that run the
production server.

## What it does

- **Ranked jobs.** Thousands of listings narrowed to a shortlist by rules and vectors, then scored by Claude, with
  reasons and missing skills for each.
- **Several profiles.** A CV for each kind of work someone is after, parsed from PDF or Word into a profile they can edit.
- **Autofill.** Hand-written fill logic for Greenhouse, Lever, Ashby, Workday, SuccessFactors, PNet and Careers24, and
  an AI fallback for every other form. It follows an application across pages, tabs and sign-in steps.
- **Cover letters and follow-ups.** Drafts written from the CV and the job description, for the person to edit.
- **Tracker and alerts.** Every application in one place, follow-up reminders, and a notification when a new job
  scores over the mark they choose.
- **Billing.** A free tier with daily limits and a paid plan through PayFast, with usage metered per day.

## How it works

```mermaid
flowchart LR
  subgraph Browser
    P[Side panel<br/>React] <--> SW[Service worker]
    SW <--> CS[Content script<br/>form adapters]
  end
  SW -- access token --> API
  subgraph Server["One server in Johannesburg (Docker Compose)"]
    C[Caddy] --> API[API<br/>Express 5 + Mastra]
    API --> PG[(Postgres<br/>+ pgvector)]
    W[Worker<br/>pg-boss + Mastra workflows] --> PG
    API --> S3[(Garage<br/>S3 storage)]
    W --> S3
  end
  W -- job APIs, web search --> Sources[JSearch · Adzuna · Greenhouse<br/>Lever · Ashby · Tavily]
  API & W -- zero-retention --> OR[OpenRouter<br/>Claude + embeddings]
```

**Ranking** runs as a Mastra workflow per profile: rule filters (location, seniority, age) → a pgvector shortlist of
the top 30 → Claude scoring the shortlist in parallel → saved scores. A score lasts until the profile or the job
changes, so each run only pays for jobs that are new to that profile. Saving a job or marking it "not for me" nudges
the scores of similar jobs by up to 10 points. Pages found by web search are read by Claude once
and then only marked as still listed.

**Autofill** tries the adapter for the page's form builder first. Only the fields it can't place go to the AI, and the
page outline is scrubbed of the person's name, email and phone before it leaves the browser.

## Design decisions

| Decision | Why |
|---|---|
| The person always submits | Keeps clear of applicant-tracking bot detection and site terms, and keeps a human checking every answer. |
| Cheap before smart | Filters and embeddings do the bulk of the narrowing; only the shortlist reaches the model, which keeps cost per user low. |
| Adapters before AI | Known form builders are filled by deterministic code that can be tested; the model handles the long tail. |
| No secrets in the extension | Everything in `apps/extension` ships to users, so AI and job API keys live only on the server. The panel holds no tokens: only the service worker talks to the API. |
| Every route checks ownership | The user comes from the access token, never the request. Mastra's built-in routes can't check ownership, so `apps/api/src/mastra/routes.ts` allows only what's listed there. |
| Data stays in South Africa | Postgres and file storage run on one server in Johannesburg, for POPIA. The only text that leaves is sent for AI tasks, through OpenRouter to providers that keep none of it. |
| Self-hosted, not managed | One server running Docker Compose, built from the repo, with Caddy for TLS, nightly backups copied off-site and a deploy timer. Predictable cost and no vendor lock-in. |
| One language | TypeScript end to end, with Zod contracts shared by the extension, API and worker. |

## Stack

| Area | Tools |
|---|---|
| Extension | WXT, React 19, Manifest V3, Chrome side panel, PKCE sign-in with Google |
| API | Express 5, Mastra agents, Zod, Helmet, rate limiting, JWT (jose) |
| Worker | pg-boss queues, Mastra workflows, CV parsing from PDF and Word |
| Data | Postgres with pgvector, Drizzle ORM and migrations, Garage (S3) for CVs |
| AI | Claude and `text-embedding-3-large` through OpenRouter, zero data retention, structured output |
| Ops | Docker Compose, Caddy, systemd timers for deploys and backups, pino, Sentry |
| Quality | Vitest unit and integration tests against real Postgres and S3, Playwright end-to-end tests, GitHub Actions |

## Layout

| Path | What |
|---|---|
| `apps/extension` | Side panel, service worker, content script and the form-builder `adapters/` |
| `apps/api` | Sign-in, routes, Mastra agents for autofill, writing and the page guide |
| `apps/worker` | Job fetching, CV parsing and ranking workflows |
| `apps/site` | Landing page, privacy policy and terms, static behind nginx |
| `packages/db` | Drizzle schema, migrations, job queue, usage limits |
| `packages/contracts` | Zod schemas shared by the extension, API and worker |
| `packages/core` | Pure logic: scoring rules, field matching |
| `packages/llm` | Prompts and model settings for each agent |
| `packages/embeddings` | Vectors for profiles and jobs |
| `packages/storage` | S3 client for Garage |
| `packages/observability` | pino and Sentry |
| `packages/config` | Shared tsconfig and ESLint |
| `deploy` | The production server: see [`deploy/README.md`](deploy/README.md) |

## Testing

```bash
pnpm ci:local
```

Runs what CI runs: format, lint, typecheck, unit and integration tests against Postgres and MinIO in Docker, and the
Docker builds. The end-to-end suite loads the built extension in Chromium against the real API, Postgres, Mastra and a
local bucket, with only Google's sign-in page and the CV reader stood in. It covers sign-in, profiles, ranked jobs,
autofill on each supported form builder, collecting jobs from a list, and settings. Once:

```bash
pnpm --filter @job-crawler/extension exec playwright install chromium
```

Then:

```bash
pnpm --filter @job-crawler/extension e2e
```

## Run it locally

Needs Node 24, pnpm and Docker.

```bash
pnpm install
```

```bash
pnpm services:up
```

```bash
cp apps/api/.env.example apps/api/.env && cp apps/worker/.env.example apps/worker/.env
```

For real sign-in, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `apps/api/.env` (see "Google sign-in" in
[`deploy/README.md`](deploy/README.md)).

```bash
DATABASE_URL=postgres://jobcrawler:jobcrawler@localhost:54330/jobcrawler pnpm --filter @job-crawler/db migrate
```

```bash
pnpm dev
```

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → `apps/extension/.output/chrome-mv3-dev`.
Click the toolbar icon to open the side panel.

### Trying the AI without the extension

Both need `OPENROUTER_API_KEY` in `apps/worker/.env`.

Parse a CV and print the profile (stores nothing):

```bash
pnpm --filter @job-crawler/worker try-cv /path/to/cv.pdf
```

Fetch jobs, rank them for a CV as a throwaway user, and print the top 10. Needs Postgres with the migrations applied.
`JSEARCH_API_KEY` and `ADZUNA_APP_ID` + `ADZUNA_APP_KEY` add South African listings; without them it uses only the
public company boards. Add `--no-fetch` to rank against jobs already fetched.

```bash
pnpm --filter @job-crawler/worker try-jobs /path/to/cv.pdf
```

## License

[MIT](LICENSE)
