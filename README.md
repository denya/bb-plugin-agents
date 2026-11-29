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
  notes.json  routes.json  artifacts.json  starred.json  vis/  kept/  avatar.*
```

Plain files, one writer (the plugin), no database. Edit the instructions on the
Agents page (Agent tab → Settings); a save reaches the agent before its next
message.

## Settings (`bb plugin config agents set <key> <value>`)

| Key | Default |
|---|---|
| `frontDeskProvider` / `frontDeskModel` / `frontDeskReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `frontDeskPermissionMode` | `accept-edits` |
| `defaultWorkerProvider` / `defaultWorkerModel` / `defaultWorkerReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `workerPermissionMode` | `auto` |
| `maxWorkers` | `2` |
| `resetAtTokens` | `128000` — reset the front desk's context at this many tokens; never sooner than 4 turns after the last reset |
| `chatTailEntries` | `12` |
| `notifyResults` / `notifyNeedsYou` | `true` / `true` |
| `showDiagnostics` | `false` |
| `ownerName` | `""` — your name, given once to every front desk; empty means agents say "the user" |
| `workerMemoryHint` | `""` — one extra line added to every worker brief, for example which memory skill a worker may use |
| `hindsightUrl` | `""` — shared memory off. Only `https` on `*.ts.net` or `100.64.0.0/10` (Tailscale). |
| `hindsightBank` / `hindsightWriter` | `""` / `bb-agents` — shared memory also stays off until a bank is named |
| `hindsightHeaders` | secret, JSON object of request headers (set it before the address) |
| `showAgentInThread` | `true` |
| `agentAsksPerHour` / `agentAsksPerDay` | `6` / `20` |

Model routing: the front desk follows any model-routing rules in your BB
instructions (custom instructions or `AGENTS.md`); without them it uses the
defaults above.

### Optional: shared memory (Hindsight)

Agents can copy their notes to a self-hosted Hindsight
server reachable over Tailscale, and recall from it. Turning it on copies every
note of every agent whose switch is on to the bank at once. For a first test
set `hindsightBank` to a scratch bank and the headers first, then the address.

### Test agents and the routing allowlist

- Agents whose slug starts with `sandbox` are quiet test agents: they never
  send push notifications, never copy notes to shared memory, and can ask only
  each other.
- While `<agentsRoot>/route-test-allow.json` exists, only the thread ids listed
  in it can receive routed messages. Without the file, routing works normally:
  when it is not clear which of your threads a message belongs to, the agent
  asks you first.

## CLI

`bb agents list | create [<name>] [--role …] [--preset companion|plugin-expert|researcher]
[--project <id>]… [--path <dir>]… | show <slug> | say <slug> <text> [--model <id>
--provider <id> --reasoning <l>] | tasks <slug> | reset <slug> | archive <slug> |
doctor | sections … | set <slug> … | avatar <slug> --file <img>|--clear |
notes <slug> [add|rm] | files <slug> | starred <slug> | routes <slug> [rm n] |
memory [--flush]` — all take `--json`.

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
