# Changelog

What changed for people who use the plugin, newest first. Releases that only changed internals are left out.

## 0.11.5 — 2026-12-30

- Added: an approval card explains in plain language what the step does and why it is asked.
- Changed: every message of yours behind a request reaches the worker whole and once, including the dialogue you replied to.
- Changed: the second check of a result reads the whole request and the whole result, or says it could not run.
- Changed: a reply between agents arrives whole.
- Changed: a wait for a model that ends by itself no longer sends a push, and rewording a decision does not push it twice.
- Changed: a routine that needs the browser brings the machine up through the Agent VM plugin and waits for it.
- Fixed: work whose result was delivered no longer shows as failed.
- Fixed: an answered approval card or question closes at once.
- Fixed: your Stop is final, also when it comes during another stop.
- Changed: this changelog now lists user-facing changes only.

## 0.11.4 — 2026-12-26

- Added: the overview lists running, waiting and failed work across all agents, with Retry and Close, plus all threads and all saved items.
- Added: a routine can send its result straight into threads you approved for it.
- Changed: a request to another agent and its reply show as one compact row that expands in place.
- Changed: when the agent's own summary carries the key facts, the worker's full report folds under it; its files and visualizations stay visible.
- Changed: answers stay in the order they arrived and link back to the question they answer.
- Changed: token usage is recorded once per turn for the agent, its workers and independent checks, on every provider.
- Fixed: unread agent turns and provider errors recover cleanly, and a plugin reload no longer lets an older copy overwrite newer state.

## 0.11.3 — 2026-12-20

- Changed: routine technical steps of an agent's own scheduled routines are approved automatically. Messages to people, money, publishing private data and destructive deletes still wait for you.

## 0.11.2 — 2026-12-19

- Fixed: workers start on their chosen model when it has quota, instead of falling back early.

## 0.11.0 — 2026-12-17

- Added: workers can use subagents, start their own hidden threads and hand a part to a stronger model, under the same limits.
- Added: work can wait for other work and then start by itself. Cancelling a request stops its work.
- Added: `bb agents tidy-threads` lists work threads that earlier versions left in BB's thread list; `--apply` hides them.
- Changed: messages between agents, notes and status lines fold into one line, «Activity · N». What waits on you and what failed never folds.
- Changed: an answer appears as soon as it is written, also while other work on your request goes on.
- Changed: commands that only read files, and a worker's deletes in its own work folder, no longer need your approval.
- Changed: labels, buttons and notices are in English; agents still answer in your language.
- Fixed: a routine run that could not start is tried again by itself, and a check that finds nothing new ends quietly.
- Fixed: finished work is no longer shown as failed when the provider reports a late error.

## 0.10.6 — 2026-12-16

- Added: an arrow jumps to an unanswered question.
- Changed: duplicate requests for the same action share one decision and run at most once.

## 0.10.5 — 2026-12-16

- Changed: long conversations render only nearby messages, and scrolling keeps your place.
- Changed: agents switch to another eligible model when credits run out and recover interrupted work.
- Fixed: drafts respect the requested language and keep quoted text and signatures.

## 0.10.4 — 2026-12-12

- Fixed: an agent keeps its tools when a built-in skill is temporarily missing on disk. `bb agents doctor` reports missing skills.

## 0.10.3 — 2026-12-12

- Changed: a more compact agent list and running-work bar on a phone.

## 0.10.2 — 2026-12-11

- Changed: task cards in the chat show a compact preview with tags, status and subtask progress, expand in place and open in the Tasks plugin.
- Fixed: a default worker model on another provider is used for coding tasks too.

## 0.10.1 — 2026-12-11

- Fixed: the chat stays in place when you paste long text on iPhone.
- Fixed: the sidebar highlights the selected agent and scrolls it into view.
- Fixed: the voice-recording stop button is visible in both themes.

## 0.10.0 — 2026-12-11

- Added: questions and approvals come as cards with buttons in the agent's chat. One tap answers; ✕ and «Later» put it off.
- Added: edit a routine's name, schedule and task in the Routines panel, on desktop and phone.
- Changed: a blocked step asks one plain question with buttons and shows the whole action.
- Changed: your message reaches the worker word for word instead of being retold.
- Changed: one work gives one result, and each message has a short header with its time, run time and a title that opens the work.
- Fixed: an agent reads a long result whole instead of answering from its first lines.

## 0.9.4 – 0.9.14 — 2026-12-04 … 2026-12-10

- Added: an agent bound to one folder with write access runs its work in that folder by default.
- Added: «Move to section» works for every thread of an agent, and a moved thread stays where you put it.
- Added: the plugin moves a task card's status itself: In Progress when work starts, In Review when a result is delivered, Done when you accept it.
- Added: agents can attach, replace and detach their own skills, and rewrite their own routines when you ask.
- Added: agent cards, About, circle settings and sidebar visibility in the agent panel. Running work shows its current activity.
- Added: sandboxed workers can use configured CLI access recipes.
- Added: the chat's model picker sets the model for workers; result cards name the model that ran.
- Changed: a technical step no longer waits for your approval. Only three things need your own yes: a message, payment or booking that reaches a person, making your private data public, and deleting your data.
- Changed: you answer a question once, in the chat of the agent you asked.
- Changed: the chat never shows a worker's commands. Each running work is one line with its name, state and run time; several fold into a stack.
- Changed: phone pushes come only for a result you asked for, a question that waits on you or a failure that matters, in the agent's own words. One event gives one push.
- Changed: when the agent answers in its own words, the worker's result card shrinks to one line. Results fold only when they are long.
- Changed: the agent list previews the latest reply meant for you.
- Changed: the front desk carries its chat context over when you move an agent to another provider.
- Fixed: scrolling up, sending or replying in a chat keeps your reading place, on iPhone too.
- Fixed: your reply to one work's card can no longer end up in another work.
- Fixed: text you read no longer carries internal ids of comments, threads or workers.

## 0.6.0 – 0.9.3 — 2026-12-03

- Added: `bb agents stats --by agent` and `--by circle` show token totals. Local metrics rotate monthly.
- Added: an agent can return an off-topic request once, with a reason, before starting work on it.
- Added: agents can open their built-in skills directly.
- Changed: a worker's brief names the matter its work belongs to.
- Changed: an authentication failure shows a sign-in link and Retry in the chat's language.

## 0.5.0 – 0.5.33 — 2026-12-02 … 2026-12-03

- Added: each agent has its own worker model next to its front-desk model (Settings → Models, or `bb agents set <slug> --worker-model`).
- Added: «Parallel workers» per agent (1–10). Work you start in your own message never waits for a free slot.
- Added: a «working now» bar above the message box lists the agent's running work with its model and time.
- Added: a per-agent access file for network hosts, folders and tools: `bb agents access <slug> list|add|remove`. An agent adds access only on your own word.
- Added: super delegates. A ★ on a trusted delegate makes its direct request count as your own message for that agent.
- Added: a task card can carry a request between agents: `bb agents ask --card KEY` posts the request as a card comment, and the result comes back on the card.
- Added: a routine can pass its result into a thread of yours once you say so in your own message.
- Added: agents can change other agents' routines on your word, and create and set up new agents when you ask.
- Added: `agents_peek` reads your own BB threads and local Claude Code or Codex sessions, read-only, with secrets masked.
- Changed: your message to an agent never waits behind background work, and reaches a running worker at once.
- Changed: an approval is needed only for what reaches a person, publishes private data or deletes for good. Technical work passes.
- Changed: your approval reaches the agent that does the work, however many agents it passes through.
- Changed: work on the same matter stays in one thread. A full thread is compacted instead of replaced.
- Changed: answers between agents and threads arrive whole, up to 30,000 characters.
- Changed: a reviewer's blocking verdict reaches the asking agent as a blocker.
- Fixed: local file and folder links in the chat open the file or folder.
- Fixed: Cmd+K opens «Switch agent» whenever the Agents page is in view; Escape no longer leaves Agents.
- Fixed: a worker's result for work you asked for updates the agent's preview line and unread dot.
- Fixed: shared memory says why a search failed.
- Fixed: a plugin reload no longer leaves the plugin degraded, and the first agent answers on a fresh BB profile.

## 0.4.0 – 0.4.8 — 2026-12-02

- Added: «Threads by agent» in the agents list: each agent's matters and bound threads, grouped by project.
- Added: «your step» cards. When work needs something only you can do, the worker does the rest and asks with one card, with Done and Snooze.
- Added: a second check of important results. Work started with `verify` is read by a second model before its result card.
- Added: `bb agents status`: what waits on you, what was done in the last 24 hours, what runs and what comes next.
- Added: emergency pause for one agent or all of them (`bb agents pause|resume`).
- Added: reorder agents by dragging, with mouse, touch or keyboard.
- Added: test agents (`bb agents set <slug> --test on`): no pushes, no shared memory, hidden from pickers.
- Added: a worker can ask another agent itself with `bb agents ask`; the answer comes back into its thread.
- Added: «Background work» shows a running worker's context size.
- Changed: a scheduled routine has the rights its agent has on your direct request. Messages to people and deleting your data still need your yes.
- Changed: a routine run reports only what is new since its last run.
- Changed: requests between agents follow one lifecycle (sent, accepted, resolved) and stop at 8 steps per matter.
- Changed: workers put a short result in the chat instead of a separate page.
- Fixed: the chat keeps your place on the «N new» line and while new messages arrive.
- Fixed: larger touch targets and a readable header on a phone.

## 0.3.0 – 0.3.3 — 2026-12-01 … 2026-12-02

- Changed: notes hold 15,000 characters per agent by default, with a per-agent limit (`--notes-limit`).
- Changed: only messages meant for you count as unread and show in the agent's preview line.
- Fixed: token-shaped secrets are masked in results and tool output.

## 0.2.1 – 0.2.98 — 2026-11-30 … 2026-12-01

- Added: a «Background work» panel beside the chat: what needs you, what runs, what is queued, and routines with their next run.
- Added: skills per agent (Settings → Skills, or `bb agents skills <agent> add <folder>`).
- Added: reply to any message, with a quote that jumps to the original.
- Added: an overview of all agents on a phone, with unread counts and what needs you.
- Added: delete and restore archived agents (`bb agents delete|deleted|restore`).
- Added: agent list order: manual or by latest message.
- Added: trusted delegates. Name other agents whose requests count as yours for technical work.
- Added: an agent's model can be on any provider BB has. A model picked in the composer stays until you clear it.
- Added: matters. Work about a lasting client, person or project keeps one thread, shown in the sidebar under the matter's name.
- Added: an agent's «Threads» tab with its matters, small tasks, archive and your bound threads.
- Added: fallback models. Work that hits a usage limit goes on on the next model of the row, or waits for the reset and continues by itself.
- Added: standing orders. Work started with `chain: true` goes on item after item by itself.
- Added: `bb agents import <file or folder>` adds agents from Markdown files.
- Added: `bb agents stats` prints local usage counts. Nothing is sent anywhere.
- Added: `bb agents handoff` passes a worker's result to another agent.
- Added: a folder bound to an agent can be marked «Write», so its workers change files there.
- Added: all agents' routines in one place in the plugin settings; new routines wait for your «Turn on».
- Added: an eye icon in BB's sidebar footer shows or hides agents' work threads.
- Added: with the Agent VM plugin installed, work and routines can use the agent's own browser.
- Changed: listed in the Marketplace as «Agents» (was «Front Desk Agents»).
- Changed: messages you send in a row are one request.
- Changed: workers answer in the language you mostly write in, do what they are sure of and ask one short question at a time.
- Changed: messages between agents fold to one line in the chat.
- Changed: a question from work another agent asked for goes to that agent, not to you. Money, messages to people and privacy still come to you.
- Changed: notes may hold addresses and health facts; such notes stay on your machine and are not copied to shared memory.
- Changed: a worker in auto mode no longer stops on a card for a command that only reads.
- Fixed: stuck or silent work is detected, retried or restarted, and the card says why it failed.
- Fixed: no message or question is left hanging when a thread fails to start or goes away.
- Fixed: a chat opens on its newest message or the «N new» line and holds its place while content loads.
- Fixed: «Waiting on you» marks clear once a question is read, answered or dismissed.

## 0.2.0 — 2026-11-30

First public release.

- Topic agents with a front desk, background workers, notes, routing into your threads and requests between agents.
- Routines: scheduled, one-time, thread-failure and command-line work per agent.
- Presets: Floquet (the first agent, created on install), Manetes (a developer agent for this plugin) and Scout (research).
- Shared memory is opt-in.
- Composer keys work as in BB's own composer.
