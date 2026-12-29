import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { testPlan } from "./test-area.ts";

// Fifteen regressions cover front-desk provider changes, outbox recovery and legacy Retry.
// Two more cover concurrent section folds and request-status ownership.
// Eight cover worker continuation, authority and delivery.
// Three cover grouped delivery and edits to text or attachments after a lost reply.
// Ten net regressions cover shared sources, admission, replay, retention and reservations.
// Three cover verified archive replay, edits and migration of legacy subscriptions.
// Four cover mailbox consent, queued dispatch, legacy enrollment and bounded WhatsApp replay.
// One covers the original time filter of a WhatsApp replay page.
// Five net regressions cover verified owner continuations and their delivery.
// Three cover reviewed short confirmations, file or review changes, and the card CLI path.
// Five cover connection history, late DMs, decision expiry and delivery receipts.
// One covers case thread allocation, reconciliation, and concurrent replay.
// One covers the addressing and recovery of repeated card reviews.
// AGT-433 consolidated redundant test files and added targeted review/probe/routing regressions.
// One covers the AGT-447 fold threshold; four the AGT-448 compact result card and
// its wake line; two its retelling guard and the note refusal in a wake.
// AGT-449: nine cover routine changes from a wake, patch saves and `routine update`.
// AGT-438: three cover the running work line (state, no command text, one
// layout at every width) and the beta-vs-main release check.
// One more: a beta that would drop an installed change is refused (AGT-438).
// AGT-458: five cover the gate's security step and the public-repo audit attestation.
// AGT-459: one covers the --brief-file folder, type and size guard; AGT-460 one
// covers a blocked or outside-changed routine, which only the user unblocks;
// AGT-461 one keeps the denylist secret out of every step that installs packages;
// AGT-446 one keeps cross-spawn at 7.1.2 or later in the lockfile.
// AGT-406: nine cover the user's push (no verdicts, the desk's words, the chat's
// language, one per event, BB quiet on agent threads, the silent-desk template,
// a failure, a late reply).
// AGT-462: four cover internal codes in text for the user (the display net, the
// owner's example, the desk rule with pushes, and briefs that keep their ids).
// AGT-466: eight cover the card status the plugin moves (rules and keys, the
// lifecycle, failed and hand-moved cards, Done and rework, brief links, no card,
// the user's DECISION) and the release that names cards it did not move.
// AGT-441: five cover the Reply target check of tell, start and thread send and a
// step card's reply; AGT-442 three cover Done closing a step, the case's thread and its nameless-reply gap.
// AGT-468: five cover the agent's home folder (fallbacks, shared planning and the
// writer lock, a handover from elsewhere, routine lineage, a fresh start and a
// continuation of older work).
// AGT-376: four cover the browser kept until the turn ends, a note held for an old
// thread, and the user's word passing the queue and the worker limit.
// AGT-467: nine cover "Move to section" for any thread and the paths that no longer
// move it back (same-section tell, a matter's use 2, reopen and successor, a new
// worker or desk thread, the work-thread switch off, the user's place).
// AGT-337: three cover the browser paused at a task's end (not on a question or under a
// sibling, quiet with an older VM plugin) and a later browser use keeping it (AGT-376).
// AGT-337: one more checks that reusing a finished browser matter does not pause it.
// AGT-469: one covers a section without a communicator under enforce (a request
// each way, its threads and agent cards).
// AGT-471: eleven cover the user's own words answering a question only the user
// answers (their turn, userWords, a closed record, the desk's relay), the refusal
// that keeps the question with the top agent, and cards that stay the old way.
// AGT-270 (SPEC v4): twenty cover the ban check: commands by code, free text by
// one narrow model call, its failure policy, and what still stops (people,
// payments, publications, deletes).
// AGT-471 (Security's highs): two more: an older user message, a worker's relayed quote.
// AGT-471 (Security's review 2): two more: userWords in a tainted turn, one message for one question.
// AGT-471 (Security's review 3): three more: userWords in a routine wake, a tainted
// work's wake and a tainted request.
// AGT-471 SPEC v2 (D-093): five more: a yes to the first ask never answers another amount,
// recipient or matter under a new id; the same text under a new id needs new words; the
// message that answered the first ask never answers the second.
// AGT-471 (Security's review 4): seven more: probes A-D of the review (one message, one
// question on the tell path too; the relay counts after the id reached its holder), the two
// parallel pairs, and a holder other than the agent the user wrote to.
// AGT-270 (real-Claude check, 10.12): one more: our own agent-talk tools are no message to a person.
// AGT-479 (D-094): thirteen more: one proof of the user's consent.
// AGT-492 (D-096): ten cover Edit in the Routines panel (routines.save, the form's
// diff and checks, a probe routine's approvals kept).
// AGT-501 (D-098): three cover the one right-hung header line of a chat message.
// AGT-505: one proves a Telegram reaction (hidden edit) starts no probe run.
// AGT-503: two cover a finished worker woken by its own background task.
// AGT-501: five cover the held interim turn and the amended result of a self-wake.
// AGT-509: +2 for the Telegram stream watch list (lib/tgWatch.test.ts).
// AGT-504 (D-100): +14 for the front desk: its resolver, the one asker turn, the
// typed answer, closing every copy, steps and approvals there, agents_choice
// for another agent's request, returns shown open, and the one «Agents · N» line.
// AGT-511: one covers the routine run's split brief (same first message, data file, off).
// AGT-506 (D-101): +9 for a question's life: a reply closes it, history heals,
// the same request's card closes from another chat, copies close together, ✕,
// «Later» on a desk and a worker card, gone work and a ✕ told again.
// AGT-510 (D-103): +4 for a block as a question with Разрешить / Не надо (lib/blocked.test.ts, questionRoute).
// AGT-513: +12 for the Neon front desk: its auto mode, a read allowed by full path,
// secrets and unknown paths refused, the «neon» name (six), and the six cases
// Antigravity+ adds to the spawn-mode table.
// AGT-515: +7 for a cut result: its mark and the wake rule (three, lib/wakeCut.test.ts),
// the cut reply quote, a forward past 18,000 and past 30,000 characters, an amended result.
// AGT-516: six delivery regressions (verbatim start and tell, card retry and
// deduplication, source provenance and private overflow).
// AGT-518 (D-107): +6 for a newer routine run replacing waiting ones (lib/routineSupersede.test.ts):
// the three-run incident, a refused and a failed start, other work left alone, the 24 h expiry, dismiss/close.
// AGT-511 (D-108): +8 for the cacheable brief order (lib/workerBriefCache.test.ts, one routine
// and one successor test): background order, shared prefix, TELL, overflow, continuation, note ties.
// AGT-519 (D-109): +5 for approval cards that reach the user whole (lib/cardApproval.test.ts):
// the 2 600-character escalation, a passed 700-character card, backticks and cardBans, the
// 45 000-character overflow file, clipWords/inlineCode.
// AGT-453 / AGT-452 / AGT-450: +7 for iOS composer maxHeight & scroll reset, voice start/status
// labels (lib/composerInput.test.ts), and sidebar scroll reveal & auto-expand (lib/sidebarScroll.test.ts).
// AGT-524 / AGT-527: +3 for compact task card widget preview/navigation (lib/taskMention.test.ts)
// and antigravity-plus (Neon) allowed for kind: code workers (lib/permission, workerModel, agentWorkerModel).
// AGT-524 (Designer review): +2 for expanded task card inside WorkResultText (lib/resultPreview.test.ts)
// and collapsed preview blank-line compaction (lib/taskMention.test.ts).
// AGT-528 (D-110): +1 for compact sidebar date labels (lib/agentOrder.test.ts) alongside
// updated RunningBar/elapsed checks (lib/runningBar.test.ts, ui/format.test.ts).
// AGT-529 (D-111): +6 for live manifest skill filtering, configure() failure isolation
// (lib/pluginSkills.test.ts), and doctor missingPluginSkills reporting (lib/doctor.test.ts).
// AGT-530 (D-112): +7 for fence-aware DETAILS: parsing (lib/turns.test.ts), push/desk separation
// (lib/push.test.ts), preview/quote/shownBefore/stateblock (lib/reply.test.ts), and AGT-447 boundary (lib/resultPreview.test.ts).
// AGT-532: +6 for strict-JSON UI RPC payload builders (sectionsSaveInput and setBindingWrite in lib/uiRpcInput.test.ts).
// AGT-534: +8 for credit signal normalization, desk and worker chains, strict and empty
// rows, persisted switches with lost acknowledgements, recovery of a result wake, and replay across providers.
// AGT-541: pinned Gmail 404, 214 available messages, new arrival and recovery across restart.
// AGT-534 v2: +8 for bound reserve reuse, probe scope, quota evidence, four ten-event replay scenarios and lease fencing.
// AGT-23 / AGT-523: +5 for independent dwell deadlines, legacy pagination, report
// ownership, actionable choices and a two-branch summary with a late correction.
// AGT-543: +6 for both completion orders, wake, actions, routine isolation and replay.
// AGT-543: +2 for partial overlap and distinct versions, links and file targets.
// AGT-534 v2.1: +8 for routing, strict model, local steps, read-back, owner races, isolated checks, limits and false success.
// AGT-534 review: +4 for lost writes, reuse, rejected launches and validation dependencies.
// AGT-545: +5 for language provenance, writer admission, auth and durable continuation.
// AGT-545: manual retry across three providers and confirmed sign-in after restart.
// AGT-534: +4 for stale plans, sibling validation, independent replies and routed queue order.
// AGT-546: +6 for publication order, mixed replies, delivery restart and fallback confirmation.
// AGT-534: +1 for revoked independence before and after draft preparation, including restart.
// AGT-545: one cross-agent correspondence test with two card hops and a follow-up.
// AGT-546: +1 for unmarked facts and technical details after a failed dispatch.
// AGT-545: +1 for owner-selected greetings and closings with preserved quoted text.
// AGT-546: +2 for rejected content labels and the receiver's crash boundary.
// AGT-545: nested correspondence and short owner requests through START and TELL.
// AGT-546: +1 for confirmed facts delivered independently of the worker.
// AGT-548: +3 for keyed recovery, legacy upgrade and overlapping revisions.
// AGT-545: inline and ambiguous correspondence through START and TELL.
// AGT-548: recover after a transient capability failure without restarting.
// AGT-545: rejected draft replay before publication.
// AGT-546: checker outage with and without a previously published fact.
// AGT-546: 20 restored utterances, with and without details, independent of the model.
// AGT-545: phrase-level English/Spanish evidence and ambiguous tokens.
// AGT-546: field provenance across restart, unmarked observations and passive status verdicts.
// AGT-546: both event orders across START/TELL, silent/progress and checker availability.
// AGT-549: two recovered beta.12 regressions for host account identity and retry after closed preflight.
// AGT-552: seven cover a routine that never stands still over a case (no permanent thread,
// AGT-559 (D-125): +10 for the user's yes: the declined desk command explained, the tap carried
// to the worker, a refusal after it, the work folder and shell variables in a delete.
// a delivery in doubt, a check without evidence, a write in doubt, the end of the wait
// with and without a resumed turn, a message in an ended run).
// AGT-558 (D-124): +5 for inherited models: a task that kept an old model, a recorded choice,
// a wake that waits for the desk's new session, a manual retry and the load migration.
// AGT-556: +12 for the clean chat: ten cover its two layers and the one «Activity»
// block (lib/chatTier.test.ts: a busy stretch that is seven rows, what never
// folds, card pointers, the VERDICT line, decisions, notices, a day change), one an
// answer block that never crosses the user's message, one a pending card its task moved past.
// AGT-559: +1 for a command that only reads files, whatever the files are called.
// AGT-557: +7 for lasting threads by the user's word: another agent's shown thread, the
// tidy command with its undo, and four for what a worker's thread shows (lib/threadMessage.test.ts).
// AGT-564: +6 for the clean chat's leftovers: one result per work, stopped work (its line and
// who stopped it), settled approvals, the list preview, one language for every page.
// AGT-563: +5 for a probe run's quiet answer: no record, part recorded, in doubt, `done`, scheduled.
// AGT-561: +19 for independent checks that see the pages and always end: the fingerprint
// shared with the ingest script, page files and their limits, the narrow read rule and the
// copies, each ending of a check, recovery after a reload, drafts, the run's line, a case thread.
// +1 more: pages go to another provider only when the worker's own is at its limit.
// AGT-549: +1 for a chat that crosses the window limit without remounting its rows.
// AGT-563 (D-130): +24 for a case's current thread: which thread fits and why not, each
// change of it (renamed, moved, hidden, archived, replaced), rebinding, delivery into work, joined records.
// AGT-560: +1 for the attachment type from the live stream to the decision, once.
// AGT-559 (D-134): +6 for command cards an agent decides: three real commands with a foreign
// step put in, a sender's name, deletes in every shell shape, label lines, the fence, the route.
// AGT-556 (D8): +8 for one answer instead of a returned result and the reply that repeats it
// (lib/chatReturn.test.ts: SPEC v2 acceptance 15–19, short and late returns, the desk's sentence).
// AGT-549: +2 for an older page that keeps what they read on it: the window's reach and its far edge.
// AGT-568 (D-136): +26 for a probe's run that cannot start (lib/probeStall.test.ts): each refusal
// tried again as one run, starts in doubt and found late, the Money case, what the user is told
// and when, the count of failures; one test of the old manual close went.
// AGT-559: +1 for a text given to another program, which sets no variable of the command.
// AGT-563: +2 for a case whose queue is empty: it stays its agent's, the next update arrives.
// AGT-572 (D-138): +15 for updates of a case without a thread (lib/caseOpen.test.ts): one thread
// opened once, also after a lost answer; an event told twice; release and restore; the brief
// and the commands.
// AGT-559 (D-137): +1 for deletes after a `cd` or in the thread's storage, and the ways around.
// AGT-559: +1 for a command quoted in a note that is only written down.
// AGT-574 (D-140 – D-142): +18 for the visible reply (every answer a message, the hand-off line, push on
// the first and the closing one, a return under the answer that carries it), the reset by the
// window and the chat's own start, card work that goes on in its thread, and the English guard.
// AGT-576: +2 for a whole report before a late provider error (lib/workerReportedEnd.test.ts).
// AGT-578: +2 for a mail without Gmail's preview: a failed read, and a queue that waits and then wakes.
// AGT-577 (D-144): +13 for a request between agents as the assignment (lib/handoffKinds.test.ts): the
// order of its blocks, letters, long replies and results, no words of the user, a result left
// out, one root per message, the shared sentences; the owner's own hop unchanged; one for the stats.
// AGT-559: +1 for a delete over the words its own loop lists.
// AGT-577 (D-145): +6 for the work other agents do on the same message (lib/ledger.test.ts).
// AGT-577 (D-146): +7 for the order «after X» (lib/after.test.ts); +11 for what its
// review found (how a result came about, one wake per end) and for a request taken back from each state of its work.
// AGT-576: +2 for the same end of the agent's own chat turn (lib/deskReportedEnd.test.ts).
// AGT-585: +10 for one text told for several events of a run, in a case's own thread and in an
// agent's work: one turn, other texts and runs, steps owed, a limit, an unknown outcome.
// AGT-588 (D-148): +21 covering all 13 SPEC v2 scenarios (lib/routineCardApproval.test.ts):
// scheduled routine auto-approval vs external probes, bound-probe routines, event triggers,
// missing run/routine records, fromRoutine, taint/startOrigin, cross-wake, inter-agent, bans,
// unknown turn, and non-card questions.
// AGT-589: +2 covering structured provider errors / streamed INVALID_ARGUMENT (code 400) notices
// never promoted to completed or details, and one-time freshDesk recovery with Retry fallback.
// AGT-590: +2 covering explicit sectionId when detaching parentThreadId: null under BB PATCH rule
// (section + keep in matterPlacement, and replaced worker with place + front-desk parentThreadId).
// AGT-591 / AGT-592: +4 for unified visible persistent thread rules and case-step unpark/anonymous quota.
// AGT-593 (D-150): +2 for partial-record probe `done` and preserving worker report/files/details on `blocking`.
// AGT-594: +3 for antigravity-plus page vision with anonymous quota (gemini-4-neon/gemini-helium), non-PAGE_PROVIDERS fallback, and direct/fallback gemini-helium task start.
// AGT-595: +1 for rechecking stale limits.json and journal.book entries against live provider-usage and preserving real 100% fallback.
// AGT-597 (D-151): +2 for a case step that another routine registered first: in a case's thread,
// also after the sender's task is pruned, and in a run of its own.
// AGT-596 (D-152): +12 for a run that waits only for its own steps: free slot, timer of the limit,
// one report, quiet stays quiet, delivery and its steps after the run is gone, doubt told per send.
// AGT-600 (D-153): +25 for a reply that stays with its work: +12 the tie, the refusal and the
// left-out message, +12 the works button (words, files, a restart, another chat, no consent),
// the card mark, requests to other agents and the follow-up search, +1 a shared card.
// AGT-601: +2 for the WhatsApp store's watch: a read without the bridge wakes nothing (a write
// still does), and a storm of file events is read about once a minute with its last event kept.
// AGT-605 (D-155): +18 for a thread that cannot be read (lib/eventsUnread.test.ts, one in
// lib/probeStall.test.ts): pages over BB's limit, no nudge, restart or failure of work or desk,
// one line after 10 minutes, the late result once, interim text and a failed turn not judged.
// AGT-604: +5 for an older plugin copy that writes nothing after a reload: first start, every
// snapshot save, a write overtaken by close or a claim, two reloads, 100 reloads at random points.
// AGT-602: +4 for a probe reader that one chat cannot stop: a chat new to a dynamic list, a real
// loss held alone, catch-up over more than four chats, and what the user is told.
// AGT-610: +9 for quota reads at the same time (lib/recovery.test.ts): starts that keep their model
// with one read, a limit booked meanwhile, a newer reading, a shared failure, another model, the
// words of a parked work, a queued dispatch that never waits for a start's read, and a limit seen
// while the account was looked up.
// AGT-606 (D-157): +6 for the domain guard (lib/releaseDomainGuard.test.ts): planted hits, what is
// not a hit, text of a brief, case files and imports, counts against the baseline, --update.
// AGT-602 (D-164): +3 for a chat without a mark (lib/probe-reader.test.ts): an evicted message and
// an evicted edit are replayed, a new chat is not held, dead pages do not starve another reader.
// AGT-604 (second round): +6 for a replacement that fails to start: after its load, in it, before
// its claim; its chat records kept; no access or pause change without the place; an unreadable mark.
// AGT-602 (R23): +4 for a chat without a mark whose one direction only can be restored: its edits
// arrive and its messages stay held, an edit nobody would get holds nothing, several edit pages are
// judged together, messages arrive when the edits have no proof.
// AGT-604 (D-168): +1 for the wait before a beta install (lib/releaseWaitIdle.test.ts): a failed
// call, an empty or malformed answer and an agent without its counter are never «quiet».
// AGT-605 (R22): +6 for an unread desk whose newest event is old: Retry for a sent and for an
// unconfirmed message; the stop after 30 or 10 minutes for a sent and an unconfirmed message, a
// wake and another agent's message, with the next message sent and a late answer shown once.
// AGT-602 (D-175): +1 for a replay page whose digest does not match (lib/probe-reader.test.ts):
// it is empty only when the archive answered and holds no row left to deliver.
// AGT-606 (WP1): +2 for a routine's sections and required outcomes (lib/route-flow.test.ts): every
// change raises the revision and clearing returns the old hash; refused lists and ways in.
// +3 for its review (W1-W4): who changes the thread list or signs an outside change once sections
// are set, a reordered list is no change, a routine with sections does not move to another agent.
// +1 (W5): the user's own save signs rules written outside the chat only when it states them.
// AGT-611: +14 for the overview's list of work (lib/houseWorks.test.ts): a read question stays,
// one row per question, put off, failed and late rules, waits, order, agents left out, the page,
// and its reads of the workers' threads (30 s cache, a failed read claims nothing).
// +6 for its review (R19, R20): a batch is not hidden by a later run, a wait with an unread thread,
// the newest of many events, a turn just started, one shared read per thread, the page alone reads.
// AGT-622 (D-198): +5 for a held delivery in a run's report (lib/routineCaseSteps.test.ts): evidence
// that does not match its input is not remembered, the plugin's own line starts no language retry,
// a corrected report keeps the line, a wait that ran out keeps it, a run with nothing new stays quiet.
// AGT-606 (D-200): +2 for the routine's send rules in the panel (lib/routines-view.test.ts): the lists
// and the approval carry them past the contract; a row, the approval block and an archived agent's row show them.
// AGT-622 (D-205): +2 for an unconfirmed hold that an old-form handover no longer overwrites
// (lib/caseBinding.test.ts): six variants keep the hold and send once; other holds behave as before.
// AGT-606 (WP6): +8 for `independent-check` (lib/check.test.ts): who may ask and who answers, limit and
// unknown quota, no usable answer, one deadline, stored answers, insufficient, pages, changed pages.
// AGT-606 (D-211): +1 for a model excluded from independent-check under each of its catalog names
// (lib/check.test.ts): for the caller and for avoid, on a fresh run and on a stored answer.
// AGT-606 (WP2): +3 for the state file (lib/recovery.test.ts): a delivery and a quota update keep each
// other's changes, the loaded plugin finds the file, no registered location opens nothing.
// AGT-605 follow-up: +13 for how an unread turn ends (lib/eventsUnread.test.ts): the next message
// waits for the answer (2), the end of the wait (2), a desk gone (3), a failure told late (2),
// a gone thread with a send pending (2), a routed message, a desk at its limit.
// AGT-605 (R24, R25): +5 for the checks of an unread desk outside the agent's queue: a lookup and a
// read that get no answer (2), a late answer that changes nothing, a missed idle event; and the
// message after the one that followed a stopped turn.
// AGT-605 (R24, R25): +6 for the checks of an unread desk outside the agent's queue: a lookup and a
// read that get no answer (2), a late answer that changes nothing, a missed idle event; the
// message after the one that followed a stopped turn; one Retry for a desk gone in mid-turn.
// AGT-605 (R3, R24, last pass): +3 for the rows of the minute reread, applied without a second
// read that hangs or fails (2), and dropped when a newer read failed and they hold no end.
// AGT-606 (WP3): +4 for a routine's own send (lib/send.test.ts): a mixed group at dispatch, a late
// start of the first of two copies, the bounds of the owner's say, no right without sections.
// +4 for its review (P1-P5): proof before a second copy, a run keeps the rules it started with, a
// desk message kept as sent before it goes, a held question bound to its run's sections.
// AGT-606 (WP5): +3 for the outcome of every message (lib/send.test.ts): a record is whole and
// final, a run that ends right after a start, a long report with none recorded.
// AGT-606 (panel): +1 for a routine's thread list shown next to its sections (lib/routines-view.test.ts).
// AGT-606 (WP4): +10 for a send that opens a thread or goes into work (lib/workSend.test.ts): a
// refused or doubtful opening, the slot, permissions and later revisions of the work after a refusal,
// a busy answer, a drop and a resend, work that moves to a new thread, targets that take none.
// AGT-625 (P11): +1 for work with no send and no revision number (lib/workSend.test.ts).
// AGT-627 (lane A): +7 for the overview's bar, a failed row's Retry and Close and the stops
// (lib/houseView.test.ts, 6), and a failed run a later run made good (lib/houseWorks.test.ts, 1).
// AGT-627: +7 for all threads (lib/houseThreads.test.ts, 5) and all saved (lib/houseStars.test.ts, 2).
// AGT-627 (review): +4: Close and Retry of changed work (lib/recovery.test.ts, 2), a run's cause kept
// on its work (lib/houseWorks.test.ts), Escape in the overview's lists (lib/switcherKey.test.ts).
// AGT-631: +10: a turn's tokens per provider shape, restarts and repeats, an uncounted start, a stop
// before the state's save, the desk's, a worker's and a check's lines, old and new lines
// (lib/tokenUsage.test.ts, 9 with the one from lib/turns.test.ts), a held worker (lib/eventsUnread.test.ts).
// AGT-631 (review): +3: an unmeasured turn kept pending, a stopped check that cannot be read again,
// a covering line outside the window (lib/tokenUsage.test.ts).
// AGT-636: eight: «null» as a dispatch result (the field, the publish and stored records),
// the desk's line about an approval card (each ending, two cards, its own turn, another
// agent's card, its history) and moves and deletes in the folder a request is about.
// Three more from its review: a card's wake that also carries something else, a card that
// comes with another branch's result, and a card read in the thread that raised it.
// AGT-637: +5: a later result below what came before it (lib/chatOneAnswer.test.ts), the reply chain of a
// late result, of a follow-up and of the user's reply (lib/chatReplyChain.test.ts), a message about a
// settled card (lib/chatSettledNote.test.ts).
// AGT-637 (agents list): +1: the user's own words in a row's preview (lib/agentOrder.test.ts).
// AGT-637 (review): +6: a failure after a read result, a result its reply carries across a card, what
// the page draws between two parts (lib/chatOneAnswer.test.ts), the stored question over the nearest,
// two questions side by side, a hidden line between question and answer (lib/chatReplyChain.test.ts).
// AGT-637 (last round): +6: a summary below an approval, open or closed, and below a notice
// (lib/chatOneAnswer.test.ts), the question a confirmed key names, a key that names none, the key's
// formats (lib/chatReplyChain.test.ts).
// AGT-639: one: the way to the agent's chat from its front-desk threads.
// AGT-642: -3. Seven tests of the letter guess and its draft check went with it (lib/languageCheck.test.ts,
// lib/workerBriefCache.test.ts, lib/handoffKinds.test.ts). Four are new: one message split between a running
// work and the one after it, no word changes a hand-off (lib/handoffKinds.test.ts), words too long for one
// text beside the desk's text (lib/task-delivery.test.ts), the rules for a reply to a person
// (lib/workerBriefCache.test.ts).
// AGT-642 (review): +2: a follow-up to a replacement worker that has not started (lib/recovery.test.ts),
// the desk's instruction that looks like the plugin's own line (lib/homeFolder.test.ts).
// AGT-642 (recheck): +1: room for the earlier work beside a long follow-up (lib/recovery.test.ts).
// AGT-644: 2520 -> 2517. The follow-up guess by shared words went with its tests (lib/followup.test.ts); what a queued
// start is and what a marked reply refuses have theirs (lib/deskQueue.test.ts, lib/replyWorks.test.ts).
// AGT-645: -3. The tests of the script share, its language line and the second report went with the retry
// (lib/languageCheck.test.ts, lib/routineCaseSteps.test.ts); a result in another script is published as it is.
// AGT-645 (review): +2: an older build's retry answered with nothing, a held report published once
// (lib/routineCaseSteps.test.ts).
// AGT-647 (Part 1): +4: carries() across 12 anonymized 22–28% duplicate shapes + meta-reply/ack
// counter-examples (lib/wakeDup.test.ts), multi-card wake settlement + late full-card English
// prompt (lib/wakeCompact.test.ts), and folded files/vis preservation (lib/chatOneAnswer.test.ts).
// AGT-647 (Part 2): +5: inter-agent exchange grouping above Activity, live receipt -> working -> done,
// incoming ask linking via withExchangeMeta, user/day barriers + answered-below, and all 8 statuses
// (lib/exchangeGroup.test.ts).
// AGT-651: +12: approval card plain-language explainer pure core (sliceForExplain, parseApprovalSummary,
// explainPrompt, deterministicEscalationLine), async delivery + chat language + ban preservation,
// failure/closed-card/truncated-file handling, stale pending reconcile, outage fallback,
// and direct-owner CardAsk (routine + toDesk->toUser) explanation flow
// (lib/approvalExplain.test.ts).
// AGT-646: +2: result notices kept apart from held requests and scoped to their exchange with
// full sender metadata (lib/handoffKinds.test.ts).
// AGT-569: +5: read-only unfinished probe event count on failed cards while pending is live,
// user Stop unchanged, corrupt delivery.sqlite fallback, no count after settlement or on non-probe
// work (lib/probeUnfinished.test.ts).
// AGT-657: +7 for approval settlement on routine follow-ups and reload (lib/cardNotice.test.ts).
// AGT-654 S1: +9 case ownership, ambiguity and queued dispatch checks.
// AGT-654 S2: +8 explicit retry and hold protection checks.
// AGT-654 S1 review: +3 regression checks for skipping non-work candidate reads on bound manual cases.
// AGT-646 S1: +9 handoff acceptance checks (lib/handoffS1.test.ts).
// AGT-646 S2: +9 handoff acceptance checks (lib/handoffS2.test.ts).
// AGT-614 S1: +17 for user Stop, recovery, races, refused waiting-question Stop and unchanged legacy paths.
// AGT-614 S3: +12 for missing work, notice replay, pruning, archived follow-ups and missing-run queued work.
// AGT-659 A: +11 handoff acceptance checks (lib/shownReplyWhole.test.ts).
// AGT-659 B: +17 handoff acceptance checks including N3/P3 relay-file regressions (lib/deferredParts.test.ts).
// AGT-661 S1: +6 for overlapping worker stops and unchanged plugin-only reconciliation.
// AGT-661 S2: +7 for missing run rows, archive counts and prior terminal cards.
// AGT-662: +10 checks for user messages in worker briefs, files and card comments.
// AGT-662 review: +4 regressions for say/thread relays, tainted same-id relay, numeric userRecords id and remote say relay.
// AGT-662 recheck: +2 for a relay of a relay whose chats share a local id.
// AGT-658: +7 for native questions on routine follow-ups (lib/nativeQuestionFollowUp.test.ts).
// AGT-655 S1: +4 for worker quote headings after a prerequisite and on direct requests.
// AGT-655 S2: +4 for named results, older records and additions on a card.
// AGT-655 fix: +2 for clean worker asks (plain and card) keeping the approval heading.
// AGT-663 S1: +12 for refused probe stops, prior flags, stop ownership and provider fallback.
// AGT-656 S1: +5 for late results on worker cards.
// AGT-656 S2: +4 for flat files on delayed and held requests.
// AGT-660 S1: +5 linked dialogue record checks. Four existing checks moved.
// AGT-663 item 2: +15 for archive ordering, lost run rows and worker recovery.
// AGT-660 S2: +16 worker delivery and second-check dialogue checks. Replace the former cutoff check in place.
// AGT-668 S1: +15 for latest-instruction fallback and full review parity.
// AGT-668 fix: +1 for a pre-AGT-668 restart handover without checkLatest reporting unavailable on overflow.
// AGT-598 S1: +11 for bounded retries, explicit resume and step progress.
// AGT-598 fix: +3 for runs that touch a held case and checks with an unknown outcome.
// AGT-628: +16 for refused starts that stay failed, delivered work and worker verdicts.
// AGT-628 S3: +2 for a credit retry after another request and a standing order that stays put.
// AGT-628 S4: +1 for a retired failure that led its answer block.
// AGT-514: +13 for routine browser startup, compatibility and outage recovery.
// AGT-525/526: +14 for push audience, event identity and routed turns.
// AGT-525/526 S1: +1 for an expired sign-in after a quiet model wait.
// AGT-525/526 S2: +1 for a pause after its own question's push.
const TEST_CEILING = 2882;
const MAX_RUN_SECONDS = 20;
const MAX_SUITE_SECONDS = 2;
const MAX_TEST_SECONDS = 1;
// The whole suite on a nine-core host (8.4–8.6 s, AGT-438); per-test budgets are
// set against it.
const REFERENCE_RUN_SECONDS = 9;

// Smaller runners have fewer workers for the same full suite. Three cores
// get 60 seconds; hosts with nine or more keep the 20-second budget.
const workerCount = Math.min(9, Math.max(1, navigator.hardwareConcurrency));
const timingScale = 9 / workerCount;

// These suites exercise real Git subprocesses, or several full runtime and disk flows.
const slowFiles: Record<string, number> = {
  "lib/cleanTree.test.ts": 6,
  "lib/exchange.test.ts": 3,
  "lib/pendingRoutines.test.ts": 5,
  "lib/probes.test.ts": 3,
  // AGT-568: twenty-seven runtime worlds ticked through up to a day of a jam (1.2 s alone).
  "lib/probeStall.test.ts": 3,
  // AGT-504: sixty-six request worlds with outbox drains (2.2 s under the gate's parallel jobs).
  "lib/questionRoute.test.ts": 3,
  // Five Bun launches of the privacy guard with a fixture HOME: 6.4 s under the gate's
  // parallel guard, lint and typecheck jobs (AGT-448), 0.5 s alone.
  "lib/release.test.ts": 9,
  // AGT-454: scripts/beta.sh end to end in synthetic repos (five beta.sh runs with
  // git and a child Bun, 2.7 s alone).
  "lib/releaseBetaCheck.test.ts": 5,
  // AGT-458: real gitleaks and git in synthetic repos (seven gitleaks runs, 1.9 s alone).
  "lib/releaseGate.test.ts": 5,
  "lib/route-flow.test.ts": 3,
  // AGT-449 routine updates from a wake and from a worker: on a three-core GitHub
  // runner routines-import took 8.7–13.2 s and routines 27.6 s against 6 s and 21 s.
  "lib/routines-import.test.ts": 6,
  "lib/routines.test.ts": 12,
  "lib/routines-view.test.ts": 3,
  "lib/superDelegate.test.ts": 3,
};
const root = resolve(import.meta.dir, "..");
const plan = testPlan();
for (const [area, files] of plan) {
  if (!files.length) throw new Error(`No tests in ${area}`);
  for (const file of files)
    if (/\d{3,}/.test(file)) throw new Error(`Name test files by behavior: ${file}`);
}

const folder = mkdtempSync(join(tmpdir(), "agents-tests-"));
const report = join(folder, "tests.xml");

function attr(tag: string, name: string) {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

try {
  const started = performance.now();
  const result = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "lib",
      `--parallel=${workerCount}`,
      // AGT-493: Bun's 5 s default killed subprocess tests on a loaded three-core
      // GitHub runner (v0.9.14: card comment, then the security step). The hard
      // timeout only catches hangs; speed is checked by the scaled budgets below.
      "--timeout=30000",
      "--only-failures",
      "--timings=scripts/test-timings.json",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ],
    { cwd: root, stdio: ["inherit", "inherit", "inherit"] },
  );
  if (result.exitCode !== 0) process.exitCode = result.exitCode ?? 1;
  else {
    const wall = (performance.now() - started) / 1000;
    const xml = readFileSync(report, "utf8");
    const header = /<testsuites\b[^>]*>/.exec(xml)?.[0] ?? "";
    const count = Number(attr(header, "tests"));
    if (!Number.isInteger(count) || count < 1)
      throw new Error("Missing test count in Bun's JUnit report");
    const issues = [];
    if (count > TEST_CEILING)
      issues.push(`${count} tests exceeds ${TEST_CEILING}; consolidate or document a new budget.`);
    const runBudget = MAX_RUN_SECONDS * timingScale;
    if (wall > runBudget)
      issues.push(`Test run took ${wall.toFixed(2)} s (budget ${runBudget.toFixed(2)} s).`);
    // AGT-438: a test's budget scales with how slow this whole run is, not only
    // with the worker count. A three-core GitHub runner ran the suite 6.3 times
    // slower than a nine-core Mac (53.7 s against 8.5 s), not 3 times, so tests
    // passed the pre-push gate and failed on GitHub. Against the run's own speed
    // a test fails where it takes a larger share of the run, on any machine.
    const fileScale = Math.max(timingScale, wall / REFERENCE_RUN_SECONDS);
    for (const [tag, kind] of xml.matchAll(/<(testsuite|testcase)\b[^>]*>/g)) {
      const file = attr(tag, "file") ?? "";
      const took = Number(attr(tag, "time"));
      if (!Number.isFinite(took)) throw new Error(`Missing elapsed time for ${file}`);
      const exception = slowFiles[file];
      const max =
        (exception ?? (kind === "testsuite" ? MAX_SUITE_SECONDS : MAX_TEST_SECONDS)) * fileScale;
      if (took > max)
        issues.push(
          `${file} ${attr(tag, "name")}: ${took.toFixed(2)} s (budget ${max.toFixed(2)} s)`,
        );
    }
    console.log(
      `Test budget: ${count}/${TEST_CEILING} checks in ${wall.toFixed(2)} s (limit ${runBudget.toFixed(2)} s; per-test ×${fileScale.toFixed(2)}).`,
    );
    if (issues.length) {
      console.error(issues.join("\n"));
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
