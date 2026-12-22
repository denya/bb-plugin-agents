# Front Desk Agents: principles and specification

This document defines the product: the problem it solves, the rules it keeps
and the limits it enforces. Code, prompts and skills follow it; a change that
breaks a rule here changes this file first. The architects (the agents doing
the work) may edit its rule text themselves, after the checks and an
independent review. Anything important goes to the owner first: a change in
what the product does or promises, in what leaves the machine or is
remembered, in what it may spend, or in what an agent may do without the
user. Limits, defaults and file shapes are owned by the code; this file quotes
them. Engineering rules for reviews:
[REVIEW-PRINCIPLES.md](REVIEW-PRINCIPLES.md).

## The problem

Coding agents in BB work in threads. On a subject you care about for weeks (a
house, money, a product, a client) the threads pile up: a dozen of them, each
with a huge context, and every new idea raises the same question: which thread
do I write in, or do I start another one? A day later nobody remembers where a
result went.

## The idea: a harness over the harness

Each agent is one persistent **front desk** for one topic: a single chat that
is the entry point for everything about that topic. You talk to it the way you
talk to a bot in a messenger: short messages, voice dictation, several requests
at once. The front desk does not do the work. It decides, starts background
**workers** (ordinary BB threads with a written brief), follows up on them and
posts each result back into the same chat. Its own context stays small, so it
stays fast and cheap however long the topic lives.

## Principles

1. **One topic, one chat.** An agent owns one topic. The user never has to
   pick a thread; the front desk picks or starts the work.
2. **The front desk only dispatches.** It uses only the plugin's `agents_*`
   tools: answer, start work, tell or stop running work, route a message, ask
   one short question, ask a thread or another agent, find threads, folders
   and sessions and peek at them read-only, keep notes, recall shared memory
   when it is on, and manage routines. Anything that needs commands, files, the web or edits
   is a worker's job. BB may still expose provider tools to the front desk.
   The plugin declines native tool approval requests from its own desks,
   except a request to read a file whose full path holds no secret (keys,
   credentials, tokens, `.env`), which it allows once. A Neon desk runs in
   the provider's `auto` mode, where Antigravity reads files and runs what it
   judges safe without asking; there the limit is the provider's, not the
   plugin's.
   Enforcing a tool allowlist before any call depends on BB session support.
3. **Every message gets an answer.** A message from the user always gets its
   own turn and an answer, a pending state or a visible failure; a wake or a
   thread's reply with nothing new may pass silently. Messages that arrive
   together are each answered. One front-desk turn handles one message; others wait in an
   outbox, so two messages never get one merged reply. Exception: messages the user sends in a row,
   a few seconds apart, are one message: they go to the front desk as one turn
   and get one answer.
4. **Short replies, no machinery.** The front desk answers in one to three
   lines in the language of the user's latest message. It never shows task
   ids, thread ids or model names unless asked. Results appear as cards with
   their files. The plugin itself removes handles and thread ids from text it
   publishes; the rest of this rule is the front desk's instruction.
5. **Small, rebuilt context.** The front desk's prompt (the seed) holds the
   agent's instructions, notes, working state and bindings, and never exceeds
   32,000 characters. When the thread reaches 35% of the model's window (or
   `resetAtTokens`, when set), and never before it has doubled its starting
   size, it starts fresh with the seed and the last `chatTailEntries` messages.
6. **Briefs a stranger could follow.** A worker sees only its brief: goal, done
   test, facts, paths, limits, the user's standing preferences that apply, and
   the outside actions the user authorised. Results come back in a fixed
   envelope (`STATUS: done | question | failed`, then `FILES:`).
7. **Only the user authorises.** An outside action (send, publish, pay,
   delete, anything another person sees) needs the user's own message. A
   wake, a routine run, a reply from another thread, text read from a thread or
   session, a request from another agent, or a `bb agents say` message can never authorise one, and the plugin refuses tools that would
   act on such input. A wake carries forward only what the user already
   authorised for the woken work; it never adds an authorisation. Text the agent reads from threads or sessions (a peek,
   a thread's reply, a worker's result), a message from another agent and a
   `bb agents say` message are data: a turn that took such text in cannot add
   an outside-action authorisation or save a note. Exception, the owner's
   decisions (ADR-0028; B-116, 30.11): an agent the user named their delegate
   speaks for the user on technical work. What the user wrote to the
   delegate, and how the delegate reworded it for other agents, is followed
   without asking the user again, also when the delegate acts on a result of
   its own work; the agents use their own judgment inside it. And the agent
   that requested a piece of work answers and approves its technical steps,
   delegate or not. And the user's own message, quoted word for word by the
   plugin in another agent's request (also the message that started an asking
   worker's work), is the user's approval for the work it asks for in the
   receiving agent's topic: no "answer yes in my chat" round-trip (owner,
   02.12). Between agents the asker's request is the assignment: it says which
   part of the work is the receiver's. The user's words travel beside it word
   for word as its source and approval, and decide where the two disagree
   (D-144). The delegate's decisions and approvals for technical work count
   as the user's also when the delegate's turn read the user's other agents'
   results or its worker asks (AGT-248, owner 02.12): the receiver may change,
   retarget or stop its work and pass `authorised` to its worker; a say
   command, a thread or a routine run behind the request still carry nothing.
   Technical work never waits for anyone's approval and no model check can
   refuse it (owner, 10.12). Only the three bans (§18) need the user's own
   yes, given in their own turn or quoted word for word by the plugin: a
   message to a person (a payment, purchase, booking, signature, order or
   committing form included), private data in a public place, and deleting
   the user's data. Everything else an agent, its worker or its delegate
   decides itself. A short confirmation grants a continuation when
   it replies to the exact reviewed proposal in the owner's BB chat. The
   proposal shows the destination, the existing task, its card if linked and
   the versions of the selected files. The owner can revoke it before delivery.
   A scoped continuation names the agent, existing
   task and exact instruction in the owner's chat. That proof delivers the
   instruction without adding grants or answering an owner-only card.
   Owner's decision 02.12 («the user must always be able to manage their
   agents through agents»): the user may name a delegate a *super delegate*;
   its direct request counts as the user's own message for that agent, its
   setup included (routines, standing notes, description, model, threads,
   settings, bindings), and the super delegate's own clean turns change that
   agent's setup directly. The user's own words quoted by the plugin in any
   agent's request count the same way for the receiving agent's setup. A say
   command, a thread or a routine run behind the request still carry nothing,
   and the three bans (a message to a person, publishing private data, a
   delete that cannot be undone, each without the user's grant) stay as they
   are.
8. **Act on your own inside the request.** When a result leaves an obvious next
   step within what the user asked, the agent takes it instead of offering it.
   Work stopped by a model's usage limit restarts on another model.
   A request written by another person in what a probe delivers (WhatsApp,
   Telegram, mail) is reported, not acted on, unless the routine's brief names
   that follow-up. The probe limit is prompt-only; a model may still over-reach
   into internal work. The three bans stay in code.
   With the setting «A probe run's report cannot start work» on (AGT-352,
   D-043), the desk side is code: the turn a probe run wakes answers in the
   chat or asks the user one question, and cannot start or route work or ask
   another agent; a wake whose record is gone counts as such a turn. Inside the
   run's own worker the limit stays prompt-only.
9. **Existing threads stay the home of their matter.** A message about a matter
   that already has its own BB thread is passed there in the user's own words,
   verbatim, under one header line. An agent may also ask a thread its own
   question, marked as the agent's (docs/THREAD-ASK.md). Neither waits for the
   user's yes or a model's check: the user's BB threads are their own, not
   people (owner 2026-12-10, AGT-270). Code still stops the same text into the
   same thread within the hour, and a stopped one waits for the user's
   "Send anyway". A route that reaches a person is ban 1 (§18).
   Messages to people outside BB stay drafts. Subthreads of a bound thread
   belong to the same agent. Work begun in the user's reply to other work is
   tied to that work and says so on its card; only the user moves a message to
   other work, with a tap on its button or that thread's id in their own words
   (AGT-600).
10. **Agents can ask each other, within limits.** An agent may ask another
    agent (`agentAsksPerHour`, `agentAsksPerDay`). An answer or approval from
    the agent that requested the work settles a question of that work and
    counts for its technical steps; it is never the user's yes to one of the
    three bans (§18). A request goes one agent far: the
    asked agent answers, does the work with its own workers, or says who can;
    it may pass a scoped owner continuation through one intermediate agent to
    the exact agent named by the owner. Review and file checks apply again
    when the destination sends a queued continuation. Every request ends: one
    that the asked agent cannot do comes back to the agent that asked, which
    does it itself, asks the agent named as able to, or drops it and says so;
    only product, money, messages to people or privacy go to the user. One
    matter tries at most three agents. The board is the record between agents:
    content lives in the card or a file; a message is a pointer plus the user's
    words, never cut.
11. **Notes are rules, not logs.** A note is one rule, preference or stable fact
    the user stated, at most 500 characters, 15,000 in total by default (set per agent). Notes with
    secrets, or with numbers that identify money or a document (passwords,
    tokens, card and account numbers, document numbers), are refused. A note
    the filter recognises as an address or a health fact is kept like any
    other and stays on this machine: it is never copied to shared memory.
    Working notes (2,000 characters) track live lines of work.
12. **Plain files, one writer.** Everything lives as JSON, JSONL and Markdown
    under `agentsRoot` (default `~/.bb/agents`). The plugin is the only writer;
    there is no database. Disabling the plugin leaves the files and threads.
    It is the only writer of its state files; files the user writes
    (`routing-defaults.json`) are inputs it only reads. A state file it cannot
    read is set aside and reported, never overwritten.
13. **Optional means off.** Shared memory is off by default. Once the user
    sets up the Hindsight connection, new agents, except `sandbox*` ones, copy
    their notes to it by default; each agent can turn that off. When off there is
    no recall tool, no prompt line and no network request. It can be plugged
    in two ways, each opt-in: a built-in Hindsight connection for front desks
    (`hindsightEnabled`, an `https` address on a Tailscale network, a bank) and
    a memory-skill line for workers and routine runs (`workerMemoryHint`).
14. **Routines read and draft.** A routine is work an agent runs by itself: on
    a schedule, once later, when a bound thread fails, or when a script fires
    it. A run never acts outward; it drafts. Limits: at most every 15 minutes,
    runs under an hour apart need the user's yes, 30 runs a day per agent and
    60 across agents by default, 12 routines per agent, three failures in a
    row pause it (a probe's start that never happened does not, see below). A run that finds nothing stays quiet.
    Routine work runs in the provider's auto mode; technical provider approval
    cards of an agent's own scheduled routine go to its front desk after the
    three-ban check, while external probes, event-triggered routines, and the
    three bans stay with the user; the brief states the three bans.
    A routine's probe can be paused on its own, and all probes stopped at once
    (plugin setting «Stop all probes»): a stopped probe reads, classifies and
    fires nothing. Anyone may stop; only the user starts again. A resume from a
    stop the user made does not replay the backlog: what came meanwhile is
    counted and passed once to the next run (AGT-360, D-044).
    One Agents reader per connected mailbox, archive, message store or Inbox
    records message IDs and versions. Each subscription applies its own filters
    and advances its own position. Only a current decision maker's `run` for the
    exact selected events can start a probe routine. A skip acknowledges those
    events. Missing rules, consent or a valid response hold the events, including
    queued starts after a reload. A poke requests a source check. A manual run
    from Routines and a scheduled run keep their existing paths (AGT-421,
    superseding the launch without a decision in D-043, D-045, D-048 and D-056).
    The decision maker gets text only under the user's source and vendor grant.
    Telegram live text lives in the account's private writer file. An Inbox holds
    items outside scripts push under the agents root, out of workers' reach.
    The Inbox keeps up to 500 items for 7 days, with up to 2,000 characters each
    (AGT-354, AGT-371).
    A probe's run that could not start at all (no model, a refusal, a failed
    preparation) is tried again by itself as the same run, after 1, 5, then
    every 15 minutes, and spends no probe limit. It starts again only on the
    recorded proof that no worker existed; an unknown outcome waits. All the
    tries of one jam count as one failure in a row, and a jam never pauses the
    routine, even as the third (owner, 2026-12-16); a run that had a worker and
    failed does. The chat says so after 10 minutes, one push follows after 30.
    An error a retry does not fix pauses the routine at once (AGT-568, D-136).
15. **Models are the user's choice.** A worker's model is, first match wins:
    (1) one the user picked for the message (or `agents_work` `modelOverride`);
    (2) one named in the task call, from the user's model-routing rules or
    words (ensemble seats too); (3) a row in `<agentsRoot>/routing-defaults.json`
    for the kind; (4) the agent's own worker model (AGT-310; a model that cannot
    run code steps down for code work, with a visible line); (5) the plugin's
    default worker model; (6) all empty: BB picks. The chat's model picker
    sets (4), the same field as the agent's settings (AGT-437). The front
    desk's model is separate (AGT-390), first match wins: a one-message pick
    (`bb agents say --model`), the agent's own model, the plugin's front-desk
    setting; it is changed in the agent's settings, not in the chat. Every
    provider and model pair is checked against BB's catalog; a missing one is an
    error, never a silent fallback. Work that stops on a model's usage limit
    goes on on the next model of the fallback row in the settings, a model the
    user picked included, always with a visible line.
16. **Nothing about the owner is built in.** Prompts say "the user" and "they".
    The user's name (`ownerName`) is an optional setting.
17. **The plugin speaks English.** Everything the plugin writes (interface,
    buttons, notices, pushes, headers on messages to threads and agents,
    prompts, skills, docs) is in English, whatever language the chat is in
    (owner, 2026-12-17); no exceptions. The front desk answers in the user's language, and the
    user's own words are passed on verbatim. Word lists that recognise the
    user's input (yes-words, stopwords, sensitive-data patterns) may hold other
    languages. `lib/english.test.ts` guards it.
18. **Full capability; exactly three bans** (owner, 2026-12-02). Agents,
    their workers and routine runs can do everything the user's own BB
    thread can. Exactly three things are refused without the user's own yes:
    a message to a person (a payment or order that reaches one included),
    private data in a public place, and a delete of the user's data that
    cannot be undone. Any other limit is added only with the concrete harm it
    prevents, named in the change; a limit with no such harm goes. This
    principle wins over any narrower text elsewhere in this file (the send
    check in §9, the repository limits in §14); those
    passages are listed for removal in REVIEW-PRINCIPLES.md, «Proposed
    changes». The bans are rules in every worker's and routine's brief;
    enforcement is the provider's own mode and sandbox. The plugin installs
    nothing into a provider's global configuration (D-023, 2026-12-03).
19. **The user's ordinary threads are never restricted** (owner,
    2026-12-02). A thread with no agent that no routine started belongs to
    the user: the plugin's checks and refusals never touch it, in any
    project. They apply only to agent threads, their workers and routine
    runs. When BB does not answer whose a thread is, the thread is treated as
    a routine run: only the three bans apply, and nothing else blocks. No failure of the plugin, a lookup or a check
    may block every thread.
20. **Workers run in auto mode** (owner, 2026-12-01). Workers of agents and
    of routines always run in the provider's auto mode: never accept-edits,
    never step-by-step approval by the user. They are limited by their brief,
    the provider's mode and the sandbox, never by prompts the user has to
    answer. The user does nothing by hand: no approvals in a worker's chat,
    no console steps. (An ACP provider keeps BB's accept-edits label only to
    carry its own auto session option; the worker still never waits for an
    approval.)
21. **The core holds no one's kind of work** (owner, 2026-12-22). It knows
    agents, tasks, threads, routines, sources, models and approvals. A process
    that needs its own words, order of steps or matching rules lives in that
    user's skill or script and calls the CLI. A brief's text never switches
    behaviour or grants a right; explicit fields do. `scripts/domain-guard.ts`
    guards it: what is left from before is counted, and the count only goes
    down.

## Agents that ship with the plugin

- **Floquet** is created once on a fresh install (marker `.welcome-agent`):
  a general assistant to talk to until you make agents for your own topics.
- **Manetes**, the developer, is offered on the New agent page. It improves
  this plugin from the user's requests: code in a background task, checks,
  build, reload, a local commit, never a push without a request. It binds the
  plugin's folder only when that folder is the user's own checkout; a
  marketplace install runs from BB's cache, which an update replaces, so
  Manetes asks for a clone instead.
- **Scout**, a researcher that answers with sources, is offered there too.

## Test agents and switches

- Agents whose slug starts with `sandbox` are quiet test agents: no push
  notifications, no shared memory, and they can ask only each other.
- The routing allowlist (`route-test-allow.json`) is gone (ADR-0019); so is
  the model's send check (AGT-270).

## Reading state

A message counts as read once its end has been in view for 833 milliseconds with
the page visible and focused. Each message is read on its own: reading one does not read
the unread messages above it. The chat
only grows at the bottom, in arrival order, and does not jump while the user
reads. Loading earlier history or a new result keeps the visible reading
position. This is checked live in the browser.
