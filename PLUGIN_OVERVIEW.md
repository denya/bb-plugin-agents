## Why

A subject you care about for weeks (a house, money, a product, a client) grows a dozen BB threads, each with a huge context, and every new idea raises the same question: which thread do I write in? Front Desk Agents gives each topic one agent with one chat. That chat is the only place you write to about the topic; the agent does the sorting.

## What you get

- An **Agents** page in BB's navigation. Each agent owns one topic and keeps its own chat, notes and instructions.
- **Floquet**, a general assistant, ready on first install. Presets on the New agent page: **Manetes**, a developer agent that improves this plugin from your requests, and **Scout**, a researcher that answers with sources. Or describe your own agent in a sentence or two.
- Work in the background. The agent answers in a line, starts hidden worker threads and posts each result into the chat as a card with its files, tables and charts. Several requests in one message become several pieces of work; up to two run per agent at once.
- Notes: when you state a rule or preference, the agent saves it and applies it to every later message. You can edit notes on the agent's page.
- Routines: "every weekday at 9 check the inbox and tell me what needs me". Runs only read and draft; anything outward waits for your yes in the chat.
- Routing into your own threads: when a message is about a matter that already has a BB thread, the agent passes your words there, verbatim, and asks first when the thread is not clear.
- Agents can ask each other within hourly and daily limits. A request from another agent never counts as your permission.
- A `bb agents` command for listing, messaging and inspecting agents from the terminal.

## How it works

Every agent has a hidden front-desk thread that reads your message and decides: answer, start work, follow up on running work, route it, or ask one short question. Its context is rebuilt from the agent's instructions, notes and recent messages, so it stays small. Workers are ordinary BB threads with a written brief; their results return to the agent's chat. Your data stays in plain files under `~/.bb/agents`.

## Requirements and costs

- A provider in BB for the front desk and the workers. The front desk defaults to Claude Code with `claude-opus-5-5`; workers default to the first available coding provider. Any provider and model from BB's catalog can be set in the plugin settings.
- Each message and each worker is a BB thread on that provider and uses its quota.
- Workers run in permission mode `auto` by default; switch to `accept-edits` in the settings to approve each change.
- Optional and off by default: shared memory, through a memory skill line for workers or a self-hosted Hindsight server reachable over Tailscale.

## Source

https://github.com/denya/bb-plugin-agents
