import { afterEach, describe, expect, it } from 'vitest'

import { BACKENDS, post, s, span, payload, startServer, type TestServer } from './helpers.js'
import { MAX_FLEET_MEMBERS } from '../../src/team-server/store.js'

type Resource = { member?: string; name?: string; spans: unknown[] }

/** One resourceSpans per member, as `codeburn sync fleet push` sends them. */
function fleetPayload(parts: Resource[]) {
  return {
    resourceSpans: parts.map(p => ({
      resource: { attributes: [
        s('codeburn.detail_level', 'sessions'),
        ...(p.member ? [s('codeburn.member.id', p.member)] : []),
        ...(p.name ? [s('codeburn.member.name', p.name)] : []),
      ] },
      scopeSpans: [{ spans: p.spans }],
    })),
  }
}

const auth = (cred: string) => ({ authorization: `Bearer ${cred}` })

describe.each(BACKENDS)('fleets (%s)', backend => {
  let t: TestServer
  afterEach(async () => { await t?.cleanup() })

  async function enrolledFleet(overrides = {}) {
    t = await startServer(backend, { accept_session_detail: true, ...overrides })
    const added = await t.store.addFleet({ name: 'Paperclip', team: 'Agents', source: 'paperclip' })
    if ('error' in added) throw new Error(added.error)
    const res = await post(t.base, '/v1/enroll', { token: added.enrollmentToken, label: 'host', device_id: 'dev-1' })
    return { fleet: added.fleet, cred: res.json.credential as string, enrolled: res }
  }

  const members = () => t.store.all(`SELECT id, name, email, team, fleet_id, external_id FROM people WHERE fleet_id IS NOT NULL ORDER BY external_id`)
  const cost = async (personId: string) => Number((await t.store.all('SELECT SUM(cost_usd) AS c FROM spans WHERE person_id = ?', [personId]))[0]!.c)

  it('enrolls a fleet device and says so in discovery', async () => {
    const { enrolled, fleet } = await enrolledFleet()
    expect(enrolled.status).toBe(200)
    expect(enrolled.json).toMatchObject({ fleet: { name: 'Paperclip' } })
    expect(enrolled.json.person).toBeUndefined()
    expect(((await (await fetch(`${t.base}/.well-known/codeburn-export.json`)).json()) as { fleet?: boolean }).fleet).toBe(true)
    // The token is single-use.
    const again = await t.store.rotateFleetEnrollment(fleet.id)
    expect((await post(t.base, '/v1/enroll', { token: again!, label: 'second' })).status).toBe(200)
  })

  it('creates one person per member, keeps names current, and files each member under the fleet team', async () => {
    const { cred } = await enrolledFleet()
    const body = fleetPayload([
      { member: 'agent-1', name: 'Dev', spans: [span({ id: 'a1', cost: 1 }), span({ id: 'a2', cost: 2 })] },
      { member: 'agent-2', name: 'Quinn', spans: [span({ id: 'b1', cost: 4 })] },
    ])
    const r = await post(t.base, '/v1/traces', body, auth(cred))
    expect(r.status).toBe(200)
    expect(r.json.partialSuccess).toEqual({})
    const rows = await members()
    expect(rows.map(m => [m.external_id, m.name, m.team, m.email])).toEqual([['agent-1', 'Dev', 'Agents', ''], ['agent-2', 'Quinn', 'Agents', '']])
    expect(await cost(rows[0]!.id)).toBe(3)
    expect(await cost(rows[1]!.id)).toBe(4)

    // Same member again: no new person, the name follows the fleet.
    await post(t.base, '/v1/traces', fleetPayload([{ member: 'agent-1', name: 'Dev Lead', spans: [span({ id: 'a3', cost: 1 })] }]), auth(cred))
    const after = await members()
    expect(after).toHaveLength(2)
    expect(after[0]!.name).toBe('Dev Lead')
    expect(await cost(after[0]!.id)).toBe(4)
  })

  it('rejects resources without a member and never recreates a revoked member', async () => {
    const { cred } = await enrolledFleet()
    const none = await post(t.base, '/v1/traces', fleetPayload([{ spans: [span({ id: 'n1' })] }]), auth(cred))
    expect(none.json.partialSuccess).toMatchObject({ rejectedSpans: 1 })
    expect(await members()).toHaveLength(0)

    await post(t.base, '/v1/traces', fleetPayload([{ member: 'agent-1', name: 'Dev', spans: [span({ id: 'a1' })] }]), auth(cred))
    const [dev] = await members()
    expect(await t.store.revoke(dev!.id)).toBe('person')
    const back = await post(t.base, '/v1/traces', fleetPayload([{ member: 'agent-1', name: 'Dev', spans: [span({ id: 'a2' })] }]), auth(cred))
    expect(back.json.partialSuccess).toMatchObject({ rejectedSpans: 1 })
    expect(await members()).toHaveLength(1)
  })

  it('ignores member attributes from a person device, so a client cannot impersonate anyone', async () => {
    t = await startServer(backend, { accept_session_detail: true })
    const { enrollmentToken } = await t.store.addPerson({ name: 'Ada', email: 'ada@x.io', team: 'Eng' })
    const cred = (await post(t.base, '/v1/enroll', { token: enrollmentToken })).json.credential as string
    const r = await post(t.base, '/v1/traces', fleetPayload([{ member: 'agent-1', name: 'Fake', spans: [span({ id: 'p1', cost: 3 })] }]), auth(cred))
    expect(r.status).toBe(200)
    expect(await members()).toHaveLength(0)
    expect(Number((await t.store.all(`SELECT SUM(cost_usd) AS c FROM spans`))[0]!.c)).toBe(3)
  })

  it('caps the members of one fleet', async () => {
    const { fleet } = await enrolledFleet()
    for (let n = 0; n < MAX_FLEET_MEMBERS; n++) await t.store.all(
      'INSERT INTO people (id, name, email, team, created_at, fleet_id, external_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [`p_x${n}`, `m${n}`, '', 'Agents', new Date().toISOString(), fleet.id, `ext-${n}`])
    expect(await t.store.resolveFleetMember(fleet.id, 'one-too-many', 'Extra')).toBeNull()
    expect(await t.store.resolveFleetMember(fleet.id, 'ext-3', 'Renamed')).toBe('p_x3')
  }, 60_000)

  it('keeps fleet devices out of findings and coaching, and revoking the fleet cuts every device off', async () => {
    const { cred, fleet } = await enrolledFleet({ accept_findings: true, accept_coaching: true })
    expect((await post(t.base, '/v1/findings', { findings: { a: 1 } }, auth(cred))).status).toBe(403)
    expect((await post(t.base, '/v1/coaching', { coaching: {} }, auth(cred))).status).toBe(403)
    expect((await post(t.base, '/v1/traces', fleetPayload([]), auth(cred))).status).toBe(200)
    expect(await t.store.revoke(fleet.id)).toBe('fleet')
    expect((await post(t.base, '/v1/traces', fleetPayload([]), auth(cred))).status).toBe(401)
    expect(await t.store.rotateFleetEnrollment(fleet.id)).toBeNull()
  })

  it('lists fleets with their members, and fleet members never match an email', async () => {
    const { cred } = await enrolledFleet()
    await post(t.base, '/v1/traces', fleetPayload([{ member: 'agent-1', name: 'Dev', spans: [span({ id: 'a1' })] }]), auth(cred))
    expect(await t.store.listFleets()).toMatchObject([{ name: 'Paperclip', members: 1, devices: 1 }])
    expect(await t.store.peopleByEmail('')).toEqual([])
    expect((await t.store.listPeople()).find(p => p.fleet_id)).toMatchObject({ name: 'Dev', email: '' })
  })

  it('validates what addFleet accepts', async () => {
    t = await startServer(backend)
    expect(await t.store.addFleet({ name: ' ', team: 'A', source: 'paperclip' })).toEqual({ error: 'invalid_name' })
    expect(await t.store.addFleet({ name: 'F', team: '', source: 'paperclip' })).toEqual({ error: 'invalid_team' })
    expect(await t.store.addFleet({ name: 'F', team: 'A', source: 'Bad Source!' })).toEqual({ error: 'invalid_source' })
  })
})

describe.each(BACKENDS)('fleet schema upgrade (%s)', backend => {
  it('adds the fleet columns and table to a v5 database and keeps its data', async () => {
    const { makeStore } = await import('./helpers.js')
    const { migrate, SCHEMA_VERSION } = await import('../../src/team-server/store.js')
    const ts = await makeStore(backend)
    try {
      const { person } = await ts.store.addPerson({ name: 'Ann', email: 'ann@x.io', team: 'Eng' })
      const db = ts.store.db
      await db.all('DROP INDEX people_fleet_member')
      for (const [table, column] of [['enrollments', 'fleet_id'], ['devices', 'fleet_id'], ['people', 'fleet_id'], ['people', 'external_id']]) {
        await db.all(`ALTER TABLE ${table} DROP COLUMN ${column}`)
      }
      await db.all('DROP TABLE fleets')
      await db.all('UPDATE schema_version SET version = 5')
      await migrate(db)
      expect(await ts.store.all('SELECT version FROM schema_version')).toEqual([{ version: SCHEMA_VERSION }])
      expect(await ts.store.getPerson(person.id)).toMatchObject({ name: 'Ann' })
      const added = await ts.store.addFleet({ name: 'F', team: 'Agents', source: 'paperclip' })
      expect('error' in added).toBe(false)
      expect(await ts.store.resolveFleetMember((added as { fleet: { id: string } }).fleet.id, 'x', 'X')).toMatch(/^p_/)
    } finally { await ts.cleanup() }
  })
})
