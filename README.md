# Agents — a BB plugin

Long-running topic agents inside BB. Each agent is a topic (money, one client,
one product) with its own chat, memory and background work. You write or
dictate into the chat; the agent answers in a line, runs the work in hidden
child threads and puts each result into the same chat as a card. No task IDs
are shown anywhere.

Spec: `chat bot-design/final/spec-v2.md` (Neon audit PASS). This repository
implements it; deviations forced by the installed BB are listed under
"Implementation notes".

## Install, disable, remove

```sh
bun install
bun run check                 # biome + tsc + bun test
bb plugin install ~/code/bb-plugin-agents --yes
```

Open **Agents** in BB's navigation (robot icon), create an agent, send it a
message. The first message starts the agent's hidden front-desk thread.

- Disable: `bb plugin disable agents` — the page, tools, skills and
  instructions go away; existing threads stay as hidden BB threads; files
  under `~/.bb/agents` stay. Enable again with `bb plugin enable agents`;
  results that arrived meanwhile are published once.
- Remove: `bb plugin remove agents`. `~/.bb/agents` stays until you delete it.
- After changing code: `bb plugin build . && bb plugin reload agents`.

## Where things live

```
~/.bb/agents/sections.json
~/.bb/agents/<slug>/
  agent.json  tasks.json  chat.jsonl  IDENTITY.md  STATE.md  log/YYYY-MM.md
  notes.json  routes.json  artifacts.json  starred.json  routines.json  vis/  kept/  avatar.*
  MEMORY.md   (v2 file; read once by the schema-2 migration, never written)
```

Plain files, one writer (the plugin), no database. Edit the instructions on the
Agents page (Agent tab → Settings); a save reaches the agent before its next
message (one context reset at dispatch, however many saves).

## Settings (`bb plugin config agents set <key> <value>`)

| Key | Default |
|---|---|
| `frontDeskProvider` / `frontDeskModel` / `frontDeskReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `frontDeskPermissionMode` | `accept-edits` (gate G10 passed) |
| `defaultWorkerProvider` / `defaultWorkerModel` / `defaultWorkerReasoning` | `""` / `""` / `""` — the default worker model. Empty: the first available coding provider (Claude Code, then Codex), its default model and level. Set it on the plugin's settings page (model list from the host) or with `bb agents worker-model set <provider> [model] [reasoning]` / `reset`. An install upgraded from 0.1.0 keeps `claude-code` / `claude-opus-5-5` / `medium` (stored once at start). |
| `workerPermissionMode` | `auto` |
| `maxWorkers` | `2` |
| `resetAtTokens` | `128000` — reset the front desk's context when it reaches this many tokens (for example `256000` for a bigger window); never sooner than 4 turns after the last reset |
| `chatTailEntries` | `12` |
| `notifyResults` / `notifyNeedsYou` | `true` / `true` |
| `showDiagnostics` | `false` |
| `hindsightEnabled` | `false` — shared memory (Hindsight) is optional. Off: no `agents_recall` tool, no recall rule in the front-desk prompt, no memory line in worker briefs, no requests. |
| `hindsightUrl` | `""` — used only when `hindsightEnabled` is on. Only `https` on `*.ts.net` or `100.64.0.0/10`. |
| `hindsightBank` / `hindsightWriter` | `shared-bank` / `bb-agents` |
| `routineTimezone` | `""` — zone of routines without their own; empty: the computer's zone |
| `routinesPerAgent` | `12` |
| `routineRunsPerAgentDay` / `routineRunsPerDay` | `30` / `60` — routine runs in a rolling 24 h, per agent and across all agents |
| `hindsightHeaders` | secret, JSON object of request headers (set it before the address) |

Turning shared memory on copies every note of every agent whose switch is on
(all non-sandbox agents by default) to the bank at once. For a first test set
`hindsightBank` to a scratch bank and the headers first, then the address,
then `hindsightEnabled`.

Model of a worker task, first match wins: a model named for the task (the user's
pick in the composer, or one the front desk passes from the routing in
`~/.bb/AGENTS.md`); a row for the task kind in `<agentsRoot>/routing-defaults.json`;
the default worker model above. Its reasoning level applies only in the last
case. The plugin validates each provider/model pair against BB's catalog.

## CLI

`bb agents list | create <name> --role … [--project <id>]… [--path <dir>]… |
show <slug> | say <slug> <text> [--model <id> --provider <id> --reasoning <l>] |
tasks <slug> | reset <slug> | archive <slug> | doctor | sections … | set <slug> … |
avatar <slug> --file <img>|--clear | notes <slug> [add|rm] | files <slug> |
starred <slug> | routes <slug> [rm n] | memory [--flush] |
routine list <slug> | routine fire <slug> <title|id> [--key k] [--data text]` — all take `--json`.

`routine fire` goes through the same `fireRoutine()` checks as the clock:
paused → `routine_paused`, under the floor → `routine_too_soon`, daily budget
→ `routine_budget`, a run still open → `routine_busy`, scope or binding changed
→ `routine_blocked`. It is refused from the plugin's own threads (best effort:
the CLI context names the calling thread only when BB passes it).

Thread-failure routines (`when: {type:"thread"}`) listen to `thread.failed`.
The event carries no turn id, so one failure is the thread id plus its
`updatedAt`; failures of one thread within 60 s of a recorded one are dropped,
and event routines run at most once an hour. Failures that happen while BB or
the plugin is down are not replayed. The plugin's own threads (front desks,
workers, routine runs) never trigger, so a run that fails cannot set itself off.

## Layout

- `server.ts` — settings, configure, tools, RPC, CLI, events, schedule
- `contract.ts` — RPC contract shared with the page
- `lib/` — `store` (files), `roles` (role map, spawn tickets), `seed`,
  `stateblock`, `turns` (turn reducer, result envelope), `files`, `scrub`,
  `reset`, `runtime` (everything that talks to BB), `tasks`, `find`,
  `sessions`, `ops`
- `ui/` — the page, cards, composer, task and memory tabs
- `skills/` — `agents`, `agent-dispatch`, `agent-worker`, `agent-discovery`,
  `agent-memory`

## Implementation notes (deviations from spec-v2, forced by BB 0.50.1)

1. **Scratch and read workers share the front desk's personal workspace.**
   BB folds a Personal-project child that asks for a personal workspace into
   its parent's folder and refuses unmanaged folders in the Personal project
   (`resolveCreateThreadEnvironment`, "Personal project threads must use a
   personal workspace"). Each task's brief names its own `work-*` subfolder;
   read mode names the folder as read-only (by instruction; the plugin does
   not enforce it, and read mode was not exercised live). Edit mode uses a managed worktree as
   specified.
2. **Event pages are capped at 100 rows**; the tracker pages.
3. **Failed turns** carry the error in a preceding `provider/error` event
   (`data.detail`), not on `turn/completed`; the reducer reads it.
4. **Dispatched input** for the correlation search (7.8 step 5) is the
   `client/turn/requested` event (`data.input`) (gate G8).
5. **`threads.get` does not include the environment**; the plugin reads
   `environments.get` (archive check, hosts, reuse).
6. **One message per front-desk turn (outbox).** A message sent while the
   front desk is mid-turn used to be steered into that turn (BB's `auto`
   mode), and BB can also group queued rows into one dispatch; either way
   several messages got one answer. The plugin now holds such messages
   (shown "queued") and sends the next one, with `queue-if-active`, only
   when the previous turn has settled; wakes use the same outbox.
   Follow-ups to workers use `steer-if-active` / `queue-if-active`.
7. **Front-desk sends carry the current model setting**, and Retry re-sends
   the last message when the model changed since the failure (BB's
   `threads.retry` replays the failed turn with its recorded model).
8. **Bindings and identity edits** reach the live front desk after its next
   context reset (instructions apply at session build).
9. Seed rule 3 gained one sentence: messages that arrive together are all
   answered.

## Implementation notes for spec v3

- **Foreign input guard (18.5).** A front-desk turn is the user's only when every
  request in it carries the plugin's origin (BB's own "Please continue." with no
  sender also counts); a `bb thread tell` or another plugin's request makes it
  unsolicited. The guard reads the front desk's events rather than clearing
  `turnEntryId`. Unsolicited replies are not published; a mixed turn becomes a
  Retry notice; changing tools are refused.
- **Routed messages (18.5).** `agents_thread_send` has no `message` or
  `attachments`: the plugin sends the user's own words verbatim with the files of
  his message, under one header line it writes from fields. A wake cannot route.
  (Coordinator ruling after a dispatcher added an instruction the user never gave.)
- **Routing switch.** While `<agentsRoot>/route-test-allow.json` exists, only the
  thread ids listed in it can receive routed messages; every other thread shows
  `sendable: false` in `agents_find` and the send is refused. Not in the spec;
  remove the file to turn routing on.
- **Sandbox agents** (`sandbox*`) never push and never copy notes to shared memory.
- **Scratch files** live under `~/.bb`, which the copy guard never copies from:
  pinning them keeps the row, without a copy; they go missing when the agent is
  archived.
- **Not built:** avatar generation; "New messages ↓" in a window.
- The chat keeps single line breaks of agent text as hard breaks (outside code
  fences and tables).

## Front-desk context (measured 2026-11-27, Claude Code, Sonnet 5.5)

A fresh front desk starts at about 58k tokens; eight short turns later it was
at 85k. Breakdown from `bb thread context`:

| Category | Tokens | Source |
|---|---|---|
| System prompt | 6.8k | Claude Code + BB instructions + `~/.bb/AGENTS.md` + this plugin's seed (~1k) |
| System tools | 15.3k | Claude Code built-in tools |
| Skills | 9.9k | the user's user and Claude-plugin skills (this plugin's three: <0.2k) |
| Memory files | 2.5k | `~/.claude/CLAUDE.md` |
| Custom agents | 1.0k | the user's user and plugin agents |
| Plugin tools | 0.9k | `agents_*` |
| Messages | ~22k at start, ~+3k per turn | Claude Code attachments: skill listing, sandbox text, the user's hooks (superpowers, Agent Swarm, 1Password), agent listing, deferred-tool deltas from claude.ai connectors; this plugin's history/state blocks are under 1k |

The plugin's own share is about 2–3k tokens. The rest is the user's global
Claude Code configuration, which BB's Claude Code provider loads for every
thread (`settingSources: ["user","project","local"]` is hard-coded; its
options are global plugin settings), so a single thread cannot opt out
through BB's extension points.
