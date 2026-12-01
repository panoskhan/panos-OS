# PANOS-OS Ecosystem Intelligence

The owner-only dashboard is available at `/ecosystem` after signing in to the hosted owner workspace. It is intentionally separate from the public demo.

## First release: GitHub repository footprint

The collector reads public repositories owned by the configured GitHub account (`panoskhan`) through the unauthenticated GitHub REST API. It does not read private repositories, write to GitHub, create issues, change settings, or require a GitHub token.

For each public repository it stores the repository name and URL, description, stars, forks, open issues, primary language, fork/archive status, timestamps, default branch, and SPDX license identifier. The dashboard aggregates repository count, original/fork counts, stars, forks, and open issues, and language distribution.

A refresh is manual. One snapshot per UTC day is retained for a rolling 90-calendar-day window. The current snapshot and history are written atomically to `ecosystem-metrics.json` in the same data directory used by the owner workspace. File permissions are set to owner-only where supported.

## Coverage rules

- The collector paginates at 100 repositories per request and stops when GitHub returns fewer than 100.
- A safety cap of 10 pages (1,000 repositories) prevents unbounded API calls. If the cap is reached, the snapshot is marked partial and totals are lower bounds.
- GitHub API failures and rate limits do not overwrite the last successful snapshot.
- The dashboard reports collection time and rate-limit information when GitHub supplies it. Watch-subscription counts are omitted because the paginated user-repositories response does not provide a reliable value for them.
- Public repository metadata is not evidence of unique users, downloads, active installations, customer adoption, revenue, or API reliability. Those metrics are not fabricated or inferred.
- Stars, forks, watchers and open-issue totals are cumulative repository counters, not counts of distinct people.

## Endpoints

Both endpoints are protected by the existing owner Basic Auth gate and are served same-origin:

- `GET /owner-api/ecosystem` — return the last snapshot and retained history.
- `POST /owner-api/ecosystem` — collect and persist a fresh snapshot.

The collection endpoint is read-only with respect to GitHub. It uses the existing owner mutation protections, including same-origin Origin validation and Fetch Metadata checks.

## Local verification

Run:

```bash
npm test
npm run build
npm run web:build
```

Then start the online server with the existing owner password and open `/ecosystem`. Select **Refresh from GitHub** to create the first snapshot. No new environment variable or paid service is required.
