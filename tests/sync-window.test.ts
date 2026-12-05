import { describe, it, expect } from 'vitest'

import { autoSyncWindow, lastAutoPushAt, truncationBacklogFrom, AUTO_MIN_WINDOW_DAYS } from '../src/sync/window.js'
import { LEDGER_RETENTION_DAYS } from '../src/sync/ledger.js'

// Local noon, so day arithmetic is clear of DST edges in any test timezone.
const NOW = new Date(2026, 11, 5, 12, 0, 0)

function localMidnight(daysAgo: number): Date {
  return new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - daysAgo)
}

function daysBefore(days: number): string {
  return new Date(NOW.getTime() - days * 86_400_000).toISOString()
}

const floor = localMidnight(AUTO_MIN_WINDOW_DAYS)
const endOfToday = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 23, 59, 59, 999)

describe('autoSyncWindow', () => {
  it('keeps the 7-day window, shaped like getDateRange, with no record of a push', () => {
    const { range, catchUp } = autoSyncWindow({ now: NOW, maxSpanAgeDays: 183 })
    expect(range.start).toEqual(floor)
    expect(range.end).toEqual(endOfToday)
    expect(catchUp).toBe(false)
  })

  it('keeps 7 days after a recent push', () => {
    const { range, catchUp } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(1), maxSpanAgeDays: 183 })
    expect(range.start).toEqual(floor)
    expect(catchUp).toBe(false)
  })

  it('reaches back to the day before the last push after a 30-day gap', () => {
    const last = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 30, 9, 0, 0)
    const { range, catchUp } = autoSyncWindow({ now: NOW, lastAutoPushAt: last.toISOString(), maxSpanAgeDays: 183 })
    expect(range.start).toEqual(localMidnight(31))
    expect(range.end).toEqual(endOfToday)
    expect(catchUp).toBe(true)
  })

  it('stops at the server span age limit after a longer gap', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(400), maxSpanAgeDays: 90 })
    expect(range.start.getTime()).toBe(NOW.getTime() - 90 * 86_400_000)
  })

  it('caps at ledger retention when the server allows more than the ledger keeps', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(400), maxSpanAgeDays: 365 })
    expect(range.start.getTime()).toBe(NOW.getTime() - LEDGER_RETENTION_DAYS * 86_400_000)
  })

  it('caps at ledger retention for OIDC, which has no server limit', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(400) })
    expect(range.start.getTime()).toBe(NOW.getTime() - LEDGER_RETENTION_DAYS * 86_400_000)
  })

  it('never goes below 7 days, even when the server limit is shorter', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(30), maxSpanAgeDays: 3 })
    expect(range.start).toEqual(floor)
  })

  it('treats a last push stamped in the future as now', () => {
    const { range, catchUp } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(-30), maxSpanAgeDays: 183 })
    expect(range.start).toEqual(floor)
    expect(catchUp).toBe(false)
  })

  it('ignores an unparseable anchor', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: 'garbage', maxSpanAgeDays: 183 })
    expect(range.start).toEqual(floor)
  })

  it('falls back to lastSync without an automatic receipt', () => {
    const { range } = autoSyncWindow({ now: NOW, lastSync: daysBefore(20), maxSpanAgeDays: 183 })
    expect(range.start).toEqual(localMidnight(21))
  })

  it('prefers the automatic receipt over a newer lastSync from a narrow manual push', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(20), lastSync: daysBefore(0), maxSpanAgeDays: 183 })
    expect(range.start).toEqual(localMidnight(21))
  })

  it('keeps covering what a truncated push left behind after the anchor moves forward', () => {
    const { range, catchUp } = autoSyncWindow({
      now: NOW,
      lastAutoPushAt: daysBefore(0),
      backlogFrom: new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 60, 15, 0, 0).toISOString(),
      maxSpanAgeDays: 183,
    })
    expect(range.start).toEqual(localMidnight(60))
    expect(catchUp).toBe(true)
  })

  it('still caps a backlog at the server limit', () => {
    const { range } = autoSyncWindow({ now: NOW, lastAutoPushAt: daysBefore(0), backlogFrom: daysBefore(300), maxSpanAgeDays: 183 })
    expect(range.start.getTime()).toBe(NOW.getTime() - LEDGER_RETENTION_DAYS * 86_400_000)
  })
})

describe('lastAutoPushAt', () => {
  it('returns the newest automatic pushed receipt, skipping fleet and failed runs', () => {
    const receipts = [
      { at: '2026-11-01T10:00:00.000Z', result: 'pushed', spans: 4 },
      { at: '2026-11-02T10:00:00.000Z', result: 'pushed', spans: 0 },
      { at: '2026-11-03T10:00:00.000Z', result: 'error', reason: 'network' },
      { at: '2026-11-04T10:00:00.000Z', result: 'acceptance-required', changed: ['scope'] },
      { at: '2026-11-05T10:00:00.000Z', target: 'fleet', result: 'pushed', spans: 9 },
    ]
    expect(lastAutoPushAt(receipts)).toBe('2026-11-02T10:00:00.000Z')
  })

  it('is undefined with no automatic push', () => {
    expect(lastAutoPushAt([])).toBeUndefined()
    expect(lastAutoPushAt([{ at: '2026-11-03T10:00:00.000Z', result: 'not-accepted' }])).toBeUndefined()
  })
})

describe('truncationBacklogFrom', () => {
  const call = (timestamp: string) => ({ call: { timestamp } })

  it('is undefined when every call fits in one push', () => {
    expect(truncationBacklogFrom([call('2026-11-01T00:00:00Z'), call('2026-11-02T00:00:00Z')], 2)).toBeUndefined()
  })

  it('returns the oldest timestamp when the push will be truncated', () => {
    const calls = [call('2026-11-02T00:00:00Z'), call('bad'), call('2026-10-01T05:00:00Z'), call('2026-11-03T00:00:00Z')]
    expect(truncationBacklogFrom(calls, 2)).toBe('2026-10-01T05:00:00.000Z')
  })
})
