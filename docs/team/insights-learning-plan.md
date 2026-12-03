# Plan: team insights that learn per project, persist, and pair cost with outcome

## Context
[TokenEconomizer](https://github.com/microsoft/TokenEconomizer) (`../TokenEconomizer`, paper arXiv 2610.22732) is a coding-agent plugin that learns from a repository's past sessions to cut cost in later ones. It has three mechanisms: micro-skills (repo facts injected at session start), tool pruning (drop tool definitions that go unused), and a loop guard (redirect a stuck turn, then notify; it never stops a turn). Its state is kept per agent and repository on one machine. The ideas behind it carry over to the codeburn team server's analysis, which sees the whole team:

| TokenEconomizer principle | Where it lives there | Today in codeburn's team server |
|---|---|---|
| The repository (per agent) is the unit that learns | per-repo state in `~/.tokeneconomizer` | Insights compare a person with team medians (`peerMedian`, `src/team-server/insights.ts:94`). Project is only a filter. |
| A fact is promoted after 3 confirmations (for code facts, on sessions that edited different files). It is retired by a recency-weighted score where a contradiction weighs 5× a confirmation, or at once for high-stakes facts. It is injected only while it fires in ≥40% of ≥4 sessions that exercise it. | `microskills/lifecycle.py:15-21` | Insights are recomputed statelessly on each request (`analyse`, `insights.ts:216`). Nothing records that one was seen before or went away. |
| Thresholds are learned: the envelope is 1.25 × the 90th percentile of turn length per repo, from turns that ended well only, with ≥5 samples | `loopguard/envelope.py`, `loopguard/rules.py:26-30` | Thresholds are fixed constants (`SPIKE_FACTOR`, `ONE_SHOT_GAP`, the error multiples in `insights.ts:11-31`). |
| Cost is always reported with outcome (Pass@1) | `experiments/scripts/compare_arms.py` | Cost insights stand alone, although outcome signals are on the server: `one_shot_turns`, `retries`, and `work_commits.in_main` / `was_reverted`. |
| Evidence pooled across sessions in one repo | micro-skills, tool pruning | `aggregateFindings` (`insights.ts:559`) groups the latest optimize findings by id across people, with no project and no history. |

This plan applies those principles in four phases. Phases 0–3 are server-only: every attribute they use is already on the wire. Phase 4 changes what clients send and needs its own privacy review. Where the plan's constants differ from TokenEconomizer's, they are this plan's own choices, explained where they appear.

## Facts this plan depends on (checked in the code)
- **`daily_usage`.** It is keyed by `(person, day, provider, model, project, category, speed, route, billing)` and has `edit_turns`, `one_shot_turns`, `retries`, `tool_errors`, `interrupted`, `plan_mode_calls`, `cache_read`, `input` (`store.ts:56`). `loadAggs` already selects `du.project`, then folds it into per-person totals (`insights.ts:132`).
- **Turn and outcome attributes.** They come only from clients on the detail-level wire (`src/sync/otlp.ts:325-349`). On older clients they default to 0 (`ingest.ts:141-143`), so those people are simply ineligible for the one-shot, interrupt and error rules.
- **Hidden projects.** A hidden project reaches every rollup as `'unknown'`, and so does a working directory that fails closed (`otlp.ts:156-169`, `ingest.ts:109`). `spans.real_project` keeps the real name for the owner view only (`store.ts:89-94`, `155`). Project baselines, project rules, envelopes and project-restricted `daily_names` evidence all skip `'unknown'`.
- **Synced project names.** A synced project is the leaf directory name (`wireProjectName` / `projectBasenameFromWorkingDirectory`, `otlp.ts:77`, `156`). Different repos with the same folder name merge, and one repo cloned under different names splits. See open question 2.
- **Viewer scoping.** Members get `filters.person = self`, and team admins get `filters.scope` (`api.ts:289-300`). Today, peer rules are silent for members because the only peer is themselves. The default dashboard window is 30 days (`api.ts:216`).
- **Sessions.**
  - `sessions` is filled only when the server has `accept_session_detail` (off by default, `config.ts:96`) and the client sends `detail_level = 'sessions'` (`ingest.ts:77-78`). Spans are upserted per trace (`store.ts:803-811`), so a session's row changes while it's in progress.
  - `sessions.project` is `MAX(project)` over the trace's spans (`store.ts:808`), which is arbitrary for multi-project traces and can be `'unknown'`.
  - Summary-level traces are day buckets (`otlp.ts:86-90`), so per-trace aggregates only make sense for `detail_level = 'sessions'`.
- **Git attribution.** `work_sessions` and `work_commits` are stored only when the server accepts session detail and the client pushes with `--attribution` (`ingest.ts:88-90`).
  - `work_commits` has no project column. It joins to `work_sessions` on `(person_id, trace_id)`, and its primary key includes `trace_id`, so a sha can appear twice (`store.ts:129`).
  - Hidden attribution rows use the `hidden` flag (`WS_PROJECT`, `rollup.ts:263-265`).
  - A commit's `in_main` / `was_reverted` state moves forward on each resend (`store.ts:840`).
- **Findings.** The findings snapshot is allow-listed to `id/title/severity/trend/class/basis/tokensSaved/estimatedSavingsUSD` (`src/sync/findings.ts:49-75`). It has **no project field**, and only the latest snapshot per person is kept (`findings` PK `person_id`).
- **The daily timer.** The server has one, `startRetention` (`server.ts:310-320`). It runs `store.prune` **once at startup** and then every 24 h, so a restart runs it again.
- **Routing.** `api.ts:272` answers 405 to every non-GET that is not routed above it.
- **Schema and tests.** Schema is `SCHEMA_VERSION = 4` (`store.ts:29`). Migrations run for SQLite and Postgres in `migrate()`, and tests run on both through `BACKENDS`. `retention_days` defaults to 400 (`config.ts:100`).
- **Person lifecycle.** Person merge is `mergePerson` (`store.ts:527-590`), and person delete clears the table list at `store.ts:603`.
- **`codeburn guard` blocks.** It warns at `loopWarnAfter` / `retryWarnAfter` and **denies the tool call** at `loopStopAfter` / `retryStopAfter` (`src/guard/hooks.ts:114-136`, defaults in `src/guard/store.ts:62-65`). Unlike TokenEconomizer it can stop a turn. That stays out of scope, but phase 4 must not make blocking more aggressive.

---

## Phase 0: Daily job scaffold (server only)
Phases 2 and 3 both need a daily job that runs once per day, not once per process start.
- Rename `startRetention` to `startDailyJobs`. It runs prune, then the jobs below, keeping the `unref` timer and the error logging.
- New table `server_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)`. Each job records `last_run_day:<job>` and skips when it equals today (UTC). Restarts then don't double-count. Run the check hourly instead of on a 24 h interval, so day boundaries are honoured.
- This ships in schema v5 together with phase 2's and phase 3's tables (one migration).

## Phase 1: Per-project baselines and project-level insights (server only)

**Goal.** Stop blaming people for their project. Someone who works mostly on a hard repository should be compared with others on that repository. Repository-wide problems should show up as project insights.

### 1a. Keep project in the aggregates
- In `insights.ts`, change `loadAggs` to also build `byPersonProject: Map<personId, Map<project, ProjAgg>>` (the same counters as `Agg`) from the rows it already reads. No second query.
- `'unknown'` rows count toward the person totals. In 1b they are compared with the team baseline.

### 1b. Leave-one-out, shrunk baselines
- **Leave-one-out.** For person P and measure M (one-shot rate, retries per edit, cache-read ratio, tool-error rate, interrupt rate), every baseline excludes P.
  - `team_M(P)` is the median of M over the *other* eligible people, needing ≥`MIN_PEERS` others.
  - `median_{M,X}(P)` is the median over the other people eligible for M within project X, where `n_X` is how many there are.
  - Eligibility reuses `MIN_EDIT_TURNS`, `MIN_CALLS_FOR_ERROR_RULE` and `MIN_SPEND_FOR_CACHE_RULE`, applied within the project.
  - Why: with a median of two, P would be half of their own baseline, and per-project splits make small n the common case.
- **Shrinkage toward the team.** `baseline_{M,X}(P) = (n_X · median_{M,X}(P) + K · team_M(P)) / (n_X + K)`, with `K = 2`. A project with no other eligible people gets the team baseline. With one project, `median_X == team`, so the baseline is the team baseline.
- **Expected value.** `expected_M(P)` is the average of `baseline_{M,X}(P)` over P's projects, weighted by P's volume in each: edit turns for one-shot and retries, calls for error and interrupt rates, input tokens for cache ratio. `'unknown'` volume uses `team_M(P)` with its weight, so the person's rate and the expected value cover the same volume. If `team_M(P)` is null, the rule is silent for P.
- **Rule changes.** `low-cache-read`, `low-one-shot`, `tool-errors` and `frequent-interrupts` compare against `expected_M(P)` instead of the team median. The gap and factor constants stay the same.
  - This is a **deliberate behaviour change for single-project teams too**: comparisons become leave-one-out. It is small for teams of more than three people, and removes self-dilution in pairs.
  - Evidence tables gain an "Expected for their projects" column and a per-project breakdown (top 3 projects by volume: their rate against that project's baseline).
- `TeamMedians` (unchanged, for the coaching overview) stays. `CoachingRow` gains `expected_one_shot_rate` and `expected_tool_error_rate`.
- No de-duplication between person and project rules is needed. A person still flagged is below their own projects' baselines, so the project does not explain it.

### 1c. Project-level insights
New rules. Their kind is `setup`, they have no `person`, and they carry a new optional `project` on `Insight`. Each compares the project's **pooled** rate with the pooled rate of **all other projects** in scope, not with a median across projects, which is weak with 2–3 projects.
- **`project-low-one-shot`.**
  - Fires when the project's pooled one-shot rate is ≥`ONE_SHOT_GAP` below everyone else's pooled rate.
  - Needs ≥2 eligible people and ≥`2 * MIN_EDIT_TURNS` edit turns in the project.
  - Action: check the repo's CLAUDE.md or AGENTS.md, build and test instructions, and the onboarding notes for the assistant. Missing repo knowledge is what TokenEconomizer's micro-skills fill in.
- **`project-tool-errors`.**
  - Fires when the pooled tool-error rate is ≥`MIN_TOOL_ERROR_RATE` and at least 2× everyone else's.
  - Evidence: the most-used MCP tools from `daily_names`, restricted to the project.
- **`project-low-cache`.** Fires when the pooled cache ratio is below half of everyone else's, and spend is ≥`MIN_SPEND_FOR_CACHE_RULE * 5`.
- **Visibility.**
  - Project insights are computed inside the viewer's `Filters`. A team admin's figures cover only people they can see, and the evidence says so ("among N people in your teams").
  - Members see project insights only for projects they worked on in the period, with the rules in **Member comparisons** below.
  - Evidence shows counts (people, edit turns). It names people only to admins and team admins, who see names everywhere already.
  - Every project insight shows "N people", so a lead can spot a name collision (open question 2).

### 1d. API and UI
- `Insight.project?: string`.
- In `dash/src/team/pages/Insights.tsx`, a project chip links to the Projects page filtered to that project.
- In `Projects.tsx`, add one-shot rate and tool-error rate columns.

### 1e. Tests (`tests/team-server/insights.test.ts`, both backends)
- Two people on a hard project and two on an easy one. A person at the hard project's typical rate is **not** flagged. Today they would be.
- A project with low one-shot across two people raises `project-low-one-shot`.
- `'unknown'` rows never form a project baseline or project insight. A person with some `'unknown'` volume gets the team baseline for that share.
- A pair of people: neither dilutes their own baseline (leave-one-out).
- A team admin's project insight counts only people in scope.
- One project and no `'unknown'`: person rules equal today's rules computed leave-one-out (a regression guard).

---

## Member comparisons (lands with phase 1, applies to every later phase)

**Decision.** Members can compare themselves with others, but never see whose data the comparison uses. Today they get no comparisons at all: their filters are forced to themselves (`api.ts:289-292`), so every median is over one person and `peerMedian` returns null.

### Subject and population
- `analyse()` gets two filter sets.
  - The **subject** is who rules are evaluated for: for a member, themselves (the current `filters.person`).
  - The **population** is whose data forms the baselines: for a member, their own team when it has enough eligible other people (below), otherwise everyone on the server. Only non-revoked people count. The evidence names the population ("people on your team", "everyone on this server"), not its members.
  - For admins and team admins both are the viewer's filters, as today.
- The member's project and date filters apply to both, so "on this project, this month" compares like with like.
- Person rules run only for the subject. Project rules run only for projects where the subject has volume in the period. A member never learns which other projects exist.

### Anonymity rules
1. **Minimum others.** A baseline shown to a member needs `member_min_peers` other eligible people (default 5, server config), counted per measure and per project. Below that the comparison reads "not enough people to compare" and the rule falls back to the team or server baseline, or stays silent. A median of 3 others is one person's value, which is why it isn't lower.
2. **Order statistics only.** Members see medians and percentiles (and the phase 3 p90 envelope), never pooled sums or means of others. A sum lets a member subtract their own share, and the difference between two date ranges can isolate someone who joined or left.
3. **Pooled project rates count as sums.** For members, project rules compare the project's *median person* with the median person elsewhere, not pooled rates. Their pooled figures (spend, calls) are not shown.
4. **Coarse values.** Baseline values shown to members are rounded: rates to the nearest 5 points, money to two significant figures, durations to the minute. Counts of people are shown as "5+", "10+" or "20+".
5. **No per-person rows.** Before a response goes to a member, drop every evidence table and insight built from other people's rows:
   - the fast-mode table, reduced to the member's own row;
   - `fast-mode-share`, `coaching-not-shared`, and the names in `aggregateFindings`, which shows only a finding count of "5+" people or nothing;
   - any table whose rows are people.
6. **Hidden projects.** `'unknown'` never forms a baseline (already true in 1b). A hidden project's volume still feeds the team or server baseline as anonymous volume, as it already feeds team medians for admins.
7. **Ack metadata.** `acknowledged_by` is never sent to members (phase 2).

Implement these as one `redactForMember(result)` pass at the API edge for each member-visible route: insights, coaching overview, outcomes. Rules and rollups then don't each need their own redaction. Tests pin it with a snapshot: a member's response contains no other person's id or name, anywhere.

### What members see
- **Insights.** Their own person insights, now with a baseline ("your one-shot rate is 48%; the median on this project is about 70% (10+ people)"). Project insights appear for projects they work on.
- **Coaching overview.** Their own row next to the population medians. No other rows.
- **Outcomes.** Their own measures next to the median of the population for each one (O3), under the same minimums and rounding. Still never ranked: no percentile rank, no "top N%".

### Config and notice
- `member_comparisons: true` (default) in the server config, so an admin can turn member comparisons off.
- `docs/team/server.md` and the client's sync consent text should say that a person's numbers feed anonymous team medians that other members see. This is a new use of data admins could already see. Check whether the consent fingerprint changes (see `docs/preserving-existing-oidc-sync.md`). If it would, only the server docs and the dashboard's About text change, not the client consent.

### Tests
- A member with 4 other eligible people gets no baseline. With 5 they get one, rounded.
- The member's response contains no other person's id or name, and no pooled sums of others, in insights, coaching overview and outcomes.
- Project insights appear only for the member's projects.
- Moving the date range by one day doesn't change a shown value by exactly one person's contribution (a differencing check on a fixed fixture).
- `member_comparisons: false` gives today's behaviour.

---

## Phase 2: Insight lifecycle

**Goal.** Insights get a history: when they were first seen, whether they persist on independent evidence, whether someone acted, and whether the measure improved. This is TokenEconomizer's confirm, retire and keep-only-while-useful lifecycle, in a lighter form, and it is how we start measuring whether codeburn's advice works.

### 2a. Canonical evaluation
- Insights depend on the viewer's filters, so "seen before" needs a fixed reference. A daily job (phase 0) runs `analyse()` over the **last 14 days**, unfiltered and unscoped, with coaching when accepted.
- It persists `rule_id`, `person_id`, `project` and `value`, never text. Text is regenerated on read.

### 2b. Schema v5: `insight_state`
```
insight_state(
  key TEXT PRIMARY KEY,           -- rule_id | person_id | project ('' when absent)
  rule_id TEXT NOT NULL, person_id TEXT, project TEXT,   -- project rules have NULL person_id
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
  windows_seen INT NOT NULL,      -- non-overlapping 14-day windows that raised it
  last_counted TEXT NOT NULL,     -- day windows_seen was last incremented
  first_value REAL, last_value REAL,
  acknowledged_at TEXT, acknowledged_by TEXT, ack_value REAL,
  resolved_at TEXT, regressed_count INT NOT NULL DEFAULT 0
)
```

### 2c. State transitions (once per day)
- **Raised and no row:** insert, with `windows_seen = 1` and `last_counted = today`.
- **Raised and row:**
  - Update `last_seen` and `last_value`.
  - Increment `windows_seen` (and set `last_counted = today`) only when `today − last_counted ≥ 14 days`. Daily runs over a 14-day window overlap 13/14, so counting days would read one observation many times.
  - If `resolved_at` is set, clear it and increment `regressed_count`.
- **Not raised and row open:** set `resolved_at = today` once `today − last_seen ≥ 14 days`, a full non-overlapping window without it.
- **Confirmed** = `windows_seen ≥ 2`: raised again on data that doesn't overlap the first observation. That is TokenEconomizer's "repeated independent evidence" with windows instead of sessions. Retirement is the simple 14-day absence rule, not TokenEconomizer's weighted score; that is enough for advice that is shown, not injected.
- **Housekeeping.**
  - Delete resolved rows after `insight_history_days`, a new config value with default 90. Don't use `retention_days`, which is 400 days by default: that would keep a year of per-person flag history.
  - Delete rows on person delete (add to `store.ts:603`; project rows have no `person_id` and are untouched).
  - On `mergePerson`, re-key the source's rows. On a key collision keep `MIN(first_seen)`, `MAX(last_seen)`, `MAX(windows_seen)`, the latest `last_value`, the target's ack (else the source's), and sum `regressed_count`.
  - Rows for a project that is now hidden are kept but never shown (it reads as `'unknown'`).

### 2d. Reading it
- `computeInsights` joins each live insight to its row by key. `Insight` gains `state?: { first_seen, confirmed, acknowledged_at, ack_value, improving }`.
  - A live insight with no row (a filter-only result) shows no badge.
  - `improving` is true when the row is resolved but the live 30-day view still raises it. The UI shows "not seen in the last 14 days".
- **"Recently resolved"** lists rows with `resolved_at` in the period, within the viewer's scope, showing `first_value → last_value` labelled "last 14 days".
  - Each rule gets a server-side value formatter (ratio, USD, ms, count), since `value` units differ.
- **`POST /api/team/insights/ack {key}`**, routed **above** the 405 at `api.ts:272`.
  - Person keys: admins, and team admins when `personInScope`.
  - Project keys: admins only.
  - The request sets `acknowledged_at`, `acknowledged_by` and `ack_value`.
- The UI shows "Confirmed" and "Acknowledged 3 weeks ago: 22% → 51%", with a toggle to hide unconfirmed insights. The toggle is off by default, so nothing disappears compared with today.
- Members see the state of their own insights except `acknowledged_by`, and can't acknowledge (open question 3).

### 2e. Tests
- State transitions with a fake clock: raise, second window confirms, a day later doesn't, resolve after 14 quiet days, regress.
- Restarting the server twice in a day changes nothing (phase 0).
- Ack permissions: a team admin outside their scope gets 404, a project key is admins only, and a member sees no `acknowledged_by`.
- Merge collision rules. Delete.
- The v4 → v5 migration runs on a populated v4 fixture, on both backends.

---

## Phase 3: Outcome-gated envelopes and cost with outcome

**Goal.** Replace fixed spend thresholds with a per-project envelope learned from sessions that went well, and show cost next to outcome.

**Requirement.** `accept_session_detail` must be on. Without it, no phase 3 rule runs, and admins see a `setup` insight saying why (computed on request, admins only).

### 3a. Session outcomes (daily job)
- New table `session_outcome(person_id, trace_id, project, good INT, basis TEXT)`.
  - It is recomputed for **every** session started in the last `retention_days` on each run (one `GROUP BY trace_id` over spans with `detail_level = 'sessions'`, left-joined to `work_sessions` and `work_commits`). It is not maintained incrementally, because spans and commit states keep changing.
  - Sessions that started within the last 24 h are not classified.
- **Project.** Use `work_sessions` project through `WS_PROJECT` when it exists, else `sessions.project`. Skip `'unknown'`.
- **Good** when either holds:
  - *merged*: the session has a commit with `in_main = 1` and `was_reverted = 0`;
  - *clean*: it had ≥1 edit turn (`SUM(turn_start * turn_has_edits) ≥ 1`), no retries on those turns, and `SUM(interrupted) = 0`.
  - Requiring an edit turn stops read-only sessions, and older clients whose turn fields are all 0, from counting as good.
  - `basis` records which held. The good set is the **union** of both, so a deployment's growing attribution doesn't flip the population overnight.

### 3b. Envelope
- Per project, over good sessions in the window, compute `cost_p90` and `duration_p90`, using a linear-interpolated percentile ported from `envelope.py`.
- The envelope exists when there are ≥10 good sessions from ≥3 people. TokenEconomizer uses 5 samples. Sessions vary more in cost than turns vary in count, and the 3-people rule keeps one heavy user from defining the norm.
- The 90th percentile, not the max: one long good session can't switch the rule off.
- **Leave-one-out at use time.** Store the sorted good-session costs per project (`project_envelope(project, costs_json, durations_json, n, people, computed_day)`), and judge a session against the percentile without itself. That is simpler and honest. A strictly causal "earlier sessions only" rule would need per-day envelope versions for arbitrary viewer windows.
- Envelopes are computed unscoped. A team admin may see a p90 that includes out-of-scope people's sessions. With ≥10 sessions from ≥3 people this is an aggregate, and the evidence labels it "all teams". (Alternative: compute it live per scope. More cost, and small scopes rarely reach n.)
- Splitting by provider (TokenEconomizer learns per agent) is a later refinement, once a project has ≥10 good sessions per provider.

### 3c. Rules
- **`runaway-sessions`**, `cost`, per person.
  - Fires when the person has ≥2 sessions in the period whose cost exceeds `1.5 × cost_p90` of the project (leave-one-out), **excluding sessions with a merged outcome**: a long session that landed work isn't a runaway.
  - Evidence: count, cost above the envelope, and per project the envelope against their worst session. A separate line counts the over-envelope sessions that did merge.
  - Action: break long autonomous runs into checkpoints, and watch for loops. Point to `codeburn guard`.
  - The 1.5× margin is wider than TokenEconomizer's 1.25×, because this is a cost warning without a judge.
- **`spend-spike` gains outcome evidence.** With attribution data, add "commits in main (not reverted), last 7 days vs week before", counted with `COUNT(DISTINCT sha)`. The detail says when merged work also rose.

### 3d. Cost per merged commit
- A separate query in `rollup.projects`, because attribution filters on `started` while `daily_usage` filters on `day`.
  - It joins `work_commits` to `work_sessions` on `(person_id, trace_id)`, groups by `WS_PROJECT`, counts `COUNT(DISTINCT sha)` with `in_main = 1 AND was_reverted = 0`, and sums `sessions.cost` of those attributed sessions.
  - It reports `merged_commits` and `cost_per_merged_commit`, the latter only at ≥5.
- The column header says "(attributed sessions)".

### 3e. Tests
- An envelope stays null under 10 sessions or under 3 people. One long session doesn't move p90 much.
- Leave-one-out: a session isn't inside its own envelope.
- A read-only session isn't good. An older client with zero turn fields isn't good.
- A session that later gains a merged commit changes outcome on the next run.
- `runaway-sessions` fires outside the envelope, not inside it, and not for a merged session.
- A commit sha seen on two traces counts once.
- Without `accept_session_detail`, nothing runs and nothing errors.

---

## Outcomes: productivity measures (server only, after phase 3)

**Status.** Built, except O4 (coaching history) and the phase 1 baselines O3 refers to. The server side is `src/team-server/outcomes.ts` behind `GET /api/team/outcomes`. The dashboard has an `Outcomes` page, the same section on each person's page, and outcome columns on `Projects`. Differences from the text below:
- Session yield is computed on request from `work_commits` and span edit turns, since `session_outcome` (phase 3a) does not exist yet. The "clean" outcome is not used.
- `active_ms` is reported only by Codex and `user_modified` only by Claude Code. Override rate and cost per hour of assistant work use the calls and spend of the tools that reported the count. Tool-error and interrupt rates are over all calls, to agree with the insight rules.
- Extra floors: 3 PRs for cost per PR, 5 editing sessions for session yield, 10 minutes of active time, 20 prompts for correction rate.
- Comparison is against the group's own previous period only. The per-person page also shows the team medians from the coaching overview, which are not yet leave-one-out.

**Goal.** Answer "what did the spend produce?" without lines of code. Lines stay collected and hidden: they reward volume, not results. The measures below use only what is already stored. They are shown as a small set read together, never as one score, because a single number would be gamed.

### What is already there
- `rollup.work` (`rollup.ts:304`) already reports, per repo, `sessions`, `cost`, `people`, `prs`, and `commits` / `landed` / `reverted` as distinct shas. It also reports sessions, cost and people per PR link.
- `daily_usage` has `edit_turns`, `one_shot_turns`, `retries`, `tool_errors`, `interrupted`, `user_modified`, `active_ms`, `tool_wait_ms` and `category` (`store.ts:51-57`).
- The coaching snapshot has `user_turns`, `corrections`, `sessions_with_edits`, `median_time_to_first_edit_ms` and `reworked_files` (`coaching.ts:7-18`). Only the latest snapshot per person is kept.
- Phase 3 adds `session_outcome` (merged or clean) and cost per merged commit (3d).

### O1. The measures
| Measure | Definition | Source | Needs |
|---|---|---|---|
| Landed work | Distinct shas with `in_main = 1 AND was_reverted = 0`, per active week | `work_commits` | session detail + attribution |
| Revert rate | Reverted shas / landed shas, shown at ≥10 landed | `work_commits` | same |
| PRs worked on | Distinct `pr_links` per week | `work_sessions` | same |
| Cost per landed commit, cost per PR | Phase 3d, and the per-PR cost `rollup.work` already has | `sessions.cost` | same |
| Session yield | Sessions with a merged outcome / sessions with ≥1 edit turn | `session_outcome` (phase 3a) | same |
| One-shot rate | `one_shot_turns / edit_turns` | `daily_usage` | detail-level clients |
| Retries per edit turn, tool-error rate, interrupt rate | As in the phase 1 rules | `daily_usage` | detail-level clients |
| Override rate | `user_modified / calls`: how often the person changed an edit the assistant proposed | `daily_usage` | detail-level clients |
| Correction rate | `corrections / user_turns` | coaching | coaching opt-in |
| Rework | `reworked_files.files_in_3plus_sessions` | coaching | coaching opt-in |
| Time to first edit | `median_time_to_first_edit_ms` | coaching | coaching opt-in |
| Cost per active hour | `cost_usd / active_ms`, with `tool_wait_ms` shown beside it | `daily_usage` | detail-level clients |
| Work mix | Share of spend per `category`, with the debugging share called out | `daily_usage` | nothing extra |

- An **active week** is a week with ≥1 span from the person, so holidays don't read as a drop.
- Check before building: what `active_ms` and `user_modified` count for each provider. Both are filled at parse time and several providers leave them at 0, so a rate over all calls would understate. Use only calls from providers that report the field, as the phase 1 rules do for turn fields.

### O2. The headline set
Five measures go on the page first. The rest are detail behind them.
1. **Landed work per active week** (output).
2. **Cost per landed commit** (efficiency).
3. **One-shot rate** (how well the assistant is being driven).
4. **Correction rate and rework** (quality as the person experienced it).
5. **Debugging share of spend** (drag).

A rise in 1 with a rise in revert rate, or a fall in 2 with a fall in 3, is not an improvement. That is why they are shown side by side.

### O3. How they are shown
- **Unit.** Project and team first. Per person only on the person's own profile and to admins, and never ranked. On their own profile, a member sees their measures next to the anonymous population median, under the rules in **Member comparisons**.
- **Comparison.** Each group against its own earlier periods (this period vs the one before, and a weekly trend). Cross-person comparison uses the phase 1 baselines (leave-one-out, shrunk toward the team), so nobody is measured against an easier repo.
- **Minimums.** A ratio is shown only above its floor: ≥5 landed commits for cost per commit (3d), ≥10 for revert rate, `MIN_EDIT_TURNS` for turn rates. Below it the cell reads "not enough data", not 0.
- **Visibility.** Computed inside the viewer's `Filters`. Hidden projects read as `'unknown'` and are skipped, as everywhere else.
- **Where.** A new `Outcomes` page in `dash/src/team/pages/`, fed by `rollup.outcomes(store, f)`. It needs two queries: one over `daily_usage` grouped by week, and one over `work_commits` joined to `work_sessions`, as in 3d. Attribution filters on `started` and `daily_usage` on `day`, so they stay separate.
- **Without attribution.** The page still shows the turn, coaching and work-mix measures. The output and efficiency rows are replaced by one line saying what to turn on (`accept_session_detail`, `sync push --attribution`).

### O4. Coaching history (optional, one new table)
Correction rate, rework and time to first edit have no trend today, because `coaching` keeps one row per person.
- New table `coaching_history(person_id, captured_day, json, PRIMARY KEY (person_id, captured_day))`, written beside the existing upsert and pruned with `insight_history_days`.
- It stores the same allow-listed counts the server already accepts, so nothing new leaves the client.
- Add it to person delete and `mergePerson`.

### O5. Limits, stated on the page
- **Commit counts are size-blind.** Ten small commits outscore one large one. This is a milder form of the lines-of-code problem, so distinct PRs are shown beside commits.
- **No PR outcome.** `pr_links` are URLs only. Merge state, cycle time and review rounds would need a GitHub or GitLab lookup (open question 5).
- **Only assisted work is seen.** Commits made outside an assistant session don't appear. These measure work done with the assistant, not a person's whole output.
- **Coverage varies.** Output measures cover only people who push attribution. Every figure shows how many people it covers.

### O6. Tests
- A sha on two traces counts once in landed work and in cost per commit.
- A commit that is later reverted leaves landed work and enters the revert rate on the next read.
- A week with no spans is not an active week, and doesn't lower the per-week average.
- Ratios under their floor come back null.
- A team admin's figures cover only people in scope. A hidden project contributes nothing by name.
- Without session detail, the page loads with the output rows absent and nothing errors.

---

## Phase 4 (separate proposal, needs a privacy review): team-wide repo signals

These need new client-to-server fields, so each needs consent and allow-list work, like `docs/preserving-existing-oidc-sync.md` and the coaching rollout.

- **4a. Findings per project.**
  - Extend the allow-list in `sanitizeFindingsReport` with `projects: string[]`: the top 5 project names a finding concerns, path-scrubbed, minus the client's hidden projects. The server also maps its hidden projects to `'unknown'`.
  - Then `aggregateFindings` can say "unused MCP server `x` is loaded for 6 people on project Y, used by 1 → move it to project scope". That is TokenEconomizer's tool pruning, pooled across people.
  - Check first that the optimize JSON knows the project behind `unused-mcp` and `mcp-project-scope`.
- **4b. Repeated environment failures per project.**
  - A new coaching-snapshot section, keyed by project: counts of "a shell command failed with error class E, then the same intent succeeded in another form". Intent and error class come from fixed enums, with no command text. This is TokenEconomizer's `envfacts` form-repair family, as counts.
  - The server raises `project-env-failures` when ≥2 people hit the same pair on a project.
  - Sending the working command spelling would be a separate opt-in.
- **4c. Guard telemetry.** Daily counts of guard warnings and stops per project, as a loop-prone signal for the phase 1 project rules.
- **4d. Team-calibrated guard (server → client).** Advertise per-project session cost envelopes, so guard's cost **warning** uses the team's envelope for that repo. Stop thresholds stay local and user-set.

## Out of scope
- LLM-written coaching on the server. If it comes later: a free gate first, the model only when the gate passes, and its cost recorded (TokenEconomizer's judge split).
- Changing `codeburn guard`'s blocking behaviour.
- Experiment-style A/B measurement. Phase 2's ack-and-measure is the light version.

## Open questions
1. **Members and baselines.** Decided: members see comparisons with others, never names. See **Member comparisons**. Still open: is the member's own team the right default population, with fallback to the whole server?
2. **Project identity.** The leaf folder name merges same-named repos and splits renamed clones.
   - The realistic default for phase 1 is to accept it and show "N people" on every project insight.
   - `work_sessions.repo` (git origin) helps only deployments with session detail and attribution.
   - A salted hash of the git origin as a span attribute is the real fix, but it is a phase-4-style wire change.
3. **Who can acknowledge.** Admins and in-scope team admins only (as planned), or also members for their own insights?
4. **Config.** Should the 14-day window, `insight_history_days`, the 1.5× margin and the minimum samples be server config?
5. **PR outcomes.** Should the server look up merge state and cycle time for `pr_links` from GitHub or GitLab? It needs a token and outbound calls from the server, which no feature has today. The alternative is that the client resolves them during `sync push --attribution`, as it already does for `in_main` and `was_reverted`.
6. **Who sees per-person outcomes.** Admins and the person themselves (as planned), or team admins too?

## Order and size
1. Phase 0 + phase 1, about 3–4 days: daily job scaffold, `insights.ts` restructure, 4 changed and 3 new rules, two dash pages, tests on both backends.
   - Member comparisons add about 2 days: subject and population split in `analyse()`, `redactForMember` for insights, coaching overview and outcomes, the config flag, and the anonymity tests.
2. Phase 2, about 4–5 days: schema v5 (all new tables in one migration), lifecycle, the ack endpoint with permissions, UI badges and the resolved list.
3. Phase 3, about 3–4 days: `session_outcome`, envelopes, rules, cost per merged commit.
4. Outcomes, about 3 days: `rollup.outcomes`, the `Outcomes` page, tests. O4 (coaching history) adds about a day and a table to the phase 2 migration.
5. Phase 4: a separate proposal per item.

## Verification
- `npx vitest run tests/team-server`, then `npm test` and `npx tsc --noEmit`.
- Manually: seed a local `codeburn team serve` with two projects of different difficulty, using the span builders in `tests/team-server/helpers.ts` (`span`, `payload`, `send`). Check that the Insights page flags the project and not the people at its typical rate. Then advance the clock across two 14-day windows and check that the lifecycle badges and the resolved list appear.

## Review log
- Reviewed by Fable against the code. Its findings were taken in:
  - leave-one-out and shrinkage instead of person/project de-duplication;
  - non-overlapping windows for confirmation;
  - once-per-day jobs that survive restarts;
  - recomputing session outcomes on each run, with an edit-turn requirement and the union basis;
  - leave-one-out envelopes, and excluding merged sessions from `runaway-sessions`;
  - the attribution joins and distinct shas;
  - routing the ack endpoint above the 405, and its permissions;
  - a shorter history retention;
  - corrected line references and TokenEconomizer constants.
