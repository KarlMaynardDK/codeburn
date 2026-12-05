import { createHash, randomBytes } from 'node:crypto'

export type Row = Record<string, any>

/** Query runner. SQL uses `?` placeholders; the PostgreSQL adapter translates them. */
export interface Querier {
  all(sql: string, params?: unknown[]): Promise<Row[]>
}

/** Backend adapter implemented by store-sqlite.ts and store-postgres.ts. */
export interface Db extends Querier {
  readonly kind: 'sqlite' | 'postgres'
  tx<T>(fn: (q: Querier) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export function sha256hex(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

export function newSecret(prefix: 'cbe_' | 'cbd_' | 'cbv_' | 'cbs_'): string {
  return prefix + randomBytes(32).toString('base64url')
}

export function newId(prefix: string): string {
  return prefix + randomBytes(8).toString('hex')
}

export const SCHEMA_VERSION = 7

/**
 * Span columns added in schema v2, with their defaults. Spans stored before v2 read as zero, empty or
 * (request_weight) one, which is exactly what an older client meant by leaving the attribute out.
 */
function spanV2Columns(real: string, int: string): string[] {
  return [
    `speed TEXT NOT NULL DEFAULT 'unknown'`, `route TEXT NOT NULL DEFAULT ''`, `billing TEXT NOT NULL DEFAULT ''`,
    `cost_estimated ${int} NOT NULL DEFAULT 0`, `subscription_covered ${int} NOT NULL DEFAULT 0`,
    `reasoning ${int} NOT NULL DEFAULT 0`, `web_search ${int} NOT NULL DEFAULT 0`, `cache_write_1h ${int} NOT NULL DEFAULT 0`,
    `savings_usd ${real} NOT NULL DEFAULT 0`, `nano_aiu ${int} NOT NULL DEFAULT 0`, `request_weight ${int} NOT NULL DEFAULT 1`,
    `lines_added ${int} NOT NULL DEFAULT 0`, `lines_removed ${int} NOT NULL DEFAULT 0`, `tool_errors ${int} NOT NULL DEFAULT 0`,
    `interrupted ${int} NOT NULL DEFAULT 0`, `user_modified ${int} NOT NULL DEFAULT 0`,
    `active_ms ${int} NOT NULL DEFAULT 0`, `tool_wait_ms ${int} NOT NULL DEFAULT 0`,
    `turn_start ${int} NOT NULL DEFAULT 0`, `turn_has_edits ${int} NOT NULL DEFAULT 0`, `turn_retries ${int} NOT NULL DEFAULT 0`,
    `plan_mode ${int} NOT NULL DEFAULT 0`,
    `mcp_tools TEXT NOT NULL DEFAULT ''`, `skills TEXT NOT NULL DEFAULT ''`, `subagent_types TEXT NOT NULL DEFAULT ''`,
  ]
}

/** daily_usage is derived from spans, so a schema change drops and rebuilds it. */
function dailyUsageTable(real: string, int: string): string {
  const sums = ['input', 'output', 'reasoning', 'cache_read', 'cache_write', 'cache_write_1h', 'web_search'].map(c => `${c} ${int} NOT NULL`)
  const costs = ['cost_usd', 'estimated_cost_usd', 'covered_cost_usd', 'savings_usd'].map(c => `${c} ${real} NOT NULL`)
  const counts = ['nano_aiu', 'calls', 'lines_added', 'lines_removed', 'tool_errors', 'interrupted', 'user_modified', 'active_ms',
    'tool_wait_ms', 'turns', 'edit_turns', 'one_shot_turns', 'retries', 'plan_mode_calls', 'model_switches', 'model_switch_tokens'].map(c => `${c} ${int} NOT NULL`)
  return `CREATE TABLE IF NOT EXISTS daily_usage (person_id TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL, category TEXT NOT NULL, speed TEXT NOT NULL, route TEXT NOT NULL, billing TEXT NOT NULL, ${[...sums, ...costs, ...counts].join(', ')}, PRIMARY KEY (person_id, day, provider, model, project, category, speed, route, billing))`
}

/** Rolls spans up into daily_usage. `where` narrows the spans (empty for a full rebuild). */
function dailyUsageInsert(where: string): string {
  return `INSERT INTO daily_usage (person_id, day, provider, model, project, category, speed, route, billing, input, output, reasoning, cache_read, cache_write, cache_write_1h, web_search, cost_usd, estimated_cost_usd, covered_cost_usd, savings_usd, nano_aiu, calls, lines_added, lines_removed, tool_errors, interrupted, user_modified, active_ms, tool_wait_ms, turns, edit_turns, one_shot_turns, retries, plan_mode_calls, model_switches, model_switch_tokens)
    SELECT person_id, day, provider, model, project, category, speed, route, billing,
      SUM(input), SUM(output), SUM(reasoning), SUM(cache_read), SUM(cache_write), SUM(cache_write_1h), SUM(web_search), SUM(cost_usd),
      SUM(CASE WHEN cost_estimated = 1 THEN cost_usd ELSE 0 END), SUM(CASE WHEN subscription_covered = 1 THEN cost_usd ELSE 0 END),
      SUM(savings_usd), SUM(nano_aiu), SUM(request_weight), SUM(lines_added), SUM(lines_removed), SUM(tool_errors), SUM(interrupted),
      SUM(user_modified), SUM(active_ms), SUM(tool_wait_ms), SUM(turn_start), SUM(turn_start * turn_has_edits),
      SUM(CASE WHEN turn_start = 1 AND turn_has_edits = 1 AND turn_retries = 0 THEN 1 ELSE 0 END),
      SUM(turn_start * turn_has_edits * turn_retries), SUM(plan_mode),
      SUM(CASE WHEN model_switch_tokens > 0 THEN 1 ELSE 0 END), SUM(model_switch_tokens)
    FROM spans ${where} GROUP BY person_id, day, provider, model, project, category, speed, route, billing`
}

/** Statements that move a v1 database to v2. Tables new in v2 come from schemaStatements. */
function migrationV2(real: string, int: string): string[] {
  return [
    ...spanV2Columns(real, int).map(col => `ALTER TABLE spans ADD COLUMN ${col}`),
    `ALTER TABLE devices ADD COLUMN coverage_through TEXT`,
    // Recreated empty here: migrationV5, which always follows, drops it again and refills it from spans once they
    // have every column the rollup reads.
    `DROP TABLE daily_usage`,
    dailyUsageTable(real, int),
    `CREATE INDEX IF NOT EXISTS daily_usage_day ON daily_usage (day)`,
  ]
}

/**
 * Statements that move a v3 database to v4: the real project name of spans a member hid (the visible name is
 * 'unknown'), and a flag on git attribution rows whose project is hidden. hidden_projects comes from schemaStatements.
 * work_sessions only exists before v4 from v2 on; on a v1 database schemaStatements has just created it with the column.
 */
function migrationV4(int: string, from: number): string[] {
  return [
    `ALTER TABLE spans ADD COLUMN real_project TEXT`,
    ...(from >= 2 ? [`ALTER TABLE work_sessions ADD COLUMN hidden ${int} NOT NULL DEFAULT 0`] : []),
  ]
}

/**
 * Statements that move a v4 database to v5: the context tokens a call re-sent after a mid-session model switch, and
 * its daily rollup. daily_usage is derived, so it is dropped and rebuilt (older spans read as no switch).
 */
function migrationV5(real: string, int: string): string[] {
  return [
    `ALTER TABLE spans ADD COLUMN model_switch_tokens ${int} NOT NULL DEFAULT 0`,
    `DROP TABLE daily_usage`,
    dailyUsageTable(real, int),
    `CREATE INDEX IF NOT EXISTS daily_usage_day ON daily_usage (day)`,
    dailyUsageInsert(''),
  ]
}

/**
 * Statements that move a v5 database to v6: fleets. A fleet is one device credential that reports for many members
 * (the agents of a Paperclip host). Its enrollments and devices have person_id '' and a fleet_id; each member is an
 * ordinary people row with fleet_id and the member's id on the fleet's side (external_id). fleets comes from schemaStatements.
 */
async function migrationV6(q: Querier, kind: Db['kind']): Promise<void> {
  await addTextColumns(q, kind, [['enrollments', 'fleet_id'], ['devices', 'fleet_id'], ['people', 'fleet_id'], ['people', 'external_id']])
}

/**
 * Statements that move a v6 database to v7: whether a device's scheduled sync is paused waiting for the person to
 * accept again (what it would send changed), when it said so, and what changed.
 */
async function migrationV7(q: Querier, kind: Db['kind']): Promise<void> {
  await addTextColumns(q, kind, [['devices', 'sync_state'], ['devices', 'sync_state_at'], ['devices', 'sync_reason']])
}

/** Adds nullable TEXT columns that are not there yet (schemaStatements already creates them on a new database). */
async function addTextColumns(q: Querier, kind: Db['kind'], columns: ReadonlyArray<readonly [string, string]>): Promise<void> {
  const has = async (table: string, column: string) => (kind === 'postgres'
    ? await q.all(`SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`, [table, column])
    : await q.all(`SELECT 1 AS x FROM pragma_table_info(?) WHERE name = ?`, [table, column])).length > 0
  for (const [table, column] of columns) {
    if (!(await has(table, column))) await q.all(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
  }
}

/** Statements that move a v2 database to v3: the CLI version each device last reported. */
function migrationV3(): string[] {
  return [`ALTER TABLE devices ADD COLUMN client_version TEXT`]
}

/** Portable DDL with backend-specific numeric types, in the current (v3) shape. */
export function schemaStatements(real: string, int: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS schema_version (version ${int} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, team TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, fleet_id TEXT, external_id TEXT)`,
    `CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, cred_hash TEXT NOT NULL UNIQUE, label TEXT, client_device_id TEXT, created_at TEXT NOT NULL, last_seen TEXT, revoked_at TEXT, coverage_through TEXT, client_version TEXT, fleet_id TEXT, sync_state TEXT, sync_state_at TEXT, sync_reason TEXT)`,
    `CREATE TABLE IF NOT EXISTS enrollments (token_hash TEXT PRIMARY KEY, person_id TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, fleet_id TEXT)`,
    `CREATE TABLE IF NOT EXISTS fleets (id TEXT PRIMARY KEY, name TEXT NOT NULL, team TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT)`,
    // Teams a person may see and manage as a team admin. Additive: older servers ignore it.
    `CREATE TABLE IF NOT EXISTS team_admins (person_id TEXT NOT NULL, team TEXT NOT NULL, PRIMARY KEY (person_id, team))`,
    `CREATE TABLE IF NOT EXISTS viewers (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS viewer_sessions (token_hash TEXT PRIMARY KEY, viewer_id TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sso_sessions (token_hash TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, person_id TEXT, subject TEXT NOT NULL, email TEXT, expires_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS spans (span_id TEXT PRIMARY KEY, person_id TEXT NOT NULL, device_id TEXT NOT NULL, trace_id TEXT NOT NULL, ts TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL, category TEXT NOT NULL, input ${int} NOT NULL, output ${int} NOT NULL, cache_read ${int} NOT NULL, cache_write ${int} NOT NULL, cost_usd ${real} NOT NULL, detail_level TEXT NOT NULL, work_unit_id TEXT, session_role TEXT, call_count ${int}, session_duration_ms ${int}, ${spanV2Columns(real, int).join(', ')}, real_project TEXT, model_switch_tokens ${int} NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS spans_person_day ON spans (person_id, day)`,
    `CREATE INDEX IF NOT EXISTS spans_trace ON spans (person_id, trace_id)`,
    dailyUsageTable(real, int),
    `CREATE INDEX IF NOT EXISTS daily_usage_day ON daily_usage (day)`,
    // MCP tools, skills and subagent types per day; cost is the spend of the calls that used the name.
    `CREATE TABLE IF NOT EXISTS daily_names (person_id TEXT NOT NULL, day TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, calls ${int} NOT NULL, cost_usd ${real} NOT NULL, PRIMARY KEY (person_id, day, project, kind, name))`,
    `CREATE INDEX IF NOT EXISTS daily_names_day ON daily_names (day)`,
    `CREATE TABLE IF NOT EXISTS sessions (trace_id TEXT NOT NULL, person_id TEXT NOT NULL, project TEXT NOT NULL, started TEXT NOT NULL, duration_ms ${int} NOT NULL, calls ${int} NOT NULL, cost ${real} NOT NULL, PRIMARY KEY (person_id, trace_id))`,
    `CREATE TABLE IF NOT EXISTS findings (person_id TEXT PRIMARY KEY, captured_at TEXT NOT NULL, json TEXT NOT NULL)`,
    // One findings snapshot per person per day (the day's last), so the Insights table can show progress against an earlier day.
    `CREATE TABLE IF NOT EXISTS findings_history (person_id TEXT NOT NULL, day TEXT NOT NULL, captured_at TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (person_id, day))`,
    // The latest coaching snapshot per person (counts the client computed locally: corrections, time to first edit, rework).
    `CREATE TABLE IF NOT EXISTS coaching (person_id TEXT PRIMARY KEY, captured_at TEXT NOT NULL, json TEXT NOT NULL)`,
    // Git attribution (`codeburn sync push --attribution`): which repo and PRs a session worked on, and its commits.
    `CREATE TABLE IF NOT EXISTS work_sessions (person_id TEXT NOT NULL, trace_id TEXT NOT NULL, repo TEXT NOT NULL, project TEXT NOT NULL, started TEXT NOT NULL, ended TEXT NOT NULL, commit_count ${int} NOT NULL, pr_links TEXT NOT NULL, hidden ${int} NOT NULL DEFAULT 0, PRIMARY KEY (person_id, trace_id))`,
    // Projects a member chose to hide: their spans show as 'unknown' to everyone, admins included.
    `CREATE TABLE IF NOT EXISTS hidden_projects (person_id TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY (person_id, project))`,
    `CREATE TABLE IF NOT EXISTS work_commits (person_id TEXT NOT NULL, trace_id TEXT NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL, ts TEXT NOT NULL, in_main ${int} NOT NULL, was_reverted ${int} NOT NULL, PRIMARY KEY (person_id, trace_id, sha))`,
  ]
}

export async function migrate(db: Db): Promise<void> {
  const real = db.kind === 'postgres' ? 'DOUBLE PRECISION' : 'REAL'
  const int = db.kind === 'postgres' ? 'BIGINT' : 'INTEGER'
  await db.tx(async q => {
    if (db.kind === 'postgres') await q.all('SELECT pg_advisory_xact_lock(7203)')
    // Read the version before creating anything: on a v1 database the CREATE IF NOT EXISTS below skips the old tables.
    const hasVersionTable = db.kind === 'postgres'
      ? (await q.all(`SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'schema_version'`)).length > 0
      : (await q.all(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'`)).length > 0
    const stored = hasVersionTable ? (await q.all('SELECT version FROM schema_version'))[0] : undefined
    const from = stored ? Number(stored.version) : SCHEMA_VERSION
    if (from > SCHEMA_VERSION) throw new Error(`team-server: database schema v${from} is newer than this server (v${SCHEMA_VERSION}); upgrade codeburn`)
    for (const stmt of schemaStatements(real, int)) await q.all(stmt)
    if (from < 2) for (const stmt of migrationV2(real, int)) await q.all(stmt)
    if (from < 3) for (const stmt of migrationV3()) await q.all(stmt)
    if (from < 4) for (const stmt of migrationV4(int, from)) await q.all(stmt)
    if (from < 5) for (const stmt of migrationV5(real, int)) await q.all(stmt)
    if (from < 6) await migrationV6(q, db.kind)
    if (from < 7) await migrationV7(q, db.kind)
    // After the migrations: on an older database the column exists only once migrationV6 has run. NULLs never collide.
    await q.all(`CREATE UNIQUE INDEX IF NOT EXISTS people_fleet_member ON people (fleet_id, external_id)`)
    if (!stored) await q.all('INSERT INTO schema_version (version) VALUES (?)', [SCHEMA_VERSION])
    else if (from < SCHEMA_VERSION) await q.all('UPDATE schema_version SET version = ?', [SCHEMA_VERSION])
  })
}

/** What a hidden project is called in every rollup. A project can't be hidden under this name. */
export const HIDDEN_PROJECT = 'unknown'
export const PROJECT_MAX_LENGTH = 128
export const NAME_MAX_LENGTH = 100

async function hiddenProjectSet(q: Querier, personId: string): Promise<Set<string>> {
  return new Set((await q.all('SELECT project FROM hidden_projects WHERE person_id = ?', [personId])).map(r => String(r.project)))
}

/** Validates a display name: trimmed, 1-100 characters, no control characters. Null when invalid. */
export function cleanName(input: string): string | null {
  const name = input.trim()
  // eslint-disable-next-line no-control-regex
  return !name || name.length > NAME_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(name) ? null : name
}

/** Trims and de-duplicates project names to hide. Null when any is empty, too long or the reserved 'unknown'. */
export function cleanProjectNames(input: string[]): string[] | null {
  const out = new Set<string>()
  for (const raw of input) {
    const name = raw.trim()
    if (!name || name.length > PROJECT_MAX_LENGTH || name === HIDDEN_PROJECT) return null
    out.add(name)
  }
  return [...out]
}

export interface Fleet { id: string; name: string; team: string; source: string; revoked_at: string | null }

/** Members one fleet may hold, so a misbehaving fleet device can't create people without bound. */
export const MAX_FLEET_MEMBERS = 1000

export interface Person { id: string; name: string; email: string; team: string; revoked_at: string | null }

/** What a device's scheduled sync last reported: 'acceptance-required' = paused until the person accepts again. */
export type SyncState = 'ok' | 'acceptance-required'
export const SYNC_REASON_MAX_LENGTH = 300
export interface DeviceSyncState { sync_state: SyncState | null; sync_state_at: string | null; sync_reason: string | null }

/** A signed-in viewer. Viewer keys and GitLab admins see everything; members see only their own person. */
export type Viewer =
  | { name: string; role: 'admin' }
  | { name: string; role: 'member'; personId: string }
  | { name: string; role: 'team_admin'; personId: string; teams: string[] }
  | { name: string; role: 'registrant'; email: string }

export const TEAM_MAX_LENGTH = 64

/**
 * Validates a self-registered team name and reuses an existing team's spelling when the input differs only in
 * letter case or surrounding spaces. Null when the name is empty, too long or has control characters.
 */
export function canonicalTeam(input: string, existing: string[]): string | null {
  const team = input.trim()
  // eslint-disable-next-line no-control-regex
  if (!team || team.length > TEAM_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(team)) return null
  const key = team.toLowerCase()
  return existing.find(t => t.trim().toLowerCase() === key) ?? team
}

export interface SpanRecord {
  span_id: string
  /** Set by the store when the owner hid this project: the real name, while `project` reads 'unknown'. */
  real_project?: string | null
  trace_id: string
  ts: string
  provider: string
  model: string
  project: string
  category: string
  input: number
  output: number
  cache_read: number
  cache_write: number
  cost_usd: number
  detail_level: 'summary' | 'sessions'
  work_unit_id: string | null
  session_role: string | null
  call_count: number | null
  session_duration_ms: number | null
  speed: string
  /** Billing route id; empty for a direct call. */
  route: string
  /** 'metered', 'subscription', or empty when unknown. */
  billing: string
  cost_estimated: boolean
  subscription_covered: boolean
  reasoning: number
  web_search: number
  cache_write_1h: number
  savings_usd: number
  nano_aiu: number
  /** Requests this span stands for: 0 for supplementary accounting, N for a daily aggregate, else 1. */
  request_weight: number
  lines_added: number
  lines_removed: number
  tool_errors: number
  interrupted: boolean
  user_modified: boolean
  active_ms: number
  tool_wait_ms: number
  turn_start: boolean
  turn_has_edits: boolean
  turn_retries: number
  plan_mode: boolean
  mcp_tools: string[]
  skills: string[]
  subagent_types: string[]
  /** Context tokens re-sent on the first call after a warm-cache model switch; absent or 0 otherwise. */
  model_switch_tokens?: number
}

/** One `codeburn.session.attribution` span: the repo, PR links and commit count of a session. */
export interface WorkSessionRecord {
  trace_id: string
  repo: string
  project: string
  started: string
  ended: string
  commit_count: number
  pr_links: string[]
}

/** One `codeburn.commit` span. */
export interface WorkCommitRecord {
  trace_id: string
  repo: string
  sha: string
  ts: string
  in_main: boolean
  was_reverted: boolean
}

/** spans columns in insert order, after span_id, person_id and device_id. */
const SPAN_COLUMNS = [
  'trace_id', 'ts', 'day', 'provider', 'model', 'project', 'category', 'input', 'output', 'cache_read', 'cache_write', 'cost_usd',
  'detail_level', 'work_unit_id', 'session_role', 'call_count', 'session_duration_ms', 'speed', 'route', 'billing', 'cost_estimated',
  'subscription_covered', 'reasoning', 'web_search', 'cache_write_1h', 'savings_usd', 'nano_aiu', 'request_weight', 'lines_added',
  'lines_removed', 'tool_errors', 'interrupted', 'user_modified', 'active_ms', 'tool_wait_ms', 'turn_start', 'turn_has_edits',
  'turn_retries', 'plan_mode', 'mcp_tools', 'skills', 'subagent_types', 'real_project', 'model_switch_tokens',
] as const

const bit = (b: boolean) => (b ? 1 : 0)
const nameList = (names: string[]) => (names.length > 0 ? JSON.stringify(names) : '')

function spanValues(s: SpanRecord, day: string): unknown[] {
  return [
    s.trace_id, s.ts, day, s.provider, s.model, s.project, s.category, s.input, s.output, s.cache_read, s.cache_write, s.cost_usd,
    s.detail_level, s.work_unit_id, s.session_role, s.call_count, s.session_duration_ms, s.speed, s.route, s.billing, bit(s.cost_estimated),
    bit(s.subscription_covered), s.reasoning, s.web_search, s.cache_write_1h, s.savings_usd, s.nano_aiu, s.request_weight, s.lines_added,
    s.lines_removed, s.tool_errors, bit(s.interrupted), bit(s.user_modified), s.active_ms, s.tool_wait_ms, bit(s.turn_start), bit(s.turn_has_edits),
    s.turn_retries, bit(s.plan_mode), nameList(s.mcp_tools), nameList(s.skills), nameList(s.subagent_types), s.real_project ?? null,
    s.model_switch_tokens ?? 0,
  ]
}

const NAME_KINDS = [['mcp_tools', 'mcp'], ['skills', 'skill'], ['subagent_types', 'subagent']] as const

function parseNames(json: unknown): string[] {
  if (typeof json !== 'string' || !json) return []
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const nowIso = () => new Date().toISOString()
const WEEK_MS = 7 * 86_400_000
const SESSION_TTL_MS = 12 * 3600_000

type RegisterError = 'not_registrant' | 'invalid_team' | 'email_taken'
class RegisterFailure extends Error {
  constructor(readonly code: RegisterError) { super(code) }
}

/**
 * All persistence operations. One implementation over the portable `Db` adapter;
 * backend differences (placeholders, numeric types, transactions) live in the adapters.
 */
export class Store {
  constructor(readonly db: Db) {}

  all(sql: string, params: unknown[] = []): Promise<Row[]> { return this.db.all(sql, params) }
  close(): Promise<void> { return this.db.close() }

  // ---- people / enrollment ----

  async addPerson(p: { name: string; email: string; team: string }, tokenTtlMs = WEEK_MS): Promise<{ person: Person; enrollmentToken: string }> {
    const id = newId('p_')
    await this.all('INSERT INTO people (id, name, email, team, created_at) VALUES (?, ?, ?, ?, ?)', [id, p.name, p.email, p.team, nowIso()])
    const enrollmentToken = await this.createEnrollment(id, tokenTtlMs)
    return { person: { id, ...p, revoked_at: null }, enrollmentToken }
  }

  /**
   * Admin-created person: validates the fields the way self-registration does (team spelling reuses an existing team),
   * refuses an email already in use, and issues the first enrollment token.
   */
  async createPerson(input: { name: string; email: string; team: string }, ttlMs = WEEK_MS):
    Promise<{ person: Person; enrollmentToken: string; expiresAt: string } | { error: 'invalid_name' | 'invalid_email' | 'invalid_team' | 'email_taken' }> {
    const name = cleanName(input.name)
    if (!name) return { error: 'invalid_name' }
    const email = input.email.trim()
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'invalid_email' }
    const team = canonicalTeam(input.team, await this.distinctTeams())
    if (!team) return { error: 'invalid_team' }
    try {
      return await this.db.tx(async q => {
        if (this.db.kind === 'postgres') await q.all('SELECT pg_advisory_xact_lock(7204)')
        if ((await q.all('SELECT id FROM people WHERE lower(email) = ?', [email.toLowerCase()])).length > 0) throw new RegisterFailure('email_taken')
        const id = newId('p_')
        await q.all('INSERT INTO people (id, name, email, team, created_at) VALUES (?, ?, ?, ?, ?)', [id, name, email, team, nowIso()])
        const enrollmentToken = newSecret('cbe_')
        const expiresAt = new Date(Date.now() + ttlMs).toISOString()
        await q.all('INSERT INTO enrollments (token_hash, person_id, expires_at) VALUES (?, ?, ?)', [sha256hex(enrollmentToken), id, expiresAt])
        return { person: { id, name, email, team, revoked_at: null }, enrollmentToken, expiresAt }
      })
    } catch (err) {
      if (err instanceof RegisterFailure) return { error: 'email_taken' }
      throw err
    }
  }

  async createEnrollment(personId: string, ttlMs = WEEK_MS): Promise<string> {
    const token = newSecret('cbe_')
    await this.all('INSERT INTO enrollments (token_hash, person_id, expires_at) VALUES (?, ?, ?)',
      [sha256hex(token), personId, new Date(Date.now() + ttlMs).toISOString()])
    return token
  }

  /** Invalidates unused enrollment tokens and issues a fresh one. Null when the person is unknown or revoked. */
  async rotateEnrollment(personId: string, ttlMs?: number): Promise<string | null> {
    const rows = await this.all('SELECT id FROM people WHERE id = ? AND revoked_at IS NULL', [personId])
    if (rows.length === 0) return null
    await this.all('DELETE FROM enrollments WHERE person_id = ? AND used_at IS NULL', [personId])
    return this.createEnrollment(personId, ttlMs)
  }

  async peopleByEmail(email: string): Promise<Array<{ id: string; revoked_at: string | null }>> {
    // People created without an email (and fleet members) store ''; an empty address never identifies anyone.
    if (!email.trim()) return []
    const rows = await this.all('SELECT id, revoked_at FROM people WHERE lower(email) = ?', [email.trim().toLowerCase()])
    return rows.map(r => ({ id: r.id as string, revoked_at: r.revoked_at ?? null }))
  }

  /** Team names in use by active people, sorted. */
  async distinctTeams(): Promise<string[]> {
    const rows = await this.all(`SELECT DISTINCT team FROM people WHERE revoked_at IS NULL AND team <> '' ORDER BY team`)
    return rows.map(r => r.team as string)
  }

  async getPerson(id: string): Promise<Person | null> {
    const r = (await this.all('SELECT id, name, email, team, revoked_at FROM people WHERE id = ?', [id]))[0]
    return r ? { id: r.id, name: r.name, email: r.email, team: r.team, revoked_at: r.revoked_at ?? null } : null
  }

  // ---- team admins ----

  /** Teams a person administers, sorted. */
  async teamsAdministered(personId: string): Promise<string[]> {
    const rows = await this.all('SELECT team FROM team_admins WHERE person_id = ? ORDER BY team', [personId])
    return rows.map(r => r.team as string)
  }

  /** Every grant, for the admin People page: person id to teams. */
  async listTeamAdmins(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    for (const r of await this.all('SELECT person_id, team FROM team_admins ORDER BY team')) (out[r.person_id as string] ??= []).push(r.team as string)
    return out
  }

  /**
   * Replaces the teams a person administers; an empty list revokes. Team spelling follows an existing team. Null when
   * the person is unknown or revoked, or a team name is invalid.
   */
  async setTeamAdmin(personId: string, teams: string[]): Promise<string[] | { error: 'not_found' | 'invalid_team' }> {
    const person = await this.getPerson(personId)
    if (!person || person.revoked_at) return { error: 'not_found' }
    const known = await this.distinctTeams()
    const clean = new Set<string>()
    for (const t of teams) {
      const c = canonicalTeam(t, known)
      if (!c) return { error: 'invalid_team' }
      clean.add(c)
    }
    await this.db.tx(async q => {
      await q.all('DELETE FROM team_admins WHERE person_id = ?', [personId])
      for (const t of clean) await q.all('INSERT INTO team_admins (person_id, team) VALUES (?, ?)', [personId, t])
    })
    return [...clean].sort()
  }

  /**
   * Turns a registrant session into a person with a fresh enrollment token, and upgrades the session to member.
   * Atomic: a double submit or a concurrent registration for the same email cannot create two people.
   */
  async registerSelf(sessionToken: string, teamInput: string, ttlMs = WEEK_MS):
    Promise<{ person: Person; enrollmentToken: string; expiresAt: string } | { error: RegisterError }> {
    const now = nowIso()
    try {
      return await this.db.tx(async q => {
        if (this.db.kind === 'postgres') await q.all('SELECT pg_advisory_xact_lock(7204)')
        const id = newId('p_')
        // Claiming the session first serialises a double submit on the same session.
        const claimed = await q.all(
          `UPDATE sso_sessions SET role = 'member', person_id = ?
           WHERE token_hash = ? AND role = 'registrant' AND expires_at > ? RETURNING name, email`, [id, sha256hex(sessionToken), now])
        if (claimed.length === 0) throw new RegisterFailure('not_registrant')
        const name = claimed[0]!.name as string
        const email = claimed[0]!.email as string
        const teams = (await q.all(`SELECT DISTINCT team FROM people WHERE revoked_at IS NULL AND team <> ''`)).map(r => r.team as string)
        const team = canonicalTeam(teamInput, teams)
        if (!team) throw new RegisterFailure('invalid_team')
        if ((await q.all('SELECT id FROM people WHERE lower(email) = ?', [email.toLowerCase()])).length > 0) throw new RegisterFailure('email_taken')
        await q.all('INSERT INTO people (id, name, email, team, created_at) VALUES (?, ?, ?, ?, ?)', [id, name, email, team, now])
        const enrollmentToken = newSecret('cbe_')
        const expiresAt = new Date(Date.now() + ttlMs).toISOString()
        await q.all('INSERT INTO enrollments (token_hash, person_id, expires_at) VALUES (?, ?, ?)', [sha256hex(enrollmentToken), id, expiresAt])
        await q.all('UPDATE sso_sessions SET email = NULL WHERE token_hash = ?', [sha256hex(sessionToken)])
        return { person: { id, name, email, team, revoked_at: null }, enrollmentToken, expiresAt }
      })
    } catch (err) {
      if (err instanceof RegisterFailure) return { error: err.code }
      throw err
    }
  }

  /**
   * Atomically consumes a one-time token and mints a device credential. A fleet token mints a fleet device, whose
   * response names the fleet instead of a person.
   */
  async enroll(token: string, label: string | null, clientDeviceId: string | null):
    Promise<{ credential: string; device_id: string; person: { name: string; email: string } } | { credential: string; device_id: string; fleet: { name: string } } | null> {
    const now = nowIso()
    return this.db.tx(async q => {
      const used = await q.all(
        `UPDATE enrollments SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
         AND (person_id IN (SELECT id FROM people WHERE revoked_at IS NULL)
              OR fleet_id IN (SELECT id FROM fleets WHERE revoked_at IS NULL)) RETURNING person_id, fleet_id`,
        [now, sha256hex(token), now])
      if (used.length === 0) return null
      const personId = used[0]!.person_id as string
      const fleetId = (used[0]!.fleet_id as string | null) ?? null
      const credential = newSecret('cbd_')
      const deviceId = newId('d_')
      await q.all('INSERT INTO devices (id, person_id, cred_hash, label, client_device_id, created_at, last_seen, fleet_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [deviceId, fleetId ? '' : personId, sha256hex(credential), label, clientDeviceId, now, now, fleetId])
      if (fleetId) {
        const fleet = (await q.all('SELECT name FROM fleets WHERE id = ?', [fleetId]))[0]!
        return { credential, device_id: deviceId, fleet: { name: fleet.name as string } }
      }
      const person = (await q.all('SELECT name, email FROM people WHERE id = ?', [personId]))[0]!
      return { credential, device_id: deviceId, person: { name: person.name as string, email: person.email as string } }
    })
  }

  // ---- fleets ----

  /** A fleet: one credential that reports for many members. Returns its first enrollment token. */
  async addFleet(f: { name: string; team: string; source: string }, tokenTtlMs = WEEK_MS):
    Promise<{ fleet: Fleet; enrollmentToken: string } | { error: 'invalid_name' | 'invalid_team' | 'invalid_source' }> {
    const name = cleanName(f.name)
    if (!name) return { error: 'invalid_name' }
    const team = canonicalTeam(f.team, await this.distinctTeams())
    if (!team) return { error: 'invalid_team' }
    const source = f.source.trim().toLowerCase()
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(source)) return { error: 'invalid_source' }
    const id = newId('f_')
    await this.all('INSERT INTO fleets (id, name, team, source, created_at) VALUES (?, ?, ?, ?, ?)', [id, name, team, source, nowIso()])
    const enrollmentToken = await this.createFleetEnrollment(id, tokenTtlMs)
    return { fleet: { id, name, team, source, revoked_at: null }, enrollmentToken }
  }

  private async createFleetEnrollment(fleetId: string, ttlMs: number): Promise<string> {
    const token = newSecret('cbe_')
    await this.all("INSERT INTO enrollments (token_hash, person_id, expires_at, fleet_id) VALUES (?, '', ?, ?)",
      [sha256hex(token), new Date(Date.now() + ttlMs).toISOString(), fleetId])
    return token
  }

  /** Invalidates unused tokens of a fleet and issues a fresh one. Null when the fleet is unknown or revoked. */
  async rotateFleetEnrollment(fleetId: string, ttlMs = WEEK_MS): Promise<string | null> {
    if ((await this.all('SELECT id FROM fleets WHERE id = ? AND revoked_at IS NULL', [fleetId])).length === 0) return null
    await this.all('DELETE FROM enrollments WHERE fleet_id = ? AND used_at IS NULL', [fleetId])
    return this.createFleetEnrollment(fleetId, ttlMs)
  }

  async listFleets(): Promise<Array<Fleet & { members: number; devices: number }>> {
    const fleets = await this.all('SELECT id, name, team, source, revoked_at FROM fleets ORDER BY created_at, id')
    const members = await this.all('SELECT fleet_id, COUNT(*) AS n FROM people WHERE fleet_id IS NOT NULL AND revoked_at IS NULL GROUP BY fleet_id')
    const devices = await this.all('SELECT fleet_id, COUNT(*) AS n FROM devices WHERE fleet_id IS NOT NULL AND revoked_at IS NULL GROUP BY fleet_id')
    const count = (rows: Row[], id: string) => Number(rows.find(r => r.fleet_id === id)?.n ?? 0)
    return fleets.map(f => ({ id: f.id, name: f.name, team: f.team, source: f.source, revoked_at: f.revoked_at ?? null, members: count(members, f.id), devices: count(devices, f.id) }))
  }

  /**
   * The person a fleet member is, created on first sight. The name follows what the fleet reports and the team is the
   * fleet's. Null when that member was revoked (a revoked agent is never recreated), the fleet is gone, the name is
   * unusable, or the fleet already holds MAX_FLEET_MEMBERS members.
   */
  async resolveFleetMember(fleetId: string, externalId: string, name: string): Promise<string | null> {
    const display = cleanName(name)
    if (!display) return null
    return this.db.tx(async q => {
      if (this.db.kind === 'postgres') await q.all('SELECT pg_advisory_xact_lock(7205)')
      const fleet = (await q.all('SELECT team FROM fleets WHERE id = ? AND revoked_at IS NULL', [fleetId]))[0]
      if (!fleet) return null
      const found = (await q.all('SELECT id, name, revoked_at FROM people WHERE fleet_id = ? AND external_id = ?', [fleetId, externalId]))[0]
      if (found) {
        if (found.revoked_at) return null
        if (found.name !== display) await q.all('UPDATE people SET name = ? WHERE id = ?', [display, found.id])
        return found.id as string
      }
      const [c] = await q.all('SELECT COUNT(*) AS n FROM people WHERE fleet_id = ?', [fleetId])
      if (Number(c?.n ?? 0) >= MAX_FLEET_MEMBERS) return null
      const id = newId('p_')
      // An empty email keeps agents out of email matching (SSO sign-in, self-registration).
      await q.all('INSERT INTO people (id, name, email, team, created_at, fleet_id, external_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, display, '', fleet.team, nowIso(), fleetId, externalId])
      return id
    })
  }

  /** Authenticates a device credential and stamps last_seen, plus the CLI version the device reports (when it sends one). A fleet device has personId '' and a fleetId. */
  async authenticateDevice(credential: string, clientVersion?: string | null): Promise<{ deviceId: string; personId: string; fleetId?: string } | null> {
    if (!credential.startsWith('cbd_')) return null
    const rows = await this.all(
      `SELECT d.id AS device_id, d.person_id AS person_id, d.fleet_id AS fleet_id FROM devices d
       WHERE d.cred_hash = ? AND d.revoked_at IS NULL
         AND ((d.fleet_id IS NULL AND d.person_id IN (SELECT id FROM people WHERE revoked_at IS NULL))
              OR d.fleet_id IN (SELECT id FROM fleets WHERE revoked_at IS NULL))`, [sha256hex(credential)])
    if (rows.length === 0) return null
    if (clientVersion) await this.all('UPDATE devices SET last_seen = ?, client_version = ? WHERE id = ?', [nowIso(), clientVersion, rows[0]!.device_id])
    else await this.all('UPDATE devices SET last_seen = ? WHERE id = ?', [nowIso(), rows[0]!.device_id])
    const fleetId = (rows[0]!.fleet_id as string | null) ?? undefined
    return { deviceId: rows[0]!.device_id as string, personId: rows[0]!.person_id as string, ...(fleetId ? { fleetId } : {}) }
  }

  async listPeople(): Promise<Array<Person & { fleet_id: string | null; devices: Array<{ id: string; label: string | null; last_seen: string | null; revoked_at: string | null; client_version: string | null } & DeviceSyncState> }>> {
    const people = await this.all('SELECT id, name, email, team, revoked_at, fleet_id FROM people ORDER BY created_at, id')
    const devices = await this.all('SELECT id, person_id, label, last_seen, revoked_at, client_version, sync_state, sync_state_at, sync_reason FROM devices ORDER BY created_at, id')
    return people.map(p => ({
      id: p.id, name: p.name, email: p.email, team: p.team, revoked_at: p.revoked_at ?? null, fleet_id: p.fleet_id ?? null,
      devices: devices.filter(d => d.person_id === p.id).map(d => ({
        id: d.id, label: d.label ?? null, last_seen: d.last_seen ?? null, revoked_at: d.revoked_at ?? null, client_version: d.client_version ?? null,
        sync_state: d.sync_state ?? null, sync_state_at: d.sync_state_at ?? null, sync_reason: d.sync_reason ?? null,
      })),
    }))
  }

  /**
   * Records what a device's scheduled sync reported about itself. 'acceptance-required' means it stopped pushing until
   * the person accepts again, so the dashboard can show why its usage stopped arriving.
   */
  async setSyncState(deviceId: string, state: SyncState, reason: string | null): Promise<void> {
    await this.all('UPDATE devices SET sync_state = ?, sync_state_at = ?, sync_reason = ? WHERE id = ?',
      [state, nowIso(), state === 'ok' ? null : (reason ?? '').slice(0, SYNC_REASON_MAX_LENGTH) || null, deviceId])
  }

  /** A device that pushes usage is syncing again: clears a pause it reported. One cheap no-op write when it wasn't paused. */
  async clearSyncPause(deviceId: string): Promise<void> {
    await this.all(`UPDATE devices SET sync_state = 'ok', sync_state_at = ?, sync_reason = NULL WHERE id = ? AND sync_state = 'acceptance-required'`, [nowIso(), deviceId])
  }

  /** Active devices whose scheduled sync is paused waiting for acceptance, keyed by person. */
  async pausedDevices(personId?: string): Promise<Map<string, Array<{ device_id: string; label: string | null; since: string | null; reason: string | null }>>> {
    const rows = await this.all(
      `SELECT id, person_id, label, sync_state_at, sync_reason FROM devices
       WHERE revoked_at IS NULL AND fleet_id IS NULL AND sync_state = 'acceptance-required'${personId ? ' AND person_id = ?' : ''}
       ORDER BY sync_state_at, id`, personId ? [personId] : [])
    const out = new Map<string, Array<{ device_id: string; label: string | null; since: string | null; reason: string | null }>>()
    for (const r of rows) {
      const list = out.get(r.person_id) ?? []
      list.push({ device_id: r.id, label: r.label ?? null, since: r.sync_state_at ?? null, reason: r.sync_reason ?? null })
      out.set(r.person_id, list)
    }
    return out
  }

  /** Revokes a person (and implicitly all their devices), a fleet, a single device, or a viewer key and its sessions. */
  async revoke(id: string): Promise<'person' | 'device' | 'fleet' | 'viewer' | null> {
    const now = nowIso()
    const v = await this.all('UPDATE viewers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', [now, id])
    if (v.length > 0) {
      await this.all('DELETE FROM viewer_sessions WHERE viewer_id = ?', [id])
      return 'viewer'
    }
    const f = await this.all('UPDATE fleets SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', [now, id])
    if (f.length > 0) {
      await this.all('DELETE FROM enrollments WHERE fleet_id = ? AND used_at IS NULL', [id])
      await this.all('UPDATE devices SET revoked_at = ? WHERE fleet_id = ? AND revoked_at IS NULL', [now, id])
      return 'fleet'
    }
    const p = await this.all('UPDATE people SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', [now, id])
    if (p.length > 0) {
      await this.all('DELETE FROM enrollments WHERE person_id = ? AND used_at IS NULL', [id])
      return 'person'
    }
    const d = await this.all('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', [now, id])
    return d.length > 0 ? 'device' : null
  }

  /**
   * Moves everything one person owns (spans and their rollups, sessions, git attribution, devices, viewer
   * sessions, findings) onto another, then revokes the source person so its email can't register again.
   * Span ids are unique across people, so the move can't collide; per-person keys that could (sessions,
   * attribution, findings) keep the target's row. Returns null when either person is unknown, the same, or
   * the target is revoked.
   */
  async mergePerson(fromId: string, toId: string): Promise<{ spans: number; devices: number; days: number } | null> {
    if (fromId === toId) return null
    const found = await this.all('SELECT id, revoked_at FROM people WHERE id IN (?, ?)', [fromId, toId])
    const from = found.find(r => r.id === fromId)
    const to = found.find(r => r.id === toId)
    if (!from || !to || to.revoked_at) return null
    return this.db.tx(async q => {
      const dayRows = await q.all('SELECT DISTINCT day FROM spans WHERE person_id = ?', [fromId])
      const days = dayRows.map(r => String(r.day))
      const traceRows = await q.all('SELECT DISTINCT trace_id FROM spans WHERE person_id = ?', [fromId])
      const moved = await q.all('UPDATE spans SET person_id = ? WHERE person_id = ? RETURNING span_id', [toId, fromId])
      // Rollups are derived from spans, so drop the source's and rebuild the target's affected days.
      await q.all('DELETE FROM daily_usage WHERE person_id = ?', [fromId])
      await q.all('DELETE FROM daily_names WHERE person_id = ?', [fromId])
      for (const day of days) {
        await q.all('DELETE FROM daily_usage WHERE person_id = ? AND day = ?', [toId, day])
        await q.all(dailyUsageInsert('WHERE person_id = ? AND day = ?'), [toId, day])
        await this.rebuildDailyNames(q, toId, day)
      }
      await q.all('DELETE FROM sessions WHERE person_id = ?', [fromId])
      for (const t of traceRows) {
        const trace = String(t.trace_id)
        await q.all('DELETE FROM sessions WHERE person_id = ? AND trace_id = ?', [toId, trace])
        await q.all(
          `INSERT INTO sessions (trace_id, person_id, project, started, duration_ms, calls, cost)
           SELECT trace_id, person_id, MAX(project), MIN(ts), COALESCE(MAX(session_duration_ms), 0), SUM(request_weight), SUM(cost_usd)
           FROM spans WHERE person_id = ? AND trace_id = ? AND detail_level = 'sessions' GROUP BY trace_id, person_id`, [toId, trace])
      }
      await q.all(
        `INSERT INTO work_sessions (person_id, trace_id, repo, project, started, ended, commit_count, pr_links, hidden)
         SELECT ?, trace_id, repo, project, started, ended, commit_count, pr_links, hidden FROM work_sessions WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id, trace_id) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM work_sessions WHERE person_id = ?', [fromId])
      // Spans keep their real_project when they move, so the target must hide the same projects.
      await q.all(
        `INSERT INTO hidden_projects (person_id, project) SELECT ?, project FROM hidden_projects WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id, project) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM hidden_projects WHERE person_id = ?', [fromId])
      await q.all(
        `INSERT INTO work_commits (person_id, trace_id, repo, sha, ts, in_main, was_reverted)
         SELECT ?, trace_id, repo, sha, ts, in_main, was_reverted FROM work_commits WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id, trace_id, sha) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM work_commits WHERE person_id = ?', [fromId])
      await q.all(
        `INSERT INTO findings (person_id, captured_at, json)
         SELECT ?, captured_at, json FROM findings WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM findings WHERE person_id = ?', [fromId])
      await q.all(
        `INSERT INTO findings_history (person_id, day, captured_at, json)
         SELECT ?, day, captured_at, json FROM findings_history WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id, day) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM findings_history WHERE person_id = ?', [fromId])
      await q.all(
        `INSERT INTO coaching (person_id, captured_at, json)
         SELECT ?, captured_at, json FROM coaching WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM coaching WHERE person_id = ?', [fromId])
      await q.all(
        `INSERT INTO team_admins (person_id, team) SELECT ?, team FROM team_admins WHERE person_id = ? AND 1=1
         ON CONFLICT (person_id, team) DO NOTHING`, [toId, fromId])
      await q.all('DELETE FROM team_admins WHERE person_id = ?', [fromId])
      const devices = await q.all('UPDATE devices SET person_id = ? WHERE person_id = ? RETURNING id', [toId, fromId])
      await q.all('UPDATE sso_sessions SET person_id = ? WHERE person_id = ?', [toId, fromId])
      await q.all('DELETE FROM enrollments WHERE person_id = ? AND used_at IS NULL', [fromId])
      await q.all('UPDATE people SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [nowIso(), fromId])
      return { spans: moved.length, devices: devices.length, days: days.length }
    })
  }

  /**
   * Permanently deletes a person and every row they own. Without `force` it refuses while the person still has
   * usage (merge them first). Deleting also frees their email, so they could register again.
   */
  async deletePerson(id: string, force = false): Promise<{ deleted: true; spans: number } | { deleted: false; reason: 'unknown' | 'has_usage'; spans: number }> {
    const found = await this.all('SELECT id FROM people WHERE id = ?', [id])
    if (found.length === 0) return { deleted: false, reason: 'unknown', spans: 0 }
    return this.db.tx(async q => {
      const [c] = await q.all('SELECT COUNT(*) AS n FROM spans WHERE person_id = ?', [id])
      const spans = Number(c?.n ?? 0)
      if (spans > 0 && !force) return { deleted: false as const, reason: 'has_usage' as const, spans }
      for (const t of ['spans', 'daily_usage', 'daily_names', 'sessions', 'findings', 'findings_history', 'coaching', 'work_sessions', 'work_commits', 'hidden_projects', 'team_admins', 'devices', 'enrollments', 'sso_sessions']) {
        await q.all(`DELETE FROM ${t} WHERE person_id = ?`, [id])
      }
      await q.all('DELETE FROM people WHERE id = ?', [id])
      return { deleted: true as const, spans }
    })
  }

  // ---- member profile ----

  /**
   * Changes a person's own name and/or team. A team that differs from an existing one only in case or spacing takes
   * the existing spelling. The name also updates their open sign-in sessions, so the header shows it at once.
   */
  async updateProfile(personId: string, change: { name?: string; team?: string }): Promise<{ name: string; team: string } | { error: 'invalid_name' | 'invalid_team' | 'not_found' }> {
    const person = await this.getPerson(personId)
    if (!person || person.revoked_at) return { error: 'not_found' }
    let name = person.name
    let team = person.team
    if (change.name !== undefined) {
      const cleaned = cleanName(change.name)
      if (!cleaned) return { error: 'invalid_name' }
      name = cleaned
    }
    if (change.team !== undefined) {
      const cleaned = canonicalTeam(change.team, await this.distinctTeams())
      if (!cleaned) return { error: 'invalid_team' }
      team = cleaned
    }
    await this.db.tx(async q => {
      await q.all('UPDATE people SET name = ?, team = ? WHERE id = ?', [name, team, personId])
      await q.all(`UPDATE sso_sessions SET name = ? WHERE person_id = ? AND role = 'member'`, [name, personId])
    })
    return { name, team }
  }

  /** Every project a person has sent usage for (real names, hidden or not) plus any they hid ahead of time. Owner view only. */
  async memberProjects(personId: string): Promise<Array<{ project: string; hidden: boolean; cost: number }>> {
    const rows = await this.all(
      `SELECT COALESCE(real_project, project) AS name, SUM(cost_usd) AS cost FROM spans WHERE person_id = ? GROUP BY COALESCE(real_project, project)`, [personId])
    const hidden = await hiddenProjectSet(this, personId)
    const out = new Map<string, { project: string; hidden: boolean; cost: number }>()
    for (const r of rows) {
      const project = String(r.name)
      if (project === HIDDEN_PROJECT) continue
      out.set(project, { project, hidden: hidden.has(project), cost: Number(r.cost) })
    }
    for (const project of hidden) if (!out.has(project)) out.set(project, { project, hidden: true, cost: 0 })
    return [...out.values()].sort((a, b) => b.cost - a.cost || a.project.localeCompare(b.project))
  }

  /**
   * Replaces the set of projects a person hides. Newly hidden projects are renamed to 'unknown' in everything
   * already stored (spans, daily totals, names, sessions, git attribution); projects no longer hidden get their
   * real names back. Returns false when a name is invalid.
   */
  async setHiddenProjects(personId: string, names: string[]): Promise<boolean> {
    const cleaned = cleanProjectNames(names)
    if (!cleaned) return false
    const next = new Set(cleaned)
    await this.db.tx(async q => {
      const current = await hiddenProjectSet(q, personId)
      const days = new Set<string>()
      const traces = new Set<string>()
      const note = async (where: string, params: unknown[]) => {
        for (const r of await q.all(`SELECT DISTINCT day, trace_id FROM spans WHERE person_id = ? AND ${where}`, [personId, ...params])) {
          days.add(String(r.day))
          traces.add(String(r.trace_id))
        }
      }
      for (const project of next) {
        if (current.has(project)) continue
        await note('project = ? AND real_project IS NULL', [project])
        await q.all(`UPDATE spans SET real_project = project, project = ? WHERE person_id = ? AND project = ? AND real_project IS NULL`, [HIDDEN_PROJECT, personId, project])
        await q.all('UPDATE work_sessions SET hidden = 1 WHERE person_id = ? AND project = ?', [personId, project])
        await q.all('INSERT INTO hidden_projects (person_id, project) VALUES (?, ?) ON CONFLICT (person_id, project) DO NOTHING', [personId, project])
      }
      for (const project of current) {
        if (next.has(project)) continue
        await note('real_project = ?', [project])
        await q.all('UPDATE spans SET project = real_project, real_project = NULL WHERE person_id = ? AND real_project = ?', [personId, project])
        await q.all('UPDATE work_sessions SET hidden = 0 WHERE person_id = ? AND project = ?', [personId, project])
        await q.all('DELETE FROM hidden_projects WHERE person_id = ? AND project = ?', [personId, project])
      }
      for (const day of days) {
        await q.all('DELETE FROM daily_usage WHERE person_id = ? AND day = ?', [personId, day])
        await q.all(dailyUsageInsert('WHERE person_id = ? AND day = ?'), [personId, day])
        await this.rebuildDailyNames(q, personId, day)
      }
      for (const trace of traces) {
        await q.all('DELETE FROM sessions WHERE person_id = ? AND trace_id = ?', [personId, trace])
        await q.all(
          `INSERT INTO sessions (trace_id, person_id, project, started, duration_ms, calls, cost)
           SELECT trace_id, person_id, MAX(project), MIN(ts), COALESCE(MAX(session_duration_ms), 0), SUM(request_weight), SUM(cost_usd)
           FROM spans WHERE person_id = ? AND trace_id = ? AND detail_level = 'sessions' GROUP BY trace_id, person_id`, [personId, trace])
      }
    })
    return true
  }

  // ---- viewers ----

  async addViewer(name: string): Promise<{ id: string; key: string }> {
    const key = newSecret('cbv_')
    const id = newId('v_')
    await this.all('INSERT INTO viewers (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)', [id, name, sha256hex(key), nowIso()])
    return { id, key }
  }

  async listViewers(): Promise<Array<{ id: string; name: string; created_at: string; revoked_at: string | null }>> {
    const rows = await this.all('SELECT id, name, created_at, revoked_at FROM viewers ORDER BY created_at, id')
    return rows.map(r => ({ id: r.id as string, name: r.name as string, created_at: r.created_at as string, revoked_at: (r.revoked_at as string | null) ?? null }))
  }

  async loginViewer(key: string): Promise<{ token: string; name: string } | null> {
    const rows = await this.all('SELECT id, name FROM viewers WHERE key_hash = ? AND revoked_at IS NULL', [sha256hex(key)])
    if (rows.length === 0) return null
    const token = newSecret('cbs_')
    await this.all('INSERT INTO viewer_sessions (token_hash, viewer_id, expires_at) VALUES (?, ?, ?)',
      [sha256hex(token), rows[0]!.id, new Date(Date.now() + SESSION_TTL_MS).toISOString()])
    return { token, name: rows[0]!.name as string }
  }

  /** Starts a GitLab sign-in session; `subject` is the GitLab user id, kept for auditing. */
  async loginSso(s: Viewer & { subject: string }): Promise<string> {
    const token = newSecret('cbs_')
    await this.all('INSERT INTO sso_sessions (token_hash, name, role, person_id, subject, email, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [sha256hex(token), s.name, s.role, s.role === 'member' ? s.personId : null, s.subject, s.role === 'registrant' ? s.email : null,
        new Date(Date.now() + SESSION_TTL_MS).toISOString()])
    return token
  }

  async viewerForSession(token: string): Promise<Viewer | null> {
    const hash = sha256hex(token)
    const now = nowIso()
    const rows = await this.all(
      `SELECT v.name AS name FROM viewer_sessions s JOIN viewers v ON v.id = s.viewer_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND v.revoked_at IS NULL`, [hash, now])
    if (rows.length > 0) return { name: rows[0]!.name as string, role: 'admin' }
    // Member sessions end as soon as their person is revoked.
    const sso = await this.all(
      `SELECT s.name AS name, s.role AS role, s.person_id AS person_id, s.email AS email FROM sso_sessions s
       LEFT JOIN people p ON p.id = s.person_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND (s.role <> 'member' OR (p.id IS NOT NULL AND p.revoked_at IS NULL))`, [hash, now])
    const r = sso[0]
    if (!r) return null
    if (r.role === 'admin') return { name: r.name, role: 'admin' }
    if (r.role === 'member') {
      const teams = await this.teamsAdministered(r.person_id)
      return teams.length > 0
        ? { name: r.name, role: 'team_admin', personId: r.person_id, teams }
        : { name: r.name, role: 'member', personId: r.person_id }
    }
    if (r.role === 'registrant') return { name: r.name, role: 'registrant', email: r.email }
    return null
  }

  async logoutViewer(token: string): Promise<void> {
    await this.all('DELETE FROM viewer_sessions WHERE token_hash = ?', [sha256hex(token)])
    await this.all('DELETE FROM sso_sessions WHERE token_hash = ?', [sha256hex(token)])
  }

  // ---- ingest ----

  /**
   * Upserts spans for a person, then recomputes daily_usage for each affected day (and sessions for
   * affected traces when `withSessions`). A span_id owned by another person is skipped, never reassigned.
   */
  async ingestSpans(personId: string, deviceId: string, spans: SpanRecord[], withSessions: boolean): Promise<{ stored: number; conflicts: number }> {
    if (spans.length === 0) return { stored: 0, conflicts: 0 }
    return this.db.tx(async q => {
      // Concurrent batches for one person each delete and re-insert the same day's daily_usage rows; without
      // this lock the second insert hits daily_usage_pkey (and could roll up a stale snapshot of the spans).
      if (this.db.kind === 'postgres') await q.all('SELECT pg_advisory_xact_lock(7206, hashtext(?))', [personId])
      const days = new Set<string>()
      const traces = new Set<string>()
      const existing = new Map<string, { person_id: string; day: string; trace_id: string }>()
      const ids = [...new Set(spans.map(s => s.span_id))]
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200)
        const rows = await q.all(`SELECT span_id, person_id, day, trace_id FROM spans WHERE span_id IN (${chunk.map(() => '?').join(',')})`, chunk)
        for (const r of rows) existing.set(r.span_id, { person_id: r.person_id, day: r.day, trace_id: r.trace_id })
      }
      let stored = 0
      let conflicts = 0
      const hidden = await hiddenProjectSet(q, personId)
      for (const incoming of spans) {
        // A project the owner hid is stored as 'unknown'; the real name stays on the row so it can be restored.
        const s = hidden.has(incoming.project) ? { ...incoming, project: HIDDEN_PROJECT, real_project: incoming.project } : incoming
        const prev = existing.get(s.span_id)
        if (prev && prev.person_id !== personId) { conflicts++; continue }
        if (prev) { days.add(prev.day); traces.add(prev.trace_id) }
        const day = s.ts.slice(0, 10)
        days.add(day)
        traces.add(s.trace_id)
        await q.all(
          `INSERT INTO spans (span_id, person_id, device_id, ${SPAN_COLUMNS.join(', ')})
           VALUES (${['?', '?', '?', ...SPAN_COLUMNS.map(() => '?')].join(', ')})
           ON CONFLICT (span_id) DO UPDATE SET device_id = excluded.device_id, ${SPAN_COLUMNS.map(c => `${c} = excluded.${c}`).join(', ')}
           WHERE spans.person_id = excluded.person_id`,
          [s.span_id, personId, deviceId, ...spanValues(s, day)])
        stored++
      }
      for (const day of days) {
        await q.all('DELETE FROM daily_usage WHERE person_id = ? AND day = ?', [personId, day])
        await q.all(dailyUsageInsert('WHERE person_id = ? AND day = ?'), [personId, day])
        await this.rebuildDailyNames(q, personId, day)
      }
      if (withSessions) {
        for (const trace of traces) {
          await q.all('DELETE FROM sessions WHERE person_id = ? AND trace_id = ?', [personId, trace])
          await q.all(
            `INSERT INTO sessions (trace_id, person_id, project, started, duration_ms, calls, cost)
             SELECT trace_id, person_id, MAX(project), MIN(ts), COALESCE(MAX(session_duration_ms), 0), SUM(request_weight), SUM(cost_usd)
             FROM spans WHERE person_id = ? AND trace_id = ? AND detail_level = 'sessions' GROUP BY trace_id, person_id`, [personId, trace])
        }
      }
      return { stored, conflicts }
    })
  }

  /** Recomputes the MCP tool, skill and subagent name rollup for one person and day from their spans. */
  private async rebuildDailyNames(q: Querier, personId: string, day: string): Promise<void> {
    await q.all('DELETE FROM daily_names WHERE person_id = ? AND day = ?', [personId, day])
    const rows = await q.all(
      `SELECT project, cost_usd, request_weight, mcp_tools, skills, subagent_types FROM spans
       WHERE person_id = ? AND day = ? AND (mcp_tools <> '' OR skills <> '' OR subagent_types <> '')`, [personId, day])
    const agg = new Map<string, { project: string; kind: string; name: string; calls: number; cost: number }>()
    for (const r of rows) {
      for (const [col, kind] of NAME_KINDS) {
        for (const name of new Set(parseNames(r[col]))) {
          const key = `${r.project}\u0000${kind}\u0000${name}`
          const cur = agg.get(key) ?? { project: String(r.project), kind, name, calls: 0, cost: 0 }
          cur.calls += Number(r.request_weight)
          cur.cost += Number(r.cost_usd)
          agg.set(key, cur)
        }
      }
    }
    for (const a of agg.values()) {
      await q.all('INSERT INTO daily_names (person_id, day, project, kind, name, calls, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [personId, day, a.project, a.kind, a.name, a.calls, a.cost])
    }
  }

  /** Upserts git attribution for a person. A commit's in_main / was_reverted state moves forward on each resend. */
  async ingestAttribution(personId: string, sessions: WorkSessionRecord[], commits: WorkCommitRecord[]): Promise<void> {
    if (sessions.length === 0 && commits.length === 0) return
    await this.db.tx(async q => {
      const hidden = await hiddenProjectSet(q, personId)
      for (const s of sessions) {
        await q.all(
          `INSERT INTO work_sessions (person_id, trace_id, repo, project, started, ended, commit_count, pr_links, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (person_id, trace_id) DO UPDATE SET repo = excluded.repo, project = excluded.project, started = excluded.started,
             ended = excluded.ended, commit_count = excluded.commit_count, pr_links = excluded.pr_links, hidden = excluded.hidden`,
          [personId, s.trace_id, s.repo, s.project, s.started, s.ended, s.commit_count, JSON.stringify(s.pr_links), hidden.has(s.project) ? 1 : 0])
      }
      for (const c of commits) {
        await q.all(
          `INSERT INTO work_commits (person_id, trace_id, repo, sha, ts, in_main, was_reverted) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (person_id, trace_id, sha) DO UPDATE SET repo = excluded.repo, ts = excluded.ts, in_main = excluded.in_main,
             was_reverted = excluded.was_reverted`,
          [personId, c.trace_id, c.repo, c.sha, c.ts, bit(c.in_main), bit(c.was_reverted)])
      }
    })
  }

  /** Records the date a device's local data is complete through. Never moves backwards. */
  async setCoverage(deviceId: string, through: string): Promise<void> {
    await this.all('UPDATE devices SET coverage_through = ? WHERE id = ? AND (coverage_through IS NULL OR coverage_through < ?)', [through, deviceId, through])
  }

  async saveFindings(personId: string, capturedAt: string, json: string): Promise<void> {
    await this.all(
      `INSERT INTO findings (person_id, captured_at, json) VALUES (?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET captured_at = excluded.captured_at, json = excluded.json`, [personId, capturedAt, json])
    // The latest snapshot stays in `findings`; history keeps the last one of each day. An older resend never replaces a newer one.
    await this.all(
      `INSERT INTO findings_history (person_id, day, captured_at, json) VALUES (?, ?, ?, ?)
       ON CONFLICT (person_id, day) DO UPDATE SET captured_at = excluded.captured_at, json = excluded.json
       WHERE findings_history.captured_at <= excluded.captured_at`, [personId, capturedAt.slice(0, 10), capturedAt, json])
  }

  async saveCoaching(personId: string, capturedAt: string, json: string): Promise<void> {
    await this.all(
      `INSERT INTO coaching (person_id, captured_at, json) VALUES (?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET captured_at = excluded.captured_at, json = excluded.json`, [personId, capturedAt, json])
  }

  // ---- retention ----

  async prune(retentionDays: number, now = new Date()): Promise<{ spans: number }> {
    const cutoffTs = new Date(now.getTime() - retentionDays * 86_400_000)
    const cutoffDay = cutoffTs.toISOString().slice(0, 10)
    const cutoff = cutoffTs.toISOString()
    return this.db.tx(async q => {
      const del = await q.all('DELETE FROM spans WHERE day < ? RETURNING span_id', [cutoffDay])
      await q.all('DELETE FROM daily_usage WHERE day < ?', [cutoffDay])
      await q.all('DELETE FROM daily_names WHERE day < ?', [cutoffDay])
      await q.all('DELETE FROM findings_history WHERE day < ?', [cutoffDay])
      await q.all('DELETE FROM sessions WHERE started < ?', [cutoff])
      await q.all('DELETE FROM work_sessions WHERE ended < ?', [cutoff])
      await q.all('DELETE FROM work_commits WHERE ts < ?', [cutoff])
      await q.all('DELETE FROM viewer_sessions WHERE expires_at < ?', [now.toISOString()])
      await q.all('DELETE FROM sso_sessions WHERE expires_at < ?', [now.toISOString()])
      await q.all('DELETE FROM enrollments WHERE expires_at < ? AND used_at IS NULL', [cutoff])
      return { spans: del.length }
    })
  }
}
