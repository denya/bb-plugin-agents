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
- `bb agents reset <slug>` clears an agent's context now; `bb agents archive <slug>` archives it.

All commands take `--json`. Do not edit files under the agents folder (`~/.bb/agents` by default) by hand while the plugin runs, except `IDENTITY.md`.
