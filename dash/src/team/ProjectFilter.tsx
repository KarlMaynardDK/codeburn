import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { cn } from '@/lib/utils'
import { selectCls } from './ui'

/** Checked projects are included. An empty excluded set shows every project. */
export function ProjectFilter({
  projects,
  excluded,
  onExcluded,
}: {
  projects: string[]
  excluded: Set<string>
  onExcluded: (next: Set<string>) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const allRef = useRef<HTMLInputElement>(null)
  const searchId = useId()

  const q = query.trim().toLowerCase()
  const visible = useMemo(
    () => (q ? projects.filter((p) => p.toLowerCase().includes(q)) : projects),
    [projects, q],
  )
  const includedVisible = visible.filter((p) => !excluded.has(p)).length

  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = includedVisible > 0 && includedVisible < visible.length
  }, [includedVisible, visible.length])

  useEffect(() => {
    if (!open) return
    searchRef.current?.focus()
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const setNames = (names: string[], include: boolean) => {
    const next = new Set(excluded)
    for (const name of names) {
      if (include) next.delete(name)
      else next.add(name)
    }
    onExcluded(next)
  }

  const included = projects.filter((p) => !excluded.has(p))
  const summary = included.length === projects.length
    ? 'All projects'
    : included.length === 0
      ? 'No projects'
      : included.length === 1
        ? included[0]!
        : `${included.length} of ${projects.length} projects`

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        className={cn(selectCls, 'max-w-72 truncate text-left')}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={summary}
        onClick={() => setOpen((v) => !v)}
      >
        {summary}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Filter projects"
          className="absolute z-30 mt-1 flex w-80 max-w-[min(20rem,calc(100vw-2.5rem))] flex-col rounded-md border border-border bg-card shadow-xl"
        >
          <div className="border-b border-border p-2">
            <input
              ref={searchRef}
              id={searchId}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects"
              aria-label="Search projects"
              className={cn(selectCls, 'w-full')}
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 border-b border-border px-3 py-2 text-sm hover:bg-interactive-secondary">
            <input
              ref={allRef}
              type="checkbox"
              checked={visible.length > 0 && includedVisible === visible.length}
              onChange={() => setNames(visible, includedVisible !== visible.length)}
            />
            <span className="font-medium">{q ? 'Select matching' : 'Select all'}</span>
            <span className="ml-auto text-xs text-tertiary-foreground">{included.length} of {projects.length}</span>
          </label>
          <ul className="max-h-64 overflow-y-auto py-1">
            {visible.length === 0 ? (
              <li className="px-3 py-3 text-sm text-tertiary-foreground">No matching projects.</li>
            ) : visible.map((name) => (
              <li key={name}>
                <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-interactive-secondary">
                  <input
                    type="checkbox"
                    checked={!excluded.has(name)}
                    onChange={(e) => setNames([name], e.target.checked)}
                  />
                  <span className="break-all">{name}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
