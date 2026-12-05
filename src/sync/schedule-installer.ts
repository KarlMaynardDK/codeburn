/**
 * codeburn sync - schedule installer for automatic pushes.
 *
 * macOS: LaunchAgent plist. Windows: Task Scheduler (schtasks /XML).
 * Linux: systemd user timer, falling back to a crontab hint.
 */

import { platform, homedir, hostname, tmpdir, userInfo } from 'os'
import { join } from 'path'
import { writeFileSync, unlinkSync, existsSync, mkdirSync } from 'fs'
import { execFile } from 'child_process'
import { createHash, randomBytes } from 'crypto'

const SCHEDULE_AGENT_NAME = 'com.codeburn.sync-auto'
const SCHEDULE_INTERVAL_DAILY = 86400
const SCHEDULE_INTERVAL_HOURLY = 3600
export const WINDOWS_TASK_NAME = 'codeburn-sync'
export const SYSTEMD_UNIT_NAME = 'codeburn-sync'
/**
 * Written into the Windows task's description. A task without it was created by an older build
 * (plain `schtasks /SC`, which only runs on AC power and flashes a console window).
 */
export const WINDOWS_TASK_MARKER = 'codeburn-schedule-v2'
/** Hidden console host (Windows 10 1809+): runs node without a visible window and waits for it. */
export const WINDOWS_HIDDEN_LAUNCHER = '%SystemRoot%\\System32\\conhost.exe'

export type ScheduleDeps = {
  platform: NodeJS.Platform
  home: string
  run: (command: string, args: string[]) => Promise<string>
  fs: {
    mkdirSync: (path: string, opts: { recursive: boolean }) => unknown
    writeFileSync: (path: string, data: string | Uint8Array, opts?: { mode: number }) => void
    unlinkSync: (path: string) => void
    existsSync: (path: string) => boolean
  }
  warn: (message: string) => void
  /** Windows task name override (tests / manual verification). */
  taskName?: string
  /** Windows: account the task runs as and whose logon triggers a catch-up run (DOMAIN\user). */
  windowsUser?: string
  /** Windows: directory for the temporary task XML. */
  tmpDir?: string
  /** Clock for the Windows trigger start time. */
  now?: () => Date
}

export type ScheduleStatus = {
  installed: boolean
  mechanism: 'launchd' | 'schtasks' | 'systemd' | 'none'
  detail?: string
}

function defaultRun(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim()
        reject(new Error(`${command} failed: ${detail || err.message}`))
      } else {
        resolve(String(stdout))
      }
    })
  })
}

function defaultWindowsUser(): string {
  const user = process.env.USERNAME || userInfo().username
  const domain = process.env.USERDOMAIN
  return domain ? `${domain}\\${user}` : user
}

function resolveDeps(overrides?: Partial<ScheduleDeps>): ScheduleDeps {
  return {
    platform: platform(),
    home: homedir(),
    run: defaultRun,
    fs: { mkdirSync, writeFileSync, unlinkSync, existsSync },
    warn: (m) => { process.stderr.write(m) },
    ...overrides,
  }
}

function launchAgentDir(home: string): string {
  return join(home, 'Library', 'LaunchAgents')
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildLaunchAgentPlist(
  cadence: 'daily' | 'hourly',
  runtimePath: string,
  scriptPath: string,
): string {
  const interval = cadence === 'daily' ? SCHEDULE_INTERVAL_DAILY : SCHEDULE_INTERVAL_HOURLY
  const safeRuntime = xmlEscape(runtimePath)
  const safeScript = xmlEscape(scriptPath)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SCHEDULE_AGENT_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${safeRuntime}</string>
    <string>${safeScript}</string>
    <string>sync</string>
    <string>auto</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    <string>1</string>
  </dict>
  <key>StartInterval</key>
  <integer>${interval}</integer>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`
}

function winQuote(value: string): string {
  return `"${value.replace(/"/g, '')}"`
}

/** Quoted runtime and script paths plus the subcommand (the arguments after the launcher). */
export function buildWindowsTaskCommand(runtimePath: string, scriptPath: string): string {
  return `${winQuote(runtimePath)} ${winQuote(scriptPath)} sync auto run`
}

export type WindowsTaskOptions = {
  /** Account the task runs as, DOMAIN\user. */
  userId: string
  /** First trigger time, local, `YYYY-MM-DDTHH:MM:SS` (no zone). */
  startBoundary: string
}

function pad2(n: number): number | string {
  return n < 10 ? `0${n}` : n
}

/**
 * Local start time for the Windows trigger: today at 12:MM for daily, 00:MM (repeating hourly) for hourly.
 * MM is derived from `spreadKey` (e.g. host + user) so a team's machines don't all push in the same minute,
 * and stays the same across re-enables.
 */
export function windowsStartBoundary(cadence: 'daily' | 'hourly', now: Date, spreadKey: string): string {
  const minute = createHash('sha256').update(spreadKey).digest()[0] % 60
  const hour = cadence === 'daily' ? 12 : 0
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}T${pad2(hour)}:${pad2(minute)}:00`
}

/**
 * Task Scheduler definition for the automatic sync job.
 *
 * - Runs on battery and keeps running when unplugged (schtasks /SC defaults to AC power only).
 * - StartWhenAvailable: a run missed while the machine slept or was off happens as soon as it can.
 * - A logon trigger (5 minute delay) catches a machine up soon after sign-in.
 * - node runs under a headless conhost, so no console window flashes; Hidden keeps the task out of the
 *   default Task Scheduler view.
 * - One instance at a time; a hung run is stopped after an hour.
 */
export function buildWindowsTaskXml(
  cadence: 'daily' | 'hourly',
  runtimePath: string,
  scriptPath: string,
  opts: WindowsTaskOptions,
): string {
  const user = xmlEscape(opts.userId)
  const start = xmlEscape(opts.startBoundary)
  const schedule = cadence === 'daily'
    ? `    <CalendarTrigger>
      <StartBoundary>${start}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>`
    : `    <TimeTrigger>
      <Repetition>
        <Interval>PT1H</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${start}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>`
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>CodeBurn</Author>
    <Description>CodeBurn automatic sync (${cadence}): runs codeburn sync auto run. ${WINDOWS_TASK_MARKER}</Description>
  </RegistrationInfo>
  <Triggers>
${schedule}
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
      <Delay>PT5M</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(WINDOWS_HIDDEN_LAUNCHER)}</Command>
      <Arguments>${xmlEscape(`--headless ${buildWindowsTaskCommand(runtimePath, scriptPath)}`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

/** schtasks /XML reads UTF-16 LE with a byte order mark reliably (matching the declared encoding). */
export function encodeWindowsTaskXml(xml: string): Uint8Array {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')])
}

export function buildSchtasksCreateArgs(xmlPath: string, taskName: string = WINDOWS_TASK_NAME): string[] {
  return ['/Create', '/TN', taskName, '/XML', xmlPath, '/F']
}

/** Splits one CSV line from schtasks /FO CSV. */
function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (ch === '"') quoted = false
      else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out
}

/**
 * One-line summary from `schtasks /Query /V /FO CSV /NH`. Columns are positional (the headers are
 * localized): HostName, TaskName, Next Run Time, Status, Logon Mode, Last Run Time, Last Result, ...
 * The exit code is only shown when non-zero: the hidden launcher reports 0 for any run it started, so a
 * non-zero result means the task itself failed to start.
 */
export function summarizeSchtasksQuery(output: string): string {
  const line = output.split(/\r?\n/).find(l => l.trim().startsWith('"'))
  if (!line) return output.trim()
  const cols = parseCsvLine(line.trim())
  if (cols.length < 7) return output.trim()
  const [, , nextRun, status, , lastRun, lastResult] = cols.map(c => c.trim())
  const parts = [`status ${status}`, `next run ${nextRun}`]
  const code = Number(lastResult)
  if (code === 267011) parts.push('not run yet')
  else {
    parts.push(`last run ${lastRun}`)
    if (Number.isFinite(code) && code !== 0) parts.push(`last result 0x${(code >>> 0).toString(16)}`)
  }
  return parts.join(', ')
}

function systemdQuote(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')
  return `"${escaped}"`
}

export function buildSystemdService(runtimePath: string, scriptPath: string): string {
  return `[Unit]
Description=CodeBurn automatic sync push

[Service]
Type=oneshot
ExecStart=${systemdQuote(runtimePath)} ${systemdQuote(scriptPath)} sync auto run
`
}

export function buildSystemdTimer(cadence: 'daily' | 'hourly'): string {
  return `[Unit]
Description=CodeBurn automatic sync schedule (${cadence})

[Timer]
OnCalendar=${cadence}
Persistent=true
Unit=${SYSTEMD_UNIT_NAME}.service

[Install]
WantedBy=timers.target
`
}

function systemdDir(home: string): string {
  return join(home, '.config', 'systemd', 'user')
}

function crontabHint(cadence: 'daily' | 'hourly', runtimePath: string, scriptPath: string): string {
  const expr = cadence === 'daily' ? '0 0 * * *' : '0 * * * *'
  return `To schedule automatic syncs, add to crontab:\n  ${expr} ${runtimePath} ${scriptPath} sync auto run\n`
}

export async function installSchedule(
  cadence: 'daily' | 'hourly',
  runtimePath: string,
  scriptPath: string,
  overrides?: Partial<ScheduleDeps>,
): Promise<void> {
  const d = resolveDeps(overrides)

  if (d.platform === 'win32') {
    const userId = d.windowsUser ?? defaultWindowsUser()
    const xml = buildWindowsTaskXml(cadence, runtimePath, scriptPath, {
      userId,
      startBoundary: windowsStartBoundary(cadence, (d.now ?? (() => new Date()))(), `${hostname()}|${userId}`),
    })
    const xmlPath = join(d.tmpDir ?? tmpdir(), `codeburn-sync-task-${randomBytes(6).toString('hex')}.xml`)
    try {
      d.fs.writeFileSync(xmlPath, encodeWindowsTaskXml(xml), { mode: 0o600 })
      // /F replaces an existing task, including one created by an older build.
      await d.run('schtasks', buildSchtasksCreateArgs(xmlPath, d.taskName))
    } catch (err) {
      throw new Error(`Failed to install schedule: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      try { d.fs.unlinkSync(xmlPath) } catch { /* already gone */ }
    }
    return
  }

  if (d.platform === 'linux') {
    let systemdOk = true
    try {
      await d.run('systemctl', ['--user', 'show-environment'])
    } catch {
      systemdOk = false
    }
    if (!systemdOk) {
      d.warn(`systemd user session not available.\n${crontabHint(cadence, runtimePath, scriptPath)}`)
      return
    }
    const dir = systemdDir(d.home)
    try {
      d.fs.mkdirSync(dir, { recursive: true })
      d.fs.writeFileSync(join(dir, `${SYSTEMD_UNIT_NAME}.service`), buildSystemdService(runtimePath, scriptPath), { mode: 0o644 })
      d.fs.writeFileSync(join(dir, `${SYSTEMD_UNIT_NAME}.timer`), buildSystemdTimer(cadence), { mode: 0o644 })
      await d.run('systemctl', ['--user', 'daemon-reload'])
      await d.run('systemctl', ['--user', 'enable', '--now', `${SYSTEMD_UNIT_NAME}.timer`])
    } catch (err) {
      throw new Error(`Failed to install schedule: ${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  if (d.platform !== 'darwin') {
    d.warn(`Automatic scheduling is not supported on this platform.\n${crontabHint(cadence, runtimePath, scriptPath)}`)
    return
  }

  const plistContent = buildLaunchAgentPlist(cadence, runtimePath, scriptPath)
  const agentDir = launchAgentDir(d.home)
  const plistPath = join(agentDir, `${SCHEDULE_AGENT_NAME}.plist`)

  try {
    d.fs.mkdirSync(agentDir, { recursive: true })
    d.fs.writeFileSync(plistPath, plistContent, { mode: 0o644 })
    try {
      await d.run('/bin/launchctl', ['unload', plistPath])
    } catch {
      // May not be loaded yet
    }
    await d.run('/bin/launchctl', ['load', plistPath])
  } catch (err) {
    throw new Error(`Failed to install schedule: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function removeSchedule(overrides?: Partial<ScheduleDeps>): Promise<void> {
  const d = resolveDeps(overrides)

  if (d.platform === 'win32') {
    try {
      await d.run('schtasks', ['/Delete', '/TN', d.taskName ?? WINDOWS_TASK_NAME, '/F'])
    } catch {
      // May not exist
    }
    return
  }

  if (d.platform === 'linux') {
    const dir = systemdDir(d.home)
    try {
      await d.run('systemctl', ['--user', 'disable', '--now', `${SYSTEMD_UNIT_NAME}.timer`])
    } catch {
      // Not installed or systemd unavailable
    }
    for (const ext of ['timer', 'service']) {
      try {
        d.fs.unlinkSync(join(dir, `${SYSTEMD_UNIT_NAME}.${ext}`))
      } catch {
        // May not exist
      }
    }
    try {
      await d.run('systemctl', ['--user', 'daemon-reload'])
    } catch {
      // ignore
    }
    return
  }

  if (d.platform !== 'darwin') return

  const plistPath = join(launchAgentDir(d.home), `${SCHEDULE_AGENT_NAME}.plist`)
  try {
    await d.run('/bin/launchctl', ['unload', plistPath])
  } catch {
    // May not be loaded
  }
  try {
    d.fs.unlinkSync(plistPath)
  } catch {
    // May not exist
  }
}

export async function getScheduleStatus(overrides?: Partial<ScheduleDeps>): Promise<ScheduleStatus> {
  const d = resolveDeps(overrides)

  if (d.platform === 'win32') {
    try {
      const out = await d.run('schtasks', ['/Query', '/TN', d.taskName ?? WINDOWS_TASK_NAME, '/V', '/FO', 'CSV', '/NH'])
      return { installed: true, mechanism: 'schtasks', detail: summarizeSchtasksQuery(out) }
    } catch {
      return { installed: false, mechanism: 'schtasks' }
    }
  }

  if (d.platform === 'linux') {
    try {
      const out = await d.run('systemctl', ['--user', 'is-enabled', `${SYSTEMD_UNIT_NAME}.timer`])
      return { installed: true, mechanism: 'systemd', detail: out.trim() }
    } catch {
      return { installed: false, mechanism: 'systemd' }
    }
  }

  if (d.platform === 'darwin') {
    const plistPath = join(launchAgentDir(d.home), `${SCHEDULE_AGENT_NAME}.plist`)
    if (!d.fs.existsSync(plistPath)) return { installed: false, mechanism: 'launchd', detail: plistPath }
    try {
      await d.run('/bin/launchctl', ['list', SCHEDULE_AGENT_NAME])
      return { installed: true, mechanism: 'launchd', detail: plistPath }
    } catch {
      return {
        installed: false,
        mechanism: 'launchd',
        detail: `${plistPath} exists but launchd has not loaded it; run codeburn sync auto enable --accept again`,
      }
    }
  }

  return { installed: false, mechanism: 'none' }
}

/**
 * True when a Windows task exists but was created by an older build (AC power only, no catch-up, visible
 * console window). Re-running installSchedule replaces it. False when nothing is installed, the task is
 * current, or on other platforms.
 *
 * With `scriptPath`, also requires the old task to run that script, so only the install the task belongs to
 * replaces it (a second checkout or a test run of the CLI must never repoint the real task at itself).
 */
export async function scheduleNeedsUpgrade(overrides?: Partial<ScheduleDeps>, scriptPath?: string): Promise<boolean> {
  const d = resolveDeps(overrides)
  if (d.platform !== 'win32') return false
  let xml: string
  try {
    xml = await d.run('schtasks', ['/Query', '/TN', d.taskName ?? WINDOWS_TASK_NAME, '/XML'])
  } catch {
    return false
  }
  if (xml.includes(WINDOWS_TASK_MARKER)) return false
  return scriptPath === undefined || xml.toLowerCase().includes(scriptPath.toLowerCase())
}
