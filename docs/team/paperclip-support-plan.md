# Plan: Paperclip as a monitored source, each agent reporting as its own team member

## Context
Paperclip (`../paperclip`) runs many AI agents (claude_local, codex_local, ACP, process, ...) on one host. Today the user pulls per-agent stats with a Python script against the Paperclip API (`/companies/:cid/heartbeat-runs`, `usageJson`). The goal is for codeburn to monitor Paperclip natively, and for the codeburn-team server to show **each Paperclip agent as a separate member**.

Constraints found during exploration:
- **Team server.** Identity comes only from the device credential (`store.authenticateDevice`, `src/team-server/server.ts:174-184`). One credential maps to one person. `ingestSpans` (`src/team-server/store.ts:306`) never reassigns a span id to another person.
- **Paperclip transcripts.** Claude transcripts from Paperclip agents land in the host user's shared `~/.claude/projects`, so the host's normal sync would also count them under the host person. Codex homes are under `~/.paperclip/instances/<id>/companies/<cid>/codex-home`.
- **Paperclip run data.** Every run persists `usageJson` (tokens, `usageByModel`, `costUsd`, `billingType`, `persistedSessionId`). `sessionIdAfter` links a run to its CLI session. `GET /api/companies/:cid/heartbeat-runs?agentId=&limit=1000` has no time filter. No auth is needed in `local_trusted` mode; otherwise a board API key is required.

Decisions (confirmed with the user):
1. **Fleet device.** A new server concept: one enrollment for the Paperclip host, which reports on behalf of sub-identities. The server creates one person per Paperclip agent automatically.
2. **Data source.** Paperclip API runs, not transcripts.
3. **Overlap.** Exclude Paperclip-owned sessions from the claude and codex providers, so usage counts only once, under the agent.

## 1. Paperclip provider (client): `src/providers/paperclip.ts`
- Model it on `src/providers/vercel-gateway.ts` (`network: true`). Register it as a lazy provider in `src/providers/index.ts` (`lazyProviderNames`, display name "Paperclip", `loadPaperclip()`). Follow the checklist in `docs/providers/NEW_PROVIDER.md`, including `probeRoots()`, `PROVIDER_ENV_VARS` in `src/session-cache.ts`, and the reported-cost allowlist in `parser.ts` `providerCallToCachedCall`.
- **Config.**
  - API URL: `PAPERCLIP_API` env var, then `~/.config/codeburn/paperclip.json` (`{ apiUrl, companyIds? }`), then the default `http://127.0.0.1:3100/api`.
  - Optional board API key: stored in the credential store (see section 3) for non-`local_trusted` instances.
  - Active only when the config exists or `~/.paperclip/instances` exists. Use a short fetch timeout so an offline Paperclip doesn't slow `codeburn report`.
- **Discovery.**
  - `GET /companies`, then `/companies/:cid/agents`.
  - Emit one `SessionSource` per agent, using the existing `agentName` field, plus `sourceId = agentId`, `project = company name`.
  - The parser fetches `/companies/:cid/heartbeat-runs?agentId=<id>&limit=1000`. Querying per agent extends the 1000-row window beyond the user's single company-wide query.
- **Durable cache.** Runs age out of the API window, so cache finished runs in `~/.cache/codeburn/paperclip/<host>-<companyId>.jsonl`, keyed by run id (`durableSources: true`, as in copilot and quickdesk). History then survives past the API window.
- **Records.** Emit one `ParsedProviderCall` per finished run, or one per `usageByModel` entry when there is more than one model:
  - `provider: 'paperclip'`
  - `model`
  - `inputTokens`/`outputTokens`/`cachedInputTokens` (→ cache read), `cacheWriteTokens`
  - `costUSD = usageJson.costUsd`, falling back to codeburn pricing with `costIsEstimated` when it's null (Codex)
  - `timestamp = startedAt`
  - `sessionId = sessionIdAfter ?? runId`
  - `deduplicationKey = paperclip:<runId>:<i>`
  - Also carry `agentId` and `agentName` through (a small optional field on `ParsedProviderCall`/`SessionSource`).
  - Project: the Paperclip project name when `usageJson.ledgerScope.projectId` resolves, else the company name.
  - Skip runs without `usageJson`.
- Run health (handoff_ok/lost, failures, 422s) stays out of scope: the user's script keeps covering it.

## 2. Overlap exclusion: Paperclip sessions out of claude and codex
- Have the provider export `paperclipOwnedSessionIds()`: every `sessionIdAfter` and `usageJson.persistedSessionId` from cached runs.
- In `parseAllSessions` (`src/parser.ts:6299`), drop claude/codex calls whose `sessionId` is in that set, but only when the Paperclip provider is active.
- Also drop sessions whose working directory is under `~/.paperclip/instances/`, as a fallback for runs not yet cached.
- Result: local reports show the usage under Paperclip, and the host person's sync no longer sends it.
- Bump `PROVIDER_PARSE_VERSIONS` for claude and codex so cached sessions get re-evaluated.

## 3. Fleet identity on the team server (`src/team-server/`)
**Schema v2**, a migration in `store.ts` `migrate()` (`SCHEMA_VERSION` 1 → 2) for both SQLite and Postgres:
- New table `fleets(id 'f_…', name, team, source, created_at, revoked_at)`.
- `enrollments.fleet_id` (nullable; `person_id` becomes nullable for fleet enrollments).
- `devices.fleet_id` (nullable).
- `people.fleet_id`, `people.external_id`, with a unique index on `(fleet_id, external_id)`.
- Agent people get `email = ''` so SSO and email matching (`peopleByEmail`, `registerSelf`) never hit them.

**Store** (`store.ts`):
- `addFleet({name, team, source})` returns an enrollment token, with `rotateFleetEnrollment`.
- `enroll()` handles fleet tokens and returns `{ credential, device_id, fleet: {name} }`.
- `authenticateDevice` returns `fleetId` for fleet devices.
- `resolveFleetMember(fleetId, externalId, name, role)` upserts the person: it keeps the name current, sets team from the fleet, and returns null for a revoked member, so a revoked agent is never recreated.
- Cap members per fleet (e.g. 1000).
- `revoke(id)` also accepts a fleet id and revokes the fleet's devices.

**Ingest** (`ingest.ts`, `server.ts`):
- For fleet devices, each OTLP `resourceSpans` must carry the resource attributes `codeburn.member.id`, `codeburn.member.name` and optionally `codeburn.member.role`.
- Group spans by member, resolve the person, and call the existing `ingestSpans(personId, deviceId, …)` per member. Resources without a member are rejected.
- For non-fleet devices, member attributes are ignored, so normal clients can't impersonate.
- `parseOtlp` stays pure: it returns the member per span group.
- The discovery doc gains `fleet: true`.

**Admin CLI** (`cli.ts`):
- `codeburn team admin add-fleet --name "Paperclip" --team "Paperclip agents" --source paperclip` prints the setup lines via the existing `printSetupLines`.
- `admin list` shows fleets and their member counts.
- `admin rotate-enrollment` accepts a fleet id.

**Viewer API and UI:**
- `api.ts`/`rollup.ts` `people` adds `kind: 'agent' | 'person'` and the fleet name. Rollups need no change, since agents are ordinary people rows.
- `dash/src/team/pages/People.tsx` shows an "agent" badge and a person/agent filter.

## 4. Client fleet sync (`src/sync/`)
- **Credential store.** Parameterize `createCredentialStore(account = 'refresh-token')` in `credentials.ts`, so the fleet credential lives in its own slot (`fleet:paperclip`). Existing callers keep the default.
- **Config.** `SyncConfig` gains an optional `fleets: { paperclip?: { serverUrl, deviceId, fleetName, auto?: AcceptanceRecord } }`.
  - This is separate from the person enrollment, so a host can be both a person device and a Paperclip fleet, or only the fleet.
  - It also leaves the person's consent fingerprint untouched (see `docs/preserving-existing-oidc-sync.md`: the OIDC auto-sync regression must not recur).
- **Commands** (`sync/cli.ts`):
  - `codeburn sync fleet setup <url> --token cbe_… --source paperclip [--paperclip-url …]`: discovery check (`fleet: true`), `enrollDevice()` (extended for the fleet response), then store the credential and config.
  - `sync fleet status`
  - `sync fleet logout` (`revokeDevice`)
- **Push.** Extend `collectUnsentCalls` and `buildOtlpPayload` (`push.ts`, `otlp.ts`) to split calls:
  - Paperclip calls go to the fleet credential, one `resourceSpans` per agent carrying the `codeburn.member.*` attributes.
  - Everything else goes to the person credential, unchanged.
  - Reuse `sendBatches` and the existing ledger. Dedup keys are already namespaced `paperclip:`.
- **Auto sync.** `sync auto run` also pushes the fleet when it's configured and accepted. `sync auto enable` asks for separate fleet acceptance, and the existing schedule installer is reused.
- **Wire privacy.** The agent name is sent as the member name; tests in `tests/sync-wire-privacy.test.ts` should state this explicitly. The agent id is sent as an opaque UUID.

## 5. Docs
- `docs/providers/paperclip.md`: provider config, API auth, durable cache, overlap exclusion.
- `docs/team/server.md`: new section "Paperclip agents (fleet devices)" covering add-fleet → install on the Paperclip host → `sync fleet setup` → `sync auto enable`.
- `docs/sync/DEVELOPER.md`: the member resource attributes.
- CHANGELOG entry.

## Verification
- **Unit tests, Vitest.**
  - `tests/providers/paperclip.test.ts`: mocked fetch with fixture companies, agents and runs (including `usageByModel`, null `costUsd`, missing `usageJson`, and the durable cache across a shrinking API window).
  - Exclusion test: claude fixture sessions whose ids match Paperclip runs are dropped.
  - `tests/team-server/store.test.ts`, on both backends via `BACKENDS`: fleet enroll, member auto-create, rename, revoked member not recreated, cap, and a person device sending `codeburn.member.*` that is ignored.
  - `tests/team-server/server.test.ts`: end to end through `/v1/enroll` and `/v1/traces` with a fleet.
  - `tests/sync-enrollment.test.ts` and `tests/sync-push.test.ts`: fleet setup, per-member grouping, person and fleet split.
  - `tests/sync-oidc-upgrade.test.ts` must still pass, so the existing fingerprint is unchanged.
- **Full suite.** `npm test`, plus `npx tsc --noEmit`.
- **Manual end to end.**
  1. Run `codeburn team serve` locally, then `codeburn team admin add-fleet …`.
  2. Point `PAPERCLIP_API` at the Paperclip server (or a small fixture HTTP server), then run `codeburn sync fleet setup …` and `codeburn sync`.
  3. Open the viewer: each agent should appear as its own member under the Paperclip team.
  4. Compare totals with the user's `paperclip_stats.py` output for the same day.
  5. Check that `codeburn report -p claude` no longer contains those sessions.

---

## Research notes

Gathered 2026-10-23 while planning, on branch `feat/team-server` (head `4a864473`), against the Paperclip checkout at `../paperclip`. Line numbers are approximate; check them before relying on them.

### A. codeburn: provider architecture
- **Contract.** `src/providers/types.ts`:
  - `Provider { name, displayName, network?, durableSources?, modelDisplayName, toolDisplayName, discoverSessions(onSkippedVersion?), createSessionParser(source, seenKeys, dateRange?) → { parse(): AsyncGenerator<ParsedProviderCall> }, probeRoots?() }`
  - `SessionSource { path, project, provider, sourceId?, sourceLabel?, sourcePath?, sourceKind?, agentName?, agentStartedAt?, retainWhilePresent? }`
- **`ParsedProviderCall` fields:**
  - Core: `provider, model, sessionId, timestamp (ISO), deduplicationKey ('<provider>:<sessionId>:<messageId>'), userMessage, speed`.
  - Tokens: `inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens, cachedInputTokens, reasoningTokens, webSearchRequests`.
  - Cost: `costUSD`, plus optional `costIsEstimated / costFromBilling / fallbackCostUSD`.
  - Optional: `project, projectPath, workingDirectory, tools, bashCommands, skills, subagentTypes, route, billing, requestCount, turnId`.
- **Grouping.** Calls become `ParsedApiCall` with `usage: TokenUsage` (`src/types.ts:111`). They are grouped as `ProjectSummary → SessionSummary → ClassifiedTurn`. The entry point is `parseAllSessions(range)` (`src/parser.ts:6299`).
- **Registry.** `src/providers/index.ts`:
  - `coreProviders` (eager) and `lazyProviderNames` / `lazyProviderDisplayNames` with `loadX()`.
  - `getAllProviders()` and `getProvider(name)` both need branches for a new provider.
  - Other exports: `discoverAllSessionsWithFailures()`, `safeDiscoverSessions`.
- **Checklist and templates.** The new-provider checklist is `docs/providers/NEW_PROVIDER.md`. The template is `src/providers/cline-cli.ts`. The network-provider example is `src/providers/vercel-gateway.ts` (`network: true`); durable-source examples are `copilot.ts` and `quickdesk.ts`.
- **Tests.** `tests/providers/<name>.test.ts` and `tests/provider-registry.test.ts`, run with Vitest (`npm test` = `vitest run tests`; setup in `tests/setup/env-isolation.ts`).

### B. codeburn: sync client (`src/sync/`)
- **Packaging.** The package is named `codeburn-team`, and the bin is still `codeburn`. The server distributes the client tarball at `/install/codeburn-team.tgz`, `/install.sh` and `/install.ps1` (`src/team-server/client-package.ts`).
- **Enrollment:** `codeburn sync setup <url> --token cbe_…` (`sync/cli.ts:229`).
  1. `fetchDiscoveryDoc` reads `/.well-known/codeburn-export.json`.
  2. `enrollDevice()` (`sync/enroll.ts`) POSTs `{token, label: hostname(), device_id: getDeviceId()}` to `/v1/enroll`.
  3. The response is `{credential: 'cbd_…', device_id: 'd_…', person: {name, email}}`.
- **Credential store.** `sync/credentials.ts` `createCredentialStore()` uses Keychain, secret-tool, DPAPI, or a 0600 file. Service and account are hard-coded constants: `SERVICE_NAME = 'codeburn-sync'`, `ACCOUNT_NAME = 'refresh-token'` (lines 13-14).
- **Config.** `~/.config/codeburn/sync.json` holds `SyncConfig` (`sync/config.ts`): `authMode: 'enrollment'`, `detailLevels`, `detailLevel`, `shareFindings`, `clientPackage`, `auto`.
- **Upload format.** Each call is one OTLP span:
  - `collectUnsentCalls()` (`sync/push.ts:236`) filters against the ledger at `~/.cache/codeburn/sync-ledger.json`.
  - `buildOtlpPayload()` (`sync/otlp.ts:301`) sets `spanId = sha256(dedupKey)[:16]` and `traceId = sha256(sessionId)`. At summary level the trace id is a per-device-day bucket instead and times are rounded to the hour.
  - Span attributes: `ai.provider, ai.model, ai.input_tokens, ai.output_tokens, ai.cost_usd, ai.speed, ai.project, ai.category, ai.cache_read_tokens, ai.cache_write_tokens, ai.cost_estimated`. Sessions level adds `ai.tools, ai.work_unit_id, ai.session_role, ai.call_count, ai.session_duration_ms, ai.subscription_covered`.
  - Resource attributes: `codeburn.device_id, codeburn.detail_level, codeburn.coverage_through`.
  - `sendBatches` is in `push.ts:398`; batches hold at most 1000 spans.
- **Auto sync.** `sync auto enable --cadence daily|hourly --accept` stores an `AcceptanceRecord` (fingerprint) in `sync.json.auto` (`sync/consent.ts`). `schedule-installer.ts` installs the scheduler: a LaunchAgent `com.codeburn.sync-auto`, `schtasks /TN codeburn-sync`, or a systemd user timer.
  - `sync auto run` (`sync/cli.ts:1086`) refreshes discovery and recomputes the fingerprint. A change that only means sending less is accepted silently; anything else needs re-acceptance. It then parses 7 days, pushes, and appends a receipt to `~/.config/codeburn/receipts.jsonl`.
  - Do not change the person's fingerprint inputs: see `docs/preserving-existing-oidc-sync.md` and `tests/sync-oidc-upgrade.test.ts`.
- **One identity per OS user.** The client has one config and one credential slot per OS user, and no env override for the config dir. A second identity is only possible via a different HOME.

### C. codeburn: team server (`src/team-server/`)
- **Routes** (`server.ts`):
  - `GET /.well-known/codeburn-export.json`: `{version:1, auth:'enrollment', enroll_path, revoke_path, traces_path, max_batch_size:1000, detail_levels, findings_path?, org_name, client_package?}`.
  - `POST /v1/enroll`: rate-limited per IP.
  - `POST /v1/revoke`, `POST /v1/traces` (max 1000 spans, 10 MB), `POST /v1/findings`: authenticated with Bearer `cbd_`.
  - `/api/team/*`: viewer API.
  - `/auth/gitlab/*`: GitLab sign-in.
  - Install routes.
- **Identity.** `store.authenticateDevice(cred)` (around `server.ts:174-184`) returns `{deviceId, personId}`. Identity never comes from the payload: `ingestOtlp` ignores `codeburn.device_id`.
- **Ingest.** `parseOtlp` (`ingest.ts`) is pure. It reads resource `codeburn.detail_level` and requires the `ai.provider` attribute. It rejects spans older than 183 days or more than 1 day in the future. It then calls `ingestSpans(personId, deviceId, spans, withSessions)` (`store.ts:306`).
  - `ingestSpans` upserts spans, skipping any span_id owned by another person and counting it as a conflict.
  - It then rebuilds `daily_usage` per (person, day) and `sessions` per trace.
- **Schema** (`store.ts` `schemaStatements()`, `SCHEMA_VERSION` 1, `migrate()` at line 51; SQLite via `node:sqlite` or Postgres):
  - `people(id, name, email, team, created_at, revoked_at)`
  - `devices(id, person_id, cred_hash UNIQUE, label, client_device_id, created_at, last_seen, revoked_at)`
  - `enrollments(token_hash, person_id, expires_at, used_at)`
  - `viewers`, `viewer_sessions`
  - `sso_sessions(token_hash, name, role, person_id, subject, email, expires_at)`
  - `spans(span_id PK, person_id, device_id, trace_id, ts, day, provider, model, project, category, input, output, cache_read, cache_write, cost_usd, detail_level, work_unit_id, session_role, call_count, session_duration_ms)`
  - `daily_usage(PK person_id, day, provider, model, project, category …)`: no device column.
  - `sessions`, `findings`
- **Store methods:** `addPerson`, `createEnrollment`, `rotateEnrollment`, `peopleByEmail`, `distinctTeams`, `registerSelf`, `enroll`, `authenticateDevice`, `listPeople`, `revoke`, `prune`.
- **Viewer.**
  - Server side: `rollup.ts` reads `daily_usage JOIN people` and supports overview, people, personDetail, models, projects and sessions. It never groups by device. `insights.ts` provides `computeInsights`.
  - UI: `dash/src/team/` (`App.tsx`, pages Overview, People, Models, Projects, Sessions, Insights).
- **Admin CLI** (`cli.ts`): `codeburn team serve`, and `codeburn team admin add-person | list | revoke | rotate-enrollment | add-viewer`. The helper `printSetupLines(url, token)` prints the setup lines.
- **Tests.** `tests/team-server/{server,store,config,gitlab,install}.test.ts`. `helpers.ts` provides `makeStore`, `startServer` and `BACKENDS`; Postgres runs only when `CODEBURN_TEST_PG_URL` is set.
- **Docs.** `docs/codeburn_server.md` (design), `docs/team/server.md` (operations), `docs/team/install.md`, `docs/team/gitlab-sso.md`, `docs/sync/README.md`, `docs/sync/DEVELOPER.md`.

### D. Paperclip: run lifecycle and adapters (`../paperclip`)
- **Lifecycle.**
  - Create: `server/src/services/heartbeat/queue.ts` `enqueueWakeup()` (~2087) inserts a `heartbeat_runs` row with status queued and publishes `heartbeat.run.queued`.
  - Claim: `startNextQueuedRunForAgent()` (~1902) → `claimQueuedRun()`.
  - Execute: `heartbeat.ts` `executeRun()` → `heartbeat/runtime-execution.ts` `executeHeartbeatRuntime()`, which calls `adapter.execute({runId, agent, config, context, onLog, onMeta, onEvent, onUsage, onSpawn, authToken})`.
  - Finish: `heartbeat/run-completion.ts` `completeRun` builds `usageJson` (~500–558), then calls `accountRunCost()` (`services/run-cost-accounting.ts`), which writes `cost_events` with key `heartbeat:<runId>:final` or `:model:<i>`.
  - Runtime modes are `legacy` (adapters) and `native` (Paperclip Runner).
- **Adapters.** The contract is `packages/adapter-utils/src/types.ts` (`ServerAdapterModule`, `AdapterExecutionContext`, `AdapterExecutionResult`) and the registry is `server/src/adapters/registry.ts`. Built-in types: acpx_local, claude_local, codex_local, paperclip_runner, cursor_cloud, cursor, gemini_local, grok_local, hermes_gateway, hermes_local, kimi_local, openclaw_gateway, opencode_local, pi_local, process, http. External adapters are loaded via `server/src/adapters/plugin-loader.ts`.
- **Default engine.** claude_local and codex_local default to `engine: "acp"`, which spawns `claude-agent-acp` / `codex-acp` (`packages/adapter-utils/src/acpx-engine/execute.ts`). The CLI lane (`claude --print --output-format stream-json …`, `codex exec --json …`) runs only with `adapterConfig.engine = "cli"`.
- **Environment.** `buildPaperclipEnv` (`packages/adapter-utils/src/server-utils.ts:3216`) sets:
  - `PAPERCLIP_AGENT_ID, PAPERCLIP_COMPANY_ID, PAPERCLIP_API_URL, PAPERCLIP_RUN_ID, PAPERCLIP_API_KEY` (a run JWT)
  - `PAPERCLIP_TASK_ID, PAPERCLIP_WAKE_REASON`, …
  - `PAPERCLIP_WORKSPACE_*, AGENT_HOME`
  - `adapterConfig.env` passes through any key except protected `PAPERCLIP_*` ones (`isForbiddenConfigEnvKey`, ~161–174). It supports plain values and secret refs.
- **Transcript locations.**
  - Claude: `$CLAUDE_CONFIG_DIR` or `~/.claude/projects/<cwd encoded>/<sessionId>.jsonl`. This is **shared by every agent of the OS user**; Paperclip doesn't set `CLAUDE_CONFIG_DIR` for local runs.
  - Codex: Paperclip always sets `CODEX_HOME`, by default per company at `<instance>/companies/<cid>/codex-home`. It is per agent only for agents with their own `OPENAI_API_KEY` (`applyCodexLocalKeyIsolation`, `server/src/routes/agents.ts:2199`) or for skill runtimes.
  - `<instance>` is `$PAPERCLIP_HOME/instances/<PAPERCLIP_INSTANCE_ID>`, by default `~/.paperclip/instances/default`. The default agent workspace is `<instance>/workspaces/<agentId>` (`server/src/home-paths.ts:55`).
  - The run → transcript link is `heartbeat_runs.session_id_after` / `usageJson.persistedSessionId`.
- **Existing per-agent header.** `server/src/adapters/claude-agent-id-header.ts` adds `X-Anthropic-Agent-Id: <agentId>` via `ANTHROPIC_CUSTOM_HEADERS` to claude_local runs, for proxies. There is no Codex equivalent.

### E. Paperclip: usage data
- **What adapters return.** `AdapterExecutionResult` includes:
  - `usage {inputTokens, outputTokens, cachedInputTokens?, cacheWriteTokens?}`, `usageByModel[]`, `usageBasis ('per_run'|'session_cumulative')`, `usageComplete`
  - `provider, biller, model, billingType`
  - `costUsd, costUsdExact, costStatus, pricingProvenance`
- **Billing types:** api, subscription, metered_api, subscription_included, subscription_overage, credits, fixed, unknown.
- **Pricing.** Claude cost comes from the stream-json `total_cost_usd` (`claude-local/src/server/parse.ts`). Codex reports `costUsd: null`, and the server prices it (`codex-pricing.ts`, `resolveCacheAdjustedCostUsd`).
- **`usageJson` fields:**
  - Normalized tokens, plus `rawInputTokens / rawCachedInputTokens / rawOutputTokens`
  - `usageByModel, usageSource, persistedSessionId, sessionReused, freshSession`
  - `provider, biller, model, costUsd, cacheAdjustedCostUsd, costStatus, billingType`
  - `ledgerScope {issueId, projectId, billingCode}`
- **Schemas** (`packages/db/src/schema/`, drizzle):
  - `heartbeat_runs`: id, companyId, agentId, issueId, invocationSource, status, startedAt, finishedAt, exitCode, errorCode, usageJson, resultJson, sessionIdBefore/After, runtimeMode, contextSnapshot, costAccountingPending, createdAt.
  - `cost_events`: per-run and per-model; companyId, agentId, issueId, projectId, heartbeatRunId, provider, biller, billingType, model, tokens, costCents, occurredAt, idempotencyKey.
  - `agents`: id, companyId, name, role, title, status, reportsTo, adapterType, adapterConfig, runtimeConfig, budget columns.
  - Also `agent_runtime_state`, plus budget and finance tables.

### F. Paperclip: API, auth and events
- **REST endpoints:**
  - `GET /api/companies`
  - `GET /api/companies/:cid/agents`: rejects query params.
  - `GET /api/agents/:id`
  - `GET /api/companies/:cid/heartbeat-runs?agentId=&limit=` (max 1000; `routes/agents.ts:6669`): newest first, with no since/until/cursor. `summary=true` nulls `usageJson`.
  - `GET /api/heartbeat-runs/:runId` (also `/events`, `/log`), `GET /api/companies/:cid/live-runs`, `GET /api/issues/:id/runs`, `GET /api/issues/:id/activity`, `GET /api/companies/:cid/activity`.
  - `GET /api/companies/:cid/costs/summary|by-agent|by-agent-model|by-provider|by-biller|by-project|data-quality?from=&to=`: requires a board actor.
  - `POST /api/companies/:cid/cost-events`: external cost reporting. The `heartbeat:` key prefix is reserved.
- **Auth** (`server/src/middleware/auth.ts:241`). In `local_trusted` mode, a request with no bearer token is the board actor. Otherwise the server tries a board API key, then an agent API key (`POST /api/agents/:id/keys`), then a run JWT.
- **Live events.**
  - `services/live-events.ts` publishes `heartbeat.run.queued|status|progress|event|log`, `agent.status` and `activity.logged`. The `heartbeat.run.status` payload has no usage.
  - WebSocket: `GET /api/companies/:cid/events/ws` (`server/src/realtime/live-events-ws.ts`); no token is needed in `local_trusted`.
- **Plugins** (`doc/plugins/PLUGIN_SPEC.md`, SDK `packages/plugins/sdk/src/types.ts`).
  - Events: `agent.run.started|finished|failed|cancelled`, emitted from `heartbeat/run-lifecycle.ts:1309`. They carry no usage, so fetch the run afterwards.
  - `cost_event.created` is declared but never emitted.
  - Plugins also get jobs, webhooks, `http.outbound`, `costs.read` and `agents.read`. This is an option for push-based reporting later.
- **OpenTelemetry.** `OTEL_EXPORTER_OTLP_ENDPOINT` (`doc/observability.md`) covers lifecycle phases only, not token usage.
- **Paperclip docs worth reading:** `docs/adapters/claude-local.md`, `docs/adapters/codex-local.md` (its claim that every agent gets its own CODEX_HOME does not match the code), `docs/api/costs.md`, `docs/guides/agent-developer/cost-reporting.md`, `docs/api/authentication.md`, `docs/adapters/creating-an-adapter.md`, `docs/adapters/external-adapters.md`.

### G. The user's existing extract script (`paperclip_stats.py`)
- Reads `PAPERCLIP_API` (default `http://127.0.0.1:3100/api`), takes `companies[0]`, maps agents by id → name, and fetches `heartbeat-runs?limit=1000`. It runs daily because the API window is only the newest 1000 runs.
- Per-run fields it uses:
  - `usageJson.costUsd, inputTokens, outputTokens, cachedInputTokens, model, billingType`
  - `startedAt/finishedAt` (duration), `status`, `errorCode`, `livenessState`, `invocationSource`
  - `contextSnapshot.wakeReason`, `contextSnapshot.issueId`
- Costs are `subscription_included`, so they are API-equivalent estimates, not invoiced amounts.
- It classifies runs as ok, handoff_ok, handoff_lost, handoff_unknown, cancelled or failed. A cancelled run with `errorCode = issue_reassigned` counts as landed when the issue's activity log has an `issue.updated` entry whose `details.interruptedRunId` is that run.
- It also counts journal "issue update rejected with 422" lines. Run-health classification stays in that script and is out of scope here.
