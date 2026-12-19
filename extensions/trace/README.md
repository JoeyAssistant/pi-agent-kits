# pi-trace

Zero-dependency local trace viewer for the [pi](https://pi.dev) coding agent.

Records (when you turn it on) every LLM call and tool call of a session — the exact messages the model saw, what it said, how long each step took, tokens and cost — and shows it in one page in your browser. Built for the moment you think *"why did the agent do that?"*.

![screenshot](screenshot.png)

## Install

```
pi install https://github.com/JoeyAssistant/pi-trace
```

then run `/reload` in pi. No clone, no build, no npm packages. (Equivalent: `pi install git:github.com/JoeyAssistant/pi-trace`. To try it once without saving: `pi -e https://github.com/JoeyAssistant/pi-trace`.)

> Agents: you already have everything you need — run the command above, then tell the user to run `/reload`. You do not need to clone the repository or read any other file.

If `git clone` over HTTPS to github.com is slow on your network, retry: pi re-attempts a failed package install on the next start or `/reload`.

## Use

| Command | What it does |
|---|---|
| `/trace` | Open the viewer for the current session in your browser |
| `/trace show` | Print the viewer URL for the current session without opening a browser (starts the server if needed) |
| (page) message bar | On a live session's page, the bar docked at the bottom takes a message: Enter sends it to that pi instance exactly as if typed in its terminal, Shift+Enter makes a newline, and only while that agent is idle (the bar is disabled while a run is in progress). It grows with the text and is never rebuilt by the page's refresh, so a long draft stays put. Plain text only — no slash commands. |
| `/trace off` / `/trace on` | Stop / resume recording this pi instance. Recording follows the session: after the process exits, `pi -r` on a recorded session keeps recording it; `/trace off` stops that too |
| `/trace stop` | Stop the viewer server |

### Subagents

Recording covers subagents, in-process and detached alike, and each subagent gets a trace of its own, nested under its parent in the session list. A subagent that is resumed later keeps writing to that one trace (one entry, one run per dispatch or resume).

In-process (foreground) subagents need one setting, because pi-subagents never loads the parent's ambient extensions into them. Add the recorder to `~/.pi/agent/settings.json`:

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["~/path/to/pi-agent-kits/extensions/trace/index.ts"]
  }
}
```

Use `~/` or an absolute path — a path relative to `~/.pi/agent` such as `../../…` does not resolve here. Detached (async) subagents need nothing: they load ambient extensions, and the recorder passes its on/off state to them through the environment when recording starts.

In the page: **☰ sessions** (or `S`) opens the session list as a sidebar; click a session there to switch without leaving the page — the URL follows, so reload and back/forward work. The sidebar stays as you left it (hidden on the index page, where the list is the page). `R` refreshes now, hover any ⓘ for a metric definition. The list groups recordings by the pi process that wrote them (live processes first, with a green dot) and indents a subagent's recording under the session that spawned it, under the name pi-subagents gave it (`<agent>: <task>`). **✕** deletes a recording at once, taking its subagent recordings with it; the checkbox in the header selects everything; **delete selected** removes the selection at once. A session that is still being recorded can be deleted too — pi recreates the file on its next write, keeping only what comes after. The page polls every second while the agent is running and every 3 s when idle (cheap: a 304 unless the file changed), and not at all while the tab is hidden. A refresh never moves what you are reading: the passage at the top of the viewport stays put when new runs land above it, inner boxes keep their scroll, and while the pointer rests on the flow for a moment (or text is selected) the refresh is deferred until you move — the status line says so.

Long sessions (hundreds of runs) stay fast because the summary, chart and timeline are computed from the whole trace but the conversation flow only builds DOM for the runs on screen, and a call's **context sent to the model** panel is built when you open it.

## What you see

- **Summary cards** — wall time, LLM time, tool time, tokens in/out with cache hit rate, peak context relative to the model window, cost, errors.
- **Timeline** — the whole session in two fixed-height lanes (model turns, tool calls), built to find problems rather than to read: errors in red, slow turns in amber (TTFT > 30 s or total > 2 min), stretches where nothing ran hatched. Chips above it count each class; click one to fade everything else. Click any bar to jump to it. The stall threshold scales with session length (0.5 % of wall time, at least 2 min). Pressing Escape is not counted as an error.
- **Conversation flow** — in the order it happened, using pi's own terms: a **run** is everything between your message and the agent stopping; each **turn** inside it is one model request plus the tool calls it returned. Every step is expandable. The latest 10 runs are shown, **newest first**; **load earlier runs** at the top of the list goes back in pages of 10 (a filter searches every run).
- **Context sent to the model** — the exact messages of each call, with only the messages that are new or removed since the previous call highlighted. Compaction shows up as `−N removed`; prompt changes show up as a system patch.

## Configuration

All via environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PI_TRACE` | `1` | `0` forbids recording even after `/trace on` |
| `PI_TRACE_DIR` | `~/.pi/traces` | Where the `.jsonl` files go |
| `PI_TRACE_PORT` | `8787` | Viewer port |
| `PI_TRACE_HOST` | `127.0.0.1` | `0.0.0.0` to allow other machines on the network |
| `PI_TRACE_TOKEN` | – | If set, every request must carry `?k=<token>` |
| `PI_TRACE_IDLE_MIN` | `0` | Exit the viewer after N idle minutes (`0` = never; it is independent of pi now) |

## Privacy

Trace files contain everything the model saw: your prompts, file contents read by tools, command output. Treat `~/.pi/traces` accordingly — don't commit it, don't sync it, delete it when you no longer need it (`rm ~/.pi/traces/*.jsonl`).

The viewer server binds to localhost only and has no authentication. If you expose it with `PI_TRACE_HOST=0.0.0.0`, everyone on that network can read your traces **and send instructions to your agent through the message bar**; set `PI_TRACE_TOKEN` unless that network is fully trusted. The bar itself reaches pi through a unix socket in `~/.pi/traces/sock/` (mode 0600), so it never leaves the machine pi runs on.

## How it works

Three files, no dependencies. `index.ts` is the recorder: it subscribes to pi's extension events and appends one JSON line per event (messages are deduplicated by content hash so long sessions don't grow quadratically) and offers the `/trace` command. Recording is per pi process, but the trace file remembers that its session was recorded, so the process that resumes a session picks it up again. `server.mjs` is the viewer: a standalone node process that serves the trace files and `viewer.html`, which it reads from disk on every request. The two share nothing but the trace directory, so the viewer can be started, stopped, restarted and edited independently of any pi process; any number of pi instances share one viewer, and each decides on its own whether to record.

## License

MIT
