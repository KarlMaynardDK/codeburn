# Live session and quota signals

Status: proposal, not started

Source: comparison with token-monitor (github.com/Javis603/token-monitor), read
at commit 2b364e44. Each feature names the token-monitor file the technique
comes from so the reference implementation can be checked.

## Summary

CodeBurn's accounting (parsing, dedup, pricing, retention) is already ahead of
token-monitor. What token-monitor does better is the live layer of the client
apps: what each session is doing right now, how long its prompt cache has left,
and how closely the quota reading tracks reality. This spec ports seven of
those techniques into the CLI payload and the desktop clients.

Team sync is out of scope. It stays an hourly or daily OTLP batch and none of
the fields added here are uploaded.

## Goals

- The tray, menubar and desktop apps show per-session state (running, waiting,
  idle), prompt-cache time remaining and context occupancy that are correct to
  within a few seconds, not within one poll interval.
- Quota readings get fresher exactly when a window is close to running out,
  without raising the idle polling cost.
- Quota readings are kept over time so the apps can show a trend per window.

## Non-goals

- No hub, SSE endpoint or any new network listener. All live data stays on the
  local machine and travels over the existing `serve --stdio` pipe.
- No change to `sync push`, the OTLP wire format or the team server.
- No new parser for token accounting. Everything here reads fields from
  transcripts and files CodeBurn already opens.

## Surfaces

| Client | Data path today | Gets push (F4) |
|---|---|---|
| macOS menubar | resident `serve --stdio` (`ServeConnection.swift`) | yes |
| Electron desktop | resident `serve --stdio` (`app/electron/cli.ts`) | yes |
| Windows tray (Tauri) | one-shot CLI spawns; `serve` is not an allowed subcommand in `windows/src-tauri/src/cli.rs` | only after adopting `serve` (F4 phase 2) |
| GNOME, VS Code | one-shot CLI spawns on a timer | no, polling stays |
| CLI, TUI | direct | not applicable |

F1 to F3 and F7 are payload fields, so every client gets them on its next
refresh whether or not it has push.

## Provider coverage

Nothing in this spec removes or narrows support for any tool. Usage accounting,
pricing and history for all providers are untouched. The features split into
two groups.

**Provider-neutral. These apply to every tool CodeBurn tracks or has a quota
adapter for.**

- F4 change notifications: `serve` watches every provider's roots, so a Codex
  or Cursor write produces a `changed` frame exactly as a Claude write does.
- F5 adaptive polling and F6 quota history: both operate on the normalized
  window shape (`usedPercent`, `resetsAt`) that every adapter in `src/quota/`
  already returns: Claude, Codex, Cursor, Copilot, Gemini, Antigravity, Kimi,
  Grok, Devin, Z.ai, Command Code and the rest.

**Per-provider. These read fields that differ by tool, so each needs its own
adapter.** The sections below describe the Claude adapter in detail because
Claude Code's transcript is where token-monitor's rules are most developed.
The same payload fields are filled for other tools as follows.

| Field | Claude Code | Codex (ChatGPT) | Cursor | OpenCode, Pi, Kimi and others |
|---|---|---|---|---|
| Live session row at all | Yes, today | **New adapter** | **New adapter** | Kimi today; others as adapters are added |
| `contextTokens` / `contextWindow` (F3) | Transcript usage | Newest rollout `token_count` event: `info.last_token_usage` for occupancy, `info.model_context_window` for capacity. Never `total_token_usage`, and never a model table, since users can configure the window | Not available locally | Where the tool records it (Kimi does) |
| `turnEnded` and `state` (F2) | `stop_reason`, plus the PID registry | `task_started` opens a turn; `task_complete` or `turn_aborted` ends it | `composerData:<id>` in `state.vscdb`: `generating`, or `aborted` with `unfinishedRunAt`, is open; `completed` is ended | OpenCode: unfinished current assistant row. Others fall back to `idleSeconds` |
| `state: waiting` (F2) | PID registry `waiting` / `blocked` | Outstanding `request_user_input` call with no matching result. This covers questions only; approval prompts are not recorded reliably | Not available | Not available |
| `promptCache` countdown (F1) | Yes | **No.** OpenAI's cache has no client-visible TTL tier, so no countdown is shown | No | No |
| `reasoningEffort` (F7) | `perTurnEffort ?? effort` | `turn_context.payload.effort`, falling back to the thread catalog's `reasoning_effort` column | No | No |
| `outputTokensPerSecond` (F7) | New estimate | Already exists (`src/codex-throughput.ts`) | No | No |
| Banked resets (F8.3) | Proposed, blocked on a decision | Already exists | n/a | n/a |

Consequences for the design:

- `src/live-sessions.ts` currently collects Claude and Kimi only. Introduce a
  small adapter interface (`collectLiveInputs(nowMs, windowMs)`) and register
  one per provider, so adding Codex and Cursor does not grow that file's
  Claude-specific scan.
- Every field is optional and absent means "this tool does not report it".
  Clients must render a row with only the fields present. A Cursor row with a
  state but no context ring, or a Codex row with no cache countdown, is the
  expected shape and not a degraded one.
- F8 is specific to Claude's account endpoints by nature. The equivalent
  questions for other providers (stable account identity, fallback sources)
  are covered generically by R4 and R13 in `multi-device-clients.md`.

Phasing below treats the Claude adapter as the first implementation of each
field and the Codex adapter as the second, in the same phase where the cost is
small (F2, F3, F7 effort), with Cursor turn state following.

## Payload changes

All additions are optional fields on `LiveSession` in `src/live-sessions.ts`
(the `liveSessions` block of `status --format menubar-json`). Old clients ignore
them. Absent always means "no evidence", never zero or false.

```ts
type LiveSession = {
  // existing fields unchanged
  state?: 'running' | 'waiting' | 'idle'          // F2
  stateSource?: 'registry' | 'transcript'         // F2
  turnEnded?: boolean                             // F2, three-state with absent
  promptCache?: { observedAt: string; ttlSeconds: 300 | 3600 }  // F1
  reasoningEffort?: string                        // F7
  outputTokensPerSecond?: number                  // F7
}
```

Mirror the type in `mac/.../Data/MenubarPayload.swift`, `windows/src/lib/glance.ts`
and the Electron renderer types.

## F1. Prompt-cache countdown

Reference: `src/shared/sessionPromptCache.js`, `docs/providers/claude.md`
("Cache warmth").

**Behaviour.** Each live Claude session shows how long its prompt cache stays
warm. When it reaches zero the next turn re-sends the whole context uncached,
which is the single most expensive avoidable event in a long session.

**Rules.** Applied to the newest main-thread assistant record found by the
existing backwards tail scan in `scanTranscript`:

1. Skip `isSidechain` records and records with `isApiErrorMessage`.
2. If `usage.iterations` exists, measure the last iteration of type `message`
   or `fallback_message`; otherwise measure `usage` itself.
3. If `cache_read_input_tokens + cache_creation_input_tokens` is zero or either
   is missing, emit no reading.
4. `ttlSeconds` is 300 when `cache_creation.ephemeral_5m_input_tokens > 0`,
   else 3600 when `ephemeral_1h_input_tokens > 0`. Mixed tiers therefore use the
   shorter TTL. A cache read with no write does not state a tier, so emit no
   reading; do not carry an earlier tier forward.
5. A `compact_boundary` or `isCompactSummary` record newer than the response
   clears the reading.
6. `observedAt` is the record's `timestamp`. A response persisted several times
   under one `message.id` keeps its first timestamp. The backwards scan must
   therefore continue past same-id duplicates to the oldest one.

The anchor is response time, not request time, so the countdown can overstate
by the length of the response. State this in the tooltip rather than pad it.

**Clients.** Show the countdown in the live-session row once the session has
been quiet for a short period (token-monitor uses 10 minutes for the 1 h tier;
for the 5 m tier show it immediately on turn end). Clients compute remaining
time locally from `observedAt + ttlSeconds`, so the display ticks without a
refresh.

**Guard statusline.** `src/guard/hooks.ts` hard-codes `STATUSLINE_TTL_MS` at
5 minutes. Replace that with the observed tier so 1 h sessions stop reading
`idle` after 5 minutes, and print the time remaining instead of the age.

**Acceptance.**
- Fixtures: 5 m only, 1 h only, mixed, read-only, compacted, sidechain newest,
  duplicate message id. Each yields the reading defined above.
- Statusline shows `cache 3m12s left` on a 5 m session and `cache 41m left` on
  a 1 h session.

## F2. Explicit session state

Reference: `src/shared/providers/claude/sessionActivity.js`,
`src/shared/processStarts.js`, `docs/providers/claude.md` ("Live waiting
status", "Turn state").

**Problem.** A session is "live" today if its transcript changed in the last
600 s. A session blocked on a permission prompt and one that is generating look
the same, and a session that finished 9 minutes ago still looks alive.

**Source 1: Claude Code's PID registry.** `<configDir>/sessions/<pid>.json`,
one file per running Claude Code process. Read it for every config dir from
`getClaudeConfigDirs()`.

- Accept a file only if its name is `<pid>.json`, it is a regular file of at
  most 64 KB, and `record.pid` matches the name. Read at most 256 files.
- Map `tempo: blocked` or `status: waiting` to `waiting`; `tempo: active` or
  `status: busy` to `running`; `tempo: idle` or `status: idle` to `idle`.
  Ignore records whose `entrypoint` is `claude-desktop` or `claude-desktop-3p`.
- Validate the process. Compare `record.procStart` with the real start time of
  that PID and reject on mismatch (tolerance 1 s), so a recycled PID is never
  evidence. macOS and Linux: one `ps -p <pids> -o pid=,stat=,lstart=` call with
  `LC_ALL=C TZ=UTC`, rejecting zombie states. Linux may read
  `/proc/<pid>/stat` field 22 directly. Windows: one batched process query.
  One query per refresh for all PIDs, results never cached across refreshes.
- Copy only the state out. Prompts, cwd, sockets and names in the record stay
  unread.

**Source 2: transcript turn state.** From the same tail scan: the newest main
assistant record's `stop_reason` plus whether a genuine user prompt follows it.
`tool_use` is not an ended turn. `tool_result`, meta and compaction records are
not user prompts. Emit `turnEnded: true`, `false`, or nothing.

**Resolution.** Registry wins when it has a validated record
(`stateSource: 'registry'`). Otherwise `turnEnded === false` gives `running`,
`turnEnded === true` gives `idle`, and no evidence leaves `state` absent so the
client falls back to today's `idleSeconds` presentation. WSL-hosted and Claude
Desktop sessions always use the transcript path.

**Clients.** Three row treatments: running, waiting for you, idle. `waiting`
is the one worth a tray badge or notification (opt-in), because it means paid
quota time is ticking on a blocked session.

**Acceptance.**
- A session at a permission prompt shows `waiting` within one refresh.
- Killing Claude Code with `kill -9` leaves a stale registry file; the row
  falls back to transcript state rather than showing `running` forever.
- A PID reused by another process is rejected (unit test with a fake start
  time).

## F3. Context occupancy corrections

Reference: `src/shared/providers/claude/sessionMetadata.js` (iteration
selection, compaction handling).

Two fixes to `scanTranscript`, both small:

1. When `usage.iterations` is present, read the last `message` or
   `fallback_message` iteration instead of the top-level rollup, which is
   cumulative across iterations and overstates context.
2. A compact boundary newer than the last response clears `contextTokens` and
   `contextWindow` until the next response. Today the pre-compaction figure
   survives.

Whether `output_tokens` belongs in the sum is left as is. CodeBurn counts what
the next request will carry; token-monitor counts current input only. Both are
defensible and changing it is not part of this spec.

## F4. Change notifications over `serve --stdio`

Reference: `docs/architecture.md` ("Collector pipeline", "Watching").

**Why.** `serve` already arms `fs.watch` on every provider root
(`src/serve.ts:452-498`) but only uses the events to decide whether a cached
result may be reused. The clients still poll every 30 to 120 s. F1 and F2 are
second-granularity signals; behind a 30 s poll they are wrong often enough to
be distrusted.

**Protocol.** One new unsolicited frame, distinguishable from responses because
it has no `id`:

```json
{"event":"changed","scope":"sessions","providers":["claude"],"at":"2026-11-19T10:04:11.201Z"}
{"event":"changed","scope":"registry","at":"..."}
```

- `scope: sessions` fires when a watched transcript root changes.
  `scope: registry` fires when a Claude `sessions/` PID directory changes
  (add those directories to the watch set).
- Debounce 1 s, re-armed by further events, with a 5 s max wait so a session
  that writes continuously still produces a frame. No cooldown beyond that.
- At most one pending frame per scope. Frames carry no data; the client
  responds by issuing its normal request.
- Opt-in per connection: the client sends `{"subscribe":["changed"]}` after
  `ready`. Clients that never subscribe see no new frames, so older apps are
  unaffected.

**A cheap request for the live block.** Add a `live` command that returns only
the `liveSessions` block, skipping usage aggregation. On a `changed` frame the
client calls `live` at once and schedules its full status refresh at the
existing cadence. This keeps event-driven refreshes from multiplying full
parses.

**Client behaviour.**
- macOS and Electron: subscribe; on `changed`, refresh the live block. Keep the
  timer as a backstop but lengthen the closed-popover cadence (proposed: 5 min
  on AC, 10 min on battery), since the watcher now covers the common case.
- Fall back to current polling when the watcher reports degraded coverage
  (WSL/UNC roots, descriptor exhaustion) or after a wall-clock jump.

**Phase 2: Windows tray.** Allow `serve` in `windows/src-tauri/src/cli.rs` and
hold a resident child as the other two clients do. Until then Windows gets the
new fields at its 60 s cadence.

**Acceptance.**
- Sending a prompt in Claude Code updates the mac menubar row in under 5 s with
  the popover open.
- With no AI tool running for an hour, `serve` emits zero frames and the
  client issues fewer requests than today.

## F5. Adaptive quota polling

Reference: `src/shared/limits/burnRate.js`.

**Why.** A polled quota percentage is an upper bound on what is left. The gap
grows with burn rate, so a fixed 120 s poll is least accurate exactly when the
window is nearly spent.

**Algorithm.** Per account and window, keep `{usedPercent, at, resetsAt, rate}`.

- On each successful reading, `instant = (used - previousUsed) / elapsed`.
  If `instant >= rate`, adopt it. Otherwise decay:
  `rate = 0.3 * instant + 0.7 * rate`. Slowing down gradually stops a pause to
  read code at 8% remaining from relaxing the cadence just before the next
  burst.
- A changed `resetsAt` or a drop in `usedPercent` is a reset: re-baseline and
  keep the previous rate.
- Only readings from a successful probe in this process count. Persisted
  last-good rows and failed probes never seed or update a rate.
- Next poll delay is `(100 - used) / rate / 4`, used only when it is shorter
  than the configured cadence, and never below 60 s. With rate zero the
  configured cadence applies unchanged.
- Never schedule an urgency probe for an account whose previous probe is still
  in flight.
- Local token activity must not trigger a quota probe. Only the measured quota
  rate does.

**Placement.** One implementation in TypeScript under `src/quota/` exposed as
`nextQuotaRefreshMs` in the `quota --json` output, consumed by Electron and
Windows. macOS polls natively, so port the same function to Swift beside
`QuotaPace.swift` with shared test vectors.

**Settings.** Add an "Adaptive" option to the cadence pickers
(`SubscriptionRefreshCadence.swift`, `app/renderer/lib/refreshCadence.tsx`,
`windows/src/lib/quota.ts`): 5 min base, faster near exhaustion. The fixed
options keep their exact current meaning. Default stays 2 min until the
adaptive mode has shipped for one release.

**Acceptance.** Shared vector tests: idle quota never shortens; steady burn at
10% remaining shortens toward the floor; reset re-baselines; a failed probe
changes nothing; floor and in-flight rules hold.

## F6. Quota history

Reference: `docs/limits-history.md`, `src/electron/limits/historyStore.js`.

**Behaviour.** Every successful quota reading is recorded locally so the apps
can draw remaining-quota over the current window and observed consumption per
day. The inventory of this branch found pace forecasting and a capacity
estimator but no stored history of readings.

**Storage.** `quota-history.sqlite` in the CodeBurn cache directory, written by
the CLI (`node:sqlite`, already used by the team server). Two tables:

- `observations`: stream id, value, allowance, `resets_at`, first and last
  observation time, sample count. Consecutive unchanged readings extend one row
  instead of adding rows.
- `daily`: stream id, local date, net consumption, sample count, partial flag.

Stream id is a hash of provider, account identity and window. No emails or
credentials are stored. Retention: 180 days of observations, 730 days of daily
rows, pruned at whole-day boundaries.

**Rules.**
- Only successful, non-stale readings are recorded. Opening the chart never
  probes a provider.
- A later `resets_at` starts a new cycle. A drop of less than one percentage
  point inside a cycle is rounding and is ignored.
- Daily consumption is the net change between compatible readings on the same
  local day. Changes spanning a reset or a day boundary are left unallocated,
  not guessed.
- A day with no reading is unknown, not zero.

**Exposure.** `codeburn quota history --provider <id> --json` returns the
current cycle's points and the last 14 days. Clients render a small chart in
the existing quota detail card, with a faint even-use guide line from 100% at
cycle start to 0% at reset when the cycle bounds are known.

**Writer ownership.** macOS fetches quota natively and Electron has its own
adapters under `app/electron/quota/`, so readings must be handed to the CLI
rather than each client writing the database. Add `quota record` (stdin JSON)
for that. See open question 2.

## F7. Smaller payload fields

- **Reasoning effort.** From the newest main assistant record:
  `perTurnEffort ?? effort`. A new user prompt clears it until the next
  response. Never infer it from settings or the model. Shown beside the model
  label.
- **Output speed for Claude.** `codex-throughput.ts` covers Codex only. For
  Claude, derive `outputTokensPerSecond` from `output_tokens` over the span
  between the request-carrying user record and the response timestamp, for the
  newest turn only. Label it as an estimate that includes time to first token.
  Skip if transcript timestamps make the span under 1 s.

## F8. Claude limits enrichment

Reference: `src/shared/providers/claude/limits.js`, `docs/providers/claude.md`
("Limits source order", "Usage-limit reset grants").

Three independent pieces, in order of value.

1. **Organisation-scoped account identity.** Key a Claude quota row on account
   UUID plus organisation UUID when both are known. Two organisations under one
   login stay separate; the same organisation seen through two config dirs or
   two devices collapses to one row. This is also the stream identity F6 needs.
2. **CLI fallback.** When the OAuth usage call fails as not-configured,
   rate-limited or unavailable, run `claude -p "/usage"` (print mode, Claude
   Code 2.1.178 or later) and parse the session and weekly figures. Launch with
   `--setting-sources user`, `--strict-mcp-config`, `--tools ""`,
   `--no-session-persistence` and `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`, from a
   private empty directory, so the probe runs no hooks, loads no project
   settings and leaves no transcript for CodeBurn to count. Off by default,
   with a setting to enable it.
3. **Reset grants.** Anthropic returns banked window resets in a `cedar_ember`
   block when the usage call adds `cedar_ember=1`. Show count and expiry beside
   the Claude windows, as `CodexBankedResets.swift` already does for Codex.
   Read-only: never call the claim endpoint.

   Risk: token-monitor found the block is only returned when the request
   presents a `claude-cli/<version>` user agent. That is an undocumented
   endpoint and presenting as another client is a policy decision, not an
   engineering one. This piece is blocked on open question 1.

## Privacy

- Nothing in this spec is added to OTLP spans, findings or coaching uploads.
- Registry files are read for state only (F2).
- Quota history holds hashed identities and numbers only (F6).
- `changed` frames carry no paths or session ids (F4).

## Phasing

| Phase | Items | Notes |
|---|---|---|
| 1 | Live-session adapter interface; F1 (Claude); F3 and F7 effort for Claude and Codex | Tail-scan changes only; ships to all clients through the payload |
| 2 | F2 for Claude and Codex, then Cursor turn state | Claude needs the per-platform process-start query; Cursor needs a read-only `state.vscdb` query |
| 3 | F4 for macOS and Electron | Depends on 1 and 2 to be worth it |
| 4 | F5 | Independent; can run in parallel with 2 and 3 |
| 5 | F6, F8.1 | F8.1 supplies the identity F6 keys on |
| 6 | F4 phase 2 (Windows), F7 speed, F8.2, F8.3 | F8.3 only if approved |

## Open questions

1. F8.3: is sending a `claude-cli` user agent to the OAuth usage endpoint
   acceptable for CodeBurn? If not, drop reset grants for Claude.
2. F6: should quota history be written only by the CLI (clients hand readings
   over through `quota record`), or should the native fetchers in the mac and
   Electron apps move behind the CLI first?
3. F4: is lengthening the closed-popover timer acceptable, or should the
   existing cadences stay as they are with push purely additive?
4. F2: should `waiting` raise a notification by default or stay opt-in?
