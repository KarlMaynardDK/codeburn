# CodeBurn team server

`codeburn team serve` is a self-hosted collector for the OTLP spans that `codeburn sync` pushes, plus a
read-only report viewer. People are enrolled by an admin with one-time tokens; no identity provider is needed.

## Quick start

```bash
codeburn team serve --port 8787 --data-dir /var/lib/codeburn-team
codeburn team admin add-person --name "Ada" --email ada@example.com --team platform \
  --url https://codeburn.example.com --data-dir /var/lib/codeburn-team
codeburn team admin add-viewer --name "Eng managers" --data-dir /var/lib/codeburn-team
```

`add-person` prints a ready-to-paste line for the person's machine:

```bash
codeburn sync setup https://codeburn.example.com --token cbe_...
```

`add-viewer` prints a viewer key (`cbv_...`, shown once). Managers paste it into the login page of the viewer at `/`.
The viewer is the `dist/team-dash` build (`npm run build:dash`); if it is missing, `/` shows a hint page and the
collector and `/api/team/*` still work.

## Command reference

| Command | Purpose |
| --- | --- |
| `codeburn team serve [--port 8787] [--host 127.0.0.1] [--data-dir] [--database-url] [--tls-cert --tls-key]` | Run the server. |
| `codeburn team admin add-person --name N [--email E] [--team T] [--url U]` | Create a person, print a 7-day single-use enrollment token. |
| `codeburn team admin list` | Viewer keys, then people, their devices, last-seen time and any team-admin teams. |
| `codeburn team admin grant-team-admin <person-id> --team T [--team T2]` | Let a person see and manage those teams. |
| `codeburn team admin revoke-team-admin <person-id> [--team T]` | Remove those teams, or the whole role without `--team`. |
| `codeburn team admin revoke <id>` | Revoke a person (all devices), a fleet, one device, or a viewer key, by the id `list` shows. Its credential gets 401 immediately; for a viewer key, so does every session opened with it. |
| `codeburn team admin merge-person <from-id> <to-id>` | Move all usage, sessions, git attribution and devices from one person to another, then revoke the first. Use it when someone ends up with two accounts. |
| `codeburn team admin delete-person <id> [--force]` | Permanently delete a person and their devices. Refuses while they still own usage (merge first) unless `--force`. Frees their email for registration. |
| `codeburn team admin rotate-enrollment <person-id> [--url U]` | Invalidate unused tokens, print a new one (also how an extra device is enrolled). |
| `codeburn team admin add-viewer --name N` | Create a viewer login key. A viewer key sees everything, so give each holder their own and `revoke` it when they no longer need it or it may have leaked. |

All `admin` commands take `--data-dir` and `--database-url` and write straight to the database, so run them on the
server host (or any host that can reach the database). The data dir defaults to `~/.codeburn-team`, or
`CODEBURN_TEAM_DATA_DIR`.

## Configuration: `team-server.json`

Created in the data dir with these defaults on first start (restart after editing):

```json
{
  "accept_session_detail": false,
  "accept_findings": false,
  "accept_coaching": false,
  "install_mode": "manual",
  "retention_days": 400,
  "org_name": ""
}
```

Every key below can also be set by an environment variable (listed in the table under
[Environment variables](#environment-variables)).

- `accept_session_detail` (`CODEBURN_TEAM_ACCEPT_SESSION_DETAIL`): what clients may send about individual sessions.
  - `false` (default): the discovery document offers only the `summary` detail level, and session-level span attributes
    (`ai.work_unit_id`, `ai.session_role`, `ai.call_count`, `ai.session_duration_ms`) are dropped on ingest even if a
    client sent them. No session rows are stored, git attribution is not kept, and the Sessions and Repos & PRs pages
    and `/api/team/work` return 404.
  - `true`: clients that push at the `sessions` detail level have their sessions stored, and git attribution (repo, PR
    links and commits, sent with `codeburn sync push --attribution`) is kept.
- `accept_findings` (`CODEBURN_TEAM_ACCEPT_FINDINGS`): whether `POST /v1/findings` is accepted.
  - `false` (default): the endpoint is not offered and no findings are stored.
  - `true`: each person's latest `codeburn optimize` snapshot is stored, and the recurring findings appear in the
    Insights page with the people who have each one.
- `accept_coaching` (`CODEBURN_TEAM_ACCEPT_COACHING`): whether the daily coaching snapshot is accepted.
  - `false` (default): `POST /v1/coaching` returns 404 `coaching_disabled`, and the coaching-snapshot insights and the
    extra columns of "Who might need coaching" stay off.
  - `true`: one count-only snapshot per person a day is stored from clients that turned coaching sharing on. See
    "Coaching snapshots" below.
- `install_mode` (`CODEBURN_TEAM_INSTALL_MODE`): what the generated `/install.sh` and `/install.ps1` do once the
  machine is connected, and whether a scheduled run may accept again by itself after an
  [automatic update](#automatic-updates) changes what it sends. It does not change what the server accepts; that is
  decided by the `accept_*` settings. The discovery document advertises it as `install_mode`.
  - `manual` (default): the installer sets up the CLI and enrollment and stops there. Each person decides what to send
    and turns on automatic sync with `codeburn sync auto enable --accept`. Use this when people should consent to each
    part themselves. When an update changes what a device sends, its automatic sync pauses until the person accepts
    again, and the viewer marks it [paused](#paused-devices).
  - `all`: the installer also runs `codeburn sync config all on` (send everything this server accepts),
    `codeburn sync auto enable --accept` (automatic sync on) and `codeburn sync push --since all` (send the existing
    history, up to the 183-day limit below), without asking. The script prints what it is doing and how to undo it
    (`codeburn sync config all off`). Use this only for a rollout the organisation has already decided on.
    When an update changes what a device sends, its next scheduled run accepts the change itself (keeping the
    person's cadence and work-matching choice), writes an `auto-accepted` receipt with what changed, and pushes in
    the same run. It never does this for a different destination or organisation, or when the person turned
    automatic sync off. Clients older than this behaviour pause as in `manual`.
    The disclosure a person accepts while the server is in `all` says the server accepts changes for them, and the
    client records that on the acceptance. Switching an existing server from `manual` to `all` does not change what
    people already accepted (they were told changes need them): their devices keep pausing on a change until they
    accept again, after which later changes are accepted for them. Acceptances made by clients from before this
    record follow the server setting. `codeburn sync auto status` shows `Changes accepted by your team server: yes`
    or `no`.
- `retention_days` (`CODEBURN_TEAM_RETENTION_DAYS`): how long stored data is kept. Raw spans, rollups and sessions older
  than this many days are deleted on startup and every 24 hours. Default 400. This is separate from the 183-day limit on
  incoming spans. A value that is not a positive number is ignored.
- `org_name` (`CODEBURN_TEAM_ORG_NAME`): the organisation's name, shown in the viewer, the discovery document and the
  consent question the installer asks on a connected machine. Empty (default) makes that question use the server's host.
- `database_url` (`CODEBURN_TEAM_DATABASE_URL`): PostgreSQL URL. Empty (default) uses SQLite in the data dir. See
  [Storage](#storage-sqlite-or-postgresql).
- `public_url` (`CODEBURN_TEAM_PUBLIC_URL`): the address people's machines use to reach the server, written into
  `/install.sh`, `/install.ps1` and the help page. Give scheme and host, with an optional port and no path
  (`https://codeburn.example.com`). When unset, the address is taken from the request's `Host` and
  `X-Forwarded-Proto` headers, which is fine for direct access but should be set behind a proxy.
- `trust_proxy` (`CODEBURN_TEAM_TRUST_PROXY`): set to `true` when the server is reachable only through a reverse proxy
  that sets `X-Forwarded-For`. Failed sign-ins and enrollments are then counted per client address (the last
  `X-Forwarded-For` entry, the one the proxy appended). Without it they are counted per connection, and behind a proxy
  every connection is the proxy's, so one caller's failures pause sign-in for everybody. Default `false`. Leave it off
  when clients connect directly, because they could then forge the header.
- `ingest_spans_per_day` (`CODEBURN_TEAM_INGEST_SPANS_PER_DAY`): how many calls one device may send per day, averaged.
  Default 5000. A device can use up to 180 days of this at once, so its first sync, or a `codeburn sync push --since
  all` that re-sends its history, goes through in one go (900,000 calls at the default); after that it earns one day's
  worth per day. A device that runs out gets `429` with `Retry-After`, and its client carries on from where it stopped
  on a later push, so nothing is lost. Raise it for unusually heavy users; `0` turns the limit off. A fleet device gets
  20 times the allowance. Restarting the server refills every device's allowance, which is the way to let a whole team
  re-send its history after a client upgrade.

The server can also distribute the exact CLI build it ships with; see [Installing the client from your server](install.md).
`CODEBURN_TEAM_CLIENT_PACKAGE` (or `--client-package <path>`) points at the `npm pack` tarball; the Docker image sets it. The image stamps the package version as `<base>-team.<stamp>` (`TEAM_BUILD` build arg, default the
UTC build time); see the install page. Rolling out a new build is covered in [Client updates](#client-updates).

The optional `gitlab` block is described in [GitLab sign-in](#gitlab-sign-in). Environment variables override the file;
see [Environment variables](#environment-variables) for the full list and the precedence rules.

## Environment variables

Every setting can be given as an environment variable. This is the easiest way to configure a container. Precedence,
highest first: command-line flags, environment variables, `team-server.json`, built-in defaults. Values from the
environment are not written back to the file, so unsetting a variable returns to the file's value.

Boolean variables accept `true`, `1`, `yes` or `on`, and `false`, `0`, `no` or `off` (case-insensitive). Any other value
is ignored, and the file's value is used.

| Variable | File key | Default | Values and meaning |
| --- | --- | --- | --- |
| `CODEBURN_TEAM_DATA_DIR` | (flag `--data-dir`) | `~/.codeburn-team` | Directory holding `team-server.json` and, with SQLite, `team.db`. The Docker image sets `/data`. |
| `CODEBURN_TEAM_DATABASE_URL` | `database_url` | unset (SQLite) | `postgres://user:pw@host:5432/db`. `--database-url` overrides it. See [Storage](#storage-sqlite-or-postgresql). |
| `CODEBURN_TEAM_ORG_NAME` | `org_name` | empty | Organisation name shown in the viewer, the discovery document and the installer's consent question. Empty makes the question use the server's host. |
| `CODEBURN_TEAM_PUBLIC_URL` | `public_url` | taken from request headers | `http(s)://host[:port]`, no path. The address written into `/install.sh`, `/install.ps1` and `/help`. `--public-url` overrides it. |
| `CODEBURN_TEAM_TRUST_PROXY` | `trust_proxy` | `false` | Boolean. `true` counts failed sign-ins and enrollments per `X-Forwarded-For` client instead of per connection. Only for a server reachable solely through a proxy that sets the header. |
| `CODEBURN_TEAM_INGEST_SPANS_PER_DAY` | `ingest_spans_per_day` | `5000` | Whole number, 0 or more. Calls one device may send per day on average; it can send 180 days' worth at once. `0` turns the limit off. |
| `CODEBURN_TEAM_CLIENT_PACKAGE` | (flag `--client-package`) | unset | Path to the `npm pack` tarball of the CLI to serve at `/install/*`. Without it the install endpoints return 404. The Docker image sets it. |
| `CODEBURN_TEAM_INSTALL_MODE` | `install_mode` | `manual` | `manual`: the installer sets up the CLI and enrollment, and each person chooses what to send. `all`: the installer also sends everything the server accepts, turns on automatic sync and pushes existing history, without asking, and scheduled runs accept again by themselves after an automatic update changes what is sent (for people who accepted while the server was set to `all`). See [install_mode](#configuration-team-serverjson). |
| `CODEBURN_TEAM_ACCEPT_SESSION_DETAIL` | `accept_session_detail` | `false` | Boolean. `true` stores per-session rows and git attribution. `false` drops session detail on ingest. |
| `CODEBURN_TEAM_ACCEPT_FINDINGS` | `accept_findings` | `false` | Boolean. `true` accepts `POST /v1/findings` and shows findings on Insights. |
| `CODEBURN_TEAM_ACCEPT_COACHING` | `accept_coaching` | `false` | Boolean. `true` accepts `POST /v1/coaching` and the coaching-snapshot insights. |
| `CODEBURN_TEAM_RETENTION_DAYS` | `retention_days` | `400` | Positive whole number of days before stored data is deleted. |
| `CODEBURN_TEAM_GITLAB_URL` | `gitlab.url` | `https://gitlab.com` | GitLab base URL. A subpath (`https://example.com/gitlab`) is allowed. |
| `CODEBURN_TEAM_GITLAB_CLIENT_ID` | `gitlab.client_id` | unset | OAuth application ID. Sign-in is on only when this and the secret are both set. |
| `CODEBURN_TEAM_GITLAB_CLIENT_SECRET` | `gitlab.client_secret` | unset | OAuth application secret. Keep it out of files that are committed. |
| `CODEBURN_TEAM_GITLAB_ADMIN_GROUPS` | `gitlab.admin_groups` | empty | Comma-separated full group paths. Members of these groups (subgroups included) sign in as admins. |
| `CODEBURN_TEAM_GITLAB_REGISTER_GROUPS` | `gitlab.register_groups` | empty (off) | Comma-separated full group paths whose members may self-register. `*` allows any instance user. |
| `CODEBURN_TEAM_GITLAB_REGISTER_NOTE` | `gitlab.register_note` | empty | Text shown on the registration page. Blank lines start paragraphs and URLs become links. |
| `CODEBURN_TEAM_PORT` | (Docker Compose only) | `8787` | Host port the compose file publishes on `127.0.0.1`. The server itself always listens on 8787 inside the container. |

The `--port`, `--host`, `--tls-cert` and `--tls-key` options have no environment variables.

Identity always comes from the device credential, never from the payload. Credentials, enrollment tokens and viewer
keys are stored only as SHA-256 hashes. Spans older than 183 days (or more than a day in the future) are rejected,
as are spans whose token counts, costs or durations are far beyond anything a real call produces. Each device has an
allowance of spans it may send (`ingest_spans_per_day` above).
The discovery document advertises the age limit as `max_span_age_days`, and `codeburn sync push` skips older calls
instead of sending them (it reports how many), so a `--since all` push doesn't resend old calls on every push.
A scheduled run's catch-up after missed days stops at this limit too (or at the client's 180-day sent-ledger,
whichever is shorter), and the automatic-sync disclosure states the resulting number of days.

## Client devices and automatic sync

### What each device needs

A device pushes with a device credential (`cbd_...`). The server issues it once, when the device enrolls with a
one-time enrollment token (`cbe_...`). The credential is saved on the device: in the OS keychain, or in a `0600` file
when there is no keychain.

| The device is... | What the person runs |
| --- | --- |
| New to codeburn sync | `codeburn sync setup <url> --token cbe_...`, then `codeburn sync auto enable --accept` for automatic sync |
| Already enrolled with this server | Nothing. No token and no setup. If automatic sync isn't on yet, only `codeburn sync auto enable --accept` |
| Set up against an OIDC endpoint (the sync that predates team servers) | Same as a new device: a token, then `auto enable --accept` |
| A second (or further) machine for the same person | Same as a new device, with a new token. Each machine gets its own credential |
| Enrolled, but its credential was revoked or lost (an admin revoked it, `codeburn sync logout`, a wiped home directory) | Same as a new device, with a new token |

- **A new client build doesn't need a token.** `codeburn update` replaces the CLI and keeps the saved credential,
  configuration and acceptance; see [Client updates](#client-updates).
- **Don't re-run setup on an enrolled device.** It enrolls the device again, which needs a fresh token, and drops the
  device's automatic sync acceptance. The server then lists a second device for that person. Usage isn't counted
  twice, since the server stores each span once by its id. But the old device record stays active until an admin
  runs `codeburn team admin revoke <device-id>`.
- **Getting a token.** An admin runs `codeburn team admin add-person` (new person) or
  `codeburn team admin rotate-enrollment <person-id>`. With [GitLab sign-in](#gitlab-sign-in) and self-registration
  on, members can create their own from the viewer's **Set up another machine** link; see
  [Self-registration](#self-registration). A token works once, on one machine, for 7 days. Issuing a new one cancels
  any earlier token the person hasn't used yet, so set up machines one at a time.
- **An OIDC refresh token doesn't carry over.** The server only accepts device credentials it issued itself.
  [GitLab sign-in](#gitlab-sign-in) is for the report viewer only; the sync client doesn't use it.
- `codeburn sync status` shows which kind of setup a device has: `Auth: enrollment (team server: ...)` or an `Issuer:`
  line for OIDC.
- **The schedule** is a LaunchAgent on macOS, a systemd user timer on Linux and a Task Scheduler task
  (`codeburn-sync`) on Windows. The Windows task runs on battery, catches up after sleep or shutdown and 5 minutes
  after sign-in, runs without a console window, and is stopped if a run hangs for an hour. Daily pushes happen around
  midday local time, spread across the hour per machine. A Windows device that turned on automatic sync with an older
  client has the old task, which only runs on AC power and skips runs missed while asleep; the first time it runs on
  a client with this change it replaces itself. `codeburn sync auto status` shows the next and last run.

### Automatic sync acceptance

`codeburn sync auto enable` prints exactly what will be sent and stores a fingerprint of it. It only stores that once
the person runs it with `--accept`. A scheduled `codeburn sync auto run` pushes only while what it would send still
matches that fingerprint. Otherwise it records `acceptance-required`, sends nothing, and waits for
`codeburn sync auto enable --accept` again.

- **Moving to this server always needs a new acceptance.** The destination is part of the fingerprint, and
  `sync setup` replaces the old configuration. Setup prints a reminder when it drops an acceptance.
- **Everything a team server device sends is covered**, including `ai.category` (task category) on every span,
  `codeburn.detail_level` on every batch, and the per-call counts and names listed in
  [What Gets Sent](../sync/README.md#what-gets-sent).
- **Updating the client can add fields**, which pauses automatic sync until the person accepts again. The update that
  added turn outcomes, line counts, MCP tool, skill and subagent names and the other per-call counts is one of these.
  Only calls pushed after the update carry the new fields; data already on the server is not re-sent.
- **While a device is waiting for acceptance**, `codeburn sync push`, `codeburn sync status` and
  `codeburn sync auto status` print "Automatic sync is paused" with the command to run, and `auto status` lists what
  changed. Manual `codeburn sync push` keeps working throughout.
- **With `install_mode: all`** a scheduled run accepts such a change itself and keeps pushing, for people who
  accepted while the server was set that way (their disclosure said so); see [install_mode](#configuration-team-serverjson).

<a id="paused-devices"></a>
**Paused devices in the viewer**

A paused scheduled run sends no usage, but it reports its state to `POST /v1/device/status` (advertised as
`status_path` in the discovery document) with the device credential: `acceptance-required` and the list of what
changed, nothing else. That updates the device's last seen time and client version, and the People page marks the
person **sync paused**; their page and their own profile say "Sync paused: needs acceptance on the device" with the
command to run (`codeburn sync auto enable --accept`) and what changed. `codeburn team admin list` shows
`SYNC PAUSED` on the device. The mark clears as soon as the device pushes usage again, or reports that it is running
again after the person accepted. Clients older than this report nothing, so their devices only look quiet. The
server stores the state on the device row and upgrades its database in place (schema v7).

### Changing server settings

Devices read the discovery document before every automatic run, so a change takes effect at the next run:

| Change | Effect on devices with automatic sync on |
| --- | --- |
| `accept_session_detail` off → on | Devices that asked for `sessions` (`--detail sessions` or `codeburn sync config detail sessions`) would send more, so they pause until the person accepts again. Other devices are unaffected. |
| `accept_session_detail` on → off | Devices drop to `summary` and keep pushing; sending less needs no new acceptance. |
| `accept_findings` off → on | Devices with findings sharing turned on pause until the person accepts again. Other devices are unaffected. |
| `accept_findings` on → off | Devices stop uploading findings and keep pushing. |
| `accept_coaching` off → on | Devices with coaching sharing turned on pause until the person accepts again. Other devices are unaffected. |
| `accept_coaching` on → off | Devices stop uploading coaching stats and keep pushing. |
| `org_name`, `retention_days`, `public_url`, `gitlab` | No effect on acceptance. |

## Client updates

With a client package configured (the Docker image always has one), the server is the source of the CLI build for
every enrolled device. Members never take the public `codeburn` release. Installing that build in the first place is
covered in [Installing the client from your server](install.md).

**Rolling out a new build (admin)**

1. Rebuild the image with a new `TEAM_BUILD`, so the build gets a new version:
   `TEAM_BUILD=$(date -u +%Y%m%d%H%M) docker compose -f docker-compose.team.yml up -d --build`.
   Outside Docker, point `CODEBURN_TEAM_CLIENT_PACKAGE` at the new `npm pack` tarball and restart.
2. Check the startup log line `client package: codeburn <version> (sha256 ...)`, or the `client_package` field of
   `/.well-known/codeburn-export.json`.
3. Optionally tell members. Each device learns the new version at its next push (manual or automatic), and from
   then on `codeburn sync push` and `codeburn sync status` print
   `Your team server has CodeBurn <version> (this is <installed>). Install it with: codeburn update`.
   A device with [automatic sync](#automatic-sync-acceptance) installs the new build itself before its next
   scheduled push (see [Automatic updates](#automatic-updates)); other devices wait for the member to run the command.

**Updating a device (member)**

```sh
codeburn update --check   # reports the server's build version; changes nothing
codeburn update           # installs it
```

What `codeburn update` does on a device enrolled with a team server:

- It reads `client_package` (version and sha256) from the server's discovery document.
- If the installed version differs, it installs the server's build. **Any difference counts**, so rolling the server
  back to an older build also rolls devices back. An equal version is reported as up to date.
- It downloads `/install/codeburn-team-<version>.tgz`, checks the sha256 the server advertised, and only then runs
  `npm install -g` on the verified file. On a mismatch it reports `verify_fail` and installs nothing.
- The device credential, `sync.json`, the automatic sync schedule and its acceptance all stay as they are. No token,
  setup or re-enrollment is needed.

When it can't update:

| Situation | Result |
| --- | --- |
| The server can't be reached, or isn't https (plain http only works on loopback) | An error. It never falls back to the public release |
| The server advertises no client package | Skipped. A `codeburn-team` build never installs the public `codeburn@latest` |
| A `codeburn-team` build on a device that isn't enrolled | Skipped. Enroll it first (`codeburn sync setup <url> --token ...`) |
| The CLI was installed with Homebrew, pnpm, bun or volta | Reported as managed. Reinstall with the server's `install.sh` / `install.ps1` (no token needed for that) to switch it to npm |

**Which version each device runs**

Every push (traces and findings) carries an `X-Codeburn-Client-Version` header with the CLI version. The server stores
the latest one per device, and `codeburn team admin list` prints it next to each device (`client 0.9.7-team.202610`;
`client unknown` for a device that hasn't pushed since the server was upgraded). Compare it with the
`client package:` line the server prints at startup to see who is behind.

<a id="automatic-updates"></a>
**Automatic updates**

On a team-server enrollment, each scheduled `codeburn sync auto run` checks the build the server advertises before it
pushes. If it differs from the installed version (any difference, so rollbacks apply too), the run:

1. runs `codeburn update --cli`, which downloads the build, verifies its sha256 and installs it with npm, exactly
   like the manual command;
2. restarts itself on the new files (`sync auto run --no-update`) and syncs with the new build;
3. writes an `updated` receipt (`from`, `to`) to `codeburn sync auto status`.

If the update fails (no permission, server unreachable, a managed install, a checksum mismatch), the run writes an
`update-failed` receipt with the reason and **still syncs with the installed build**, so a stuck update never stops
usage reaching the server. If the new build changes what is sent, the acceptance fingerprint changes: with
`install_mode: manual` the pushes pause until the member accepts again (as described below), with `all` the run
accepts again by itself for people who accepted while the server was set to `all`.

Turn it off per device with `codeburn sync auto updates off` (`on` to restore; no argument shows the state), or with
`CODEBURN_NO_AUTO_UPDATE=1` in the scheduler's environment. `codeburn sync status` shows the setting. It never applies
to OIDC setups, and a manual `codeburn sync push` doesn't update; it only prints the notice.

**Updates and automatic sync**

A new build usually sends exactly the same fields, and automatic sync carries on. When a build changes what is
sent (new span attributes, or a new wire contract version), the acceptance fingerprint no longer matches. With
`install_mode: manual`, automatic sync on that device then pauses until the person runs
`codeburn sync auto enable --accept` again, and the viewer marks it [paused](#paused-devices); see
[Automatic sync acceptance](#automatic-sync-acceptance). Mention it in the rollout note when a release changes what
sync sends. With `install_mode: all`, the scheduled run accepts the change itself and carries on, unless the person accepted
before the server was switched to `all`: then it pauses as in `manual` until they accept again.

## GitLab sign-in

The viewer can optionally offer **Sign in with GitLab** (OAuth2 with PKCE, OIDC userinfo) next to viewer keys.
Viewer-key login keeps working unchanged. The design notes are in [gitlab-sso.md](gitlab-sso.md).

### Before you start

- **A fixed public URL.** GitLab redirects the browser back to `<public_url>/auth/gitlab/callback`, so the server
  needs `public_url` and the server refuses to start without it. In production this is your https address behind the
  reverse proxy (see [TLS and reverse proxy](#tls-and-reverse-proxy)); the proxy needs no extra routes, since
  `/auth/gitlab/*` is served by the same server. For a local trial, `http://localhost:8787` works.
- **Outbound access to GitLab.** The server itself calls GitLab's `/oauth/token` and `/oauth/userinfo` (10 second
  timeout), so the host or container must reach the GitLab URL. If a self-managed GitLab uses a private CA, give Node
  the CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.
- **The group paths you'll use.** A group's full path is what appears in its URL: for
  `https://gitlab.example.com/acme/platform-leads` it is `acme/platform-leads`. Membership inherited from a parent
  group counts.
- **Matching emails for existing people.** People an admin already added are recognised by email: their enrolled
  email must equal the email GitLab reports for them (their primary email, which must be verified). Matching ignores
  letter case. Check `codeburn team admin list` (or the People page) and fix any that differ before people sign in.
  Otherwise they'll be refused, or offered registration and create a duplicate person.
- **Optional: the client package.** With a client package configured, the registration page shows the full
  one-line installers; without one it only shows `codeburn sync setup <url> --token <token>`, which needs
  CodeBurn already installed. See [Installing the client from your server](install.md).

### 1. Create the OAuth application in GitLab

Create it at whichever level you administer. All three work the same way:

- **Your user:** avatar > **Edit profile** > **Access** > **Applications** > **Add new application**.
- **A group:** the group > **Settings** > **Applications** (needs the Owner role).
- **The whole instance** (self-managed, administrators only): **Admin** > **Applications** > **New application**.
  You can mark it **Trusted** to skip GitLab's "Authorize" screen.

Fill in:

- **Name:** for example `CodeBurn team`. Users see it on GitLab's consent screen.
- **Redirect URI:** exactly `<public_url>/auth/gitlab/callback`, for example
  `https://codeburn.example.com/auth/gitlab/callback`. The scheme, host and port must match `public_url`
  character for character, with no trailing slash.
- **Confidential:** leave it checked. The server keeps the secret.
- **Scopes:** `openid`, `profile` and `email`. Nothing else is needed.

Save, then copy the **Application ID** and the **Secret**. GitLab shows the secret only once; if you lose it, use
**Renew secret** and update the server.

### 2. Configure the server

Set `public_url` and the application's ID and secret. Keep the secret in an environment variable rather than in the
file:

```json
{
  "public_url": "https://codeburn.example.com",
  "gitlab": {
    "url": "https://gitlab.example.com",
    "admin_groups": ["acme/platform-leads"],
    "register_groups": ["acme"],
    "register_note": "Questions? Ask in #codeburn on Slack."
  }
}
```

```bash
CODEBURN_TEAM_GITLAB_CLIENT_ID=...
CODEBURN_TEAM_GITLAB_CLIENT_SECRET=...
```

- `url`: the GitLab instance, default `https://gitlab.com`. A subpath install (`https://example.com/gitlab`) works.
- `client_id`, `client_secret`: sign-in is enabled only when both are set.
- `admin_groups`: group full paths whose members (subgroups included) see everything, like a viewer key.
- `register_groups`: group full paths whose members may register themselves (see below). Empty, the default, turns
  self-registration off. `"*"` allows any user of the GitLab instance; **on gitlab.com that means anyone with an
  account**, so only use it on a private instance.
- `register_note`: optional plain text shown on the registration page below the install instructions. Blank lines
  start new paragraphs and `http(s)://` URLs become links. HTML is shown as text, never rendered.

Each key has an environment variable that wins over the file: `CODEBURN_TEAM_GITLAB_URL`,
`CODEBURN_TEAM_GITLAB_CLIENT_ID`, `CODEBURN_TEAM_GITLAB_CLIENT_SECRET`, `CODEBURN_TEAM_GITLAB_ADMIN_GROUPS`,
`CODEBURN_TEAM_GITLAB_REGISTER_GROUPS` (both comma-separated) and `CODEBURN_TEAM_GITLAB_REGISTER_NOTE`. A note with
several paragraphs is easier to write in `team-server.json` (use `\n\n` between paragraphs) than in an environment
variable. With Docker Compose, put these in `.env`; see [Docker](#docker).

### 3. Restart and check

Restart the server (`codeburn team serve`, or `docker compose ... up -d`). The startup log confirms the settings:

```text
  GitLab sign-in: https://gitlab.example.com, self-registration on
```

Open `public_url` in a browser. The login card now has a **Sign in with GitLab** button above the viewer-key form.
Try three accounts: one in an `admin_groups` group (should see everything), one already enrolled as a person
(should see only their own usage), and one in a `register_groups` group who isn't enrolled (should land on the
registration page).

### Who gets in

Rules are checked in this order:

- **Admin**: a member of an `admin_groups` group. Sees everything.
- **Member**: a user whose **verified** GitLab email matches exactly one active person's enrolled email
  (case-insensitive). Sees only their own data: no team or person pickers, and the People tab shows just them.
  Revoking the person ends their GitLab session immediately.
- **Team admin**: a member who an admin has also made administrator of one or more teams. Sees every person in those
  teams (plus themselves) across overview, people, models, projects, sessions, work and insights, and can add people to
  those teams and issue install tokens for their members. The scope is set by the server from the `team_admins` table on
  every request, so granting or revoking takes effect at once; a `team` or `person` outside it is ignored or 404. They
  cannot revoke, merge or delete people, create new teams, or grant the role. Hidden project names stay private to their
  owner. Team admins sign in with GitLab like any member, so the person must have a verified GitLab email.
  Grant with `codeburn team admin grant-team-admin <person-id> --team <t> [--team <t2>]` (or the **Team admin** button on
  the People page) and remove with `revoke-team-admin <person-id> [--team <t>]`.
- **Registrant**: a user with a verified email that no person has (active **or** revoked), who is in a
  `register_groups` group. See below.
- Anyone else is told their account isn't authorised.

### Self-registration

A registrant lands on `/register`. The page shows their GitLab name and email (they can't change these) and asks
for their **team**. The team box suggests the teams already in use, but any name is accepted, so the first person
from a new team simply types it. A name that differs from an existing team only in letter case or surrounding
spaces is saved with the existing spelling (`" platform"` becomes `Platform`).

Submitting creates the person exactly as `codeburn team admin add-person --name <GitLab name> --email <GitLab email>
--team <team>` would, and shows a one-time enrollment token (valid 7 days, one machine) with the same install
commands the CLI prints, then the `register_note`. The session becomes a member session.

Members (self-registered or added by an admin) get a **Set up another machine** link in the viewer's header. It
opens `/register`, which skips the team form and offers **Create a new install token**. The page then shows the
token with the same install commands. Use it for:

- **A second machine.** Each machine enrolls with its own token and gets its own device credential.
- **A machine whose credential was revoked or lost.**
- **A registrant who reloaded the page** before copying their first token.

It isn't needed to update a machine that already syncs: `codeburn update` installs the server's current build and
keeps the device's credential (see [Client updates](#client-updates)).

Details:

- The link appears only while self-registration is on (`register_groups` is not empty). With GitLab sign-in but no
  self-registration, members ask an admin for `codeburn team admin rotate-enrollment <person-id>`.
- A new token cancels any earlier token the person hasn't used yet. Set up one machine before creating the next
  token.
- Each session can create at most 10 tokens an hour, and each one is logged to stderr.
- Members can't see other devices in the viewer. A member retires a machine by running `codeburn sync logout` on
  it, which revokes that device on the server. For a machine they no longer have, an admin uses
  `codeburn team admin list` and `codeburn team admin revoke <device-id>`.

Registrations are logged to stderr. A revoked person can't register again with the same email.

GitLab sign-in sessions last 12 hours, the same as viewer-key sessions; after that, users sign in again.

### Member profile and hidden projects

A signed-in member (not an admin viewer key) gets a **My profile** tab in the viewer. It edits only their own record:

- **Name.** Free text, 1-100 characters. The header and the people lists show the new name at once.
- **Team.** Pick an existing team or type a new one, with the same rules as registration (a name that differs from an
  existing team only in case or spacing takes the existing spelling).
- **Email.** Read only. It is what links the GitLab login to the person.
- **Hidden projects.** The tab lists every project the member has sent usage for. A hidden project's usage still counts
  in their totals, but every other view (admins included) shows it as `unknown`: the daily totals, models and tools,
  sessions, and the repo and pull-request list on **Repos & PRs** (the repo reads `unknown` and PR links are dropped).
  Hiding applies to usage already stored and to anything that arrives later, even if it is sent after a re-sync.
  Unhiding restores the real names. Only the member sees the real names, in their own profile.

Who can see what: the real project names are kept in the database so unhiding can restore them, and are exposed only by
the member's own profile endpoint. A server operator with direct database access can still read them (`spans.real_project`
and the `hidden_projects` table); hiding is a privacy control inside the viewer, not encryption.

`codeburn team admin merge-person` moves a person's hidden projects along with their usage, and `delete-person` removes
them. Admins have no profile page (`/api/team/profile` is 404 for a viewer key and 403 for a not-yet-registered GitLab
user).

### Troubleshooting

The server logs the reason for every failed GitLab sign-in to stderr. The browser only sees one of two messages:

- **"Your GitLab account isn't authorised"** (`?login_error=denied`): sign-in worked, but the rules above gave no
  access. The log shows `GitLab sign-in denied for <email>`. Common causes:
  - the email isn't verified in GitLab;
  - the enrolled email differs from the GitLab one;
  - the email belongs to a revoked person;
  - two active people share the email;
  - the user isn't in any `admin_groups` or `register_groups` group (check the spelling of the full path).
- **"GitLab sign-in failed"** (`?login_error=failed`): the round trip broke. The log shows
  `GitLab sign-in failed: <reason>`. Common causes:
  - a wrong client ID or secret, or a renewed secret not yet copied to the server (token endpoint returns 401);
  - a redirect URI in GitLab that doesn't match `public_url` (GitLab shows its own error page before coming back);
  - the server can't reach GitLab, or doesn't trust its certificate;
  - the sign-in took longer than 10 minutes, or was started in another browser.
- **GitLab says "The redirect URI included is not valid"**: the application's Redirect URI must be exactly
  `<public_url>/auth/gitlab/callback`.
- **No GitLab button:** both `client_id` and `client_secret` must be set; check the startup log line.
- **Too many failures:** after 10 failed sign-ins (GitLab or viewer key) in a minute, an IP address is paused for
  the rest of that minute. If this hits people who made no mistakes, the server is behind a proxy without
  `trust_proxy`, and everyone is sharing the proxy's address; see [TLS and reverse proxy](#tls-and-reverse-proxy).

## Storage: SQLite or PostgreSQL

| | SQLite (default) | PostgreSQL |
| --- | --- | --- |
| Setup | none; `<data-dir>/team.db` | `--database-url postgres://user:pw@host:5432/db` |
| Fits | up to a few dozen people, one server | larger teams, managed backups, several admin hosts |
| Needs | Node 22.13+ (`node:sqlite`) | the `pg` driver (bundled dependency) |

Select PostgreSQL with `--database-url`, the `CODEBURN_TEAM_DATABASE_URL` environment variable, or `database_url` in
`team-server.json` (in that order of precedence). Tables are created automatically (`schema_version` tracks the
schema). Back up the data dir (SQLite) or the database (PostgreSQL); `team-server.json` lives in the data dir either
way.

The server upgrades the schema in place on startup. Schema v2 adds columns to the stored spans and rebuilds the daily
rollup from them, so existing data stays. Usage stored before v2 shows zero for the new counts, and as `unknown` speed.
A server refuses to start on a database written by a newer version.

## TLS and reverse proxy

The sync client only accepts `https://` URLs off loopback. Either terminate TLS in a reverse proxy (recommended) or
pass `--tls-cert` and `--tls-key`. The server speaks plain HTTP behind the proxy and must be bound to a private
interface. The viewer session cookie is `HttpOnly; SameSite=Strict`, and the API rejects requests whose `Origin`
differs from `Host`, so the proxy must forward the original `Host` header.

Caddy:

```caddyfile
codeburn.example.com {
  encode gzip
  reverse_proxy 127.0.0.1:8787
}
```

nginx:

```nginx
server {
  listen 443 ssl http2;
  server_name codeburn.example.com;
  ssl_certificate     /etc/letsencrypt/live/codeburn.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/codeburn.example.com/privkey.pem;
  client_max_body_size 12m;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

The session cookie gets the `Secure` attribute when the server terminates TLS or the proxy sends `X-Forwarded-Proto: https` (Caddy does; the nginx example above does).

Behind either proxy, set `trust_proxy` (`CODEBURN_TEAM_TRUST_PROXY=true`). The server pauses sign-in and enrollment for
an address after repeated failures, and without this setting every request appears to come from the proxy, so anyone
sending bad keys would pause them for all users. Caddy sets `X-Forwarded-For` by itself; the nginx example sets it
explicitly. Also set `public_url`, and make sure the proxy only answers for your hostname: the default nginx server
block should not forward to the team server.

## Docker

The image builds the CLI and the viewer from source, so no local build is needed first. Its build context is limited
by `Dockerfile.team.dockerignore` (an allowlist), so host `node_modules` and `dist` never reach the image.

Server plus PostgreSQL 17, from the repo root:

```bash
docker compose -f docker-compose.team.yml up -d --build
docker compose -f docker-compose.team.yml exec server \
  node dist/cli.js team admin add-person --name "Ada" --team platform --url https://codeburn.example.com
docker compose -f docker-compose.team.yml exec server node dist/cli.js team admin add-viewer --name "Manager"
```

Settings come from the environment or a `.env` file next to the compose file:

```dotenv
# Password for the bundled PostgreSQL. Applied when its volume is first created.
POSTGRES_PASSWORD=change-me
# Host port, bound to 127.0.0.1 only.
CODEBURN_TEAM_PORT=8787
# Organisation name shown in the viewer and in the installer's consent question.
CODEBURN_TEAM_ORG_NAME=Example Ltd
# Address written into /install.sh and /install.ps1 (https, no path).
CODEBURN_TEAM_PUBLIC_URL=https://codeburn.example.com
# What the installer does once a machine is connected: manual (each person chooses) or all (send everything accepted,
# turn on automatic sync, push history without asking).
# CODEBURN_TEAM_INSTALL_MODE=manual
# What the server accepts (true/false). Leave commented to keep the team-server.json value (default false).
# CODEBURN_TEAM_ACCEPT_SESSION_DETAIL=true
# CODEBURN_TEAM_ACCEPT_FINDINGS=true
# CODEBURN_TEAM_ACCEPT_COACHING=true
# Days to keep stored data (default 400).
# CODEBURN_TEAM_RETENTION_DAYS=400
# Optional GitLab sign-in; see "GitLab sign-in" above. Sign-in is off unless both client values are set.
CODEBURN_TEAM_GITLAB_URL=https://gitlab.example.com
CODEBURN_TEAM_GITLAB_CLIENT_ID=
CODEBURN_TEAM_GITLAB_CLIENT_SECRET=
CODEBURN_TEAM_GITLAB_ADMIN_GROUPS=acme/platform-leads
CODEBURN_TEAM_GITLAB_REGISTER_GROUPS=acme
CODEBURN_TEAM_GITLAB_REGISTER_NOTE="Questions? Ask in #codeburn on Slack."   # quoted: an unquoted " #" starts a comment
```

Compose passes through every variable in the table above except `CODEBURN_TEAM_DATA_DIR` and
`CODEBURN_TEAM_CLIENT_PACKAGE` (the image sets those) and `CODEBURN_TEAM_DATABASE_URL` (compose points it at the bundled
PostgreSQL). A variable that is empty or unset leaves the `team-server.json` value in place, so the `.env` example above
only overrides what you uncomment. The compose file's own comments list each variable.

Change a setting by editing `.env` and running `up -d` again; the server container is recreated and the data stays in
the `team-data` and `pg-data` volumes. `POSTGRES_PASSWORD` is applied only when the database volume is first
created; changing it later needs `ALTER USER` in PostgreSQL as well. The server is published on loopback only, so put
the reverse proxy in front. `docker compose ... down` keeps the data, and `down -v` deletes it.

SQLite only, without compose:

```bash
docker build -f Dockerfile.team -t codeburn-team .
docker run -d --name codeburn-team -p 127.0.0.1:8787:8787 -v codeburn-team:/data codeburn-team
docker exec codeburn-team node dist/cli.js team admin add-viewer --name "Manager"
```

## Paperclip agents (fleets)

A **fleet** is one device credential that reports for many members. Use it for a [Paperclip](../providers/paperclip.md) host: each Paperclip agent shows up in the viewer as its own member, with its own cost, models, projects and sessions, and carries an **agent** badge on the People page (with a People / Agents filter). Agents are not people: they have no email, never match a GitLab sign-in, and can't self-register.

1. On the server, create the fleet. Its members join the team you name (default "Agents"):

   ```
   codeburn team admin add-fleet --name "Paperclip" --team "Paperclip agents" --source paperclip
   ```

   It prints a one-time token (valid 7 days) and the commands for the Paperclip host. `codeburn team admin rotate-enrollment <fleet-id>` issues a new one.

2. On the machine that runs Paperclip (CodeBurn installed from this server):

   ```
   codeburn sync fleet setup https://team.example.com --token cbe_… --source paperclip --auto
   codeburn sync fleet push --since all
   codeburn sync fleet status
   ```

   `--auto` also pushes daily (`--auto hourly` for hourly). Without it, push by hand. The fleet sends at the session detail level when the server accepts it (`accept_session_detail`), else summary; `--detail summary` asks for less. `codeburn sync fleet logout` revokes this host's fleet device.

How it works:

- The fleet credential is separate from the person's own enrollment. The same host can be both: its own Claude or Codex usage goes to the person, the agents' usage goes to the fleet. Once a fleet is set up, the person's push stops sending the agents' calls, so nothing is counted twice.
- Each agent is one `resourceSpans` carrying `codeburn.member.id` (Paperclip's opaque agent id) and `codeburn.member.name` (the agent's display name). The server creates the person on first sight, keeps the name current, and files them under the fleet's team. Only a fleet device can do this: member attributes from a person's device are ignored.
- A fleet holds at most 1000 members. A revoked agent is never recreated: `codeburn team admin revoke <person-id>` on an agent keeps its history and rejects its new spans.
- `codeburn team admin revoke <fleet-id>` revokes the fleet's devices. `codeburn team admin list` shows fleets with their member and device counts, and marks agents.
- Fleet devices can't send findings or coaching snapshots (they describe one person's own work).
- The discovery document gains `"fleet": true`; a client refuses a server without it. The server upgrades its database in place (schema v6).

## Endpoints

- `GET /.well-known/codeburn-export.json`: discovery (`auth: "enrollment"`, `enroll_path`, `revoke_path`, `traces_path`,
  `detail_levels`, `findings_path` when enabled, `client_package` when a client package is configured, `install_mode`,
  `status_path`).
- `GET /install.sh`, `GET /install.ps1`, `GET /install/codeburn-team.tgz` (alias `/install/codeburn.tgz`), `GET /install/codeburn-team-<version>.tgz`: client
  distribution, only when a client package is configured (404 otherwise). No authentication.
- `POST /v1/enroll`: `{token, label?, device_id?}` returns `{credential, device_id, person}`; 401 for unknown, used,
  expired or revoked tokens.
- `POST /v1/revoke`: `Authorization: Bearer cbd_...`. Revokes the calling device only (used by `codeburn sync logout`);
  200 `{ok: true}`, 401 when the credential is unknown or already revoked.
- `POST /v1/device/status`: `{state: "acceptance-required" | "ok", changed?: string[]}`, `Authorization: Bearer cbd_...`.
  A scheduled run that paused for acceptance (or resumed) says so, without usage; stamps last seen and the client
  version. 400 `invalid_state`, 401 for an unknown credential. See [Paused devices](#paused-devices).
- `POST /v1/traces`: OTLP/HTTP JSON, `Authorization: Bearer cbd_...`. Max 1000 spans and 10 MB per request.
  Re-sending a span id overwrites it, so pushes are idempotent. A span id owned by another person is never
  reassigned.
- `POST /v1/findings`: `{captured_at, findings}`, only when `accept_findings` is on. The latest snapshot per person
  is what Insights shows; the last snapshot of each day is also kept (until retention) so the "Recurring optimize
  findings" table can show progress against each person's snapshot from an earlier day: New, Improving, Worse,
  No change, or Resolved (gone from the latest snapshot), plus the day a finding was first seen. Nothing shows until a
  person has snapshots from two different days.
- `POST /v1/coaching`: `{captured_at, coaching}`, only when `accept_coaching` is on (404 `coaching_disabled` otherwise,
  400 `coaching_required` when `coaching` is not an object). The latest snapshot per person is kept.
- `GET /auth/gitlab/login`, `GET /auth/gitlab/callback`: GitLab sign-in, only when it is configured (404 otherwise).
- `/register`: the self-registration page (part of the viewer). Once a token exists it also lists what to run after
  setup (choose what to send, `sync auto enable --accept`, `sync status`, `sync push --since all`), limited to the
  options this server accepts (`accept_session_detail`, `accept_findings`, `accept_coaching`). `codeburn team admin
  add-person` and `rotate-enrollment` print the same steps.
- `POST /api/team/admin/people` (admin viewers only, 404 for anyone else): body `{ name, email, team }`. Creates the person
  exactly as `add-person` does, for people who cannot sign in with GitLab, and returns the same install object as
  registration. Errors: `invalid_name`, `invalid_email`, `invalid_team` (400), `email_taken` (409). The viewer's
  **People** page has an **Add user** button that calls it and shows the token and install steps in a dialog.
- `POST /api/team/admin/people` also works for team admins, limited to their teams (`403 team_not_allowed` otherwise).
  `POST /api/team/admin/people/:id/token` issues a fresh install token for a person (full admins: anyone; team admins:
  people in their teams; 404 otherwise) and returns the same install object. `POST /api/team/admin/people/:id/team-admin`
  with `{ teams: [...] }` sets the teams a person administers (full admins only; an empty list revokes).
- `GET /help`: a public, server-rendered help page for members: install and connect, finish setup, what is sent, changing
  it, checking it, upgrading, another machine, logging out, uninstalling and troubleshooting. It shows the install
  one-liners only when a client package is served and only the options this server accepts. It uses `public_url` (or
  the validated Host header) for the server address, like the installers, and is linked from the dashboard header,
  the install-token page and the installer scripts.
- `/api/team/*`: viewer API (auth-methods, login, logout, meta, overview, people, models, tools, projects, sessions,
  work, insights, `coaching` (the per-person table behind the Insights page), `registration` / `registration/token` for self-registration, and `profile` for a member's own details:
  `GET` reads them and `POST {name?, team?, hidden_projects?}` changes them, with identity taken from the session). "Tokens" in these
  responses are input + output + cache read + cache write; `cache_read_ratio` is cache reads / (input + cache reads).
  `calls` counts requests: accounting-only records add cost but no call. `one_shot_rate` is edit prompts that needed
  no retry / edit prompts, and is null until a client sends turn outcomes. `tools` returns MCP tools, skills and
  subagent types with the spend of the calls that used each one (a call that used two counts toward both). `work`
  returns repos and PRs from git attribution, with each session's total spend, and is 404 without
  `accept_session_detail`. `projects/:name` returns one project in depth (404 when it has no usage in the period): totals,
  a daily trend, models (plus a model-by-category matrix), people, the MCP tools, skills and subagent types used, and the
  insights computed for that project alone (no coaching rules or findings, which are per person). When
  `accept_session_detail` is on it also lists the project's recent sessions (up to 500), each with the models it used,
  costliest first. It takes the same `from`, `to`, `team` and `person` filters and role scoping as the other routes,
  and a project a member hid shows only as `unknown`. With `accept_session_detail` on, `people/:id` also returns
  `prompt_prefix`: an estimate of the person's system prompt + tool definitions, per provider and month over the 12
  months ending at `to`. It is the median cache read on the first call of each session. A new session can only read from
  the cache what an earlier session wrote, and that shared part is the system prompt and tools. `starting_context_tokens`
  is the median of that first call's whole input, which adds project instructions, reminders and the first message.
  Subagent sessions and sessions whose first call read nothing from the cache are left out. A month needs 3 such warm
  sessions, or its figures are null. Only Claude Code is estimated: other tools send per-run totals or seldom report a
  cache read. No client change is needed, because it uses the per-call tokens already sent. `outcomes` returns the productivity measures described below; it always answers, with
  `attribution: false` and no landed-work figures when `accept_session_detail` is off.

## Outcomes

The Outcomes page answers "what did the spend produce?" for the team, project or person the filters select. It never
uses lines of code. The same section appears on each person's page, with that person's figures beside their own
previous period, followed by their comparison with the team, the insights about them, their repos and pull requests,
their MCP tools and skills, and their recent sessions.

Five measures lead the page, and they are meant to be read together:

| Measure | What it is | Needs |
|---|---|---|
| Landed commits per active week | Commits in main and not reverted, per person-week with any usage, for people who send attribution | `accept_session_detail` and `codeburn sync push --attribution` |
| Cost per landed commit | Spend of the attributed sessions / landed commits | the same, and 5 landed commits |
| One-shot edits | Edit prompts that needed no retry / edit prompts | 10 edit prompts |
| Corrections | Prompts that told the assistant it got something wrong / prompts, from the latest coaching snapshots | `accept_coaching`, and 20 prompts |
| Debugging share of spend | Spend on the `debugging` category / spend | nothing extra |

The "All measures" table adds commits made, reverted commits and revert rate (10 commits in main), pull requests
worked on and cost per pull request (3), session yield (attributed sessions with an edit prompt that landed a commit,
5 sessions), retries per edit prompt, tool-error, interrupt and override rates (50 calls), cost per hour of assistant
work, time waiting on tools, reworked files and time to first edit. Below it are a week-by-week table (weeks start on
Monday, UTC, and a partial first or last week is marked), a table per project, and the work mix by category.

How to read it:

- A dash means the sample is under the floor in brackets above, not zero.
- Each figure is shown beside the period of equal length immediately before. Coaching figures have no earlier period,
  because the server keeps only the latest snapshot per person.
- A commit seen on two sessions counts once. Sessions are matched to commits by time window, so landed work is an
  estimate.
- Override rate and cost per hour of assistant work use only the calls and spend of the tools that reported the count
  in the period (active time comes from Codex, hand-changed edits from Claude Code).
- A hidden project counts in the totals but gets no project row.
- A commit count ignores size, a pull request's merge state is not known, and commits made outside an assistant session
  don't appear. These measure work done with the assistant, not everything a person produced.

## Insights

The Insights page has three parts: a "Who might need coaching" table (one row per person next to the team median,
people with the most flags first), insight cards grouped into coaching opportunities, spend to watch, and setup or
missing data, and the recurring `optimize` findings (with the names of the people who have each). Every card names the
person (linking to their page), shows the numbers behind it as small tables, and says what to try. The tables and cards
come from `GET /api/team/coaching` and `GET /api/team/insights`.

Rules that compare a person with the team use the median of the people who have enough data for that measure, and need
at least 2 such people (`MIN_PEERS`). A person is never compared with only themselves. Rules marked "absolute" use the
same thresholds as the coaching notes of the local `codeburn report` and work for a single person.

| Insight | Kind | Fires when | Evidence shown |
| --- | --- | --- | --- |
| `low-cache-read` | training | Cache-read ratio below half the team median (at least $1 spend). | Ratio against median, session count and average length. |
| `premium-on-simple` | training | Premium models (name contains `opus`, `gpt-5`, `o3` or `pro`) are over 50% of a person's spend (at least $1) on conversation, exploration, general or unknown work. | Model by task type with spend and share, and the projects. |
| `spend-spike` | cost | Last 7 days above 2x the 7 days before and more than $5 higher. | The projects and models that grew most. |
| `low-one-shot` | training | One-shot rate more than 20 points below the team median (at least 10 edit prompts). | Rate, retries per edit prompt, and one-shot rate by task type against the team's. |
| `weak-task-type` (absolute) | training | A task type with at least 5 edit prompts and a one-shot rate under 60%, for people `low-one-shot` did not already flag. | One-shot rate by task type. |
| `no-plan-mode` (absolute) | training | One-shot rate under 60% (at least 10 edit prompts) and no call used plan mode. | Plan-mode calls and share against the team's. |
| `tool-errors` | setup | At least 5 failed tool calls per 100 and above 2x the team median (at least 50 calls). | Errors and rate, and the person's most used MCP tools. |
| `frequent-interrupts` | training | At least 5% of calls interrupted and above 2x the team median (at least 50 calls). | Interrupted calls and share. |
| `fast-mode-share` | cost | Fast mode is 25% or more of the period's spend. | Fast spend by person. |
| `frequent-corrections` (absolute) | training | At least 15% of prompts, and at least 3, told the assistant it was wrong. Needs a coaching snapshot. | Prompts, corrections and share. |
| `slow-first-edit` (absolute) | training | Median time to first edit of 5 minutes or more over at least 3 sessions. Needs a coaching snapshot. | Sessions and median time. |
| `file-churn` (absolute) | training | At least one file edited in 3 or more sessions. Needs a coaching snapshot. | File count and the busiest file's sessions and edits (no names). |
| `coaching-not-shared` | setup | Someone with usage in the period has no coaching snapshot (only when `accept_coaching` is on). | The people, their team and spend. |

Insights are computed over the period and filters of the page. The coaching snapshot insights are the exception: a
snapshot covers the 30 days before it was taken, so they ignore the date range and the project filter, and each card
says which window it covers.

The constants live in `src/team-server/insights.ts`.

## Coaching snapshots

Some of the coaching signals in `codeburn report` (how often the person corrected the assistant, time to first edit,
files reworked across sessions) are worked out from prompt text and file edits, so they can only be computed on the
person's machine. With `accept_coaching` on, a client that has coaching sharing on uploads one small snapshot a day
after a successful push:

```json
{"captured_at": "...", "coaching": {
  "period": {"label": "Last 30 days", "start": "2026-10-02", "end": "2026-11-01"},
  "user_turns": 40, "corrections": 10, "sessions_with_edits": 6, "median_time_to_first_edit_ms": 480000,
  "reworked_files": {"files_in_3plus_sessions": 2, "max_sessions": 5, "max_edits": 17}
}}
```

Counts only. Prompt text, file names and paths never leave the machine, and the server re-validates every field with
an allow-list and clamps the numbers, so a modified client can't store anything else. Sharing is off by default. A
person turns it on with `codeburn sync setup ... --share-coaching` or `codeburn sync config coaching on`, which, like
findings, needs them to accept the changed consent before automatic sync continues. The local `codeburn report` is
unchanged. Merging people moves the snapshot to the target when it has none, and deleting a person removes it.
