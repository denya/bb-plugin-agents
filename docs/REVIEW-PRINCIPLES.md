# Review and development principles

The engineering rules this plugin is reviewed and developed against. A review
cites a principle by its id (`R7`); a dispute is settled by the decision rules
at the end. [PRINCIPLES.md](PRINCIPLES.md) stays the product specification and
stays in force as written. Where this file found it outdated, the proposed
changes are listed in the last section and apply only once accepted.

## How this file was made

Three authors wrote proposals independently, without seeing each other's:
Opus 5.5 (**O**), Gemini 4 Neon (**N**) and GPT-6.2 Astra (**A**). A principle
is adopted when at least two of them proposed it. The tag after each title
names its backers; a letter in brackets, such as (O), marks an author who
covered only part of it. A principle backed by two is worded as the
intersection of what they said. Ideas with one backer are listed under
[Not adopted](#not-adopted-one-backer). The ownership split and the language
rule were given as requirements and were not put to a vote.

Code references are to `main` at `662fec6`. Finding ids (O2, A5, L9, D4, #1)
refer to a review kept outside the repository. Each example is marked:

- **live**: the violation is in the code at `662fec6`; the line was checked;
- **fixed**: a past violation, repaired in the named commit;
- **reported**: one reviewer reported it and nobody has reproduced it yet.

A historical example is a regression scenario. It does not prove that current
code fails.

## Principles

### A. Authority and untrusted input

#### R1. One function decides what a turn may authorise, from the turn's own origin · O N A

**Rule.** Every tool that can widen what the agent may do asks one function for
the origin of the current turn. Those tools: `authorised` in
`agents_task_start`, routine save, resume and run, `agents_remember`,
`agents_ask`, `agents_thread_ask`, `agents_thread_send` and trust. The function
returns a closed union, for example `user | wake(task) | exchange(from) |
routine(task) | relayed-thread | cli`. It reads only the entry the turn was
started for (`frontDesk.turnEntryId`), never "the user's latest message". Turn
state (`turnEntryId`, `turnPick`) is cleared on every terminal turn outcome,
cancellation and rejected sends included. A wake may carry forward only what
the user already authorised for the woken task; it never adds authority.

**Why here.** A front-desk turn starts from a user message, a worker or routine
wake, a thread's answer, another agent's exchange, a `[bb message from thread:`
relay or `bb agents say`. PRINCIPLES 7 depends on telling them apart. The worst
bug of the last review (#1) was one of several authority checks reading the
wrong record.

**Check.**
- `rg -n 'sender\.kind ===' lib server.ts` and `rg -n '\^wake:' lib`: a match
  outside the origin module is a violation.
- A new state-changing or outward tool calls the origin function in its first
  lines.
- Tests drive the rule through a turn, not by setting `turnEntryId` directly.

**Examples.**
- fixed: #1 (O2, N3, O37). `assertMayAuthorise` read the latest user message, so
  a wake could pass `authorised` (`de62c20`, `8ba5198`).
- live: the wake-key regex `/^wake:(t_[a-z0-9]{6}):/` is parsed in five places:
  `lib/ask.ts:210`, `lib/exchange.ts:32`, `lib/reply.ts:98`, `lib/route.ts:553`,
  `lib/routines.ts:70` (O25, L19).
- live, partly open: N7. `message.cancelled` does not reset the turn.

**Source.** Complete mediation and a single policy decision point (Saltzer and
Schroeder); a closed sum type instead of scattered string tests.

#### R2. Every rule told to the model is enforced in code and stated in one place · O N A

**Rule.** A safety rule in the seed, a skill or a tool description (authority,
routing confirmation, routine read-only, trust, sandbox isolation) has a code
check that refuses the violating call, and a test of the refusal. Each rule has
one home for the model: the seed for rules that always apply, a skill for a
procedure, a tool description for an argument. No two model-facing texts give
conflicting instructions. Where a limit exists only as an instruction (a worker
asked not to do something), the docs say so instead of promising it.
The probe limit (AGT-341, D-038: a sender's request in probe input is reported,
not acted on) is prompt-only; a model may still over-reach into internal work.
The three bans stay in code.

**Why here.** The front desk is a model that reads untrusted text; it will
sometimes ignore a prompt. The seed, eight skills and about 30 tool descriptions
overlap.

**Check.**
- For each new "never", "only" or "refused" sentence in `lib/seed.ts`,
  `skills/` or `docs/PRINCIPLES.md`, the PR names the refusing function and its
  negative test.
- Read together all the skills that mention the same tool.

**Examples.**
- live: D6. `skills/agent-discovery/SKILL.md` step 3 says "Several → ask the
  user"; `skills/agent-routing/SKILL.md` and the seed say to call
  `agents_thread_send`, which returns the candidates.
- live: `skills/agent-discovery/SKILL.md` step 2 says "You cannot read their
  content", but `agents_peek` reads content.
- live: `skills/agents/SKILL.md` says "Routines are created only in the agent's
  chat", while REFERENCE documents `routine add` and `routine import`.
- live: D1. PRINCIPLES 11 promises refusing notes with addresses and health
  data; `lib/sensitive.ts` detects only numbers and secrets.

**Source.** Defence in depth with the LLM outside the trust boundary;
progressive disclosure (always-on seed, skills on demand).

#### R3. Text from elsewhere is data and taints the turn · O N A

**Rule.** Every inlet of text the plugin did not write is wrapped in a named
`<agents-*>` tag or `fence()`, scrubbed of handles where it is published, and
named in the seed's rule on untrusted data. That covers thread answers, peeks,
session tails, recall, other agents' messages, routine `--data` and thread
failure errors. A turn that took such text in loses the authority listed in
THREAD-ASK S4a for the rest of the turn.

**Why here.** Peek, routing replies and exchanges put other people's text
straight into the front desk's context, so prompt injection is the threat
model.

**Check.** A new inlet shows up in the diff as a new tag or `fence()` call, the
tag is added to the seed rule, the taint is set, and a test shows the tainted
turn refused at least one authority-bearing tool.

**Examples.** None live found. S4a was added at design time after review.

**Source.** Taint tracking; data/instruction separation.

#### R4. Send the stored, approved payload, and run every gate again at send time · N A

**Rule.** What is sent after a confirmation is exactly the payload stored when
the user confirmed it. Every gate (route allowlist, binding, trust, caps,
target still valid) runs again on that stored payload right before it is sent,
not only at preview. The confirmation itself is checked in code against the
user's own message or action, never taken from the model's word.

**Why here.** Between preview and "yes" the binding, trust or caps can change;
a check that ran only at preview lets a stale decision through.

**Check.** A test changes or removes the target between preview and
confirmation and expects a refusal; another compares the previewed and the sent
text.

**Examples.** None live found. Confirmation in `agents_thread_ask` was
self-certified by the model in an early design and fixed before it shipped
(THREAD-ASK review).

**Source.** Complete mediation at the time of use (no time-of-check to
time-of-use gap); consent bound to content and destination.

#### R5. Fail closed · O N A

**Rule.** When the origin is unknown, a record is missing, a setting is
invalid or input is ambiguous, refuse or take the most restrictive value. An
invalid setting falls back to its own documented default, never to a more
permissive one.

**Why here.** Outward actions reach other people; client threads are never
trusted by default; a "yes" counts only when the plugin recognises it.

**Check.** Every `default:`, `?? <value>` and settings fallback on a security
or limit path is the restrictive one, and a test covers the missing or null
case.

**Examples.**
- fixed: #5 (O11). An invalid `frontDeskPermissionMode` fell back to `auto`, not
  `accept-edits` (`7c1251d`).
- good: `lib/authority.test.ts`, a `null` turn entry refuses.

**Scope (owner, 2026-12-02; D-023, 2026-12-03).** There is no hook: fail
closed applies only to the plugin's own tool refusals of the three bans
(R23, R24). A failed lookup or check in the plugin denies a ban and passes
everything else; it never blocks a whole thread, and it never
touches the user's ordinary threads.

**Source.** Fail-safe defaults (Saltzer and Schroeder).

#### R6. Off means absent at every surface · O N A

**Rule.** A feature that is off, or an agent excluded from it (`sandbox*`), has
no tool, no seed line, no timer, no network request and no file write for it.
Each flag is checked at all of those points, and on retries and retractions too.

**Why here.** PRINCIPLES 13. Hindsight is a network service that holds personal
data, and most users do not run it.

**Check.** Grep the flag (`hindsightEnabled`, `hindsightSync`,
`workerMemoryHint`, `isSandbox`) across tool registration, `lib/seed.ts` and
`lib/memsync.ts`. A test with the flag off records no outgoing request.

**Examples.**
- fixed: #8 (A1). Sandbox agents got recall and note sync (`1cb8f80`).
- live, owner decides: D5. New agents get `hindsightSync: false`
  (`lib/store.ts:161`), migrated agents `true`, REFERENCE promises sync for all.

**Source.** Least privilege; privacy by default.

### B. Events, delivery and lifecycles

#### R7. Every effect of an event or retry is keyed by its cause · O N A

**Rule.** Every chat line, send or task transition caused by a BB event, a
reconcile pass or a retry carries a key derived from its cause, never a random
one: `eventKey` for chat lines, `clientKey` for sends. A retry reuses the key
of the attempt it repeats. Replaying, reordering or missing-then-reconciling an
event gives the same visible result.

**Why here.** BB delivers events at least once and sometimes not at all; the
plugin reconciles every 10 minutes and after reloads. A random key turns a
retry into a duplicate card or a duplicate message in a client thread.

**Check.** `rg -n 'newClientKey\(\)|randomKey\(\)' lib ui server.ts`: each call
is a first send, never a retry. Every `append` from an event handler has an
`eventKey`. A test replays the event twice.

**Examples.**
- good: dedup by `eventKey` in `lib/store.ts`; `clientKeyFor` in
  `lib/exchange.ts` hashes the relay key.
- live: `ui/Composer.tsx:365` makes a new key per send, so a retry after an RPC
  error can send twice (A15, L14).
- live: `lib/exchange.ts:235` gives the receiver a random `clientKey`.
- live: `lib/exchange.ts:211-226` saves the exchange as `sent` before the
  receiver's `chatSend` (A8, L12).

**Source.** Idempotent consumer; effectively-once processing over
at-least-once delivery.

#### R8. The outbox is the only way into a front desk · O N A

**Rule.** Every input to a front-desk thread (user message, wake, exchange,
retry) goes through the agent's outbox: one turn per entry, held entries sent
with `queue-if-active`. No other code sends to `frontDesk.threadId`. A retry
re-sends the entry whose turn failed, by its id.

**Why here.** BB merges queued rows and steered messages into a running turn;
PRINCIPLES 3 depends on one turn per message.

**Check.** Every send whose target can be the front desk is in the outbox code
of `lib/runtime.ts`.

**Examples.** live: L1 (O34, O35). `retryFrontDesk` (`lib/runtime.ts:931`)
re-sends the latest message that did not fail, not the failed one, and scans up
to 10,000 events in ascending order.

**Source.** Transactional outbox; one consumer queue per aggregate.

#### R9. Long-lived records are explicit state machines with every end handled · O N A

**Rule.** Task, routine run, request between agents (exchange;
`lib/requestLife.ts`: sent → accepted → resolved, every exit fired by plugin
timers or checks, never by a model), `pendingAsk`, `pendingRoute`, chat
delivery and front-desk generation each have a closed union of states and one
place that changes them. Every unhappy end of a request that its asker can
still receive goes through `returnToOwner`; a request whose asker is archived
or gone ends `withdrawn` with one line to the sink agent; an open refused by a
check keeps no record and answers in the tool output. Every terminal path is handled and tested: done,
failed, interrupted, limit-failed, timed out, archived, deleted, cancelled,
front desk missing. Each end sets its timestamps and counters and tells
whoever waits on it (card, exchange reply, routine failure count, wake).

**Why here.** The open bugs cluster at the ends of these machines, and every
new BB event type adds an end.

**Check.** A `switch` on a state ends in an exhaustive `never`. No state
literal is assigned outside its machine's module. A PR that adds a state or an
event lists the machines and ends it touches.

**Examples.**
- fixed: #3 (O6). Work for another agent was not returned when its thread
  failed (`20f7d54`).
- reported: L6 (N10). A routine `spawnTicket` timeout sets no `finishedAt` and
  is not counted in "three failures in a row".
- live: L2 (O36). A wake with no front desk (after a 404 or archive) is
  dropped without trace (`sendWake` returns at `lib/runtime.ts:967` when there is no front-desk thread).

**Source.** Explicit finite state machines; make illegal states
unrepresentable.

### C. Plain-file store

#### R10. Never overwrite what could not be read · O N A

**Rule.** All state is written with write-temp-then-rename. Only a missing file
(`ENOENT`) gets an empty default. A file that exists but does not parse, fails
its schema or has a newer `schema` number is moved aside
(`<name>.broken-<ts>`), reported by `doctor`, and never replaced by an empty
value. Replacing a file (avatar, kept artifact) writes the new one before
removing the old.

**Why here.** PRINCIPLES 12: there is no database, and these files are the only
copy of notes, routines, exchanges and stars.

**Check.** `rg -n 'readJson<' lib`: each `?? empty` must apply to `ENOENT`
only. A test corrupts the file and checks that its bytes survive the next save.

**Examples.**
- good: `loadRoutines` (`lib/store.ts:101`) quarantines a broken or
  future-schema file and rethrows other errors.
- live: L9 (A5). `readJson` (`lib/store.ts:81`) returns `null` on any error;
  tasks, notes, routes, exchanges, artifacts and starred then become empty and
  the next save persists that.
- reported: A6. Repairing a torn last chat line can cut a whole message.
- open: part of A7, the old avatar is deleted before the new one is saved.

**Source.** Crash-only software (Candea and Fox); atomic replace.

#### R11. Serialize each invariant at its own scope; validate the whole change before writing · N A (O)

**Rule.** Per-agent state changes inside `store.run(slug, …)`. State shared by
agents (slugs, bindings, sections, global budgets) has its own lock or is
re-checked with no `await` between the final check and the write. A
multi-field update validates every field before changing any. Slow SDK calls
run outside locks.

**Why here.** Two agents' queues run in parallel but share slug allocation,
bindings and global limits; an invalid second field used to leave the first
changed.

**Check.** Find the last check and the commit of each mutation; an `await`
between them needs a reservation or a re-check. Race two creates with one name.

**Examples.**
- reported: L11 (A4). Two parallel `create` calls with one name take one slug.
- fixed: #6 (N14). Some fields changed before a later field was refused
  (`87d6db7`).

**Source.** Single-writer serialization; TOCTOU elimination; all-or-nothing
updates.

#### R12. Everything stored, scanned or sent has a cap; safety caps count from disk; pruning keeps live items · O N A

**Rule.** Every persisted collection, stored text, scan and outward rate has an
explicit cap checked at write or read time. A safety cap (asks, routine runs,
peeks) is counted from saved records, so a reload does not reset it. Pruning
removes only items in a terminal state. A dedup window that the docs promise
("runs once") is at least as long as the docs say. Every numeric setting has a
`min` and `max`.

**Why here.** One install can run dozens of agents for months; routines and
asks run without the user; files are loaded whole into memory.

**Check.** A new persisted array comes with a prune that filters on terminal
state. A new rate comes with a persisted counter. Loops over agents make no
per-agent SDK call for shared data.

**Examples.**
- live: `lib/store.ts:355` keeps the last 50 exchanges regardless of state
  (A9, L12).
- reported: A10. Routine `--key` dedup looks at the last 100 runs only.
- fixed: O12. `agentAsksPerHour/Day` had no bounds (`7c1251d`).
- reported: N31. `reconcileAll` reads thread metadata once per agent.

**Source.** Bounded resources, bulkheads; limits are part of the
specification.

### D. Contracts and single source of truth

#### R13. Parse every boundary with one schema, and apply the same rules on every entry point · O N A

**Rule.** Data from disk, BB events, CLI options, RPC calls and tool arguments
is parsed once by a zod schema into a typed value; no `as T` on `JSON.parse`
output or event payloads. `contract.ts` owns RPC shapes, in and out; an output
the page relies on has a real schema, not `json<T>()`. UI, CLI, front-desk tools,
routine triggers and imports that reach the same operation pass the same domain
checks (catalog, authority, limits); intended differences are named in code.

**Why here.** `contract.ts` is shared by `server.ts` and the page, and four
kinds of caller hit the same operations with different defaults.

**Check.** `rg -c 'json<' contract.ts` (16 at `662fec6`) only goes down. A new
handler parses its payload. A test sends the payload the real caller sends.

**Examples.**
- fixed: #2 (O1, N1). Presets sent `name: ""` against `min(1)` (`7b17dfd`).
- live: `readJson<T>` casts (`lib/store.ts:81`).
- reported: L16 (O42). Section name: 80 in the contract, 40 in code.

**Source.** Parse, don't validate (Alexis King); schema-first contracts.

#### R14. Each fact has one owner; copies are imported or checked · O N

**Rule.** Every limit, default, setting key, regex and id format is defined
once in code and imported. A value needed by both the Node side and the page
bundle lives in a module with no dependencies. Docs, skills and the seed quote
the number; a test that compares the quoted numbers with the constants is
wanted.

**Why here.** The same limits appear in settings, `lib/types.ts`, the seed,
skills, REFERENCE and PRINCIPLES, and wrong numbers have already shipped.

**Check.** Two constants with one meaning are a violation. A new numeric
literal in a diff is searched in `docs/`, `skills/` and `README.md`.

**Examples.**
- fixed: O7. PLUGIN_OVERVIEW said two workers, code allows five (`ef79a91`);
  three copies of `isSandbox` (`17b1cb9`).
- live: L17 (O20). `LIMITS.seed` (31,500) and `LIMITS.frame` (6,500) in
  `lib/types.ts` are unused next to `SEED_MAX_CHARS` (32,000).
- live: L18 (O29). The vis id regex is in `contract.ts` and `lib/vis.ts`.
- live: the wake-key regex in five places (R1).

**Source.** Single source of truth; DRY applied to knowledge, not lines.

#### R15. Derived context and views are rebuilt from the owning state, with explicit invalidation · N A

**Rule.** The seed, the state block, cards and RPC query results are
projections. A change to any input of `buildSeed()` sets `seedDirty` for every
agent it affects. A change to data served by a tagged RPC emits all matching
tags through `rt.signal(...)`.

**Why here.** A saved instruction that a live front desk cannot see, or a panel
that shows old notes, looks like a lost change to the user.

**Check.** A diff that changes a seed input or a tagged collection shows the
matching `seedDirty` or `rt.signal`.

**Examples.**
- fixed: #4 (O3, N8). `ownerName` and `clearWorking` did not set `seedDirty`
  (`46e8d8d`).
- reported: L3 (N4). `notes:`, `routes:` and `memory` tags are not signalled;
  needs a live UI check.

**Source.** Explicit cache invalidation; unidirectional data flow.

#### R16. The seed is a fixed budget · O A

**Rule.** The fixed frame plus the cap of every variable section, the skills
list included, add up to no more than `SEED_MAX_CHARS`, and a test asserts it.
Cuts fall on code points with a visible `(cut)`, and the final text, marker
included, is within the stated cap. New seed text frees the same room or moves
into a skill.

**Why here.** PRINCIPLES 5. Every addition competes with the user's notes and
state.

**Check.** A diff that adds seed text shows the frame size before and after.

**Examples.** live: `lib/seed.ts:148` slices 32,000 UTF-16 units and then
appends `\n(cut)` (up to 32,006); `SKILLS_LIST_MAX` (3,000,
`lib/seed.ts:151`) is outside the `LIMITS` sum whose comment says the parts add
up to the whole seed.

**Source.** Context engineering: a fixed context budget.

#### R17. A model choice is resolved once and checked before work starts · N A (O)

**Rule.** The provider, model and reasoning for a piece of work are resolved by
the precedence in PRINCIPLES 15, on every path: normal, queued, routine, retry.
An explicit choice is checked against BB's catalog before it is saved or used;
an intentionally empty default lets BB choose. A failed resolution is shown
before work starts, never replaced silently.

**Why here.** A silent fallback spends a different quota than the user picked.

**Check.** Trace the resolved triple into the BB call for each path (start,
queued start, `routines run`, `retarget`, retry); test an invalid explicit
choice and an invalid agent worker model.

**Examples.**
- fixed: #6 (O4, N17). The agent model was not checked against the catalog
  (`87d6db7`).
- open: rest of N17, reasoning is not checked in `startTask`,
  `worker-model set` and routines; reported: L7 (N11), L15 (O10).

**Source.** Explicit policy precedence; fail-safe defaults.

### E. Code structure and failure visibility

#### R18. Functional core, imperative shell; time is an input · O N A

**Rule.** Decisions are pure functions of explicit inputs, `now` and the time
zone included: authority, routing choice, limits and budgets, schedules, unread
state, seed text, yes-detection. Store, SDK, clock and network live in
`lib/runtime.ts`, `server.ts` and thin adapters. New decision logic is written
as a pure function first and called from the shell. A schedule reply echoes the
zone and instant actually saved.

**Why here.** Routines, time zones, budgets and authority are where the bugs
were (30 February, DST, wake versus user turn); pure functions are tested with
tables, without `fakeRuntime`.

**Check.** `rg -n 'new Date\(\)|Date\.now\(\)|Math\.random'` in modules whose
header says they are pure. A decision whose test needs `fakeRuntime` sits in
the shell.

**Examples.**
- live: A23 (L24). `cronProblem` calls `new Date()`
  (`lib/routine-time.ts:116`), while the file header says nothing there reads
  the clock.
- reported: L13 (A14), L16 (O38). DST gap in a negative zone; the `once` echo
  names the default zone.

**Source.** Functional core, imperative shell (Gary Bernhardt); data-oriented
design.

#### R19. No silent failure · O N

**Rule.** Every promise is awaited or ends in a `.catch` that logs with
context. An empty `catch {}` carries a comment that says why the fallback is
safe. Listeners and timers are removed on every path and on dispose, and are
never added inside a recurring loop. A dropped event, skipped line, quarantined
file or lost wake is counted and shown by `bb agents doctor`. A refusal says
what to do instead.

**Why here.** Routines, reconcile and event handlers run in the background and
nobody watches the logs.

**Check.** `rg -n '^\s*void ' lib server.ts`; `rg -n 'catch \{' lib
server.ts`; new counters reach `doctor`.

**Examples.**
- fixed: #13 (O5). `void store.run(...)` without catch (`c658f4b`); #7 (N2). An
  abort listener added on each routine tick (`10e6365`).
- reported: L8 (N20). `Store.skippedLines` (`lib/store.ts:198`) is not shown by
  `doctor`.
- good: the refusal in `lib/tasks.ts` says what to do instead.

**Source.** Fail loudly (crash-only); observability for unattended processes.

### F. Tests, comments, language

#### R20. Tests specify requirements, not implementation · O N A

**Rule.** A test's name states the rule in plain words. A bug-fix test fails
before the fix. Assertions are on observable outcomes: chat entries, refusals,
bytes on disk, sends recorded by `fakeRuntime`. A test fails if the code under
test is deleted or inverted. Tests are hermetic: temp directories, injected
clocks and SDK fakes; no dependence on `.git`, `~/.ssh`, an installed `bb.app`,
the network or the real home directory.

**Why here.** The last review found tautologies, a duplicate and a test that
passed only because a path was missing.

**Check.** Ask which wrong implementation would fail the assertion. Run the
suite from a copy without `.git`. `rg -n 'homedir\(\)|\.ssh' lib/*.test.ts`.

**Examples.**
- fixed: #10 (O16, O17, N25) (`2ca1d92`).
- live: O19. Tests fail in a copy without `.git`.
- reported: L23. Tautologies in `composerInput.test.ts` and
  `composerVoice.test.ts`; `v3.test.ts` links the real `~/.ssh`.

**Source.** Tests as executable specification; mutation-testing mindset.

#### R21. Comments say why, and cite nothing outside the repository · O N A

**Rule.** A comment states a reason, a constraint or a non-obvious invariant,
and is true of the code below it. It does not restate what the code does, and
does not cite spec sections, design documents, thread ids, test numbers or
local decision records that are not in the repository.

**Why here.** The repository is public; the old specs and decision records live
only in the maintainer's local notes. About 300 such references were just
removed.

**Check.** `rg -n 'spec v|design §|§[0-9]|acceptance test' --glob '*.ts'
--glob '*.tsx' --glob '*.md'`.

**Examples.**
- fixed: #12 (`49ff33e`).
- live: `lib/store.ts:69`, "acceptance tests 25 and 35".
- live: `docs/THREAD-ASK.md:3`, "Status: design … spec v3 sections 18–19",
  although the feature is built.

**Source.** Comments explain why, not what; a self-contained repository.

#### R22. Text the plugin writes is English; the user's content keeps its language · O N A

**Rule.** Everything the plugin writes is English: code, identifiers,
comments, UI strings and `aria-label`s, notices, CLI help, tool descriptions,
headers on messages to threads and agents, the seed, skills, docs, commit
messages and test names. Allowed exceptions: lexicons that recognise user input,
kept in named constants (yes-words, route stopwords, password keywords);
fixtures of user input in tests; the front desk's replies, which follow the
user's language; and two lines in the chat's language: the one over a card that
waits on the user (`lib/cardAsk.ts`) and the one about a routine that cannot
start (`lib/probeStall.ts`). A user's quoted words are passed on verbatim.

**Why here.** The plugin is public and neutral. A header in one language looks
foreign in a thread whose user writes in another.

**Check.** `rg -Pn '\p{Cyrillic}' ui lib server.ts skills docs --glob '!*.test.ts'`:
each hit is inside a lexicon constant or one of those two files.

**Examples (live, D2).**
- `ui/Chat.tsx:1554`, `:1563`, `:1570`: the "New messages" divider and the
  "To unread" button are in Russian.
- `lib/exchange.ts:106-134`: the ask header and source labels.
- `lib/route.ts:257`, `:276-277`: headers on routed messages.
- `lib/runtime.ts:449`: an English line that quotes a Russian word.
- `skills/agent-routines/SKILL.md`, `skills/agent-worker/SKILL.md`: Russian
  examples.
- allowed: `lib/ask.ts:113-114` (yes-words), `lib/route.ts:44-53` (stopwords).

**Source.** Separating interface language from content language; marketplace
neutrality.

### G. Limits on restrictions (owner's requirements, 2026-12-01 and 2026-12-02)

These three were given by the owner as requirements and were not put to a
vote. Where an older principle here (R1, R3, R5) or a passage of
PRINCIPLES.md reads narrower, these win; a reviewer applies them to every
change, code, prompt, skill, hook or doc alike.

#### R23. No restriction without a concrete harm; exactly three bans · Owner

**Rule.** Agents, their workers and routine runs have full capability by
default: everything the user's own BB thread can do. Exactly three things
are stated as rules in every brief, never done without the user's own yes: (1) a message to a person (a
payment or order that reaches one included), (2) private data in a public
place (a public repository, gist, post or package), (3) a delete of the
user's data that cannot be undone. Any other limit (a refusal, a block, an
approval prompt, an allowlist, a cap, a narrowed tool set, a word or
language filter) needs a concrete harm that it prevents, named in the change.

**Why here.** Limits added "to be safe" piled up until agents could not do
work the user had asked for and plugin hooks broke the user's own threads.

**Check.** Reject any change that adds or keeps a restriction without naming
the concrete harm it prevents (what goes wrong, to whom, how). "Defence in
depth", "might be abused" or "untrusted input" with no concrete outcome is
not a harm. A restriction that serves one of the three bans names which. An
existing restriction found without a harm is a finding to remove, not to
keep.

**Examples.**
- fixed: a hook that refused Cyrillic text in `bb agents ask` for workers
  off the plugin team (0.5.9).
- fixed: approval checks on technical work (creating task cards) relayed
  from the user (0.5.9).

#### R24. The user's ordinary threads are never restricted; no block-everything path · Owner

**Rule.** A thread with no agent that no routine started belongs to the
user. Plugin checks and refusals never touch it, in any project; they
apply only to agent threads, their workers and routine runs. When BB does
not answer whose a thread is, it is treated as a routine run: only the three
bans apply. Nothing fails closed for all threads.

**Why here.** A plugin reload left the thread lookup unanswered, the hook
failed closed, and every thread on the machine was refused almost every
command for about 15 minutes; nothing could recover it from inside BB.

**Check.** Reject any change that (a) adds a decision, refusal, prompt or
extra lookup on a path an ordinary thread takes, (b) turns a failed lookup,
a missing record, a timeout or a plugin outage into a refusal of anything
but the three bans, or (c) makes a non-ban call of any thread depend on the
plugin being up. Each needs a test: an ordinary thread passes every call
while the plugin answers; with the plugin down, every non-ban call passes and
a ban call is refused (routine rules). An agent thread or its subthread
whose lookup fails is treated as routine work, never as an ordinary thread.

**Examples.**
- fixed: the hook asked bb about the thread on every guarded call and denied
  on no answer (0.5.9: ordinary threads pass; no answer = routine rules).

#### R25. Workers run in auto mode; the user approves nothing by hand · Owner

**Rule.** Workers of agents and routines always run in the provider's auto
mode. No design uses accept-edits for them, asks the user to approve steps,
or needs the user to act in a worker's chat or a console. Workers are
limited by their brief, the provider's mode and the sandbox's scope.
ACP providers keep BB's accept-edits label only to carry
the provider's own auto session option; what counts is that the worker never
waits for an approval.

**Why here.** Accept-edits and approval cards stalled unattended work and
sent the user into worker chats to click through steps.

**Check.** Reject any change that sets or defaults a worker to accept-edits
or a mode that prompts, adds an approval card or prompt for a worker's
step, or whose done test needs the user to approve, click or type a command.
A grant for one of the three bans comes from the user's own words (their
turn, or their message quoted verbatim), never from a prompt in the
worker's chat.

**Examples.**
- fixed: `workerPermissionMode` offered accept-edits (0.5.9: auto only; a
  stored accept-edits reads as auto).

#### R26. Harness-agnostic: nothing in a provider's global configuration · Owner

**Rule.** No plugin code writes a provider's global configuration (for
example `~/.claude/settings.json` or `~/.claude/hooks`). Enforcement exists
only where it works for every provider: the plugin's own tools, CLI and
RPC refusals, BB's own options. A rule that only one harness can enforce is
a line in the brief, not code.

**Why here.** The protect hook (0.5.13–0.5.18) guarded Claude Code workers
only, annoyed the owner by living in the global Claude setup, and its
explicit allow skipped Claude Code's own auto-mode classifier; Codex and
ACP workers never had it (D-023).

**Check.** Reject any change that writes outside the plugin's own data
folders into a provider's configuration, or that adds a guard only one
provider honours. The one-shot removal of the old hook's leftovers
(`lib/hookCleanup.ts`) is the only code that touches `~/.claude`.

## Not adopted (one backer)

Kept for the next cycle; any of them can be adopted when a second author or a
reproduced bug supports it.

| Idea | Backer | Note |
|---|---|---|
| File schemas evolve forward-compatibly: new fields optional with a stated meaning for "absent"; no repurposed fields or removed enum values | O | Its quarantine half is in R10 |
| No module-level mutable state; runtime state lives on `Runtime`/`Store` (`lib/ask.ts:195` `tainted` map) | N | |
| One admission policy for unattended work: clock, `fire`, thread-failure and panel runs pass the same approval, floor, budget and slot checks | A | Partly covered by R12 and R13 |
| `fsync` before rename in `atomicWrite` | O | O itself left it to the architects |
| Record intent before crossing a boundary (send, spawn, relay) and settle it only from evidence about its key; keep an uncertain state visible | A | O and N cite its examples (A8, L2) under R7 and R9 |
| `server.ts` handlers only parse, call `lib/`, format and map errors; a new mechanism gets its own module instead of growing `lib/runtime.ts` | O | Example: D4, `bb agents say` decides the sender inline (`server.ts:1256-1258`) |
| Capability-scoped delegation: desk tools, worker workspace and permissions, real-path session reads, binding ownership, tombstones and inherited trust each grant only what the job needs; prompt-only worker limits are described as such | A | The "describe honestly" part is in R2 |
| A forward carries the user's entry verbatim with files, under a header naming its true author; confirmation cannot come from the turn that proposed the text | A | Verbatim forwarding is already PRINCIPLES 9 |

Lineages all three set aside: event sourcing and CQRS, DI containers,
coverage targets, microservices or a broker, databases (plain files are a
product rule), CRDTs.

## Decision rules

### Who decides

| Decision | Who |
|---|---|
| Code, internal mechanisms, file layout, refactors, tests, fixes that bring code back in line with PRINCIPLES or this file | Architects (the agents doing the work), after `bun run check` and an independent review |
| Technical specification within a principle: skill and tool wording, internal limits that do not loosen safety, docs that state facts | Architects |
| Rule text in PRINCIPLES or this file: rewording it, tightening it, removing what is outdated or duplicated | Architects, after `bun run check` and an independent review (PRINCIPLES opening paragraph). Anything important in the change, which is the next three rows, goes to the owner first |
| **Product**: what the user sees or can do, new or removed features and commands, defaults users notice, loosening any PRINCIPLES rule | Owner |
| **Privacy**: what data leaves the machine or syncs, memory defaults, what the sensitive-data filter promises, who counts as the user for authority | Owner |
| **Money**: defaults that raise spend or quota (default models, `maxWorkers`, routine budgets, ask limits) | Owner |
| Push, release, marketplace submission | The owner's explicit word |

The owner is asked only about product, privacy and money, with the concrete
options and what each changes. Until the owner answers, the discrepancy is
documented and nothing widens authority, disclosure or spend.

**Disputes between architects**, in order: evidence (a failing test, a grep, a
live check) wins; then the majority of independent reviewers; then the text of
the matching principle; then the coordinator decides, writes down why, and
picks the simpler, more reversible option.

Applied to the open items of the last review: D2 (Russian strings), D6 (skill
conflict, fix `agent-discovery` to match the code) and D7 (renames) are the
architects'. D1, D3 and D5 are the owner's. D4 splits: the architects make the
`say` help text match the code now; the owner decides whether a terminal call
with no BB thread counts as the user.

### Source of truth for each kind of fact

| Kind of fact | Wins | Must agree, fixed in the same change |
|---|---|---|
| Product guarantees (always / never) | `docs/PRINCIPLES.md` | Code, seed, skills, REFERENCE, README. Code that breaks one is a bug; if the rule is outdated, the architects change it. If the change loosens a rule, the owner decides |
| Engineering rules for reviews | This file | Reviews, PR descriptions |
| What the installed version does | The code at a named commit, traced through its entry point | REFERENCE, README, skills. A divergence from PRINCIPLES is a bug or a proposal, never a reason to change the docs to the bug |
| RPC and tool argument shapes | `contract.ts`; the tool schemas in `server.ts` | `ui/`, REFERENCE, skills |
| Persisted file shapes | `lib/types.ts` and its parser in `lib/store.ts` | REFERENCE "Where things live" |
| Limits, defaults, setting keys, CLI flags | The code constant, settings schema or `cliCommand` definition | PRINCIPLES (product-level numbers only), REFERENCE, skills, seed, README, PLUGIN_OVERVIEW |
| What the model is told | The text that matches the enforcing code (R2). If no code enforces it, PRINCIPLES wins and the missing check is a bug. Seed and skill do not rank above each other: the one that contradicts the code is fixed | Seed, skills, tool descriptions |
| A feature not yet built | Its design doc while its status says "design" | Once built, code and PRINCIPLES win and the doc is marked implemented or folded into REFERENCE |
| User-facing claims | Nothing: README and PLUGIN_OVERVIEW rank lowest and must be true of the code | |
| Why a decision was made | Local decision records | Never cited as a rule in the repository; a rule that matters is written into PRINCIPLES or this file |

Procedure: name the kind of fact, apply the row, correct every derived copy in
the same change, and stop for the owner only when the fix loosens a product,
privacy or money rule.

### When a test is needed

Needed (the change is incomplete without it):
1. A bug fix: the test fails before the fix.
2. Authority, taint, confirmation, sandbox isolation: the allowed path and each
   refusal (R1–R4).
3. A limit or budget: at the cap, cap plus one, and again after a reload.
4. A state-machine transition or new terminal path (R9).
5. A parser of external input (file, event payload, CLI options, time phrase),
   with a broken-input case (R10, R13).
6. Time arithmetic: zones, DST gap and fold, month ends.
7. Idempotency: the event or retry replayed twice (R7).
8. Delivery across a boundary: failure injected between the two writes, then
   restart (R7, R9).
9. Guards on public content: owner data, pronouns, language, doc drift.

Superfluous (reviewers ask to remove it):
- A test that restates a constant or compares a value with itself.
- A test of zod, Bun or BB SDK behaviour, or a duplicate of an existing test.
- A snapshot of prompt prose or UI markup when one targeted assertion would do.
- A test for a comment, wording, rename or dead-code deletion: the type checker
  and a grep are enough.
- A test that passes because of the environment (missing `.git`, missing
  `bb.app`).

Layout, scroll and read-state behaviour are checked live in the browser and
recorded in the change, not with unit tests. A live BB check is also required
when queue semantics, provider availability or plugin reload decide the
outcome. A live check that could not run is reported as not run, not as passed.

### Language

The plugin is English only (R22). Reports, decision records and notes for the
owner may be in the owner's language, but they stay outside the committed tree.

## Proposed changes to PRINCIPLES.md

Nothing below is applied; PRINCIPLES.md holds as written until a change is
accepted. Backers in brackets. "Architects" means a rewording without a change
in behaviour; "owner" means a product, privacy or money decision.

Status, 2026-11-30: rows #1, #2, #3, #4, #9, #13, #14, #18 and #19 are applied
to PRINCIPLES.md (additions only, worded by a vote of the three reviewers);
#8 was applied with D4; #12 was settled by D1 (the text stays, the filter was
widened); #10 is moot after D6. #5 and #16 are code fixes. #6, #7, #11, #15
and #17 stay proposals.

The owner answered these rows:

- #1: the architects may edit the rule text themselves; anything important is
  taken to the owner. Applied to the opening of PRINCIPLES and to "Who
  decides" above.
- #7: the behaviour stays. The proposed sentence is now in §7.
- #8: `bb agents say` stays. Threads outside the plugin use it to hand a
  message to an agent. It never writes in the user's name: the sender is the
  thread or the command line, it cannot authorise an outside action or save a
  note, and the chat shows it as an incoming message.
- #12: addresses and health facts are allowed in notes, for every agent, and
  stay local-only; secrets and card, account and document numbers are still
  refused (§11, `lib/sensitive.ts`). This reverses D1 for the refusal; the
  patterns stay, to keep such notes off shared memory.
- #14: nothing to change: a new agent already copies its notes once shared
  memory is set up (§13).
- #15: no frequency limits are wanted, only limits against runaway cost. The
  routine concept is being redesigned around a cheap check that signals normal
  work; §14 changes with that work, not here.
- #16: which model draws images is the user's own routing rule, not a
  principle. No exception is added to §15.
- #17 stays a proposal, as do #6 and #11.

| # | Where and quote | Problem | Proposal | Decides |
|---|---|---|---|---|
| 1 | Opening: "a change that breaks a rule here changes this file first" | Does not say who may change the file or what wins for non-invariant facts [O A] | Add: "Loosening a rule needs the owner's approval; tightening it or rewording it to match the code does not. Limits, defaults and shapes are owned by the code; this file quotes them. Engineering rules: REVIEW-PRINCIPLES.md." | Owner |
| 2 | §2 "only the plugin's `agents_*` tools: answer, start work, tell or stop running work, route a message, ask one short question" | The list is incomplete: notes, find, peek (which reads content), recall, agent and thread asks, routines [O N A] | "It uses only the plugin's `agents_*` tools: dispatch, routing and asking threads, discovery and read-only peek, notes, routines and asks to other agents. Commands, files, the web and edits are a worker's job." | Architects |
| 3 | §3 "Every message gets an answer." | The seed tells the front desk to stay `[[silent]]` on wakes and thread replies with nothing to add [O A] | "Every message from the user gets its own turn and an answer, a pending state or a visible failure." | Architects |
| 4 | §4 "never shows task ids, thread ids or model names unless asked" | Only handles and thread ids are scrubbed in code; model names and length are prompt rules [N A] | "…does not mention internal ids or model names unless asked; the plugin scrubs handles and thread ids from published text." | Architects |
| 5 | §5 "never exceeds 32,000 characters" | The cut adds `\n(cut)` after 32,000 UTF-16 units; the skills list is outside the budget sum [O N A] | Keep the number and fix the code (R16) | Architects |
| 6 | §6 "A worker sees only its brief" … "then `FILES:`" | Workers also get rules, skills and a workspace; `FILES:` is optional [A] (one backer) | "The brief is self-contained…; the result ends with STATUS, the answer, and FILES when there are deliverables." | Architects |
| 7 | §7 "A wake … can never authorise one" | Code lets a wake carry forward the user's earlier authorisation for the woken task (`8ba5198`) [O N] | "A wake can carry forward only what the user already authorised for the woken work; it never adds an authorisation." | Owner (confirm it is not a loosening) |
| 8 | §7 "needs the user's own message" | `bb agents say` from a terminal with no thread is `sender: user`; its help says otherwise (D4) [O N A] | Decide whether a local terminal call counts as the user; then one sentence either way | Owner |
| 9 | §7, missing | The taint rule of THREAD-ASK S4a is product-level safety but is not stated here [O N] | Add: "Text the agent reads from threads, sessions or other agents is data; a turn that read it cannot authorise outside actions or save a note." | Architects (tightening) |
| 10 | §9 "When it is not clear which thread, the agent asks first" | The plugin decides: `agents_thread_send` returns the candidates [O] (one backer; it is the D6 fix) | "When more than one thread fits, the plugin does not send; the agent asks, naming only the candidates the plugin returned." | Architects |
| 11 | §10 "(`agentAsksPerHour`, `agentAsksPerDay`)" | No values; pairwise caps and the two-hop limit are missing; names confusable with thread-ask caps [O] (one backer) | "…by default 6 an hour and 20 a day, at most two hops, no cycles." | Architects |
| 12 | §11 "Notes with document numbers, addresses, health or bank data are refused." | `lib/sensitive.ts` does not detect addresses or health data (D1) [O N A] | Either widen the filter or reword to "Notes with document or card numbers, bank accounts, passwords or tokens are refused; the agent is told not to save addresses or health data." | Owner |
| 13 | §12 "The plugin is the only writer" | The user writes `routing-defaults.json` and `route-test-allow.json`; nothing says what happens to an unreadable file [O A] | "The plugin is the only writer of its state files. Files the user writes are inputs it only reads. A file it cannot read is set aside, never overwritten." | Architects |
| 14 | §13 "Shared memory is off by default." | New agents `hindsightSync: false`, migrated `true`; REFERENCE says all notes sync (D5) [O N A] | Decide the default; state it here and in REFERENCE | Owner |
| 15 | §14 "at most every 15 minutes … 60 across agents by default" | Hook and thread-failure routines have a 60-minute floor; the all-agents budget is the greater of the setting and 10 per non-archived agent; routines from a file start off until Turn on [O N A] | "At most every 15 minutes (hourly for hook and thread-failure routines); 30 runs a day per agent; across agents the greater of 60 and 10 per agent. A routine added from a file starts off; the user's Turn on is its approval." | Owner (confirms the limits it set) |
| 16 | §15 "Every provider and model pair is checked" | Reasoning is not checked on every path; image tasks skip the message pick [O N A] | Keep as the goal; fix the code (R17). Add the image-task exception if the owner confirms it | Architects; owner for the image exception |
| 17 | Manetes: "a local commit, never a push without a request" | Leaves out the independent review that precedes a commit [O] (one backer) | "…checks, an independent review, build, reload, a local commit…" | Owner |
| 18 | §16 "Nothing about the owner is built in." | Fine as a rule; the language rule is missing [O N A] | Add principle 17: "Everything the plugin writes is English; the front desk answers in the user's language." | Architects (D2 already settled by the language rule) |
| 19 | "Reading state": "does not jump while the user reads" | Checkable only live; loading history adds rows above [O A] | Keep; add "(checked live in the browser)". Optionally: "Earlier history and new results keep the visible reading position." | Architects |
| 20 | §7 "checked on the strict list"; "Messages to people, payments, public posts and forms on third-party sites still need the user's own message" | Narrower than §18 and R23: technical work needs no approval; only the three bans need the user's yes [owner 2026-12-02] | Applied (owner 2026-12-10, AGT-270): §7 now says technical work never waits for approval; only the three bans need the user's own yes. The question check, `RULE_1` and the never-ok lists are gone from the code. | Done |
| 21 | §9 "a separate model checks each message first … a stopped one waits for the user's \"Send anyway\"" | The user's BB threads are their own, not people; a check that stops the send adds a step for the user (R23, R25) | Applied (owner 2026-12-10, AGT-270): §9 has no model check; code stops only a repeat within the hour; a routine's run passes its result into any of the user's threads (a probe run only into its list, D-043); a BB route that reaches a person goes through ban 1 | Done |
| 22 | §14 "It is kept off the plugin and other repositories by … the owner's PreToolUse hook …" | Resolved by D-023 (AGT-324): the hook is gone and §14 now reads "Routine work runs in the provider's auto mode … the brief states the three bans." | Done | Owner |
| 23 | REVIEW-PRINCIPLES R5 "refuse or take the most restrictive value" | Read alone it allows a block-everything path (R24) | Fold the R5 «Scope» paragraph into the rule text | Owner |

Related fixes outside PRINCIPLES.md, for the architects: mark
`docs/THREAD-ASK.md` implemented and drop its external references; translate
its S5 template; fix `skills/agent-discovery/SKILL.md` steps 2–3 and the last
line of `skills/agents/SKILL.md`; make the `say` summary match the code (R22).
