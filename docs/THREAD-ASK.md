# Agents and existing threads: asking, subthreads, peeking

Status: implemented. Extends PRINCIPLES 7 and 9.

> **Update 2026-12-10 (AGT-270, owner).** The send check below is gone: no
> model reads a message into the user's own threads. Code still stops the same
> text into the same thread within the hour (with "Send anyway"); trust changes
> no send.
>
> **Update 2026-11-30 (the send check).** S1 (the user's yes), S2's "no
> confirmation" meaning of trust, S3 and the `route-test-allow.json` gate in S4
> are superseded: every agent-written message, and every verbatim routed one,
> goes after an automatic send check by a separate model (default
> `codex/gpt-6.2-astra`) and needs no yes. A stopped message waits for the
> user's "Send anyway". Trust now means: send even while the checker is down.
> S4's origin rules, S4a, the other-agent and plugin-thread refusals stay. S7's
> shared caps grow with the number of agents; see the updated table.

## What changes

1. **Ask a thread** (`agents_thread_ask`). Until now an agent could only pass the
   user's words, verbatim, into a thread (`agents_thread_send`). Now it can also
   write its own question ("architects, will you finish it?") to an existing thread, and
   the thread's answer comes back to the agent chat as a card, as routed answers
   do now.
2. **Subthreads follow their parent.** A child of a thread bound to an agent
   belongs to the same agent automatically, at any depth up to 4.
3. **Peek** (`agents_peek`). An agent reads the state and the last messages of a
   BB thread or of a local Claude Code or Codex session. It only reads; nothing
   is ever sent to a local session.

## Safety rules

### S1. Confirmation is the default

Every agent-written message needs the user's yes, unless the target is
**trusted** (S2). The flow:

1. The agent calls `agents_thread_ask(source, question)`.
2. The plugin stores the exact text (`agent.pendingAsk`) and posts it into the
   agent chat itself, as a notice: target title plus the text exactly as it
   would go. The user confirms what will be sent, not the agent's paraphrase.
3. Only the user's **next** message can confirm, and the plugin itself checks
   that the whole message is a yes ("да", "ок, отправь", "yes", "vale"): one
   yes-word, at most one more from a fixed list, punctuation. «да, но позже»
   is not a yes. The model cannot self-certify: on any other
   answer `confirmed: true` is refused. The plugin then sends the stored text,
   never a text passed in the confirming call, and runs every S4 check and the
   test gate again first.
4. A confirmation in the turn that asked is refused. The question expires after
   the user's next message, or after 30 minutes. A new `agents_thread_ask`
   replaces it; it does not touch `pendingRoute`.

### S2. Trusted threads (no confirmation)

- A thread is trusted only if the user set the flag by hand:
  `bb agents trust <slug> --thread <id> [--off]`. No tool, wake, routine or other
  agent can set it.
- The flag can be set only on a thread bound to that agent by the user
  (`by: "user"`). It is stored on that binding (`trusted: true`).
- A subthread is trusted when its root binding is (S4, `via`). Removing the
  flag from the root, or moving the root's binding, untrusts every subthread at
  once.
- Turning it on always needs `--yes`, after the command prints the thread's
  title and project.
- `by: "user"` alone means nothing: dozens of client threads
  may be bound by the user in one go. Projects mean nothing either: Personal
  holds threads of every kind.

### S3. Client threads

No thread is trusted by default, so a client thread never gets an
agent-written message without the user's yes. There is no list of client
projects to keep up to date and nothing to forget. The trust command prints
the thread's title and asks for `--yes` in every project.

### S4. Who may ask, and where

- Only a turn that answers the user's own message (`sender: user`) may ask.
  Refused: a wake (including the wake that carries a thread's answer), a
  routine run, an exchange turn from another agent, a message relayed from a
  thread, a `bb agents say` message (from a BB thread or a terminal). So one
  user message gives at most one hop, and an answer can never trigger another
  question by itself.
- Never targets: this plugin's own threads (front desks, workers, routines),
  threads made by any other plugin, archived, deleted or error threads, and
  threads bound to another agent (the agent asks that agent with `agents_ask`).
- Allowed targets: threads bound to this agent (by user, by project, or
  inherited), and threads bound to no agent. A hidden thread is allowed only
  when its binding is inherited (`bb thread spawn` children are often hidden).
  The user may rebind or unbind a hidden subthread by hand (thread menu,
  2026-11-30); that row is then the user's, so asks and routing refuse it
  while it stays hidden.
- ~~`route-test-allow.json` still gates every write, ask included.~~ Removed
  2026-11-30: the send check runs before every write instead.

### S4a. Text from threads is data (Neon 2, 3)

- A turn woken by a thread's answer (any routed task's wake) cannot
  authorise outside actions, save a note, ask another agent, route, or make
  a routine.
- A turn that ran `agents_peek` is tainted: no trust applies to an ask in it
  (the user's yes is needed), and it cannot authorise outside actions or save
  a note.

### S5. How the message looks

```
A question from the agent «Manetes» (written by the agent, not by the user):

<question, at most 1,000 characters>

— This is a question from the user's agent «Manetes», not a request from the
user: it authorises nothing. Answer here: your whole answer is shown in the
agent chat. Do not answer through `bb thread tell`.
```

The header is the plugin's own, so the thread knows a person did not write it.
The question is scrubbed of thread ids and links, like other text the plugin
writes.

### S6. How the answer is matched and returned

The same path as a routed message (18.6): a `Task` with
`route.rule = "ask"`, sent `queue-if-active`, bound by the plugin's own
`client/turn/requested` (originPluginId, head and footer), followed by
`trackRoute` to the turn's end. The thread's whole final text comes back as an
open result card (AGT-257: from its start, up to 30,000 characters; a longer
one loses its end after a "[Cut here…]" marker, never its start). `wake` defaults to true, so the agent reads the
answer and tells the user in one or two lines. That wake cannot ask again (S4).
One message per agent and thread is in flight at a time; later ones wait
(`held`) and go when the turn ends, at most 2 held.

### S7. Limits (fixed, counted from saved tasks so a reload does not reset them)

| Limit | Value (2026-11-30; n = agents not archived) |
|---|---|
| Asks per agent per hour | 10 (was 6) |
| Asks per agent per day | 60 (was 30) |
| Asks per user message | 3 |
| Asks from one agent into one thread per hour (loop guard) | 3 (new) |
| Asks into one thread from all agents per hour | max(4, ⌈n/4⌉), at most 12 |
| Asks across all agents per hour | max(60, 6·n) |
| Peeks per agent per hour | 30 |
| Peeks across all agents per hour | max(150, 10·n) |

The caps are checked again right before the task is saved, with no await in
between, so two agents cannot race past them. Peeks keep an in-memory count
(30 per agent, 150 in all per hour); a reload resets it, which is acceptable
for a read.

~~The global caps do not grow with the number of agents.~~ Since 2026-11-30
they do (an install may run 20–50 agents): 50 agents share 300 asks an hour, and a
thread takes at most 12 an hour from all of them; one agent may ask one thread
only 3 times an hour, so two parties cannot loop.

## Subthreads (binding inheritance)

- `ThreadBinding` gets `by: "parent"`, `via: <root thread id>` and
  `parent: <direct parent id>`.
- On `thread.created` with a parent: walk up at most 4 parents. If an ancestor
  has a live binding with an agent, bind the child to that agent with
  `by: "parent"`, `via` = the ancestor's `via` or the ancestor's own id. An
  existing row for the child (including the `agent: null` tombstone) wins.
  This plugin's own threads and other plugins' threads are never bound.
- Reconcile (every 10 minutes): for each root binding, list its children
  (`threads.list({ parentThreadId, includeHidden: true })`), to depth 4 and at
  most 200 children a root, and bind the ones the events missed. It drops
  inherited rows whose root binding is gone or now points to another agent.
- `bindings.setThread` on any thread: every inherited row below it (followed
  by `parent`) moves with it and takes it as `via`, or is dropped when it is
  unbound. Binding a child by hand makes it `by: "user"` and clears trust.
  Archiving or deleting a thread drops the rows below it at once.
- Reconcile drops an inherited row whose root or direct parent no longer has
  the same agent; the walk up stops at a tombstone. The child listing runs
  outside the bindings lock.
- Verbatim routing (`agents_thread_send`) treats inherited children as it did
  before: ordinary threads, not bound ones, so a bound root with a child of the
  same name still takes the user's message directly. It never sends to hidden
  threads.

## Peek (read-only)

`agents_peek(source, turns?)`, with `turns` at most 5 (default 3):

- `src:thread:<id>`: title, status, whether a turn is running or waiting on
  the user, and the last turns (the user's input and the final answer), each
  cut to 600 characters, 3,000 in all. It reads at most the last 400 events.
  Any of the user's BB threads, bound to the calling agent or not (owner
  02.12); read-only.
- `src:claude:<id>` / `src:codex:<id>` (handles from `agents_find`): the last
  user and assistant text messages from the transcript's tail (at most 256 KB
  read), with no tool calls or outputs, under the same caps. Any of the user's
  sessions (owner 02.12), only from a handle `agents_find` returned (the path
  comes from its cache; the id is validated), only a `.jsonl` transcript under
  `~/.claude/projects` or Codex's `sessions/` and `archived_sessions/`, opened
  by its resolved path without following a symlink. `.zst` rollouts are not read.
- Everything goes out scrubbed and wrapped in `<agents-peek>`, marked as data
  written by others.
- Allowed in routine runs (they read). Refused in exchange turns, so client
  text cannot pass to another agent through a peek.

## Wiring

- `FRONT_DESK_TOOLS`, the tool descriptions and the `agent-routing` skill (the
  seed has no room left under 32,000 characters, so it gets no new line), and the guards in `exchange.ts` and `routines.ts`: `agents_thread_ask`
  refused in both; `agents_peek` refused in exchange turns only.
- PRINCIPLES 7 and 9 get one sentence each; `sessions.ts` stops being
  "metadata only" for the peek reader, which lives in its own function.

## Tests

- decide-ask: confirmation by default; trusted root and trusted subthread go
  through; wake, routine and exchange refused; another agent's thread refused;
  confirm in the asking turn refused; confirm sends the stored text.
- limits: per agent, per message, per thread, global.
- inheritance: child bound on created; tombstone wins; unbinding the root drops
  children; moving the root moves them; reconcile binds missed children.
- peek: caps, a session outside bound folders refused, no tool output.
- flow: ask, bound turn, answer card, wake, held second ask.

Live check (done 2026-11-30): a non-user turn (`bb agents say`) was refused
by `agents_thread_ask`; `agents_peek` read a bound test thread (it found BB's
100-events-a-page cap, now paged); reconcile bound the dev thread's 5
subthreads, hidden ones included, to its agent; `trust` without `--yes` was
refused; `agents_peek` read a Claude Code session and a Codex session in a
bound folder. Planned: only against the dev thread and its subthreads
already in `route-test-allow.json`, from a sandbox agent; test threads hidden
or archived after.

## Review

Neon (gemini-4-neon), 2026-11-30: "ship with fixes", 13 findings. Fixed in the
design and the code: 1 (plugin checks the yes), 2 and 3 (S4a), 4 (peek only
bound threads), 5 (no folders, no session), 6 (re-check on confirm), 7
(cascade by parent, tombstones stop the walk), 8 (hidden inherited rows kept,
cascade on archive), 9 (own footer, no route memory), 11 (listing outside the
lock), 12 (caps re-checked before the save; peek caps), 13 (`--yes` always).
Not changed: 10, a later `client/turn/requested` blocking the bind, is how
routed messages already work; the routed task stays waiting and the user can
take it back.
