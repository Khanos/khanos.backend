# Resource budgets and recovery

Deploy the admission API before the corresponding frontend. Each environment
needs separate credentials and data. For Vercel set `RATE_LIMIT_PROXY_MODE=vercel`
after verifying ingress and use `RATE_LIMIT_STORE=redis` with a TLS `REDIS_URL`.
Set a distinct `RATE_LIMIT_PREFIX` per application. Vercel preview appends
`:preview` automatically. Memory counters reset on restart and apply to one
process. Never rely on them for a deployment-wide quota. Counter failure
returns 503. Check readiness and the store before restoring traffic.

| Variable                     | Default                      | Scope                                                     |
| ---------------------------- | ---------------------------- | --------------------------------------------------------- |
| GITHUB_SEARCH_MAX_PER_MINUTE | 8 anonymous or 24 with token | Every search attempt including retries                    |
| GITHUB_REPO_MAX_PER_HOUR     | 45                           | Anonymous repository attempts                             |
| GITHUB_MAX_CONCURRENT        | 4                            | Distinct pending GitHub reads per instance                |
| GITHUB_CACHE_TTL_MS          | 120000                       | 20 entries per instance, up to 2 MiB per decoded response |
| BLOG_OWNER_MAX               | 60                           | Verified owner per URL_RATE_LIMIT_WINDOW_MS               |
| UPLOAD_MAX_PER_HOUR          | 30                           | Owner grants per environment                              |
| MONGO_POOL_SIZE              | 10                           | Connections per server per instance, 2 s queue timeout    |

Use a public-only GitHub token distinct from both server credentials.
Only search uses it. Set either upstream attempt budget to zero to pause
new calls after rollout. Existing cache hits may still serve public results.
Zero upload budget blocks new grants. Existing grants expire independently.
Restore the previous values and redeploy after verifying quota recovery.

Review counts by route template, status, dependency outcome and duration
using request IDs. Compare GitHub dependency events with successful requests
to estimate avoided work. Retries and merged reads affect that ratio. Check
provider metrics before attributing a change to cache hits. Keep queries,
private payloads and headers out of logs. Review usage weekly and after
releases. Check Redis commands, MongoDB connections, Blob bytes and transfer
separately. For updates review Dependabot changes, lockfile integrity, install
scripts and CI permissions. Run npm ci, audit and the full CI suite.

Roll back the frontend first if upload admission changes. Keep the matching
backend available until requests drain. Restore the last compatible release
and its settings without changing data or indexes.
