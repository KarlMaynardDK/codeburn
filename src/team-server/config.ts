import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type InstallMode = 'manual' | 'all'
const isInstallMode = (v: unknown): v is InstallMode => v === 'manual' || v === 'all'

export interface TeamServerConfig {
  accept_session_detail: boolean
  accept_findings: boolean
  /** Accept the daily coaching snapshot (prompt, correction and rework counts) clients send with `sync coaching on`. */
  accept_coaching: boolean
  /**
   * What the install scripts do once the machine is connected. 'manual' (default) leaves the person to choose what to
   * send and to accept automatic sync themselves. 'all' turns on everything this server accepts, accepts automatic
   * sync and pushes history, for a rollout where the organisation has already decided.
   */
  install_mode: InstallMode
  retention_days: number
  org_name: string
  /** Optional; the --database-url flag and CODEBURN_TEAM_DATABASE_URL take precedence. */
  database_url?: string
  /** Externally reachable base URL (https://codeburn.example.com), used in generated install scripts. */
  public_url?: string
  /**
   * The server is reachable only through a reverse proxy that sets X-Forwarded-For. Sign-in and enrollment failures
   * are then counted per forwarded client address instead of per socket peer, which behind a proxy is always the proxy.
   * Leave off when served directly: the header would be the caller's to forge.
   */
  trust_proxy: boolean
  /**
   * Spans one device may send to /v1/traces per day, averaged: a device can send up to 180 days of this at once (its
   * first sync, or a re-push of its history) and then earns one day's worth per day. 0 turns the limit off.
   */
  ingest_spans_per_day: number
  /** GitLab sign-in for the viewer; present only when client_id and client_secret are both set. */
  gitlab?: GitlabConfig
}

export interface GitlabConfig {
  /** GitLab instance base URL, default https://gitlab.com; may carry a subpath. */
  url: string
  client_id: string
  client_secret: string
  /** Group full paths (subgroups included) whose members sign in as admins. */
  admin_groups: string[]
  /** Group full paths whose members may self-register; empty disables registration, ['*'] allows any instance user. */
  register_groups: string[]
  /** Free text shown on the registration page after the install instructions. */
  register_note?: string
}

export const DEFAULT_GITLAB_URL = 'https://gitlab.com'

/** Normalizes a configured public URL to scheme://host[:port] with no path; throws when it is not http(s). */
export function normalizePublicUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw new Error(`Invalid public URL: ${raw}`) }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`Public URL must be http(s): ${raw}`)
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error(`Public URL must be just scheme://host[:port]: ${raw}`)
  }
  return u.origin
}

/** Normalizes a GitLab base URL: http(s), no credentials, query or fragment, no trailing slash. A subpath is kept. */
export function normalizeGitlabUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw new Error(`Invalid GitLab URL: ${raw}`) }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`GitLab URL must be http(s): ${raw}`)
  if (u.username || u.password || u.search || u.hash) throw new Error(`GitLab URL must not carry credentials, a query or a fragment: ${raw}`)
  return (u.origin + u.pathname).replace(/\/+$/, '')
}

function groupList(v: unknown): string[] | undefined {
  const items = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
  return items?.map(g => g.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean)
}

/** Merges the file's gitlab block with CODEBURN_TEAM_GITLAB_* env vars; undefined unless client_id and client_secret are set. */
function gitlabConfig(raw: unknown): GitlabConfig | undefined {
  const file = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const env = process.env
  const pick = (envName: string, key: string): string | undefined => {
    const e = env[envName]
    if (e !== undefined && e.trim() !== '') return e.trim()
    return typeof file[key] === 'string' && (file[key] as string).trim() ? (file[key] as string).trim() : undefined
  }
  const clientId = pick('CODEBURN_TEAM_GITLAB_CLIENT_ID', 'client_id')
  const clientSecret = pick('CODEBURN_TEAM_GITLAB_CLIENT_SECRET', 'client_secret')
  if (!clientId || !clientSecret) return undefined
  const envGroups = (name: string) => env[name] !== undefined && env[name]!.trim() !== '' ? groupList(env[name]) : undefined
  const note = env.CODEBURN_TEAM_GITLAB_REGISTER_NOTE !== undefined && env.CODEBURN_TEAM_GITLAB_REGISTER_NOTE.trim() !== ''
    ? env.CODEBURN_TEAM_GITLAB_REGISTER_NOTE
    : typeof file.register_note === 'string' ? file.register_note : ''
  return {
    url: normalizeGitlabUrl(pick('CODEBURN_TEAM_GITLAB_URL', 'url') ?? DEFAULT_GITLAB_URL),
    client_id: clientId,
    client_secret: clientSecret,
    admin_groups: envGroups('CODEBURN_TEAM_GITLAB_ADMIN_GROUPS') ?? groupList(file.admin_groups) ?? [],
    register_groups: envGroups('CODEBURN_TEAM_GITLAB_REGISTER_GROUPS') ?? groupList(file.register_groups) ?? [],
    ...(note.trim() ? { register_note: note.trim() } : {}),
  }
}

export const DEFAULT_CONFIG: TeamServerConfig = {
  accept_session_detail: false,
  accept_findings: false,
  accept_coaching: false,
  install_mode: 'manual',
  retention_days: 400,
  org_name: '',
  trust_proxy: false,
  ingest_spans_per_day: 5000,
}

export function resolveDataDir(flag?: string): string {
  const dir = resolve(flag ?? process.env.CODEBURN_TEAM_DATA_DIR ?? join(homedir(), '.codeburn-team'))
  mkdirSync(dir, { recursive: true })
  return dir
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name]?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false
  return undefined
}

/**
 * Environment overrides (CODEBURN_TEAM_ACCEPT_SESSION_DETAIL, CODEBURN_TEAM_ACCEPT_FINDINGS, CODEBURN_TEAM_ACCEPT_COACHING,
 * CODEBURN_TEAM_INSTALL_MODE, CODEBURN_TEAM_RETENTION_DAYS, CODEBURN_TEAM_ORG_NAME, CODEBURN_TEAM_PUBLIC_URL, CODEBURN_TEAM_TRUST_PROXY, CODEBURN_TEAM_INGEST_SPANS_PER_DAY, CODEBURN_TEAM_GITLAB_*) win over
 * team-server.json, so container deployments can be configured without editing a file inside the data volume.
 */
function applyEnv(cfg: TeamServerConfig, rawGitlab?: unknown): TeamServerConfig {
  const session = envBool('CODEBURN_TEAM_ACCEPT_SESSION_DETAIL')
  if (session !== undefined) cfg.accept_session_detail = session
  const findings = envBool('CODEBURN_TEAM_ACCEPT_FINDINGS')
  if (findings !== undefined) cfg.accept_findings = findings
  const coaching = envBool('CODEBURN_TEAM_ACCEPT_COACHING')
  if (coaching !== undefined) cfg.accept_coaching = coaching
  const mode = process.env.CODEBURN_TEAM_INSTALL_MODE?.trim().toLowerCase()
  if (isInstallMode(mode)) cfg.install_mode = mode
  const days = Number(process.env.CODEBURN_TEAM_RETENTION_DAYS)
  if (Number.isFinite(days) && days > 0) cfg.retention_days = Math.floor(days)
  const org = process.env.CODEBURN_TEAM_ORG_NAME
  if (org !== undefined && org !== '') cfg.org_name = org
  const publicUrl = process.env.CODEBURN_TEAM_PUBLIC_URL
  if (publicUrl !== undefined && publicUrl.trim() !== '') cfg.public_url = normalizePublicUrl(publicUrl)
  const trustProxy = envBool('CODEBURN_TEAM_TRUST_PROXY')
  if (trustProxy !== undefined) cfg.trust_proxy = trustProxy
  const perDay = process.env.CODEBURN_TEAM_INGEST_SPANS_PER_DAY?.trim()
  if (perDay && Number.isFinite(Number(perDay)) && Number(perDay) >= 0) cfg.ingest_spans_per_day = Math.floor(Number(perDay))
  const gitlab = gitlabConfig(rawGitlab)
  if (gitlab) cfg.gitlab = gitlab
  return cfg
}

/** Reads team-server.json, writing it with defaults when absent. Invalid fields fall back to defaults. */
export function loadConfig(dataDir: string): TeamServerConfig {
  const path = join(dataDir, 'team-server.json')
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf-8')
    return applyEnv({ ...DEFAULT_CONFIG })
  }
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
  } catch (err) {
    throw new Error(`Invalid ${path}: ${(err as Error).message}`)
  }
  const cfg: TeamServerConfig = { ...DEFAULT_CONFIG }
  if (typeof raw.accept_session_detail === 'boolean') cfg.accept_session_detail = raw.accept_session_detail
  if (typeof raw.accept_findings === 'boolean') cfg.accept_findings = raw.accept_findings
  if (typeof raw.accept_coaching === 'boolean') cfg.accept_coaching = raw.accept_coaching
  if (isInstallMode(raw.install_mode)) cfg.install_mode = raw.install_mode
  if (typeof raw.retention_days === 'number' && raw.retention_days > 0) cfg.retention_days = Math.floor(raw.retention_days)
  if (typeof raw.org_name === 'string') cfg.org_name = raw.org_name
  if (typeof raw.database_url === 'string' && raw.database_url) cfg.database_url = raw.database_url
  if (typeof raw.public_url === 'string' && raw.public_url.trim()) cfg.public_url = normalizePublicUrl(raw.public_url)
  if (typeof raw.trust_proxy === 'boolean') cfg.trust_proxy = raw.trust_proxy
  if (typeof raw.ingest_spans_per_day === 'number' && Number.isFinite(raw.ingest_spans_per_day) && raw.ingest_spans_per_day >= 0) {
    cfg.ingest_spans_per_day = Math.floor(raw.ingest_spans_per_day)
  }
  return applyEnv(cfg, raw.gitlab)
}

/** GitLab sign-in redirects back to public_url, never to a Host-derived URL, so it needs one. */
export function assertServeConfig(cfg: TeamServerConfig): void {
  if (cfg.gitlab && !cfg.public_url) {
    throw new Error('GitLab sign-in needs public_url (team-server.json, CODEBURN_TEAM_PUBLIC_URL or --public-url) for its redirect URI')
  }
}

export function resolveDatabaseUrl(flag: string | undefined, cfg: TeamServerConfig): string | undefined {
  return flag ?? process.env.CODEBURN_TEAM_DATABASE_URL ?? cfg.database_url
}
