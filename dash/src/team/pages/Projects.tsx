import { useQuery } from '@tanstack/react-query'

import { MetricCard } from '@/components/MetricCard'
import { BarList } from '@/components/BarList'
import { fmtNum, fmtTokens, label, usd } from '@/lib/utils'
import { getOutcomes, getProject, getProjects, type Breakdown, type Filters } from '../lib/api'
import { DailyChart } from '../DailyChart'
import { Button, Empty, ErrorNote, Loading, Note, Panel, TablePanel } from '../ui'
import { InsightCard } from './Insights'
import { Tools } from './Tools'

const pct = (r: number | null | undefined) => (r == null ? '-' : `${Math.round(r * 100)}%`)

export function Projects({ filters, onOpen }: { filters: Filters; onOpen?: (project: string) => void }) {
  const q = useQuery({ queryKey: ['projects', filters], queryFn: () => getProjects(filters) })
  // Outcome columns are an extra: the table still shows when they can't be loaded.
  const o = useQuery({ queryKey: ['outcomes', filters], queryFn: () => getOutcomes(filters) })
  if (q.isLoading) return <Loading />
  if (q.error) return <ErrorNote error={q.error} />
  const rows = [...q.data!].sort((a, b) => b.cost - a.cost)
  if (!rows.length) return <Empty />
  const outcome = new Map((o.data?.by_project ?? []).map((p) => [p.project, p]))
  const git = o.data?.attribution ?? false
  return (
    <div className="flex flex-col gap-4">
      <TablePanel
        title="Projects"
        filename="team-projects.csv"
        columns={[
          { key: 'project', label: 'Project' },
          { key: 'cost', label: 'Cost', num: true },
          { key: 'tokens', label: 'Tokens', num: true },
          { key: 'calls', label: 'Calls', num: true },
          { key: 'people', label: 'People', num: true },
          { key: 'oneShot', label: 'One-shot', num: true },
          { key: 'debugging', label: 'Debugging', num: true },
          ...(git
            ? [
                { key: 'landed', label: 'Landed commits', num: true },
                { key: 'perCommit', label: 'Per landed commit', num: true },
              ]
            : []),
          { key: 'top', label: 'Top person' },
        ]}
        rows={rows.map((p) => {
          const x = outcome.get(p.project)
          return {
            project: onOpen ? (
              <a className="text-primary hover:underline" href={`#/projects/${encodeURIComponent(p.project)}`} onClick={() => onOpen(p.project)}>
                {p.project}
              </a>
            ) : p.project,
            cost: usd(p.cost),
            tokens: fmtTokens(p.tokens),
            calls: fmtNum(p.calls),
            people: fmtNum(p.people),
            oneShot: pct(x?.one_shot_rate),
            debugging: pct(x?.debugging_share),
            landed: x ? fmtNum(x.landed) : '-',
            perCommit: x?.cost_per_landed_commit == null ? '-' : usd(x.cost_per_landed_commit),
            top: p.top_person ?? '-',
          }
        })}
        csvHeaders={['Project', 'Cost USD', 'Tokens', 'Calls', 'People', 'Top person', 'One-shot rate', 'Debugging share', 'Landed commits', 'Cost per landed commit USD']}
        csv={rows.map((p) => {
          const x = outcome.get(p.project)
          return [p.project, p.cost, p.tokens, p.calls, p.people, p.top_person, x?.one_shot_rate, x?.debugging_share, x?.landed, x?.cost_per_landed_commit]
        })}
      />
      <Note>
        A dash means not enough data yet: one-shot needs 10 edit prompts, cost per landed commit needs 5 landed commits. The
        Outcomes page has the full set per project.
      </Note>
    </div>
  )
}

function Split({ title, items, useLabel }: { title: string; items: Breakdown[]; useLabel?: boolean }) {
  const sorted = [...items].sort((a, b) => b.cost - a.cost).slice(0, 10)
  return (
    <Panel title={title}>
      <BarList
        items={sorted.map((i) => ({ name: useLabel ? label(i.name) : i.name, value: i.cost, display: usd(i.cost) }))}
        total={sorted.reduce((s, i) => s + i.cost, 0)}
      />
    </Panel>
  )
}

const mins = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)

/** One project in depth: spend, models, people, skills and MCPs, insights and (with session detail) its sessions. */
export function ProjectDetail({ name, filters, onBack }: { name: string; filters: Filters; onBack: () => void }) {
  const q = useQuery({ queryKey: ['project', name, filters], queryFn: () => getProject(name, filters) })
  const back = (
    <div>
      <Button onClick={onBack}>Back to projects</Button>
    </div>
  )
  if (q.isLoading) return <div className="flex flex-col gap-4 pt-2">{back}<Loading /></div>
  if (q.error) return <div className="flex flex-col gap-4 pt-2">{back}<ErrorNote error={q.error} /></div>
  const d = q.data!
  const t = d.totals
  const tokens = t.input + t.output + t.cache_read + t.cache_write
  return (
    <div className="flex flex-col gap-4 pt-2">
      {back}
      <h2 className="text-lg font-semibold">{d.project}</h2>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard label="Spend" value={usd(t.cost)} accent />
        <MetricCard label="Tokens" value={fmtTokens(tokens)} />
        <MetricCard label="Calls" value={fmtNum(t.calls)} />
        <MetricCard label="People" value={fmtNum(t.active_people)} />
      </div>
      <Panel title="Usage over time">
        <DailyChart daily={d.daily} unit="cost" />
      </Panel>
      <div className="grid gap-4 lg:grid-cols-2">
        <Split title="By model" items={d.by_model} useLabel />
        <Split title="By category" items={d.by_category} />
      </div>
      <TablePanel
        title="Models by category"
        filename={`project-${d.project}-models.csv`}
        columns={[
          { key: 'model', label: 'Model' },
          { key: 'category', label: 'Category' },
          { key: 'cost', label: 'Cost', num: true },
          { key: 'tokens', label: 'Tokens', num: true },
          { key: 'calls', label: 'Calls', num: true },
        ]}
        rows={d.model_matrix.map((m) => ({ model: label(m.model), category: m.category, cost: usd(m.cost), tokens: fmtTokens(m.tokens), calls: fmtNum(m.calls) }))}
        csv={d.model_matrix.map((m) => [m.model, m.category, m.cost, m.tokens, m.calls])}
      />
      <TablePanel
        title="People on this project"
        filename={`project-${d.project}-people.csv`}
        columns={[
          { key: 'name', label: 'Person' },
          { key: 'team', label: 'Team' },
          { key: 'cost', label: 'Cost', num: true },
          { key: 'calls', label: 'Calls', num: true },
          { key: 'top', label: 'Top model' },
        ]}
        rows={[...d.people].sort((a, b) => b.cost - a.cost).map((p) => ({
          name: <a className="text-primary hover:underline" href={`#/people/${encodeURIComponent(p.id)}`}>{p.name}</a>,
          team: p.team ?? '-', cost: usd(p.cost), calls: fmtNum(p.calls), top: p.top_model ? label(p.top_model) : '-',
        }))}
        csv={d.people.map((p) => [p.name, p.team, p.cost, p.calls, p.top_model])}
      />
      <Tools filters={{ ...filters, project: d.project }} embedded />
      {d.insights.length ? (
        <Panel title="Insights for this project">
          <div className="flex flex-col gap-2.5">
            {d.insights.map((i) => <InsightCard key={i.id + (i.person_id ?? '')} insight={i} />)}
          </div>
        </Panel>
      ) : null}
      {d.sessions ? (
        <TablePanel
          title="Recent sessions"
          filename={`project-${d.project}-sessions.csv`}
          columns={[
            { key: 'started', label: 'Started' },
            { key: 'person', label: 'Person' },
            { key: 'models', label: 'Models' },
            { key: 'duration', label: 'Duration', num: true },
            { key: 'calls', label: 'Calls', num: true },
            { key: 'cost', label: 'Cost', num: true },
          ]}
          rows={d.sessions.map((s) => ({
            started: s.started.slice(0, 16).replace('T', ' '), person: s.person,
            models: s.models.length ? s.models.map((m) => label(m.model)).join(', ') : '-',
            duration: mins(s.duration_ms), calls: fmtNum(s.calls), cost: usd(s.cost),
          }))}
          csv={d.sessions.map((s) => [s.started, s.person, s.models.map((m) => m.model).join(' '), s.duration_ms, s.calls, s.cost])}
        />
      ) : null}
    </div>
  )
}
