import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

type Mod = typeof import('../../src/providers/paperclip.js')
let mod: Mod
import type { ParsedProviderCall } from '../../src/providers/types.js'

const C = 'c-1'
let runsByAgent: Record<string, unknown[]>
let online = true

function usage(over: Record<string, unknown> = {}) {
  return { model: 'claude-sonnet-5-5', costUsd: 0.5, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 5000, billingType: 'subscription_included', persistedSessionId: 'sess-a', ledgerScope: { issueId: 'i-1', projectId: 'p-1' }, ...over }
}
const run = (id: string, agentId: string, over: Record<string, unknown> = {}) => ({ id, agentId, status: 'succeeded', startedAt: '2026-11-10T10:00:00.000Z', finishedAt: '2026-11-10T10:01:00.000Z', sessionIdAfter: `s-${id}`, usageJson: usage(), ...over })

function fakeFetch(url: string): Response {
  const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b }) as unknown as Response
  if (!online) throw new Error('offline')
  const u = new URL(url)
  if (u.pathname.endsWith('/companies')) return json([{ id: C, name: 'Acme' }])
  if (u.pathname.endsWith('/agents')) return json([{ id: 'a1', name: 'Dev' }, { id: 'a2', name: 'Quinn' }])
  if (u.pathname.endsWith('/projects')) return json([{ id: 'p-1', name: 'etrack' }])
  if (u.pathname.endsWith('/issues')) return json([{ id: 'i-1', identifier: 'KAR-1', title: 'Fix login' }])
  if (u.pathname.endsWith('/heartbeat-runs')) return json(runsByAgent[u.searchParams.get('agentId') ?? ''] ?? [])
  return { ok: false, status: 404, json: async () => ({}) } as unknown as Response
}

async function collect(agent: string): Promise<ParsedProviderCall[]> {
  const sources = await mod.paperclip.discoverSessions()
  const src = sources.find(s => s.agentName === agent)!
  const out: ParsedProviderCall[] = []
  for await (const c of mod.paperclip.createSessionParser(src, new Set()).parse()) out.push(c)
  return out
}

describe('paperclip provider', () => {
  beforeEach(async () => {
    vi.resetModules()
    mod = await import('../../src/providers/paperclip.js')
    process.env['PAPERCLIP_API'] = 'http://paperclip.test/api'
    online = true
    runsByAgent = { a1: [run('r1', 'a1'), run('r2', 'a1', { status: 'running' }), run('r3', 'a1', { usageJson: undefined })], a2: [run('r4', 'a2', { usageJson: usage({ costUsd: null, model: 'claude-haiku-4-5' }) })] }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => fakeFetch(String(url))))
    await rm(join(homedir(), '.cache', 'codeburn', 'paperclip'), { recursive: true, force: true })
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env['PAPERCLIP_API'] })

  it('normalizes a run and skips unfinished or usage-less ones', () => {
    const ctx = { companyId: C, company: 'Acme', agentName: 'Dev', projects: new Map([['p-1', 'etrack']]), issues: new Map([['i-1', 'KAR-1 Fix login']]) }
    const n = mod.normalizeRun(run('r1', 'a1'), ctx)!
    expect(n).toMatchObject({ runId: 'r1', agentName: 'Dev', project: 'etrack', issue: 'KAR-1 Fix login', input: 1000, output: 200, cacheRead: 5000, costUsd: 0.5, sessionId: 's-r1' })
    expect(mod.normalizeRun(run('r2', 'a1', { status: 'running' }), ctx)).toBeNull()
    expect(mod.normalizeRun(run('r3', 'a1', { usageJson: undefined }), ctx)).toBeNull()
    // input that already includes cached tokens has them taken out
    expect(mod.normalizeRun(run('r5', 'a1', { usageJson: usage({ inputTokens: 6000, rawInputIncludesCached: true }) }), ctx)!.input).toBe(1000)
  })

  it('emits one call per finished run, per agent, with reported cost, project and issue', async () => {
    const dev = await collect('Dev')
    expect(dev).toHaveLength(1)
    expect(dev[0]).toMatchObject({ provider: 'paperclip', model: 'claude-sonnet-5-5', costUSD: 0.5, costFromBilling: true, billing: 'subscription', project: 'etrack', userMessage: 'KAR-1 Fix login', sessionId: 's-r1', deduplicationKey: 'paperclip:r1:0', cacheReadInputTokens: 5000 })
    const quinn = await collect('Quinn')
    expect(quinn).toHaveLength(1)
    // null cost falls back to codeburn pricing and is marked estimated
    expect(quinn[0]!.costIsEstimated).toBe(true)
    expect(quinn[0]!.costUSD).toBeGreaterThan(0)
  })

  it('keeps history in the cache after the API window moves on, and reports offline', async () => {
    await collect('Dev')
    expect((await readdir(join(homedir(), '.cache', 'codeburn', 'paperclip'))).length).toBe(1)
    vi.resetModules()
    const fresh = (await import('../../src/providers/paperclip.js')).paperclip
    runsByAgent = { a1: [], a2: [] }
    online = false
    const sources = await fresh.discoverSessions()
    expect(sources.map(s => s.agentName).sort()).toEqual(['Dev', 'Quinn'])
    const out: ParsedProviderCall[] = []
    for await (const c of fresh.createSessionParser(sources.find(s => s.agentName === 'Dev')!, new Set()).parse()) out.push(c)
    expect(out.map(c => c.deduplicationKey)).toEqual(['paperclip:r1:0'])
  })

  it('exposes the session ids Paperclip owns', async () => {
    await collect('Dev')
    const ids = await mod.paperclipOwnedSessionIds()
    expect(ids.has('s-r1')).toBe(true)
    expect(ids.has('sess-a')).toBe(true)
  })
})
