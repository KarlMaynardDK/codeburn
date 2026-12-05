import { describe, expect, it, vi } from 'vitest'
import { join } from 'path'
import {
  buildSchtasksCreateArgs,
  buildSystemdService,
  buildSystemdTimer,
  buildWindowsTaskXml,
  encodeWindowsTaskXml,
  getScheduleStatus,
  installSchedule,
  removeSchedule,
  scheduleNeedsUpgrade,
  summarizeSchtasksQuery,
  windowsStartBoundary,
  WINDOWS_TASK_MARKER,
  type ScheduleDeps,
} from '../src/sync/schedule-installer.js'

function makeDeps(platform: NodeJS.Platform, runImpl?: (c: string, a: string[]) => Promise<string>) {
  const calls: Array<[string, string[]]> = []
  const writes: Record<string, string | Uint8Array> = {}
  const unlinked: string[] = []
  const warnings: string[] = []
  const deps: Partial<ScheduleDeps> = {
    platform,
    home: '/home/u',
    run: async (c, a) => {
      calls.push([c, a])
      return runImpl ? runImpl(c, a) : ''
    },
    fs: {
      mkdirSync: vi.fn(),
      writeFileSync: (p: string, data: string | Uint8Array) => { writes[p] = data },
      unlinkSync: vi.fn((p: string) => { unlinked.push(p) }),
      existsSync: () => true,
    },
    warn: (m) => { warnings.push(m) },
    windowsUser: 'HOST\\me',
    tmpDir: 'C:\\tmp',
    now: () => new Date(2026, 0, 2, 9, 30),
  }
  return { deps, calls, writes, warnings, unlinked }
}

const NODE_WIN = 'C:\\Program Files\\nodejs\\node.exe'
const CLI_WIN = 'C:\\Users\\a b\\cli.js'

function decodeUtf16(data: string | Uint8Array): string {
  const buf = Buffer.from(data as Uint8Array)
  expect([...buf.subarray(0, 2)]).toEqual([0xff, 0xfe])
  return buf.subarray(2).toString('utf16le')
}

describe('windows schedule', () => {
  const opts = { userId: 'HOST\\me', startBoundary: '2026-01-02T12:07:00' }

  it('builds a laptop-friendly daily task', () => {
    const xml = buildWindowsTaskXml('daily', NODE_WIN, CLI_WIN, opts)
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-16"\?>/)
    for (const setting of [
      '<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
      '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
      '<StartWhenAvailable>true</StartWhenAvailable>',
      '<ExecutionTimeLimit>PT1H</ExecutionTimeLimit>',
      '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
      '<Hidden>true</Hidden>',
      '<LogonType>InteractiveToken</LogonType>',
      '<RunLevel>LeastPrivilege</RunLevel>',
      '<UserId>HOST\\me</UserId>',
      '<Delay>PT5M</Delay>',
      WINDOWS_TASK_MARKER,
    ]) expect(xml).toContain(setting)
    expect(xml).toContain('<CalendarTrigger>\n      <StartBoundary>2026-01-02T12:07:00</StartBoundary>')
    expect(xml).toContain('<DaysInterval>1</DaysInterval>')
    expect(xml).not.toContain('<TimeTrigger>')
    expect(xml).toContain('<Command>%SystemRoot%\\System32\\conhost.exe</Command>')
    expect(xml).toContain(`<Arguments>--headless &quot;${NODE_WIN}&quot; &quot;${CLI_WIN}&quot; sync auto run</Arguments>`)
  })

  it('repeats hourly indefinitely', () => {
    const xml = buildWindowsTaskXml('hourly', NODE_WIN, CLI_WIN, opts)
    expect(xml).toContain('<TimeTrigger>')
    expect(xml).toContain('<Interval>PT1H</Interval>')
    expect(xml).not.toContain('<Duration>')
    expect(xml).not.toContain('<CalendarTrigger>')
  })

  it('xml-escapes interpolated values', () => {
    const xml = buildWindowsTaskXml('daily', 'C:\\R&D <x>\\node.exe', "C:\\it's\\cli.js", { userId: 'A&B\\u', startBoundary: opts.startBoundary })
    expect(xml).toContain('C:\\R&amp;D &lt;x&gt;\\node.exe')
    expect(xml).toContain('C:\\it&apos;s\\cli.js')
    expect(xml).toContain('<UserId>A&amp;B\\u</UserId>')
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/)
  })

  it('spreads the start minute by key and keeps it stable', () => {
    const now = new Date(2026, 4, 9, 18, 0)
    const a = windowsStartBoundary('daily', now, 'host-a|me')
    expect(a).toMatch(/^2026-05-09T12:[0-5]\d:00$/)
    expect(windowsStartBoundary('daily', now, 'host-a|me')).toBe(a)
    expect(windowsStartBoundary('hourly', now, 'host-a|me')).toBe(a.replace('T12:', 'T00:'))
  })

  it('encodes as UTF-16 LE with a byte order mark', () => {
    expect(decodeUtf16(encodeWindowsTaskXml('<a>ø</a>'))).toBe('<a>ø</a>')
  })

  it('creates the task from a temp XML file, overwriting, then deletes the file', async () => {
    const { deps, calls, writes, unlinked } = makeDeps('win32')
    await installSchedule('hourly', NODE_WIN, CLI_WIN, deps)
    const [xmlPath] = Object.keys(writes)
    expect(xmlPath).toMatch(/^C:\\tmp[\\/]codeburn-sync-task-[0-9a-f]{12}\.xml$/)
    expect(calls).toEqual([['schtasks', ['/Create', '/TN', 'codeburn-sync', '/XML', xmlPath, '/F']]])
    const xml = decodeUtf16(writes[xmlPath])
    expect(xml).toContain('<Interval>PT1H</Interval>')
    expect(xml).toContain('<UserId>HOST\\me</UserId>')
    expect(xml).toMatch(/<StartBoundary>2026-01-02T00:\d\d:00<\/StartBoundary>/)
    expect(unlinked).toEqual([xmlPath])
  })

  it('honours task name override', () => {
    expect(buildSchtasksCreateArgs('f.xml', 'x')).toEqual(['/Create', '/TN', 'x', '/XML', 'f.xml', '/F'])
  })

  it('deletes and queries', async () => {
    const a = makeDeps('win32')
    await removeSchedule(a.deps)
    expect(a.calls).toEqual([['schtasks', ['/Delete', '/TN', 'codeburn-sync', '/F']]])
    const row = '"HOST","\\codeburn-sync","1/3/2026 12:07:00 PM","Ready","Interactive only","1/2/2026 12:07:01 PM","0","CodeBurn"'
    const b = makeDeps('win32', async () => `\r\n${row}\r\n${row}\r\n`)
    expect(await getScheduleStatus(b.deps)).toEqual({
      installed: true,
      mechanism: 'schtasks',
      detail: 'status Ready, next run 1/3/2026 12:07:00 PM, last run 1/2/2026 12:07:01 PM',
    })
    expect(b.calls).toEqual([['schtasks', ['/Query', '/TN', 'codeburn-sync', '/V', '/FO', 'CSV', '/NH']]])
    const c = makeDeps('win32', async () => { throw new Error('nope') })
    expect((await getScheduleStatus(c.deps)).installed).toBe(false)
  })

  it('summarizes never-run and failed-to-start tasks', () => {
    expect(summarizeSchtasksQuery('"H","\\t","N/A","Ready","Interactive only","11/30/1999 12:00:00 AM","267011","A"'))
      .toBe('status Ready, next run N/A, not run yet')
    expect(summarizeSchtasksQuery('"H","\\t","N","Ready","I","L","-2147024894","A"'))
      .toBe('status Ready, next run N, last run L, last result 0x80070002')
    expect(summarizeSchtasksQuery('unexpected')).toBe('unexpected')
  })

  it('flags tasks created by older builds for upgrade', async () => {
    const old = makeDeps('win32', async () => '<Task><Actions><Exec><Command>node.exe</Command></Exec></Actions></Task>')
    expect(await scheduleNeedsUpgrade(old.deps)).toBe(true)
    expect(old.calls).toEqual([['schtasks', ['/Query', '/TN', 'codeburn-sync', '/XML']]])
    const current = makeDeps('win32', async () => buildWindowsTaskXml('daily', 'n', 's', opts))
    expect(await scheduleNeedsUpgrade(current.deps)).toBe(false)
    const missing = makeDeps('win32', async () => { throw new Error('not found') })
    expect(await scheduleNeedsUpgrade(missing.deps)).toBe(false)
    expect(await scheduleNeedsUpgrade(makeDeps('darwin').deps)).toBe(false)
  })

  it('only lets the install the old task runs replace it', async () => {
    const xml = '<Task><Actions><Exec><Command>C:\\nodejs\\node.exe</Command><Arguments>&quot;C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\codeburn\\dist\\cli.js&quot; sync auto run</Arguments></Exec></Actions></Task>'
    const old = makeDeps('win32', async () => xml)
    expect(await scheduleNeedsUpgrade(old.deps, 'c:\\users\\u\\appdata\\roaming\\npm\\node_modules\\codeburn\\dist\\cli.js')).toBe(true)
    expect(await scheduleNeedsUpgrade(old.deps, 'D:\\repos\\codeburn\\src\\cli.ts')).toBe(false)
  })

  it('wraps create failures, still removes the temp file, and tolerates delete failures', async () => {
    const { deps, unlinked } = makeDeps('win32', async () => { throw new Error('denied') })
    await expect(installSchedule('daily', 'n', 's', deps)).rejects.toThrow(/Failed to install schedule: denied/)
    expect(unlinked).toHaveLength(1)
    await expect(removeSchedule(deps)).resolves.toBeUndefined()
  })
})

describe('linux schedule', () => {
  it('writes unit files and enables the timer', async () => {
    const { deps, calls, writes } = makeDeps('linux')
    await installSchedule('daily', '/usr/bin/node', '/opt/my dir/cli.js', deps)
    const dir = join('/home/u', '.config', 'systemd', 'user')
    const service = writes[join(dir, 'codeburn-sync.service')]
    const timer = writes[join(dir, 'codeburn-sync.timer')]
    expect(service).toContain('ExecStart="/usr/bin/node" "/opt/my dir/cli.js" sync auto run')
    expect(timer).toContain('OnCalendar=daily')
    expect(timer).toContain('Persistent=true')
    expect(calls.map(c => c[1].join(' '))).toEqual([
      '--user show-environment',
      '--user daemon-reload',
      '--user enable --now codeburn-sync.timer',
    ])
  })

  it('uses hourly calendar and escapes percent signs', () => {
    expect(buildSystemdTimer('hourly')).toContain('OnCalendar=hourly')
    expect(buildSystemdService('/n', '/a%b')).toContain('"/a%%b"')
  })

  it('falls back to crontab hint when systemctl --user is unavailable', async () => {
    const { deps, calls, writes, warnings } = makeDeps('linux', async () => { throw new Error('no bus') })
    await installSchedule('hourly', '/usr/bin/node', '/cli.js', deps)
    expect(calls).toHaveLength(1)
    expect(Object.keys(writes)).toHaveLength(0)
    expect(warnings.join('')).toContain('0 * * * * /usr/bin/node /cli.js sync auto run')
  })

  it('removes units', async () => {
    const { deps, calls } = makeDeps('linux')
    await removeSchedule(deps)
    expect(calls[0][1]).toEqual(['--user', 'disable', '--now', 'codeburn-sync.timer'])
    expect(deps.fs!.unlinkSync).toHaveBeenCalledTimes(2)
  })
})

describe('macOS schedule unchanged', () => {
  it('writes the plist and loads via launchctl', async () => {
    const { deps, calls, writes } = makeDeps('darwin')
    await installSchedule('daily', '/usr/bin/node', '/cli.js', deps)
    const plist = join('/home/u', 'Library', 'LaunchAgents', 'com.codeburn.sync-auto.plist')
    expect(writes[plist]).toContain('<integer>86400</integer>')
    expect(calls).toEqual([
      ['/bin/launchctl', ['unload', plist]],
      ['/bin/launchctl', ['load', plist]],
    ])
  })

  it('reports installed only when launchd has the job loaded', async () => {
    const loaded = makeDeps('darwin')
    expect((await getScheduleStatus(loaded.deps)).installed).toBe(true)
    expect(loaded.calls).toEqual([['/bin/launchctl', ['list', 'com.codeburn.sync-auto']]])
    const notLoaded = makeDeps('darwin', async () => { throw new Error('Could not find service') })
    const status = await getScheduleStatus(notLoaded.deps)
    expect(status.installed).toBe(false)
    expect(status.detail).toMatch(/not loaded/)
  })

  it('unloads and deletes on remove', async () => {
    const { deps, calls } = makeDeps('darwin')
    await removeSchedule(deps)
    expect(calls[0][0]).toBe('/bin/launchctl')
    expect(deps.fs!.unlinkSync).toHaveBeenCalledTimes(1)
  })
})
