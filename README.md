# pi-agent-kits

My personal [pi](https://pi.dev) coding agent kit, packaged as a single [Pi package](https://github.com/earendil-works/pi-coding-agent/blob/main/docs/packages.md): extensions, prompt templates, and the system-prompt addendum, all in one repository.

## Deploy on a new machine

```bash
pi install https://github.com/JoeyAssistant/pi-agent-kits
```

Run `/reload` in any open pi session. Update later with `pi update --extensions`.

`APPEND_SYSTEM.md` is currently empty: every rule lives in the tool that enforces it (see below). If you add something there, link it into the agent directory, since Pi packages cannot ship it:

```bash
ln -sf /path/to/pi-agent-kits/APPEND_SYSTEM.md ~/.pi/agent/APPEND_SYSTEM.md
```

## What's inside

| Path | Loads as | What it does |
|---|---|---|
| `extensions/bg/` | `bg` tool | Run long shell commands in the background. Returns at once with a task id; when the command finishes, the result is injected into the session and the agent is woken to report it. `action: start / status / kill`. |
| `extensions/trace/` | `/trace` command | Local viewer for every LLM call, tool call, timing and token usage of a session. `/trace` opens the current session; `/trace show` prints the URL; `/trace off/on` toggles recording; `/trace stop` stops the server. |
| `prompts/cn.md` | `/cn` | Ask the model to think and respond in Simplified Chinese. Sent as a user message, which works where a system-prompt instruction does not. |
| `APPEND_SYSTEM.md` | (manual) | Appended to the default system prompt. Currently empty.

## Third-party packages

Community extensions I use but don't maintain. A Pi package cannot pull in other Pi packages, so install them separately:

```bash
pi install npm:pi-subagents   # subagent delegation + scripted multi-agent workflows (nicobailon/pi-subagents)
```

When this list changes, install what's new, then `/reload`. Upgrade with `pi update --extensions`.

## Why the rules live in the tools

`bg` carries its own prompt guideline (shown in `<rules>` only while the tool is active):

> Before each tool call, consider how long it will take; if it may take minutes, use bg with action start instead of bash, then end your turn: the result is delivered to you when it finishes, so never wait with sleep or polling.

Binding the rule to the tool keeps them in sync: no rule without the tool, no tool without the rule. It also states the decision point (`before each tool call`) rather than the desired state, which is what makes the model actually run the check.

## bg details

- Tasks are detached processes; killing targets the whole process group (SIGTERM, SIGKILL after 5 s).
- Output is capped at 8 KB in the notification; the full log is at `~/.pi/bg/<id>.log`.
- Finished tasks stay queryable via `status` for 10 minutes.
- Tasks survive pi exit but their result is no longer reported; read the log file.
- Env: `PI_TRACE=0` disables trace recording. See `extensions/trace/README.md` for all trace options.

## Layout

```
pi-agent-kits/
├── package.json          # Pi package manifest
├── APPEND_SYSTEM.md
├── extensions/
│   ├── bg/index.ts
│   └── trace/             # index.ts, viewer.html, README.md, screenshot.png
└── prompts/cn.md
```

`extensions/trace` was merged in with `git subtree`, so `git log -- extensions/trace` still reaches the original pi-trace commits.

## License

MIT
