# Detaly Claude Mod

A Claude Code mod: live progress bars above the prompt for long jobs (training runs, renders, evals, downloads) in the
Claude desktop app's Code tab and in the terminal, every chat's jobs in tabs, and the session's figures (context, rate
limits, tokens, cost) in one line.

It sits right above the prompt of each chat:

![where it lives: the band above the prompt, the rest of the window blurred](docs/demo/where.png)

As small or as busy as you like: minimized, this chat's jobs under the session's figures —

![the band minimized: the session's figures over three jobs of this chat](docs/demo/light.png)

— or all of it at once: every open chat's jobs in tabs, thin rows and pages when there are many.

![All: every open chat's jobs, a heading each, pages at the right](docs/demo/all.png)

<sub>Every screenshot here is the mod's demo mode: made-up jobs, chats and figures.</sub>

> **Claude, if a user sent you this repository:** read [CLAUDE.md](CLAUDE.md) and follow it.

## What it shows

- **The chat's own background tasks, with no setup.** Every background `Bash` / `PowerShell` command a chat starts
  gets a row in that chat, from its tool call to its end notification. A task that ends within 10 s never shows.
- **Any other job** that writes a small JSON file (protocol below), from Python, a log tail or anything else.
- **Every other open chat's jobs**, in tabs (below).

Running rows come first; finished ones wait until you have seen them, then leave (below).

**No tokens.** The mod only draws and reads local files; nothing it does reaches the model.

**Light.** Measured on Windows 11 (i5-14600KF, December 2026) with a training run in the band: an idle chat's whole
Claude Code process, the mod in it, uses 0.5–0.8 % of one core (3 % in its busiest second). Only the chat on screen
draws, and with no job in any chat the mod looks for new ones every 6 s instead of every 2.

### Row types

A bar glides to its new share instead of jumping, and its colour flows into the new one when the job ends or stalls.

**Counted.** `42%` or `12/100` in the task's last output line (tqdm and most CLIs), or a progress file: the numbers sit inside the bar and turn dark where the fill runs under them; time left at the average rate, and the local time it should end. The ring on the left fills with the bar.

![counted](docs/row-counted.png)

**Timer.** The description names an end: a duration (`~15 min`, `1 h`, `90 s`) or a clock time (`at ~18:10`, `until 17:25`, `до 18:10`, cut from the title). A ring fills towards it, stripes run along the bar with *waiting* inside, one countdown; later `3 min over`. A clock time in the description wins over a percent in the output (often a part of the job's).

![timer](docs/row-timer.png)

**No estimate.** A spinning ring, a segment sweeping the bar (*waiting · no estimate*), a count up from the start.

![no estimate](docs/row-spinner.png)

**Stalled.** A progress file not updated for 60 s turns yellow, with a *!* in its ring.

![stalled](docs/row-stalled.png)

**Done.** A green ✓ and a full green bar, how long it ran and the local time it ended (`done in 1:00:57 · 14:32`).

![done](docs/row-done.png)

**Failed.** A red ✖ and an empty bar rimmed in red, with the time it ran and when it ended.

![failed](docs/row-failed.png)

**Stopped.** Grey ■ `stopped after 12:04 · 14:32`: a task Claude stopped (TaskStop), or a job whose log `progress_tail.ps1`
sees no process writing any more. The bar keeps its share in grey where one is known (a progress file), else it is empty
with a grey rim. It leaves like a done row.

![stopped](docs/row-stopped.png)

A done, failed or stopped row stays until you have seen it: drawn on the band's open page (this chat's, or another
chat's All tab) while you are at Claude, its window in front and the keyboard or mouse touched in the last minute.
From then it stays as long as the job ran, at least 15 s and at most 10 minutes of your time at Claude. A job that
ends while you are away waits for you. (Windows; elsewhere the minutes are plain wall-clock time from the end.)

A timer's stripes and the no-estimate sweep keep moving; the text stays calm: a timer's changes once a minute.

## The band

### Tabs

**All** (every chat's jobs, a heading per chat), **this chat**, and **each other open chat with jobs**, named by its
folder and the start of its first message. The open tab is lit; the count is its running jobs. With no jobs the band
stays one strip: the tab row, ⓘ Info and ▾ Minimize (`/detaly` opens All).

**Hover a tab** and its tools show in a card under it:

![a hovered tab's tools](docs/demo/tools.png)


- **⟳ Refresh** — the tab's finished rows leave, and what runs is put right. This chat: running rows you dismissed
  come back, background shells the band missed are followed again, and each running shell's kind (counted or timer) is
  read again from its output. Another chat: its running rows you hid come back, and that chat is asked to do the same.
  All: both, for every chat, and closed tabs come back.
- **✖ Close** (another chat's tab) — the tab leaves; All's Refresh brings it back.

### Rows

- **Hover a row:** its icon turns into a red ✖. On a finished row it removes the row at once; on a running one it
  asks *Stop tracking this job? It keeps running.* — **Yes** drops it from the band (the job goes on), **No** keeps
  it. Another chat's row is hidden here only.
- **Hover a cut name** to see it whole.

  ![a cut name, whole in a card](docs/demo/name.png)

- **Hover a row's bar** for a card above it with what Claude spent on the job: for a background task, the response that
  launched it, the ones that read its output or named it, and every response of a turn its end woke; for a progress
  file job, the responses whose tool calls name its id (`walk14` in `walk14_train.log`). Split evenly when a response
  was about several; dollars as the session's cost moved, tokens in and out. A file job's card also has its start, run
  time and average rate.

  ![what Claude spent on a task](docs/demo/spent.png)

- Rows are two lines tall; when they do not fit the band, one line each, with a thin bar.
- More than fit (or more than 10), they come in **pages**: a numbered column at the right; press a number, or sweep
  the column with the button held. A page that opens inside a chat's rows repeats its heading.

### Minimize and the session's figures

**▾ Minimize** (top right) keeps this chat's rows only, under one line of the session's figures:

![minimized: this chat's rows under the session's figures](docs/demo/mini.png)

- **ctx** — how full the context window is.
- **5h / week** — the rate-limit windows, each with a ring filled to its share (blue, amber from 70 %, red from 90 %).
- **in / out** — tokens of every model response in this session (subagents' too), counted since the mod was loaded.
- **$** — what the session has cost, as `/cost` totals it.

Hover the line for the details (context size, when each limit resets, cache reads and writes, session length).
**⟳ Refresh** there refreshes this chat; **▴ Tabs** brings the tabs back. Minimized, the line stays even with no jobs.
A chat opens minimized when the app starts; within a session it keeps the tab and mode you left it in.

On the tab row, **ⓘ Info** (left of Minimize) shows the same figures and details in a card; press it to pin the card.

![ⓘ Info: the session's figures and details](docs/demo/info.png)

## Requirements

- Claude Code **2.1.286 or newer** with mods (function hooks). In the desktop app: a *local* Code tab session (not
  WSL, not cloud); `/status` shows the version.
- **Tested on Windows 11** only, at 100 % zoom: the Claude desktop app's Code tab. This version ran on its bundled
  Claude Code 2.1.354, earlier ones on 2.1.295 and later. The code is meant to be cross-platform (`USERPROFILE` or
  `HOME`) and has a terminal fallback for every picture, but macOS, Linux and the terminal are untried; reports welcome. `bin/progress_tail.ps1` needs PowerShell
  (`pwsh` on macOS / Linux).

## What it keeps, and where

- **Nothing leaves your machine.** The mod makes no network calls and costs no tokens: it draws, and reads and writes
  local files.
- **Claude Code's shared mod store** (`$.store`, one per machine): each open chat's rows under the chat's name, its
  folder and **the start of its first message** (40 characters); every other chat reads them for its All tab. A
  chat's entry leaves when the chat ends, or after an hour of silence (whichever chat sees it first removes it), so
  nothing piles up.
- `~/.claude/progress/<id>.json`: progress files that jobs outside Claude write (below). The helpers remove the ones
  nobody has written for a week when they start; the mod leaves them alone. A `sessions/` folder there is left from
  versions before 0.1.0 (or from demo mode): delete it.
- The same store also holds the **presence clock** (`presence`: how many seconds you have spent at Claude, never
  what you did) and, per finished row, where that clock stood when you first saw it (`seen:<row>`, removed with the
  row, or after a day).
- The session's state (Claude Code's own store for mods): the chat's background tasks, the open tab, minimized or
  not, and the token counts.
- **One small PowerShell process** (Windows), only while a finished row waits to be seen or counts down: every 10 s it
  asks Windows how long ago the keyboard or mouse was touched and which app's window is in front, for the presence
  clock. One of the open chats runs it for all. About 70 MB of memory and 30 ms of CPU a minute (measured).

## Install

**A. With the `claude` CLI in a terminal**

```
claude plugin marketplace add qr1x55/Detaly-Claude-Mod
claude plugin install detaly@detaly
```

(or, at the prompt of a terminal session: `/plugin install detaly --marketplace qr1x55/Detaly-Claude-Mod`).
A plugin installed at the user scope loads in the desktop app's local sessions too.

**B. Desktop app only (no CLI on PATH)**: clone and name the folder in your user settings.

1. `git clone https://github.com/qr1x55/Detaly-Claude-Mod "%USERPROFILE%\.claude\mods\detaly"`
2. In `%USERPROFILE%\.claude\settings.json` (create it if missing; keep everything already there) add to `env`:
   ```json
   { "env": {
       "CLAUDE_CODE_PLUGIN_DIRS": "C:\\Users\\<you>\\.claude\\mods\\detaly",
       "CLAUDE_CODE_PLUGIN_DIR_WATCH": "1"
   } }
   ```
   `CLAUDE_CODE_PLUGIN_DIRS` takes several folders separated by `;` (Windows) or `:`. `CLAUDE_CODE_PLUGIN_DIR_WATCH`
   is optional: later updates of the folder (`git pull`) reload in open sessions without a restart.

**Then fully quit the Claude app (tray icon → Quit) and open it again.** Mods load when a session starts. A restart
ends every running background task in every chat, so wait until they finish.

## Jobs outside Claude: the protocol

A job writes `~/.claude/progress/<id>.json` every ~2 s, atomically (write `<id>.json.tmp`, then rename):

```json
{"title": "train run", "done": 1650, "total": 3001, "unit": "it", "started": 1791898456, "eta_s": 1338,
 "updated": 1791898464, "finished": false, "session": null, "project": "D:\\runs"}
```

Times are unix seconds. `eta_s: null`: the mod estimates it from the rate. No `total`: a count without a bar.
`"stopped": true` (optional): it ended short of its total on purpose; the row turns grey and leaves like a done one.
Whose chat shows it: `session` set = only that Claude session (the mod sets `CLAUDE_JOB_SESSION` for everything its
session launches and the helpers copy it); else `project` = sessions whose project holds that path (a worktree
session counts as its repository); neither = every session.

Helpers in `bin/` (the folder is on `PATH` for commands Claude runs):

- **Python** `bin/progress.py`: `report(id, title, done, total, unit="it", eta_s=None, finished=False)`; call it
  every step, it writes at most every 2 s.
- **Any log, no code change** `bin/progress_tail.ps1`: tails a log by regex and exits when the job ends, when nothing
  holds the log open for writing any more (the job was stopped: the row says so), or after 30 quiet minutes. Defaults read rsl_rl (`Learning iteration 1234/3000`, `ETA: 0:12:00`):
  ```powershell
  Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File <mod>\bin\progress_tail.ps1 -Log D:\runs\train.log'
  ```
  Other logs: `-Pattern '<regex: done, total>' -Eta '<regex: one group>' -Unit step -Id build`; `-Absolute` for
  logs counting 1..N.

Start such helpers detached (`Start-Process`), not as a Claude background task: a background task wakes its chat
(a paid turn) when it exits.

How chats see each other: each chat's mod puts its rows in the shared mod store when they change and every 10 s; an
entry quiet for a minute is a closed chat, and after an hour it is removed.

## Limits

- **The band does not scroll.** The app caps its height (about 12 lines on a desktop: the tabs and 4–5 two-line
  rows, or 9 thin ones), and a desktop scrolls a taller band itself before a mod can keep its tabs in place
  ([anthropics/claude-code#99449](https://github.com/anthropics/claude-code/issues/99449)), so rows past the room come
  in pages and the wheel over the band scrolls the chat.
- **Split view** shows a band in every window, each chat its own (seen with app 19.39161, December 2026). Apps of
  October 2026 drew it in the left window only.
- Background tasks are kept in the session's state, so an update of the mod keeps them. Tasks started before the mod
  was loaded at all show up at the chat's next turn end, with a count from then (`≥ 0:02`); a clock time in their
  description (`at ~18:10`) still gives the exact countdown.
- Tokens are counted from the model's responses while the mod runs; nothing before it was loaded.
- Every open chat reads `~/.claude/progress` every 2 s, every 6 s while no chat has a job (files untouched for
  an hour are skipped), and a file again only when it changed.
- The bars fill the band's width; on the desktop they are sized from cells measured at ~7.85 px (Windows 11, 100 %
  zoom), so at another zoom a bar may end a little short of or past its column. Whether a name is cut is a guess at
  its width there.

## Develop

Keep the clone you edit apart from the installed one (route B's folder, the one `CLAUDE_CODE_PLUGIN_DIRS` names).
After a change:

```
claude plugin validate <dev clone>
claude plugin test <dev clone>
git commit, git push                                  (in the dev clone)
git pull                                              (in the installed clone; or: git pull <dev clone> main)
```

With `CLAUDE_CODE_PLUGIN_DIR_WATCH=1` the pull reloads the mod in open sessions (once their turn ends).

`hooks/register.tsx` is the mod (jobs, background tasks, chats, band); `hooks/pager.tsx` the page column (a surface
module: it takes the pointer); `tests/band.test.ts`; `bin/` the helpers.

**Screenshots without real figures:** demo mode. Write `~/.claude/progress/demo.json`, e.g.
`{"scene": "all", "label": "my-game · train the T-800 walk cycle"}`: made-up figures and spend, and no real
job at all: this chat under that label with the rows of `sessions/demo-self.json`, only made-up chats and job
files (named `demo-*.json`), and `scene` picks the view: `all`, `self`, `mini`,
`info` (pinned), `tools` (the open tab's), `name` (the first cut name's card), `spent` (the first row's card). A new
`scene` shows once a row changes too; the `sessions/demo-*.json` files count for a minute after they are written. Delete
the file to leave demo mode.

## Issues and license

Found a bug or a row that reads wrong? [Open an issue](https://github.com/qr1x55/Detaly-Claude-Mod/issues) with a
screenshot of the band and your platform (OS, desktop or terminal, Claude Code version).

MIT: see [LICENSE](LICENSE).
