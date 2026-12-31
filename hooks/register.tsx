import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionUsage } from 'claude-code'

import type { JobProgressTask, Spent } from '../types'

// One file per job in ~/.claude/progress/<id>.json, written by the job (bin/progress.py, bin/progress_tail.ps1):
// { title, done, total, unit, started, eta_s, updated, finished, stopped, session, project }, times in unix seconds.
// `session`: the Claude session that launched the job (CLAUDE_JOB_SESSION, set below for everything this session
// starts); `project`: where the job runs, for jobs started outside Claude.
type Job = {
  title?: string
  done?: number
  total?: number
  unit?: string
  started?: number
  eta_s?: number | null
  updated?: number
  finished?: boolean
  stopped?: boolean // ended before its total (progress_tail: the log's writer is gone)
  session?: string | null
  project?: string | null
}
type Bg = JobProgressTask // a background shell of this session (types/index.d.ts)
type State = 'run' | 'stale' | 'done' | 'fail' | 'stop' // stop: stopped on purpose, kept and dropped like done
// isTimer: time, not counted work: a ring in place of the dot and a wait bar (filled to f, or sweeping without f)
// `spent`: what Claude's responses about the job cost; `info`: a file job's start, run time and rate; both in a card
// while the row is hovered. `seen`: a finished row's key in the store's `seen:` entries
type Row = { id: string; title: string; f: number | undefined; counts: string; tail: string; state: State; isTimer?: boolean; spent?: string; info?: string; seen?: string }

const TICK_MS = 2000
const STALE_S = 60 // no update for this long: stalled
// A finished row stays as long as the job ran, 15 s to KEEP_FINISHED_S, counted on the presence clock from when the
// person first saw it: drawn on the band's open page while they were at Claude. Unseen, it waits for them.
const KEEP_FINISHED_S = 600
const KEEP_ENDED_S = 12 * 3600 // a finished file job's file is read this long at most, waiting for the person
const SHOW_AFTER_S = 10 // a background task shows once it has run this long
const KEEP_S = 3600 // an unfinished job's file not touched for this long is dropped (a crashed job)
const OUTPUT_TAIL = 64 << 10 // of a task's output, the last bytes are read: its last line has all the progress
const IDLE_TICKS = 3 // with no row in any chat, one tick in this many runs

// A tab of the band: this session's jobs, another session's (from what its own mod publishes), or file jobs of a
// project with no session.
type Group = { id: string; label: string; rows: Row[]; isSelf?: boolean }
// What a session's mod publishes for the others, in the store every session on the machine shares ($.store, key
// chat:<id>): rewritten when its rows change and every PUBLISH_S, so an entry gone quiet past ALIVE_S is a closed chat,
// and past FORGET_S it is deleted (by whichever chat sees it), as a chat's own is when it ends. sync:<id> holds the
// last sync another chat's ⟳ Refresh asked of it. Files could not be deleted ($.fs has no delete), so they piled up.
// `jobs`: what Claude spent on its file jobs (by "<id>@<started>"), which the other chats read from the files themselves
type Published = { session: string; label: string; updated: number; rows: Row[]; jobs?: Record<string, string> }
const PUBLISH_S = 10
const ALIVE_S = 60
const FORGET_S = 3600

let groups: Group[] = []
let selfId = '' // this session
let label = '' // this session's tab: "<folder> · <start of its first message>"
let published = ''
let publishedAt = 0
const lastPub = new Map<string, { mtime: number; v: Published }>() // read again only when the file moved
let runNow: (() => Promise<void>) | undefined // the tick, for a press that should show at once
let progressDir = '' // ~/.claude/progress
let syncSeen: number | undefined // when the last sync request another chat left for this one was made (undefined: not listed yet)
let folder = '' // this session's project folder
const lastGood = new Map<string, { mtime: number; v: Job }>() // read again only when the file moved
const seenAt = new Map<string, number>() // the presence clock when a finished row was first seen, by its `seen` key
const marked = new Set<string>() // the rows this chat has marked seen
const lastLine = new Map<string, { size: number; line: string }>() // a task's output: its last line, its size then
const firstSeen = new Map<string, { t: number; done: number }>() // the rate is measured from here
const isOver = (r: Row) => r.state === 'done' || r.state === 'fail' || r.state === 'stop'
// Rows the person dismissed: "bg-<id>" for a background task, "<id>@<started>" for a file job (a new run of it shows
// again). ponytail: module memory, so a reload of the mod shows a dismissed file job again until its file goes quiet
// for an hour. Upgrade: keep them in $.state beside the tasks.
const gone = new Set<string>()
let asking: string | undefined // the running row whose "stop tracking?" is on screen
// The session's background shells: worked on here, kept in $.state so a reload of the mod (an update) keeps them.
const bg = new Map<string, Bg>()
const tasks = atom({ plugin: 'detaly', key: 'tasks' } as const, [] as [string, Bg][])
function save($: EngineInterface) {
  return update($, tasks, () => [...bg])
}

const num = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(1))

const dur = (s: number) => {
  if (s < 60) return `${Math.round(s)} s`
  if (s < 3600) return `${Math.round(s / 60)} min`
  const m = Math.round(s / 60)
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
}

const clock = (s: number) => {
  const t = Math.floor(s)
  const mm = String(Math.floor(t / 60) % 60).padStart(t >= 3600 ? 2 : 1, '0')
  return `${t >= 3600 ? `${Math.floor(t / 3600)}:` : ''}${mm}:${String(t % 60).padStart(2, '0')}`
}

// the local clock time `dt` s from now: "17:42", "09:10 +1d" on a later day, "22:30 -1d" on an earlier one
const clockAt = (now: number, dt: number) => {
  const end = new Date((now + dt) * 1000)
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(end) - day(new Date(now * 1000))) / 86_400_000)
  const hm = `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`
  return `${hm}${days > 0 ? ` +${days}d` : days < 0 ? ` ${days}d` : ''}`
}
// "17 min left · 17:42": what is left and the local clock time it ends at
// `isCoarse`: whole minutes ("<1 min"), so a timer's row changes once a minute, not every tick
export const leftAt = (now: number, left: number, isCoarse = false) => `${isCoarse ? coarse(left) : dur(left)} left · ${clockAt(now, left)}`
const coarse = (s: number) => (s < 60 ? '<1 min' : dur(s))

// "~15 min", "1 h 20 min", "90 s", "~2ч": the duration a description names, in seconds
export const expectOf = (text: string) => {
  let s = 0
  for (const [, n = '', unit = ''] of text.matchAll(/(\d+(?:[.,]\d+)?)\s*([a-zа-я]+)/giu)) {
    const x = Number(n.replace(',', '.'))
    const u = unit.toLowerCase()
    if (/^(h|hr|hrs|hours?|ч|час\p{L}*)$/u.test(u)) s += x * 3600
    else if (/^(m|min|mins|minutes?|мин\p{L}*)$/u.test(u)) s += x * 60
    else if (/^(s|sec|secs|seconds?|с|сек\p{L}*)$/u.test(u)) s += x
  }
  return s > 0 ? s : undefined
}

// Progress in a task's last output line: "42%" or "12/100" (tqdm, most CLIs)
const lastLineOf = (text: string) => text.split(/[\r\n]+/).filter(l => l.trim()).pop() ?? ''
export const progressOf = (output: string) => {
  const line = lastLineOf(output)
  const kn = [...line.matchAll(/(?:^|[\s[(|])(\d+)\s*\/\s*(\d+)(?=$|[\s\])|,:])/g)].pop()
  if (kn && Number(kn[2]) > 0 && Number(kn[1]) <= Number(kn[2])) return { f: Number(kn[1]) / Number(kn[2]), counts: `${kn[1]} / ${kn[2]}` }
  const pct = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].pop()
  if (pct && Number(pct[1]) <= 100) return { f: Number(pct[1]) / 100, counts: '' }
  return undefined
}

// "at ~18:10", "until 17:25", "до 18:10": seconds from now to that local clock time (tomorrow once it has passed)
const UNTIL = /(?:\b(?:at|until|till|by)|(?:^|\s)(?:до|к|в))\s*~?\s*(\d{1,2}):(\d{2})(?![:\d])/iu
export const untilOf = (now: number, text: string) => {
  const m = UNTIL.exec(text)
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return undefined
  const end = new Date(now * 1000)
  end.setHours(Number(m[1]), Number(m[2]), 0, 0)
  const s = end.getTime() / 1000 - now
  return s < -60 ? s + 86_400 : s > 0 ? s : undefined
}

// A task seen at `now`: a clock time its description names leaves the title (the row ends with it) and is the end,
// exact even when the start is unknown (`isUntil`); else a duration it names, counted from the start.
function trackOf(now: number, description: string, more: Partial<Bg>): Bg {
  const until = untilOf(now, description)
  if (until === undefined) return { title: description, started: now, expectS: more.isLate ? undefined : expectOf(description), ...more }
  const title = description.replace(UNTIL, '').replace(/\s{2,}/g, ' ').replace(/[\s,;:]+$/, '') || description
  return { title, started: now, expectS: until, isUntil: true, ...more }
}

// A background task's end as its notification says it: <task-id>, then <status>.
// One notification may name many tasks under one status: the engine's note after a restart lists every shell the
// previous run left unfinished ("<task-id>a</task-id><task-id>b</task-id>…<status>stopped</status>").
// The status must be the same notification's: the gap to it crosses no other <task-id> nor a notification's end (a
// Monitor's event has none, and its id took the next notification's status).
const NOTE = /((?:<task-id>[^<]+<\/task-id>\s*)+)(?:(?!<task-id>|<\/task-notification>)[\s\S])*?<status>([^<]+)<\/status>/g
export const endsIn = (text: string) =>
  [...text.matchAll(NOTE)].flatMap(([, ids = '', status = '']) => [...ids.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(([, id = '']) => [id, status] as const))

// What the conversation says of this session's background shells, as the model reads it ($.session.messages in its
// API form: reminders and what came glued to a tool's result included, the last compaction's summary in place of what
// it replaced): each launch (a Bash or PowerShell call run in the background, its result naming the id), each end (a
// notification wherever it sits, a TaskStop or KillShell). Read when the mod loads, at ⟳ Refresh and after each turn
// while a shell runs, in place of the list of what still runs that a turn's end (classic.Stop) carried: a security
// default seated for an organization keeps classic events, and the notifications' rows, from a person's mods.
// Shells running that the mod does not follow (missed, or dismissed while running) are followed again, start unknown;
// followed ones that ended are ended; one followed with its start unknown whose launch the conversation no longer
// holds, nor its end, is ended too (nothing says it runs: a compaction took both).
// A long conversation is megabytes to hand over, so after a turn only its new messages are read (`grown`: a loop's
// length at its last request, and when last read), and what is not in them says nothing of a shell.
const grown = new Map<string, { now: number; read: number }>() // by agent id, '' the main loop
const newIn = (loop: string) => {
  const g = grown.get(loop)
  // more than the difference: a message may be several of the entries `last` counts (each of a response's results), and
  // the last response came after that request was counted; a conversation that shrank was compacted: whole
  return g && g.read > 0 && g.now >= g.read ? Math.min(4096, 3 * (g.now - g.read) + 20) : undefined
}
const textOf = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map(x => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : '')).join('\n')
      : ''
// A subagent's shells end in its own conversation (its notifications are delivered there), read by its id; one whose
// conversation can no longer be read (the agent is gone) leaves its shells nothing to say they run: they end.
// A stopped subagent takes its shells with it, and nobody is told of their ends: the mark the stop leaves in its
// conversation ends the ones launched before it (it may be resumed, and launch more). One stopped between turns, waiting
// for its shells, gets no mark: the engine's list of agents says it is killed, and soon no longer holds it (one whose
// shells run stays there as waiting, even done with its turn). A workflow's agents are never listed, so an agent's
// absence counts at a load and at ⟳ Refresh alone, not after each turn.
// `isAsked` (⟳ Refresh): the session's other agents are read as well when a running shell is nobody's, and one no
// conversation launched ends too, so one followed before the mod knew whose it was cannot hang; not done unasked,
// since a compaction takes the launch of a shell that still runs. `isNew`: after a turn, the new messages alone.
async function reconcile($: EngineInterface, isAsked = false, isNew = false) {
  const launches = new Map<string, Launch>()
  const ends = new Map<string, string>()
  const goneAgents = new Set<string>()
  let isPart = false
  const readLoop = async (loop: string, isWhole = !isNew): Promise<true | undefined> => {
    const last = isWhole ? undefined : newIn(loop)
    const g = grown.get(loop)
    const its = await $.session.messages({ as: 'api', ...(loop ? { agentId: loop } : {}), ...(last ? { last } : {}) }).catch(() => undefined)
    if (!Array.isArray(its)) return void (loop && goneAgents.add(loop))
    if (g) g.read = g.now
    if (last) isPart = true
    // a stop's mark among the new messages: which launches came before it, the whole conversation says
    return scan(its, launches, ends, loop) && last ? readLoop(loop, true) : true
  }
  if (!(await readLoop(''))) return
  const running = [...bg].filter(([, t]) => t.endedAt === undefined)
  const agents = new Set(running.flatMap(([, t]) => (t.agentId ? [t.agentId] : [])))
  if (isAsked && running.some(([id, t]) => !t.agentId && !launches.has(id))) for (const a of await $.agent.list().catch(() => [])) agents.add(a.id)
  for (const agentId of agents) await readLoop(agentId)
  const listed = agents.size ? await $.agent.list().catch(() => undefined) : undefined
  const isStopped = (agentId: string | undefined) => {
    if (!agentId || !listed) return false
    const a = listed.find(a => a.id === agentId)
    return a ? a.status === 'killed' : !isNew
  }
  const now = (await $.clock.now()) / 1000
  let isChanged = false
  for (const [id, l] of launches)
    if (!ends.has(id) && !isStopped(l.agentId) && !bg.has(id) && !gone.has(`bg-${id}`)) {
      bg.set(id, trackOf(now, l.title, { isLate: true, output: l.output, ...(l.agentId ? { agentId: l.agentId } : {}) }))
      isChanged = true
    }
  for (const [id, t] of bg) {
    if (t.endedAt !== undefined) continue
    const isBlind = (!isPart && (t.isLate || isAsked) && !launches.has(id)) || (t.agentId !== undefined && goneAgents.has(t.agentId))
    const status = ends.get(id) ?? (isStopped(t.agentId) ? 'killed' : isBlind ? 'ended' : undefined)
    if (status) {
      // a killed one is found out late: its output was last written as it died
      const diedAt = status === 'killed' && t.output ? (await $.fs.stat(t.output).catch(() => undefined))?.mtimeMs : undefined
      Object.assign(t, { endedAt: diedAt ? Math.max(t.started, Math.min(now, diedAt / 1000)) : now, status })
      isChanged = true
    }
  }
  if (isChanged) await save($)
}
// One conversation's launches and ends, added to the maps (`loop`: the subagent whose it is, '' the main one); true: it
// holds the mark of a stopped subagent.
type Launch = { title: string; output?: string; agentId?: string }
const NO_TASK = /No task found/ // a stop's answer for a shell that no longer runs
// The mark of a stopped subagent, as the engine words it for the model: a stop by the person, one by the engine or a
// TaskStop (the transcript file says "Request interrupted by user" there too), and the session's own end.
const CUT = /^\[(?:Request interrupted by user|This turn ended before it finished|Request interrupted: the session ended)/m
function scan(msgs: { role?: string; content: { type: string; [k: string]: unknown }[] }[], launches: Map<string, Launch>, ends: Map<string, string>, loop: string) {
  const its: string[] = [] // launched so far
  let killed: string[] | undefined // of them, by the time of the last stop
  const asked = new Map<string, string>() // a background launch's tool_use id -> its title
  const stopping = new Map<string, string>() // a TaskStop's tool_use id -> the task it names
  for (const m of msgs) {
    for (const b of m.content) {
      if (b.type === 'tool_use') {
        const input = (b.input ?? {}) as { run_in_background?: unknown; description?: unknown; command?: unknown; task_id?: unknown; shell_id?: unknown }
        const name = String(b.name ?? '')
        if (/^(Bash|PowerShell)$/.test(name) && input.run_in_background === true)
          asked.set(String(b.id), String(input.description ?? '').trim() || String(input.command ?? '').slice(0, 60))
        else if (/^(TaskStop|KillShell)$/.test(name)) stopping.set(String(b.id), String(input.task_id ?? input.shell_id ?? ''))
        continue
      }
      const text = b.type === 'text' ? String(b.text ?? '') : b.type === 'tool_result' ? textOf(b.content) : ''
      if (b.type === 'tool_result') {
        const use = String(b.tool_use_id ?? '')
        const id = /with ID: (\w+)/.exec(text)?.[1]
        const title = asked.get(use)
        if (id && title !== undefined) {
          launches.set(id, { title, output: /written to: (.+?\.output)/.exec(text)?.[1], agentId: loop || undefined })
          its.push(id)
        }
        const stopped = stopping.get(use)
        if (stopped && b.is_error !== true) ends.set(stopped, 'stopped')
        else if (stopped && NO_TASK.test(text) && !ends.has(stopped)) ends.set(stopped, 'ended')
      } else if (loop && m.role === 'user' && CUT.test(text)) killed = [...its]
      for (const [id, status] of endsIn(text)) ends.set(id, status)
    }
  }
  for (const id of killed ?? []) if (!ends.has(id)) ends.set(id, 'killed')
  return killed !== undefined
}

// A background shell's launch: its result names the task id and the file its output goes to.
function launched(now: number, description: string | undefined, command: string, text: string | undefined) {
  const id = text ? /with ID: (\w+)/.exec(text)?.[1] : undefined
  if (!id) return
  bg.set(id, trackOf(now, description?.trim() || command.slice(0, 60), { output: /written to: (.+?\.output)/.exec(text ?? '')?.[1] }))
  return id
}

// What Claude's responses about a background shell cost. A response is charged to the shells it launches, the ones its
// tool calls name (their id is in the output file's name too), and, through a turn the shells' ends woke, to those;
// split evenly when it is several. Its dollars are the session's cost before and after it.
let isTurn = false
let woke: string[] = [] // shells whose end arrived while no turn ran: the next turn is theirs
let turnOf: string[] = [] // the shells the running turn is charged to
let launchShare: Spent | undefined // the last response's share for each shell it launched
// the shells launched while a response still streams: the engine runs a call as soon as it is whole, before the
// response ends and its cost is known
let launchedInStep: string[] | undefined
const plus = (a: Spent | undefined, b: Spent): Spent => ({
  tokensIn: (a?.tokensIn ?? 0) + b.tokensIn,
  out: (a?.out ?? 0) + b.out,
  usd: (a?.usd ?? 0) + b.usd,
  steps: (a?.steps ?? 0) + b.steps,
})
const share = (s: Spent, n: number): Spent => ({ tokensIn: s.tokensIn / n, out: s.out / n, usd: s.usd / n, steps: s.steps / n })
// the shells a response is about: the turn's and the ones its tool calls name; and how many it launches. `jobs`: this
// chat's file jobs ("<id>@<started>"), about which a response is when its calls name the id as a word ("walk14" in
// walk14_train.log, not in walk14b)
export function chargesOf(uses: readonly { name: string; input: unknown }[], ids: Iterable<string>, turn: readonly string[], jobs: Iterable<string> = []) {
  const named = new Set(turn)
  const text = uses.map(u => JSON.stringify(u.input ?? ''))
  for (const id of ids) if (text.some(x => x.includes(id))) named.add(id)
  const isBg = (u: { name: string; input: unknown }) =>
    /^(Bash|PowerShell)$/.test(u.name) && (u.input as { run_in_background?: unknown } | null)?.run_in_background === true
  const isWord = (id: string) => {
    const re = new RegExp(`(?<![A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`)
    return text.some(x => re.test(x))
  }
  const namedJobs = [...jobs].filter(k => isWord(k.slice(0, k.lastIndexOf('@'))))
  return { named: [...named], launches: uses.filter(isBg).length, jobs: namedJobs }
}
export const spentText = (s: Spent) => {
  const n = Math.round(s.steps)
  return `Claude on it: $${s.usd.toFixed(2)} · ${big(Math.round(s.tokensIn))} in · ${big(Math.round(s.out))} out · ${n} ${n === 1 ? 'response' : 'responses'}`
}

// The presence clock: seconds the person has spent at Claude (its window in front, input within IDLE_S), summed by one
// chat's watcher, a PowerShell child asking Windows every PRESENCE_EVERY_S, and kept in the store every chat shares
// (`presence`), so all of them read one clock; a chat that finds it stale starts its own watcher. It runs only while
// some finished row waits on it (hasEnded), so mostly there is no child at all. undefined (another OS, no watcher
// yet): rows go by the wall clock.
type Presence = { activeS: number; at: number; by: string; here: boolean }
const PRESENCE_EVERY_S = 10
const PRESENCE_STALE_S = 30
const IDLE_S = 60
let activeNow: number | undefined
let clockS: number | undefined // the clock's last value, live or not: with no watcher it stands, it does not vanish
let isHere = false // the person at Claude at the last sample
let isWindows = false
let watchFailed = false // no sample ever came: the wall clock serves
let watchTried = 0
let watching = false // this module's watcher runs: never two
let watcherPid: number | undefined // its PowerShell, which a stop file ends
const SPAWN_AFTER_S = 120 // a clock gone quiet this long starts a watcher here (another chat's may be just slow)
const PRESENCE_PS =
  `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DetalyIdle { ` +
  `[StructLayout(LayoutKind.Sequential)] public struct L { public uint Size; public uint Time; } ` +
  `[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref L l); [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow(); ` +
  `[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); ` +
  `public static string Now() { L l = new L(); l.Size = 8; GetLastInputInfo(ref l); uint idle = unchecked((uint)Environment.TickCount - l.Time) / 1000; ` +
  `uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); string n = ""; ` +
  `try { n = System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch { } return idle + " " + n; } }'\n` +
  // it ends itself: its stop file there (DETALY_STOP: the mod gave up listening), its chat gone, or 4 h old
  `$par = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId; $stop = Join-Path $env:DETALY_STOP "presence-stop-$PID"; $t0 = Get-Date; "pid $PID"\n` +
  `while ($true) { [DetalyIdle]::Now(); Start-Sleep ${PRESENCE_EVERY_S}; if ((Test-Path $stop) -or -not (Get-Process -Id $par -ErrorAction SilentlyContinue) -or ((Get-Date) - $t0).TotalHours -gt 4) { Remove-Item $stop -ErrorAction SilentlyContinue; exit } }\n`
// The watcher: "pid <n>" first, then "<idle s> <process in front>" a line; written to the store while no other
// chat's watcher is live. Leaving the loop should end the child, and on Windows it did not: a watcher that yielded
// left its PowerShell running, one a minute in a chat that did not own the clock, 909 by an evening (~63 MB each,
// 2026-10-30). So the child ends itself as well: its stop file, its chat gone, or 4 h old.
const stopWatcher = ($: EngineInterface, pid: number | undefined) =>
  pid ? $.fs.write(`${progressDir}/presence-stop-${pid}`, '').catch(() => {}) : Promise.resolve()
const hasEnded = () => groups.some(g => g.rows.some(r => r.seen))
async function watch($: EngineInterface) {
  let samples = 0
  watching = true
  try {
    let rest = ''
    const argv = ['powershell', '-NoProfile', '-NonInteractive', '-Command', '-']
    for await (const { stream, text } of $.process.spawn({ argv, input: PRESENCE_PS, env: { DETALY_STOP: progressDir } })) {
      if (stream !== 'stdout') continue
      const lines = (rest + text).split('\n')
      rest = lines.pop() ?? ''
      for (const l of lines) {
        const pid = /^pid (\d+)/.exec(l.trim())?.[1]
        if (pid) {
          watcherPid = Number(pid)
          await update($, watcherAtom, () => watcherPid ?? 0)
        }
      }
      const m = lines.map(l => /^(\d+) (\S*)/.exec(l.trim())).filter(x => x !== null).pop()
      if (!m) continue
      samples += 1
      const now = (await $.clock.now()) / 1000
      const p = (await $.store.get('presence').catch(() => undefined)) as Presence | undefined
      if ((p && p.by !== selfId && now - p.at < PRESENCE_STALE_S) || !hasEnded()) break
      const here = Number(m[1]) < IDLE_S && /^claude$/i.test(m[2] ?? '')
      const dt = p ? Math.max(0, Math.min(now - p.at, 2 * PRESENCE_EVERY_S)) : 0
      await $.store.set('presence', { activeS: (p?.activeS ?? 0) + (here ? dt : 0), at: now, by: selfId, here }).catch(() => {})
    }
  } catch {
    // no PowerShell, or it failed
  }
  await stopWatcher($, watcherPid)
  watcherPid = undefined
  watching = false
  if (!samples) watchFailed = true
}
// whether a row that ended at `endedAt` (wall s) after `ran` s, first seen at `seen` on the presence clock, still
// stays: unseen, for good while a presence clock can run (one between watchers too), else by the wall clock
const isKept = (now: number, endedAt: number, seen: number | undefined, ran: number) => {
  const keep = Math.min(KEEP_FINISHED_S, Math.max(15, ran))
  if (isWindows && !watchFailed) return seen === undefined || clockS === undefined || clockS - seen <= keep
  return now - endedAt <= keep
}

// A finished row's mark in the store (seen:<key> = { active, at }), read until it is there.
let sweptAt = 0 // when the store's marks were last swept
async function seenOf($: EngineInterface, key: string) {
  if (seenAt.has(key)) return
  const v = (await $.store.get(`seen:${key}`).catch(() => undefined)) as { active: number; at: number } | undefined
  if (v) seenAt.set(key, v.active)
}
async function forget($: EngineInterface, key: string) {
  seenAt.delete(key)
  marked.delete(key)
  await $.store.delete(`seen:${key}`).catch(() => {})
}
// The finished rows on the band's open page, drawn while the person is at Claude: seen, unless a chat saw them first.
async function markSeen($: EngineInterface, rows: (Row | undefined)[], nowS: number) {
  if (!isHere || activeNow === undefined || demo) return
  for (const r of rows) {
    if (!r?.seen || marked.has(r.seen)) continue
    marked.add(r.seen)
    if ((await $.store.get(`seen:${r.seen}`).catch(() => undefined)) === undefined)
      await $.store.set(`seen:${r.seen}`, { active: activeNow, at: nowS }).catch(() => {})
  }
}

// The row of a background task; undefined: drop the task, null: not yet shown
export function bgRowOf(id: string, t: Bg, now: number, output?: string): Row | null | undefined {
  const el = (t.endedAt ?? now) - t.started
  // a quick task never shows; a finished one stays as long as it ran, 15 s to 10 min of the person's time
  if (t.endedAt !== undefined && (el < SHOW_AFTER_S || !isKept(now, t.endedAt, seenAt.get(`bg-${id}`), el))) return undefined
  if (el < SHOW_AFTER_S && !t.isLate) return null
  const shown = `${t.isLate ? '≥ ' : ''}${clock(el)}`
  if (t.endedAt !== undefined) {
    const isOk = t.status === undefined || t.status === 'completed'
    const isStop = t.status === 'stopped' || t.status === 'killed' || t.status === 'ended' // ended: how, unknown
    const word = isOk ? 'done in' : `${t.status === 'ended' ? 'ended' : isStop ? 'stopped' : t.status} after`
    const tail = `${word} ${shown} · ${clockAt(now, t.endedAt - now)}` // and when
    const state = isOk ? 'done' : isStop ? 'stop' : 'fail'
    return { id: `bg-${id}`, title: t.title, f: isOk ? 1 : undefined, counts: '', tail, state, isTimer: !t.isCounted, seen: `bg-${id}` }
  }
  // an end in the description ("until ~21:35") is the clock to trust; a percent in the output may be a part of the job
  const p = output === undefined || t.isUntil ? undefined : progressOf(output)
  if (p) {
    t.isCounted = true
    // the average rate so far: the time the done share took, for the share left
    const tail = !t.isLate && p.f >= 0.02 && p.f < 1 && el >= 5 ? `~${leftAt(now, (el * (1 - p.f)) / p.f)}` : ''
    return { id: `bg-${id}`, title: t.title, f: p.f, counts: p.counts || shown, tail, state: 'run' }
  }
  // A timer row has one clock: counting down to its estimate, or up from its start without one. Minutes and 1/32
  // steps of the wait, so the row (and its pictures) change seldom rather than every tick.
  if (t.expectS && (!t.isLate || t.isUntil)) {
    const left = t.expectS - el
    const tail = left > 0 ? `${left < 60 ? '' : '~'}${leftAt(now, left, true)}` : `${coarse(-left)} over`
    return { id: `bg-${id}`, title: t.title, f: Math.min(31, Math.floor((el / t.expectS) * 32)) / 32, counts: '', tail, state: 'run', isTimer: true }
  }
  return { id: `bg-${id}`, title: t.title, f: undefined, counts: '', tail: `${t.isLate ? '≥ ' : ''}${coarse(el)}`, state: 'run', isTimer: true }
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export const isMine = (j: Job, session: string, root: string) =>
  j.session ? j.session === session : j.project ? (norm(j.project) + '/').startsWith(norm(root) + '/') : true

// fileAge: s since the file was written. progress_tail rewrites its file every 2 s (it writes `stopped`): one quiet for
// a minute short of its end is a tail that died, with its job as a rule (killed together): stopped
export function rowOf(id: string, j: Job, now: number, fileAge = 0): Row | undefined {
  if (j.stopped === false && !j.finished && fileAge > 60) j = { ...j, stopped: true }
  const updated = j.updated ?? now
  const age = now - updated
  const seen = j.finished || j.stopped ? `${id}@${j.started}` : undefined
  if (seen && !isKept(now, updated, seenAt.get(seen), updated - (j.started ?? updated))) return undefined
  const done = j.done ?? 0
  const total = j.total ?? 0
  const unit = j.unit ? ` ${j.unit}` : ''
  const state: State = j.finished ? 'done' : j.stopped ? 'stop' : age > STALE_S ? 'stale' : 'run'
  const at = clockAt(now, updated - now) // when it ended: its last update
  let tail = state === 'done' ? `done · ${at}` : state === 'stop' ? `stopped · ${at}` : state === 'stale' ? `stalled ${dur(age)}` : ''
  if (state === 'run' && total > 0) {
    let eta = j.eta_s ?? undefined
    if (eta === undefined) {
      const key = `${id}@${j.started}`
      const seen = firstSeen.get(key) ?? { t: updated, done }
      firstSeen.set(key, seen)
      const rate =
        updated - seen.t >= 10 && done > seen.done
          ? (done - seen.done) / (updated - seen.t)
          : j.started && updated > j.started && done > 0
            ? done / (updated - j.started)
            : 0
      if (rate > 0) eta = (total - done) / rate
    }
    if (eta !== undefined) tail = leftAt(updated, eta)
  }
  // "Started 10:42 · running 1 h 12 min · 4.1 it/s": the rate is the run's average
  const ran = (state === 'run' || state === 'stale' ? now : updated) - (j.started ?? now)
  const rate = ran > 0 && done > 0 ? ` · ${perTime(done / ran, j.unit)}` : ''
  const info = j.started ? `Started ${clockAt(now, j.started - now)} · ${state === 'run' || state === 'stale' ? 'running' : 'ran'} ${dur(ran)}${rate}` : undefined
  return {
    id,
    title: j.title ?? id,
    f: total > 0 ? Math.min(1, Math.max(0, done / total)) : undefined,
    counts: total > 0 ? `${num(done)} / ${num(total)}${unit}` : `${num(done)}${unit}`,
    tail,
    state,
    info,
    ...(seen ? { seen } : {}),
  }
}
// "4.1 it/s", "16 it/min", "2.5/h"
const perTime = (perS: number, unit?: string) => {
  const [x, per] = perS >= 1 ? [perS, 's'] : perS * 60 >= 1 ? [perS * 60, 'min'] : [perS * 3600, 'h']
  return `${x >= 10 ? Math.round(x) : x.toFixed(1)}${unit ? ` ${unit}` : ''}/${per}`
}

const tabAtom = atom({ plugin: 'detaly', key: 'tab' } as const, '')
const closedAtom = atom({ plugin: 'detaly', key: 'closed' } as const, [] as string[])
const miniAtom = atom({ plugin: 'detaly', key: 'mini' } as const, false)
// The band never grows past its room, so the engine never scrolls it: a desktop moved a taller band itself before
// the mod could answer, and the tabs shook (anthropics/claude-code#99449). The rows come in pages of the room, picked
// in a numbered column at the right (its own surface module, which takes the pointer); the wheel stays the chat's.
let page = 0 // the open page
let pageOf = '' // the tab it belongs to

const unfollowed = new Map<string, Bg>() // running shells the person dismissed: ⟳ Refresh follows them again
// The ✖ on a row. This session's: a finished one leaves at once, a running one after "stop tracking? yes"; the job
// goes on, the band stops following it. Another session's row is hidden here only.
function dismiss($: EngineInterface, gid: string, id: string) {
  if (gid !== selfId) gone.add(`${gid}:${id}`)
  else if (id.startsWith('bg-')) {
    const t = bg.get(id.slice(3))
    if (t && t.endedAt === undefined) unfollowed.set(id.slice(3), t)
    bg.delete(id.slice(3))
    gone.add(id)
    void save($)
  } else gone.add(`${id}@${lastGood.get(id)?.v.started}`)
  asking = undefined
  groups = groups.map(g => (g.id === gid ? { ...g, rows: g.rows.filter(r => r.id !== id) } : g))
  $.ui.invalidate('ui.render')
}
function ask($: EngineInterface, id: string | undefined) {
  asking = id
  $.ui.invalidate('ui.render')
}

// This chat's own sync: what it dismissed comes back, and the shells the last turn's end saw running that it does not
// follow (missed, or dismissed while still running) are followed again, start unknown. Its own dismissals are the keys
// with no ':' ("bg-<id>", "<file id>@<started>"); another chat's rows hidden here are "<chat>:<row>".
async function syncSelf($: EngineInterface) {
  for (const k of [...gone]) if (!k.includes(':')) gone.delete(k)
  for (const [id, t] of unfollowed) bg.set(id, t)
  unfollowed.clear()
  // the conversation says whether the running ones ended; with none running there is nothing to ask it (each launch
  // passes the mod, and a load reads it whole), and a long one costs a visible bump of CPU to read
  if ([...bg.values()].some(t => t.endedAt === undefined)) await reconcile($, true)
  for (const t of bg.values()) if (t.endedAt === undefined) t.isCounted = undefined // its kind read again from its output
  await save($)
}

// A tab's sync. This chat: its own sync. Another chat: what was hidden here comes back, and that chat is asked to sync
// itself (a request file its mod reads on its next tick). All: both, for every chat, and closed tabs come back.
async function syncTab($: EngineInterface, id: string) {
  if (id === 'all' || id === selfId) await syncSelf($)
  for (const g of groups) {
    if (g.isSelf || (id !== 'all' && g.id !== id)) continue
    for (const k of [...gone]) if (k.startsWith(`${g.id}:`)) gone.delete(k)
    if (!g.id.startsWith('project:')) await $.store.set(`sync:${g.id}`, Date.now()).catch(() => {})
  }
  if (id === 'all') await update($, closedAtom, () => [])
  await runNow?.()
}

// A tab's ⟳ Refresh: its sync, then its finished rows leave (this chat's for good, another chat's here).
async function refreshTab($: EngineInterface, id: string) {
  await syncTab($, id)
  for (const g of groups) if (id === 'all' || g.id === id) for (const r of g.rows) if (isOver(r)) dismiss($, g.id, r.id)
}

// A small JSON file read again only when its mtime moved; one caught half-written keeps its last content.
async function fresh<T>($: EngineInterface, cache: Map<string, { mtime: number; v: T }>, key: string, path: string, mtime: number) {
  const was = cache.get(key)
  if (was?.mtime === mtime) return was.v
  const v = await $.fs.read(path).then(text => JSON.parse(text) as T).catch(() => undefined)
  if (v === undefined) return was?.v
  cache.set(key, { mtime, v })
  return v
}

async function tick($: EngineInterface, dir: string, root: string) {
  const now = (await $.clock.now()) / 1000
  // the presence clock, and a watcher of this chat's when none is live
  const pr = (await $.store.get('presence').catch(() => undefined)) as Presence | undefined
  clockS = pr?.activeS
  activeNow = pr && now - pr.at < PRESENCE_STALE_S ? pr.activeS : undefined
  const wasHere = isHere
  isHere = activeNow !== undefined && pr?.here === true
  if (isHere && !wasHere) $.ui.invalidate('ui.render') // back at Claude: what the band shows now is seen
  if (activeNow === undefined && isWindows && !demo && !watching && hasEnded() && !(pr && now - pr.at < SPAWN_AFTER_S) && now - watchTried > 60) {
    watchTried = now
    void watch($)
  }
  // file jobs (any session's or none)
  const files: { id: string; job: Job; row: Row }[] = []
  const listed = new Set<string>()
  const entries = await $.fs.list(dir).catch(() => [])
  // a stop file its watcher did not live to take away (900 of them made every tick of every chat six times dearer)
  for (const f of entries) if (f.name.startsWith('presence-stop-') && now - f.mtimeMs / 1000 > 60) await $.fs.remove(`${dir}/${f.name}`).catch(() => {})
  for (const f of entries.filter(f => f.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name))) {
    if (f.kind !== 'file' || f.name === 'demo.json' || now - f.mtimeMs / 1000 > KEEP_ENDED_S) continue
    const id = f.name.slice(0, -5)
    listed.add(id)
    const job = await fresh<Job>($, lastGood, id, `${dir}/${f.name}`, f.mtimeMs)
    if (!job) continue
    const isEnded = job.finished || job.stopped
    if (!isEnded && now - f.mtimeMs / 1000 > KEEP_S) continue
    if (isEnded) await seenOf($, `${id}@${job.started}`)
    const row = rowOf(id, job, now, now - f.mtimeMs / 1000)
    if (row && !gone.has(`${id}@${job.started}`)) files.push({ id, job, row })
  }
  // the caches keep only what is still listed
  for (const id of lastGood.keys()) if (!listed.has(id)) lastGood.delete(id)

  for (const k of firstSeen.keys()) if (!listed.has(k.slice(0, k.lastIndexOf('@')))) firstSeen.delete(k)
  for (const id of lastLine.keys()) if (!bg.has(id)) lastLine.delete(id)
  // this session's background shells
  const own: Row[] = []
  let isChanged = false
  for (const [id, t] of bg) {
    let output: string | undefined
    if (t.endedAt === undefined && t.output) {
      // read again only when it grew
      const st = await $.fs.stat(t.output).catch(() => undefined)
      if (st && st.size > 0 && st.size !== lastLine.get(id)?.size) {
        const text = await $.fs.read(t.output, { offset: Math.max(0, st.size - OUTPUT_TAIL), length: OUTPUT_TAIL }).catch(() => undefined)
        if (text !== undefined) lastLine.set(id, { size: st.size, line: lastLineOf(text) })
      }
      output = lastLine.get(id)?.line
    }
    const wasCounted = t.isCounted
    if (t.endedAt !== undefined) await seenOf($, `bg-${id}`)
    const row = bgRowOf(id, t, now, output)
    isChanged ||= t.isCounted !== wasCounted || row === undefined
    if (row) own.push(t.spent ? { ...row, spent: spentText(t.spent) } : row)
    else if (row === undefined) {
      bg.delete(id)
      await forget($, `bg-${id}`)
    }
  }
  if (isChanged) await save($)
  // what Claude spent on this chat's file jobs; a job no longer listed is forgotten
  ownJobs = files.filter(f => isMine(f.job, selfId, root)).map(f => `${f.id}@${f.job.started}`)
  const jobSpent = await read($, jobSpentAtom)
  if (Object.keys(jobSpent).some(k => !listed.has(k.slice(0, k.lastIndexOf('@')))))
    await update($, jobSpentAtom, m => Object.fromEntries(Object.entries(m).filter(([k]) => listed.has(k.slice(0, k.lastIndexOf('@'))))))
  const jobs = Object.fromEntries(ownJobs.flatMap(k => (jobSpent[k] ? [[k, spentText(jobSpent[k])]] : [])))
  // published for the other sessions' All tab: when it changes, and as a heartbeat
  const text = JSON.stringify([own, jobs])
  if (text !== published || now - publishedAt > PUBLISH_S) {
    const pub: Published = { session: selfId, label, updated: now, rows: own, jobs }
    await $.store.set(`chat:${selfId}`, pub).catch(() => {})
    published = text
    publishedAt = now
  }
  const demoFile = entries.find(f => f.name === 'demo.json')
  demo = demoFile ? await fresh<Demo>($, lastDemo, 'demo', `${dir}/demo.json`, demoFile.mtimeMs) : undefined
  // another chat's ⟳ Refresh on this chat's tab: a request newer than the one last seen (the first read only notes it)
  const asked = Number((await $.store.get(`sync:${selfId}`).catch(() => 0)) ?? 0)
  if (syncSeen !== undefined && asked !== syncSeen) await syncSelf($)
  syncSeen = asked
  // the groups: this session (its shells and its file jobs), each live session that publishes, the rest by project
  const self: Group = {
    id: selfId,
    label: demo?.label ?? label,
    isSelf: true,
    rows: demo ? [] : [...own],
  }
  const byId = new Map<string, Group>([[selfId, self]])
  // the other chats: the store's entries (a demo's made-up chats come from files, sessions/demo-*.json)
  const chats: [string, Published][] = []
  if (!demo) {
    const keys = await $.store.keys().catch(() => [] as string[])
    // once a minute: a file job's mark goes with its file, any mark a day old (its chat ended with the row on)
    if (now - sweptAt > 60) {
      sweptAt = now
      for (const k of keys.filter(k => k.startsWith('seen:'))) {
        const key = k.slice(5)
        const v = (await $.store.get(k).catch(() => undefined)) as { at?: number } | undefined
        const isGone = !key.startsWith('bg-') && !listed.has(key.slice(0, key.lastIndexOf('@')))
        if (isGone || now - (v?.at ?? now) > 86_400) await forget($, key)
      }
    }
    for (const k of keys.filter(k => k.startsWith('chat:')).sort()) {
      const sid = k.slice(5)
      const p = sid === selfId ? undefined : ((await $.store.get(k).catch(() => undefined)) as Published | undefined)
      if (!p) continue
      if (now - p.updated > FORGET_S) {
        await $.store.delete(k).catch(() => {})
        await $.store.delete(`sync:${sid}`).catch(() => {})
      } else if (now - p.updated <= ALIVE_S) chats.push([sid, p])
    }
  } else {
    for (const f of (await $.fs.list(`${dir}/sessions`).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
      const sid = f.name.slice(0, -5)
      if (!f.name.endsWith('.json') || !sid.startsWith('demo-') || now - f.mtimeMs / 1000 > ALIVE_S) continue
      const p = await fresh<Published>($, lastPub, sid, `${dir}/sessions/${f.name}`, f.mtimeMs)
      if (p) chats.push([sid, p])
    }
  }
  for (const [sid, p] of chats) {
    if (demo && sid === 'demo-self') {
      self.rows.push(...p.rows.map(r => (r.spent || isOver(r) ? r : { ...r, spent: spentText(demoSpent(r.id)) })))
      continue
    }
    byId.set(sid, { id: sid, label: p.label, rows: p.rows.filter(r => !gone.has(`${sid}:${r.id}`)) })
  }
  // a file job's spend: this chat's own, or what the chat that launched it publishes
  const theirs = Object.assign({}, ...chats.map(([, p]) => p.jobs ?? {})) as Record<string, string>
  for (const { id, job, row: bare } of files) {
    if (demo && !id.startsWith('demo-')) continue
    const spent = jobs[`${id}@${job.started}`] ?? theirs[`${id}@${job.started}`]
    const row = spent ? { ...bare, spent } : bare
    if (isMine(job, selfId, root)) {
      self.rows.push(row)
      continue
    }
    const gid = job.session ?? `project:${job.project ?? ''}`
    const name = job.session ? `chat ${job.session.slice(0, 8)}` : (job.project ?? '').split(/[\\/]/).filter(Boolean).pop() ?? 'jobs'
    if (!byId.has(gid)) byId.set(gid, { id: gid, label: name, rows: [] })
    if (!gone.has(`${gid}:${row.id}`)) byId.get(gid)?.rows.push(row)
  }
  // what still runs first: the band scrolls past its room, and the finished rows are the ones that can wait
  const next = [...byId.values()]
    .filter(g => g.isSelf || g.rows.length > 0)
    .map(g => ({ ...g, rows: [...g.rows].sort((a, b) => Number(isOver(a)) - Number(isOver(b))) }))
  // the session's figures for the minimized band's top row (free: no breakdown asked)
  const u = demo ? demoUsage(Math.floor(now / 60) * 60) : await $.session.usage().catch(() => undefined)
  const isNewUsage = JSON.stringify(u) !== JSON.stringify(usage)
  usage = u
  if (JSON.stringify(next) !== JSON.stringify(groups) || isNewUsage) {
    groups = next
    $.ui.invalidate('ui.render')
  }
}

// Demo mode, for screenshots: ~/.claude/progress/demo.json { scene, label } turns it on. Made-up figures, this chat
// named `label` with the rows of sessions/demo-self.json (none of its own), only the made-up chats and job files (named
// demo-*), and `scene` picks what shows: all, self, mini, info
// (pinned), tools (the open tab's), name (the first cut name's card), spent (the first row's). No file: off.
type Demo = { scene?: string; label?: string }
let demo: Demo | undefined
const lastDemo = new Map<string, { mtime: number; v: Demo }>()
const demoUsage = (now: number): SessionUsage => ({
  startedAt: (now - 7_200) * 1000,
  context: { tokens: 46_000, window: 200_000, percent: 23 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 41, resetsAt: new Date((now + 6_300) * 1000).toISOString() },
    { kind: 'seven_day', percentUsed: 73, resetsAt: new Date((now + 280_000) * 1000).toISOString() },
  ],
  cost: { usd: 3.32 },
})
const demoTokens = (now: number) => ({ since: (now - 7_200) * 1000, in: 1_987_000, cacheRead: 1_700_000, cacheWrite: 120_000, out: 19_870 })
// a row's made-up spend, the same for the same row
const demoSpent = (id: string): Spent => {
  const k = [...id].reduce((n, c) => n + c.charCodeAt(0), 0)
  return { tokensIn: 120_000 + (k % 7) * 61_000, out: 900 + (k % 5) * 700, usd: 0.08 + (k % 9) * 0.07, steps: 1 + (k % 4) }
}

// The session's figures: the minimized band's top row and the tabs' ⓘ Info card. Context, rate limits (a ring
// filled to the share used: blue, amber from 70 %, red from 90 %), tokens, cost; the details in a card.
let usage: SessionUsage | undefined
let isInfoPinned = false // ⓘ Info pressed: its card stays open
const LEVEL = [
  [90, '#E5534B', 'error'],
  [70, '#E0A030', 'warning'],
  [0, '#4A8FE7', 'suggestion'],
] as const
const levelOf = (pct: number) => LEVEL.find(([from]) => pct >= from) ?? LEVEL[2]
const tokensAtom = atom({ plugin: 'detaly', key: 'tokens' } as const, { since: 0, in: 0, cacheRead: 0, cacheWrite: 0, out: 0 })
const jobSpentAtom = atom({ plugin: 'detaly', key: 'jobSpent' } as const, {} as Record<string, Spent>)
const watcherAtom = atom({ plugin: 'detaly', key: 'watcher' } as const, 0) // the presence watcher's PowerShell pid
let ownJobs: string[] = [] // this chat's file jobs, "<id>@<started>", as the last tick listed them
const big = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`)
const LIMIT = { five_hour: ['5h', '5-hour limit'], seven_day: ['week', 'Weekly limit'], spend_limit: ['spend', 'Spend limit'] } as const
type Stat = { text: string; f?: number }
function statsOf(now: number, t: { since: number; in: number; cacheRead: number; cacheWrite: number; out: number }) {
  const line: Stat[] = []
  const card: string[] = []
  const ctx = usage?.context
  if (ctx?.percent !== undefined) {
    line.push({ text: `ctx ${ctx.percent}%` })
    card.push(`Context ${big(ctx.tokens ?? 0)} of ${big(ctx.window)} tokens (${ctx.percent} %)`)
  }
  for (const r of usage?.rateLimits ?? []) {
    const [short, long] = LIMIT[r.kind as keyof typeof LIMIT] ?? [r.kind, r.kind]
    line.push({ text: `${short} ${r.percentUsed}%`, f: r.percentUsed / 100 })
    const at = r.resetsAt ? Date.parse(r.resetsAt) / 1000 : NaN
    card.push(`${long} ${r.percentUsed} %${Number.isNaN(at) ? '' : ` · resets ${clockAt(now, at - now)}`}`)
  }
  const input = t.in + t.cacheRead + t.cacheWrite
  if (input + t.out > 0) {
    line.push({ text: `${big(input)} in · ${big(t.out)} out` })
    card.push(`Tokens since ${clockAt(now, t.since / 1000 - now)}: in ${big(input)} (cache read ${big(t.cacheRead)}, written ${big(t.cacheWrite)}) · out ${big(t.out)}`)
  }
  if (usage?.cost) {
    line.push({ text: `$${usage.cost.usd.toFixed(2)}` })
    card.push(`Cost $${usage.cost.usd.toFixed(2)} · session ${coarse(now - usage.startedAt / 1000)}`)
  }
  return { line, card }
}

async function closeTab($: EngineInterface, id: string, isActive: boolean) {
  await update($, closedAtom, c => [...c, id])
  if (isActive) await update($, tabAtom, () => '')
}

// "<folder> · <start of the first message>", the folder alone before one
const labelOf = (dirName: string, text: string) => {
  const t = promptOf(text).replace(/\s+/g, ' ').slice(0, 40)
  return t ? `${dirName} · ${t}` : dirName
}
// A user row's own words: tagged blocks (reminders, command echoes) cut whole; the rows the engine itself puts in a
// transcript (worktree notes, caveats, continuations) count as none.
const promptOf = (text: string) => {
  const t = text
    .replace(/<([\w-]+)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .trim()
  return /^(You are operating in a git worktree|Caveat:|\[SYSTEM|This session is being continued)/.test(t) ? '' : t
}

// Theme keys for the text, the same hues as hex for the desktop's SVG bar (an image: no theme there).
const COLOR = { run: 'claude', stale: 'warning', done: 'success', fail: 'error', stop: 'inactive' } as const
const HEX = { run: '#D97757', stale: '#E0A030', done: '#4EBA65', fail: '#E5534B', stop: '#999999' } as const
const ICON = { run: '●', stale: '◌', done: '✓', fail: '✕', stop: '■' } as const
// ponytail: the desktop draws cells ~7.85 px wide (measured on Windows 11 at 100 % zoom); an SVG is sized in px, so
// a bar that fills its column is cells * this. Another zoom leaves the bar a little short or long of its column.
const CELL_PX = 7.85
const ICON_W = 3 // the icon cell, in cells
const X_GROW = 2 // what the ✖ that takes the icon's place needs more, in cells (even: half each side)
// ponytail: a desktop draws a name in a proportional bold face, so whether it is cut is a guess at its width by letter
// class (fitted to names seen cut or whole in a 17-cell column); a wrong guess shows the whole-name card on a name that
// fits, or none on one cut by a letter. The terminal counts cells.
const namePx = (t: string) =>
  [...t].reduce((n, c) => n + (/[iljtfrI.,:;'|!()\s]/.test(c) ? 3.9 : /[mwMW]/.test(c) ? 11.1 : /[A-Z]/.test(c) ? 8.5 : 7), 0)

const BAR_H = 20 // a bar's height in px: its numbers inside, in a row two lines tall
const THIN_H = 12 // a thin bar's, in a row one line tall (~19 px)
const PAGE_JOBS = 10 // job rows on a page at most
const TRACK = '#4d4d4d' // solid, so white numbers read on it in a dark and a light theme alike
// a hover card: a desktop draws a placed Box with no ground of its own, so the rows under it showed through
const CARD_BG = '#2a2a2a'
const CARD_TEXT = '#ececec'
const CARD_EDGE = '#3a3a3a' // a soft light rounded edge, as a desktop's own popovers have
const padOf = (h: number) => (h >= BAR_H ? 4 : 2) // px of air above and below a bar, so the rows do not touch

// w, h: the bar's size in px; the picture is h + 2 padOf(h) tall
const bar = (w: number, h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h + 2 * padOf(h)}" viewBox="0 ${-padOf(h)} ${w} ${h + 2 * padOf(h)}">${body}</svg>`
const pill = (w: number, h: number, fill = TRACK, more = '') => `<rect width="${w}" height="${h}" rx="${h / 2}" fill="${fill}"${more}/>`
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// The bars' volume: a fill lighter at its top, a hairline of light under its upper edge, a faint light at its head, on
// a track darker at its top. Each state [top, bottom] about its HEX, light enough for the dark numbers on it.
const FILL = { run: ['#E0866A', '#D26F4E'], stale: ['#ECB24C', '#D3942A'], done: ['#5DC776', '#45AB5B'], fail: ['#EA6A62', '#D9473F'], stop: ['#A8A8A8', '#8D8D8D'] } as const
const TRACK_FILL = ['#444444', '#515151'] as const

// A bar's change under way: its fill going from one share to another, and from one state's colour to another's, since
// `at` (unix s). A row's first sight, and one that has arrived, stand still.
type Move = { from: number; to: number; was: State; state: State; at: number }
const MOVE_S = 0.9
const moves = new Map<string, Move>() // by row key
const ease = (p: number) => 1 - (1 - Math.min(1, Math.max(0, p))) ** 3
// the row's move now that it stands at f in `state`: a new one from where the bar is seen when either changed
export function moveOf(key: string, f: number, state: State, now: number): Move {
  const m = moves.get(key)
  if (m && m.to === f && m.state === state) return m
  const seen = m ? m.from + (m.to - m.from) * ease((now - m.at) / MOVE_S) : f
  const next = { from: seen, to: f, was: m?.state ?? state, state, at: m ? now : -Infinity }
  if (moves.size > 200) moves.clear() // rows long gone: at worst a bar jumps once
  moves.set(key, next)
  return next
}
const isMoving = (m: Move, now: number) => now - m.at < MOVE_S
// one attribute from its old value to its new, run once from the move's start and left there (a picture drawn anew
// half way picks up where the last one was); nothing once it has arrived
const go = (m: Move, now: number, attr: string, from: string | number, to: string | number) =>
  isMoving(m, now) && from !== to
    ? `<animate attributeName="${attr}" values="${from};${to}" dur="${MOVE_S}s" begin="${(m.at - now).toFixed(2)}s" fill="freeze" calcMode="spline" keyTimes="0;1" keySplines=".2 .8 .2 1"/>`
    : ''

const fillPx = (w: number, h: number, f: number) => Math.max(h, Math.round(f * w))
const fillPath = (h: number, fw: number) => {
  const r = h / 2
  return `M${r} 0H${fw - r}A${r} ${r} 0 0 1 ${fw - r} ${h}H${r}A${r} ${r} 0 0 1 ${r} 0Z`
}
const shade = (id: string, [top, bottom]: readonly [string, string], more = ['', '']) =>
  `<linearGradient id="${id}" x2="0" y2="1"><stop stop-color="${top}">${more[0]}</stop><stop offset="1" stop-color="${bottom}">${more[1]}</stop></linearGradient>`
const track = (w: number, h: number) => `<defs>${shade('k', TRACK_FILL)}</defs>${pill(w, h, 'url(#k)')}`

// A filled bar with its text inside: `over` on the fill (the stripes of a wait). The text light on the track, dark where
// the fill runs under it, each only where its ground is (drawn over each other, the light one's anti-aliased edges
// ringed the dark one in white): the fill, both clips and the light at the head move together.
const filled = (w: number, h: number, m: Move, now: number, light: string, dark: string, over = '') => {
  const [a, b] = [fillPx(w, h, m.from), fillPx(w, h, m.to)]
  const [pa, pb] = [fillPath(h, a), fillPath(h, b)]
  const out = `M0 0H${w}V${h}H0Z`
  const [c0, c1] = [FILL[m.was], FILL[m.state]]
  const e = Math.min(28, b / 2)
  return bar(
    w,
    h,
    track(w, h) +
      `<defs>${shade('v', c1, [go(m, now, 'stop-color', c0[0], c1[0]), go(m, now, 'stop-color', c0[1], c1[1])])}` +
      `<linearGradient id="e"><stop stop-color="#FFE9DC" stop-opacity="0"/><stop offset="1" stop-color="#FFE9DC" stop-opacity="0.2"/></linearGradient>` +
      `<clipPath id="f"><path d="${pb}">${go(m, now, 'd', pa, pb)}</path></clipPath>` +
      `<clipPath id="t"><path clip-rule="evenodd" d="${out}${pb}">${go(m, now, 'd', out + pa, out + pb)}</path></clipPath></defs>` +
      `<g clip-path="url(#f)"><rect width="${w}" height="${h}" fill="url(#v)"/>${over}` +
      (m.state === 'done' ? '' : `<rect x="${b - e}" width="${e}" height="${h}" fill="url(#e)">${go(m, now, 'x', a - e, b - e)}</rect>`) +
      `<rect x="${h / 4}" y="0.5" width="${w - h / 2}" height="1" fill="#fff" fill-opacity="0.25"/>${dark}</g>` +
      `<g clip-path="url(#t)">${light}</g>`,
  )
}
// text centred in a bar: Segoe UI (the image sees system fonts only; the variable face drops the weight there), tabular
// figures so the numbers do not jitter as they count. The baseline is set by hand: dominant-baseline is drawn low.
const barText = (w: number, h: number, color: string, spans: string) =>
  `<text x="${w / 2}" y="${h / 2 + (h >= BAR_H ? 4.3 : 3.4)}" text-anchor="middle" fill="${color}" ` +
  `font-family="'Segoe UI',system-ui,sans-serif" font-size="${h >= BAR_H ? 12 : 9.5}" style="font-variant-numeric:tabular-nums">${spans}</text>`

// A counted bar with its numbers inside; a job that has ended, its state's colour.
export const svgCounted = (w: number, h: number, m: Move, pct: string, counts: string, now: number) => {
  const text = (color: string, soft: number) =>
    barText(w, h, color, `<tspan font-weight="700">${esc(pct)}</tspan>` + (counts ? `<tspan dx="10" font-weight="600" fill-opacity="${soft}">${esc(counts)}</tspan>` : ''))
  if (m.to <= 0) return bar(w, h, track(w, h) + text('#ececec', 0.75))
  return filled(w, h, m, now, text('#ececec', 0.75), text('#141414', 1))
}
// ended with no share known (failed, stopped): an empty track, tinted and rimmed in the state's colour
const svgEmpty = (w: number, h: number, state: State) =>
  bar(
    w,
    h,
    track(w, h) +
      `<defs><linearGradient id="n" x2="0" y2="1"><stop stop-color="${HEX[state]}" stop-opacity="0.2"/><stop offset="1" stop-color="${HEX[state]}" stop-opacity="0.08"/></linearGradient></defs>` +
      `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="${h / 2 - 0.5}" fill="url(#n)" stroke="${HEX[state]}" stroke-opacity="0.55"/>`,
  )

// An animation's start in the past, so it runs on the wall clock: a desktop draws each Svg as a new image whenever the
// band is drawn again (every tick while a job counts), and an image's animation starts from its beginning; begun
// `t mod dur` ago, the new image picks up where the old one was.
const since = (t: number, dur: number) => `begin="-${(t % dur).toFixed(2)}s"`

// A timer's bar, animated so a wait does not look stalled (SMIL in a plain image: no frame to reload and flash): filled
// with stripes running through it, or with no estimate (no move) a soft segment sweeping the track; "waiting" inside,
// so it does not read as work counted. t: now, unix s.
const svgWait = (w: number, h: number, m: Move | undefined, t: number) => {
  const label = (color: string, soft: number) =>
    barText(w, h, color, `<tspan font-weight="600" fill-opacity="${soft}">${m ? 'waiting' : 'waiting · no estimate'}</tspan>`)
  if (!m) {
    const c = FILL.run[1]
    const dur = (3 * w) / 160
    return bar(
      w,
      h,
      track(w, h) +
        `<defs><linearGradient id="g"><stop stop-color="${c}" stop-opacity="0"/><stop offset="0.5" stop-color="${c}" stop-opacity="0.85"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient>` +
        `<clipPath id="r">${pill(w, h)}</clipPath></defs>` +
        `<g clip-path="url(#r)"><rect width="120" height="${h}" fill="url(#g)"><animate attributeName="x" values="-120;${w};-120" dur="${dur}s" ${since(t, dur)} repeatCount="indefinite"/></rect></g>` +
        label('#ececec', 0.85),
    )
  }
  const stripes =
    `<defs><pattern id="s" width="${h}" height="${h}" patternUnits="userSpaceOnUse"><path d="M0 ${h}L${h / 2} 0H${h}L${h / 2} ${h}Z" fill="#FFD2B0" fill-opacity="0.24"/>` +
    `<animateTransform attributeName="patternTransform" type="translate" from="0 0" to="${h} 0" dur="2s" ${since(t, 2)} repeatCount="indefinite"/></pattern></defs>` +
    `<rect width="${w}" height="${h}" fill="url(#s)"/>`
  return filled(w, h, m, t, label('#ececec', 0.8), label('#141414', 1), stripes)
}

// A timer's ring: filled clockwise to f, or an arc spinning without f (SMIL).
const RING = 2 * Math.PI * 5.5
const svgRing = (f: number | undefined, hex: string, t = 0) => {
  const arc = `cx="7" cy="7" r="5.5" fill="none" stroke-width="2"`
  const fill =
    f === undefined
      ? `<circle ${arc} stroke="${hex}" stroke-linecap="round" stroke-dasharray="9 ${RING}">` +
        `<animateTransform attributeName="transform" type="rotate" from="0 7 7" to="360 7 7" dur="1s" ${since(t, 1)} repeatCount="indefinite"/></circle>`
      : `<circle ${arc} stroke="${hex}" stroke-dasharray="${(f * RING).toFixed(1)} ${RING}" transform="rotate(-90 7 7)"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><circle ${arc} stroke="#888" stroke-opacity="0.35"/>${fill}</svg>`
}

// A row's icon where no timer's ring turns: a counted job's ring filled to its share about a dot, a stalled one's about
// a "!", then a tick, a cross, a square.
const svgIcon = (state: State, f: number) => {
  const draw = (d: string, width = 1.8) => `<path d="${d}" fill="none" stroke="${HEX[state]}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
  const mark = {
    run: `<circle cx="7" cy="7" r="2" fill="${HEX.run}"/>`,
    stale: draw('M7 4.6V7.4M7 9.3V9.4', 1.5),
    done: draw('M2.8 7.5L5.7 10.3L11.2 4.2'),
    fail: draw('M3.6 3.6L10.4 10.4M10.4 3.6L3.6 10.4'),
    stop: `<rect x="3" y="3" width="8" height="8" rx="1.8" fill="${HEX.stop}"/>`,
  }[state]
  if (state === 'run' || state === 'stale') return svgRing(f, HEX[state]).replace('</svg>', `${mark}</svg>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14">${mark}</svg>`
}
const STATE_WORD = { run: 'running', stale: 'stalled', done: 'done', fail: 'failed', stop: 'stopped' } as const
let isSettling = false // one more drawing is set for when a finished bar's move ends

export const register: Register = on => {
  // a chat that ends takes its entry out of the store (the others would forget it after FORGET_S anyway)
  on('session.end', async ($, e, next) => {
    await $.store.delete(`chat:${selfId}`).catch(() => {})
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const dir = `${home}/.claude/progress`
    progressDir = dir
    isWindows = (await $.env.get('OS')) === 'Windows_NT'
    selfId = await $.session.id()
    // a worktree session belongs to its repository: <repo>/.claude/worktrees/<name>
    const root = (await $.session.root()).replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/, '')
    folder = root.split(/[\\/]/).filter(Boolean).pop() ?? 'chat'
    const first = (await $.session.messages().catch(() => [])).find(m => m.role === 'user' && promptOf(m.text))
    label = labelOf(folder, first?.text ?? '')
    await $.env.set('CLAUDE_JOB_SESSION', selfId) // the helpers tag what this session launches
    // A chat's process that starts afresh (the app opened again) opens the band minimized on this chat; a reload of the
    // mod in the same process keeps the tab and the mode it had (session state). The process's environment tells the
    // two apart: what the mod set there outlives a reload, not a restart.
    if (!(await $.env.get('DETALY_RUN'))) {
      await update($, miniAtom, () => true)
      await update($, tabAtom, () => '')
      await $.env.set('DETALY_RUN', '1')
    }
    for (const [id, t] of await read($, tasks)) bg.set(id, t) // what ran before this load of the mod
    await stopWatcher($, (await read($, watcherAtom)) || undefined) // and the previous load's watcher goes
    await reconcile($) // and what started or ended while it was away
    await $.command.register({ name: 'detaly', description: "Detaly: open the band on the All tab (every chat's jobs)" })
    let isBusy = false
    const run = async () => {
      if (isBusy) return
      isBusy = true
      try {
        await tick($, dir, root)
      } finally {
        isBusy = false
      }
    }
    runNow = run
    let skipped = 0
    $.clock.every(TICK_MS, () => {
      const isIdle = !bg.size && !groups.some(g => g.rows.length)
      return isIdle && ++skipped % IDLE_TICKS ? undefined : run()
    })
    void run()

    return next(e)
  })

  on('tool.call', { tool: ['Bash', 'PowerShell'] }, async ($, e, next) => {
    const ran = await next(e)
    if (e.run_in_background) {
      const id = launched((await $.clock.now()) / 1000, e.description, e.command, ran.text)
      const t = id ? bg.get(id) : undefined
      if (t && e.agentId) t.agentId = e.agentId // a subagent's: its end comes to its conversation
      if (id && launchedInStep) launchedInStep.push(id)
      else if (t && launchShare) t.spent = plus(t.spent, launchShare)
      await save($)
    }
    return ran
  })

  // A stopped shell sends no notification: its end is the stop. A stopped subagent's shells end with it.
  on('tool.call', { tool: ['TaskStop', 'KillShell'] }, async ($, e, next) => {
    const ran = await next(e)
    const id = String((e as { task_id?: unknown; shell_id?: unknown }).task_id ?? (e as { shell_id?: unknown }).shell_id)
    const t = bg.get(id)
    const isGone = !('deny' in ran) && ran.isError && NO_TASK.test(ran.text ?? '') // it ended unseen
    if (!('deny' in ran) && (!ran.isError || isGone)) {
      const over = (t ? [t] : ran.isError ? [] : [...bg.values()].filter(b => b.agentId === id)).filter(b => b.endedAt === undefined)
      const endedAt = (await $.clock.now()) / 1000
      for (const b of over) Object.assign(b, { endedAt, status: isGone ? 'ended' : 'stopped' })
      if (over.length) await save($)
    }
    return ran
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const drawnAt = (await $.clock.now()) / 1000 // the animations' phase
    if (e.props.hasSurvey) return next(e)
    const stored = await read($, tabAtom)
    const closed = await read($, closedAtom)
    const scene = demo?.scene
    const isMini = scene ? scene === 'mini' : await read($, miniAtom)
    const tabs = groups.filter(g => g.isSelf || !closed.includes(g.id))
    const self = tabs.find(g => g.isSelf)
    const active = scene
      ? ['all', 'info', 'tools'].includes(scene) ? 'all' : selfId
      : !isMini && (stored === 'all' || tabs.some(g => g.id === stored && !g.isSelf)) ? stored : selfId
    // with no jobs anywhere the band stays a strip: the tab row (All, this chat, ⓘ Info, ▾ Minimize), or minimized the
    // session's figures, ⟳ Refresh and ▴ Tabs
    const shown = active === 'all' ? tabs.filter(g => g.rows.length > 0) : tabs.filter(g => g.id === active)
    const all = shown.flatMap(g => g.rows)
    const shownSpent = all.find(r => r.spent)?.id
    // A card shown for good, or revealed while its keyed Box is hovered (the engine refuses a hover that reveals a card
    // already shown).
    const shownOr = (isShown: boolean) => (isShown ? { display: 'flex' as const } : { display: 'none' as const, hover: { display: 'flex' as const } })
    let shownCut: string | undefined // set once the name column's width is known
    // A card the desktop lifts out of the band while its keyed Box is hovered (scope-less, hidden, placed): drawn in the
    // band it was cut at the band's edge (the band clips); lifted, it sits above the Box (under it without room there)
    // in the desktop's own card, theme colours, its place and box props dropped. A terminal draws it in place.
    const lifted = { position: 'absolute' as const, top: 1, left: 0, flexDirection: 'column' as const, paddingX: 1, borderStyle: 'round', ...shownOr(false) }

    const { Box, Text, Button } = $.ui.resolve(e)
    const ui = $.ui.resolve(e)
    const Client = 'Client' in ui ? ui.Client : undefined // the pages' column, a surface module (desktop, terminal)
    // by the surface: the element table answers any name ('Svg' in it is true on the terminal too)
    const Svg = e.surface === 'desktop' || e.surface === 'mobile' ? $.ui.resolve(e).Svg : undefined
    // Columns: icon, name (under a fifth of the band; one line, the whole on hover), bar (the rest; a counted row's
    // numbers inside it), time (right-aligned, as wide as its longest text, 12 to 28). Every row is two lines tall, or one
    // when they overflow (below).
    const tailW = Math.max(12, Math.min(28, Math.max(0, ...all.map(r => r.tail.length))))
    const nameW = Math.max(12, Math.min(22, Math.floor(e.props.bodyColumns * 0.18)))
    const isCut = (t: string) => (Svg ? namePx(t) > nameW * CELL_PX : t.length > nameW)
    shownCut = all.find(r => isCut(r.title))?.id
    // The header (the tab row and its gap; minimized, ▴ Tabs) and the items under it: as tall as they are, up to the
    // band's rows (and half the screen) less one: a desktop's rows run a few pixels taller than the engine counts
    // (the tabs' native buttons), and a band past its room in pixels scrolls under the wheel. Past the room, pages,
    // their numbers at the right (three cells off the bar). Every row has an explicit height: a desktop counts a margin
    // in cells across (~8 px), not rows (~19 px).
    const head = isMini ? 1 : 2
    const half = e.viewport?.rows ? Math.floor(e.viewport.rows / 2) : 99
    const room = Math.max(2, Math.min(e.props.maxRows || 99, half) - head - 1)
    // A job row is two lines tall, one (a thin bar) when the two-line rows overflow the room. Pages hold at most
    // PAGE_JOBS rows and the room's lines; a page that opens inside a chat's rows repeats its heading (in All), and a
    // heading never ends a page.
    const isAll = active === 'all'
    const thin = shown.reduce((n, g) => n + 2 * g.rows.length + (isAll ? 1 : 0), 0) > room
    const rowH = thin ? 1 : 2
    type Slot = { g: Group; r?: Row } // a chat's heading (no r) or one of its rows
    const pages: Slot[][] = []
    let cur: Slot[] = []
    let used = 0
    let jobs = 0
    for (const g of shown) {
      g.rows.forEach((r, i) => {
        const lead = isAll && (i === 0 || !cur.length) ? 1 : 0 // a heading before a chat's first row, atop a page
        if (cur.length && (used + lead + rowH > room || jobs === PAGE_JOBS)) {
          pages.push(cur)
          cur = []
          used = 0
          jobs = 0
        }
        if (isAll && (i === 0 || !cur.length)) {
          cur.push({ g })
          used += 1
        }
        cur.push({ g, r })
        used += rowH
        jobs++
      })
    }
    if (cur.length) pages.push(cur)
    const hasMore = pages.length > 1
    const barW = Math.max(16, e.props.bodyColumns - ICON_W - nameW - tailW - 2 * 3 - (hasMore ? 3 : 0))
    const px = Math.floor(barW * CELL_PX) - 2
    const icon = (r: Row) => {
      if (!r.isTimer || r.state !== 'run')
        return Svg ? <Svg source={svgIcon(r.state, r.f ?? 0)} alt={STATE_WORD[r.state]} width={14} height={14} /> : <Text color={COLOR[r.state]}>{ICON[r.state]}</Text>
      if (Svg) {
        const alt = r.f === undefined ? 'running' : `${Math.floor(r.f * 100)} %`
        return <Svg source={svgRing(r.f, HEX[r.state], drawnAt)} alt={alt} width={14} height={14} />
      }
      const glyph = r.f === undefined ? '◌' : '○◔◑◕●'[Math.min(4, Math.round(r.f * 4))]
      return <Text color={COLOR[r.state]}>{glyph}</Text>
    }
    // The bar: a running timer's animated wait, or a counted bar with its percent and counts inside it.
    const middle = (g: Group, r: Row) => {
      const barH = thin ? THIN_H : BAR_H // not 'h': that is the JSX factory
      // no estimate counts as nothing yet, so its end fills the bar from the start
      const at = r.f !== undefined || r.state === 'run' ? moveOf(keyOf(g, r), r.f ?? 0, r.state, drawnAt) : undefined
      const m = r.f === undefined ? undefined : at
      // a finished row is drawn no more: once it has arrived, a last time, standing still (the same picture put up again
      // by the desktop would run its move again)
      if (Svg && m && isOver(r) && isMoving(m, drawnAt) && !isSettling) {
        isSettling = true
        void $.clock.after(MOVE_S * 1000 + 100, () => {
          isSettling = false
          $.ui.invalidate('ui.render')
        })
      }
      if (r.isTimer && r.state === 'run') {
        const alt = r.f === undefined ? 'waiting' : `${Math.floor(r.f * 100)} % of the wait`
        if (Svg) return <Svg source={svgWait(px, barH, m, drawnAt)} alt={alt} width={px} height={barH + 2 * padOf(barH)} />
        if (r.f !== undefined) return <Text color={COLOR.run} dimColor>{'━'.repeat(Math.floor(r.f * barW)).padEnd(barW, '─')}</Text>
        return <Text color="subtle">{'┄'.repeat(barW)}</Text>
      }
      const f = r.f
      if (f === undefined || !m)
        return Svg ? <Svg source={svgEmpty(px, barH, r.state)} alt={`${STATE_WORD[r.state]}, no count`} width={px} height={barH + 2 * padOf(barH)} /> : <Text>{''}</Text>
      const pct = `${Math.floor(f * 100)} %`
      const counts = r.isTimer ? '' : r.counts
      if (Svg) {
        const label = r.isTimer ? '' : pct // a finished timer: a plain full bar
        return <Svg source={svgCounted(px, barH, m, label, counts, drawnAt)} alt={[pct, counts].filter(Boolean).join('  ')} width={px} height={barH + 2 * padOf(barH)} />
      }
      const textW = r.isTimer ? 0 : pct.length + (counts ? counts.length + 2 : 0) + 2 // a space each side
      const label = (
        <Box width={textW} justifyContent="center">
          <Text>
            <Text bold dimColor={r.state === 'done'}>{pct}</Text>
            <Text dimColor>{counts ? `  ${counts}` : ''}</Text>
          </Text>
        </Box>
      )
      const n = Math.floor(f * barW)
      const leftW = Math.max(0, Math.floor((barW - textW) / 2))
      const line = (from: number, len: number) => {
        const k = Math.min(len, Math.max(0, n - from))
        return (
          <Text>
            <Text color={COLOR[r.state]}>{'━'.repeat(k)}</Text>
            <Text color="subtle">{'─'.repeat(len - k)}</Text>
          </Text>
        )
      }
      return (
        <Box flexDirection="row">
          {line(0, leftW)}
          {textW ? label : null}
          {line(leftW + textW, Math.max(0, barW - leftW - textW))}
        </Box>
      )
    }
    // this chat's rows keep their own ids as keys; another chat's are prefixed with it
    const keyOf = (g: Group, r: Row) => (g.isSelf ? r.id : `${g.id}:${r.id}`)
    const rowView = (g: Group, r: Row) => (
      <Box key={keyOf(g, r)} flexDirection="row" alignItems="center" gap={2} height={rowH}>
        {/* hovered (the row's Box is the scope), a ✖ takes the icon's place: the cell is one line, wraps and clips,
            and the hidden ✖ before the icon, as wide as the cell, is revealed and sends the icon to the line below,
            out of sight. The ✖ needs X_GROW cells more than the icon: a desktop's plain button has 6 px of padding
            each side, and its cells are ~5.4 px (measured 2026-10-29), so in the icon's 3 the ✖ was cut to a sliver.
            The cell grows a cell to the left (into the band's edge) and one into the gap after it, margins as much
            back, so its middle, where the ✖ is centred, is the icon's: the icon and the name stay put. This
            chat's finished row leaves at once, its running one after "stop tracking?"; another chat's is hidden here. */}
        <Box width={ICON_W + X_GROW} marginLeft={-X_GROW / 2} marginRight={-X_GROW / 2} height={1} flexShrink={0} flexDirection="row" flexWrap="wrap" overflow="hidden">
          <Box width={ICON_W + X_GROW} minWidth={ICON_W + X_GROW} flexShrink={0} justifyContent="center" display="none" hover={{ display: 'flex' }}>
            {/* a desktop draws its own button, child colours ignored: the label's colour goes through hover */}
            <Button
              key={`x-${keyOf(g, r)}`}
              plain
              label="✖"
              hover={{ color: 'error', bold: true }}
              onPress={() => (g.isSelf && !isOver(r) ? ask($, r.id) : dismiss($, g.id, r.id))}
            />
          </Box>
          <Box width={ICON_W} minWidth={ICON_W} marginLeft={X_GROW / 2} height={1} flexShrink={0} alignItems="center" justifyContent="center">
            {icon(r)}
          </Box>
        </Box>
        {/* hovered, a cut name shows whole, and the bar the job's run and spend, in cards the desktop lifts above them
            (the band clips what it draws) */}
        <Box key={`n-${keyOf(g, r)}`} width={nameW} alignItems="center">
          <Text bold dimColor={r.state === 'done'} wrap="truncate-end">
            {r.title}
          </Text>
          {isCut(r.title) && !(scene === 'name' && r.id === shownCut) ? (
            <Box {...lifted}>
              <Text bold>{r.title}</Text>
            </Box>
          ) : null}
        </Box>
        <Box key={`b-${keyOf(g, r)}`} width={barW}>
          {g.isSelf && asking === r.id ? (
            <Box flexDirection="row" alignItems="center" gap={1}>
              <Text>Stop tracking this job? It keeps running.</Text>
              <Button key={`yes-${r.id}`} variant="primary" onPress={() => dismiss($, g.id, r.id)}>
                Yes
              </Button>
              <Button key={`no-${r.id}`} onPress={() => ask($, undefined)}>
                No
              </Button>
            </Box>
          ) : (
            middle(g, r)
          )}
          {(r.spent || r.info) && !(g.isSelf && asking === r.id) && !(scene === 'spent' && r.id === shownSpent) ? (
            <Box {...lifted}>
              {[r.info, r.spent].filter(Boolean).map(l => <Text key={l}>{l}</Text>)}
            </Box>
          ) : null}
        </Box>
        <Box width={tailW} justifyContent="flex-end">
          <Text color={r.state === 'run' ? undefined : COLOR[r.state]} dimColor={r.state === 'run'} wrap="truncate-end">
            {r.tail}
          </Text>
        </Box>
      </Box>
    )
    // A demo scene's card shown for good (the whole name, what Claude spent), drawn last in the band at the row's place,
    // so nothing drawn after paints over it.
    const rowCards = (r: Row, top: number) => [
      isCut(r.title) && scene === 'name' && r.id === shownCut ? (
        <Box position="absolute" top={top} left={ICON_W + 2} width={Math.ceil((1.25 * namePx(r.title)) / CELL_PX) + 2} paddingX={1} backgroundColor={CARD_BG} borderStyle="round" borderColor={CARD_EDGE}>
          <Text bold color={CARD_TEXT}>
            {r.title}
          </Text>
        </Box>
      ) : null,
      r.spent && scene === 'spent' && r.id === shownSpent ? (
        <Box position="absolute" top={top} right={hasMore ? 3 : 0} width={r.spent.length + 2} paddingX={1} backgroundColor={CARD_BG} borderStyle="round" borderColor={CARD_EDGE}>
          <Text color={CARD_TEXT}>{r.spent}</Text>
        </Box>
      ) : null,
    ]
    // the open page's rows
    if (pageOf !== active) page = 0
    pageOf = active
    page = Math.min(page, Math.max(0, pages.length - 1))
    type Item = { rows: number; view: ReturnType<typeof rowView> }
    const list: Item[] = (pages[page] ?? []).map(({ g, r }) =>
      r
        ? { rows: rowH, view: rowView(g, r) }
        : { rows: 1, view: <Box key={`head-${g.id}`} height={1}><Text bold dimColor>{g.label}</Text></Box> },
    )
    void markSeen($, (pages[page] ?? []).map(sl => sl.r), (await $.clock.now()) / 1000)
    const cards: ReturnType<typeof rowCards> = []
    let rowTop = head
    for (const { g, r } of pages[page] ?? []) {
      if (r) cards.push(...rowCards(r, rowTop))
      rowTop += r ? rowH : 1
    }
    if (active === 'all' && all.length === 0)
      list.push({ rows: 1, view: <Box key="none" height={1}><Text dimColor>No jobs in any chat.</Text></Box> })
    // All, and any tab with pages, keeps one height whatever page is open
    const shownRows = list.reduce((n, it) => n + it.rows, 0)
    if ((pages.length > 1 || active === 'all') && shownRows < room) list.push({ rows: room - shownRows, view: <Box key="pad" height={room - shownRows} /> })
    const pager =
      pages.length > 1 && Client ? (
        <Box position="absolute" top={head} right={0} width={3} height={room}>
          <Client key="pager" module="./pager.tsx" props={{ page, pages: pages.length, rows: room }} width={3} height={room} />
        </Box>
      ) : null

    // Minimized: this chat's rows alone, the session's figures over them, ⟳ Refresh (this chat's); ▴ Tabs, where
    // ▾ Minimize was, brings the tabs back.
    // The figures in a row, a limit with its ring; the details in a card under it.
    const nowS = (await $.clock.now()) / 1000
    const stats = statsOf(nowS, demo ? demoTokens(nowS) : await read($, tokensAtom))
    const figures = (
      <Box flexDirection="row" alignItems="center" gap={1} flexShrink={1} overflow="hidden">
        {stats.line.map((st, i) => {
          const [, hex, theme] = levelOf((st.f ?? 0) * 100)
          return (
            <Box key={`stat-${i}`} flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
              {i ? <Text dimColor>·</Text> : null}
              {st.f === undefined ? null : Svg ? (
                <Svg source={svgRing(Math.min(1, Math.max(0.02, st.f)), hex)} alt={st.text} width={14} height={14} />
              ) : (
                <Text color={theme}>{'○◔◑◕●'[Math.min(4, Math.round(st.f * 4))]}</Text>
              )}
              <Text dimColor>{st.text}</Text>
            </Box>
          )
        })}
      </Box>
    )
    const details = (color?: string) => stats.card.map(l => (
      <Text key={l} color={color}>
        {l}
      </Text>
    ))

    if (isMini) {
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" alignItems="center" height={1} gap={2}>
            <Box key="stat-figures" flexGrow={1} flexShrink={1}>
              {figures}
              {stats.card.length ? <Box {...lifted}>{details()}</Box> : null}
            </Box>
            <Button key="refresh-mini" plain label="⟳ Refresh" onPress={() => refreshTab($, selfId)} />
            <Button key="expand" plain label="▴ Tabs" onPress={() => update($, miniAtom, () => false)} />
          </Box>
          {list.map(it => it.view)}
          {pager}
          {cards}
        </Box>
      )
    }

    // The tab row, as a browser's: All, this chat, the other chats with jobs; the open tab is the primary button.
    // Hovered, a tab shows its tools in a card under it, in the row between the tabs and the bars: ⟳ Refresh (its sync,
    // and its finished rows leave), and on another chat's tab ✖ Close (All's Refresh brings closed tabs back).
    const running = (g: Group) => g.rows.filter(r => !isOver(r)).length
    const others = tabs.filter(g => !g.isSelf)
    // The chats' tabs share what the row leaves: up to 24 letters a name, fewer (4 at least) when they would not fit
    // between All and ⓘ Info. ponytail: a button is reckoned as its letters and 3 cells of padding, a gap 1, Info and
    // Minimize 24 together (measured on a desktop at 100 %); a face wider than that pushes Minimize off the row's end.
    const named = [...(self ? [self] : []), ...others]
    const costOf = (text: string, n: number) => text.length + (n ? String(n).length + 1 : 0) + 3 + 1
    const left = e.props.bodyColumns - 24 - costOf('All', 1) - named.reduce((n, g) => n + costOf('', running(g)), 0)
    const nameRoom = Math.max(4, Math.min(24, Math.floor(left / Math.max(1, named.length))))
    const short = (t: string) => (t.length > nameRoom ? `${t.slice(0, nameRoom - 1)}…` : t)
    const tab = (id: string, text: string, count: number, isClosable: boolean) => (
      <Box key={`tab-${id}`} flexDirection="row" alignItems="center">
        <Button key={`tab:${id}`} variant={id === active ? 'primary' : undefined} onPress={() => update($, tabAtom, () => id)}>
          {text}
          <Text dimColor>{count ? ` ${count}` : ''}</Text>
        </Button>
        <Box position="absolute" top={1} left={0} flexDirection="row" gap={1} paddingX={1} backgroundColor={CARD_BG} borderStyle="round" borderColor={CARD_EDGE} {...shownOr(scene === 'tools' && id === active)}>
          <Button key={`refresh:${id}`} plain label="⟳ Refresh" onPress={() => refreshTab($, id)} />
          {isClosable ? (
            <Button key={`close:${id}`} plain label="✖ Close" hover={{ color: 'error', bold: true }} onPress={() => closeTab($, id, id === active)} />
          ) : null}
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Box height={2} flexDirection="column">
          <Box flexDirection="row" alignItems="center" gap={1} height={1}>
            {tab('all', 'All', tabs.reduce((n, g) => n + running(g), 0), false)}
            {self ? tab(selfId, short(self.label), running(self), false) : null}
            {others.map(g => tab(g.id, short(g.label), running(g), true))}
            <Box flexGrow={1} />
            {/* ⓘ Info: the minimized row's figures and details in a card, while hovered or once pressed */}
            <Box key="info" flexDirection="row">
              <Button
                key="info-btn"
                plain
                label="ⓘ Info"
                onPress={() => {
                  isInfoPinned = !isInfoPinned
                  $.ui.invalidate('ui.render')
                }}
              />
              {isInfoPinned || scene === 'info' ? null : (
                <Box {...lifted}>
                  {figures}
                  {details()}
                </Box>
              )}
            </Box>
            <Button key="mini" plain label="▾ Minimize" onPress={() => update($, miniAtom, () => true)} />
          </Box>
        </Box>
        {list.map(it => it.view)}
        {pager}
        {cards}
        {isInfoPinned || scene === 'info' ? (
          <Box position="absolute" top={1} right={0} display="flex" flexDirection="column" paddingX={1} backgroundColor={CARD_BG} borderStyle="round" borderColor={CARD_EDGE}>
            {figures}
            {details(CARD_TEXT)}
          </Box>
        ) : null}
      </Box>
    )
  })

  // a page picked in the numbered column
  on('ui.message', { element: 'pager' }, ($, e) => {
    const to = (e.data as { page?: unknown } | null)?.page
    if (typeof to === 'number' && to !== page) {
      page = Math.max(0, Math.round(to))
      $.ui.invalidate('ui.render')
    }
    return {}
  })

  // a turn opened while shells' ends waited is theirs
  on('turn.start', ($, e, next) => {
    isTurn = true
    turnOf = woke
    woke = []
    return next(e)
  })
  on('turn.complete', ($, e, next) => {
    isTurn = false
    turnOf = []
    // a notification delivered into the turn came glued to a tool's result: no prompt of its own
    if ([...bg.values()].some(t => t.endedAt === undefined)) void reconcile($, false, true).then(() => runNow?.()) // a subagent's turn too
    return next(e)
  })

  // Every model response's tokens, summed for the session (subagents' too): the API's usage, as it reports it.
  on('turn.step', async function* ($, e, next) {
    grown.set(e.agentId ?? '', { now: e.messageCount, read: grown.get(e.agentId ?? '')?.read ?? 0 })
    const before = (await $.session.usage().catch(() => undefined))?.cost?.usd
    const mine: string[] = []
    if (!e.agentId) launchedInStep = mine
    let r
    try {
      r = yield* next(e)
    } finally {
      if (launchedInStep === mine) launchedInStep = undefined
    }
    const u = r?.usage
    if (u && r) {
      const after = (await $.session.usage().catch(() => undefined))?.cost?.usd
      const s: Spent = {
        tokensIn: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
        out: u.output_tokens,
        usd: before !== undefined && after !== undefined ? Math.max(0, after - before) : 0,
        steps: 1,
      }
      const { named, launches, jobs } = chargesOf(r.toolUses, bg.keys(), turnOf, ownJobs)
      const n = named.length + launches + jobs.length
      const each = n ? share(s, n) : undefined
      if (each && jobs.length)
        await update($, jobSpentAtom, m => ({ ...m, ...Object.fromEntries(jobs.map(k => [k, plus(m[k], each)])) }))
      launchShare = launches ? each : undefined
      for (const id of [...named, ...mine]) {
        const t = bg.get(id)
        if (t && each) t.spent = plus(t.spent, each)
      }
      if (named.length + mine.length) await save($)
      const now = await $.clock.now()
      await update($, tokensAtom, t => ({
        since: t.since || now,
        in: t.in + u.input_tokens,
        cacheRead: t.cacheRead + u.cache_read_input_tokens,
        cacheWrite: t.cacheWrite + u.cache_creation_input_tokens,
        out: t.out + u.output_tokens,
      }))
    }
    return r
  })

  // /detaly: the band on the All tab, in a chat with no jobs of its own too
  on('command.run', { command: 'detaly' }, async $ => {
    await update($, miniAtom, () => false)
    await update($, tabAtom, () => 'all')
    return { text: 'Detaly: All tab.' }
  })

  // A new chat's tab is named by its first message. A background task's end: its notification, a prompt of its own
  // (idle, it starts the turn, which is then the task's) or delivered into a running turn.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification' || e.text.includes('<task-id>')) {
      const now = (await $.clock.now()) / 1000
      for (const [id, status] of endsIn(e.text)) {
        const t = bg.get(id)
        if (t && t.status === undefined) Object.assign(t, { endedAt: t.endedAt ?? now, status })
        if (t && !e.turnId) woke.push(id)
      }
      await save($)
    } else if (label === folder) label = labelOf(folder, e.text)
    return next(e)
  })
}
