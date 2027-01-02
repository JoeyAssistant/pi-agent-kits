# pi-agent-kits

My personal [pi](https://pi.dev) coding agent kit, packaged as a single [Pi package](https://github.com/earendil-works/pi-coding-agent/blob/main/docs/packages.md): extensions, skills, prompt templates, and the system-prompt addendum, all in one repository.

## Deploy on a new machine

```bash
pi install https://github.com/JoeyAssistant/pi-agent-kits
```

Run `/reload` in any open pi session. Update later with `pi update --extensions`.

`APPEND_SYSTEM.md` holds the `<mindset>` section — the agent's working stance, which no tool can enforce (uncompromising standards, accountability, not settling for what it already knows, asking instead of deciding for the user). It must be linked into the agent directory, since Pi packages cannot ship it:

```bash
ln -sf /path/to/pi-agent-kits/APPEND_SYSTEM.md ~/.pi/agent/APPEND_SYSTEM.md
```

## What's inside

| Path | Loads as | What it does |
|---|---|---|
| `extensions/bg/` | `bg` tool | Run long shell commands in the background. Returns at once with a task id; when the command finishes, the result is injected into the session and the agent is woken to report it. `action: start / status / kill`. |
| `extensions/trace/` | `/trace` command | Local viewer for every LLM call, tool call, timing and token usage of a session. Recording is off by default and per pi instance: `/trace on` records this instance, subagents included (each gets its own trace, nested under its parent; in-process subagents need one settings entry). `/trace` opens the viewer — a separate process, `/trace start\|stop\|restart`; `/trace show` prints the URL. A live session's page has a message bar that sends text to that pi instance while it is idle. |
| `extensions/session-title/` | auto, `/title` | Names the session automatically after its 6th user turn, from the conversation so far, so `/resume` shows what a session is about instead of its first message. `/title` names it now; `/title <name>` sets one by hand. |
| `skills/codebase-walkthrough/` | skill | Read an unfamiliar repo and get the user up to speed fast — core features, key techniques, main flows — driven by the user's questions. |
| `skills/issue-report/` | skill | Record a problem worth keeping — unexpected behaviour, defect, need, improvement — in `issues/` by a fixed template; solved ones move to `issues/fixed/`. |
| `skills/privacy-guard/` | skill | Run before anything reaches a public repo: a script check for patterns and a reading check for meaning; push only when clean. |
| `skills/prompt-writer/` | skill | Collaboration workflow for writing anything an LLM reads — prompts, skills, project docs. Align on topic / audience / purpose first, fix the section outline, then write section by section with self-checks; term consistency is enforced on every pass. |
| `skills/browser/` | skill | Operate a **headed** browser on the user's behalf — discuss a UI by pointing at it, click through a flow, open pages for the user to read. Detects a desktop session, opens Chrome locally or hands the user two commands (Chrome with a debug port + reverse SSH tunnel) when the agent runs headless; `show --annotate` lets the user draw boxes on the live page. Requires `playwright-cli` and its skill. |
| `skills/okr/` | skill | Discuss, design, break down and follow up OKRs — write O and KRs by the standard, split each KR into per-Agent sub-KRs, run the weekly check-in and the quarterly grading. Rules live in `references/`; every rule cites its source. |
| `prompts/cn.md` | `/cn` | Ask the model to think and respond in Simplified Chinese. Sent as a user message, which works where a system-prompt instruction does not. |
| `prompts/behave.md` | `/behave` | Snap the agent back when it drifts from its rules mid-session. A fresh user message re-reads the system prompt's working principles and re-establishes them as top priority over task inertia; drifts must be named and corrected before work continues. |
| `APPEND_SYSTEM.md` | (manual) | Appended to the default system prompt as `<addendum>`: the `<mindset>` section — standards, accountability, exploration, asking before deciding. |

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

## session-title details

- The name is written once, after the 6th user turn has settled, and never changed automatically afterwards. `/name` and `/title <name>` still override it.
- It comes from one side-channel model call that reads user messages, assistant text and tool calls so far (head and tail of the transcript). Nothing is added to the conversation; you only see a `Session titled: …` notification.
- Sessions resumed without a name get one after their next settled turn.
- Env: `PI_SESSION_TITLE=0` disables it, `PI_SESSION_TITLE_TURNS=N` changes the threshold, `PI_SESSION_TITLE_MODEL=provider/model` picks a cheaper model for the call (default: the session's model).

## bg details

- Tasks are detached processes; killing targets the whole process group (SIGTERM, SIGKILL after 5 s).
- Output is capped at 8 KB in the notification; the full log is at `~/.pi/bg/<id>.log`.
- Finished tasks stay queryable via `status` for 10 minutes.
- Tasks survive pi exit but their result is no longer reported; read the log file.
- Env: `PI_TRACE=0` forbids trace recording; `PI_TRACE=1` records every session of the process, subagents included, without `/trace on` (for scripted runs). See `extensions/trace/README.md` for all trace options.
- In-process subagents are recorded only after one settings entry (`subagents.defaultSubagentOnlyExtensions`) — see **Subagents** in `extensions/trace/README.md`.

## Layout

```
pi-agent-kits/
├── package.json          # Pi package manifest
├── APPEND_SYSTEM.md
├── extensions/
│   ├── bg/index.ts
│   ├── session-title/index.ts
│   └── trace/             # index.ts (recorder), server.mjs (viewer), viewer.html, README.md
├── skills/
│   ├── codebase-walkthrough/SKILL.md
│   ├── issue-report/SKILL.md
│   ├── okr/              # SKILL.md + references/ (write / break down / follow up)
│   ├── privacy-guard/    # SKILL.md + scripts/check.py (pattern check + selftest)
│   └── prompt-writer/SKILL.md
└── prompts/cn.md
```

`extensions/trace` was merged in with `git subtree`, so `git log -- extensions/trace` still reaches the original pi-trace commits.

## License

MIT
