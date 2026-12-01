## What it is

Agents for everything you do, not only for code. Give each area of your life an agent: money, family, a car sale, a product. You write or dictate in its chat. Under the hood the agent orchestrates an ensemble of BB threads on different models and brings back one answer, with tables, charts and files. You never open those threads.

It is a harness on top of the harnesses you already have, like a matryoshka: your computer, your Claude Code and Codex threads, your skills and model rules, with agents above them.

## The problem it solves

An area you work on starts as one BB thread. Soon it is ten threads with sub-threads, and you no longer know where to write. A master thread does not fix this: it starts doing the work instead of managing it, and its context grows with every message.

An agent's context stays small: who it is, its memory and its skills. So it keeps managing, like a chief of staff, and delegates the work.

## What you get

- **One chat per agent.** Ask several things at once. Each becomes its own background work, up to five at a time.
- **An ensemble of models under the hood.** Each piece of work runs on the model that fits it: your model-routing rules in BB choose, so one model writes, another draws and a third gives a second opinion. Workers run on any provider you have in BB: Claude Code, Codex, Gemini and others.
- **Routines on a schedule.** Every Monday at 9:00, once tomorrow, every four hours, or when one of your threads fails. Ask in words and the agent sets the routine up and runs it by itself. A run that finds nothing leaves no card.
- **Identity, memory and skills for each agent.** Rules you state are kept as notes. A skill folder attached to one agent is read only by its workers.
- **Starred results and pinned files**, sections, a phone layout, and `bb agents` in the terminal.

## Agents that settle things between themselves

Agents ask each other, and their questions do not land on you:

- A question from work that another agent asked for goes to that agent: no push and no unread message for you.
- The agent's answer goes to the same work, which continues.
- An agent that cannot answer passes the question one agent up. It also moves up after 6 hours of silence or after 3 questions about one request. Only the top agent asks you.
- Only a question about money, messages to people or privacy comes straight to you, once.
- A settled question folds to one quiet line: «question · answered by CTO». So does every exchange between agents.

## Unlike a bot or persona plugin

A bot or persona plugin gives a thread a name, instructions and a model, and you still open and manage every thread. A crew plugin runs a coding team in git worktrees. Here you write to the agent, never to its threads; the work can be about anything, with or without a repository; and agents keep working on a schedule while you are away.

## Coming soon

Instant wake-ups: agents will wake not only on a schedule, but almost at once on an event, such as a new Telegram, WhatsApp or Gmail message. The connectors will come as separate plugins; they are not in this plugin today.

## How to group agents

- **A personal section:** Money, Family, Home, Car Sale, Groceries.
- **A product team:** CTO, CPO, Product Manager, Code Architect, UX Designer. Ask the CTO; it asks the others and gives one answer.

## From the author

"I built this after Grok Bot, my earlier personal-assistant setup, where each assistant had its own chat, memory and routines. I wanted everything good about it, but inside BB, with my own threads and model rules. I switched at once. In one day my agents created about a hundred threads, and I did not open any of them. I get about five times more done, and less gets lost."

## Costs

- Every message and every worker is a normal BB thread on your provider's quota.
- Shared memory is off unless you turn it on. Data stays in plain files under `~/.bb/agents`.

## Source

https://github.com/denya/bb-plugin-agents
