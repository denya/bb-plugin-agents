# Agents

Agents that run your [BB](https://getbb.app) threads for you: write in one chat
per agent, and an ensemble of threads on different models does the work. Not
only for code: money, family, a car sale, a product.

**Website:** [bb-agents.denyamsk.com](https://bb-agents.denyamsk.com/?utm_source=github&utm_medium=readme)

![An agent's chat: two background results with a spending chart, and its pinned files](docs/screenshots/hero.png)

An area you work on, such as money, a car sale or a product, starts as one
thread. Soon it is ten threads with sub-threads, and you no longer know which
one to write in. Give the area an agent instead. You write or dictate in its
chat. The agent answers in a line and hands the work to background threads on
Claude Code, Codex, Gemini or any other provider you have in BB. Each result
comes back to the same chat as a card, so you do not open or manage those
threads.

The plugin is listed in the BB Marketplace as **Agents** (before 0.2.48:
Front Desk Agents). It was inspired by the author's earlier
personal-assistant setup, where each assistant had its own chat, memory and
routines.

## Install

```sh
bb plugin install git:https://github.com/denya/bb-plugin-agents.git@main --yes
```

Open **Agents** in BB's sidebar. Your first agent, **Floquet**, is already
there: send it a message.

## What you can do with it

### Run an area from one chat

Ask several things in one message. Each request becomes its own piece of
background work, and the answer arrives with tables, charts and files. The
agent keeps what you tell it as memory.

### Build a team of agents

Agents ask each other, and a question from work that one agent asked for goes
to that agent, not to you. Group them in sections: a personal one (Budget, Family,
House, Travel, Shopping) and a product team (CTO, CPO, Product Manager, Code
Architect, UX Designer). You ask the CTO; it asks the Code Architect and the
CPO, then gives you one answer. Each exchange folds to one line.

![The CTO's chat with folded exchanges with the Code Architect and the CPO](docs/screenshots/team.png)

### Let it work by itself

Routines are work an agent runs by itself: every Monday at 9:00, once
tomorrow, every four hours, or when one of your threads fails. Ask in words and
the agent sets the routine up. A run that finds nothing leaves no card.

Coming soon: instant wake-ups on an event, such as a new message in Telegram,
WhatsApp or Gmail. The connectors will come as separate plugins.

![The Car Sale agent's two routines: a daily check of listings and a Friday list of viewings](docs/screenshots/routines.png)

### Use the right model for each piece of work

Which model runs a piece of work: a model you name for it or your BB
model-routing rules, then the agent's worker model (the picker in the chat
sets it), then the default worker model. The chat shows the agent's own
front-desk model in one line; you change it in the agent's settings.

![Three results in one chat, each from a different model](docs/screenshots/models.png)

### Keep what matters

Star a result or a photo and find it on the agent's Starred tab. Files and
links the workers made are on the Artifacts tab, where you can pin them. Both
open from the star and shapes buttons in the chat header, routines from the
clock button beside them; settings, memory, skills and the agent's threads are
in its ⋯ menu. To see what runs in the background right now (workers, the ones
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

![Three phone screens: the agent list, a budget answer with a chart, the CTO's chat](docs/screenshots/phone.png)

## Agents you can start from

- **Floquet**: a general assistant, created on install.
- **Manetes**: a developer agent that improves this plugin from your requests.
  It codes in a background task, runs the checks, commits locally and never
  pushes without your say-so.
- **Scout**: a researcher that answers with sources.

Or describe your own agent in a sentence or two.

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
- An agent that does not answer says so in its chat after a few minutes, with
  Retry. If it keeps happening, run `bb agents doctor` in a terminal and send
  the report (it holds no message text, names or personal paths).

Settings, commands and files: [docs/REFERENCE.md](docs/REFERENCE.md).
The rules the plugin follows: [docs/PRINCIPLES.md](docs/PRINCIPLES.md).
A demo with made-up agents: [demo/README.md](demo/README.md).

## Dispatch replies

Dispatch status comes from the current attempt. The desk sends established facts
separately in `confirmedResult` (null when there are none). A new dispatch
never uses free-form text to establish its status. A separate direct answer
or question uses `[[answer]]` or `[[reply]]`. Old, unmarked
replies have a local fallback trained on synthetic messages. It estimates which
clauses report activity, without a network request. This is less reliable than
using the separate fields. See `scripts/train-dispatch.py` for the training
procedure and `lib/dispatchWeights.json` for the corpus fingerprint and weights.

## License

The plugin code is MIT. See [LICENSE](LICENSE).

English and Spanish reply checks run locally using the small character
n-gram model from [ELD](https://github.com/nitotm/efficient-language-detector-js)
by Nito T.M. (copyright 2023, 2025), under [Apache 2.0](docs/ELD-LICENSE.txt).

## Tests

- `bun run check` runs lint, typecheck, privacy and the full test suite once.
- `bun run test:area` lists the suites. Run one with `bun run test:probes`, `bun run test:ui`, or another listed name.
- `bun run test:changed` uses Bun's Git dependency filter. It selects affected tests from changes against HEAD. For a branch baseline, run `bun test lib --parallel --changed=origin/main`.
- `bun run test:e2e` exercises user, front-desk, worker and handoff flows through the plugin with a simulated BB SDK. `bun run test:voice-host` checks the installed BB voice-control contract when its app bundle is available.
- `bun run test:repeat` repeats the suite to investigate flaky cases. `bun run ci` runs the same full gate as GitHub Actions and pre-push, including the privacy history scan and a clean build.

Add a test to its feature suite when it proves behavior that existing tests miss. Prefer observable effects and controllable time. Consolidate overlapping cases before raising the budget in `scripts/test-budget.ts`, and record why the extra coverage is needed.
