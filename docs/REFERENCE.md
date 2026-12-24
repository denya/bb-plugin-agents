# Reference

Settings, files and commands of the Agents plugin. The rules the plugin keeps are in [PRINCIPLES.md](PRINCIPLES.md).

## Requirements and costs

- BB `>= 0.50.1`.
- A provider in BB for the front desk and the workers. The front desk defaults
  to Claude Code with `claude-opus-5-5`; workers default to the first available
  coding provider. Change either in the plugin settings; each provider and
  model pair is checked against BB's catalog.
- Every message and every worker is an ordinary BB thread on that provider and
  counts against its quota. At most `maxWorkers` (1, up to 10) workers run per agent; at most 3 tasks wait in its queue, and the same work is not queued twice.
- Workers run in permission mode `auto` by default (`workerPermissionMode`);
  set `accept-edits` to approve each change. A provider with no `auto` in BB
  (Antigravity, Grok, Cursor) runs in `accept-edits`; when the model lists its
  own mode option, the spawn sets it to the wanted mode (Antigravity: `auto`).
  `full` is never used.

## Disable or remove

- Disable: `bb plugin disable agents`. The page, tools, skills and
  instructions go away; threads stay as hidden BB threads and the files under
  `~/.bb/agents` stay. Results that arrive while it is off are published once
  it is enabled again.
- Remove: `bb plugin remove agents`. `~/.bb/agents` stays until you delete it.

## Where things live

```
~/.bb/agents/sections.json  bindings.json  .welcome-agent
~/.bb/agents/<slug>/
  agent.json  tasks.json  chat.jsonl  IDENTITY.md  STATE.md  log/YYYY-MM.md
  notes.json  routes.json  artifacts.json  starred.json  routines.json  vis/  kept/  avatar.*
```

Plain files with one writer (the plugin), no database. Edit an agent's
instructions on its page (Agent tab → Settings); a save reaches the agent
before its next message.

An agent changes its own `IDENTITY.md` itself with `agents_self_update` (AGT-263),
only on the user's own message in its chat, with nothing else's text read in that
turn. Only its own file; the same words from another agent (a quote of the user
included, a delegate's too), a worker, a routine run, a wake, `bb agents say` or
another thread never count. Edits are exact `old → new` replacements or a whole new text; the
agent gets the diff, `log/YYYY-MM.md` gets a line and `log/identity-<time>.md`
keeps the previous text. Workers still cannot write the agents folder.
Owner 02.12: the user's own words quoted by the plugin in another agent's
request, and a super delegate's request, count as the user's message here too
(see Delegates → Super delegates).

## Settings (`bb plugin config agents set <key> <value>`)

| Key | Default |
|---|---|
| `frontDeskProvider` / `frontDeskModel` / `frontDeskReasoning` | `claude-code` / `claude-opus-5-5` / `medium` |
| `frontDeskPermissionMode` | `accept-edits` — a front desk on Antigravity+ (`antigravity-plus`) or an ACP provider (`acp-*`) always runs in `auto`. A front desk's request to read a file is allowed once when its full path holds no secret; in `auto` Antigravity reads without asking, so that check covers only the reads it asks about |
| `defaultWorkerProvider` / `defaultWorkerModel` / `defaultWorkerReasoning` | empty: the first available coding provider, its default model and level. Also on the settings page, or `bb agents worker-model set <provider> [model] [reasoning]` / `reset` |
| `workerPermissionMode` | `auto` |
| `maxWorkers` | `1` |
| `maxWorkersByAgent` | empty — per-agent overrides of `maxWorkers`: `slug=n`, comma-separated, n 1–10 (e.g. `lead=2,coder=3`) |
| `resetAtTokens` | `0` — the front desk starts a fresh context at 35% of the model's window; a number (16000 or more) replaces the 35%. Never before the chat has doubled its starting size |
| `chatTailEntries` | `12` — recent messages given to a fresh context |
| `notifyResults` / `notifyNeedsYou` | `true` / `true` |
| `showDiagnostics` | `false` |
| `agentListOrder` | `manual` — the drag order; `recent`: inside each section, unread agents first, then the newest message. Dragging is off in `recent`; the drag order is kept |
| `showAgentInThread` | `true` |
| `showAgentInSidebar` | `false` — one emoji on the thread row, name on hover; bb puts it on a second row line |
| `agentAsksPerHour` / `agentAsksPerDay` | `60` / `200` |
| `sinkAgent` | empty — the agent that gets one line when a request ends after its asker was archived or deleted; empty: only counted. While set, that agent cannot be archived or stop taking requests |
| `routineTimezone` | empty: the computer's zone |
| `routinesPerAgent` | `12` |
| `routineRunsPerAgentDay` / `routineRunsPerDay` | `30` / `60` — the all-agents budget is never below 10 runs per non-archived agent |
| `ownerName` | empty — your name, given once to every front desk; empty means "the user" |
| `threadRules` | empty — «Which work gets its own thread»: your rules in your own words, for every agent. Work they cover gets a lasting thread in BB's list; an agent's own notes win. Empty: only when you ask. The number of messages about a piece of work never shows its thread |
| `threadSection` | `Agents` — BB's sidebar section for the lasting threads agents put in the list; created when missing, empty means no section |
| `workerMemoryHint` | empty — memory-skill line for workers and routine runs (see below) |
| `hindsightEnabled` | `false` |
| `hindsightUrl` / `hindsightBank` / `hindsightWriter` | empty / empty / `bb-agents` |
| `hindsightHeaders` | secret: JSON object of request headers |

The agent's own conversation (its front desk) runs on, first match wins: a
model given for one message with `bb agents say --model`; the agent's default
model (settings page → Models → Front desk, any provider);
`frontDeskProvider` / `frontDeskModel`. The chat shows it as one line of text;
tap it to open the settings. BB cannot move a thread to another provider, so
a new provider starts a new session, which gets the recent chat.

Which model runs a piece of work, first match wins: a model named for the task
(in your words or from model-routing rules in your BB instructions — custom
instructions or `AGENTS.md`); a row for the task kind in
`<agentsRoot>/routing-defaults.json`; the agent's worker model; the default
worker model. The model picker in the chat sets the agent's worker model, the
same setting as settings page → Models → Workers; it applies to work started
after the change, not to work already running.

### Optional: shared memory

Off by default, and off means no tool, no prompt line and no request. Two
independent switches:

- **For workers:** set `workerMemoryHint` to one line that names your memory
  skill, for example `Background about the user: use the my-memory skill to
  recall. Save to it only if the task says so.` It is added to every worker
  brief and routine run.
- **For front desks:** a built-in [Hindsight](https://github.com/vectorize-io/hindsight)
  connection works well here. Set `hindsightHeaders`, `hindsightBank` (start
  with a scratch bank), then `hindsightUrl` (only `https` on `*.ts.net` or
  `100.64.0.0/10`, that is, over Tailscale), then `hindsightEnabled`. Front
  desks get a recall tool, and notes are copied to the bank, except those that
  look like an address or a health fact (below). A new non-sandbox
  agent copies its notes when shared memory is set up at the time it is
  created; turn it off per agent in its settings (`Copy this agent's notes to shared
  memory`) or with `bb agents set <slug> --sync off`. Agents created earlier
  keep their own switch.

### Test agents

- Agents whose slug starts with `sandbox` are quiet test agents: no push
  notifications, no shared memory, and they can ask only each other.
- `route-test-allow.json` no longer gates anything (ADR-0019, 2026-11-30).

### The send rules

A message an agent or a routine run writes into one of your own threads
(`agents_thread_send`, `agents_thread_ask`) goes without your yes and without
a model's check: your BB threads are yours, not people (owner 2026-12-10,
AGT-270, PRINCIPLES §9). Code checks remain: the thread exists, is not one of
the plugin's own, is in the agent's circle and not bound to another agent, the
ask caps, and the same text into the same thread within the hour is stopped. A
stopped message gets a notice with the reason and a **Send anyway** button
(kept 24 hours). A route that reaches a person is ban 1. The settings
`clientAgents` and `clientThreadPattern` are gone; `bb agents trust` is kept
for old bindings but changes no send. `bb agents check <slug> --thread <id>
<question>` runs the send rules on a question without sending it. It is a test
command, so it is not listed in `bb agents --help`.

### What notes refuse, and what stays on this machine

Notes refuse secrets and the numbers that identify money or a document:
passwords, tokens, card and account numbers, document numbers (PRINCIPLES 11).
A note that looks like an address or a health fact is saved like any other,
from the agent or the panel, for every agent. Such a note is local-only: it is
never sent to shared memory, also when the agent copies its other notes there.
The check works by keywords in English, Spanish and Russian; an address or a
health fact it does not recognise is copied like any other note.

### Delegates

Name the agent’s tracker or board in its instructions. Pass an existing BB Tasks
card key as `card` on `agents_ask` to record the request and its context on
that card. Without a card, the request goes directly to the other agent.

In an agent's Settings → Other agents → Trusted delegates (or `bb agents set
<slug> --delegates <slug,…>` / `--no-delegates`, refused from the plugin's own
threads) the user names agents whose requests count as theirs for technical
work. In a turn that answers a delegate's direct request (not one passed
through it, not a work result it returns) the agent may tell, steer, stop or
close any of its work, pick provider and model, and save notes. Technical work
it passes in `authorised` needs no approval (owner 10.12, AGT-270). One ban check
(`lib/banCheck.ts`, SPEC v4) reads the whole list and its reading of each item is
stored on the work. An item it names a ban (a message to a person, a payment or
order included; a publication; deleting the user's data; or unsure) passes only on the user's own turn, or with the user's
own message quoted by the plugin from a clean turn (never the asking agent's
wording): the check model (`verifierProvider` / `verifierModel`), in a fresh hidden thread, answers only
whether those words plainly approve that very action. Without the words, in a
delegate's tainted turn, on a fail or when the check is down, the ban item is
dropped and the technical items stay. When the ban check gives no verdict, every
item stays as technical, none carries a ban, and the brief says so. Routines and writes into the user's
threads stay with the user's own message.

**Super delegates** (owner 02.12). A ★ on a delegate's chip (or `bb agents set
<slug> --super-delegates <slug,…>` / `--no-super-delegates`) makes it a super
delegate: its direct request counts as the user's own message for this agent,
its setup included: routines, standing notes, the agent's description
(`agents_self_update`), its model (`agents_my_model`), writes into the user's
threads, and the model of work it starts. Its taint bit does not drop that
grade; a say command, a thread or a routine run behind the request do. The
super delegate's front desk and its workers (not its routine runs) also change
the agent's setup directly: `agents_routine_save … agent`, `bb agents set`
(all keys, delegates included), notes, skills, picture, bindings, routes and
session. A super delegate is always also a delegate; removing it from the
delegates removes the ★. Only the user, an existing super delegate of that
agent, or a thread with the user's own fresh command behind it changes the
list: an agent never makes itself one. The plugin setting
`superDelegatesForNew` (names, comma-separated) gives every agent created from
then on those super delegates. The user's own words quoted by the plugin in
any agent's request count the same way for the receiving agent's setup
(description and model included). An agent with `mayBeAsked` off still takes
requests from its super delegates. Outward actions keep the approval check and
the three bans of the brief.

A brief a delegate's request starts (also from the delegate's routine run, from
a wake on a result, or passed on by another agent when the delegate itself sent
it) ends with the delegate line: follow it as the user's request for technical
work, and a question goes to the delegate. The outward grade (`authorised`) is
unchanged: it still needs the delegate's direct request from a clean turn, and a
routine run never acts outward.

### Results of work another agent asked for (B-141, B-144)

The result, a reply to check or a failure of work started for another agent
goes back to that agent as a return and wakes it; the user's phone gets no push
for it (the agent's chat still shows the card). The worker's brief says so and
forbids messaging the asking agent's own thread. After a return the asking
agent may ask the same agent again: that is a new request. The cap of 3 asks
per pair in 10 minutes (20 when the sender is a delegate the receiver named,
such as a team lead asking its dev agent) counts only asks that were delivered and whose work did
not fail, stop or never start; a refusal names the time of the next allowed ask.

### Answer buttons (AGT-496, D-097)

When an agent needs the user's answer, choice or yes, the user taps a button
instead of typing. A front desk calls `agents_choice { question, options,
consent?, action?, about?, works? }`: one question per call, 2–4 options. For an outside
action, `consent` names the option that says yes and `action` is the exact
action, shown on the card. A worker ends with `STATUS: question` and the lines
`OPTIONS: A | B` and, for an outside action, `ACTION: <exact action>`; the
buttons then appear on its question card in the owner's chat. A question of
another agent's work that only the user answers gets a card in the chat of the
top agent holding it (when it is refused there, or when that agent calls
`agents_choice` with `about: <q_ id>`).

A tap goes to the plugin's local HTTP route `POST /http/choice` (the BB app's
own Origin; not an RPC, so `bb plugin rpc call` and agents_* tools cannot make
one). One tap per card, on any device: a second tap gets 409. A desk card's tap
becomes the user's own message replying to the card; a worker's question gets
the answer by its id with no model check. A consent tap that the asking agent
relays in the same turn approves exactly the stored action, in code, within
24 h and for one receiving turn; any other text is refused, naming the action.
Typed answers work as before and close the card.

**Which work is it about** (AGT-600, D-153). Work begun while answering the user's
reply to work A is tied to A (`task.topic`, the root work) and its cards say
`In reply to «A»`. A message or a start that would go to other known work is
refused. The way out is the user's: `agents_choice` with `works`, one entry per
option, the ref of a work or `null` for none of them. The plugin writes the
button of a work from its stored title. The tap brings the user's own message
back, files included, with the chosen work as its Reply target. It approves
nothing: a message to a person, a publication or a delete in that work needs its
own consent card. A thread id in the user's own text also allows that thread; A
stays the Reply target. When the last message shown belongs to other work, it is
left out of a brief, which says so in one `Left out:` line.

### Front-desk threads (AGT-639)

BB's push can open only a thread, so a tap on an agent's push opens its front-desk
thread. The top row of every front-desk thread has **Open in Agents**: the agent's
chat, at its newest message.

### Questions of work another agent asked for (B-142)

A worker of work started for another agent that ends with `STATUS: question`
and no card asks that agent, not the user: no push, no unread message; the
agent's chat shows a status line «question → <agent> · waiting». The asking agent
gets the question as a message of the worker's agent and answers it with
`agents_question_answer { id, answer }`; the answer goes to the same task, which
continues (the requester's answer counts for technical steps of that work; a
delegate's also beyond it). A provider's approval
card in the worker's thread (a command, a file change) goes to the asking agent
the same way (B-144, B-165 W5): no push; the agent decides it with
`agents_question_answer { id, decision: "allow" | "deny" }`, which resolves the
card; a card that names one of the three bans goes to the user once; an
unanswered card is denied after 20 minutes. Plugin cards (an upload, a
1Password login) still go to the user. Before an agent's answer is given, the
plugin reads commands in code (`lib/bans.ts`: the card's command or tool, a
`backticked` command in the text) and the rest of the question and answer with one
narrow ban check (`lib/banCheck.ts`, AGT-270 SPEC v4): a message to a person or a
payment, a publication, or deleting the user's data, or a verdict of unsure,
refuses the answer and the question goes to the user, once, and no agent's follow-up
settles it. Anything else is a technical step the agent answers itself. When the
ban check gives no verdict (down, unreadable, a tool used), nobody is asked: the
answer goes on with a line that it approves none of the three bans; an
unreadable card still goes to the user. A reply the agent writes in a wake that carries
approval cards and nothing else keeps the cards' ids (`aboutCard`) and gets the outcome
(`cardOutcome`, `cardSettledAt`) when the last of them is settled (AGT-636). The first answer wins; a later one gets «already
settled». The asking agent gets one turn on a question (AGT-504, D-100). When it
passes (`pass: true`), its answer is refused as the user's, its turn ends without
settling it, it is archived, 15 min pass, or a request asks a fourth question, the
plugin shows the user one card in the front desk: the chat of the first agent alive
at the top of the work's chain (the owner's own chat for its own work). The card has
the worker's options as buttons and an answer field (only the field without options;
Allow / Deny for an approval; Done for a step); a tap or a typed answer goes to the
work by id, with one push in that chat. The owner's chat keeps a status line. The
first answer wins and closes every copy. No agent in the middle of a chain gets a
turn. A question with a card, browser work, routine runs and routed messages keep
the old path. An asker may steer work it asked for earlier with
`agents_task_tell` from a new ask.

A question in the chat settles by itself when its work resumes, finishes, is
stopped, closed, pruned or dismissed, or an answer arrives: a patch line marks it
(«question · answered by <agent>», «question · work went on»), it stops counting as
unread, and its text and the read position stay as they were. Every save of
tasks.json and every reconcile runs the sweep.

## CLI

`bb agents list | create [<name>] [--role …] [--preset companion|plugin-expert|researcher]
[--project <id>]… [--path <dir>]… | show <slug> | say <slug> <text> [--model <id>
--provider <id> --reasoning <l>] | tasks <slug> | reset <slug> | archive <slug> |
delete <slug> | deleted | restore <slug> |
doctor | sections … | set <slug> … | avatar <slug> --file <img>|--clear |
notes <slug> [add|rm] | files <slug> | starred <slug> | routes <slug> [rm n] |
memory [--flush] | worker-model … | routine list <slug> | routine fire <slug>
<title|id> [--key k] [--data text] | routine add <slug> --file <abs path>|--spec
<json> | routine import <abs path> | import <abs path>… [--dry-run] | handoff <agent> (from a worker) | routine probe <title|id> --probe <json>|--off (from a worker) | routine enable|disable <slug> <title|id> |
bind <slug> --thread <id> | unbind --thread <id> | own <slug> --project <id>
[--existing] | disown --project <id> | threads <slug>` — all take `--json`.
`say` is never the user's own message, from a BB thread or a terminal: it
cannot authorise outside actions, confirm a question, approve a routine or be
sent into the user's threads.

### When an agent does not answer (AGT-260)

A message handed to the front desk whose turn has not started after 3 min, a
desk session in error or gone, or a running turn with no new event for 15 min
gets one error line in the chat with Retry; Retry on a stuck session stops it
and sends the message again to a fresh one. A message still on its way shows
«sending…». `bb agents doctor` prints a setup report for the plugin's author:
plugin version, providers (available, models, default, permission modes), the
front-desk and worker settings, the agents folder, each agent's front-desk
state (as A1, A2…: session gone, duplicate chat record numbers, unreadable
lines, stalled work, provider signed out), thread bindings to gone threads, the
old protect hook in `~/.claude`: its settings entry (`--fix` removes the entry
only) and its files left in place, each with the command to remove it yourself
(the plugin deletes no file; `settings.json.bak-protect-plugin` holds your
settings from before the hook installer's last write), and the
plugin's last warnings. Home paths become `~`, BB
ids and long tokens are masked; no message text or agent names. `--fix` drops
front desks whose session is gone and writes every agent's files (agent,
tasks, requests, routes) and the bindings again from the running plugin's
memory; chat logs are left as they are.

A BB server on another data directory refuses to start the plugin while its
Agents folder is the default `~/.bb/agents`: two servers never write the same
agents. Give the test server a folder of its own (`agentsRoot`).

### Adding agents from files

`import` takes Markdown files, or folders of them (not recursive, at most 50
files). An optional front matter gives `name` (else the file name),
`description` or `role` (the first line of the instructions) and `emoji`; the
body is the instructions. Claude Code agent files fit as they are. Each agent
arrives archived and runs nothing until it is switched on in the app; a name
already taken is left as it is. `--dry-run` only lists.

### Binding a probe to an agent's own routine

`agents_routine_probe` (front desk) and `bb agents routine probe '<title or id>'
--probe '<json>' | --off` (from a worker of the agent) attach, change or
remove the probe of one of that agent's own routines. Technical work: no
message from the user is needed, so a wake, a routine run or another agent's
request may do it. With `agent`, the tool reaches another agent's routine, only
on the user's own message or their approval relayed to the agent (a delegate,
or the user's words quoted); the worker command reaches only its own agent's.
The brief and schedule stay as they are. The probe is checked and read once before it is stored.

### Other agents' routines

`agents_routines`, `agents_routine_save`, `agents_routine_do` and
`agents_routine_probe` take `agent` (a name or slug) to act on another agent's
routines. Reading needs nothing; a change needs a turn with the user's say:
their own message in this chat, or a request from another agent with their
approval (the user's delegate, or the user's words quoted and checked). The
same holds when the owner itself is asked: it applies such a request without
asking the user again.

### Adding routines from a file

`routine add` and `routine import` take the fields of `agents_routine_save`
(`title`, `label`, `when`, `brief`, optional `kind`, `where`, `report`,
`wake`, …): one object or an array; for `import`, each item is
`{ "agent": "<slug>", "args": { … } }`. The same checks run as in the chat
(cron, 15-minute floor, brief size, routines per agent), but each routine is
created **off and unapproved**: nothing runs, not even "Run now". The user
turns it on in the agent's Routines panel (New · off → What it does → Turn
on); that click is the approval, and the daily budgets are checked then. A
title the agent already has is left as it is, so re-running an import adds
nothing. After the first Turn on, `routine disable` / `routine enable` work
from a terminal; `enable` is refused from the plugin's own threads (front
desks, workers, routine runs), and the agent's chat cannot give the first
approval either.

`threadSendTargets` (threads a run may write into) is refused here: it is set
only in the chat, in the user's own message.

### A routine's send list

Since AGT-270 (owner 2026-12-10) a scheduled routine run's own wake may pass
its result into any of the user's own threads: `agents_thread_send` sends the
run's result word for word under a header naming the routine (the agent adds
nothing; the answer never wakes the agent), and `agents_thread_ask` sends the
agent's question. No model checks it; a paused routine sends nothing, and a
thread bound to another agent or a plugin thread is refused. Work a run
started stays refused. `threadSendTargets` (at most 5, saved with
`agents_routine_save` in the user's own message in a turn that read no other
thread; never from a wake, a delegation, a proposed change or the command
line) now names the threads the run is pointed to; for a probe run with
«A probe run's report cannot start work» on (D-043) it is still the only place
its report may go. The list is part of the routine's scope hash only when set,
and a change of it raises the routine's revision.

### A routine's sections and required outcomes

Two optional fields, saved with `agents_routine_save` only in the user's own
message in this agent's chat, in a turn that read no other thread. Unlike the
send list, an approval relayed by another agent does not change them.
`sendSections` holds at most 5 `{ section, mayOpen? }`: BB section ids a run may
send into; `mayOpen: true` also allows a new thread there. Only a non-empty
`sendSections` opts a routine in. `requireEventOutcomes: true` asks for an
outcome for every event of a run and gives no right to send. Left out, a field
keeps its value; `[]` or `false` clears it. Both are part of the scope hash
only when set, and a change raises the routine's revision; the same list in
another order is no change, and the saved order stays (`threadSendTargets`
too). While `sendSections` is set, `threadSendTargets` changes under the same
strict rule. If the saved scope of a routine with either field was changed
outside the chat, only the user's own message in this chat, in a turn that read
no other thread, saves it again: the Routines panel, a proposed change's Apply
and the terminal are refused. That save must state every such rule, or it is
refused with the rules the file now holds: `sendSections`, `requireEventOutcomes`
if set, and `threadSendTargets` while sections remain. `confirmed: true` does not
replace that. A routine with `sendSections` cannot be moved to another agent.
The Routines panel shows both, and `threadSendTargets`, read-only, in the
routine's row and before Turn on. This version stores and shows the two fields;
nothing sends by them yet.

### Deleting an agent

Delete works only on an archived agent (Settings → Advanced → Delete agent,
with a confirmation, or `bb agents delete <slug>`). It is a deep archive, not
a wipe: `agent.json` gets `deletedAt`, the folder stays under `<agentsRoot>`,
and the plugin never loads the agent again. It leaves every list, the
agents_ask list, the routine clock, thread-failure triggers and event
handling; its thread and project bindings move into `deleted.json` in its
folder. A new agent with the same name gets another slug.

Restore: `bb agents deleted` lists deleted agents; `bb agents restore <slug>`
brings one back archived, with the bindings nobody took meanwhile; then
Restore agent in the app unarchives it. By hand: set `"deletedAt": null` in
`<agentsRoot>/<slug>/agent.json` and run `bb plugin reload agents` (bindings
then stay in `deleted.json`).

`routine fire` runs the same checks as the clock: paused, too soon, over the
daily budget, a run still open, or a changed scope each give an error code.

## Layout

- `server.ts` — settings, configure, tools, RPC, CLI, events, schedule
- `contract.ts` — RPC contract shared with the page
- `lib/` — files (`store`), prompts (`seed`, `stateblock`, `style`), turns,
  tasks, routing, agent-to-agent asks, routines, memory, presets
- `ui/` — the page, cards, composer, task, memory and routine tabs
- `skills/` — the front desk's and workers' skills

## Requests between agents (B-220)

Every request one agent sends another is `sent`, then `accepted` once work
starts for it, then `resolved` (answered, done, returned or withdrawn). The
asker owns it: whatever goes wrong comes back to the asker as one chat entry. The entry also wakes the asker
when they are outside the current turn. Limits, set in `lib/requestLife.ts`:

| Limit | Value |
|---|---|
| No answer and no work | back to the asker after 30 min, one reminder to the receiver at 15 |
| Work for a request | backstop 24 h: the request closes, the work runs on, a late result still arrives |
| Agents per matter | 3 distinct agents, 4 requests (one retry of an agent whose work failed or that did not answer) |
| Results per request | 3 |
| Hops | 1: a receiver's ask to a third agent returns the request to its asker, naming that agent |

A worker asks for itself with `bb agents ask '<agent>' '<request>'`: a
fresh request of its agent (one hop), always tainted, whose answer, result or
return goes into the worker's own thread as a follow-up (the front desk only
when that work is closed). Work of a routine run uses it too, as routine-origin data. The request
stays open while any work the other agent started for it runs; each result
comes back whole, never empty. `bb agents asks [<id>]` shows the worker the
requests it sent: status, the work answering each (state, thread) and every
answer or result in full; only its own.

`bb agents pause <slug>|--all` and `bb agents resume <slug>|--all` (AGT-133):
the emergency pause. While on, no routine or probe run and no new work starts
for that agent (or for all); scheduled runs that fall due are skipped with a
row; the user's own messages are still answered. Resume works only from the
user, never from an agent's own thread. The same switches are in an agent's
settings and at the top of the agents list.

`bb agents stats` lists requests by outcome, redirects, returns, nudges, late
results and time to resolve; the 10-minute reconcile logs live requests past
their deadline.

`bb agents stats --by agent|circle|model` sums the tokens of whole turns. `input` is input
outside the provider's cache. Checks have a row of their own. One line may hold several
turns, when BB had only the last one's report (`turns`, `covers`); it takes the model and origin
of its last turn. A line known to miss a part of its turn is `partial`, and the stats say how
many there are. Lines written before turns were
counted whole have no provider or model and may hold only a part of the turn too.

Known limits: when a provider's process starts again and its counter passes every old value
within one turn, it looks like a counter that went on, and that turn is short by the old values.
When it comes to exactly the old values over several reports, the turn counts nothing.
Only the model BB asked for is recorded, not a switch the provider makes itself.

## Probe event streams and decisions

WhatsApp writes, Telegram archive events and inbox pushes wake the probe directly.
Source events for a probe wait for five seconds of quiet, capped at twenty seconds
from the first event. Gmail checks on an interval and appears as polling.
The live queue waits for 30 seconds of quiet and spaces decision batches at least one minute apart. Global hourly and daily dispatch limits replace the legacy per-routine limits. A skipped decision consumes classifier capacity and starts no worker.
The probe row shows whether Telegram provides live text or archive snapshots.

A batch whose run cannot start (no model, a limit, an expired sign-in, a
refusal) stays queued. The plugin tries the same run again after 1, 5, then every
15 minutes; `bb agents routine poke` tries at once. The probe row shows since when
and why, the chat says so after 10 minutes, one push follows after 30, and
`bb agents doctor` counts such jams. A start whose outcome is unknown waits until
its thread is found or ruled out, so a batch never gets two workers. A jam does
not pause the routine; an error a retry does not fix does, at once.

A Telegram writer can put `live-msgs.jsonl` next to `live-ids.log` and `latest.db`.
Use mode 0600 and rotate at 5 MB. Append JSON lines with string `rowid`, `chat`,
`msg`, ISO `at`, string `from`, Boolean `out`, string `media` and string `text`
(up to 4,000 characters). `media` is the attachment type, such as `photo` or
`document` (1–32 letters, digits, `_` or `-`), and an empty string when there is
none; the key is always there. The decision maker reads an attachment as
`[attachment: photo]` before the caption, the same as from the archive. A row
without `media`, or with another value, is not used even if it has text: that
message is read from the archive instead. So update the writer before the plugin.
Only text matching the same account's live ID and timestamp is eligible. The
archive owns the permanent cursor.

The receiver at `scripts/telegram-probe-stream.py` opens one SSH session for
each configured account. Run `python3 scripts/telegram-probe-stream.py receive <local-config>`
with a private (0600) JSON file. Its `ssh` field is an existing SSH destination,
`identity` is an optional local identity file, and `accounts` contains objects
with the remote archive path `db`, the local destination folder `imported`, an
optional extra list of `chats` and an initial SQLite row ID `after`. The receiver
resumes from the local checkpoint if one exists. The remote waits on SQLite
file notifications and does not query the archive between events. Keep the
connection settings, identity, chat list and writer output outside the checkout.

The plugin writes the watch list itself: about once a minute it puts
`live-watch.json` (0600) next to each account's `latest.db`, with the chats of
every probe of every agent on that archive (`chatIds` and list files), and for a
«private chats except a list» probe `dm: true` with the chats left out in
`dmExcept`. The emitter then passes every private chat but those, so the first
message of a new private chat is streamed too. The receiver reconnects with the
new list when the file changes. A list file that cannot be read leaves the old
watch file in place.


In Agents settings, choose the decision maker backend and enter the key in its
secret field. Jev uses the Vercel AI Gateway key or the TypeSafe key. OpenAI
Decisions uses the OpenAI key. Grant only the intended sources with
`bb agents probe approve --agent <slug> --vendor typesafe <routine>` for Jev or
`--vendor openai` for OpenAI Decisions. This grant authorizes sending source
message text to that vendor. A probe cannot use a second vendor as a fallback
without its own grant. An explicit routine backend restricts that routine to the selected backend. An unavailable decision maker leaves a visible reason.
The BB hidden-thread backend waits for a contained session.

Use `bb agents probe history <slug> <routine> --source 1` from the owner's
terminal to inspect the retained metadata of the first configured connection.
Use `--before <sequence>` or `--after <sequence>` to page through 25 events at
a time. The command never fetches messages or advances the subscription.
Telegram sources can use `chats: { privateOnly: true }` to discover direct
chats or keep an `exclude` list in the agent's folder.

An approved probe routine can opt into `caseThreads`. Its running worker can
call `bb agents routine case-thread <case-key> --source 1 --event <source-id>`
after resolving a case. Use the same canonical case identifier each time and an
exact event ID from the approved batch. This opens an empty BB thread or returns
the existing thread for that case. No source text or attachments are sent to it.
If creation was interrupted, use the same case identifier to reconcile the
thread. An uncertain attempt never starts a second thread.
