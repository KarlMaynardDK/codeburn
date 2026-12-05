/**
 * codeburn sync - scheduled run status report.
 *
 * A scheduled run that stops for acceptance sends nothing else, so without this the team dashboard would only see
 * the device go quiet. The report carries no usage: just the state and what changed. Best effort: it never throws.
 */

import { assertHttps } from './discovery.js'
import { currentCliVersion } from '../plugins/loader.js'
import type { SyncConfig } from './config.js'

export type DeviceSyncState = 'ok' | 'acceptance-required'

export interface ReportStatusOptions {
  config: Pick<SyncConfig, 'baseUrl' | 'authMode' | 'statusPath'>
  /** status_path from the live discovery doc (falls back to config). */
  statusPath?: string
  credential: string
  state: DeviceSyncState
  changed?: string[]
  timeoutMs?: number
}

/** True when the server took the report. Servers without a status path are skipped (false). */
export async function reportDeviceStatus(opts: ReportStatusOptions): Promise<boolean> {
  const path = opts.statusPath ?? opts.config.statusPath
  if (opts.config.authMode !== 'enrollment' || !path) return false
  try {
    const url = `${opts.config.baseUrl}${path}`
    assertHttps(url, 'Status endpoint')
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${opts.credential}`, 'X-Codeburn-Client-Version': currentCliVersion() },
      body: JSON.stringify({ state: opts.state, ...(opts.changed?.length ? { changed: opts.changed } : {}) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    })
    return response.ok
  } catch {
    return false
  }
}
