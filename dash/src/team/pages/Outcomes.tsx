import { useQuery } from '@tanstack/react-query'

import { MetricCard } from '@/components/MetricCard'
import { fmtNum, label, usd } from '@/lib/utils'
import { getOutcomes, type Filters, type OutcomeCoaching, type OutcomesData, type OutcomeTotals } from '../lib/api'
import { Empty, ErrorNote, Loading, Note, TablePanel } from '../ui'
import type { CsvValue } from '../lib/csv'

const NONE = '-'
const pct = (r: number | null | undefined) => (r == null ? NONE : `${Math.round(r * 100)}%`)
const pct1 = (r: number | null | undefined) => (r == null ? NONE : `${(r * 100).toFixed(1)}%`)
const money = (v: number | null | undefined) => (v == null ? NONE : usd(v))
const dec = (v: number | null | undefined, digits = 1) => (v == null ? NONE : v.toFixed(digits))
const count = (v: number | null | undefined) => (v == null ? NONE : fmtNum(v))
const people = (v: number) => (v === 1 ? '1 person' : `${fmtNum(v)} people`)

export function duration(ms: number | null | undefined): string {
  if (ms == null) return NONE
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)} h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`
  return `${Math.round(ms / 1000)} s`
}

type Measure = {
  group: string
  name: string
  /** Formatted value for a period. */
  value: (t: OutcomeTotals) => string
  /** Raw value for the CSV. */
  raw: (t: OutcomeTotals) => CsvValue
  /** What the figure is made of, or what it still needs. */
  basis: (t: OutcomeTotals) => string
}

const OUTPUT = 'Output'
const EFFICIENCY = 'Efficiency'
const DRIVING = 'Working with the assistant'
const ACTIVITY = 'Activity'
/** Efficiency measures that, like every output measure, exist only with git attribution. */
const GIT_ONLY = new Set(['Cost per landed commit', 'Cost per pull request'])

/** Every measure the server computes, in display order. Output and efficiency need git attribution. */
export const MEASURES: Measure[] = [
  { group: OUTPUT, name: 'Landed commits', value: (t) => count(t.landed), raw: (t) => t.landed, basis: (t) => `in main and not reverted, from ${fmtNum(t.attributed_sessions)} attributed sessions` },
  { group: OUTPUT, name: 'Landed commits per active week', value: (t) => dec(t.landed_per_active_week), raw: (t) => t.landed_per_active_week, basis: (t) => `${fmtNum(t.attributed_weeks)} active weeks of ${people(t.attributed_people)} sending attribution` },
  { group: OUTPUT, name: 'Commits made', value: (t) => count(t.commits), raw: (t) => t.commits, basis: (t) => `${fmtNum(t.in_main)} reached main` },
  { group: OUTPUT, name: 'Reverted commits', value: (t) => count(t.reverted), raw: (t) => t.reverted, basis: () => 'reached main, then reverted' },
  { group: OUTPUT, name: 'Revert rate', value: (t) => pct1(t.revert_rate), raw: (t) => t.revert_rate, basis: (t) => `${fmtNum(t.reverted)} of ${fmtNum(t.in_main)} commits in main (needs 10)` },
  { group: OUTPUT, name: 'Pull requests worked on', value: (t) => count(t.prs), raw: (t) => t.prs, basis: () => 'distinct PR links on attributed sessions' },
  { group: OUTPUT, name: 'Session yield', value: (t) => pct(t.session_yield), raw: (t) => t.session_yield, basis: (t) => `${fmtNum(t.merged_sessions)} of ${fmtNum(t.editing_sessions)} editing sessions landed a commit (needs 5)` },
  { group: EFFICIENCY, name: 'Cost per landed commit', value: (t) => money(t.cost_per_landed_commit), raw: (t) => t.cost_per_landed_commit, basis: (t) => `${usd(t.attributed_cost)} of attributed session spend (needs 5 landed commits)` },
  { group: EFFICIENCY, name: 'Cost per pull request', value: (t) => money(t.cost_per_pr), raw: (t) => t.cost_per_pr, basis: () => 'spend of sessions with a PR link (needs 3 PRs)' },
  { group: EFFICIENCY, name: 'Cost per hour of assistant work', value: (t) => money(t.cost_per_active_hour), raw: (t) => t.cost_per_active_hour, basis: (t) => `${duration(t.active_ms)} generating, on tools that report it` },
  { group: EFFICIENCY, name: 'Time waiting on tools', value: (t) => pct(t.tool_wait_share), raw: (t) => t.tool_wait_share, basis: (t) => `${duration(t.tool_wait_ms)} of tool calls, on tools that report it` },
  { group: EFFICIENCY, name: 'Debugging share of spend', value: (t) => pct(t.debugging_share), raw: (t) => t.debugging_share, basis: (t) => `${usd(t.debugging_cost)} of ${usd(t.cost)}` },
  { group: DRIVING, name: 'One-shot edits', value: (t) => pct(t.one_shot_rate), raw: (t) => t.one_shot_rate, basis: (t) => `${fmtNum(t.one_shot_turns)} of ${fmtNum(t.edit_turns)} edit prompts needed no retry (needs 10)` },
  { group: DRIVING, name: 'Retries per edit prompt', value: (t) => dec(t.retries_per_edit, 2), raw: (t) => t.retries_per_edit, basis: (t) => `${fmtNum(t.retries)} retries` },
  { group: DRIVING, name: 'Tool-error rate', value: (t) => pct1(t.tool_error_rate), raw: (t) => t.tool_error_rate, basis: (t) => `${fmtNum(t.tool_errors)} failed tool results over ${fmtNum(t.calls)} calls (needs 50)` },
  { group: DRIVING, name: 'Interrupt rate', value: (t) => pct1(t.interrupt_rate), raw: (t) => t.interrupt_rate, basis: (t) => `${fmtNum(t.interrupted)} calls stopped by the person` },
  { group: DRIVING, name: 'Override rate', value: (t) => pct1(t.override_rate), raw: (t) => t.override_rate, basis: (t) => `${fmtNum(t.user_modified)} proposed edits changed by hand, on tools that report it (needs 50 calls)` },
  { group: ACTIVITY, name: 'Spend', value: (t) => usd(t.cost), raw: (t) => t.cost, basis: (t) => `${fmtNum(t.calls)} calls` },
  { group: ACTIVITY, name: 'Prompts', value: (t) => count(t.turns), raw: (t) => t.turns, basis: (t) => `${fmtNum(t.edit_turns)} led to edits` },
  { group: ACTIVITY, name: 'Active weeks', value: (t) => count(t.active_weeks), raw: (t) => t.active_weeks, basis: (t) => `person-weeks with any usage, ${people(t.active_people)}` },
]

function coachingRows(c: OutcomeCoaching): Array<{ name: string; value: string; raw: CsvValue; basis: string }> {
  const who = c.people === 1 ? 'latest snapshot' : `latest snapshots of ${fmtNum(c.people)} people`
  const when = [c.period_label, c.captured_at ? `sent ${c.captured_at}` : null].filter(Boolean).join(', ')
  return [
    { name: 'Correction rate', value: pct(c.correction_rate), raw: c.correction_rate, basis: `${fmtNum(c.corrections)} of ${fmtNum(c.user_turns)} prompts told the assistant it got something wrong (needs 20)` },
    { name: 'Reworked files', value: fmtNum(c.reworked_files), raw: c.reworked_files, basis: `files edited in 3 or more sessions${c.max_sessions_on_one_file ? `, the most in ${fmtNum(c.max_sessions_on_one_file)}` : ''}` },
    { name: 'Time to first edit', value: duration(c.median_time_to_first_edit_ms), raw: c.median_time_to_first_edit_ms, basis: `median over ${fmtNum(c.sessions_with_edits)} sessions that edited` },
  ].map((r) => ({ ...r, basis: `${r.basis}; ${who}${when ? ` (${when})` : ''}` }))
}

const was = (v: string) => (v === NONE ? undefined : `was ${v} the period before`)

function Headline({ d }: { d: OutcomesData }) {
  const t = d.current
  const p = d.previous
  const c = d.coaching
  const needsAttribution = !d.attribution ? 'needs session detail on the server' : t.attributed_sessions === 0 ? 'no git attribution sent yet' : undefined
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <MetricCard
        label="Landed commits / active week"
        value={dec(t.landed_per_active_week)}
        sub={needsAttribution ?? [`${fmtNum(t.landed)} landed`, was(dec(p.landed_per_active_week))].filter(Boolean).join(', ')}
        accent
      />
      <MetricCard
        label="Cost per landed commit"
        value={money(t.cost_per_landed_commit)}
        sub={needsAttribution ?? (t.cost_per_landed_commit == null ? `needs 5 landed commits, has ${fmtNum(t.landed)}` : (was(money(p.cost_per_landed_commit)) ?? `${usd(t.attributed_cost)} of attributed session spend`))}
      />
      <MetricCard
        label="One-shot edits"
        value={pct(t.one_shot_rate)}
        sub={t.one_shot_rate == null ? `needs 10 edit prompts, has ${fmtNum(t.edit_turns)}` : (was(pct(p.one_shot_rate)) ?? `${fmtNum(t.one_shot_turns)} of ${fmtNum(t.edit_turns)} edit prompts`)}
      />
      <MetricCard
        label="Corrections"
        value={pct(c?.correction_rate)}
        sub={!d.coaching_enabled ? 'coaching data is off on this server' : !c ? 'no coaching snapshot sent yet' : `${fmtNum(c.reworked_files)} files reworked in 3+ sessions`}
      />
      <MetricCard
        label="Debugging share of spend"
        value={pct(t.debugging_share)}
        sub={was(pct(p.debugging_share)) ?? (t.cost ? `${usd(t.debugging_cost)} of ${usd(t.cost)}` : undefined)}
      />
    </div>
  )
}

/**
 * The productivity measures for whatever the filters select: a team, a project or one person.
 * `personal` drops the per-person wording and returns nothing while there is nothing to show.
 */
export function OutcomesView({ filters, personal }: { filters: Filters; personal?: boolean }) {
  const q = useQuery({ queryKey: ['outcomes', filters], queryFn: () => getOutcomes(filters) })
  if (q.isLoading) return <Loading />
  if (q.error) return <ErrorNote error={q.error} />
  const d = q.data!
  const t = d.current
  const p = d.previous
  if (t.cost === 0 && t.attributed_sessions === 0 && !d.coaching) return personal ? null : <Empty />
  const measures = MEASURES.filter((m) => d.attribution || (m.group !== OUTPUT && !GIT_ONLY.has(m.name)))
  const coaching = d.coaching ? coachingRows(d.coaching) : []
  const prevLabel = d.previous_period ? `${d.previous_period.from} to ${d.previous_period.to}` : 'Previous period'
  const who = personal ? 'this person' : 'the people selected'
  return (
    <div className="flex flex-col gap-4">
      <Headline d={d} />
      {!d.attribution ? (
        <Note>
          Landed work and cost per commit need git attribution. Turn on <code>accept_session_detail</code> on the server, then
          clients send it with <code>codeburn sync push --attribution</code>.
        </Note>
      ) : t.attributed_sessions === 0 && p.attributed_sessions === 0 ? (
        <Note>
          No git attribution for {who} in this period. Clients send it with <code>codeburn sync push --attribution</code> at the
          sessions detail level.
        </Note>
      ) : (
        <Note>
          {personal ? null : `Landed work covers ${fmtNum(t.attributed_people)} of ${people(t.active_people)} active in the period: the ones who send git attribution. `}
          Sessions are matched to commits by time window, so the landed-work figures are estimates.
        </Note>
      )}
      <TablePanel
        title="All measures"
        filename={personal ? 'person-outcomes.csv' : 'team-outcomes.csv'}
        columns={[
          { key: 'group', label: 'Kind' },
          { key: 'name', label: 'Measure' },
          { key: 'basis', label: 'Made of' },
          { key: 'cur', label: 'This period', num: true },
          { key: 'prev', label: 'Period before', num: true },
        ]}
        rows={[
          ...measures.map((m) => ({
            group: <span className="text-tertiary-foreground">{m.group}</span>,
            name: m.name,
            cur: m.value(t),
            prev: <span className="text-tertiary-foreground">{m.value(p)}</span>,
            basis: <span className="text-xs text-tertiary-foreground">{m.basis(t)}</span>,
          })),
          ...coaching.map((r) => ({
            group: <span className="text-tertiary-foreground">Quality</span>,
            name: r.name,
            cur: r.value,
            prev: <span className="text-tertiary-foreground">{NONE}</span>,
            basis: <span className="text-xs text-tertiary-foreground">{r.basis}</span>,
          })),
        ]}
        csvHeaders={['Kind', 'Measure', 'This period', `Period before (${prevLabel})`, 'Made of']}
        csv={[
          ...measures.map((m): CsvValue[] => [m.group, m.name, m.raw(t), m.raw(p), m.basis(t)]),
          ...coaching.map((r): CsvValue[] => ['Quality', r.name, r.raw, null, r.basis]),
        ]}
      />
      <Note>
        A dash means not enough data yet, not zero. The period before is {prevLabel}. Read the measures together: more landed
        commits with a higher revert rate, or a lower cost per commit with fewer one-shot edits, is not an improvement.
      </Note>
      {d.weekly.length > 1 ? (
        <TablePanel
          title="Week by week"
          filename={personal ? 'person-outcomes-weekly.csv' : 'team-outcomes-weekly.csv'}
          columns={[
            { key: 'week', label: 'Week of' },
            { key: 'cost', label: 'Spend', num: true },
            ...(personal ? [] : [{ key: 'people', label: 'Active people', num: true }]),
            { key: 'oneShot', label: 'One-shot', num: true },
            { key: 'debugging', label: 'Debugging', num: true },
            ...(d.attribution
              ? [
                  { key: 'landed', label: 'Landed commits', num: true },
                  { key: 'reverted', label: 'Reverted', num: true },
                  { key: 'prs', label: 'PRs', num: true },
                ]
              : []),
          ]}
          rows={d.weekly.map((w) => ({
            week: (
              <>
                {w.week}
                {w.days < 7 ? <span className="ml-2 text-xs text-tertiary-foreground">{w.days} of 7 days</span> : null}
              </>
            ),
            cost: usd(w.cost),
            people: fmtNum(w.active_people),
            oneShot: w.one_shot_rate == null ? (w.edit_turns ? `${w.one_shot_turns}/${w.edit_turns}` : NONE) : pct(w.one_shot_rate),
            debugging: pct(w.debugging_share),
            landed: fmtNum(w.landed),
            reverted: fmtNum(w.reverted),
            prs: fmtNum(w.prs),
          }))}
          csvHeaders={['Week of', 'Days in period', 'Cost USD', 'Active people', 'Edit prompts', 'One-shot prompts', 'One-shot rate', 'Debugging share', 'Commits', 'In main', 'Landed', 'Reverted', 'PRs', 'Attributed session cost USD']}
          csv={d.weekly.map((w) => [w.week, w.days, w.cost, w.active_people, w.edit_turns, w.one_shot_turns, w.one_shot_rate, w.debugging_share, w.commits, w.in_main, w.landed, w.reverted, w.prs, w.attributed_cost])}
        />
      ) : null}
      {d.by_project.length ? (
        <TablePanel
          title={personal ? 'Their projects' : 'By project'}
          filename={personal ? 'person-outcomes-projects.csv' : 'team-outcomes-projects.csv'}
          columns={[
            { key: 'project', label: 'Project' },
            { key: 'cost', label: 'Spend', num: true },
            ...(personal ? [] : [{ key: 'people', label: 'People', num: true }]),
            { key: 'oneShot', label: 'One-shot', num: true },
            { key: 'errors', label: 'Tool errors', num: true },
            { key: 'debugging', label: 'Debugging', num: true },
            ...(d.attribution
              ? [
                  { key: 'landed', label: 'Landed commits', num: true },
                  { key: 'reverted', label: 'Reverted', num: true },
                  { key: 'prs', label: 'PRs', num: true },
                  { key: 'perCommit', label: 'Per landed commit', num: true },
                  { key: 'yield', label: 'Session yield', num: true },
                ]
              : []),
          ]}
          rows={d.by_project.map((r) => ({
            project: r.project,
            cost: usd(r.cost),
            people: fmtNum(r.people),
            oneShot: pct(r.one_shot_rate),
            errors: pct1(r.tool_error_rate),
            debugging: pct(r.debugging_share),
            landed: fmtNum(r.landed),
            reverted: fmtNum(r.reverted),
            prs: fmtNum(r.prs),
            perCommit: money(r.cost_per_landed_commit),
            yield: pct(r.session_yield),
          }))}
          csvHeaders={['Project', 'Cost USD', 'People', 'Edit prompts', 'One-shot rate', 'Retries per edit', 'Tool-error rate', 'Debugging share', 'Attributed sessions', 'Attributed session cost USD', 'Commits', 'In main', 'Landed', 'Reverted', 'PRs', 'Cost per landed commit USD', 'Session yield']}
          csv={d.by_project.map((r) => [r.project, r.cost, r.people, r.edit_turns, r.one_shot_rate, r.retries_per_edit, r.tool_error_rate, r.debugging_share, r.attributed_sessions, r.attributed_cost, r.commits, r.in_main, r.landed, r.reverted, r.prs, r.cost_per_landed_commit, r.session_yield])}
        />
      ) : null}
      {d.by_category.length ? (
        <TablePanel
          title="Work mix"
          filename={personal ? 'person-outcomes-work-mix.csv' : 'team-outcomes-work-mix.csv'}
          columns={[
            { key: 'name', label: 'Kind of work' },
            { key: 'cost', label: 'Spend', num: true },
            { key: 'share', label: 'Share of spend', num: true },
            { key: 'edits', label: 'Edit prompts', num: true },
            { key: 'oneShot', label: 'One-shot', num: true },
          ]}
          rows={d.by_category.map((c) => ({ name: label(c.name), cost: usd(c.cost), share: pct(c.share), edits: fmtNum(c.edit_turns), oneShot: pct(c.one_shot_rate) }))}
          csv={d.by_category.map((c) => [c.name, c.cost, c.share, c.edit_turns, c.one_shot_rate])}
        />
      ) : null}
      <Note>
        What these figures can&apos;t see: a commit count ignores size, so ten small commits outscore one large one. A pull
        request&apos;s merge state and review time are not known, only that a session worked on it. Commits made outside an
        assistant session don&apos;t appear, so this measures work done with the assistant, not everything someone produced.
        Hidden projects count in the totals but get no project row.
      </Note>
    </div>
  )
}

export function Outcomes({ filters }: { filters: Filters }) {
  return <OutcomesView filters={filters} />
}
