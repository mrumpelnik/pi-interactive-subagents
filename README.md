# pi-subagents

Async subagents for [Pi](https://github.com/badlogic/pi-mono), running in a dedicated tmux window or native [Rex](https://www.superlogical.com/rex) tab. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

**Tmux and Rex support.** This repository is based on Amos Blomqvist's tmux-only fork at commit [`c3e8b53c0754ae5ccc19fdab5a7481ec039bc2f7`](https://github.com/amosblomqvist/pi-interactive-subagents/commit/c3e8b53c0754ae5ccc19fdab5a7481ec039bc2f7). The inherited MIT license and attribution are retained.

## What this fork adds

Compared with the upstream commit above, this fork adds or changes:

- **Dedicated tmux workspace:** children run in an owned `pi-agents` window with tiled panes, detached creation, focus preservation, ownership checks, cleanup, and lazy recreation. It never splits or rearranges the user's Pi window.
- **Native Rex workspace:** when Pi runs directly in Rex, children share a background `pi-agents` tab with native split panes. Nested descendants reuse that tab, and cleanup closes only recorded child panes, preserving user-added panes. No tmux or Rex app Remote Control setting is needed.
- **Window controls:** `/agents` commands, `Ctrl+Shift+A`, and `subagent_interrupt` make it possible to focus, stop, or close the child workspace without deleting sessions.
- **Reliable lifecycle handling:** runtime watcher state is restored after a Pi restart, and per-run completion sentinels prevent stale terminal output from completing a newer child.
- **Tool and extension isolation:** every child receives an explicit tool allowlist; resumes replay the captured restrictions and refuse legacy snapshots that could relaunch unrestricted.
- **Current Pi integration:** the code uses the `@earendil-works/pi-*` packages and Pi 0.84 APIs, with local OpenAI Codex agent profiles and `pi-web-access` support.
- **Regression coverage:** tests cover tmux ownership, mocked Rex CLI behavior, backend selection, cross-process window locking, cleanup/recreation, sentinel isolation, and tool restrictions.

See [`UPSTREAM.md`](UPSTREAM.md) for the full lineage and change notes.

## How it works

`subagent()` returns immediately. The first child lazily creates a `pi-agents` workspace; later children (including nested descendants) share it. Creation preserves keyboard focus, and a cross-process claim lock prevents simultaneous creators from making duplicate workspaces. A stable root ownership token is propagated through child environments. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

The backend is selected automatically:

- **Inside tmux:** use an owned tmux window with tiled panes, even if tmux itself is running in Rex. Stable pane/window IDs and ownership options protect unrelated user windows.
- **Directly in Rex:** use a native Rex tab with alternating right/below splits. `REX_BLOCK` identifies the parent context, and `rex` must be on `PATH`. Descendants use the root block ID to target its current session; `REX_SESSION` is not used. An atomically written, root-scoped ownership record under the system temporary directory tracks full tab/block IDs across reloads and nested processes. Renaming tabs does not affect ownership, and cleanup preserves user-added panes, even if a child is moved to another tab.

Rex operations use the CLI and the existing server connection; they do not require app Remote Control. The local Unix socket path in `REX_SERVER` is decoded and passed as a sandbox capability on both initial launch and resume, just as the tmux socket is. Connection and permission errors are reported, not worked around by starting another Rex server.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

In tmux, panes are kept tiled: the extension re-applies the `tiled` layout after every spawn and exit (debounced). Rex preserves the native split layout instead of retiling it. The dedicated workspace closes after its final child exits and is recreated lazily by the next spawn. `/agents close-window` only closes resources owned by the current root subagent tree; in Rex, user-added panes keep their tab open.

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated tmux or Rex pane (async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished |
| `subagents_list` | List available agent definitions |
| `subagent_interrupt` | Interrupt a running child without deleting its session |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly.

## Commands

- `/agents` — focus the `pi-agents` window
- `/agents focus [name]` — focus the window or a named child
- `/agents message <name> <message>` — steer or resume a child
- `/agents stop <name>` — interrupt a running child
- `/agents close-window` — close the owned agent window
- `Ctrl+Shift+A` — focus the agent window

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle", thinking: "high" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Must be unique — duplicates are auto-suffixed (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `thinking` | string | agent's thinking level | Override thinking for this spawn: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Also works without an explicit model and is preserved on resume |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running** — the message is typed into the live pane (newlines flattened) and picked up at the next turn boundary. The call returns immediately; the eventual completion still arrives as a steer message.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates restricted resume.

**Resume replays the original restrictions.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A sub-agent can ask its orchestrator a single freeform question when requirements are ambiguous or a decision materially affects the work. The session **stays open** (parked as `waiting`) instead of exiting; the parent is notified with the sub-agent's name, replies via `subagent_message({ name, message })`, and the reply arrives as the sub-agent's next turn. Parallel questions are supported — each waiting sub-agent has its own name.

If the reply arrives while the sub-agent is still mid-turn, it is absorbed into the current turn — either way the question is marked answered and the session exits normally when the work is done. If the parent never replies, the pane stays open until a human closes it. Only available inside sub-agent sessions.

## Bundled agents

| Agent | Tools | Use it for | Deliverable |
| ----- | ----- | ----- | ---- |
| **planner** | `read`, `grep`, `find`, `ls` | Planning non-trivial changes before implementation | File-specific plan with dependencies, validation, and risks |
| **scout** | `read`, `grep`, `find`, `ls` | Read-only codebase recon and architecture mapping | Structured file, code, and architecture findings |
| **researcher** | `web_search`, `web_fetch`, `safe_bash` | External docs, current APIs, comparisons, and technical research | Sourced brief with findings, sources, and gaps |
| **reviewer** | `read`, `grep`, `find`, `ls` | Reviewing code or diffs for regressions and risks | Severity-ranked findings and a concise verdict |
| **worker** | `read`, `write`, `edit`, `bash`, `web_search`, `web_fetch` + spawning | Implementing code changes, tests, and fixes | Change summary, verification, and notes; may spawn `scout` and `researcher` |

All five are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

```markdown
---
name: my-agent
description: Does something specific
model: openrouter/z-ai/glm-5.3
thinking: medium
tools: read, edit, write, safe_bash, web_search
# Optional: "all" or a comma-separated list of extension tool names
# extension-tools: all
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | Default thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `powershell`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `extension-tools` | string | Optional extension-tool access. Use `all` to load normal extensions and expose all extension tools while retaining the built-in `tools` restriction, or provide a comma-separated list of extension tool names to add to the allowlist |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent run settles — after Pi has finished any retries or queued follow-ups. The agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** the session parks as `waiting` instead of exiting when an `ask_question` is still unanswered, or when the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns).

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only at the Pi tool/extension level** by default—this is not an OS or container sandbox. Every sub-agent process without `extension-tools` is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

Agents with `extension-tools: all` use normal extension discovery and retain their built-in `tools` restriction while exposing all extension tools. Agents with a named `extension-tools` list use normal extension discovery and add those extension tool names to their regular allowlist. This is intentionally broader than MCP: it applies to every Pi extension tool, and missing extensions simply contribute no tools.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (AGENTS.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← AGENTS.md, .pi/…
    └── sre/             ← AGENTS.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display is configured via `~/.pi/agent/pi-subagents/config.json` (or the directory selected by `PI_CODING_AGENT_DIR`). The checked-in `config.json.example` is used as the default when no user config exists:

```bash
mkdir -p ~/.pi/agent/pi-subagents
cp config.json.example ~/.pi/agent/pi-subagents/config.json
```

```json
{
  "status": { "enabled": true }
}
```

Keep the user config outside this extension checkout: `pi update --extensions` cleans ignored files from the checkout, including the old `pi-extension/subagents/config.json` location.

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- Either [tmux](https://github.com/tmux/tmux) or [Rex](https://www.superlogical.com/rex) with its CLI on `PATH`

For tmux:

```bash
tmux new -A -s pi 'pi'
```

For Rex, start `pi` directly in a Rex terminal. Rex CLI and Server 1.0.2-preview.1 or newer are required, including atomic `send --submit`; older versions are not supported. The CLI must also support block IDs as session targets, background window/split creation (`--focus=false`), `session inspect --json`, `send-key`, `capture --unwrap`, `focus`, and `block close`.

## Tests

`npm test` runs the unit suite, mocked Rex CLI coverage, and cross-process lock tests without modifying a live terminal workspace. `npm run test:tmux` and `npm run test:integration` are separate live tmux checks; run them inside a disposable tmux session. Native Rex end-to-end agent behavior still needs a live smoke test after installation.

## Upstream and acknowledgements

This is a fork of [Amos Blomqvist's `pi-interactive-subagents`](https://github.com/amosblomqvist/pi-interactive-subagents), based on commit [`c3e8b53c0754ae5ccc19fdab5a7481ec039bc2f7`](https://github.com/amosblomqvist/pi-interactive-subagents/commit/c3e8b53c0754ae5ccc19fdab5a7481ec039bc2f7). That project is itself derived from [HazAT's original project](https://github.com/HazAT/pi-interactive-subagents). See [`UPSTREAM.md`](UPSTREAM.md) for the full lineage and the local change summary.

This fork retains the upstream lifecycle, session, supervision, tool-loadout, messaging, and widget architecture. The upstream supervision features were inspired by [RepoPrompt](https://repoprompt.com/). Credit for inherited code and design belongs to the upstream authors and contributors; local modifications are maintained in this fork.

## License

MIT
