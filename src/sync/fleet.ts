/**
 * codeburn sync — fleet reporting.
 *
 * A fleet is one team-server device credential that reports for many members: the agents of a Paperclip host. It sits
 * beside the person's own enrollment and never touches it: its own config file (so a host can be a fleet only, a
 * person only, or both), its own credential slot, its own opt-in to automatic sync.
 *
 * On the wire each agent is its own resourceSpans carrying codeburn.member.id (the opaque agent id) and
 * codeburn.member.name (the agent's display name); see buildOtlpPayload. The server turns each into a person.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

import { fetchDiscoveryDoc, type CodeburnDiscoveryDoc, type DetailLevel } from './discovery.js'
import { enrollDevice, EnrollError, revokeDevice } from './enroll.js'
import { createCredentialStore, type CredentialStore } from './credentials.js'
import { batchCalls, collectUnsentCalls, sendBatches, splitByServerAge, spanAgeLimitDays, MAX_PER_PUSH, type PushResult } from './push.js'
import { wireProjectName } from './otlp.js'

export type FleetSource = 'paperclip'

export interface FleetConfig {
  source: FleetSource
  baseUrl: string
  tracesPath: string
  fleetName: string
  deviceId?: string
  /** Wire detail level, clamped to what the server accepts. */
  detailLevel: DetailLevel
  /** Present once the host opted into scheduled pushes (`sync fleet setup --auto`). */
  auto?: { cadence: 'daily' | 'hourly'; enabledAt: string }
  lastSync?: string
}

const SOURCES: readonly FleetSource[] = ['paperclip']

export function isFleetSource(value: string): value is FleetSource {
  return (SOURCES as readonly string[]).includes(value)
}

export const fleetAccount = (source: FleetSource): string => `fleet:${source}`

export function fleetCredentialStore(source: FleetSource): CredentialStore {
  return createCredentialStore(fleetAccount(source))
}

function fleetConfigPath(source: FleetSource): string {
  return join(homedir(), '.config', 'codeburn', `sync-fleet-${source}.json`)
}

export function readFleetConfig(source: FleetSource = 'paperclip'): FleetConfig | null {
  const path = fleetConfigPath(source)
  if (!existsSync(path)) return null
  try {
    const d = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    if (typeof d.baseUrl !== 'string' || typeof d.fleetName !== 'string') return null
    const auto = d.auto as { cadence?: unknown; enabledAt?: unknown } | undefined
    return {
      source,
      baseUrl: d.baseUrl,
      tracesPath: typeof d.tracesPath === 'string' ? d.tracesPath : '/v1/traces',
      fleetName: d.fleetName,
      ...(typeof d.deviceId === 'string' ? { deviceId: d.deviceId } : {}),
      detailLevel: d.detailLevel === 'summary' ? 'summary' : 'sessions',
      ...(auto && (auto.cadence === 'daily' || auto.cadence === 'hourly') && typeof auto.enabledAt === 'string'
        ? { auto: { cadence: auto.cadence, enabledAt: auto.enabledAt } } : {}),
      ...(typeof d.lastSync === 'string' ? { lastSync: d.lastSync } : {}),
    }
  } catch {
    return null
  }
}

export function writeFleetConfig(config: FleetConfig): void {
  mkdirSync(join(homedir(), '.config', 'codeburn'), { recursive: true })
  writeFileSync(fleetConfigPath(config.source), JSON.stringify(config, null, 2) + '\n')
}

export function deleteFleetConfig(source: FleetSource): void {
  try { unlinkSync(fleetConfigPath(source)) } catch { /* may not exist */ }
}

export class FleetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FleetError'
  }
}

/** The detail level a fleet sends: the one asked for, else the richest the server accepts. */
export function fleetDetailLevel(requested: DetailLevel | undefined, serverLevels: readonly DetailLevel[]): DetailLevel {
  const want = requested ?? 'sessions'
  return serverLevels.includes(want) ? want : serverLevels.includes('summary') ? 'summary' : want
}

/** Enrolls this host as a fleet device with a fleet token, and stores the credential and config. */
export async function setupFleet(input: { url: string; token: string; source: FleetSource; detail?: DetailLevel }): Promise<FleetConfig> {
  const baseUrl = input.url.replace(/\/$/, '')
  const discovery = await fetchDiscoveryDoc(baseUrl)
  if (discovery.fleet !== true) {
    throw new FleetError(`${baseUrl} does not accept fleets. Ask the admin to update the server, or run \`codeburn team admin add-fleet\` on it.`)
  }
  const enrolled = await enrollDevice(baseUrl, discovery.enroll_path ?? '/v1/enroll', input.token)
  if (!enrolled.fleet) {
    // A person token was used: that device would report as one person, so don't keep it.
    try { await revokeDevice(baseUrl, enrolled.credential) } catch { /* best effort */ }
    throw new FleetError('That token enrolls a person, not a fleet. Create a fleet token with `codeburn team admin add-fleet`.')
  }
  fleetCredentialStore(input.source).store(enrolled.credential)
  const config: FleetConfig = {
    source: input.source,
    baseUrl,
    tracesPath: discovery.traces_path,
    fleetName: enrolled.fleet.name ?? input.source,
    ...(enrolled.deviceId ? { deviceId: enrolled.deviceId } : {}),
    detailLevel: fleetDetailLevel(input.detail, discovery.detail_levels),
  }
  writeFleetConfig(config)
  return config
}

export type FleetPushSummary = PushResult & {
  /** Agents with data in this push. */
  members: number
  /** Calls found but not sent: still reconciling, or older than the server accepts. */
  skipped: number
  dryRun: boolean
}

const SINCE_PERIODS: Record<string, string> = { today: 'today', '7d': 'week', week: 'week', '30d': '30days', '30days': '30days', month: 'month', all: 'all' }

/** Sends every unsent Paperclip call to the fleet, one resourceSpans per agent. */
export async function pushFleet(config: FleetConfig, opts: { since?: string; dryRun?: boolean; log?: (msg: string) => void } = {}): Promise<FleetPushSummary> {
  const log = opts.log ?? (() => {})
  const credential = fleetCredentialStore(config.source).retrieve()
  if (!credential) throw new FleetError(`No fleet credential found. Enroll again: codeburn sync fleet setup ${config.baseUrl} --token <token>`)
  const period = SINCE_PERIODS[opts.since ?? '7d']
  if (!period) throw new FleetError(`Unknown --since value "${opts.since}". Valid: today, 7d, 30d, month, all.`)

  let discovery: CodeburnDiscoveryDoc
  try { discovery = await fetchDiscoveryDoc(config.baseUrl) } catch (err) { throw new FleetError(`Cannot reach ${config.baseUrl}: ${(err as Error).message}`) }
  const level = fleetDetailLevel(config.detailLevel, discovery.detail_levels)

  const { loadPricing } = await import('../models.js')
  await loadPricing()
  const { parseAllSessions } = await import('../parser.js')
  const { getDateRange } = await import('../cli-date.js')
  const { range } = getDateRange(period)
  // Only the Paperclip provider: the host's own Claude or Codex usage is the person's, not the fleet's.
  const projects = (await parseAllSessions(range, config.source))
    .map(p => ({ ...p, project: wireProjectName(p.projectPath, p.project) }))
  const { readPlans } = await import('../config.js')
  const collected = collectUnsentCalls(projects, Date.now(), { plans: await readPlans(), members: 'only' })
  const { inWindow, tooOld } = splitByServerAge(collected.unsent, spanAgeLimitDays(discovery, 'enrollment'))
  const toPush = inWindow.slice(0, MAX_PER_PUSH)
  const members = new Set(toPush.map(c => c.member?.id)).size
  const skipped = collected.held.length + collected.frozen.length + tooOld.length

  if (opts.dryRun) {
    const cost = toPush.reduce((s, c) => s + c.call.costUSD, 0)
    log(`[dry-run] ${toPush.length} calls ($${cost.toFixed(2)}) from ${members} agents would go to ${config.baseUrl}${config.tracesPath} at the ${level} level`)
    return { outcome: 'complete', totalSent: 0, totalRejected: 0, totalCostSent: 0, members, skipped, dryRun: true }
  }
  if (toPush.length === 0) return { outcome: 'complete', totalSent: 0, totalRejected: 0, totalCostSent: 0, members: 0, skipped, dryRun: false }

  const result = await sendBatches({
    endpoint: `${config.baseUrl}${config.tracesPath}`,
    accessToken: credential,
    batches: batchCalls(toPush, discovery.max_batch_size),
    detailLevel: level,
    log,
  })
  if (result.outcome === 'complete') writeFleetConfig({ ...config, lastSync: new Date().toISOString() })
  return { ...result, members, skipped, dryRun: false }
}

/** Revokes this host's fleet device on the server (best effort) and forgets the credential and config. */
export async function logoutFleet(config: FleetConfig): Promise<'revoked' | 'unknown' | 'unsupported' | 'unreachable'> {
  const store = fleetCredentialStore(config.source)
  const credential = store.retrieve()
  let outcome: 'revoked' | 'unknown' | 'unsupported' | 'unreachable' = 'unknown'
  if (credential) {
    try { outcome = await revokeDevice(config.baseUrl, credential) } catch (err) { outcome = err instanceof EnrollError ? 'unreachable' : 'unreachable' }
  }
  store.delete()
  deleteFleetConfig(config.source)
  return outcome
}
