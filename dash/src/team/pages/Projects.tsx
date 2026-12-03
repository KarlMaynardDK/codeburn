import { useQuery } from '@tanstack/react-query'

import { fmtNum, fmtTokens, usd } from '@/lib/utils'
import { getOutcomes, getProjects, type Filters } from '../lib/api'
import { Empty, ErrorNote, Loading, Note, TablePanel } from '../ui'

const pct = (r: number | null | undefined) => (r == null ? '-' : `${Math.round(r * 100)}%`)

export function Projects({ filters }: { filters: Filters }) {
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
            project: p.project,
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
