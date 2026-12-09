// Client for the team server's viewer API (see docs: Viewer API contract).

export class ApiError extends Error {
  status: number
  code: string | undefined
  constructor(status: number, code?: string) {
    super(code ?? `Request failed (${status})`)
    this.status = status
    this.code = code
  }
}

let onUnauthorized: () => void = () => {}
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn
}

export type Query = Record<string, string | undefined | null>

function qs(q?: Query): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q ?? {})) if (v) p.set(k, v)
  const s = p.toString()
  return s ? '?' + s : ''
}

async function request<T>(method: 'GET' | 'POST', path: string, q?: Query, body?: unknown, quiet401 = false): Promise<T> {
  const res = await fetch(path + qs(q), {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let code: string | undefined
    try {
      code = ((await res.json()) as { error?: string }).error
    } catch {
      /* non-JSON error body */
    }
    if (res.status === 401 && !quiet401) onUnauthorized()
    throw new ApiError(res.status, code)
  }
  return (await res.json()) as T
}

export const login = (key: string) =>
  request<{ viewer: { name: string } }>('POST', '/api/team/login', undefined, { key }, true)
export const logout = () => request<unknown>('POST', '/api/team/logout', undefined, {}, true).catch(() => undefined)

export type AuthMethods = { key: boolean; gitlab: boolean; registration: boolean }
export const getAuthMethods = () =>
  request<AuthMethods>('GET', '/api/team/auth-methods', undefined, undefined, true).catch(
    (): AuthMethods => ({ key: true, gitlab: false, registration: false }),
  )

// ---- Self-registration -----------------------------------------------------
export type Registration =
  | { state: 'new'; name: string; email: string; teams: string[]; note: string }
  | { state: 'member'; name: string; email: string; team: string; note: string }
export type InstallInfo = {
  token: string
  expires_at: string
  url: string
  install: { unix: string; windows: string } | null
  setup: string
  /** What to run after setup, limited to what this server accepts. */
  steps: SetupStep[]
  person: { name: string; email: string; team: string }
}
export type SetupStep = { title: string; note?: string; commands: string[] }
export const getRegistration = () => request<Registration>('GET', '/api/team/registration')
const withSteps = (info: InstallInfo): InstallInfo => ({ ...info, steps: info.steps ?? [] })
export const register = (team: string) => request<InstallInfo>('POST', '/api/team/registration', undefined, { team }).then(withSteps)
export const newInstallToken = () => request<InstallInfo>('POST', '/api/team/registration/token', undefined, {}).then(withSteps)

// ---- Admin: add a person without GitLab sign-in ----------------------------
export type NewPerson = { name: string; email: string; team: string }
export const addPerson = (p: NewPerson) => request<InstallInfo>('POST', '/api/team/admin/people', undefined, p).then(withSteps)
export const newTokenFor = (personId: string) =>
  request<InstallInfo>('POST', `/api/team/admin/people/${encodeURIComponent(personId)}/token`, undefined, {}).then(withSteps)
export const setTeamAdmin = (personId: string, teams: string[]) =>
  request<{ teams: string[] }>('POST', `/api/team/admin/people/${encodeURIComponent(personId)}/team-admin`, undefined, { teams })

// ---- Member profile --------------------------------------------------------
export type Profile = {
  name: string
  email: string
  team: string
  /** Teams already in use, for the picker. */
  teams: string[]
  /** Every project the member has sent usage for, under its real name. Only the member ever sees these. */
  projects: Array<{ project: string; hidden: boolean; cost: number }>
  /** The member's own devices whose scheduled sync is paused until they accept again. */
  sync_paused?: SyncPause[]
}
export type ProfileChange = { name?: string; team?: string; hidden_projects?: string[] }
export const getProfile = () => request<Profile>('GET', '/api/team/profile')
export const saveProfile = (change: ProfileChange) => request<Profile>('POST', '/api/team/profile', undefined, change)

// ---- Types -----------------------------------------------------------------
export type Role = 'admin' | 'team_admin' | 'member' | 'registrant'
export type Breakdown = { name: string; cost: number; tokens: number; calls?: number }
export type Meta = {
  org_name?: string
  detail_levels?: string[]
  accept_findings?: boolean
  accept_coaching?: boolean
  viewer?: { name: string; role?: Role }
  /** Set for members: the only person they can see. */
  person_id?: string
  registration?: boolean
  teams?: string[]
  /** team_admin_of is sent to full admins only. */
  people?: Array<{ id: string; name: string; team?: string | null; team_admin_of?: string[] }>
}
export type DailyRow = { day: string; cost: number; input: number; output: number; cache_read: number; cache_write: number; calls: number }
/** Counts newer clients send per call. Zero when every client in the period predates them. */
export type Extras = {
  reasoning: number
  cache_write_1h: number
  web_search: number
  estimated_cost_usd: number
  covered_cost_usd: number
  savings_usd: number
  nano_aiu: number
  lines_added: number
  lines_removed: number
  tool_errors: number
  interrupted: number
  user_modified: number
  active_ms: number
  tool_wait_ms: number
  turns: number
  edit_turns: number
  one_shot_turns: number
  retries: number
  plan_mode_calls: number
  /** Mid-session model switches that re-sent warm context, and the context tokens they re-sent. */
  model_switches: number
  model_switch_tokens: number
  /** Null when no turn outcomes were sent for the period. */
  one_shot_rate: number | null
}
export const EMPTY_EXTRAS: Extras = {
  reasoning: 0, cache_write_1h: 0, web_search: 0, estimated_cost_usd: 0, covered_cost_usd: 0, savings_usd: 0, nano_aiu: 0,
  lines_added: 0, lines_removed: 0, tool_errors: 0, interrupted: 0, user_modified: 0, active_ms: 0, tool_wait_ms: 0,
  turns: 0, edit_turns: 0, one_shot_turns: 0, retries: 0, plan_mode_calls: 0, model_switches: 0, model_switch_tokens: 0,
  one_shot_rate: null,
}
export type Overview = {
  totals: { cost: number; input: number; output: number; cache_read: number; cache_write: number; calls: number; active_people: number } & Extras
  daily: DailyRow[]
  mtd?: { cost: number; projected_month_cost: number; days_elapsed: number; days_in_month: number }
  by_provider: Breakdown[]
  by_model: Breakdown[]
  by_team: Breakdown[]
  by_speed: Breakdown[]
  by_route: Breakdown[]
  by_billing: Breakdown[]
  compare?: { cost: number; tokens: number }
}
export type PersonRow = Extras & {
  id: string
  name: string
  email?: string | null
  team?: string | null
  cost: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  calls: number
  cache_read_ratio: number
  top_model?: string | null
  trend: number[]
  /** 'agent' for a member a fleet device reports (a Paperclip agent), else a person. */
  kind?: 'agent' | 'person'
  last_seen?: string | null
  /** Latest date any of the person's devices reported its data complete through. */
  data_through?: string | null
  /** Devices whose scheduled sync is paused until the person accepts again. Absent when none (or an older server). */
  sync_paused?: SyncPause[]
}
/** A device whose scheduled sync stopped because what it would send changed and needs the person's acceptance. */
export type SyncPause = { device_id: string; label: string | null; since: string | null; reason: string | null }
export type NameRow = { kind: 'mcp' | 'skill' | 'subagent' | string; name: string; calls: number; cost: number; people: number }
export type ToolsData = { names: NameRow[]; plan_mode: { calls: number; people: number; share: number } }
export type RepoRow = { repo: string; sessions: number; cost: number; people: number; prs: number; commits: number; landed: number; reverted: number }
export type PrRow = { url: string; repo: string; sessions: number; cost: number; people: number }
export type WorkData = { repos: RepoRow[]; prs: PrRow[] }
/** Productivity measures for one period. A ratio is null when its sample is under the server's floor. */
export type OutcomeTotals = {
  cost: number
  calls: number
  active_people: number
  /** Person-weeks with any usage. */
  active_weeks: number
  turns: number
  edit_turns: number
  one_shot_turns: number
  retries: number
  tool_errors: number
  interrupted: number
  user_modified: number
  active_ms: number
  tool_wait_ms: number
  one_shot_rate: number | null
  retries_per_edit: number | null
  tool_error_rate: number | null
  interrupt_rate: number | null
  override_rate: number | null
  cost_per_active_hour: number | null
  tool_wait_share: number | null
  debugging_cost: number
  debugging_share: number | null
  attributed_people: number
  attributed_weeks: number
  attributed_sessions: number
  attributed_cost: number
  commits: number
  in_main: number
  /** In main and not reverted. */
  landed: number
  reverted: number
  prs: number
  editing_sessions: number
  merged_sessions: number
  landed_per_active_week: number | null
  revert_rate: number | null
  cost_per_landed_commit: number | null
  cost_per_pr: number | null
  session_yield: number | null
}
export const EMPTY_OUTCOME_TOTALS: OutcomeTotals = {
  cost: 0, calls: 0, active_people: 0, active_weeks: 0, turns: 0, edit_turns: 0, one_shot_turns: 0, retries: 0,
  tool_errors: 0, interrupted: 0, user_modified: 0, active_ms: 0, tool_wait_ms: 0,
  one_shot_rate: null, retries_per_edit: null, tool_error_rate: null, interrupt_rate: null, override_rate: null,
  cost_per_active_hour: null, tool_wait_share: null, debugging_cost: 0, debugging_share: null,
  attributed_people: 0, attributed_weeks: 0, attributed_sessions: 0, attributed_cost: 0,
  commits: 0, in_main: 0, landed: 0, reverted: 0, prs: 0, editing_sessions: 0, merged_sessions: 0,
  landed_per_active_week: null, revert_rate: null, cost_per_landed_commit: null, cost_per_pr: null, session_yield: null,
}
export type OutcomeWeek = {
  /** The Monday the week starts on. */
  week: string
  /** Days of the week inside the period; under 7 for a partial first or last week. */
  days: number
  cost: number
  active_people: number
  edit_turns: number
  one_shot_turns: number
  one_shot_rate: number | null
  debugging_share: number | null
  commits: number
  in_main: number
  landed: number
  reverted: number
  prs: number
  attributed_cost: number
}
export type OutcomeProject = {
  project: string
  cost: number
  people: number
  edit_turns: number
  one_shot_rate: number | null
  retries_per_edit: number | null
  tool_error_rate: number | null
  debugging_share: number | null
  attributed_sessions: number
  attributed_cost: number
  commits: number
  in_main: number
  landed: number
  reverted: number
  prs: number
  cost_per_landed_commit: number | null
  session_yield: number | null
}
export type OutcomeCategory = { name: string; cost: number; share: number | null; edit_turns: number; one_shot_rate: number | null }
/** Pooled from each person's latest coaching snapshot, which covers the client's own period. */
export type OutcomeCoaching = {
  people: number
  captured_at: string | null
  period_label: string | null
  user_turns: number
  corrections: number
  sessions_with_edits: number
  correction_rate: number | null
  reworked_files: number
  /** Set when the snapshot is one person's. */
  max_sessions_on_one_file: number | null
  median_time_to_first_edit_ms: number | null
}
export type OutcomesData = {
  /** False when the server stores no session detail, so it has no git attribution. */
  attribution: boolean
  coaching_enabled: boolean
  previous_period: { from: string; to: string } | null
  current: OutcomeTotals
  previous: OutcomeTotals
  weekly: OutcomeWeek[]
  by_project: OutcomeProject[]
  by_category: OutcomeCategory[]
  coaching: OutcomeCoaching | null
}
export type PersonDetail = {
  person: PersonRow
  by_provider: Breakdown[]
  by_model: Breakdown[]
  by_project: Breakdown[]
  by_category: Breakdown[]
  daily: DailyRow[]
  /** Present only when the server accepts session detail. */
  prompt_prefix?: PromptPrefix
}
export type PromptPrefixMonth = {
  provider: string; month: string; sessions: number; warm_sessions: number
  prefix_tokens: number | null; starting_context_tokens: number | null
}
export type PromptPrefix = {
  from: string; to: string; min_sessions: number
  current: Array<{ provider: string; month: string; prefix_tokens: number; starting_context_tokens: number }>
  months: PromptPrefixMonth[]
}
export type MatrixCell = { model: string; category: string; cost: number; tokens: number; calls: number; people: number }
export type ModelsData = { matrix: MatrixCell[]; by_model: Breakdown[] }
export type ProjectRow = { project: string; cost: number; tokens: number; calls: number; people: number; top_person?: string | null }
export type SessionRow = {
  trace_id: string; person: string; project: string; started: string; duration_ms: number; calls: number; cost: number
  input: number; output: number; cache_read: number; cache_write: number
  edit_turns: number; one_shot_turns: number; one_shot_rate: number | null
}
export type EvidenceTable = { title: string; columns: string[]; rows: string[][] }
export type InsightKind = 'training' | 'cost' | 'setup'
export type Insight = {
  id: string
  severity: 'info' | 'warn'
  kind: InsightKind
  title: string
  detail: string
  person?: string
  person_id?: string
  value?: number
  evidence?: EvidenceTable[]
  action?: string
}
export type Finding = {
  title: string
  people: number
  names?: string[]
  estimated_savings_usd: number
  /** Progress against each person's earlier snapshot; absent until there is one. 'resolved' rows are gone from the latest snapshots. */
  trend?: 'new' | 'up' | 'down' | 'same' | 'resolved'
  change_usd?: number
  first_seen?: string
}
export type CoachingRow = {
  person_id: string
  name: string
  team: string
  cost: number
  edit_turns: number
  one_shot_rate: number | null
  retries_per_edit: number | null
  plan_share: number | null
  interrupted_rate: number | null
  cache_ratio: number | null
  premium_simple_share: number | null
  tool_error_rate: number | null
  corrections_rate: number | null
  median_time_to_first_edit_ms: number | null
  reworked_files: number | null
  flags: string[]
}
export type TeamMedians = {
  one_shot_rate: number | null
  retries_per_edit: number | null
  plan_share: number | null
  interrupted_rate: number | null
  cache_ratio: number | null
  tool_error_rate: number | null
}
export type CoachingData = { rows: CoachingRow[]; medians: TeamMedians; coaching_enabled: boolean }

// ---- Endpoints (each normalises missing arrays so the UI never crashes) ----
export type Filters = { from: string; to: string; team?: string; person?: string; project?: string }
const f = (x: Filters): Query => ({ from: x.from, to: x.to, team: x.team, person: x.person, project: x.project })

export const getMeta = () => request<Meta>('GET', '/api/team/meta')

export async function getOverview(x: Filters, compare: boolean): Promise<Overview> {
  const o = await request<Partial<Overview>>('GET', '/api/team/overview', { ...f(x), compare: compare ? 'previous' : undefined })
  return {
    totals: { cost: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, calls: 0, active_people: 0, ...EMPTY_EXTRAS, ...o.totals },
    daily: o.daily ?? [],
    mtd: o.mtd,
    by_provider: o.by_provider ?? [],
    by_model: o.by_model ?? [],
    by_team: o.by_team ?? [],
    by_speed: o.by_speed ?? [],
    by_route: o.by_route ?? [],
    by_billing: o.by_billing ?? [],
    compare: o.compare,
  }
}

export async function getPeople(x: Filters): Promise<PersonRow[]> {
  const r = await request<{ people?: PersonRow[] }>('GET', '/api/team/people', f(x))
  return (r.people ?? []).map((p) => ({ ...EMPTY_EXTRAS, ...p, trend: p.trend ?? [] }))
}

export async function getPerson(id: string, x: Filters): Promise<PersonDetail> {
  const r = await request<Partial<PersonDetail>>('GET', `/api/team/people/${encodeURIComponent(id)}`, f(x))
  return {
    person: { ...EMPTY_EXTRAS, ...(r.person as PersonRow), trend: r.person?.trend ?? [] },
    by_provider: r.by_provider ?? [],
    by_model: r.by_model ?? [],
    by_project: r.by_project ?? [],
    by_category: r.by_category ?? [],
    daily: r.daily ?? [],
    ...(r.prompt_prefix ? { prompt_prefix: r.prompt_prefix } : {}),
  }
}

export async function getModels(x: Filters): Promise<ModelsData> {
  const r = await request<Partial<ModelsData>>('GET', '/api/team/models', f(x))
  return { matrix: r.matrix ?? [], by_model: r.by_model ?? [] }
}

export async function getProjects(x: Filters): Promise<ProjectRow[]> {
  return (await request<{ projects?: ProjectRow[] }>('GET', '/api/team/projects', f(x))).projects ?? []
}

export type ProjectDetail = {
  project: string
  totals: Extras & { cost: number; input: number; output: number; cache_read: number; cache_write: number; calls: number; active_people: number; one_shot_rate: number | null }
  daily: DailyRow[]
  by_model: Breakdown[]
  model_matrix: Array<{ model: string; category: string; cost: number; tokens: number; calls: number }>
  by_category: Breakdown[]
  by_provider: Breakdown[]
  people: Array<{ id: string; name: string; team?: string | null; kind: string; cost: number; calls: number; top_model: string | null }>
  insights: Insight[]
  /** Present only when the server accepts session detail. */
  sessions?: Array<SessionRow & { models: Array<{ model: string; cost: number; calls: number }> }>
}
export async function getProject(name: string, x: Filters): Promise<ProjectDetail> {
  const r = await request<Partial<ProjectDetail>>('GET', `/api/team/projects/${encodeURIComponent(name)}`, f({ ...x, project: undefined }))
  return {
    ...(r as ProjectDetail),
    totals: { ...EMPTY_EXTRAS, cost: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, calls: 0, active_people: 0, one_shot_rate: null, ...r.totals },
    daily: r.daily ?? [], by_model: r.by_model ?? [], model_matrix: r.model_matrix ?? [], by_category: r.by_category ?? [],
    by_provider: r.by_provider ?? [], people: r.people ?? [], insights: r.insights ?? [],
  }
}

export async function getSessions(x: Filters): Promise<SessionRow[]> {
  return (await request<{ sessions?: SessionRow[] }>('GET', '/api/team/sessions', f(x))).sessions ?? []
}

export async function getTools(x: Filters): Promise<ToolsData> {
  const r = await request<Partial<ToolsData>>('GET', '/api/team/tools', f(x))
  return { names: r.names ?? [], plan_mode: r.plan_mode ?? { calls: 0, people: 0, share: 0 } }
}

export async function getWork(x: Filters): Promise<WorkData> {
  const r = await request<Partial<WorkData>>('GET', '/api/team/work', f(x))
  return { repos: r.repos ?? [], prs: r.prs ?? [] }
}

export async function getOutcomes(x: Filters): Promise<OutcomesData> {
  const r = await request<Partial<OutcomesData>>('GET', '/api/team/outcomes', f(x))
  return {
    attribution: r.attribution === true,
    coaching_enabled: r.coaching_enabled === true,
    previous_period: r.previous_period ?? null,
    current: { ...EMPTY_OUTCOME_TOTALS, ...r.current },
    previous: { ...EMPTY_OUTCOME_TOTALS, ...r.previous },
    weekly: r.weekly ?? [],
    by_project: r.by_project ?? [],
    by_category: r.by_category ?? [],
    coaching: r.coaching ?? null,
  }
}

export async function getInsights(x: Filters): Promise<{ insights: Insight[]; findings: Finding[] }> {
  const r = await request<{ insights?: Insight[]; findings?: Finding[] }>('GET', '/api/team/insights', f(x))
  return { insights: r.insights ?? [], findings: r.findings ?? [] }
}

export async function getCoaching(x: Filters): Promise<CoachingData> {
  const r = await request<Partial<CoachingData>>('GET', '/api/team/coaching', f(x))
  const none = { one_shot_rate: null, retries_per_edit: null, plan_share: null, interrupted_rate: null, cache_ratio: null, tool_error_rate: null }
  return { rows: r.rows ?? [], medians: r.medians ?? none, coaching_enabled: r.coaching_enabled === true }
}
