---
name: agents
description: Talk to the user's agents or inspect them with the `bb agents` CLI.
---

# Agents

Agents are long-running topic assistants on the Agents page. `bb agents list` shows them.

- `bb agents say <slug> "<text>"` sends a message to an agent; it is marked as coming from you, not from the user, and cannot authorise outside actions. Use it only when the user asked you to.
- `bb agents tasks <slug>` shows what an agent is working on.
- `bb agents show <slug>` shows the agent and its recent conversation.
- `bb agents doctor` checks and repairs task state.
- `bb agents create <name> --role "<text>" [--project <id>]… [--path <dir>]…` creates an agent (folder only; its first message starts it).
- `bb agents create --preset <companion|plugin-expert|researcher> [<name>]` creates a ready-made agent (Mochi, Forge, Scout).
- `bb agents reset <slug>` clears an agent's context now; `bb agents archive <slug>` archives it.
- `bb agents say <slug> "<text>" --model <id> [--provider <id>] [--reasoning <level>]` sends with a model chosen for that one message.
- `bb agents sections [add <name> | rename <name> <new> | rm <name> | order <name>…]` lists or changes the sections of the list.
- `bb agents set <slug> [--section <name> | --no-section] [--model <id>|default] [--reasoning <level>] [--emoji <e>] [--tags a,b] [--sync on|off]` changes an agent.
- `bb agents avatar <slug> (--file <png|jpg|webp> | --clear)` sets or removes its picture.
- `bb agents notes <slug> [add <text> | rm <number>]`, `bb agents files <slug> [--pinned]`, `bb agents starred <slug>` show what it remembers, its files and the starred messages.
- `bb agents routes <slug> [rm <number>]` shows the threads of the user's it writes to.
- `bb agents memory [--flush]` shows the shared-memory status.

All commands take `--json`. Do not edit files under the agents folder (`~/.bb/agents` by default) by hand while the plugin runs; edit the instructions on the Agents page (Settings).
