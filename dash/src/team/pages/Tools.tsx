import { useQuery } from '@tanstack/react-query'

import { MetricCard } from '@/components/MetricCard'
import { fmtNum, usd } from '@/lib/utils'
import { getTools, type Filters, type NameRow } from '../lib/api'
import { Empty, ErrorNote, Loading, TablePanel } from '../ui'

const byAlpha = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/** `mcp__<server>__<tool>` names group by server; anything else is its own server. */
export function mcpServer(name: string): string {
  const m = /^mcp__(.+?)__/.exec(name)
  return m ? m[1]! : name
}

/** Tool name without the `mcp__<server>__` prefix, for display inside that server's group. */
function toolLabel(name: string, server: string): string {
  const prefix = `mcp__${server}__`
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

function NameTable({
  title,
  filename,
  rows,
  nameLabel,
  labelFor,
}: {
  title: string
  filename: string
  rows: NameRow[]
  nameLabel: string
  labelFor?: (name: string) => string
}) {
  if (!rows.length) return null
  const sorted = [...rows].sort((a, b) => byAlpha(labelFor ? labelFor(a.name) : a.name, labelFor ? labelFor(b.name) : b.name))
  return (
    <TablePanel
      title={title}
      filename={filename}
      columns={[
        { key: 'name', label: nameLabel },
        { key: 'calls', label: 'Calls', num: true },
        { key: 'people', label: 'People', num: true },
        { key: 'cost', label: 'Spend on these calls', num: true },
      ]}
      rows={sorted.map((r) => ({ name: labelFor ? labelFor(r.name) : r.name, calls: fmtNum(r.calls), people: fmtNum(r.people), cost: usd(r.cost) }))}
      csv={sorted.map((r) => [r.name, r.calls, r.people, r.cost])}
    />
  )
}

/** People are counted per name, so a server row sums tool calls and takes the widest tool reach. */
function byServer(rows: NameRow[]): NameRow[] {
  const out = new Map<string, NameRow>()
  for (const r of rows) {
    const server = mcpServer(r.name)
    const cur = out.get(server) ?? { kind: 'mcp', name: server, calls: 0, cost: 0, people: 0 }
    cur.calls += r.calls
    cur.cost += r.cost
    cur.people = Math.max(cur.people, r.people)
    out.set(server, cur)
  }
  return [...out.values()].sort((a, b) => byAlpha(a.name, b.name))
}

function serverGroups(rows: NameRow[]): Array<{ server: string; tools: NameRow[] }> {
  const groups = new Map<string, NameRow[]>()
  for (const row of rows) {
    const server = mcpServer(row.name)
    const list = groups.get(server) ?? []
    list.push(row)
    groups.set(server, list)
  }
  return [...groups.keys()].sort(byAlpha).map((server) => ({ server, tools: groups.get(server)! }))
}

function csvSlug(server: string): string {
  const slug = server.toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'server'
}

/** `embedded` is for a section of another page: it shows nothing while there is nothing to show. */
export function Tools({ filters, embedded }: { filters: Filters; embedded?: boolean }) {
  const q = useQuery({ queryKey: ['tools', filters], queryFn: () => getTools(filters) })
  if (q.isLoading) return embedded ? null : <Loading />
  if (q.error) return <ErrorNote error={q.error} />
  const d = q.data!
  const mcp = d.names.filter((r) => r.kind === 'mcp')
  const skills = d.names.filter((r) => r.kind === 'skill')
  const subagents = d.names.filter((r) => r.kind === 'subagent')
  const servers = byServer(mcp)
  const groups = serverGroups(mcp)
  if (!d.names.length && !d.plan_mode.calls) {
    if (embedded) return null
    return <Empty>No MCP tool, skill, subagent or plan-mode use recorded for this period. Clients send these once they run a codeburn version that includes them.</Empty>
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard label="Skills" value={fmtNum(skills.length)} />
        <MetricCard label="Subagent types" value={fmtNum(subagents.length)} />
        <MetricCard label="MCP servers" value={fmtNum(servers.length)} sub={`${fmtNum(mcp.length)} tools`} />
        <MetricCard label="Plan mode" value={`${(d.plan_mode.share * 100).toFixed(1)}%`} sub={`${fmtNum(d.plan_mode.calls)} calls by ${fmtNum(d.plan_mode.people)} people`} />
      </div>
      <p className="text-xs text-tertiary-foreground">
        Spend is the cost of the calls that used a name. A call that used two tools counts toward both, so rows do not add up to the total.
      </p>
      {skills.length || subagents.length ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <NameTable title="Skills" filename="team-skills.csv" rows={skills} nameLabel="Skill" />
          <NameTable title="Subagent types" filename="team-subagents.csv" rows={subagents} nameLabel="Subagent" />
        </div>
      ) : null}
      <NameTable title="MCP servers" filename="team-mcp-servers.csv" rows={servers} nameLabel="Server" />
      {groups.length ? (
        <div className="flex flex-col gap-4">
          <div>
            <h3 className="text-sm font-semibold">Tools by server</h3>
            <p className="mt-0.5 text-xs text-tertiary-foreground">Each MCP server’s tools, in alphabetical order.</p>
          </div>
          {groups.map((g) => (
            <NameTable
              key={g.server}
              title={g.server}
              filename={`team-mcp-${csvSlug(g.server)}.csv`}
              rows={g.tools}
              nameLabel="Tool"
              labelFor={(name) => toolLabel(name, g.server)}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
