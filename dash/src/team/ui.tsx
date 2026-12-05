import type { ReactNode } from 'react'
import { Download } from 'lucide-react'

import { Card } from '@/components/ui/card'
import { DataTable, type Column } from '@/components/DataTable'
import { cn } from '@/lib/utils'
import { downloadCsv, toCsv, type CsvValue } from './lib/csv'
import { ApiError, type SyncPause } from './lib/api'

export function Panel({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <Card className="px-5 py-4">
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-heading">{title}</h2>
        {actions}
      </div>
      {children}
    </Card>
  )
}

export function Button({ className, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-interactive-secondary disabled:opacity-50',
        className,
      )}
      {...p}
    />
  )
}

export const selectCls =
  'rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary'

export function CsvButton({ filename, headers, rows }: { filename: string; headers: string[]; rows: CsvValue[][] }) {
  return (
    <Button disabled={!rows.length} onClick={() => downloadCsv(filename, toCsv(headers, rows))} title="Export as CSV">
      <Download size={12} /> CSV
    </Button>
  )
}

/** A table panel with a CSV button. `csv` rows are raw values, `rows` are the displayed cells. */
export function TablePanel({
  title,
  filename,
  columns,
  rows,
  csv,
  csvHeaders,
}: {
  title: string
  filename: string
  columns: Column[]
  rows: Array<Record<string, ReactNode>>
  csv: CsvValue[][]
  /** Header row for the CSV when its columns differ from the table's (raw ids, unformatted counts). */
  csvHeaders?: string[]
}) {
  return (
    <Panel title={title} actions={<CsvButton filename={filename} headers={csvHeaders ?? columns.map((c) => c.label)} rows={csv} />}>
      <div className="overflow-x-auto">
        <DataTable columns={columns} rows={rows} />
      </div>
    </Panel>
  )
}

export function Loading() {
  return <div className="py-12 text-center text-sm text-tertiary-foreground">Loading...</div>
}

export function ErrorNote({ error }: { error: unknown }) {
  const e = error as ApiError
  const msg = e instanceof ApiError && e.code ? `${e.code} (${e.status})` : String((error as Error)?.message ?? error)
  return <div className="py-8 text-center text-sm text-red-500">Could not load data: {msg}</div>
}

/** A muted footnote under a page's metrics. */
export function Note({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-relaxed text-tertiary-foreground">{children}</p>
}

/** Why the dashboards show no lines-changed figure, although clients still send the counts. */
export function LinesChangedNote() {
  return (
    <Note>
      Lines changed is deliberately not shown: the counts are misleading. Only some tools report them (Claude Code and
      Codex), a file written in one go counts as zero lines, an edited line counts once as added and once as removed, and
      the number of lines says nothing about the value of the work.
    </Note>
  )
}

export const SYNC_ACCEPT_COMMAND = 'codeburn sync auto enable --accept'

/** A small badge for a person whose scheduled sync is paused on at least one device. */
export function SyncPausedBadge({ pauses }: { pauses?: SyncPause[] }) {
  if (!pauses?.length) return null
  return (
    <span
      className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs"
      title={`Sync paused: needs acceptance on the device (${SYNC_ACCEPT_COMMAND})`}
    >
      sync paused
    </span>
  )
}

/**
 * Why a person's usage stopped arriving: a scheduled run found that what it would send changed (usually after an
 * automatic update) and waits for the person to accept again on that device.
 */
export function SyncPausedNote({ pauses, self }: { pauses?: SyncPause[]; self?: boolean }) {
  if (!pauses?.length) return null
  const when = (s: string | null) => (s ? s.slice(0, 16).replace('T', ' ') : 'unknown')
  return (
    <div className="rounded-md border border-amber-500/60 bg-amber-500/10 px-4 py-3 text-sm">
      <div className="font-semibold">Sync paused: needs acceptance on the device</div>
      <p className="mt-1 text-xs text-tertiary-foreground">
        What {self ? 'your' : 'this'} device would send changed, so scheduled syncs send nothing until {self ? 'you accept' : 'the person accepts'} again
        by running <code className="rounded bg-muted px-1">{SYNC_ACCEPT_COMMAND}</code> on it.
      </p>
      <ul className="mt-2 flex flex-col gap-0.5 text-xs">
        {pauses.map((p) => (
          <li key={p.device_id}>
            {p.label ?? p.device_id}: paused since {when(p.since)}
            {p.reason ? <span className="text-tertiary-foreground"> ({p.reason})</span> : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

export function Empty({ children = 'No usage recorded for this period.' }: { children?: ReactNode }) {
  return <div className="py-12 text-center text-sm text-tertiary-foreground">{children}</div>
}
