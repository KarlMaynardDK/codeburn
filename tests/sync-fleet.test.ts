/**
 * Fleet reporting (src/sync/fleet.ts): a host that reports Paperclip agents as members of a team server fleet.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createServer, type Server } from 'http'
import { mkdtemp, rm } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import type { ParsedApiCall, ProjectSummary } from '../src/types.js'
import type { CallWithSession } from '../src/sync/otlp.js'
import { setHome } from './setup/home.js'

function makeCall(key: string, provider = 'paperclip'): ParsedApiCall {
  return {
    provider, model: 'claude-sonnet-4', usage: { inputTokens: 100, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    costUSD: 0.5, tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
    timestamp: '2026-07-10T10:00:00.000Z', bashCommands: [], deduplicationKey: key,
  }
}

const withMember = (key: string, id: string, name: string): CallWithSession =>
  ({ call: makeCall(key), sessionId: `s-${key}`, project: 'p', member: { id, name } })

function project(sessions: Array<{ id: string; call: ParsedApiCall; memberId?: string; agentName?: string }>): ProjectSummary {
  return {
    project: 'proj', projectPath: '/x/proj', totalCostUSD: 0, totalApiCalls: sessions.length,
    sessions: sessions.map(s => ({
      sessionId: s.id, project: 'proj', firstTimestamp: s.call.timestamp, lastTimestamp: s.call.timestamp,
      totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1,
      turns: [{ userMessage: '', assistantCalls: [s.call], timestamp: s.call.timestamp, sessionId: s.id, category: 'coding', retries: 0, hasEdits: false }],
      modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {}, skillBreakdown: {},
      ...(s.memberId ? { memberId: s.memberId } : {}), ...(s.agentName ? { agentName: s.agentName } : {}),
    })),
  } as unknown as ProjectSummary
}

let tmpDir: string
const originalHome = process.env.HOME
beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codeburn-fleet-'))
  setHome(tmpDir)
  process.env.XDG_CACHE_HOME = join(tmpDir, '.cache')
  process.env.CODEBURN_SYNC_TOKEN_STORE = 'file'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))
})
afterEach(async () => {
  vi.useRealTimers()
  delete process.env.CODEBURN_SYNC_TOKEN_STORE
  setHome(originalHome)
  await rm(tmpDir, { recursive: true, force: true })
})

const attr = (list: Array<{ key: string; value: { stringValue?: string } }>, key: string) => list.find(a => a.key === key)?.value.stringValue

describe('wire format', () => {
  it('sends each agent as its own resourceSpans with its opaque id and display name', async () => {
    const { buildOtlpPayload } = await import('../src/sync/otlp.js')
    const payload = buildOtlpPayload([
      withMember('a', 'agent-uuid-1', 'Dev'), withMember('b', 'agent-uuid-2', 'Quinn'), withMember('c', 'agent-uuid-1', 'Dev'),
    ], { detailLevel: 'sessions' })
    const groups = payload.resourceSpans.map(rs => ({ id: attr(rs.resource.attributes as never, 'codeburn.member.id'), name: attr(rs.resource.attributes as never, 'codeburn.member.name'), spans: rs.scopeSpans[0]!.spans.length, level: attr(rs.resource.attributes as never, 'codeburn.detail_level') }))
    expect(groups).toEqual([
      { id: 'agent-uuid-1', name: 'Dev', spans: 2, level: 'sessions' },
      { id: 'agent-uuid-2', name: 'Quinn', spans: 1, level: 'sessions' },
    ])
  })

  it('leaves a person\'s payload byte-identical when no call has a member', async () => {
    const { buildOtlpPayload } = await import('../src/sync/otlp.js')
    const own: CallWithSession = { call: makeCall('own', 'claude'), sessionId: 's', project: 'p' }
    const payload = buildOtlpPayload([own], { detailLevel: 'summary' })
    expect(payload.resourceSpans).toHaveLength(1)
    expect(JSON.stringify(payload)).not.toContain('codeburn.member')
  })

  it('keeps a person\'s own calls out of the member groups when both are present', async () => {
    const { buildOtlpPayload } = await import('../src/sync/otlp.js')
    const own: CallWithSession = { call: makeCall('own', 'claude'), sessionId: 's', project: 'p' }
    const payload = buildOtlpPayload([own, withMember('a', 'agent-1', 'Dev')])
    expect(payload.resourceSpans.map(rs => attr(rs.resource.attributes as never, 'codeburn.member.id'))).toEqual([undefined, 'agent-1'])
  })

  it('never sends an email- or credential-shaped agent name, or an unusable id', async () => {
    const { buildOtlpPayload } = await import('../src/sync/otlp.js')
    const payload = buildOtlpPayload([
      withMember('a', 'agent-1', 'dev@example.com'),
      withMember('b', 'agent-2', 'api_key=abc123'),
      withMember('c', '/home/me/agent', 'Path'),
      withMember('d', 'agent-4', 'Dev Lead\u0007'),
    ])
    const sent = payload.resourceSpans.map(rs => [attr(rs.resource.attributes as never, 'codeburn.member.id'), attr(rs.resource.attributes as never, 'codeburn.member.name')])
    expect(sent).toEqual([[undefined, undefined], ['agent-1', 'agent-1'], ['agent-2', 'agent-2'], ['agent-4', 'Dev Lead']])
    expect(JSON.stringify(payload)).not.toMatch(/example\.com|api_key|\/home\/me/)
  })
})

describe('routing between the person and the fleet', () => {
  const sessions = () => [project([
    { id: 'mine', call: makeCall('claude:1', 'claude') },
    { id: 'agent', call: makeCall('paperclip:r1:0'), memberId: 'agent-1', agentName: 'Dev' },
  ])]

  it('sends everything to the person when no fleet is configured', async () => {
    const { collectUnsentCalls } = await import('../src/sync/push.js')
    const { unsent } = collectUnsentCalls(sessions(), Date.now())
    expect(unsent.map(c => c.call.deduplicationKey).sort()).toEqual(['claude:1', 'paperclip:r1:0'])
    // A person's own payload never names an agent.
    expect(unsent.some(c => c.member)).toBe(false)
  })

  it('splits them: the person keeps their own calls, the fleet gets the agents\'', async () => {
    const { collectUnsentCalls } = await import('../src/sync/push.js')
    expect(collectUnsentCalls(sessions(), Date.now(), { members: 'exclude' }).unsent.map(c => c.call.deduplicationKey)).toEqual(['claude:1'])
    const only = collectUnsentCalls(sessions(), Date.now(), { members: 'only' }).unsent
    expect(only.map(c => c.call.deduplicationKey)).toEqual(['paperclip:r1:0'])
    expect(only[0]!.member).toEqual({ id: 'agent-1', name: 'Dev' })
  })
})

describe('credential slots', () => {
  it('keeps the fleet credential beside the person credential, never over it', async () => {
    const { createCredentialStore } = await import('../src/sync/credentials.js')
    const person = createCredentialStore()
    const fleet = createCredentialStore('fleet:paperclip')
    person.store('cbd_person')
    fleet.store('cbd_fleet')
    expect(person.retrieve()).toBe('cbd_person')
    expect(fleet.retrieve()).toBe('cbd_fleet')
    fleet.delete()
    expect(fleet.retrieve()).toBeNull()
    expect(person.retrieve()).toBe('cbd_person')
  })
})

/** A team server that speaks just enough: discovery, enroll, revoke. */
function startFakeServer(opts: { fleet: boolean; enrollsAs: 'fleet' | 'person' }): Promise<{ url: string; server: Server; calls: string[] }> {
  const calls: string[] = []
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        calls.push(`${req.method} ${req.url}`)
        res.setHeader('content-type', 'application/json')
        if (req.url === '/.well-known/codeburn-export.json') {
          return void res.end(JSON.stringify({ version: 1, issuer: '', client_id: 'x', scopes: [], auth: 'enrollment', enroll_path: '/v1/enroll', revoke_path: '/v1/revoke', traces_path: '/v1/traces', max_batch_size: 1000, detail_levels: ['summary', 'sessions'], ...(opts.fleet ? { fleet: true } : {}) }))
        }
        if (req.url === '/v1/enroll') {
          return void res.end(JSON.stringify(opts.enrollsAs === 'fleet'
            ? { credential: 'cbd_fleetcred', device_id: 'd_1', fleet: { name: 'Paperclip' } }
            : { credential: 'cbd_personcred', device_id: 'd_2', person: { name: 'Ann', email: 'a@x.io' } }))
        }
        if (req.url === '/v1/revoke') return void res.end('{"ok":true}')
        res.statusCode = 404
        res.end('{}')
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server, calls }))
  })
}

describe('setupFleet', () => {
  it('enrolls with a fleet token, stores the credential in the fleet slot and leaves the person config alone', async () => {
    const srv = await startFakeServer({ fleet: true, enrollsAs: 'fleet' })
    try {
      const { setupFleet, readFleetConfig, fleetCredentialStore } = await import('../src/sync/fleet.js')
      const { createCredentialStore } = await import('../src/sync/credentials.js')
      const { readSyncConfig } = await import('../src/sync/config.js')
      createCredentialStore().store('cbd_person')
      const config = await setupFleet({ url: srv.url, token: 'cbe_x', source: 'paperclip' })
      expect(config).toMatchObject({ fleetName: 'Paperclip', detailLevel: 'sessions', deviceId: 'd_1', baseUrl: srv.url })
      expect(readFleetConfig()).toMatchObject({ fleetName: 'Paperclip' })
      expect(fleetCredentialStore('paperclip').retrieve()).toBe('cbd_fleetcred')
      expect(createCredentialStore().retrieve()).toBe('cbd_person')
      expect(readSyncConfig()).toBeNull()
    } finally { srv.server.close() }
  })

  it('asks for the summary level when the admin wants less, and clamps to what the server accepts', async () => {
    const { fleetDetailLevel } = await import('../src/sync/fleet.js')
    expect(fleetDetailLevel(undefined, ['summary', 'sessions'])).toBe('sessions')
    expect(fleetDetailLevel('summary', ['summary', 'sessions'])).toBe('summary')
    expect(fleetDetailLevel('sessions', ['summary'])).toBe('summary')
  })

  it('refuses a server without fleets, and a person token (and revokes the device it just made)', async () => {
    const { setupFleet, readFleetConfig } = await import('../src/sync/fleet.js')
    const old = await startFakeServer({ fleet: false, enrollsAs: 'fleet' })
    try {
      await expect(setupFleet({ url: old.url, token: 'cbe_x', source: 'paperclip' })).rejects.toThrow(/does not accept fleets/)
      expect(old.calls).not.toContain('POST /v1/enroll')
    } finally { old.server.close() }

    const person = await startFakeServer({ fleet: true, enrollsAs: 'person' })
    try {
      await expect(setupFleet({ url: person.url, token: 'cbe_x', source: 'paperclip' })).rejects.toThrow(/enrolls a person, not a fleet/)
      expect(person.calls).toContain('POST /v1/revoke')
      expect(readFleetConfig()).toBeNull()
      expect(existsSync(join(tmpDir, '.config', 'codeburn', 'sync-fleet-paperclip.json'))).toBe(false)
    } finally { person.server.close() }
  })

  it('logs out: revokes on the server and forgets the credential and config', async () => {
    const srv = await startFakeServer({ fleet: true, enrollsAs: 'fleet' })
    try {
      const { setupFleet, logoutFleet, readFleetConfig, fleetCredentialStore } = await import('../src/sync/fleet.js')
      const config = await setupFleet({ url: srv.url, token: 'cbe_x', source: 'paperclip' })
      expect(await logoutFleet(config)).toBe('revoked')
      expect(readFleetConfig()).toBeNull()
      expect(fleetCredentialStore('paperclip').retrieve()).toBeNull()
    } finally { srv.server.close() }
  })
})
