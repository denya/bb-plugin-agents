---
name: agents
description: Talk to the user's agents or inspect them with the `bb agents` CLI.
---

# Agents

Agents are long-running topic assistants on the Agents page. `bb agents list` shows them.

- `bb agents say <slug> "<text>"` sends a message to an agent; it is marked as coming from you, not from the user, from a BB thread or a terminal alike, and cannot authorise outside actions. Use it only when the user asked you to.
- `bb agents tasks <slug>` shows what an agent is working on.
- `bb agents show <slug>` shows the agent and its recent conversation.
- `bb agents doctor` checks the setup when an agent does not answer (versions, providers and models, front-desk settings, folders, each agent's front-desk state, recent plugin warnings) the agents folder (front desks, bindings, chat logs, duplicate record numbers), leftovers of the old protect hook and stalled work, and prints a report with no message text, names or personal paths, safe to send to the plugin's author. `--fix` repairs what is safe while the plugin runs: drops front desks whose session is gone and writes every agent's files again from memory.
- `bb agents create <name> --role "<text>" [--project <id>]… [--path <dir>]…` creates an agent (folder only; its first message starts it).
- `bb agents create --preset <companion|plugin-expert|researcher> [<name>]` creates a ready-made agent (Floquet, the first agent; Manetes, the developer of this plugin; Scout, a researcher).
- `bb agents reset <slug>` clears an agent's context now; `bb agents archive <slug>` archives it. `bb agents delete <slug>` hides an archived agent for good (kept on disk; `bb agents deleted`, `bb agents restore <slug>`); delete only when the user asked.
- `bb agents say <slug> "<text>" --model <id> [--provider <id>] [--reasoning <level>]` sends with a model chosen for that one message.
- `bb agents sections [add <name> | rename <name> <new> | rm <name> | order <name>…]` lists or changes the sections of the list.
- `bb agents set <slug> [--section <name> | --no-section] [--model <id>|default] [--provider <id>] [--reasoning <level>] [--emoji <e>] [--tags a,b] [--sync on|off]` changes an agent.
- `bb agents avatar <slug> (--file <png|jpg|webp> | --clear)` sets or removes its picture.
- `bb agents notes <slug> [add <text> | rm <number>]`, `bb agents files <slug> [--pinned]`, `bb agents starred <slug>` show what it remembers, its files and the starred messages.
- `bb agents routes <slug> [rm <number>]` shows the threads of the user's it writes to.
- `bb agents memory [--flush]` shows the shared-memory status.
- `bb agents bind <slug> --thread <id>` and `bb agents unbind --thread <id>` set or remove a thread's agent; `bb agents threads <slug>` lists the threads bound to it.
- `bb agents own <slug> --project <id> [--existing]` makes an agent the owner of a project (new threads there are bound to it; `--existing` also binds the current ones); `bb agents disown --project <id>` removes the owner.
- `bb agents worker-model [set <provider> [model] [reasoning]]` shows or sets the default worker model.
- `bb agents routine list <slug>` lists an agent's routines (title, schedule, state, next and last run).
- `bb agents routine update <slug> <title or id> [--brief <text> | --brief-file <path>] [--when '<json>' --label <text>] [--title] [--kind] [--where '<json>'] [--provider] [--model] [--reasoning] [--report] [--wake|--no-wake] [--computer|--no-computer] [--user-words <text>]` changes one existing routine: only the fields given; from an agent's thread `--brief-file` must be in its workspace or `$BB_THREAD_STORAGE` (≤16 KB) (pause, send list, probe and case threads stay). From the agent's own worker it needs the user's message behind the work (≤24 h) or `--user-words`; never from a routine run.
- `bb agents routine fire <slug> <title or id> [--key <k>] [--data <text>]` runs a routine now with the same checks as its clock: a paused routine, the floor (15 min; 60 min for fire-only and thread-failure routines), the daily budgets and the worker slots all refuse it with a clear error (`routine_paused`, `routine_too_soon`, `routine_budget`, `routine_busy`, `routine_blocked`, `routine_not_found`). Reusing `--key` suppresses a duplicate while that run is in history (the last 100 closed runs per agent, plus open runs). `--data` reaches routines without probes as data. For a routine with a probe, use Run in the Routines panel for a manual run or use an approved source to submit an event for classification. An agent fires one when the user asks (front desk or its direct work); refused from a routine run and work it started. Routines are made in the agent's chat; `bb agents routine add` and `routine import` add them paused, and they run only after the user turns them on.

All commands take `--json`. Do not edit files under the agents folder (`~/.bb/agents` by default) by hand while the plugin runs; edit the instructions on the Agents page (Settings).
