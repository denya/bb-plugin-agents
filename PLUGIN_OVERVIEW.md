## What you get

- An **Agents** page in BB's navigation. Each agent owns one topic and keeps its own chat, notes and instructions.
- **Mochi**, a general assistant, ready on first install. Two presets on the New agent page: **Forge**, a BB plugin expert, and **Scout**, a researcher that answers with sources. Or describe your own agent in a sentence or two.
- Work in the background. The agent answers in a line, starts hidden worker threads and posts each result into the chat as a card with its files. Up to two workers run per agent at once.
- Notes the agent keeps: when you state a rule or preference, it is saved as a note and applies to every later message. You can edit notes on the agent's page.
- Routing into your own threads: when a message is about a matter that already has a BB thread, the agent passes your words there, verbatim, and asks you first when the thread is not clear.
- Agents can ask each other within hourly and daily limits. A request from another agent never counts as your permission for an outside action.
- A `bb agents` command for listing, messaging and inspecting agents from the terminal.

## How it works

Every agent has a hidden front-desk thread that reads your message and decides: answer, start work, follow up on running work, or ask one short question. Workers are ordinary BB threads with a written brief; their results return to the agent's chat. Your data stays in plain files under `~/.bb/agents`.

## Requirements and costs

- A provider in BB for the front desk and the workers. The defaults are Claude Code with `claude-opus-5-5`; you can set any provider and model from BB's catalog in the plugin settings.
- Each message and each worker is a BB thread on that provider and uses its quota.
- Workers run in permission mode `auto` by default; switch to `accept-edits` in the settings to approve each change.
- Optional and off by default: shared memory on a self-hosted Hindsight server reachable over Tailscale.
