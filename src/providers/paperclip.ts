import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { calculateCost, getShortModelName } from '../models.js'
import type { DateRange } from '../types.js'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { fetchWithTimeout } from '../fetch-utils.js'
import type { ParsedProviderCall, ProbeRoot, Provider, SessionParser, SessionSource } from './types.js'

// Paperclip (https://github.com/paperclipai/paperclip) runs many AI agents on one host and records
// every run in its API with a `usageJson` (tokens, reported cost, model, session id). This provider
// reads those runs: one call per finished run, one source per agent so each agent keeps its own
// identity. Finished runs are kept in a local cache because the API only returns the newest 1000
// runs per query, so history survives after Paperclip's window moves on.

const DEFAULT_API = 'http://127.0.0.1:3100/api'
// Short on purpose: an offline Paperclip must not slow `codeburn report`.
const TIMEOUT_MS = 3000
const RUN_LIMIT = 1000
const ISSUE_LIMIT = 1000
const UNFINISHED = new Set(['queued', 'running', 'scheduled_retry'])

export type PaperclipConfig = { apiUrl: string; companyIds?: string[]; apiKey?: string }

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** One finished run, reduced to what the provider reports. Also the line format of the durable cache. */
export type CachedRun = {
  runId: string
  companyId: string
  company: string
  agentId: string
  agentName: string
  project: string
  issue?: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number | null
  billingType?: string
  status: string
  startedAt: string
  finishedAt?: string
  sessionId: string
  persistedSessionId?: string
}

function configPath(): string {
  return join(homedir(), '.config', 'codeburn', 'paperclip.json')
}

export function paperclipInstancesDir(): string {
  return join(process.env['PAPERCLIP_HOME']?.trim() || join(homedir(), '.paperclip'), 'instances')
}

function cacheDir(): string {
  return join(getCodeburnCacheDir(), 'paperclip')
}

export function isPaperclipActive(): boolean {
  return !!process.env['PAPERCLIP_API']?.trim() || existsSync(configPath()) || existsSync(paperclipInstancesDir())
}

export async function readPaperclipConfig(): Promise<PaperclipConfig> {
  let file: Json = {}
  try { file = obj(JSON.parse(await readFile(configPath(), 'utf-8'))) } catch { /* no file, or unreadable: use defaults */ }
  const fromEnv = process.env['PAPERCLIP_API']?.trim()
  const apiUrl = (fromEnv || str(file['apiUrl']) || DEFAULT_API).replace(/\/+$/, '')
  const ids = Array.isArray(file['companyIds']) ? file['companyIds'].filter((x): x is string => typeof x === 'string' && x !== '') : []
  const apiKey = process.env['PAPERCLIP_API_KEY']?.trim() || str(file['apiKey']) || undefined
  return { apiUrl, ...(ids.length ? { companyIds: ids } : {}), ...(apiKey ? { apiKey } : {}) }
}

function slug(s: string): string { return s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) }

function cacheFile(cfg: PaperclipConfig, companyId: string): string {
  let host = 'paperclip'
  try { host = new URL(cfg.apiUrl).host } catch { /* keep the default */ }
  return join(cacheDir(), `${slug(host)}-${slug(companyId)}.jsonl`)
}

async function api(cfg: PaperclipConfig, path: string): Promise<unknown> {
  const res = await fetchWithTimeout(`${cfg.apiUrl}${path}`, {
    headers: { Accept: 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
  }, TIMEOUT_MS)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : [])

async function readCache(file: string): Promise<Map<string, CachedRun>> {
  const runs = new Map<string, CachedRun>()
  let text = ''
  try { text = await readFile(file, 'utf-8') } catch { return runs }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line) as CachedRun
      if (r && typeof r.runId === 'string' && typeof r.agentId === 'string') runs.set(r.runId, r)
    } catch { /* skip a corrupt line */ }
  }
  return runs
}

async function writeCache(file: string, runs: Map<string, CachedRun>): Promise<void> {
  try {
    await mkdir(cacheDir(), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, [...runs.values()].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8')
    await rename(tmp, file)
  } catch { /* a read-only cache dir must not break reporting */ }
}

/** Turns one API run into the cached shape, or null when it has no usage worth reporting. */
export function normalizeRun(
  run: Json,
  ctx: { companyId: string; company: string; agentName: string; projects: Map<string, string>; issues: Map<string, string> },
): CachedRun | null {
  const status = str(run['status'])
  if (UNFINISHED.has(status)) return null
  const usage = obj(run['usageJson'])
  const runId = str(run['id'])
  const startedAt = str(run['startedAt']) || str(run['createdAt'])
  if (!runId || !startedAt || !Object.keys(usage).length) return null

  const cacheRead = num(usage['cachedInputTokens'])
  // Paperclip normally reports input without the cached part; when it says otherwise, take the cached part out.
  const rawInput = num(usage['inputTokens'])
  const input = usage['rawInputIncludesCached'] === true ? Math.max(0, rawInput - cacheRead) : rawInput
  const output = num(usage['outputTokens'])
  const cacheWrite = num(usage['cacheWriteTokens'])
  if (input + output + cacheRead + cacheWrite === 0) return null

  const scope = obj(usage['ledgerScope'])
  const issueId = str(scope['issueId']) || str(run['issueId'])
  const projectName = ctx.projects.get(str(scope['projectId']))
  const persisted = str(usage['persistedSessionId'])
  const cost = usage['costUsd']
  return {
    runId,
    companyId: ctx.companyId,
    company: ctx.company,
    agentId: str(run['agentId']),
    agentName: ctx.agentName,
    project: projectName || ctx.company,
    ...(ctx.issues.get(issueId) ? { issue: ctx.issues.get(issueId)! } : {}),
    model: str(usage['model']) || 'unknown',
    input, output, cacheRead, cacheWrite,
    costUsd: typeof cost === 'number' && Number.isFinite(cost) ? cost : null,
    ...(str(usage['billingType']) ? { billingType: str(usage['billingType']) } : {}),
    status,
    startedAt,
    ...(str(run['finishedAt']) ? { finishedAt: str(run['finishedAt']) } : {}),
    sessionId: str(run['sessionIdAfter']) || persisted || runId,
    ...(persisted ? { persistedSessionId: persisted } : {}),
  }
}

type Synced = { agents: Map<string, string>; runs: Map<string, CachedRun>; fresh: boolean }
const syncs = new Map<string, Promise<Synced>>()

/** Fetches a company's agents, projects, issues and runs once per process and merges the runs into the durable cache. */
function syncCompany(cfg: PaperclipConfig, companyId: string, company: string): Promise<Synced> {
  const key = `${cfg.apiUrl}|${companyId}`
  let p = syncs.get(key)
  if (!p) {
    p = doSync(cfg, companyId, company)
    syncs.set(key, p)
  }
  return p
}

async function doSync(cfg: PaperclipConfig, companyId: string, company: string): Promise<Synced> {
  const file = cacheFile(cfg, companyId)
  const runs = await readCache(file)
  const agents = new Map<string, string>()
  for (const r of runs.values()) agents.set(r.agentId, r.agentName)
  try {
    const base = `/companies/${encodeURIComponent(companyId)}`
    const [agentRows, projectRows, issueRows] = await Promise.all([
      api(cfg, `${base}/agents`),
      api(cfg, `${base}/projects`).catch(() => []),
      api(cfg, `${base}/issues?limit=${ISSUE_LIMIT}`).catch(() => []),
    ])
    const projects = new Map(list(projectRows).map(p => [str(p['id']), str(p['name'])] as const))
    const issues = new Map(list(issueRows).map(i => [str(i['id']), [str(i['identifier']), str(i['title'])].filter(Boolean).join(' ')] as const))
    for (const a of list(agentRows)) {
      const id = str(a['id'])
      if (!id) continue
      const name = str(a['name']) || id
      agents.set(id, name)
      let rows: Json[] = []
      try { rows = list(await api(cfg, `${base}/heartbeat-runs?agentId=${encodeURIComponent(id)}&limit=${RUN_LIMIT}`)) } catch { continue }
      for (const row of rows) {
        const n = normalizeRun(row, { companyId, company, agentName: name, projects, issues })
        if (n) runs.set(n.runId, n)
      }
    }
    await writeCache(file, runs)
    return { agents, runs, fresh: true }
  } catch {
    return { agents, runs, fresh: false }
  }
}

async function companies(cfg: PaperclipConfig): Promise<Array<{ id: string; name: string }>> {
  try {
    const rows = list(await api(cfg, '/companies')).map(c => ({ id: str(c['id']), name: str(c['name']) || str(c['id']) })).filter(c => c.id)
    return cfg.companyIds ? rows.filter(c => cfg.companyIds!.includes(c.id)) : rows
  } catch {
    return []
  }
}

/** Agent sources. Falls back to the cache when Paperclip is unreachable so past usage still reports. */
async function discover(): Promise<SessionSource[]> {
  if (!isPaperclipActive()) return []
  const cfg = await readPaperclipConfig()
  const sources: SessionSource[] = []
  const rows = await companies(cfg)
  for (const c of rows) {
    const { agents } = await syncCompany(cfg, c.id, c.name)
    for (const [agentId, name] of agents) {
      sources.push({ path: `paperclip:${c.id}:${agentId}`, project: c.name, provider: 'paperclip', sourceId: agentId, sourceLabel: name, agentName: name, memberId: agentId })
    }
  }
  if (rows.length === 0) {
    // Offline: rebuild the sources from every cache file for this host.
    const { readdir } = await import('node:fs/promises')
    let files: string[] = []
    try { files = await readdir(cacheDir()) } catch { /* no cache yet */ }
    let host = ''
    try { host = slug(new URL(cfg.apiUrl).host) } catch { /* ignore */ }
    for (const f of files.filter(f => f.startsWith(`${host}-`) && f.endsWith('.jsonl'))) {
      const cached = await readCache(join(cacheDir(), f))
      const seen = new Set<string>()
      for (const r of cached.values()) {
        if (seen.has(r.agentId)) continue
        seen.add(r.agentId)
        sources.push({ path: `paperclip:${r.companyId}:${r.agentId}`, project: r.company, provider: 'paperclip', sourceId: r.agentId, sourceLabel: r.agentName, agentName: r.agentName, memberId: r.agentId })
      }
    }
  }
  return sources
}

function toCall(r: CachedRun, i: number): ParsedProviderCall | null {
  const ts = Date.parse(r.startedAt)
  if (!Number.isFinite(ts)) return null
  const reported = r.costUsd !== null
  const costUSD = reported ? r.costUsd! : calculateCost(r.model, r.input, r.output, r.cacheWrite, r.cacheRead, 0, 'standard', 0, 'paperclip')
  return {
    provider: 'paperclip',
    model: r.model,
    inputTokens: r.input,
    outputTokens: r.output,
    cacheCreationInputTokens: r.cacheWrite,
    cacheReadInputTokens: r.cacheRead,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    webSearchRequests: 0,
    costUSD,
    ...(reported ? { costFromBilling: true } : { costIsEstimated: true }),
    // Paperclip agents run on a plan or an API key; the run says which, so the report does not have to guess.
    ...(r.billingType?.startsWith('subscription') ? { billing: 'subscription' as const } : {}),
    tools: [],
    bashCommands: [],
    timestamp: new Date(ts).toISOString(),
    speed: 'standard',
    deduplicationKey: `paperclip:${r.runId}:${i}`,
    userMessage: r.issue ?? '',
    sessionId: r.sessionId,
    project: r.project,
  }
}

function createParser(source: SessionSource, seenKeys: Set<string>, dateRange?: DateRange): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const [, companyId = '', agentId = ''] = source.path.split(':')
      const cfg = await readPaperclipConfig()
      const { runs } = await syncCompany(cfg, companyId, source.project)
      const mine = [...runs.values()].filter(r => r.agentId === agentId).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      for (const r of mine) {
        const call = toCall(r, 0)
        if (!call) continue
        const ts = Date.parse(call.timestamp)
        if (dateRange && (ts < dateRange.start.getTime() || ts > dateRange.end.getTime())) continue
        if (seenKeys.has(call.deduplicationKey)) continue
        seenKeys.add(call.deduplicationKey)
        yield call
      }
    },
  }
}

/** Session ids Paperclip owns (the CLI sessions behind its runs), read from the cache. Used to count that usage once. */
export async function paperclipOwnedSessionIds(): Promise<Set<string>> {
  const ids = new Set<string>()
  if (!isPaperclipActive()) return ids
  let files: string[] = []
  try { files = await (await import('node:fs/promises')).readdir(cacheDir()) } catch { return ids }
  for (const f of files.filter(f => f.endsWith('.jsonl'))) {
    for (const r of (await readCache(join(cacheDir(), f))).values()) {
      ids.add(r.sessionId)
      if (r.persistedSessionId) ids.add(r.persistedSessionId)
    }
  }
  return ids
}

export const paperclip: Provider = {
  name: 'paperclip',
  displayName: 'Paperclip',
  network: true,

  modelDisplayName(model: string): string {
    const slash = model.indexOf('/')
    return getShortModelName(slash >= 0 ? model.slice(slash + 1) : model)
  },

  toolDisplayName(rawTool: string): string {
    return rawTool
  },

  discoverSessions: discover,

  createSessionParser(source: SessionSource, seenKeys: Set<string>, dateRange?: DateRange): SessionParser {
    return createParser(source, seenKeys, dateRange)
  },

  async probeRoots(): Promise<ProbeRoot[]> {
    const cfg = await readPaperclipConfig()
    return [
      { path: paperclipInstancesDir(), label: 'Paperclip instances' },
      { path: configPath(), label: `Paperclip config (API ${cfg.apiUrl})` },
      { path: cacheDir(), label: 'Paperclip run cache' },
    ]
  },
}
