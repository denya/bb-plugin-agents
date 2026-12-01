## What it is

Agents for everything you do, not only for code. Give each area of your life an agent: money, family, a car sale, a product. You write or dictate in its chat. Under the hood the agent orchestrates an ensemble of BB threads on different models and brings back one answer, with tables, charts and files. You never open those threads.

It is a harness on top of your harnesses, like a matryoshka: your computer, your Claude Code and Codex threads, your skills and model rules, with agents above.

## The problem it solves

An area you work on starts as one BB thread. Soon it is ten threads with sub-threads, and you no longer know where to write. A master thread does not fix this: it starts doing the work instead of managing it, and its context keeps growing.

An agent's context stays small: who it is, its memory and its skills. So it keeps managing, like a chief of staff, and delegates the work.

## What you get

- **One chat per agent.** Ask several things at once. Each becomes its own background work, up to five at a time.
- **An ensemble of models under the hood.** Each piece of work runs on the model that fits it: your model-routing rules in BB choose, so one model writes, another draws and a third gives a second opinion. Workers run on any provider you have in BB: Claude Code, Codex, Gemini and others.
- **Routines on a schedule.** Every Monday at 9:00, once tomorrow, every four hours, or when one of your threads fails. Ask in words; the agent sets the routine up and runs it. A run that finds nothing leaves no card.
- **Identity, memory and skills for each agent.** Rules you state are kept as notes. A skill folder attached to one agent is read only by its workers.
- **Starred results, pinned files**, sections, a phone layout and a `bb agents` CLI.

## Agents that settle things between themselves

Agents ask each other; their questions do not land on you:

- A question from work that another agent asked for goes to that agent: no push and no unread message for you.
- The agent's answer goes to the same work, which continues.
- An agent that cannot answer passes the question one agent up. It also moves up after 6 hours of silence or after 3 questions about one request. Only the top agent asks you.
- Only a question about money, messages to people or privacy comes straight to you, once.
- A settled question folds to one quiet line: «question · answered by CTO».

## Unlike other plugins (by their listings)

- **Bots** and **Bots Sidebar** keep personas and their chats and do not hand work out: you run each thread. Here the agent hands the work to background threads on any provider, and you read one chat.
- **Chief**, **FirstMate Crew** and **Madmax** hand work out too, but for code: workers, reviewers and git worktrees. Here it is any topic: home, money, clients, trips.
- **Pals** has routines and autonomy levels for Git and pull-request actions. Here agents settle questions between themselves, and only what no agent answered reaches you.

## Coming soon

Instant wake-ups: agents will wake not only on a schedule, but almost at once on an event, such as a new Telegram, WhatsApp or Gmail message. The connectors will come as separate plugins; they are not in this plugin today.

## How to group agents

- **Personal:** Money, Family, Home, Car Sale, Groceries.
- **A product team:** CTO, CPO, Product Manager, Code Architect, UX Designer.

## From the author

"I built this after Grok Bot, my earlier personal-assistant setup, where each assistant had its own chat, memory and routines. I wanted everything good about it, but inside BB. I switched at once. In one day my agents created about a hundred threads, and I did not open any of them. I get about five times more done, and less gets lost."

## Costs

- Every message and every worker is a normal BB thread on your provider's quota.
- Shared memory is off unless you turn it on. Data stays in plain files under `~/.bb/agents`.

## Source

https://github.com/denya/bb-plugin-agents
