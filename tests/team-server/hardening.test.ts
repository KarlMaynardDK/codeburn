import { afterEach, describe, expect, it } from 'vitest'

import { FailureLimiter, SpanBudget } from '../../src/team-server/auth.js'
import { MAX_SPAN_COUNT, MAX_SPAN_NANO_AIU, MAX_SPAN_USD } from '../../src/team-server/ingest.js'
import { d, enrollPerson, i, post, send, span, startServer, viewerClient, type TestServer } from './helpers.js'

let t: TestServer | undefined
afterEach(async () => { await t?.cleanup(); t = undefined })

const REPORTS = ['overview', 'people', 'models', 'projects', 'tools', 'insights', 'outcomes']

describe('span number bounds', () => {
  it('rejects a span whose numbers are out of range and keeps the rest of the batch', async () => {
    t = await startServer('sqlite')
    const att = await enrollPerson(t, 'Att', 'alpha')
    const r = await send(t, att.cred, [
      span({ id: 'a1', input: 9e18 }),
      span({ id: 'a2', cost: 1e300 }),
      span({ id: 'a3', attrs: [i('ai.active_duration_ms', 1e18)] }),
      span({ id: 'a4', attrs: [i('ai.nano_aiu', MAX_SPAN_NANO_AIU * 10)] }),
      span({ id: 'a5', attrs: [d('ai.savings_usd', MAX_SPAN_USD * 2)] }),
      span({ id: 'ok', cost: 2 }),
    ])
    expect(r.status).toBe(200)
    expect(r.json.partialSuccess).toEqual({ rejectedSpans: 5, errorMessage: 'span value out of range' })

    const admin = await viewerClient(t)
    const overview = await admin.get('/api/team/overview')
    expect(overview.status).toBe(200)
    expect(overview.json.totals).toMatchObject({ cost: 2, input: 100, calls: 1 })
    const people = await admin.get('/api/team/people')
    expect(people.json.people.find((p: { id: string }) => p.id === att.person.id).cost).toBe(2)
  })

  it('accepts values at the bounds', async () => {
    t = await startServer('sqlite')
    const p = await enrollPerson(t, 'Edge')
    const r = await send(t, p.cred, [span({ id: 'edge', input: MAX_SPAN_COUNT, cost: MAX_SPAN_USD, attrs: [i('ai.nano_aiu', MAX_SPAN_NANO_AIU)] })])
    expect(r.json.partialSuccess).toEqual({})
  })

  it('keeps every report answering when stored totals pass 2^53', async () => {
    t = await startServer('sqlite')
    const att = await enrollPerson(t, 'Att', 'alpha')
    const vic = await enrollPerson(t, 'Vic', 'beta')
    await send(t, vic.cred, [span({ id: 'v1', cost: 1 })])
    // 1000 spans at the bound sum to 1e13 per token column; push the stored values past 2^53 directly, the way
    // rows written before the bounds existed could be.
    await send(t, att.cred, [span({ id: 'big', cost: 1 })])
    await t.store.db.all('UPDATE spans SET input = ? WHERE span_id = ?', [9_000_000_000_000_000_000n, 'big'])
    await t.store.db.all('UPDATE daily_usage SET input = ? WHERE person_id = ?', [9_000_000_000_000_000_000n, att.person.id])

    const admin = await viewerClient(t)
    for (const report of REPORTS) {
      expect((await admin.get(`/api/team/${report}`)).status, report).toBe(200)
      expect((await admin.get(`/api/team/${report}?person=${att.person.id}`)).status, `${report}?person`).toBe(200)
    }
  })
})

describe('failure limiting behind a proxy', () => {
  const login = (key: string, forwardedFor?: string) => post(t!.base, '/api/team/login', { key },
    { origin: `http://${t!.host}`, ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) })

  it('counts failures per forwarded client when trust_proxy is on', async () => {
    t = await startServer('sqlite', { trust_proxy: true })
    const { key } = await t.store.addViewer('Boss')
    for (let n = 0; n < 10; n++) expect((await login('cbv_wrong', '203.0.113.9')).status).toBe(401)
    expect((await login('cbv_wrong', '203.0.113.9')).status).toBe(429)
    expect((await login(key, '203.0.113.9')).status).toBe(429)
    // Another client is unaffected.
    expect((await login(key, '198.51.100.7')).status).toBe(200)
  })

  it('uses the entry the proxy appended, not the ones the caller sent', async () => {
    t = await startServer('sqlite', { trust_proxy: true })
    const { key } = await t.store.addViewer('Boss')
    // The caller rotates a forged first entry; the proxy-appended last entry stays the same.
    for (let n = 0; n < 10; n++) expect((await login('cbv_wrong', `10.0.0.${n}, 203.0.113.9`)).status).toBe(401)
    expect((await login(key, '10.9.9.9, 203.0.113.9')).status).toBe(429)
  })

  it('ignores X-Forwarded-For when trust_proxy is off', async () => {
    t = await startServer('sqlite')
    const { key } = await t.store.addViewer('Boss')
    for (let n = 0; n < 10; n++) expect((await login('cbv_wrong', `203.0.113.${n}`)).status).toBe(401)
    expect((await login(key, '198.51.100.7')).status).toBe(429)
  })

  it('counts enrollment failures per forwarded client too', async () => {
    t = await startServer('sqlite', { trust_proxy: true })
    const { enrollmentToken } = await t.store.addPerson({ name: 'New', email: 'new@example.com', team: 'core' })
    const enroll = (token: string, ip: string) => post(t!.base, '/v1/enroll', { token }, { 'x-forwarded-for': ip })
    for (let n = 0; n < 20; n++) expect((await enroll('cbe_wrong', '203.0.113.9')).status).toBe(401)
    expect((await enroll('cbe_wrong', '203.0.113.9')).status).toBe(429)
    expect((await enroll(enrollmentToken, '198.51.100.7')).status).toBe(200)
  })

  it('forgets callers whose failures have aged out', () => {
    const limiter = new FailureLimiter(10, 60_000)
    for (let n = 0; n < 1001; n++) limiter.fail(`ip-${n}`, 0)
    expect(limiter.size).toBe(1001)
    limiter.fail('late', 120_000)
    expect(limiter.size).toBe(1)
    expect(limiter.blocked('late', 200_000)).toBe(false)
    expect(limiter.size).toBe(0)
  })
})

describe('per-device span allowance on /v1/traces', () => {
  const DAY = 86_400_000
  const batch = (prefix: string, n: number) => Array.from({ length: n }, (_, k) => span({ id: `${prefix}${k}` }))

  it('lets a new device send 180 days of allowance at once, then a day of it per day', () => {
    const budget = new SpanBudget(1000, 180)
    for (let n = 0; n < 180; n++) expect(budget.take('dev', 1000, 1, 0)).toBe(0)
    expect(budget.take('dev', 1000, 1, 0)).toBe(DAY)
    expect(budget.take('dev', 500, 1, DAY / 2)).toBe(0)
    expect(budget.take('dev', 1000, 1, DAY)).toBe(DAY / 2)
    // Other devices have their own bucket, and it never holds more than 180 days.
    expect(budget.take('other', 1000, 1, 0)).toBe(0)
    expect(budget.waitMs('dev', 1000, 1, 1000 * DAY)).toBe(0)
    for (let n = 0; n < 180; n++) expect(budget.take('dev', 1000, 1, 1000 * DAY)).toBe(0)
    expect(budget.take('dev', 1, 1, 1000 * DAY)).toBeGreaterThan(0)
  })

  it('scales the allowance, and is off at 0', () => {
    const budget = new SpanBudget(10, 180)
    expect(budget.take('fleet', 1000, 20, 0)).toBe(0)
    expect(budget.take('person', 1000, 1, 0)).toBe(0)
    expect(budget.take('person', 801, 1, 0)).toBeGreaterThan(0)
    const off = new SpanBudget(0)
    for (let n = 0; n < 5; n++) expect(off.take('dev', 1_000_000, 1, 0)).toBe(0)
  })

  it('answers 429 with Retry-After once a device has used its allowance', async () => {
    t = await startServer('sqlite', { ingest_spans_per_day: 1 })
    const a = await enrollPerson(t, 'Ann')
    const b = await enrollPerson(t, 'Bob')
    expect((await send(t, a.cred, batch('a', 100))).status).toBe(200)
    const over = await send(t, a.cred, batch('b', 100))
    expect(over.status).toBe(429)
    expect(over.json).toEqual({ error: 'rate_limited' })
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(86_400)
    expect((await send(t, a.cred, batch('c', 80))).status).toBe(200)
    // Empty now: refused before the body is looked at, and nothing from the refused batches was stored.
    expect((await send(t, a.cred, batch('d', 1))).status).toBe(429)
    expect((await send(t, b.cred, batch('e', 100))).status).toBe(200)
    const admin = await viewerClient(t)
    const people = (await admin.get('/api/team/people')).json.people as Array<{ id: string; calls: number }>
    expect(people.find(p => p.id === a.person.id)!.calls).toBe(180)
  })

  it('takes a full first sync at the default setting', async () => {
    t = await startServer('sqlite')
    const a = await enrollPerson(t, 'Ann')
    for (let n = 0; n < 5; n++) expect((await send(t, a.cred, batch(`s${n}-`, 1000))).status).toBe(200)
  })
})

describe('viewer key revocation', () => {
  it('ends the key and the sessions opened with it', async () => {
    t = await startServer('sqlite')
    const admin = await viewerClient(t)
    const other = await viewerClient(t)
    expect((await admin.get('/api/team/meta')).status).toBe(200)

    const viewers = await t.store.listViewers()
    expect(viewers).toHaveLength(2)
    expect(await t.store.revoke(viewers[0]!.id)).toBe('viewer')

    expect((await admin.get('/api/team/meta')).status).toBe(401)
    expect((await post(t.base, '/api/team/login', { key: admin.key }, { origin: `http://${t.host}` })).status).toBe(401)
    // The other key and its session are untouched.
    expect((await other.get('/api/team/meta')).status).toBe(200)
    expect((await t.store.listViewers()).map(v => !!v.revoked_at)).toEqual([true, false])
    expect(await t.store.revoke(viewers[0]!.id)).toBeNull()
  })
})
