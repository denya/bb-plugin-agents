# Agents — a BB plugin

Long-running topic agents inside BB. Each agent owns one topic (a trip, one
client, one product) and has its own chat, notes and background work. You
write or dictate into the chat; the agent answers in a line, runs the work in
hidden worker threads and posts each result into the same chat as a card. No
task IDs are shown anywhere.

## Install

From the BB marketplace: search for **Agents**, or

```sh
bb plugin install git:https://github.com/[PENDIENTE: owner]/bb-plugin-agents.git@^0.2.0 --yes
```

From a local checkout (development):

```sh
bun install
bun run check                 # biome + tsc + bun test
bb plugin install . --yes
```

Open **Agents** in BB's navigation (robot icon). A fresh install creates one
agent, **Mochi**, a general assistant; send it a message. The New agent page
offers two more presets — **Forge** (BB plugin expert, bound to this plugin's
source when it runs from a checkout) and **Scout** (research with sources) — or
an empty agent you describe yourself. The first message starts the agent's
hidden front-desk thread.

### Requirements and costs

- BB `>= 0.50.1`.
- A provider in BB that can run the front desk and workers. The defaults are
  Claude Code with `claude-opus-5-5`; if you use another provider or model,
  set `frontDeskProvider` / `frontDeskModel` and `defaultWorkerProvider` /
  `defaultWorkerModel` (the plugin checks each pair against BB's model catalog
  and says so when one is missing).
- Every message and every worker is an ordinary BB thread on that provider and
  counts against its quota. At most `maxWorkers` (2) workers run per agent.
- Workers run with permission mode `auto` by default (`workerPermissionMode`);
  set `accept-edits` if you want to approve each change.

### Disable or remove

- Disable: `bb plugin disable agents` — the page, tools, skills and
  instructions go away; existing threads stay as hidden BB threads; files
  under `~/.bb/agents` stay. Enable again with `bb plugin enable agents`;
  results that arrived meanwhile are published once.
- Remove: `bb plugin remove agents`. `~/.bb/agents` stays until you delete it.
- After changing code: `bb plugin build . && bb plugin reload agents`.

## Where things live

```
~/.bb/agents/sections.json
~/.bb/agents/.welcome-agent        (first-install marker: Mochi is created once)
~/.bb/agents/<slug>/
  agent.json  tasks.json  chat.jsonl  IDENTITY.md  STATE.md  log/YYYY-MM.md
  notes.json  routes.json  artifacts.json  starred.json  routines.json  vis/  kept/  avatar.*
  MEMORY.md   (v2 file; read once by the schema-2 migration, never written)
```

Plain files, one writer (the plugin), no database. Edit the instructions on the
Agents page (Agent tab → Settings); a save reaches the agent before its next
message.

## Settings (`bb plugin config agents set <key> <value>`)

| Key | Default |
|---|---|
| `frontDeskProvider` / `frontDeskModel` / `frontDeskReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `frontDeskPermissionMode` | `accept-edits` (gate G10 passed) |
| `defaultWorkerProvider` / `defaultWorkerModel` / `defaultWorkerReasoning` | `""` / `""` / `""` — the default worker model. Empty: the first available coding provider (Claude Code, then Codex), its default model and level. Set it on the plugin's settings page (model list from the host) or with `bb agents worker-model set <provider> [model] [reasoning]` / `reset`. An install upgraded from 0.1.0 keeps `claude-code` / `claude-opus-5-5` / `medium` (stored once at start). |
| `workerPermissionMode` | `auto` |
| `maxWorkers` | `2` |
| `resetAtTokens` | `128000` — reset the front desk's context at this many tokens; never sooner than 4 turns after the last reset |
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
| `showAgentInThread` | `true` |
| `agentAsksPerHour` / `agentAsksPerDay` | `6` / `20` |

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
  `stateblock`, `turns` (turn reducer, result envelope), `presets`, `files`,
  `scrub`, `reset`, `runtime` (everything that talks to BB), `tasks`, `find`,
  `sessions`, `ops`, `route`, `exchange`, `hindsight`, `memsync`
- `ui/` — the page, cards, composer, task and memory tabs
- `skills/` — `agents`, `agent-dispatch`, `agent-worker`, `agent-discovery`,
  `agent-memory`, `agent-routing`, `agent-teamwork`

Implementation notes and BB-specific deviations: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

MIT — see [LICENSE](LICENSE).
