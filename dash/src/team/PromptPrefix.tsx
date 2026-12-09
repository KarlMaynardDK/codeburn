import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

import { MetricCard } from '@/components/MetricCard'
import { fmtNum, fmtTokens } from '@/lib/utils'
import type { PromptPrefix } from './lib/api'
import { Panel, selectCls } from './ui'

const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' })

/**
 * Estimated system prompt + tool definitions per month, from each session's first call (see rollup.promptPrefix).
 * Shows nothing when no provider has a month with enough warm session starts.
 */
export function PromptPrefixPanel({ data }: { data: PromptPrefix }) {
  const providers = [...new Set(data.current.map((c) => c.provider))]
    .sort((a, b) => warm(data, b) - warm(data, a))
  const [chosen, setChosen] = useState<string | null>(null)
  if (!providers.length) return null
  const provider = chosen && providers.includes(chosen) ? chosen : providers[0]!
  const cur = data.current.find((c) => c.provider === provider)!
  const months = data.months.filter((m) => m.provider === provider)
  const first = months.find((m) => m.prefix_tokens !== null)
  const change = first && first.month !== cur.month && first.prefix_tokens ? cur.prefix_tokens / first.prefix_tokens - 1 : null
  const chart = months.map((m) => ({
    month: m.month,
    prefix: m.prefix_tokens,
    rest: m.prefix_tokens !== null && m.starting_context_tokens !== null ? Math.max(0, m.starting_context_tokens - m.prefix_tokens) : null,
    warm: m.warm_sessions,
    sessions: m.sessions,
  }))
  return (
    <Panel
      title="Starting prompt (estimate)"
      actions={providers.length > 1 ? (
        <select className={selectCls} value={provider} onChange={(e) => setChosen(e.target.value)} aria-label="Tool">
          {providers.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      ) : null}
    >
      <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-3">
        <MetricCard label="System prompt + tools" value={fmtTokens(cur.prefix_tokens)} sub={`median, ${monthLabel(cur.month)}`} accent />
        <MetricCard label="Starting context" value={fmtTokens(cur.starting_context_tokens)} sub="first call, incl. project instructions and first message" />
        <MetricCard
          label="Change"
          value={change === null ? '-' : `${change >= 0 ? '+' : ''}${(change * 100).toFixed(0)}%`}
          sub={first && change !== null ? `since ${monthLabel(first.month)}` : 'needs two months'}
        />
      </div>
      <div className="h-56 w-full">
        <ResponsiveContainer>
          <BarChart data={chart} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--chart-grid-stroke)" />
            <XAxis dataKey="month" tickFormatter={monthLabel} tick={{ fontSize: 11 }} />
            <YAxis tickFormatter={(v: number) => fmtTokens(v)} tick={{ fontSize: 11 }} width={52} />
            <Tooltip
              cursor={{ fill: 'var(--chart-hover-cursor)' }}
              labelFormatter={(m) => {
                const row = chart.find((c) => c.month === m)
                return `${monthLabel(String(m))} · ${fmtNum(row?.warm ?? 0)} of ${fmtNum(row?.sessions ?? 0)} sessions warm`
              }}
              formatter={(v, name) => [v == null ? `fewer than ${data.min_sessions} warm sessions` : fmtTokens(Number(v)), name]}
              contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }}
            />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="prefix" name="System prompt + tools" stackId="a" fill="var(--chart-1)" />
            <Bar dataKey="rest" name="Rest of first call" stackId="a" fill="var(--chart-2)" radius={[2, 2, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-2 text-xs text-tertiary-foreground">
        From what the first call of each new session read from the prompt cache: only the part shared with earlier sessions
        can already be cached, and that is the system prompt and tool definitions. Sessions that started with a cold cache,
        and subagents, are left out. Median per month over the last 12 months.
      </p>
    </Panel>
  )
}

function warm(d: PromptPrefix, provider: string): number {
  return d.months.filter((m) => m.provider === provider).reduce((s, m) => s + m.warm_sessions, 0)
}
