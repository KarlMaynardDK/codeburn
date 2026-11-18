# Paperclip

Usage from the AI agents a [Paperclip](https://github.com/paperclipai/paperclip) instance runs, one source per agent.

- **Source:** `src/providers/paperclip.ts`
- **Loading:** lazy (`src/providers/index.ts`), `network: true`
- **Test:** `tests/providers/paperclip.test.ts`

## Where it reads from

The Paperclip API, not transcripts. For each company it reads `/agents`, `/projects`, `/issues` and, per agent, `/heartbeat-runs?agentId=…&limit=1000`. Every run stores a `usageJson` with tokens, the model, the cost Paperclip reports and the billing type.

| Setting | Order of precedence |
|---|---|
| API URL | `PAPERCLIP_API`, then `apiUrl` in `~/.config/codeburn/paperclip.json`, then `http://127.0.0.1:3100/api` |
| Board API key (instances that are not `local_trusted`) | `PAPERCLIP_API_KEY`, then `apiKey` in `paperclip.json` |
| Companies | all of them, or `companyIds` in `paperclip.json` |

The provider is active when `PAPERCLIP_API` is set, `paperclip.json` exists, or `~/.paperclip/instances` (or `$PAPERCLIP_HOME/instances`) exists. Requests time out after 3 seconds, so an offline Paperclip does not slow `codeburn report`.

## What a call is

One call per finished run (queued and running runs are skipped, cancelled and failed runs that burned tokens are kept).

| Field | From |
|---|---|
| model, tokens | `usageJson.model`, `inputTokens`, `outputTokens`, `cachedInputTokens` (cache read), `cacheWriteTokens` |
| cost | `usageJson.costUsd` as reported (`costFromBilling`); priced from tokens and marked estimated when it is null |
| billing | `subscription_included` and other subscription types are marked subscription-covered |
| project | the Paperclip project from `ledgerScope.projectId`, else the company name |
| task text | `<issue id> <issue title>`, so the activity classifier sees what the run was for |
| session id | `sessionIdAfter`, else the persisted session id, else the run id |
| agent | the source's `agentName` (the agent's name) |

## Durable cache

The API only returns the newest 1000 runs per query. Finished runs are merged into `<cache dir>/paperclip/<host>-<companyId>.jsonl`, keyed by run id, so history survives past that window. When Paperclip is unreachable the agents and past usage still come from this file.

## Counting once

Paperclip's Claude and Codex agents write ordinary transcripts into the host user's own session folders. `parseAllSessions` drops a claude or codex session when its id belongs to a cached Paperclip run, or when its working directory is inside a Paperclip instance, so that usage shows once, under the agent. `daily-cache.ts` v78 re-derives days finalized before this existed.

Run health (handoffs, failures, 422s) is not part of this provider.

## Team server: each agent as a member

With a team server you can report the agents as members instead of lumping them under the host's owner. See "Paperclip agents (fleets)" in [docs/team/server.md](../team/server.md#paperclip-agents-fleets): `codeburn team admin add-fleet` on the server, then `codeburn sync fleet setup <url> --token … --source paperclip --auto` on the Paperclip host. Each Paperclip agent becomes one member, with the agent's name and its own cost, models and projects.