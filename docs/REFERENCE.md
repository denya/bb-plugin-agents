# Reference

Settings, files and commands of Front Desk Agents. The rules the plugin keeps are in [PRINCIPLES.md](PRINCIPLES.md).

## Requirements and costs

- BB `>= 0.50.1`.
- A provider in BB for the front desk and the workers. The front desk defaults
  to Claude Code with `claude-opus-5-5`; workers default to the first available
  coding provider. Change either in the plugin settings; each provider and
  model pair is checked against BB's catalog.
- Every message and every worker is an ordinary BB thread on that provider and
  counts against its quota. At most `maxWorkers` (5, up to 10) workers run per agent.
- Workers run in permission mode `auto` by default (`workerPermissionMode`);
  set `accept-edits` to approve each change.

## Disable or remove

- Disable: `bb plugin disable agents`. The page, tools, skills and
  instructions go away; threads stay as hidden BB threads and the files under
  `~/.bb/agents` stay. Results that arrive while it is off are published once
  it is enabled again.
- Remove: `bb plugin remove agents`. `~/.bb/agents` stays until you delete it.

## Where things live

```
~/.bb/agents/sections.json  bindings.json  .welcome-agent
~/.bb/agents/<slug>/
  agent.json  tasks.json  chat.jsonl  IDENTITY.md  STATE.md  log/YYYY-MM.md
  notes.json  routes.json  artifacts.json  starred.json  routines.json  vis/  kept/  avatar.*
```

Plain files with one writer (the plugin), no database. Edit an agent's
instructions on its page (Agent tab → Settings); a save reaches the agent
before its next message.

## Settings (`bb plugin config agents set <key> <value>`)

| Key | Default |
|---|---|
| `frontDeskProvider` / `frontDeskModel` / `frontDeskReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `frontDeskPermissionMode` | `accept-edits` |
| `defaultWorkerProvider` / `defaultWorkerModel` / `defaultWorkerReasoning` | empty: the first available coding provider, its default model and level. Also on the settings page, or `bb agents worker-model set <provider> [model] [reasoning]` / `reset` |
| `workerPermissionMode` | `auto` |
| `maxWorkers` | `5` |
| `resetAtTokens` | `128000` — the front desk starts a fresh context at this size |
| `chatTailEntries` | `12` — recent messages given to a fresh context |
| `notifyResults` / `notifyNeedsYou` | `true` / `true` |
| `showDiagnostics` | `false` |
| `agentListOrder` | `manual` — the drag order; `recent`: inside each section, unread agents first, then the newest message. Dragging is off in `recent`; the drag order is kept |
| `showAgentInThread` | `true` |
| `showAgentInSidebar` | `false` — one emoji on the thread row, name on hover; bb puts it on a second row line |
| `agentAsksPerHour` / `agentAsksPerDay` | `6` / `20` |
| `routineTimezone` | empty: the computer's zone |
| `routinesPerAgent` | `12` |
| `routineRunsPerAgentDay` / `routineRunsPerDay` | `30` / `60` |
| `ownerName` | empty — your name, given once to every front desk; empty means "the user" |
| `workerMemoryHint` | empty — memory-skill line for workers and routine runs (see below) |
| `hindsightEnabled` | `false` |
| `hindsightUrl` / `hindsightBank` / `hindsightWriter` | empty / empty / `bb-agents` |
| `hindsightHeaders` | secret: JSON object of request headers |

Which model runs a piece of work, first match wins: a model you picked for the
message in the composer; one from model-routing rules in your BB instructions
(custom instructions or `AGENTS.md`); a row for the task kind in
`<agentsRoot>/routing-defaults.json`; the default worker model.

### Optional: shared memory

Off by default, and off means no tool, no prompt line and no request. Two
independent switches:

- **For workers:** set `workerMemoryHint` to one line that names your memory
  skill, for example `Background about the user: use the my-memory skill to
  recall. Save to it only if the task says so.` It is added to every worker
  brief and routine run.
- **For front desks:** a built-in [Hindsight](https://github.com/vectorize-io/hindsight)
  connection works well here. Set `hindsightHeaders`, `hindsightBank` (start
  with a scratch bank), then `hindsightUrl` (only `https` on `*.ts.net` or
  `100.64.0.0/10`, that is, over Tailscale), then `hindsightEnabled`. Front
  desks get a recall tool, and every note of every non-sandbox agent is copied
  to the bank.

### Test agents and the routing allowlist

- Agents whose slug starts with `sandbox` are quiet test agents: no push
  notifications, no shared memory, and they can ask only each other.
- While `<agentsRoot>/route-test-allow.json` exists, only the thread ids listed
  in it can receive routed messages.

## CLI

`bb agents list | create [<name>] [--role …] [--preset companion|plugin-expert|researcher]
[--project <id>]… [--path <dir>]… | show <slug> | say <slug> <text> [--model <id>
--provider <id> --reasoning <l>] | tasks <slug> | reset <slug> | archive <slug> |
delete <slug> | deleted | restore <slug> |
doctor | sections … | set <slug> … | avatar <slug> --file <img>|--clear |
notes <slug> [add|rm] | files <slug> | starred <slug> | routes <slug> [rm n] |
memory [--flush] | worker-model … | routine list <slug> | routine fire <slug>
<title|id> [--key k] [--data text]` — all take `--json`.

### Deleting an agent

Delete works only on an archived agent (Settings → Advanced → Delete agent,
with a confirmation, or `bb agents delete <slug>`). It is a deep archive, not
a wipe: `agent.json` gets `deletedAt`, the folder stays under `<agentsRoot>`,
and the plugin never loads the agent again. It leaves every list, the
agents_ask list, the routine clock, thread-failure triggers and event
handling; its thread and project bindings move into `deleted.json` in its
folder. A new agent with the same name gets another slug.

Restore: `bb agents deleted` lists deleted agents; `bb agents restore <slug>`
brings one back archived, with the bindings nobody took meanwhile; then
Restore agent in the app unarchives it. By hand: set `"deletedAt": null` in
`<agentsRoot>/<slug>/agent.json` and run `bb plugin reload agents` (bindings
then stay in `deleted.json`).

`routine fire` runs the same checks as the clock: paused, too soon, over the
daily budget, a run still open, or a changed scope each give an error code.

## Layout

- `server.ts` — settings, configure, tools, RPC, CLI, events, schedule
- `contract.ts` — RPC contract shared with the page
- `lib/` — files (`store`), prompts (`seed`, `stateblock`, `style`), turns,
  tasks, routing, agent-to-agent asks, routines, memory, presets
- `ui/` — the page, cards, composer, task, memory and routine tabs
- `skills/` — the front desk's and workers' skills
