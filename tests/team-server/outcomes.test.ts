import { afterEach, describe, expect, it } from 'vitest'

import { outcomes, weekOf } from '../../src/team-server/outcomes.js'
import { arr, b, BACKENDS, daysAgo, dayStr, enrollPerson, i, post, s, send, span, startServer, viewerClient, type Attr, type TestServer } from './helpers.js'

const nano = (ms: number) => (BigInt(ms) * 1_000_000n).toString()
const editTurn = (retries = 0): Attr[] => [b('ai.turn_start', true), b('ai.turn_has_edits', true), i('ai.turn_retries', retries)]

interface Commit { sha: string; inMain?: boolean; reverted?: boolean }

/** One attributed session with its commits, as `codeburn sync push --attribution` sends it. */
function attribution(trace: string, at: number, commits: Commit[], o: { project?: string; prs?: string[] } = {}) {
  const repo = 'github.com/acme/app'
  return {
    resourceSpans: [{
      resource: { attributes: [s('codeburn.device_id', 'x'), s('codeburn.attribution_methodology', 'timestamp-window')] },
      scopeSpans: [{ spans: [
        { traceId: trace, spanId: `as-${trace}`, name: 'codeburn.session.attribution', startTimeUnixNano: nano(at), endTimeUnixNano: nano(at + 1000),
          attributes: [s('ai.project', o.project ?? 'app'), s('git.repo', repo), i('git.commit_count', commits.length), arr('git.pr_links', o.prs ?? [])] },
        ...commits.map(c => ({
          traceId: trace, spanId: `ac-${trace}-${c.sha}`, name: 'codeburn.commit', startTimeUnixNano: nano(at), endTimeUnixNano: nano(at),
          attributes: [s('git.repo', repo), s('git.sha', c.sha), b('git.in_main', c.inMain ?? true), b('git.was_reverted', c.reverted ?? false)],
        })),
      ] }],
    }],
  }
}

const sha = (k: number) => k.toString(16).padStart(8, '0')
const trace = (c: string) => c.repeat(32)

describe.each(BACKENDS)('team outcomes (%s)', backend => {
  let t: TestServer
  afterEach(async () => { await t?.cleanup() })

  const range = () => ({ from: dayStr(daysAgo(13)), to: dayStr(Date.now()) })
  const sendAttribution = (cred: string, body: unknown) => post(t.base, '/v1/traces', body, { authorization: `Bearer ${cred}` })

  it('counts a sha once, splits landed from reverted, and holds ratios back under their floor', async () => {
    t = await startServer(backend, { accept_session_detail: true })
    const a = await enrollPerson(t, 'Ann')
    const at = daysAgo(2)
    await send(t, a.cred, [
      span({ id: 'a1', trace: trace('a'), at, cost: 6, attrs: editTurn() }),
      span({ id: 'b1', trace: trace('b'), at, cost: 4, attrs: editTurn(1) }),
    ])
    // Six shas, one of them on both sessions, one reverted, one not in main.
    await sendAttribution(a.cred, attribution(trace('a'), at, [1, 2, 3].map(k => ({ sha: sha(k) })), { prs: ['https://github.com/acme/app/pull/1'] }))
    await sendAttribution(a.cred, attribution(trace('b'), at, [
      { sha: sha(3) }, { sha: sha(4) }, { sha: sha(5), reverted: true }, { sha: sha(6), inMain: false },
    ]))
    const o = await outcomes(t.store, range(), { sessionDetail: true, coaching: false })
    expect(o.current).toMatchObject({
      attributed_sessions: 2, attributed_cost: 10, attributed_people: 1, attributed_weeks: 1,
      commits: 6, in_main: 5, landed: 4, reverted: 1, prs: 1,
      editing_sessions: 2, merged_sessions: 2,
      edit_turns: 2, one_shot_turns: 1,
    })
    expect(o.current.landed_per_active_week).toBe(4)
    // Four landed commits, two edit turns, two sessions, one PR: all under their floors.
    expect(o.current.cost_per_landed_commit).toBeNull()
    expect(o.current.revert_rate).toBeNull()
    expect(o.current.one_shot_rate).toBeNull()
    expect(o.current.session_yield).toBeNull()
    expect(o.current.cost_per_pr).toBeNull()

    // A fifth landed commit crosses the floor.
    await sendAttribution(a.cred, attribution(trace('a'), at, [1, 2, 3, 7].map(k => ({ sha: sha(k) })), { prs: ['https://github.com/acme/app/pull/1'] }))
    const more = await outcomes(t.store, range(), { sessionDetail: true, coaching: false })
    expect(more.current.landed).toBe(5)
    expect(more.current.cost_per_landed_commit).toBe(2)
  })

  it('moves a commit from landed to reverted when it is reverted later', async () => {
    t = await startServer(backend, { accept_session_detail: true })
    const a = await enrollPerson(t, 'Ann')
    const at = daysAgo(1)
    await send(t, a.cred, [span({ id: 'a1', trace: trace('a'), at, attrs: editTurn() })])
    await sendAttribution(a.cred, attribution(trace('a'), at, [{ sha: sha(1) }]))
    expect((await outcomes(t.store, range(), { sessionDetail: true, coaching: false })).current).toMatchObject({ landed: 1, reverted: 0, merged_sessions: 1 })
    await sendAttribution(a.cred, attribution(trace('a'), at, [{ sha: sha(1), reverted: true }]))
    expect((await outcomes(t.store, range(), { sessionDetail: true, coaching: false })).current).toMatchObject({ landed: 0, reverted: 1, in_main: 1, merged_sessions: 0 })
  })

  it('counts active weeks per person and keeps the previous period apart', async () => {
    t = await startServer(backend)
    const a = await enrollPerson(t, 'Ann')
    const bo = await enrollPerson(t, 'Bo')
    await send(t, a.cred, [
      span({ id: 'a1', at: daysAgo(1), cost: 3, category: 'debugging' }),
      span({ id: 'a2', at: daysAgo(1), cost: 1, category: 'feature' }),
      span({ id: 'a3', at: daysAgo(20), cost: 8 }),
    ], 'summary')
    await send(t, bo.cred, [span({ id: 'b1', at: daysAgo(1), cost: 4, category: 'feature' })], 'summary')
    const o = await outcomes(t.store, range(), { sessionDetail: false, coaching: false })
    expect(o.attribution).toBe(false)
    expect(o.current).toMatchObject({ cost: 8, active_people: 2, active_weeks: 2, debugging_cost: 3, attributed_sessions: 0, landed: 0 })
    expect(o.current.debugging_share).toBeCloseTo(3 / 8)
    expect(o.current.landed_per_active_week).toBeNull()
    expect(o.previous).toMatchObject({ cost: 8, active_people: 1, active_weeks: 1 })
    // Every week of the period is listed, and weeks with no usage carry zeros.
    expect(o.weekly.map(w => w.days).reduce((x, y) => x + y, 0)).toBe(14)
    expect(o.weekly.every(w => w.week === weekOf(w.week))).toBe(true)
    expect(o.weekly.reduce((x, w) => x + w.cost, 0)).toBe(8)
    expect(o.by_category.map(c => c.name)).toEqual(['feature', 'debugging'])
  })

  it('rates a reported count over the calls of the tools that report it', async () => {
    t = await startServer(backend)
    const a = await enrollPerson(t, 'Ann')
    const at = daysAgo(1)
    const spans = []
    // 60 Claude calls, 6 of them changed by hand. Codex reports active time but never user_modified.
    for (let k = 0; k < 60; k++) spans.push(span({ id: `c${k}`, at, cost: 0.1, provider: 'claude', attrs: k < 6 ? [b('ai.user_modified', true)] : [] }))
    for (let k = 0; k < 60; k++) spans.push(span({ id: `x${k}`, at, cost: 0.5, provider: 'codex', attrs: [i('ai.active_duration_ms', 60_000), i('ai.tool_wait_ms', 20_000)] }))
    await send(t, a.cred, spans, 'summary')
    const o = await outcomes(t.store, range(), { sessionDetail: false, coaching: false })
    expect(o.current.calls).toBe(120)
    expect(o.current.override_rate).toBeCloseTo(6 / 60)
    // $30 of Codex spend over one hour of generation; Claude's spend is left out.
    expect(o.current.cost_per_active_hour).toBeCloseTo(30)
    expect(o.current.tool_wait_share).toBeCloseTo(0.25)
    // Tool errors are rated over every call, as the insight rules do.
    expect(o.current.tool_error_rate).toBe(0)
  })

  it('keeps hidden projects out of the project rows and honours a team admin scope', async () => {
    t = await startServer(backend, { accept_session_detail: true })
    const a = await enrollPerson(t, 'Ann', 'core')
    const z = await enrollPerson(t, 'Zed', 'other')
    await t.store.setHiddenProjects(a.person.id, ['secret'])
    const at = daysAgo(1)
    await send(t, a.cred, [
      span({ id: 'a1', trace: trace('a'), at, cost: 2, project: 'app' }),
      span({ id: 'a2', trace: trace('c'), at, cost: 5, project: 'secret' }),
    ])
    await send(t, z.cred, [span({ id: 'z1', trace: trace('d'), at, cost: 7, project: 'app' })])
    await sendAttribution(a.cred, attribution(trace('c'), at, [{ sha: sha(1) }], { project: 'secret' }))
    await sendAttribution(z.cred, attribution(trace('d'), at, [{ sha: sha(2) }]))

    const all = await outcomes(t.store, range(), { sessionDetail: true, coaching: false })
    expect(all.by_project.map(p => p.project)).toEqual(['app'])
    expect(all.by_project[0]).toMatchObject({ cost: 9, people: 2, landed: 1 })
    // The hidden project's spend and commit still count in the totals.
    expect(all.current).toMatchObject({ cost: 14, landed: 2 })

    const scoped = await outcomes(t.store, { ...range(), scope: { teams: ['core'], personId: 'nobody' } }, { sessionDetail: true, coaching: false })
    expect(scoped.current).toMatchObject({ cost: 7, active_people: 1, landed: 1 })
    expect(scoped.by_project[0]).toMatchObject({ project: 'app', cost: 2, people: 1, landed: 0 })
  })

  it('credits commits to the project its spend was recorded under when the git name differs', async () => {
    t = await startServer(backend, { accept_session_detail: true })
    const a = await enrollPerson(t, 'Ann')
    const at = daysAgo(1)
    // The folder is `etrack_editor`; the remote, and so the attribution, calls it `etrack1_editor`.
    await send(t, a.cred, [
      span({ id: 'a1', trace: trace('a'), at, cost: 3, project: 'etrack_editor', attrs: editTurn() }),
      span({ id: 'b1', trace: trace('b'), at, cost: 2, project: 'app' }),
    ])
    await sendAttribution(a.cred, attribution(trace('a'), at, [1, 2].map(k => ({ sha: sha(k) })), { project: 'etrack1_editor' }))
    await sendAttribution(a.cred, attribution(trace('b'), at, [{ sha: sha(3) }, { sha: sha(4), inMain: false }], { project: 'app' }))

    const o = await outcomes(t.store, range(), { sessionDetail: true, coaching: false })
    expect(o.by_project.map(p => p.project).sort()).toEqual(['app', 'etrack_editor'])
    expect(o.by_project.find(p => p.project === 'etrack_editor')).toMatchObject({ cost: 3, commits: 2, landed: 2 })
    expect(o.by_project.find(p => p.project === 'app')).toMatchObject({ cost: 2, commits: 2, landed: 1 })

    // Filtering by the project name shown on the Projects page finds its commits too.
    const only = await outcomes(t.store, { ...range(), project: 'etrack_editor' }, { sessionDetail: true, coaching: false })
    expect(only.current).toMatchObject({ commits: 2, landed: 2 })
  })

  it('pools coaching snapshots and serves the endpoint without session detail', async () => {
    t = await startServer(backend, { accept_coaching: true })
    const a = await enrollPerson(t, 'Ann')
    await send(t, a.cred, [span({ id: 'a1', at: daysAgo(1) })], 'summary')
    await t.store.saveCoaching(a.person.id, new Date().toISOString(), JSON.stringify({
      period: { label: '30 days' }, user_turns: 40, corrections: 6, sessions_with_edits: 9, median_time_to_first_edit_ms: 90_000,
      reworked_files: { files_in_3plus_sessions: 2, max_sessions: 4, max_edits: 11 },
    }))
    const v = await viewerClient(t)
    const r = await v.get(`/api/team/outcomes?person=${a.person.id}`)
    expect(r.status).toBe(200)
    expect(r.json.attribution).toBe(false)
    expect(r.json.coaching).toMatchObject({ people: 1, user_turns: 40, corrections: 6, reworked_files: 2, max_sessions_on_one_file: 4, median_time_to_first_edit_ms: 90_000, period_label: '30 days' })
    expect(r.json.coaching.correction_rate).toBeCloseTo(0.15)
    expect(r.json.current.attributed_sessions).toBe(0)
  })
})
