# Security assessment test scripts

Scripts used for [the team server security assessment](../../security-assessment.md). They are a record of what was run, not a maintained test suite. Never point them at a server whose data matters: several of them deliberately break dashboard views or trigger lockouts.

## `verify/` — self-contained, runnable

Each starts an in-process server on a random port with a temp SQLite directory (via `tests/team-server/helpers.ts`) and cleans up after itself. Run from the repo root:

```sh
npx tsx docs/team/security-assessment/scripts/verify/c2.mts         # finding 1: large integer span vs. team views
npx tsx docs/team/security-assessment/scripts/verify/a3.mts         # finding 2: failed logins vs. a valid key
npx tsx docs/team/security-assessment/scripts/verify/a3.mts proxy   # the same with trust_proxy on, as behind nginx
```

What they print:

| Script | Before the fixes | With the fixes |
|---|---|---|
| `c2.mts` | The ingest is accepted; team-wide `overview`, `people`, `models`, `projects`, `insights` go from 200 to 500. | The span is rejected with `span value out of range`; every view stays 200. |
| `a3.mts` | Ten 401s, then 429; the correct key gets 429 from any client. | Unchanged: with `trust_proxy` off, all callers share the socket address. |
| `a3.mts proxy` | (setting did not exist) | The failing client gets 429; the correct key from another client gets 200. |

The regression tests for these fixes are in `tests/team-server/hardening.test.ts`.

## `auth/` — authentication and authorization run

Run against a throwaway instance on `127.0.0.1:18787` with a mock GitLab on `18790`.

- `start.sh` / `start-nogl.sh`: start the instance with or without GitLab sign-in. The data directory is `./work/inst-a`.
- `mockgl.mjs`: mock of GitLab's `/oauth/token` and `/oauth/userinfo`.
- `lib.mjs`: request helpers and GitLab sign-in helper.
- `stage1.mjs` to `stage11.mjs`: setup, cross-person and cross-team access, email pre-claim, lockout, cookies, CSRF, device scope, body size, `public_url`.

To re-run them you need to recreate the inputs `stage1.mjs` reads from `./work`: `viewer.txt`, `p1.txt`, `p2.txt` and `ta.txt`, holding the output of `team admin add-viewer` and `team admin add-person` for the test people (P1 in team alpha, P2 in team beta, TA in team alpha). The stages share state through `./work/state.json` and are meant to run in order.

## `ingest/` — first ingest run (findings growth)

`setup.mjs`, `base.mjs`, `c1.mjs`, `c1b.mjs`, run against a throwaway instance on `127.0.0.1:18788`.

**These do not run as they are.** Their own `lib.mjs` was overwritten during the assessment and is missing, and the tokens in `setup.mjs` belonged to a deleted instance and are redacted. They are kept to show the request shapes behind the findings-growth numbers in finding 5.

## Not here

- The scripts for the second ingest run (number bounds, project naming, span-id ownership, PR links, coaching) were deleted with that run's temp directory. `verify/c2.mts` covers the most serious of those results.
- The unauthenticated sweep of the running instance was done with individual `curl` commands and has no script.
