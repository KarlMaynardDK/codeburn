# Team server security assessment

Date: 2026-12-05. Branch: `feat/team-server` at `276428b5`.

**Nobody without credentials can get in or read data.** The weaknesses are availability and data integrity: an anonymous client can lock everyone out of logging in, and any enrolled device can break or falsify the shared dashboard.

Severity is rated for the live setup: internet-facing, on Ubuntu, with nginx terminating HTTPS in front of the Node server.

## Status

The findings below describe the code as assessed, at `276428b5`. The three high-severity ones are fixed in the change that adds this document; the rest are open.

| # | Finding | Status |
|---|---|---|
| 1 | One span can take down the team dashboard | **Fixed.** Tests in `tests/team-server/hardening.test.ts`. |
| 2 | Anyone can lock out all logins and enrollments | **Fixed in code; needs `trust_proxy` and an nginx header on the live host** (see the finding). |
| 3 | Viewer keys cannot be revoked | **Fixed.** |
| 4 | A team admin can pre-claim someone's email | **Accepted as intended behaviour** (decision of 2026-12-05, see the finding). No change. |
| 5 | Any enrolled device can distort shared data | Partly fixed: extreme numbers are rejected, and `/v1/traces` has a per-device allowance. Findings limits, project naming and span-id squatting are open. |
| 6 | The Host header is trusted | Open; closed in practice by `public_url` and a strict nginx `server_name`. |
| 7 | Installers do not verify the package | **Fixed.** |
| | Low-severity items | Open. |

## How it was tested

- **Code review** of `src/team-server/`, `src/sync/`, `dash/src/team/` and the deployment files.
- **Unauthenticated sweep** of a locally running instance on `127.0.0.1:8787`: no credentials, non-destructive, 4 invalid login attempts, nothing written.
- **Authenticated and abuse tests** on throwaway instances (ports 18787 and 18788, SQLite, temp data directories), with a local mock of the GitLab OAuth endpoints for member and team-admin sessions.
- **Re-runs** of findings 1 and 2 on an in-process server; those two scripts are in [`security-assessment/scripts/verify`](security-assessment/scripts/verify).

Each finding says how it was established: *reproduced* (re-run independently), *observed* (seen once on a test instance), or *code* (read, not exercised).

## High

### 1. One span can take down the team dashboard

*Reproduced: `scripts/verify/c2.mts`.*

An enrolled device sends one span with `ai.input_tokens` of 9e18. The server accepts it (`200 {"partialSuccess":{}}`). Afterwards:

| View | Before | After, team-wide | After, filtered to another person |
|---|---|---|---|
| overview, people, models, projects, insights | 200 | **500** | 200 |
| outcomes | 200 | 200 | 200 |

The views stay broken until that person's spans are deleted with `team admin delete-person --force`.

- **Cause:** `int()` at `src/team-server/ingest.ts:40` accepts any finite positive number. Once a sum exceeds 2^53, `node:sqlite` throws `RangeError: Value is too large to be represented as a JavaScript number` when the total is read back.
- **Not tested:** PostgreSQL.

**Fixed, in two layers:**

- A span whose counts, costs or durations exceed a bound is rejected with `span value out of range` (`MAX_SPAN_COUNT` 1e10, `MAX_SPAN_USD` 1e6, `MAX_SPAN_NANO_AIU` 1e13 in `src/team-server/ingest.ts`). The rest of the batch is stored.
- The SQLite adapter reads integers as BigInt and narrows them (`src/team-server/store-sqlite.ts`), so a total above 2^53 comes back rounded instead of throwing. This also covers rows stored before the bounds existed.

Remaining limit: SQLite's own `SUM` fails above 2^63, which would take on the order of a billion maximum-valued spans from one device. The per-device allowance on `/v1/traces` (see finding 5) puts that out of reach at the default setting: a device can send 900,000 spans at once and 5,000 a day after that.

### 2. Anyone can lock out all logins and enrollments

*Reproduced: `scripts/verify/a3.mts`.*

- 10 wrong viewer keys in a minute, and the correct key is then refused with `429 too_many_attempts` for 60 seconds. The GitLab callback shares the same limiter.
- 20 bad enrollment tokens per minute block all new device enrollments the same way.
- Existing sessions and device uploads keep working.

- **Cause:** the limiter keys on `req.socket.remoteAddress` (`src/team-server/auth.ts:71-84`, used at `api.ts:246`, `server.ts:172`, `server.ts:257`). Behind nginx that is always nginx's address. `X-Forwarded-For` and `X-Real-IP` are not read.
- The limiter's map also never removed entries, so it grew slowly with each distinct key.

**Fixed:** a new `trust_proxy` setting (`CODEBURN_TEAM_TRUST_PROXY`, default off) makes all three limiters count per client, using the last `X-Forwarded-For` entry, which is the one the proxy appended. Entries the caller sent are ignored. The limiter now drops callers whose failures have aged out.

**Needed on the live host for the fix to take effect:**

1. Set `CODEBURN_TEAM_TRUST_PROXY=true` (or `"trust_proxy": true` in `team-server.json`).
2. Add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to the nginx `location` block.

Leave `trust_proxy` off anywhere clients can reach the server directly, since they could then forge the header. With it off, behaviour is unchanged from what was assessed.

### 3. Viewer keys cannot be revoked

*Observed in the CLI; cause from code.*

A `cbv_` key is full admin. The CLI has `add-viewer` but nothing to list, revoke or delete one, and `team admin revoke <viewer id>` answers "no active person, fleet or device". A leaked key stays valid until someone edits the database by hand.

- **Cause:** login checks `viewers.revoked_at IS NULL` (`src/team-server/store.ts:851`, `:873`), but nothing ever sets that column. `Store.revoke()` (`store.ts:636-651`) handles only fleets, people and devices.

**Fixed:** `team admin list` now shows viewer keys with their ids, and `team admin revoke <viewer-id>` revokes one. The key stops working and every session opened with it ends at once.

## Medium

### 4. A team admin can pre-claim someone's email

*Observed, with a mock GitLab.*

1. A team admin creates a person with any email in their team (`POST /api/team/admin/people`) and receives that person's enrollment token.
2. The token yields a device credential for that person.
3. When the real owner of that email later signs in with GitLab, `decideAccess` matches them by email (`src/team-server/gitlab.ts:104-106`) and they land in that record, in the team admin's team.

The team admin then holds a device that reports as that person. Submitting data as the victim was not carried out; it follows from the credential being issued. Only relevant when GitLab sign-in is enabled.

**Decision (Karl, 2026-12-05): accepted.** A person created by a team admin should be claimable by a later GitLab sign-in with the same email; that is how a team admin sets someone up ahead of their first sign-in. A team admin is trusted with their team's people, and can already issue an enrollment token for any existing member of it. No code change. What follows from the decision:

- Grant team-admin only to people trusted to act for every member of that team.
- A device a team admin enrolled for someone shows up under that person in `team admin list`, and can be revoked there.

### 5. Any enrolled device can distort shared data

*Observed.*

- **Blank totals.** Two spans with a cost of 1.7e308 make team cost totals come back `null`. Other people's own rows stay correct.
- **Spend planted in someone else's project.** `ai.project` is free text; using another person's project name merges the spend into their row in the admin projects view. Their own scoped view is unaffected.
- **Findings growth.** `/v1/findings` has no schema or size limit below the 10 MiB body cap, and `captured_at` is client-set. Ten uploads of about 4.9 MB on distinct days slowed the team insights call from 4 ms to 719 ms, raised server memory from 140 MB to 430 MB, and grew the database from 0.4 MB to 56 MB.
- **Future-dated findings are never pruned.** After a restart, a 2020-dated history row was removed and a 2099-dated one survived.
- **Crowding.** A device's findings can fill the team-wide top 20 and push other people's out.
- **Span-id squatting.** Whoever stores a span id first owns it; another person's span with that id is rejected with "span id owned by another person". An existing span cannot be overwritten.
- **Control characters** in project and model names are stored and returned as sent (names are truncated to 128 and 160 characters).

**Fixed so far:**

- **Blank totals:** closed by the span bounds from finding 1; a cost above 1e6 USD per span is rejected.
- **Volume:** `/v1/traces` now has a per-device allowance (`src/team-server/auth.ts`, `SpanBudget`). A device may send `ingest_spans_per_day` spans a day (default 5,000) and can hold 180 days of that, so a first sync or a re-push of its history (the server accepts spans up to 183 days old) goes through at once: 900,000 spans at the default. Past that the server answers `429` with `Retry-After`, which the sync client already waits out and resumes from on its next push. A fleet device gets 20 times the allowance, since it reports for many members.

Limits of the allowance, by design or accepted:

- It is per device, as decided. A person with several devices has one allowance for each.
- It is kept in memory, so a server restart refills every device's allowance.
- It counts spans, not requests or bytes; `/v1/findings` and `/v1/coaching` are not covered.

**Still open:** findings size, schema and date window; pruning of future-dated findings; project naming; span-id squatting; control characters in names.

### 6. The Host header is trusted

*Observed on the 8787 instance and a test instance.*

- A request with a forged `Host` and a matching `Origin` passes the same-origin check (`src/team-server/auth.ts:51-68`). A browser will not attach the session cookie to another hostname, so this is not CSRF, but it leaves DNS rebinding able to reach the unauthenticated routes.
- With `public_url` unset, the forged host is written into `install.sh`, `install.ps1` and `/help` as the download source, and `X-Forwarded-Proto` sets the scheme.
- With `public_url` set, the installers and `/help` ignored `Host` in testing.
- **Fix:** set `public_url`; make nginx refuse unknown hostnames; consider a Host allowlist derived from `public_url`.

### 7. Installers do not verify the package

*Observed.*

`install.sh` and `install.ps1` run `npm install -g` on the package URL with no checksum, although the server publishes the sha256 in `/.well-known/codeburn-export.json`. Over HTTPS the risk is limited to a compromised server or proxy.

**Fixed:** both installers now carry the package's sha256, download the package to a temporary file, compare the hash, and only then hand the file to npm. On a mismatch they stop with "the downloaded package does not match its checksum" and install nothing. `install.sh` does the download and hash with node, which it already requires; `install.ps1` uses `Invoke-WebRequest` and `Get-FileHash`.

What this does and does not cover: it catches a package that was truncated, served stale from a cache, or swapped on its way, because the script and the package are separate downloads. It cannot help if the script itself is altered, since the hash travels in the script. That still rests on HTTPS, and on `public_url` being set so the script's download address is not taken from the request (finding 6).

## Low

- **Session cookie `Secure` flag** is only set when the server runs TLS itself or the proxy sends `X-Forwarded-Proto: https` (`src/team-server/api.ts:237`). *Observed.*
- **Dashboard headers.** No CSP, framing protection or HSTS on `/` and its assets; only `/help` has a CSP. API responses carry only `cache-control: no-store`. *Observed.*
- **Admin sessions.** A GitLab admin's role is stored at login and kept for up to 12 hours after removal from the admin group. No one else's admin or viewer-key session can be ended early. *Code.*
- **`register_groups: ['*']`** admits any user of the GitLab instance, who then reaches everything in finding 5. *Code.*
- **GitLab URL may be `http:`**, which would send the client secret and code in clear (`src/team-server/config.ts:56-62`). *Code.*
- **Malformed JSON to `/api/team/login`** returns `401 invalid_key` rather than 400. *Observed.*
- **Deployment files.** *Code.*
  - `docker-compose.team.yml` defaults the Postgres password to `codeburn` (Postgres is not published).
  - `.gitlab-ci.yml` pushes with `--skip-tls-verify-registry`.
  - Images are pinned by tag, not digest.
  - There is no `.dockerignore`, so `.env` and `.git` enter the build stage (not the final image).
  - `Dockerfile.team` binds `0.0.0.0`, and its `docker run -p 8787:8787` example publishes on all interfaces.
- **Dependencies.** `npm audit --omit=dev` flags `cross-spawn` (critical), `ws` (high) and `hono` (moderate), all with fixes available. The team-server code imports none of them, but they ship in the team image through the shared CLI bundle.

## What held up

- All 28 protected-route requests without credentials returned 401.
- None of eight path-traversal attempts on static files returned a file, and no response leaked a stack trace or file path.
- A member or team admin could not read or change another person's or team's data, including through `?person=` and `?team=` filters.
- CSRF protection on `/api/team/*`, logout, and CLI revocation of people and devices all worked as intended and took effect immediately.
- A device credential cannot be used on the dashboard API, and a device can only revoke itself.
- Span identity is bound to the credential; attributes claiming another person's id are ignored, and an existing span cannot be overwritten.
- Only lower-case `https://` PR links are stored. Coaching input is allow-listed and clamped.
- Request bodies over 10 MiB are refused with 413.
- All SQL uses bound parameters. Tokens are 256-bit random and stored as SHA-256 hashes.
- OAuth state, PKCE and `redirect_uri` handling are correct; there is no open redirect and no outbound request shaped by request input.
- The dashboard has no unsafe HTML sinks, and CSV export guards against formula injection.
- The default bind address is `127.0.0.1`.

## nginx and host checklist

The live nginx config was not available. These settings decide how exposed several findings are:

- [ ] `server_name` matches only the real hostname, and the default server does not proxy to the app (finding 6).
- [ ] `proxy_set_header X-Forwarded-Proto $scheme` is set (cookie `Secure`).
- [ ] `public_url` is set in the team server config (finding 6).
- [ ] The Node port is reachable only from nginx: bound to `127.0.0.1` or firewalled.
- [ ] `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` is set, and `trust_proxy` is on in the team server config (finding 2).
- [ ] Optionally, `limit_req` on `/api/team/login` and `/v1/enroll` as a second layer.
- [ ] `client_max_body_size` is as low as trace uploads allow. The example in `server.md` uses `12m`, which lets the large findings bodies through.
- [ ] Port 80 redirects to HTTPS and does not proxy.
- [ ] HSTS, CSP and `frame-ancestors` headers are added.

## Not tested

- PostgreSQL behaviour for findings 1 and 5.
- The fleet device path.
- Deeply nested or over-limit request bodies on the ingest routes, and markup strings in names and finding titles.
- Concurrent large bodies on `/v1/enroll`, and ingest load beyond three 1000-span batches (those delayed other users by about 0.2 s each).
- The contents of the root `.env`.
- The live host, its nginx config and its GitLab instance.

## Progress and decisions

| Date | What |
|---|---|
| 2026-12-05 | Assessment carried out at `276428b5`. |
| 2026-12-05 | Fixed findings 1, 2 and 3: span number bounds and overflow-safe SQLite reads; `trust_proxy` for per-client failure limiting; viewer key revocation. |
| 2026-12-05 | Decision: finding 4 is intended behaviour. A person created by a team admin stays claimable by a GitLab sign-in with the same email. |
| 2026-12-05 | Added the per-device span allowance on `/v1/traces`, sized so a first sync can send 180 days of history at once. |
| 2026-12-05 | Fixed finding 7: both installers verify the package's sha256 before installing. |

Regression tests are in `tests/team-server/hardening.test.ts`, and in `tests/team-server/install.test.ts` for the installers.

## Suggested order for the open items

1. Limits on findings: size, schema, and a sane `captured_at` window (finding 5).
2. Security headers and a Host allowlist (finding 6 and the low-severity list).
3. Project naming and span-id squatting (finding 5), if they matter in practice.

## Scripts

See [`security-assessment/scripts/README.md`](security-assessment/scripts/README.md).
