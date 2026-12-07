/**
 * codeburn sync — the date window `sync auto run` parses.
 *
 * The sent-ledger dedupes, so rescanning is cheap. What a fixed rolling week
 * cannot do is reach calls from before it: a device that goes more than a week
 * between successful runs (laptop off, task not firing, paused for consent)
 * would never send them. So the window reaches back to the last successful
 * automatic push, with a margin, and never less than the week it always was.
 */

import type { DateRange } from '../types.js'
import { LEDGER_RETENTION_DAYS } from './ledger.js'

/** The window every automatic run covers at least: the 7-day scope the user accepted. */
export const AUTO_MIN_WINDOW_DAYS = 7

/** Reach this far before the last successful push, for clock skew and calls logged late. */
export const CATCH_UP_MARGIN_MS = 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

export interface AutoWindowInput {
  now: Date
  /** When the newest automatic run that completed a push started (its receipt's `at`). */
  lastAutoPushAt?: string
  /** config.lastSync: any completed push, manual ones included. Used only without an automatic receipt. */
  lastSync?: string
  /** Oldest call a truncated push may have left unsent (config.autoBacklogFrom). */
  backlogFrom?: string
  /** The server's span age limit (spanAgeLimitDays); undefined when it has none (OIDC). */
  maxSpanAgeDays?: number
}

/**
 * How many days back an automatic run's catch-up can reach: the server's span age limit or the ledger's retention,
 * whichever is shorter. The consent disclosure states this same number.
 */
export function autoCatchUpLimitDays(maxSpanAgeDays: number | undefined): number {
  return Math.min(maxSpanAgeDays ?? Infinity, LEDGER_RETENTION_DAYS)
}

function parseTime(raw: string | undefined): number | null {
  if (!raw) return null
  const ts = Date.parse(raw)
  return Number.isFinite(ts) ? ts : null
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

/**
 * Range for `sync auto run`, shaped like getDateRange's.
 *
 * Start is the earliest of: local midnight 7 days ago (the floor, as
 * getDateRange('week')), local midnight of the day before the last successful
 * automatic push, and local midnight of the oldest call a truncated push left
 * behind. The catch-up part never reaches past the server's span age limit or
 * the ledger's retention, whichever is shorter: older calls would be rejected,
 * or resent because their ledger entries were pruned.
 *
 * With no record of any push it stays at 7 days: that is the accepted scope,
 * and enrolment backfills history itself with `sync push --since all`.
 * A last push stamped in the future (clock moved back) counts as now.
 */
export function autoSyncWindow(input: AutoWindowInput): { range: DateRange; catchUp: boolean } {
  const nowMs = input.now.getTime()
  const today = startOfLocalDay(nowMs)
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59, 999)
  const floor = new Date(today.getFullYear(), today.getMonth(), today.getDate() - AUTO_MIN_WINDOW_DAYS)

  let earliest = floor.getTime()
  const anchor = parseTime(input.lastAutoPushAt) ?? parseTime(input.lastSync)
  if (anchor !== null) {
    earliest = Math.min(earliest, startOfLocalDay(Math.min(anchor, nowMs) - CATCH_UP_MARGIN_MS).getTime())
  }
  const backlog = parseTime(input.backlogFrom)
  if (backlog !== null) earliest = Math.min(earliest, startOfLocalDay(Math.min(backlog, nowMs)).getTime())

  const limitDays = autoCatchUpLimitDays(input.maxSpanAgeDays)
  const limitStart = nowMs - limitDays * DAY_MS
  const startMs = Math.min(floor.getTime(), Math.max(earliest, limitStart))
  return { range: { start: new Date(startMs), end }, catchUp: startMs < floor.getTime() }
}

/**
 * `at` of the newest receipt for an automatic run that completed a push
 * (spans: 0 included: everything in its window was already sent). Fleet
 * receipts carry a target and are skipped.
 */
export function lastAutoPushAt(receipts: ReadonlyArray<Record<string, unknown>>): string | undefined {
  for (let i = receipts.length - 1; i >= 0; i--) {
    const r = receipts[i]!
    if (r.result !== 'pushed' || r.target !== undefined) continue
    if (typeof r.at === 'string' && parseTime(r.at) !== null) return r.at
  }
  return undefined
}

/**
 * When a push will send only the first `maxPerPush` of these calls, the oldest
 * timestamp among them, so later windows keep covering what is left over even
 * after the receipt moves the anchor forward. Undefined when all of them fit.
 */
export function truncationBacklogFrom(calls: ReadonlyArray<{ call: { timestamp: string } }>, maxPerPush: number): string | undefined {
  if (calls.length <= maxPerPush) return undefined
  let oldest: number | null = null
  for (const c of calls) {
    const ts = parseTime(c.call.timestamp)
    if (ts !== null && (oldest === null || ts < oldest)) oldest = ts
  }
  return oldest === null ? undefined : new Date(oldest).toISOString()
}
