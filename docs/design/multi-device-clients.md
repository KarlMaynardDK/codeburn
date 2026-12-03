# Multi-device data in the desktop clients

Status: proposal, not started

Scope: the macOS menubar (`mac/`), the Windows tray (`windows/`) and the
Electron desktop app (`app/`), plus the CLI pieces they depend on
(`src/sharing/`, `src/serve.ts`, `src/quota/`).

Source: an in-depth read of the sync layer in token-monitor
(github.com/Javis603/token-monitor, commit 2b364e44). Each requirement names
the token-monitor file its technique comes from.

Companion spec: `live-session-and-quota-signals.md` covers single-machine live
signals. This one covers data that crosses devices, and data shared between
the three clients on one machine.

## Summary

Token-monitor's sync is built around one idea: every device keeps a normalized
record of itself, a hub keeps the last record from each device and aggregates
them on read, and viewers are told when something changed. A device that goes
quiet stays visible and is marked stale.

CodeBurn already has the transport for a personal multi-device view: paired
devices over mutual TLS (`src/sharing/`) and a Combined scope in all three
clients. What it lacks is everything token-monitor does after the bytes
arrive. Today a combined view is a live pull that only works while the other
machine happens to be sharing, sums five headline numbers, forgets the answer
immediately, and knows nothing about quota.

This spec keeps CodeBurn's transport and trust model and ports token-monitor's
record keeping, aggregation, freshness and client publication rules onto it.

Team sync (`sync push`, the team server) is unchanged. It stays an hourly or
daily OTLP batch. The one exception is R11, which only surfaces its status.

## Provider coverage

Everything here is provider-neutral. Shared payloads are built with
`provider: 'all'`, so device records, staleness, period windows, the full merge
and the folder transport carry Claude, Codex, Cursor, Copilot and every other
tracked tool without per-tool work. No tool loses support.

Two requirements touch per-provider code, and both apply to all quota adapters
in `src/quota/`, not to Claude alone:

- **R4 needs a stable account identity per provider** to build `accountKey`.
  Where Claude is used as the example below, the same rule holds for the
  others. From the adapters as they stand: Codex has `tokens.account_id` and
  the `sub` claim of its id token; Cursor has the `sub` claim of its session
  token. Copilot, Gemini and the remaining adapters need the same audit. A
  provider with no stable identity still shows quota locally and across
  clients on one machine (R13); its readings are just never merged across
  devices.
- **R13 moves every adapter behind one cache**, which also gives the macOS and
  Electron clients the providers and multi-account profiles the CLI already
  supports.

## What token-monitor does, and what transfers

| Technique | token-monitor | Transfers to CodeBurn clients |
|---|---|---|
| Last record per device, kept when the device is offline, flagged `stale` | `usage.js` `aggregateDevices`, `syncUploadInterval.js` | Yes: R1 |
| A device's "today" expires at that device's own local midnight | `periodWindows.endsAt`, `isPeriodExpired` | Yes: R2 |
| Aggregate on read across full records (models, tools, projects, history) | `aggregateDevices`, `addPeriodInto` | Yes: R3 |
| Quota readings ride the device record; same account deduped by hashed key, freshest wins | `limits/core.js` `aggregateLimits` | Yes: R4 |
| Content key vs freshness: resend the body only when content changed | `hubProtocol.js` `hubStatsContentKey`, `freshnessEvent` | Yes, as conditional pulls: R5 |
| SSE stream with snapshot, revisioned JSON Patch deltas, heartbeats, backpressure recovery | `hubDelta.js`, `hubProtocol.js`, API.md stream v4 | Optional: R6 |
| Host the hub inside the desktop app while it runs | widget Host mode | Yes: R7 |
| One publication per window, remote reason beats local, immutable snapshots with ids | `statsPublisher.js` | Yes: R8 |
| Classified connection failures | `syncConnection.js` | Yes: R9 |
| Shared lists with compare-and-swap revisions (subscriptions, aliases, pricing, account labels) | API.md `/api/subscriptions`, `/api/sync/settings/:kind` | Yes: R10 |
| File-per-device sync through a cloud folder, no server | `icloudSync.js` | Yes, generalized: R12 |
| Upload deltas against an acknowledged baseline | `uploadDelta.js`, `syncPayload.js` | No. Payloads here are small and pulled; R5 covers the saving |
| Cloudflare Worker hub, public stats route, shared-secret auth | `worker/` | No. Paired mTLS is stronger and nothing here needs a public hub |
| Session title sync with consent generations and revocation journal | API.md title sync | No. CodeBurn's sanitizer already strips session rows |

## Current state (from the branch)

- **Sharing is pull-only and on demand.** A combined request pulls every remote
  concurrently with a 3 s connect and 15 s read timeout (`src/sharing/host.ts`,
  `client.ts`). Nothing is cached, so an unreachable peer contributes nothing
  and is reported only as `reachableCount < deviceCount`.
- **The share server stops after 10 idle minutes** unless `--always`
  (`share-run.ts`), so pulls usually fail unless the other machine is actively
  being used to share.
- **Only headline numbers merge.** `summarizeDeviceUsage` sums cost, calls,
  sessions and four token counters. Models, providers, tools and history are
  not merged.
- **No account or session identity.** `host.ts` notes sessions are "a numeric
  wire sum only until a cross-device identity contract exists".
- **No quota on the wire.** `MenubarPayload` has no quota fields.
- **Peer addresses are static.** Host and port are stored at pairing time and
  never re-resolved, so a DHCP change breaks the pair.
- **Serve memoizes combined output for up to 5 minutes** and its watchers only
  see local roots, so remote changes cannot invalidate it.
- **No client reads serve's `generation` stamp.**
- **Pairing UI is missing.** macOS and Windows have a scope picker only.
  Electron lists devices but tells the user to run `codeburn devices add`.
- **Quota is fetched three different ways on one machine**: native Swift
  services on macOS, `app/electron/quota/` in Electron, and both
  `codeburn quota` and a direct call in `plan.rs` on Windows. None shares a
  reading with another, and each can earn its own 429.
- **The sanitized payload still carries `claudeConfigs`, which includes a
  filesystem path.**
- **Electron's sync status pane reads the wrong field names** (see R11).

## Requirements

### R1. Device records with last-good retention and staleness

Reference: `aggregateDevices` in `src/shared/usage.js`,
`staleAfterMsForSyncUpload` in `src/shared/syncUploadInterval.js`.

Introduce a device record store in the CLI: one file per paired device under
`<config dir>/sharing/records/<fingerprint>.json`, mode 0600, written
atomically (temp file, fsync, rename).

```ts
type DeviceRecord = {
  schema: 1
  deviceId: string            // cert fingerprint; 'local' is never stored
  name: string
  platform: string            // e.g. darwin-arm64
  clientVersion: string
  generatedAt: string         // producer's clock, from the payload
  receivedAt: string          // this machine's clock at successful pull
  contentKey: string          // R5
  periodWindows: PeriodWindows // R2
  payload: SanitizedPayload   // exactly what the peer sent, re-sanitized
  quota?: SharedQuota          // R4
}
```

Rules:

- A successful pull replaces the whole record. A failed pull changes nothing.
- Combined output always includes every paired device. Each carries
  `receivedAt`, `ageMs` and `stale`.
- `stale` is `ageMs > staleAfterMs`. Default `staleAfterMs` is 10 minutes, or
  twice the device's advertised refresh interval if that is longer.
- A stale device still contributes its retained totals, subject to R2. It is
  never silently dropped. Removing a device is an explicit user action.
- Records are keyed by fingerprint everywhere. `devices rm` and every client
  control address a device by fingerprint, never by display name, since two
  machines can share a hostname.

Client presentation: per-device row shows name, platform, "updated 4m ago",
and a stale treatment. The tray badge's dimmed shortfall marker now means
"some devices are stale" and its tooltip names them.

### R2. Period windows

Reference: `periodWindows` in docs/API.md, `isPeriodExpired` in `usage.js`.

A retained record makes a new bug possible: a laptop that last reported at
17:00 yesterday would keep adding yesterday's spend to today's combined total.

- Every shared payload carries
  `periodWindows: { timeZone, today: { key, endsAt }, month: { key, endsAt } }`
  where `endsAt` is the UTC instant of the producer's next local midnight or
  month start.
- When aggregating, skip a device's `today` once `now >= today.endsAt`, and its
  `month` once `now >= month.endsAt`. All-time and history never expire.
- A payload without `periodWindows` (an older peer) falls back to comparing the
  UTC day of `generatedAt`.
- The device row then reads "no data for today yet" instead of showing zero as
  if it were measured.

### R3. Full aggregation on read

Reference: `aggregateDevices`, `addPeriodInto`, `mergePeriods` in `usage.js`.

Replace `summarizeDeviceUsage`'s five-number sum with a structural merge of
the retained records plus the local payload.

- Merge every additive section of `current`: providers, provider details,
  top models, tools, skills, subagents, MCP servers, activities, and
  `history.daily` by date.
- Rates and ratios are never summed. Carry their numerators and denominators
  and divide at display. This applies to one-shot rate, cache hit percent and
  any tok/s figure. If a peer only sent the ratio, leave the combined ratio
  unknown.
- Sections one device omitted are marked incomplete in the output
  (`combined.incomplete: ['models', ...]`) so a client can label a partial
  breakdown rather than present it as whole.
- Round costs once, after summation.
- Output shape: keep `combined` and `perDevice` for existing clients, and add
  `combined.current` with the same shape as a local `current`. A client can
  then render the Combined scope through the exact views it uses for Local.
- `--combined-details` becomes unnecessary for rendering and can stay as a
  debugging aid. Allow it in `SERVE_OPTIONS`; today serve refuses it.

Session identity. Give each session row the accounting key
`<provider>:<sessionId>`. When two devices report the same key (a synced home
directory, or a transcript copied between machines), count it once, taking the
row with the newer `lastActivityAt`. This is the "cross-device identity
contract" `host.ts` is waiting for. It applies to the session count only,
because sanitized payloads carry no per-session token rows; say so in the
tooltip rather than imply token-level dedup.

### R4. Quota readings shared across devices

Reference: `aggregateLimits`, `normalizeLimitsSummary` in
`src/shared/limits/core.js`; docs/API.md `limits.providers[]`.

A subscription quota belongs to an account, not a machine. A laptop with no
recent reading should show the reading the desktop took two minutes ago.

Add an optional `quota` block to the shared payload:

```ts
type SharedQuota = {
  updatedAt: string
  providers: Array<{
    provider: string
    accountKey: string            // 'sha256:<hex>', see below
    status: 'ok' | 'unavailable' | 'unauthorized' | 'notConfigured'
    updatedAt: string
    planLabel?: string
    windows: Array<{
      kind: 'session' | 'daily' | 'weekly' | 'billing'
      limitId?: string
      usedPercent: number | null
      resetsAt: string | null
    }>
  }>
}
```

Rules:

- `accountKey` is a SHA-256 of the provider's stable account identity (for
  Claude: account UUID plus organisation UUID, as in F8.1 of the companion
  spec). It must be derived the same way on every platform, or the same
  account will appear twice. Never derive it from a token or a config path.
- No emails, tokens, refresh tokens or raw provider responses cross the wire.
  Sharing quota is its own opt-in, separate from sharing usage.
- Aggregate by `provider + accountKey`. Among `ok` readings the newest
  `updatedAt` wins. A reading with no `accountKey` stays device-local and is
  never merged.
- A reading from another device is displayed with its age and source device,
  and is not counted as a local probe: it does not reset local backoff and
  does not seed the adaptive-polling burn rate (F5).
- It does feed quota history (F6), merged by observation time under the rules
  already specified there.
- When a fresh remote reading exists for an account, the local client may skip
  its own scheduled probe for that account until the reading is older than
  the local cadence. This is the main rate-limit saving.

### R5. Conditional pulls

Reference: `hubStatsContentKey`, `freshnessEvent` in `src/shared/hubProtocol.js`.

Token-monitor separates what changed from when it was last confirmed. Apply the
same split to the existing pull.

- The producer computes `contentKey`: a hash of the sanitized payload with
  transport-only fields removed (`generated`, hydration stamps, quota
  `updatedAt`).
- `GET /api/usage` honours `If-None-Match: <contentKey>`. Unchanged content
  returns `304` with a small JSON freshness body:
  `{ generatedAt, periodWindows, quotaUpdatedAt }`.
- On `304` the receiver updates `receivedAt` and the freshness fields in the
  record and keeps the payload. On `200` it replaces the record.
- Reuse the TLS agent across pulls to one peer instead of opening a fresh
  socket each time (`client.ts:49`).

With this, a background refresh of an idle peer costs one small round trip, so
the pull cadence in R7 can be short without moving megabytes.

### R6. Optional push stream between paired devices

Reference: `src/shared/hubDelta.js`, stream v4 in docs/API.md,
`SSE_BACKLOG_LIMIT_BYTES` in `hubProtocol.js`.

Not required for a correct combined view. R1 to R5 give a view that is at most
one pull interval old. Build this only if that proves too slow in practice.

If built, add `GET /api/peer/stream` behind the same bearer-plus-fingerprint
check as `/api/usage`:

- Every connection starts with a complete `snapshot` event.
- Later events are `delta` (RFC 6902 `add`, `remove`, `replace` against the
  receiver's baseline), `freshness` (timestamps only), or a full `stats` event
  when a patch would be no smaller.
- Each delta and freshness event carries `baseRevision` and `revision`. Apply
  only when `baseRevision` equals the held revision and `revision` is exactly
  one greater. Anything else: drop the connection and reconnect for a snapshot.
  Never apply a partial patch.
- Keyed row maps are compared row by row; an array whose length changed is
  replaced whole.
- Heartbeat comment every 30 s. The receiver treats 90 s without bytes as dead
  and has a separate 15 s deadline for opening a connection.
- A backpressured subscriber gets at most 1 MiB of queued output; beyond that,
  frames are skipped and one full snapshot recovers it.
- The stream's baseline is private to the connection. It is never updated from
  a REST pull or from local presentation state.

### R7. A resident owner for sharing

Reference: token-monitor's widget Host mode, where the hub runs for as long as
the app does.

- When the user has enabled sharing, the resident `serve` process owns the
  share server for the life of the client app. The 10-minute idle stop applies
  only to the standalone `codeburn share` command.
- The same process owns a background puller: every 60 s with a client window
  open, every 5 minutes otherwise, on the existing power-aware tiers. Pulls go
  through R5, so an unchanged peer is cheap.
- On connect failure, re-resolve the peer by fingerprint over mDNS and retry
  once at the new address before recording a failure. Persist the new address.
  This fixes pairs broken by DHCP.
- One owner per machine. A pid file in the sharing directory names the owner;
  a second client attaching to a second `serve` reads the record store and
  does not start a second server or puller. This mirrors token-monitor's rule
  that a live agent suppresses the widget's own uploads.
- Windows needs `serve` for this (see F4 phase 2 in the companion spec). Until
  then the Windows tray reads the record store on each one-shot and triggers a
  pull when records are older than the cadence.
- Machines without a GUI: `codeburn share --always --install` registers the
  share server with the existing scheduler installer
  (`src/sync/schedule-installer.ts`) so a build server or SSH host can be a
  permanent peer.

### R8. Client publication rules

Reference: `createStatsPublicationBatcher`, `createRendererSnapshots`,
`rendererStats` in `src/electron/statsPublisher.js`.

- **Notify, then fetch.** `serve` emits `{"event":"changed","scope":"devices"}`
  when a device record is replaced or its stale flag flips. This extends the
  frame defined in F4. The client responds with its normal combined request.
- **Invalidate the memo.** A device-record change clears serve's memoized
  `--scope combined` output. Today it can be up to 5 minutes out of date with
  no way to notice.
- **Batch.** Requests to republish inside a 1 s window collapse into one. When
  a local change and a device change land in the same window, the published
  reason is the device change, so the client does not read the update as
  "nothing new from other devices".
- **One snapshot, one identity.** Clients start reading serve's `generation`
  stamp. Local detail and combined totals shown together must come from the
  same generation. macOS currently fetches the local key and the combined key
  in parallel and can show a mismatched pair; fetch combined only and take
  local detail from `combined.perDevice['local']`.
- **Replace, never mutate.** A published payload is immutable. Derived view
  models are cached against the payload object and released with it.
- **Keep detail out of the push path.** Per-device full payloads are pulled on
  demand when a device row is opened, not shipped on every refresh.
- **Cold start.** Persist the last combined payload and show it at launch with
  its age. macOS today restores the badge only and Windows restores nothing;
  Electron already does this through `usePolled` snapshots.

### R9. Connection status the user can act on

Reference: `classifyStreamFailure` in `src/electron/syncConnection.js`.

Replace the three strings in `host.ts` with a stable code per device, mapped to
localized text in each client:

| Code | Meaning | Client action offered |
|---|---|---|
| `refused` | Nothing listening | "Sharing is off on that device" |
| `timeout`, `unreachable`, `dns` | Network path | "Not reachable on this network" |
| `unauthorized` | Token or fingerprint rejected | Re-pair button |
| `version` | Peer speaks an incompatible protocol | "Update CodeBurn on that device" |
| `server_error` | HTTP 5xx, with status as detail | Retry |
| `disconnected` | Stream ended (R6 only) | Automatic reconnect |

The code is stored in the device record beside `receivedAt`, so a client can
say "last updated 3 h ago, not reachable on this network" rather than show a
bare count.

Add protocol negotiation to make `version` possible: `GET /api/peer/hello`
returns `protocol: 2` and a `capabilities` list (`periodWindows`, `quota`,
`conditional`, `stream`, `settings`). A receiver uses only what the peer
advertises. Unknown capabilities are ignored, so mixed versions keep working.

### R10. Shared settings with compare-and-swap

Reference: `/api/subscriptions` and `/api/sync/settings/:kind` in docs/API.md.

Three pieces of configuration describe the account or the user, not the
machine, and currently live per device:

- **Plans.** Two machines each configured with `claude-max` would each add the
  plan price to a combined view. Token-monitor hit the same problem and keeps
  exactly one subscription list per sync group for that reason.
- **Model aliases** (`codeburn model-alias`).
- **Device and account display names.**

Design:

- Each group is a document `{ revision, updatedAt, value }` stored by every
  device in the pair group.
- A write sends `{ baseRevision, value }` to each reachable peer. A peer whose
  revision differs answers `409` with its current document and writes nothing.
  The editor refetches, reapplies the user's change and retries, up to three
  times.
- Among documents discovered on a pull, the highest revision wins, with the
  writer's fingerprint as tiebreak.
- `value: null` means never written. An intentionally empty list is a written
  value. A malformed body is rejected, never normalized to empty.
- A device adopts a shared group only after the user opts in for that pair
  group, with a preview when its local value differs.
- Combined plan cost reads the shared plan list once. It does not sum per
  device.

There is no central hub here, so this is last-writer-wins with conflict
detection, not atomic. Two edits on two offline devices both succeed locally
and the lower revision loses when they meet. The losing device must show that
its edit was replaced.

### R11. Team sync status in the clients

Not a token-monitor technique, but the same principle as R9: a background
upload nobody can see is one nobody trusts.

- **Fix the Electron pane.** `SettingsSharing.tsx` expects
  `{ enabled, cadence, attribution, fingerprint, acceptedAt, receipts[].timestamp }`.
  `sync auto status --json` emits
  `{ configured, killed, accepted: { fingerprint, acceptedAt, cadence, attribution }, currentMatches, changed, receipts[].at, schedule }`.
  As written the pane reports "not configured" for every user. Verify against a
  configured install, then align the pane to the CLI's shape.
- **Add `--json` to `codeburn sync status`**, which is text only today.
- **macOS and Windows:** a one-line status in Settings: last push time and
  result, and a prompt when the last receipt is `acceptance-required`.
- **Learn results without polling.** `serve` watches `receipts.jsonl` and emits
  `{"event":"changed","scope":"sync"}`.

### R12. Folder transport

Reference: `src/electron/icloudSync.js`, `icloudSyncRuntime.js`.

Peer pulls need both machines awake on the same network. Token-monitor's iCloud
mode shows a transport with neither requirement: each device writes one file
into a folder some other service synchronizes, and each reader aggregates the
files it finds.

Generalize it to any synced folder (iCloud Drive, OneDrive, Dropbox, a network
share):

- The user picks a folder. CodeBurn writes
  `CodeBurn/sync-v1/device-<sha256(deviceId)>.json` containing the R1 record
  for this device, atomically, at most once per refresh and only when
  `contentKey` changed.
- Readers accept a file only if it parses, matches the schema, is under the
  size cap, and its embedded device id hashes to its filename. An invalid or
  missing file never clears the last good record.
- Removing a device writes a tombstone listing its id. Tombstones hide records;
  they do not delete another device's file.
- Records from a folder and from a peer pull merge by `deviceId`, newest
  `generatedAt` first, so the two transports can be used together.
- The file contains the sanitized payload and nothing else. No tokens,
  certificates or pairing material are ever written there.
- The same folder can hold the R10 documents, one file per writer, with the
  same highest-revision rule.

Trust model differs from pairing: anyone who can write to the folder can
contribute a record. State that in the setup screen. Fingerprint signing of
records is a possible later hardening.

### R13. One quota reader per machine

Reference: token-monitor's single `LimitsRuntime` per device, and its rule that
a running agent owns collection for the machine.

- The CLI keeps a last-good quota cache at `<cache dir>/quota-last.json` with
  per-account `updatedAt`, status and backoff-until. `codeburn quota` gains
  `--max-age <seconds>`: return the cached reading when it is fresh enough,
  otherwise probe under a file lock so concurrent callers share one probe.
- Electron and Windows read through that path. The direct call in
  `windows/src-tauri/src/plan.rs` is removed.
- macOS keeps its native services for now but writes each successful reading
  to the same cache through `quota record` (defined in F6) and reads the cache
  before probing.
- Rate-limit backoff lives in the cache, so one client's 429 holds off the
  others. Today it is persisted in three places.
- Electron's quota uses only the first Claude config directory and macOS only
  `~/.claude`; the CLI already supports every profile. Moving both onto the CLI
  path gives all three clients multi-account quota.

### R14. Pairing and devices UI

Token-monitor's sync is set up entirely inside the app. CodeBurn's requires a
terminal on two of three clients and half a terminal on the third.

All three clients get a Devices pane with:

- This device: name (editable), fingerprint, sharing on or off, and the LAN
  addresses it is reachable at, including Tailscale and ZeroTier interfaces.
- Add a device: scan, then either enter the 6-digit PIN or approve the 3-digit
  comparison code. Incoming pair requests surface as an in-app prompt.
- Paired devices: name, platform, last updated, status from R9, per-device
  totals, remove.
- Toggles: share usage, share quota (R4), shared settings (R10).

The CLI bridges exist for list, scan, status and remove. Pair, approve and
share start need new serve commands or mutations.

## Privacy and security

- Transport and trust are unchanged: mutual TLS, pinned fingerprints, bearer
  token bound to the fingerprint.
- **Fix now, independent of this spec:** `sanitizeForSharing` passes
  `claudeConfigs` through, and that block includes a filesystem path, which
  normally contains the user's home directory name. Strip the path and keep the
  label and source id.
- Review `telemetrySnapshot` and `plugins` in the shared payload on the same
  pass; neither is needed by a peer.
- New fields are allow-listed in the sanitizer, not passed through. The
  receiver re-sanitizes as it does today.
- Device record files and the quota cache are mode 0600.
- Nothing in this spec is added to OTLP spans or the team server.

## Phasing

| Phase | Items | Why this order |
|---|---|---|
| 0 | Sanitizer path fix, R11 Electron pane fix | Defects, shippable alone |
| 1 | R1, R2, R9 | Makes Combined usable when a peer is offline; everything else builds on the record store |
| 2 | R3, R8 | Combined scope rendered through the Local views, with consistent snapshots |
| 3 | R5, R7 | Background freshness at low cost; fixes the 10-minute idle stop and DHCP breakage |
| 4 | R13, then R4 | Single quota reader first, since R4 needs a stable account key and one cache to merge into |
| 5 | R14 | Pairing without a terminal |
| 6 | R10, R12 | Shared settings and the folder transport |
| Deferred | R6 | Only if phase 3 proves too slow |

## Acceptance for phase 1 to 3

- Close the laptop lid. On the desktop, Combined still shows the laptop's
  month and all-time totals, labelled with their age and marked stale after
  the threshold. After the laptop's local midnight its "today" contribution
  drops out.
- Change the laptop's IP address. The next pull succeeds without re-pairing.
- With both machines idle for an hour, each background pull transfers the
  freshness body only.
- Send a prompt on the laptop. The desktop's Combined total reflects it within
  one pull interval, and the local detail shown beside it is from the same
  generation.
- Revoke the pairing on the laptop. The desktop row shows the re-pair action,
  not "0 of 1 devices".

## Open questions

1. R4: is sharing a hashed account key between your own paired devices
   acceptable by default once quota sharing is switched on, or should it be
   per provider?
2. R7: should enabling sharing in a client imply "always while the app runs",
   or stay a separate switch as `--always` is today?
3. R10: is last-writer-wins with conflict notice acceptable for plans, or
   should plans stay per device and the combined view simply deduplicate
   identical plan entries by provider and account?
4. R12: is a folder transport wanted at all, given its weaker trust model, or
   is paired pull plus retention enough?
5. R13: should macOS move its quota fetch behind the CLI outright instead of
   writing through to the shared cache? It removes duplicate adapters but
   loses native keychain prompts.
