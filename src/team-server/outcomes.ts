import type { Row, Store } from './store.js'
import { addDays, daysBetween, parseLinks, teamClause, WS_PROJECT, WS_PR_LINKS, type Filters } from './rollup.js'
import { loadSnapshots, MIN_CALLS_FOR_ERROR_RULE, MIN_EDIT_TURNS } from './insights.js'

/**
 * Productivity measures that pair spend with what it produced (docs/team/insights-learning-plan.md, "Outcomes").
 * Lines of code are deliberately not used. Every ratio is null below its floor, so a thin sample reads as
 * "not enough data" and never as 0.
 */

/** Cost per landed commit needs this many landed commits. */
export const MIN_LANDED_FOR_COST = 5
/** Revert rate needs this many commits in main. */
export const MIN_MAIN_FOR_REVERT_RATE = 10
/** Cost per PR needs this many PRs. */
export const MIN_PRS_FOR_COST = 3
/** Session yield needs this many attributed sessions that edited. */
export const MIN_SESSIONS_FOR_YIELD = 5
/** Cost per hour of assistant work needs this much reported active time. */
export const MIN_ACTIVE_MS = 10 * 60_000
/** Correction rate needs this many prompts in the coaching snapshot. */
export const MIN_USER_TURNS = 20

const n = (v: unknown) => Number(v ?? 0)
const ratio = (num: number, den: number, minDen = 1): number | null => (den > 0 && den >= minDen ? num / den : null)

/** The Monday (UTC) of the week a day falls in. */
export function weekOf(day: string): string {
  const dow = (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7
  return addDays(day, -dow)
}

/**
 * Per-call counts only some tools report. Override rate and active time use the calls and spend of the tools that
 * reported the count in the period. Tool-error and interrupt rates are over all calls, as in the insight rules, so
 * the two agree wherever they are shown together.
 */
const REPORTED = ['tool_errors', 'interrupted', 'user_modified', 'active_ms', 'tool_wait_ms'] as const
type Reported = (typeof REPORTED)[number]
type ProviderAcc = { calls: number; cost: number } & Record<Reported, number>

interface UsageAcc {
  cost: number
  calls: number
  turns: number
  edit_turns: number
  one_shot_turns: number
  retries: number
  debugging_cost: number
  people: Set<string>
  /** person and week, for active weeks. */
  personWeeks: Set<string>
  providers: Map<string, ProviderAcc>
}

const newUsage = (): UsageAcc => ({
  cost: 0, calls: 0, turns: 0, edit_turns: 0, one_shot_turns: 0, retries: 0, debugging_cost: 0,
  people: new Set(), personWeeks: new Set(), providers: new Map(),
})

function addUsage(a: UsageAcc, r: Row): void {
  const cost = n(r.cost)
  a.cost += cost
  a.calls += n(r.calls)
  a.turns += n(r.turns)
  a.edit_turns += n(r.edit_turns)
  a.one_shot_turns += n(r.one_shot_turns)
  a.retries += n(r.retries)
  if (r.category === 'debugging') a.debugging_cost += cost
  a.people.add(String(r.person_id))
  a.personWeeks.add(`${r.person_id}\u0000${weekOf(String(r.day))}`)
  const key = String(r.provider)
  let p = a.providers.get(key)
  if (!p) { p = { calls: 0, cost: 0, tool_errors: 0, interrupted: 0, user_modified: 0, active_ms: 0, tool_wait_ms: 0 }; a.providers.set(key, p) }
  p.calls += n(r.calls)
  p.cost += cost
  for (const c of REPORTED) p[c] += n(r[c])
}

/** Sum of a reported count, with the calls and cost of the tools that reported it. */
function reported(a: UsageAcc, field: Reported): { value: number; calls: number; cost: number } {
  const out = { value: 0, calls: 0, cost: 0 }
  for (const p of a.providers.values()) {
    if (p[field] <= 0) continue
    out.value += p[field]
    out.calls += p.calls
    out.cost += p.cost
  }
  return out
}

interface WorkAcc {
  sessions: number
  cost: number
  /** Spend of the sessions that carry at least one PR link. */
  pr_cost: number
  prs: Set<string>
  people: Set<string>
  /** sha -> whether any report has it in main, and reverted. A sha seen on two sessions counts once. */
  shas: Map<string, { main: boolean; reverted: boolean }>
  editing_sessions: number
  merged_sessions: number
}

const newWork = (): WorkAcc => ({ sessions: 0, cost: 0, pr_cost: 0, prs: new Set(), people: new Set(), shas: new Map(), editing_sessions: 0, merged_sessions: 0 })

function commitCounts(w: WorkAcc): { commits: number; in_main: number; landed: number; reverted: number } {
  let inMain = 0
  let reverted = 0
  for (const c of w.shas.values()) {
    if (!c.main) continue
    inMain++
    if (c.reverted) reverted++
  }
  return { commits: w.shas.size, in_main: inMain, landed: inMain - reverted, reverted }
}

function usageTotals(a: UsageAcc) {
  const errors = reported(a, 'tool_errors')
  const interrupts = reported(a, 'interrupted')
  const modified = reported(a, 'user_modified')
  const active = reported(a, 'active_ms')
  const wait = reported(a, 'tool_wait_ms')
  return {
    cost: a.cost, calls: a.calls, active_people: a.people.size, active_weeks: a.personWeeks.size,
    turns: a.turns, edit_turns: a.edit_turns, one_shot_turns: a.one_shot_turns, retries: a.retries,
    tool_errors: errors.value, interrupted: interrupts.value, user_modified: modified.value,
    active_ms: active.value, tool_wait_ms: wait.value,
    one_shot_rate: ratio(a.one_shot_turns, a.edit_turns, MIN_EDIT_TURNS),
    retries_per_edit: ratio(a.retries, a.edit_turns, MIN_EDIT_TURNS),
    tool_error_rate: ratio(errors.value, a.calls, MIN_CALLS_FOR_ERROR_RULE),
    interrupt_rate: ratio(interrupts.value, a.calls, MIN_CALLS_FOR_ERROR_RULE),
    override_rate: ratio(modified.value, modified.calls, MIN_CALLS_FOR_ERROR_RULE),
    /** Spend of the tools that report active time, per hour the assistant spent generating. */
    cost_per_active_hour: active.value >= MIN_ACTIVE_MS ? active.cost / (active.value / 3_600_000) : null,
    tool_wait_share: ratio(wait.value, wait.value + active.value),
    debugging_cost: a.debugging_cost,
    debugging_share: ratio(a.debugging_cost, a.cost),
  }
}

function workTotals(w: WorkAcc, attributedWeeks: number) {
  const c = commitCounts(w)
  return {
    attributed_people: w.people.size, attributed_weeks: attributedWeeks, attributed_sessions: w.sessions, attributed_cost: w.cost,
    ...c, prs: w.prs.size, editing_sessions: w.editing_sessions, merged_sessions: w.merged_sessions,
    landed_per_active_week: ratio(c.landed, attributedWeeks),
    revert_rate: ratio(c.reverted, c.in_main, MIN_MAIN_FOR_REVERT_RATE),
    cost_per_landed_commit: ratio(w.cost, c.landed, MIN_LANDED_FOR_COST),
    cost_per_pr: ratio(w.pr_cost, w.prs.size, MIN_PRS_FOR_COST),
    session_yield: ratio(w.merged_sessions, w.editing_sessions, MIN_SESSIONS_FOR_YIELD),
  }
}

function usageScope(f: Filters): { sql: string; params: unknown[] } {
  let sql = ''
  const params: unknown[] = []
  if (f.person) { sql += ' AND du.person_id = ?'; params.push(f.person) }
  { const t = teamClause(f); sql += t.sql; params.push(...t.params) }
  if (f.project) { sql += ' AND du.project = ?'; params.push(f.project) }
  return { sql, params }
}

function workScope(f: Filters, from: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [from, addDays(f.to, 1)]
  let sql = 'ws.started >= ? AND ws.started < ?'
  if (f.person) { sql += ' AND ws.person_id = ?'; params.push(f.person) }
  { const t = teamClause(f); sql += t.sql; params.push(...t.params) }
  if (f.project) { sql += ` AND ${WS_PROJECT} = ?`; params.push(f.project) }
  return { sql, params }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/** The latest coaching snapshots in scope, pooled. They cover the client's own period, not the filter's. */
async function coachingTotals(store: Store, f: Filters) {
  const snaps = [...(await loadSnapshots(store, f)).values()]
  if (!snaps.length) return null
  let userTurns = 0
  let corrections = 0
  let sessionsWithEdits = 0
  let reworked = 0
  const firstEdits: number[] = []
  for (const { snap } of snaps) {
    userTurns += snap.user_turns
    corrections += snap.corrections
    sessionsWithEdits += snap.sessions_with_edits
    reworked += snap.reworked_files.files_in_3plus_sessions
    if (snap.median_time_to_first_edit_ms !== null) firstEdits.push(snap.median_time_to_first_edit_ms)
  }
  const only = snaps.length === 1 ? snaps[0]! : null
  return {
    people: snaps.length,
    captured_at: snaps.map(s => s.at).sort().at(-1) ?? null,
    period_label: only?.snap.period.label ?? null,
    user_turns: userTurns, corrections, sessions_with_edits: sessionsWithEdits,
    correction_rate: ratio(corrections, userTurns, MIN_USER_TURNS),
    reworked_files: reworked,
    max_sessions_on_one_file: only?.snap.reworked_files.max_sessions ?? null,
    median_time_to_first_edit_ms: firstEdits.length ? median(firstEdits) : null,
  }
}

export async function outcomes(store: Store, f: Filters, opts: { sessionDetail: boolean; coaching: boolean }) {
  const len = daysBetween(f.from, f.to).length
  const prevFrom = addDays(f.from, -len)
  const us = usageScope(f)
  const ws = workScope(f, prevFrom)
  const none: Row[] = []
  const [usageRows, sessionRows, commitRows, editRows, coaching] = await Promise.all([
    store.all(
      `SELECT du.person_id AS person_id, du.day AS day, du.provider AS provider, du.project AS project, du.category AS category,
         SUM(du.cost_usd) AS cost, SUM(du.calls) AS calls, SUM(du.turns) AS turns, SUM(du.edit_turns) AS edit_turns,
         SUM(du.one_shot_turns) AS one_shot_turns, SUM(du.retries) AS retries, SUM(du.tool_errors) AS tool_errors,
         SUM(du.interrupted) AS interrupted, SUM(du.user_modified) AS user_modified, SUM(du.active_ms) AS active_ms,
         SUM(du.tool_wait_ms) AS tool_wait_ms
       FROM daily_usage du JOIN people p ON p.id = du.person_id WHERE du.day >= ? AND du.day <= ?${us.sql}
       GROUP BY du.person_id, du.day, du.provider, du.project, du.category`, [prevFrom, f.to, ...us.params]),
    opts.sessionDetail
      ? store.all(`SELECT ws.person_id AS person_id, ws.trace_id AS trace_id, ${WS_PROJECT} AS project, ${WS_PR_LINKS} AS pr_links,
            ws.started AS started, COALESCE(s.cost, 0) AS cost
          FROM work_sessions ws JOIN people p ON p.id = ws.person_id
          LEFT JOIN sessions s ON s.person_id = ws.person_id AND s.trace_id = ws.trace_id WHERE ${ws.sql}`, ws.params)
      : none,
    opts.sessionDetail
      ? store.all(`SELECT ws.person_id AS person_id, ws.trace_id AS trace_id, wc.sha AS sha, wc.in_main AS in_main, wc.was_reverted AS was_reverted
          FROM work_commits wc JOIN work_sessions ws ON ws.person_id = wc.person_id AND ws.trace_id = wc.trace_id
          JOIN people p ON p.id = ws.person_id WHERE ${ws.sql}`, ws.params)
      : none,
    opts.sessionDetail
      ? store.all(`SELECT ws.person_id AS person_id, ws.trace_id AS trace_id, SUM(sp.turn_start * sp.turn_has_edits) AS edit_turns
          FROM spans sp JOIN work_sessions ws ON ws.person_id = sp.person_id AND ws.trace_id = sp.trace_id
          JOIN people p ON p.id = ws.person_id WHERE sp.detail_level = 'sessions' AND ${ws.sql}
          GROUP BY ws.person_id, ws.trace_id`, ws.params)
      : none,
    opts.coaching ? coachingTotals(store, f) : null,
  ])

  // ---- usage: current and previous period, weeks, projects, categories ----
  const cur = newUsage()
  const prev = newUsage()
  const weekUsage = new Map<string, UsageAcc>()
  const projectUsage = new Map<string, UsageAcc>()
  const categories = new Map<string, { cost: number; edit_turns: number; one_shot_turns: number }>()
  for (const r of usageRows) {
    const day = String(r.day)
    if (day < f.from) { addUsage(prev, r); continue }
    addUsage(cur, r)
    const week = weekOf(day)
    if (!weekUsage.has(week)) weekUsage.set(week, newUsage())
    addUsage(weekUsage.get(week)!, r)
    const project = String(r.project)
    if (!projectUsage.has(project)) projectUsage.set(project, newUsage())
    addUsage(projectUsage.get(project)!, r)
    const cat = categories.get(String(r.category)) ?? { cost: 0, edit_turns: 0, one_shot_turns: 0 }
    cat.cost += n(r.cost)
    cat.edit_turns += n(r.edit_turns)
    cat.one_shot_turns += n(r.one_shot_turns)
    categories.set(String(r.category), cat)
  }

  // ---- git attribution ----
  const sessionKey = (r: Row) => `${r.person_id}\u0000${r.trace_id}`
  const edited = new Set(editRows.filter(r => n(r.edit_turns) >= 1).map(sessionKey))
  const merged = new Set(commitRows.filter(r => n(r.in_main) === 1 && n(r.was_reverted) === 0).map(sessionKey))
  const commitsBySession = new Map<string, Row[]>()
  for (const r of commitRows) {
    const k = sessionKey(r)
    if (!commitsBySession.has(k)) commitsBySession.set(k, [])
    commitsBySession.get(k)!.push(r)
  }
  const curWork = newWork()
  const prevWork = newWork()
  const weekWork = new Map<string, WorkAcc>()
  const projectWork = new Map<string, WorkAcc>()
  /** Everyone who sent attribution in either period: the people whose weeks can show landed work. */
  const attributing = new Set<string>()
  const addWork = (w: WorkAcc, r: Row) => {
    const k = sessionKey(r)
    const cost = n(r.cost)
    w.sessions++
    w.cost += cost
    w.people.add(String(r.person_id))
    const links = parseLinks(r.pr_links)
    if (links.length) w.pr_cost += cost
    for (const url of links) w.prs.add(url)
    for (const c of commitsBySession.get(k) ?? []) {
      const sha = String(c.sha)
      const seen = w.shas.get(sha) ?? { main: false, reverted: false }
      seen.main ||= n(c.in_main) === 1
      seen.reverted ||= n(c.was_reverted) === 1
      w.shas.set(sha, seen)
    }
    if (edited.has(k)) {
      w.editing_sessions++
      if (merged.has(k)) w.merged_sessions++
    }
  }
  for (const r of sessionRows) {
    attributing.add(String(r.person_id))
    const day = String(r.started).slice(0, 10)
    if (day < f.from) { addWork(prevWork, r); continue }
    addWork(curWork, r)
    const week = weekOf(day)
    if (!weekWork.has(week)) weekWork.set(week, newWork())
    addWork(weekWork.get(week)!, r)
    const project = String(r.project)
    if (!projectWork.has(project)) projectWork.set(project, newWork())
    addWork(projectWork.get(project)!, r)
  }
  const attributedWeeks = (a: UsageAcc) => [...a.personWeeks].filter(k => attributing.has(k.split('\u0000')[0]!)).length
  const totals = (a: UsageAcc, w: WorkAcc) => ({ ...usageTotals(a), ...workTotals(w, attributedWeeks(a)) })

  // ---- weeks of the period, oldest first; the first and last can be partial ----
  const days = daysBetween(f.from, f.to)
  const daysInWeek = new Map<string, number>()
  for (const d of days) daysInWeek.set(weekOf(d), (daysInWeek.get(weekOf(d)) ?? 0) + 1)
  const weekly = [...daysInWeek.entries()].map(([week, dayCount]) => {
    const t = totals(weekUsage.get(week) ?? newUsage(), weekWork.get(week) ?? newWork())
    return {
      week, days: dayCount, cost: t.cost, active_people: t.active_people, edit_turns: t.edit_turns, one_shot_turns: t.one_shot_turns,
      one_shot_rate: t.one_shot_rate, debugging_share: t.debugging_share, commits: t.commits, in_main: t.in_main, landed: t.landed,
      reverted: t.reverted, prs: t.prs, attributed_cost: t.attributed_cost,
    }
  })

  // ---- projects: a hidden project reads as 'unknown' and gets no row ----
  const byProject = [...new Set([...projectUsage.keys(), ...projectWork.keys()])]
    .filter(project => project !== 'unknown')
    .map(project => {
      const t = totals(projectUsage.get(project) ?? newUsage(), projectWork.get(project) ?? newWork())
      return {
        project, cost: t.cost, people: t.active_people, edit_turns: t.edit_turns, one_shot_rate: t.one_shot_rate, retries_per_edit: t.retries_per_edit,
        tool_error_rate: t.tool_error_rate, debugging_share: t.debugging_share, attributed_sessions: t.attributed_sessions,
        attributed_cost: t.attributed_cost, commits: t.commits, in_main: t.in_main, landed: t.landed, reverted: t.reverted, prs: t.prs,
        cost_per_landed_commit: t.cost_per_landed_commit, session_yield: t.session_yield,
      }
    })
    .sort((a, b) => b.cost - a.cost || a.project.localeCompare(b.project))

  const byCategory = [...categories.entries()]
    .map(([name, c]) => ({ name, cost: c.cost, share: ratio(c.cost, cur.cost), edit_turns: c.edit_turns, one_shot_rate: ratio(c.one_shot_turns, c.edit_turns, MIN_EDIT_TURNS) }))
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name))

  return {
    /** False when the server stores no session detail, so there is no git attribution to report. */
    attribution: opts.sessionDetail,
    coaching_enabled: opts.coaching,
    period: { from: f.from, to: f.to },
    previous_period: { from: prevFrom, to: addDays(f.from, -1) },
    current: totals(cur, curWork),
    previous: totals(prev, prevWork),
    weekly,
    by_project: byProject,
    by_category: byCategory,
    coaching,
  }
}
