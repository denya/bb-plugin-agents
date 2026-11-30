# Front Desk Agents

A front desk for your long-running agents in [BB](https://getbb.app): one chat
per topic, while background threads do the work.

![An agent's chat with a spending chart and its memory, on desktop and phone](docs/screenshots/hero.png)

A topic you care about for weeks, such as a house, money or a product, soon
has a dozen threads, and you no longer know which one to write in. Give the
topic an agent instead. You write or dictate in its chat. The agent replies in
a line and hands the work to background threads on Claude Code, Codex, Grok,
Gemini or any other provider you have in BB. Each result comes back to the
same chat as a card.

## Install

```sh
bb plugin install git:https://github.com/denya/bb-plugin-agents.git@main --yes
```

Open **Agents** in BB's sidebar. Your first agent, **Floquet**, is already
there: send it a message.

## What you can do with it

### Run a topic from one chat

Ask several things in one message. Each request becomes its own piece of
background work, and the answer arrives with tables, charts and files. The
agent keeps what you tell it as memory, and agents can ask each other.

![A travel agent's chat with a day plan and a cost chart](docs/screenshots/chat-chart.png)

### See all the work on one board

The Board icon in BB's rail shows your agents' work as a Kanban, one board
per project. «Waiting on you» says who asks what and why, and you answer on
the card; every card opens its worker thread or the agent's chat. A board can
also read a project's backlog file (Markdown, «### B-NNN title» entries).

### Let it work on a schedule

Routines are work an agent runs by itself: every Monday at 9:00, once
tomorrow, or when one of your threads fails. A run only reads and drafts; it
waits for your yes before it sends anything.

![Two routines of a budget agent, with their next and last runs](docs/screenshots/routines.png)

### Keep what matters

Star a result or a photo and find it on the agent's Starred tab. Files and
links the workers made are on the Artifacts tab. Both open from the star and
shapes buttons in the chat header, routines from the clock button beside
them; settings, memory, skills and the agent's threads are in its ⋯ menu.
To see what runs in the background right now (workers, the ones
waiting for a slot or for your answer, routines and their next run), tap the
"working" status next to the agent's name, or ⋯ → Background work (on a
phone, only ⋯).

![The Starred tab with a quote table and a photo of a boiler label](docs/screenshots/starred.png)

### Give an agent its own skills

Attach a skill folder to one agent (Settings → Skills, or `bb agents skills
<agent> add <folder>`). Its workers read that skill when a task matches;
other agents never see it. The folder stays where it is, nothing is copied.

### Use it from your phone

The same chats work at phone width, so you can dictate a task on the go.

![Three phone screens: the agent list, a trip plan with a chart, a budget answer](docs/screenshots/phone.png)

## Agents you can start from

- **Floquet**: a general assistant, created on install.
- **Manetes**: a developer agent that improves this plugin from your requests.
  It codes in a background task, runs the checks, commits locally and never
  pushes without your say-so.
- **Scout**: a researcher that answers with sources.

Or describe your own agent in a sentence or two.

![The New agent page with the three ready-made agents](docs/screenshots/presets.png)

## Good to know

- Every message and every worker is a normal BB thread, so it uses your
  provider's quota. Up to five workers run per agent at a time.
- Workers run in permission mode `auto`. Switch to `accept-edits` in the
  plugin settings to approve each change. A provider with no `auto` in BB, such
  as Antigravity, runs in `accept-edits` with its own auto mode when the model
  offers one. The plugin never uses `full`.
- Shared memory is off unless you turn it on. You can point workers to your
  own memory skill, or connect a [Hindsight](https://github.com/vectorize-io/hindsight)
  server, which works well with it. Once Hindsight is connected, each new agent
  copies its notes there; you can switch that off for any agent.
- Everything is stored as plain files in `~/.bb/agents`.

Settings, commands and files: [docs/REFERENCE.md](docs/REFERENCE.md).
The rules the plugin follows: [docs/PRINCIPLES.md](docs/PRINCIPLES.md).
A demo with made-up agents: [demo/README.md](demo/README.md).

## License

MIT. See [LICENSE](LICENSE).
