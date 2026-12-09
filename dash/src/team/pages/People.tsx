import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { MetricCard } from '@/components/MetricCard'
import { BarList } from '@/components/BarList'
import { fmtNum, fmtTokens, label, usd } from '@/lib/utils'
import { getPeople, getPerson, type Breakdown, type Filters, type Meta, type PersonRow } from '../lib/api'
import { PersonActions } from '../PersonActions'
import { DailyChart, Spark } from '../DailyChart'
import { PromptPrefixPanel } from '../PromptPrefix'
import { Button, CsvButton, Empty, ErrorNote, LinesChangedNote, Loading, Panel, SyncPausedBadge, SyncPausedNote, TablePanel } from '../ui'
import { OutcomesView } from './Outcomes'
import { PersonInsights } from './Insights'
import { Work } from './Work'
import { Tools } from './Tools'
import { Sessions } from './Sessions'

const tok = (p: PersonRow) => p.input + p.output + p.cache_read + p.cache_write
const pct = (r: number | undefined) => (r == null ? '-' : (r * 100).toFixed(0) + '%')
const when = (s?: string | null) => (s ? s.slice(0, 16).replace('T', ' ') : '-')

export function People({ filters, onOpen, meta }: { filters: Filters; onOpen: (id: string) => void; meta?: Meta }) {
  const q = useQuery({ queryKey: ['people', filters], queryFn: () => getPeople(filters) })
  const [kind, setKind] = useState<'all' | 'person' | 'agent'>('all')
  if (q.isLoading) return <Loading />
  if (q.error) return <ErrorNote error={q.error} />
  const all = [...q.data!].sort((a, b) => b.cost - a.cost)
  if (!all.length) return <Empty />
  const hasAgents = all.some((p) => p.kind === 'agent')
  const people = kind === 'all' ? all : all.filter((p) => (p.kind ?? 'person') === kind)
  return (
    <div className="flex flex-col gap-4">
      {hasAgents && (
        <div className="flex gap-2">
          {(['all', 'person', 'agent'] as const).map((k) => (
            <Button key={k} onClick={() => setKind(k)} className={kind === k ? 'font-semibold' : 'opacity-70'}>
              {k === 'all' ? 'Everyone' : k === 'person' ? 'People' : 'Agents'}
            </Button>
          ))}
        </div>
      )}
      <TablePanel
        title="People"
        filename="team-people.csv"
        columns={[
          { key: 'name', label: 'Person' },
          { key: 'team', label: 'Team' },
          { key: 'cost', label: 'Cost', num: true },
          { key: 'tokens', label: 'Tokens', num: true },
          { key: 'calls', label: 'Calls', num: true },
          { key: 'cache', label: 'Cache read', num: true },
          { key: 'oneShot', label: 'One-shot', num: true },
          { key: 'model', label: 'Top model' },
          { key: 'trend', label: 'Trend' },
          { key: 'seen', label: 'Last seen' },
          { key: 'through', label: 'Data through' },
          ...(meta ? [{ key: 'actions', label: '' }] : []),
        ]}
        rows={people.map((p) => ({
          name: (
            <button type="button" className="text-primary hover:underline" onClick={() => onOpen(p.id)}>
              {p.name}
              {p.kind === 'agent' && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">agent</span>}
              <SyncPausedBadge pauses={p.sync_paused} />
            </button>
          ),
          team: p.team ?? '-',
          cost: usd(p.cost),
          tokens: fmtTokens(tok(p)),
          calls: fmtNum(p.calls),
          cache: pct(p.cache_read_ratio),
          oneShot: pct(p.one_shot_rate ?? undefined),
          model: p.top_model ? label(p.top_model) : '-',
          trend: <Spark values={p.trend} />,
          seen: when(p.last_seen),
          through: p.data_through ?? '-',
          actions: meta ? <PersonActions meta={meta} personId={p.id} name={p.name} /> : null,
        }))}
        csvHeaders={['Person', 'Email', 'Team', 'Cost USD', 'Input tokens', 'Output tokens', 'Cache read tokens', 'Cache write tokens', 'Calls', 'Cache read ratio', 'One-shot rate', 'Top model', 'Last seen', 'Data through', 'Sync paused']}
        csv={people.map((p) => [p.name, p.email, p.team, p.cost, p.input, p.output, p.cache_read, p.cache_write, p.calls, p.cache_read_ratio, p.one_shot_rate, p.top_model, p.last_seen, p.data_through, p.sync_paused?.length ? 'yes' : ''])}
      />
      <LinesChangedNote />
    </div>
  )
}

function Split({ title, items, useLabel }: { title: string; items: Breakdown[]; useLabel?: boolean }) {
  const sorted = [...items].sort((a, b) => b.cost - a.cost).slice(0, 10)
  return (
    <Panel
      title={title}
      actions={<CsvButton filename={`person-${title.toLowerCase().replace(/\W+/g, '-')}.csv`} headers={['Name', 'Cost USD', 'Tokens', 'Calls']} rows={items.map((i) => [i.name, i.cost, i.tokens, i.calls])} />}
    >
      <BarList
        items={sorted.map((i) => ({ name: useLabel ? label(i.name) : i.name, value: i.cost, display: usd(i.cost) }))}
        total={sorted.reduce((s, i) => s + i.cost, 0)}
      />
    </Panel>
  )
}

function Section({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mt-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {hint ? <p className="mt-0.5 text-xs text-tertiary-foreground">{hint}</p> : null}
    </div>
  )
}

/**
 * Everything the server knows about one person, on one page. `filters` carries no person: the sections that are
 * about this person add it, and the team comparison needs the unfiltered view.
 */
export function PersonDetail({ id, filters, hasSessions, onBack }: { id: string; filters: Filters; hasSessions?: boolean; onBack?: () => void }) {
  const q = useQuery({ queryKey: ['person', id, filters], queryFn: () => getPerson(id, filters) })
  const own = { ...filters, person: id }
  return (
    <div className="flex flex-col gap-4">
      {onBack ? (
        <div>
          <Button onClick={onBack}>Back to people</Button>
        </div>
      ) : null}
      {q.isLoading ? <Loading /> : q.error ? <ErrorNote error={q.error} /> : (
        <>
          <Detail d={q.data!} />
          <Section title="Outcomes" hint="What the spend produced, and how the work with the assistant went. Compared with this person's own previous period." />
          <OutcomesView filters={own} personal />
          {/* The sections below title their own panels and show nothing when they have no data. */}
          <PersonInsights id={id} filters={filters} />
          {hasSessions ? <Work filters={own} embedded /> : null}
          <Tools filters={own} embedded />
          {hasSessions ? <Sessions filters={own} embedded /> : null}
          <LinesChangedNote />
        </>
      )}
    </div>
  )
}

function Detail({ d }: { d: Awaited<ReturnType<typeof getPerson>> }) {
  const p = d.person
  return (
    <>
      <h2 className="text-lg font-semibold">
        {p.name} <span className="text-sm font-normal text-tertiary-foreground">{p.team ?? ''} {p.email ?? ''}</span>
      </h2>
      <SyncPausedNote pauses={p.sync_paused} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard label="Spend" value={usd(p.cost)} accent />
        <MetricCard label="Tokens" value={fmtTokens(tok(p))} />
        <MetricCard label="Calls" value={fmtNum(p.calls)} />
        <MetricCard label="Cache read" value={pct(p.cache_read_ratio)} />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard label="One-shot edits" value={pct(p.one_shot_rate ?? undefined)} sub={p.edit_turns ? `${fmtNum(p.one_shot_turns)} of ${fmtNum(p.edit_turns)} edit prompts` : undefined} />
        <MetricCard label="Tool errors" value={fmtNum(p.tool_errors)} />
        <MetricCard label="Model switches" value={fmtNum(p.model_switches ?? 0)} sub={p.model_switches ? `${fmtTokens(p.model_switch_tokens ?? 0)} tokens re-sent` : 'mid-session, warm cache'} />
        <MetricCard label="Data through" value={p.data_through ?? '-'} sub={p.last_seen ? `last seen ${when(p.last_seen)}` : undefined} />
      </div>
      <Panel title="Usage over time">
        <DailyChart daily={d.daily} unit="cost" />
      </Panel>
      {d.prompt_prefix ? <PromptPrefixPanel data={d.prompt_prefix} /> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Split title="By category" items={d.by_category} />
        <Split title="By model" items={d.by_model} useLabel />
        <Split title="By project" items={d.by_project} />
        <Split title="By tool" items={d.by_provider} />
      </div>
    </>
  )
}
