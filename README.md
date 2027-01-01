<div align="center">

# khanos.backend

**Layered TypeScript Express 5 REST API powering short links, bilingual blog publishing, GitHub commit search, and distributed rate limiting.**

[Live API (Vercel)](https://khanos-backend.vercel.app/api/) · [Frontend Portfolio](https://www.epilef.app) · [Frontend Repo](https://github.com/Khanos/khanos.frontend)

[![Node.js](https://img.shields.io/badge/Node.js-24.x-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.1-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Express](https://img.shields.io/badge/Express-5.3-000000?logo=express&logoColor=white)](https://expressjs.com)
[![MongoDB](https://img.shields.io/badge/Mongoose-9.13-47A248?logo=mongodb&logoColor=white)](https://mongoosejs.com)
[![Redis](https://img.shields.io/badge/Redis-6.4-DC382D?logo=redis&logoColor=white)](https://redis.io)
[![Zod](https://img.shields.io/badge/Zod-4.6-3E67B1?logo=zod&logoColor=white)](https://zod.dev)
[![Jest](https://img.shields.io/badge/Jest-30.5-C21325?logo=jest&logoColor=white)](https://jestjs.io)
[![License: LGPL-3.0](https://img.shields.io/badge/License-LGPL_3.0-blue.svg)](LICENSE)

</div>

---

Production REST API behind [`khanos.frontend`](https://github.com/Khanos/khanos.frontend). Runs natively on Node 24 TypeScript (`vercel.json` Fluid Compute or standalone `server.ts`), built with strict layer separation, fail-closed security boundaries, and a 99% test coverage gate.

## Why This Project Stands Out

- **Layered Express 5 architecture with dual runtimes**: Controllers, services, middlewares, and Mongoose models stay isolated under `src/api/`. `createApp.ts` exports a side-effect-free app factory, `server.ts` + `lifecycle.ts` manage standalone startup/graceful draining, and `vercelRuntime.ts` wraps lazy, idempotent readiness for Vercel Fluid Compute.
- **Defense-in-depth rate limiting with IPv6 `/56` grouping**: Custom Redis/memory counter middleware (`src/api/middlewares/urlRateLimit.ts`) normalizes IPv4, IPv4-mapped IPv6, and IPv6 `/56` subnets (`normalizeIpKey` in `src/api/utils/index.ts`), enforces independent anonymous, relay, owner, GitHub, and safety-ceiling budgets, and fails closed with HTTP 503 when the store is unavailable.
- **Shared frontend admission & owner token relay**: `POST /api/admission` (`src/api/middlewares/admission.ts`) shares the backend's Redis instance with `khanos.frontend` under a dedicated `RATE_LIMIT_SECRET`, while `src/api/middlewares/ownerAuth.ts` verifies server-relayed `OWNER_API_TOKEN` bearer credentials independently of frontend CORS or login state.
- **Safe observability & request cancellation**: Every request receives a UUID `X-Request-ID`, attaches an `AbortController` (`req.dependencySignal`) to abort outbound calls on client disconnect, and emits structured JSON logs that strip raw URLs, credentials, headers, and provider bodies.
- **99% coverage gate & disposable MongoDB CI**: Jest 30 (`@swc/jest`) enforces 99% statements, branches, functions, and lines (`jest.config.js`), runs integration tests against an isolated disposable `mongod` binary with checksum verification in CI, and gates PRs on `tsc --noEmit`, `oxlint --type-aware`, `oxfmt --check`, `knip`, and `npm audit`.

## System Architecture

Paired full-stack showcase: **[khanos.frontend](https://github.com/Khanos/khanos.frontend)** (Astro 7 SSR + React Islands) ↔ **[khanos.backend](https://github.com/Khanos/khanos.backend)** (this repo).

```mermaid
flowchart LR
  Browser["Browser (EN/ES Client)"]
  FE["khanos.frontend\n(Astro 7 SSR · Vercel)"]
  BE["khanos.backend\n(Express 5 · Vercel Fluid Compute)"]
  Mongo[("MongoDB\n(URLs & Blog Posts)")]
  Redis[("Redis\n(Shared Rate Limits)")]
  GH["GitHub REST API\n(Public Commits)"]

  Browser -->|"GET /api/github/* · GET /api/url/:id"| BE
  Browser -->|"HTTPS Pages & Admin UI"| FE
  FE -->|"Bearer OWNER_API_TOKEN (URL/Blog Admin & Relay)"| BE
  FE -->|"POST /api/admission (RATE_LIMIT_SECRET)"| BE
  BE -->|"Mongoose 9 (Verified Indexes)"| Mongo
  BE -->|"Atomic Counters (IPv6 /56)"| Redis
  BE -->|"5s Timeout + 2-Attempt Retry + Cache"| GH
```

## Tech Stack

| Layer              | Technology                                                                   | Notes                                                                 |
| ------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Runtime & Language | Node.js `24.x`, npm `11.x`, TypeScript `^7.1.2`                              | Native ESM (`"type": "module"`) with direct `.ts` execution           |
| HTTP & Security    | Express `^5.3.0`, `helmet` `^9.0.0`, `cors` `^2.8.6`, `compression` `^1.8.2` | Scoped CORS, bounded JSON/urlencoded payloads, `X-Request-ID`         |
| Data & Validation  | Mongoose `^9.13.6`, Redis `^6.4.0`, Zod `^4.6.7`                             | Verified uniqueness indexes on startup; strict config & input parsing |
| Deployment         | Vercel Fluid Compute (`vercel.json`, `vercelRuntime.ts`)                     | Also runnable as a standalone Node server (`server.ts`)               |
| Testing & Quality  | Jest `^30.5.2`, `@swc/jest`, Supertest, `oxlint`, `oxfmt`, `knip`            | 99% coverage threshold + disposable MongoDB 8 integration suite       |

## API Endpoints

All API routes are mounted under `/api/` (see `createApp.ts` and `src/api/routes/index.ts`). `GET /api/` returns the JSON route catalog.

| Endpoint                                                                                                              | Access                | Purpose                                                          |
| --------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------- |
| `GET /health/live` · `GET /health/ready`                                                                              | Public (Exempt)       | Process liveness and MongoDB/Redis/drain readiness probes        |
| `GET /api/`                                                                                                           | Public                | JSON route catalog                                               |
| `GET /api/github/getCommits/:word`                                                                                    | Public (Origin CORS)  | Search public GitHub commit messages by quoted phrase            |
| `GET /api/github/getCommitsByRepoAndOwner/:owner/:repo`                                                               | Public (Origin CORS)  | List commits for a specific public repository                    |
| `GET /api/url/:short_url`                                                                                             | Public / Relay Bearer | Resolve canonical or legacy 4-digit padded numeric short links   |
| `GET /api/url` · `POST /api/url/create` · `DELETE /api/url/delete/:short_url`                                         | Owner Bearer          | Cursor-paginated URL listing, creation, and deletion             |
| `GET /api/blog` · `GET /api/blog/:slug`                                                                               | Public                | List published blog summaries and fetch individual posts         |
| `GET /api/blog/admin` · `GET /api/blog/admin/:id` · `POST /api/blog` · `PATCH /api/blog/:id` · `DELETE /api/blog/:id` | Owner Bearer          | Manage drafts, scheduled posts, and published blog entries       |
| `POST /api/admission`                                                                                                 | `RATE_LIMIT_SECRET`   | Shared Redis rate-limit admission endpoint for `khanos.frontend` |
| `ALL /api/gemini` · `/api/gemini/*`                                                                                   | Retired (`410 Gone`)  | Returns `{ "error": "Google Gemini API has been retired." }`     |

## Quick Start

Requires **Node.js 24.x**, **npm 11.x**, and a local MongoDB 8 instance (or `MONGOD_BIN` for tests).

```sh
git clone https://github.com/Khanos/khanos.backend.git
cd khanos.backend
npm ci --no-audit --no-fund
cp .env.example .env   # set OWNER_API_TOKEN (32-256 random ASCII chars) and DB config
npm run dev
```

## Scripts

| Command                                      | Purpose                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `npm start`                                  | Boot standalone server (`node server.ts`; rejects `TEST=true`)           |
| `npm run dev`                                | Run standalone server in `node --watch` mode                             |
| `npm test`                                   | Run Jest suite with 99% coverage enforcement (`--runInBand` recommended) |
| `npm run test:watch`                         | Watch mode for focused test iteration                                    |
| `npm run test:integration`                   | Run MongoDB URL integration suite (`tests/integration/urls.test.ts`)     |
| `npm run test:redis`                         | Run Redis integration checks (`tests/integration/redis.integration.ts`)  |
| `npm run typecheck`                          | Run TypeScript compiler checks (`tsc --noEmit`)                          |
| `npm run lint`                               | Run type-aware `oxlint --type-aware --deny-warnings`                     |
| `npm run format` / `npm run format:check`    | Format or verify formatting with `oxfmt`                                 |
| `npm run knip`                               | Detect unused files, exports, and dependencies                           |
| `npm run blog:check` / `npm run blog:import` | Validate or import blog content sources (`scripts/blog-import.ts`)       |

## Project Structure

```text
app.ts                  # Vercel Fluid Compute entrypoint wrapping createVercelApp
createApp.ts            # Side-effect-free Express 5 app factory
server.ts               # Standalone process entrypoint (loads config + starts lifecycle)
lifecycle.ts            # Startup index checks, HTTP timeouts, and bounded SIGTERM draining
vercelRuntime.ts        # Lazy, idempotent MongoDB + Redis initialization for Vercel
config.ts               # Validated environment configuration parser
db.ts                   # MongoDB connection and required index verification
rateLimitStore.ts       # Memory and Redis atomic counter store implementations
redisConnection.ts      # Shared Redis client connection and TLS management
logger.ts               # Structured JSON logger with AsyncLocalStorage request context
src/api/
├── controllers/        # MainController.ts, GithubController.ts, UrlShortenerController.ts, BlogController.ts
├── middlewares/        # admission.ts, errorHandler.ts, ownerAuth.ts, urlRateLimit.ts
├── models/             # UrlModel.ts, BlogPostModel.ts
├── routes/             # index.ts, docs.ts
├── services/           # GithubService.ts, UrlShortenerService.ts, BlogService.ts
└── utils/              # ApiError.ts, blog.ts, index.ts (validateUrl, shortCode, normalizeIpKey), mongo.ts
scripts/                # blog-import.ts, blog-source.ts, url-index-migration.ts, url-preflight.ts
tests/                  # Unit, controller, service, middleware, model, and disposable-MongoDB integration suites
docs/                   # Security, Redis cost analysis, URL migration, and blog rollout runbooks
```

---

## Reference & Operations

<details>
<summary><strong>Configuration, Startup, Migrations & Graceful Shutdown</strong></summary>

Use Node **24.x** and npm **11.x**. Copy `.env.example` to `.env`, supply a random `OWNER_API_TOKEN` locally, and configure the target MongoDB database. Never store `OWNER_API_TOKEN` in browser code, logs, chat, examples, or Git. `OWNER_API_TOKEN` must be 32-256 non-whitespace ASCII characters (generate at least 32 random bytes locally).

- **Environment & Binding**: `NODE_ENV` is authoritative; `ENV` is an optional legacy alias that must match when both are present. Production uses `DB_NAME`; development uses `TEST_DB_NAME` (no fallback between them). `BIND_HOST` sets the listener bind address (default `0.0.0.0`); the old log-only `HOST` variable is retired. `PORT` defaults to `3000`. Numeric configuration is parsed and range checked.
- **GitHub Upstream**: Uses `GITHUB_API_URL` (HTTPS ending in `/`), a 5-second total request deadline (`GITHUB_TIMEOUT_MS`), optional public-read `GITHUB_TOKEN`, in-memory response caching (`GITHUB_CACHE_TTL_MS`, default `120000`), and at most two attempts for network failures or upstream 502/503/504. Rate limits, other HTTP failures, bad JSON, and cancellations are not retried. Browser CORS origins for `/api/github/*` are restricted via `GITHUB_ALLOWED_ORIGINS`.
- **Rate Limit Storage & Proxy Trust**: Explicit deployment configuration is required before starting a release. Use `RATE_LIMIT_STORE=memory` with `RATE_LIMIT_SINGLE_PROCESS=true` only for a verified single-process deployment. Multi-instance deployments (Vercel Fluid Compute or multi-dyno Heroku) must use `RATE_LIMIT_STORE=redis` with `REDIS_URL`. Missing/unsafe settings or failed Redis connections fail startup. Self-signed managed Redis TLS requires explicit `REDIS_TLS_REJECT_UNAUTHORIZED=false` while keeping TLS encryption enabled. `RATE_LIMIT_PROXY_MODE` supports `cidr` (default, with `TRUSTED_PROXY_CIDRS`), `vercel`, or `heroku` (trusting one verified platform edge hop). See [URL security and limiter operations](docs/url-security.md).
- **Database Index Preflight**: Startup awaits MongoDB and verifies uniqueness indexes before accepting traffic; it never creates them automatically. Missing indexes fail startup with `URL_INDEXES_MISSING` or `BLOG_INDEXES_MISSING`. Before running against existing data, follow [read-only preflight and index migration](docs/url-integrity-migration.md). `node scripts/url-index-migration.ts` is read-only by default; `--apply` creates only missing approved indexes after preflight against a backed-up, quiesced database.
- **Runtime Entrypoints & Shutdown**: `createApp.ts` has no configuration, database, or listener side effects. `server.ts` loads config and starts `lifecycle.ts`. `app.ts` exports the Vercel Fluid Compute handler via `vercelRuntime.ts`. `TEST=true` is an app-factory testing flag that disables rate limiting and is rejected by `npm start` and production. Signals drain active requests, then close MongoDB and the shared Redis connection within `SHUTDOWN_TIMEOUT_MS` (default 10 seconds); failed bounded cleanup logs a safe outcome and exits nonzero. HTTP headers and requests enforce bounded timeouts.

</details>

<details>
<summary><strong>Frontend Admission & Multi-Bucket Rate Limiting</strong></summary>

`POST /api/admission` uses the backend's shared counter/Redis connection for five independent `khanos.frontend` buckets:

- **Aggregate owner**: 5000 requests / minute
- **Per-IP owner**: 120 requests / minute
- **Failed owner**: 20 requests / 10 minutes
- **Public resolver**: 60 requests / minute
- **Upload authorization**: 30 grants / hour per environment by default

See [resource budgets and recovery](docs/resource-budgets.md) for deployment settings.

Configure an independent server-only `RATE_LIMIT_SECRET` matching Vercel; it grants admission access only, never owner operations. Leaving it unset disables `/api/admission` safely with HTTP 503. The authenticated frontend asserts only Vercel's validated ingress IP, never arbitrary visitor forwarding headers. IPv6 `/56` grouping and hashed keys remain active. Authenticated admission pays the shared emergency ceiling (`RATE_LIMIT_SAFETY_MAX`, default 5000) and its frontend bucket while bypassing the unrelated per-egress-IP API quota. No extra Redis service, Vercel Firewall rule, or Vercel plan upgrade is required. See [operations and backend-first rollout](docs/url-security.md#frontend-admission).

</details>

<details>
<summary><strong>API Contracts, Security Boundaries, Observability & Retirements</strong></summary>

- **Google Gemini Retirement**: Legacy `/api/gemini` and `/api/gemini/*` endpoints respond with HTTP **410 Gone** and `{ "error": "Google Gemini API has been retired." }` without parsing request bodies. The backend no longer calls Google, accepts image uploads, or stores chat sessions.
- **URL Shortener Contracts**: Create, list, and delete require `Authorization: Bearer <OWNER_API_TOKEN>`. Public lookup remains `GET /api/url/:short_url` (no cookies, sessions, uploads, or generation). Successful create/reuse, lookup, and delete return HTTP 200 document responses with internal `__v` omitted. Existing numeric codes stay valid; new codes use a random 47-bit space. Original URL reuse is global and exact (no case/path/query normalization). Inputs must be absolute HTTP(S) strings up to 2048 chars with no embedded userinfo, whitespace, or control characters. Codes accept canonical nonnegative safe integer strings and legacy four-digit zero padding (e.g., `0042` resolves `42`). All URL responses set `Cache-Control: no-store` and `Vary: Authorization`. Listing returns `{ error: false, message: "URLs found", data: [...], pagination: { limit, next } }` with default `limit=25` (max `100`), live cursor pagination via `after=<next>` ordered by immutable `_id`. Short links and destinations are public; never store confidential URLs behind short codes.
- **Blog Contracts**: Published posts are served at `/api/blog` and `/api/blog/:slug`. Owner-only `GET /api/blog/admin`, `GET /api/blog/admin/:id`, `POST /api/blog`, `PATCH /api/blog/:id`, and `DELETE /api/blog/:id` manage drafts and scheduled posts using owner bearer auth and `Cache-Control: no-store`. Follow [blog architecture and rollout](docs/blog.md) to import data and create the blog uniqueness index before releasing.
- **GitHub Contracts**: `GET /api/github/getCommits/:word` searches public commit messages as a quoted phrase (quotes, backslashes, and control characters are rejected) and returns GitHub's `{ total_count, incomplete_results, items, ... }` payload. `GET /api/github/getCommitsByRepoAndOwner/:owner/:repo` preserves the array response shape. Both accept `page` (`1`-`1000`) and `per_page` (`1`-`100`, default `30`). No upstream pagination links/headers or private-repo auth are exposed. See [GitHub commit search](https://docs.github.com/en/search-github/searching-on-github/searching-commits).
- **Error Envelope & Rate Limit Behavior**: Shared JSON API errors return `{ error: <safe message>, code, requestId }` with HTTP 400 (invalid input/JSON), 404 (missing records/routes), 413 (oversized bodies), 415 (unsupported encoding), 429 (rate limited with uncached bounded delta-seconds `Retry-After`), 500 (unexpected failure), 503 (DB unavailability or uncached `RATE_LIMIT_UNAVAILABLE` with no local fallback), and classified GitHub errors (404/502/503/504). Missing/invalid optional bearer on public URL lookup falls back to anonymous access.
- **Health & Structured Logging**: Every request gets a generated `X-Request-ID`. Structured logs record only request IDs, route templates, methods, status/duration, and safe dependency operation outcomes; they exclude raw URLs, search text, original URLs, headers, cookies, credentials, and exception/provider bodies. `GET /health/live` reports process liveness and `GET /health/ready` reports MongoDB/Redis/drain readiness; both are exempt from rate limits and never expose configuration or GitHub availability. Unrelated routes retain 50 requests per 5 minutes per client; URL anonymous lookup, authenticated relay, owner operations, and `/api/github/*` have independent budgets plus the shared emergency ceiling.
- **Frontend Consumer Contract**: `khanos.frontend` omits credentials on public browser reads, authenticates the owner separately on its own API routes, and forwards `OWNER_API_TOKEN` server-side only (including for the finite relay lookup quota). The backend enforces its own owner boundary regardless of frontend login or CORS.

</details>

<details>
<summary><strong>Testing Suite & CI Verification</strong></summary>

```sh
# MongoDB 8 must be installed, or MONGOD_BIN must point to a local mongod binary.
npm test -- --runInBand
npm run test:integration
npm run typecheck
npm run lint
npm run format:check
npm run knip
git diff --check
```

- **Disposable Database Isolation**: The database suite never reads `.env`, `CONNECTION_URL`, `DB_NAME`, or `TEST_DB_NAME`, and never touches configured production or test databases. A missing `mongod` fails the suite rather than skipping constraints. Tests spawn and remove their own temporary `mongod` process on a loopback port.
- **Suite Design**: Uses native ESM (`NODE_OPTIONS=--experimental-vm-modules`), Jest 30 with `@swc/jest`, real app/router contracts, synthetic credentials, mocked provider failures, and an isolated HTTP upstream for native fetch timeout/status/encoding checks. Coverage thresholds are enforced at 99% across statements, branches, functions, and lines.
- **GitHub Actions (`.github/workflows/node.js.yml`)**: Runs on pushes and pull requests to `main` and `master`, verifies Node 24.x / npm 11.x engines, installs with `npm ci --no-audit --no-fund`, runs `npm audit --audit-level=moderate`, downloads a SHA-256 verified MongoDB 8.0.16 binary, and executes `typecheck`, `lint`, `format:check`, `knip`, `npm test -- --runInBand`, and `git diff --check`.

</details>

## License

Licensed under the [GNU Lesser General Public License v3.0](LICENSE).
