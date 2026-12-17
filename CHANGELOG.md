# Changelog

## Release numbering

On December 3, 2026, the release process moved to batches. Changes can land on main after the repository checks pass. The next patch is versioned and tagged after the release owner approves the batch. The latest published tag at the switch was v0.9.3.

The version reached v0.9.x through four feature releases under the earlier minor-for-features rule. Times below are when GitHub recorded each tag's CI run (CET).

| Tag | Time | Feature |
|---|---|---|
| v0.6.0 | 20:48:44 | Telegram chat lists and filters (AGT-368) |
| v0.7.0 | 21:36:24 | Matter names in worker briefs (AGT-237) |
| v0.8.0 | 22:24:54 | Token usage grouped by agent and circle (AGT-239–241) |
| v0.9.0 | 22:39:35 | Monthly metrics rotation (AGT-242) |

## Unreleased

- **Mail probes read the mail again.** Gmail stopped giving its text preview in the form the probes asked for, so the classifier judged a mail by its sender and subject alone and passed over people's replies. The preview is back, still without the body. When Gmail gives none, the mail waits in the queue and you get a notice, instead of a silent skip (AGT-578).
- **A clean chat.** Your messages and the agent's answers stay in view. Everything else (messages between agents, results of work an agent asked for, notes, card pointers, status lines) folds into one line, «Activity · N», that opens in place. What waits on you and what failed for you never folds (AGT-556).
- **You see every answer at once.** What an agent writes to you is a message as soon as it writes it, also while another agent or a worker still works on your request. When it passes your request on, the chat says who has it; when the work comes back, you get a new message, and an earlier one is never rewritten. A phone push comes for the first answer and for the one that closes the request. Answers that earlier versions hid in «Activity» show again (AGT-574).
- **The plugin speaks English.** Labels, buttons, notices and pushes are English in every chat. Agents still answer in your language (AGT-574).
- **Fewer resets and threads.** An agent's chat resets by the size of its model's window and of its own start, not at a fixed 128,000 tokens. Asked about something the request already answers, an agent answers in its own chat. New work on a card goes on in the thread that worked on it before (AGT-574).
- **A request between agents says whose part is what.** An agent that another agent asks gets that agent's request as its assignment, with your message word for word beside it; where the two differ, your words decide. The same order stands in the card comment and in the worker's brief. A result already found goes along, and nothing is cut without a file that holds the whole. `bb agents stats` shows how much work one message of yours leads to (AGT-577).
- **No second work on one card by accident.** Agents and workers see who else works on the same message of yours. A second start or request on a card where that work still runs is refused and names the work; an agent can still go on beside it when it says why (AGT-577).
- **"After that one" is kept by the plugin.** Work, or a request to another agent, can wait for other work: it starts by itself with that result attached, takes no worker slot meanwhile, and shows what it waits for. When the first one ends without a result, the agent is told once and decides (AGT-577).
- **A request taken back stops the work.** An agent can cancel what it asked another agent for: work that has not started never starts, running work is stopped, and the agent hears which (AGT-577).
- **The chat says what became of a request.** A request to another agent that has not gone out yet says «not sent yet» and what it waits for; one taken back says «cancelled»; one that never went out says «not sent». Work that waits is counted apart from work that runs («1 working · 2 waiting»), stands below it, and says when what it waited for ended without a result (AGT-579).
- **Opening a row keeps it in place.** A press on a folded row at the end of a chat no longer jumps to the last words. What an agent wrote before its turn failed shows under the error in its usual colour and markup, with Retry beside the first line (AGT-580).
- **Code in messages stays as written.** Removing an internal id no longer drops empty brackets or doubled spaces elsewhere in the text (AGT-579).
- **Answers under the question.** A reply no longer joins an older answer above your latest message.
- **«Show earlier» keeps your place.** Loading older messages no longer moves what you are reading, also in a short chat (AGT-549).
- **No stale spinners.** Running work shows once, in the tray above the composer, with its Stop button. A finished result no longer says the agent is still reading it.
- **One answer, not two.** When another agent's result comes back for your request, the chat shows the agent's reply, not the returned text and then the reply that repeats it. The original stays one tap away: in the reply's details or as a line of «Activity». A result nobody answered within ten minutes shows in full, as before.
- **Quieter lines.** An answered question becomes one line with your choice. The `VERDICT:` line of a report and raw card pointers are not shown. Long titles are cut instead of running into the time. Technical notes after `DETAILS:` stay folded also when they start on the same line, in old messages too. On a phone a card's outcome is whole and the agent's name is cut.
- **Your yes is enough.** A command you approved goes to a worker at once. An agent no longer asks again or sends you to a terminal because the plugin declined the command in its chat.
- **Fewer approval cards.** A worker deleting files in its own work folder no longer needs your approval. Neither does a command that only reads files, even when a file's name looks like a message script.
- **Longer commands stay with the agents.** The agent that asked for the work now decides a command of up to 6,000 characters and sees it whole, with its line breaks. A file's name counts as sending only where that file is started. Deletes inside functions, brackets, substitutions and wrappers such as `timeout` now always reach you. A worker deleting its own temporary folder is not held up because a script in the same command names that folder. The same holds after it steps into that folder, and for files in its own thread's storage. A command quoted in a note a worker writes does not count as run. A delete that goes through a list of names written in the command is read name by name (AGT-559).
- **Earlier work follows the model you set.** When you change an agent's worker model, its earlier work continues on the new one. A model chosen for one piece of work stays.
- **Results reach the agent after a model switch.** Work finished after you move an agent to another provider is picked up at once, not at your next message.
- **Your list holds only the threads you want.** A second message no longer puts an agent's work thread in BB's list. Write which work gets its own thread in the setting «Which work gets its own thread», or just ask. Such threads go into one sidebar section, and the Threads tab shows or hides each of them (AGT-557).
- **Workers can delegate.** A worker may use subagents, start its own hidden threads and give a part of the task to a stronger model. It still answers for the result, and the limits on messages to people, private data and deletes are the same. Routine runs still start no threads (AGT-107).
- **Readable work threads.** A work thread shows your words, not the instructions around them. Its header says what the work is about, how it ended and whether it waits for you. A question with answer options has its buttons there.
- **Tidy up once.** `bb agents tidy-threads` lists threads that an earlier version showed after a second message. `--apply` hides them, and `--undo` puts them back.
- **A quiet check is not a failure.** A routine started by a probe that finds nothing new ends quietly. It no longer shows as failed or counts toward the automatic pause. Unfinished checks and uncertain saves still fail (AGT-563).
- **Case updates reach the case's current thread.** A case routine can now hand updates to a thread where an agent works, not only to a thread you opened yourself. The update waits until that work is free and grants it nothing new. An archived, hidden or renamed thread no longer holds updates back in silence: you get one note with the reason, they go out once the thread is back or a new one fits, and `bb agents routine cases` and `case-bind` show and change where a case goes. A case that moved to another project keeps one queue, oldest update first. A case stays in the list, with its thread, when nothing waits (AGT-563).
- **Case updates no longer pile up without a thread.** When a case has no thread, the routine's run can open one in the right section (`bb agents routine case-open`), and the waiting updates go there in order, each once. Updates that need no thread are released with a reason (`case-release`); the chat says so in one line with their texts, and `case-restore` puts them back, also into another case. An event told twice in other words waits once. Each run sees which cases still have no thread, so nothing waits in silence (AGT-572).
- **Independent document checks always end.** The checker now sees the page images of a scan, not only its recognised text, and they go to the provider of the worker that has them; when it is at its limit, to the next provider in the fallback list that can see pages (Claude Code and Codex so far). «Not enough material» is a final answer with its findings kept: the same material is not checked again and again, the run ends at once as done with a line on what is unchecked, and no draft that depends on it is written (AGT-561).
- **A file without a caption wakes the routine.** The live Telegram stream now says that a message is a photo, document, voice note or another attachment, as the archive already did. If you run `scripts/telegram-probe-stream.py`, update and restart it before the plugin (AGT-560).
- **A routine that cannot start tries again by itself.** When a routine woken by a message has no model, meets a limit or an expired sign-in, its messages no longer wait for you to close a failed card. The plugin tries the same run again after 1, 5, then every 15 minutes, never with two workers. The chat says so after 10 minutes and you get one push after 30. Such a jam does not pause the routine; an error that a retry cannot fix still does (AGT-568).
- **Finished work is not shown as failed.** When the provider reports an error after a worker has written its whole report, the work is done and its full report is shown. The same goes for an agent's answer in the chat. When another error cuts the agent's turn, what it wrote unfolds under the failure line (AGT-576).

## 0.10.6 — 2026-12-16

- **Questions stay in the chat.** Jump to an unanswered question with the arrow. Navigation controls stay clear of the text, even with the phone keyboard open.
- **Fewer interruptions.** Agents handle internal requests themselves more often. Duplicate requests for the same action share one decision and run at most once.


## 0.10.5 — 2026-12-16

- **Faster chats.** Long conversations render only nearby messages. Scrolling keeps your place across pages, and status timers no longer redraw the conversation.
- **Clearer answers.** Related results appear together, with original sources available. Technical details collapse and read markers update sooner.
- **More reliable recovery.** Agents can switch eligible models when credits run out, keep the correct account and recover interrupted work without outdated progress messages.
- **Better drafts.** Replies respect the requested language and preserve quoted text and signatures.
- **Other fixes.** A missing Gmail message no longer holds up unrelated events. Section management and folder bindings save more reliably.

## 0.10.4 — 2026-12-12

- **Keep agent tools when a skill is unavailable.** Moving or reloading the plugin folder no longer drops an agent's tools if a built-in skill is temporarily missing on disk; unavailable skills are skipped with a warning and picked back up once restored (AGT-529).
- **Doctor check for missing skills.** `bb agents doctor` now reports missing plugin skills directly under problems found (AGT-529).

## 0.10.3 — 2026-12-12

- **Compact mobile agent list.** Removed the empty right column and the `Reply · ` prefix in the sidebar, shortened the communicator tag to `Comm` and scaled down circle avatars, freeing 100–115 px so agent names stay readable on iPhone.
- **Cleaner running tasks bar.** Dropped the redundant `working · ` label, moved the model name to a compact subtitle line, and tightened padding so task titles remain visible even on narrow screens.

## 0.10.2 — 2026-12-11

- **Compact task cards in chat.** Task cards now show a compact preview with tags, status and subtask progress, expand in place without collapsing the surrounding result, and open directly in the Tasks plugin from the header on desktop and iPhone.
- **Keep your default worker model for coding tasks.** Workers configured on Antigravity Provider + (such as Gemini 4 Neon) are now used for coding tasks as well instead of falling back to another provider.

## 0.10.1 — 2026-12-11

- **Paste on iPhone.** The chat stays in place when you paste long text into the composer (AGT-453).
- **Find your selected agent.** The sidebar highlights the selected agent and scrolls it into view on desktop and iPhone (AGT-452).
- **Stop a voice recording.** The stop button is visible in both themes and keeps the composer focused (AGT-450).

## 0.10.0 — 2026-12-11

Everything from the private betas since 0.9.14, in one release.

- **Answer with one tap.** Questions and approvals come as cards with buttons in the agent's chat. A tap counts the first time and closes the question everywhere; ✕ and «Later» put it off.
- **Blocked steps ask plainly.** Instead of a technical "needs access" line you get one plain question with buttons to allow it or not; the card shows the whole action, never cut off.
- **Your words reach the worker as written.** The front desk passes your message word for word instead of retelling it.
- **A calmer chat.** One work gives one result, agent-to-agent talk folds into one line, and each message has a short header: time, run time and a title that opens the work.
- **Routines you can edit.** Change a routine's name, schedule and task in the Routines panel, on desktop and phone. A new run replaces old runs still waiting on you, and runs start faster and cheaper.
- **Long results are read whole.** An agent no longer answers from the first lines of a long result, and a routine's result reaches your thread in full.
- **Telegram in real time.** The stream watches the chats your probes list; a reaction no longer starts a run.

## 0.9.15 — 2026-12-11

The same changes, tagged minutes before 0.10.0.

## 0.9.14 — 2026-12-10

- A technical step no longer waits for your approval. Only three things still need your own yes: a message, payment or booking that reaches a person, making your private data public, and deleting your data. Commands are checked by the plugin's code and the rest by one short check that looks only for those three; the old word lists are gone. A question about one of the three still comes to you as one card (AGT-270).
- You answer a question once. When work another agent asked for has a question only you may answer (money, messages to people, privacy), the agent that asked asks you in its own chat; your reply there goes to the work word for word and closes the question. Before, an agent's own answer was refused and the same question reached you again, sometimes under a new id. The agent's own words still never stand in for yours, and a reply of yours answers only a question asked before you wrote it: when the work asks again under a new id, you answer again (AGT-471).
- The chat never shows a worker's commands. Each running work is one line, in the bar above the composer and in the chat: its name, how it is going, how long it has run, and an arrow that opens the worker. The same layout is used on a phone and on a desktop; on a narrow phone the model name gives way first (AGT-438).
- Two or more running works fold into a stack that shows the newest one, how long it has run and the number of works; a tap expands it. The bar is a shade lighter than the chat, and nothing in it is yellow (AGT-438).
- The background panel (⋯) no longer shows a worker's last command (AGT-438).
- Older history stays reachable when a loaded page holds only hidden events. This fix was in the private betas but missed 0.9.12 and 0.9.13 (AGT-434).
- A release is refused when the installed private beta has changes that main lacks (`scripts/beta-check.ts`), so a beta-only fix can no longer drop out of a release.
- Your reply to one case's card can no longer end up in another case's work: the plugin, not the model, checks where the message goes and refuses a mismatch, so the agent sends it to the right case or asks you (AGT-441).
- Done on a "your step" card closes it and nothing starts after it. To go on, reply to the card. A case's thread that got your reply becomes its home, so the next message about that case goes there instead of opening new work (AGT-442).
- Pushes to your phone come only when something is for you: the result of work you asked for, a question that waits on you, or a failure that matters. The push says it in the words your agent used in the chat, in your language, without internal verdicts or English prefixes, and one event gives one push. BB no longer pushes every finished turn of an agent's own threads; their earlier push setting comes back when the plugin is turned off (AGT-406).
- An agent bound to one folder with write access now runs its work in that folder by default: work without a place, reads and routine runs get the folder's CLAUDE.md, hooks, skills and the data git does not hold. Several workers share the folder at once without blocking a writer, and a follow-up of older work moves there in a new thread. Agents with no such folder, or with two, work as before (AGT-468).
- "Move to section" works for every thread: an agent's work thread, its chat, a hidden thread and any subthread can go to any section or to Threads, from the thread's menu on the desktop and the phone. A work thread comes out from under its agent's chat, as BB's own drag does, and stays its agent's work. The plugin no longer moves a thread back: a follow-up naming the same section, a case's thread shown on its second use or reopened, a new thread for the same work or chat, and turning "Show agents' work threads" off all leave a moved thread where you put it (AGT-467).
- A case that goes on without the browser while its worker still uses it keeps the browser until that turn ends. A follow-up held for a case that then moved to a new thread is not sent into it; the chat says it was not sent and keeps its text. Your own message is never refused because the queue is full, and your answer to a worker's question is sent at once, even when the agent is at its worker limit (AGT-376).
- A follow-up that waited for a free worker and goes out with an answer to the worker's question is saved as sent before it goes, so a send that may have failed is checked instead of sent twice (AGT-376).
- An agent's browser pauses itself when its work ends: the plugin asks the Agent VM plugin to stop the agent's place (logins are kept), unless another of its tasks uses the browser or the user is on it. Workers no longer ask you to stop or give back the browser. Needs the matching Agent VM plugin (AGT-337).
- An agent writing to your other agents or threads through the plugin's own tools is a technical step, not a message to a person, so it no longer asks for your yes. Sending through Gmail, Telegram, WhatsApp, Slack or another service still does (AGT-270).
- The plugin moves a card's status on the board itself: work starts or goes back for changes, In Progress; a result is delivered, In Review; you accept it, Done. Your reply to carded work is written into the card word for word (AGT-466).
- Text you read no longer carries internal ids of comments, threads or workers: a comment is named by who wrote it and when, a card by its key and title (AGT-462).
- A section without a communicator works as an ordinary open section: requests, threads and cards pass both ways (AGT-469).
- A folded circle is one quiet row under its communicator: an arrow, the first three faces and one activity dot. Open, its members sit on a guide line with larger avatars (AGT-470).
- Security fixes: a brief or routines file is read only from the caller's own folders and up to a size limit (AGT-459); a paused or outside-changed routine stays paused until you lift it yourself (AGT-460); a continuation is proposed only on your own message (AGT-444); case threads are turned on only from the chat and every routine row says when they are on (AGT-445); a question from untrusted work comes to you as a card instead of through the agent, and a worker changes routines only with your words (AGT-464, AGT-465); a vulnerable dependency is pinned to its fixed version (AGT-446).
- Every push runs a secret scan and a dependency audit, and the public repository gets only a commit that passed a security audit (AGT-458, AGT-461). A private beta installs only from pushed main that already holds the installed build (AGT-454).

## 0.9.13 — 2026-12-09

- One question gets one answer: when the agent answers a worker's result in its own words, the result card shrinks to one line with its status, title and an Open link, and a tap shows the whole result. If the agent stays silent or adds only a line, the card shows in full as before. A late reply that only repeats a card already on screen is not posted, and a note refused after a result no longer asks you to repeat "remember" (AGT-448).
- Results fold only when they are really long: 36 lines or 1.65 screens, up to 18,000 characters, and the details show at once (AGT-447).
- Probe decisions are read answer by answer, and a classifier outage raises an alert (AGT-421).
- An agent can rewrite its own routines when you ask, also from a result or through its worker (AGT-449).
- A worker's proposed continuation passes the same refusal and taint checks as other requests (AGT-444).
- The pre-push check runs its clean checkout outside the system temp folder, so its subprocess tests no longer run past their time budget.

## 0.9.12 — 2026-12-09

- Scrolling up in a chat keeps your place: an older page of messages waits until the list stops moving and then loads without jumping to its oldest message, on iPhone too (AGT-435, AGT-436).
- On a phone, a chat opens with a small first window of messages, which keeps memory low (AGT-434).
- The chat's model picker sets the model for workers, the same setting as Settings > Models > Workers. The front-desk model is one read-only line that opens the settings, and both fit at 360 px (AGT-437).
- Circle configuration opens from the circle's section and from the agent's settings, and shows hidden members (AGT-428).
- The agent list tells your own replies apart from finished agent work, so a fresh card review no longer looks idle (AGT-429).
- A repeated card review returns to its own request, not to an earlier closed one (AGT-430).
- Long results are easier to expand.
- Approved chat-watching routines can open one thread per case. New Telegram chats stay within the enrollment window, and probe decisions and delivery receipts are stricter (AGT-426).
- Codex workers in BB use BB's own browser automation instead of the built-in Chrome that ChatGPT Desktop refuses, and quote that error instead of switching browsers silently (AGT-439).
- Routing, probe and owner-continuation fixes from an independent review, and a leaner test suite (AGT-433).

## 0.9.11 — 2026-12-06

- Routines that watch messages share one reader per source. A decision maker must approve the exact batch before the routine starts, including after a restart. Gmail consent stays with the verified mailbox, and archived events can be recovered when the source still contains the original page (AGT-421).
- Continuing an existing worker uses the applicable current model and keeps queued instructions and attachments tied to their verified delivery (AGT-418).
- A collapsed circle keeps its communicator visible, and request status reports the exact request (AGT-420, AGT-253).
- An exact, task-scoped continuation from the owner's BB chat can reach existing work through another agent, including one intermediate agent. Its original scope is checked again before queued delivery (AGT-244).

## 0.9.10 — 2026-12-05

- Front desks open a compatible session when the provider changes and carry over chat context. Retrying a grouped turn preserves its messages and attachments and prevents duplicate deliveries (AGT-418).
- Worker titles follow the current task card, and card previews preserve text beside references (AGT-396, AGT-410).

## 0.9.9 — 2026-12-04

- Gmail probes share a request budget and combine identical polls.
- Repeated checks reuse recently fetched message details.
- Gmail rate limits pause all mailbox reads without asking you to sign in again (AGT-416).

## 0.9.8 — 2026-12-04

- Test fixtures use synthetic record IDs. The privacy guard flags real IDs in new changes (AGT-414).

- Editing a queued instruction clears its stored user approval source. Rescheduling preserves the source when the input stays the same (AGT-415).

## 0.9.7 — 2026-12-04

- Worker requests and handoffs quote the user's words behind the latest delivered instruction. An agent's follow-up clears the quote (AGT-411).

- Task cards omit dangling comment references, and a quoted reply shows a task mention as its key and title (AGT-393).

## 0.9.6 — 2026-12-04

- Messenger probes persist pending events, batch follow-up messages, and detect Telegram edits when a new archive snapshot arrives. Probe status shows the decision API and model (AGT-405).

- The agent list previews the latest user-facing reply (AGT-403).

- Agents can attach, replace, and detach their own skills from their work threads (AGT-407).

## 0.9.5 — 2026-12-04

- Sending or replying above the end of an agent chat preserves the reading position. Task references show a readable card with its plan and available metadata. Service pings fold into localized status lines, and answered requests no longer show false or duplicate returns (AGT-389, AGT-393–395).

- The chat model picker controls the front desk. Workers use their own settings or an explicit model, and result cards name the model that ran. Short model names are resolved against complete catalogs unless they identify a pinned model (AGT-378, AGT-390, AGT-400).

- Shown matters can use matching BB sidebar sections. Archive and Unarchive in Threads keep workspace files, including files ignored by Git (AGT-380, AGT-381, AGT-399).

- Agent cards, About, circle settings and sidebar visibility are available in the agent panel. Running work shows current activity, and result details can be expanded in place (AGT-233, AGT-236, AGT-243, AGT-245, AGT-246, AGT-256, AGT-301).

- Agents name their board in their instructions. The plugin no longer creates cards from an agent-level default board setting (AGT-391).

- Sandboxed workers can use configured CLI access recipes. Google Workspace work uses the gws CLI by default (AGT-329, AGT-332).

- The full test gate runs in parallel, with scoped and changed-file runs available for development (AGT-388).

## 0.9.4 — 2026-12-04

- Agent handoffs on BB Tasks point to the full request comment, including the user’s verbatim reply and the table or list it answers. Agents can select a default board project (AGT-372).

- Probe sources can wake checks by event. Eligible probes use typed decisions through Jev or OpenAI Decisions with separately approved source scopes (AGT-371).

- Adjacent request-return notices and their matching wakes appear together in the peer stack (AGT-204).

## 0.9.3 — 2026-12-03

- Front-desk tool checks now have a single entry point, with the same permissions and refusal order (AGT-311).

## 0.9.2 — 2026-12-03

- A front desk declines native provider tool approval requests instead of interrupting the user (AGT-314).

## 0.9.1 — 2026-12-03

- A routine result with already-known source IDs stays visible when its report contains new text or attachments (AGT-228). Long replies stay queryable in full without growing the request log, and nested quotation marks stay within the source block (AGT-217).

## 0.9.0 — 2026-12-03

- Local metrics rotate by UTC month. Stats read across the months in their date range, and closed months stay recoverable (AGT-242).

## 0.8.1 — 2026-12-03

- Probe classifiers stay off until BB can start them without tools or write access, including in shadow mode. Existing probe routines continue to run as before (AGT-353).

## 0.8.0 — 2026-12-03

- Local token metrics record the origin and circle of front-desk and worker turns. Run `bb agents stats --by agent` or `--by circle` for token totals, origin shares and measurement coverage (AGT-239–241).

## 0.7.3 — 2026-12-03

- Visualization IDs share one format across the plugin and its chat UI. A first request can recover after a restart without duplicating delivery. An unrelated answer cannot confirm which thread receives a message. The routine command documents how long duplicate keys are remembered (AGT-112).

## 0.7.2 — 2026-12-03

- Scheduled work validates the reasoning level against the model, and a one-time routine confirms the selected time zone (AGT-112). Section name validation uses one limit, invalid root state is kept aside, and a late queue cancellation leaves the current front-desk turn waiting for its own reply.

## 0.7.1 — 2026-12-03

- Agents see up to 120 characters of each other's first instruction line, with a visible cut marker. The Instructions page flags longer first lines. The unused area keys are retired in favour of that line (AGT-233).

## 0.7.0 — 2026-12-03

- A worker's brief names the matter its work belongs to (AGT-237), including when the work moves to a successor thread.

## 0.6.6 — 2026-12-03

- Agents check each other's topic before passing on work (AGT-258). A receiving agent can return an off-topic request once, with a reason and an optional suggestion, before starting work on it.

## 0.6.5 — 2026-12-03

- The welcome agent uses plainer wording, and an authentication failure shows a sign-in link and Retry in the chat's language (AGT-307). Quiet routine results and chat sender labels also use English, Russian, or Spanish.
- Browser task and routine descriptions clarify which Chrome profile the agent uses and where its logins come from (AGT-259).

## 0.6.4 — 2026-12-03

- Agents can open their built-in skills directly when the provider exposes them as files (AGT-304). A delegated routine uses the original user message carried by the request. If the approval is missing, the receiving agent asks the sender for it (AGT-306).

## 0.6.3 — 2026-12-03

- The global probe switch is visible at the top of Overview, in the agent menu, and in Routines (AGT-361/362). While probes are stopped, probe-only routines show Stopped and Routines offers Start probes.

## 0.6.2 — 2026-12-03

- Opening an agent chat no longer keeps a model pick while the composer loads its catalog (AGT-305). The front-desk setting explains when BB chose the current default.

## 0.6.1 — 2026-12-03

- Telegram and WhatsApp probes that include your messages keep the ones you write during a run (AGT-354). An approved outbound task can record the message ID its connector returned to keep that exact message, in that account, from waking another run.

## 0.6.0 — 2026-12-03

- Telegram probes can use an agent-local watch list or watch private chats with an exclusion list (AGT-368). Routines shows the list and the number of chats selected in its archive, plus any invalid, missing, or excess IDs. The classifier still uses the approval for that archive.

## 0.5.33 — 2026-12-03

- Your words reach a running worker at once, even through another agent (AGT-370, D-046). When an agent passes on your own message to a worker that is busy (for example the CEO telling Dev Team «the answers are in the cards» because you asked it to), the message now goes into the worker's current turn instead of waiting until that turn ends. A message passed on without your words, or after the agent read someone else's text, still waits.
- What waits for a worker is visible. A message queued behind a worker's running turn shows on the work's line in the chat («1 message waits for its current step») and goes away when the worker gets it. A new «working now» bar above the message box lists the agent's running work with its model and time, on a phone too, so it no longer scrolls away; tap a line to open the work.

## 0.5.29 — 2026-12-03

- Each probe source shows its own health in Routines (AGT-368): «cannot read since …» or «stale since …» with the reason, next to the source it concerns. It is kept on disk, so it shows after a reload and while probes are stopped, without reading anything. Inside, the four source kinds (Telegram, WhatsApp, Gmail, inbox) now sit behind one adapter table (D-043).

## 0.5.28 — 2026-12-03

- A new setting, «A probe run's report cannot start work» (AGT-352, D-043), off for now. On: when a run that new messages started reports back, the agent answers in its chat or asks you one question; it cannot start new work, change other work, pass anything to a thread or another agent from that report (the routine's own send list still gets it). A report whose run record is gone counts the same. Scheduled runs, the run's own worker and your next message are not affected. It stays off until a family routine stops handing money lines to another agent from its report (AGT-355/356).

## 0.5.27 — 2026-12-03

- The classifier reads WhatsApp and Gmail too (AGT-354, D-043). For WhatsApp it gets the chat's name (or «a WhatsApp chat»), «member N» or «the contact», never a JID or a phone number; a photo without text counts as «[image]». For Gmail it gets the sender's name (or «someone at <domain>»), the subject and Gmail's preview line, never the body; a batch of more than 10 mails runs without the classifier. A Telegram batch of more than 30 messages is no longer marked «unavailable». In shadow, a Telegram message not yet in the archive no longer turns the decision into «unavailable»: the part that can be read is classified. A WhatsApp source can include your own messages (`includeOwner`), like Telegram; with either, a message from your account dated before the last run ended (it may be the run's own reply) never starts the next one. A probe takes one source per store (one WhatsApp, one Gmail, one per Telegram archive).
- A new probe source, `inbox` (AGT-354). An outside script you run (cron, launchd, a form handler) pushes items with `bb agents source push <name> --file /abs/path/items.jsonl`, one `{key, text, at?, chat?, from?}` per line; a probe with `{kind: "inbox", name}` starts its routine on new items, and the run gets them in its brief in full, marked as data; a run takes up to 20 items or about 2,400 characters, the rest start the next run. The plugin keeps at most 500 items, 7 days and 2,000 characters each, under the agents root; a key already there is ignored. An agent's own thread cannot push.

## 0.5.26 — 2026-12-03

- A classifier per routine decides whether new messages should start it (AGT-353, D-043). A probe can carry trigger rules: up to 8 «run when» lines and 8 «do not run for» lines, an optional model and an optional local skill. A settled batch of new messages and those rules go to a cheap model (codex/gpt-6-luna by default) in a hidden thread; it answers only «run» or «skip» with the message ids and rule numbers it relied on, never a target or a next step. Message text is read for the call only and never stored. A new trigger starts in shadow: it records its decisions and every batch still starts the routine as before, so you can compare for a week; the probe block in Routines shows the mode, model, approved sources and the 7-day counts (skipped, of them reported by a run, unavailable, not relevant). Turn a routine «on» to let «skip» hold a batch back; the next run is told what was skipped. Sending a source's messages to the model needs your yes once per source (`bb agents probe approve`); without it the classifier stays off for that source. If the model fails for 30 minutes the routine starts anyway, marked «classifier unavailable», with one notice. «Not relevant» on a probe run now counts against the classifier. A Telegram source can include your own messages (`includeOwner`). The old scout and its settings are gone; its mode and daily cap carry over to the classifier.

## 0.5.25 — 2026-12-03

- An emergency stop for probes, and a pause per probe (AGT-360, D-044). «Stop all probes» (a plugin setting, and a button at the bottom of Overview) stops every probe at once: nothing is read, classified or started from messages, watchers close and runs a probe started are stopped. Scheduled routines and the outside archivers keep running. A red banner shows while it is on, with «Start probes». Each routine with a probe now shows a «Probe» block in the agent's Routines: what it watches, its state, last check and batch, 24 h counts, messages not read while stopped, and «Pause probe / Resume probe». After a stop you made, a probe does not replay the backlog: it starts from now and tells the next run once how many messages it skipped, per chat; tick «and check what came meanwhile» to have them checked as one batch, at most one run. After an automatic pause (three failures) the backlog is handled as before. Anyone may pause or stop; only you resume, from the panel or the terminal, or an agent with your proven words. In the terminal: `bb agents probe list|pause|resume`, `bb agents probes stop|start`.

## 0.5.24 — 2026-12-03

- Your messages never wait for a worker slot (AGT-308, D-041). Work you start in your own message starts at once, whatever the agent's limit: twenty messages in a row start twenty workers. Work an agent, a routine, a probe or a wake starts waits in the queue above the limit and starts when a slot frees. An agent's follow-up to idle work, or its answer to a worker's question, waits the same way: it is kept on the work (a newer one is added to it, never dropped), survives a reload, and reaches the worker once when a slot frees, or first in the next message that reopens the work. The desk is told it waits, not that it was sent. Closing the work drops a held follow-up with a note in the chat. A retry you click never waits. The limit is now set per agent in its Settings («Parallel workers», 1–10, empty = the plugin default). The old «Running workers, per agent» values are copied into each agent once and that field is no longer read. «x of N» in the background panel shows the agent's own limit; more than N running is normal when you wrote a lot.
- A matter stays in its thread (AGT-339, D-032). A browser change no longer moves a matter to a new thread: a use with the browser binds it to the same thread, a use without it keeps the thread and tells the worker to leave the browser alone. «Full» is measured against the worker's own model window (80 %), not the desk's reset size; a full idle thread is compacted by BB in the same send as the next message, with a log line giving used and window tokens. A new thread only when the old one is gone, the provider or folder changes, or compaction fails, with the reason in plain words («another folder», «compacting the old one failed»); never «another place».

## 0.5.23 — 2026-12-03

- Shared memory says why it failed (AGT-328). A memory search now waits 20 s, as writes do, and tries once more after 1 s when the first try timed out, hit a network error or got HTTP 502, 503 or 504; never after a 4xx. The reason names what happened: «did not answer in 20 s (tried twice)», «answered HTTP 503», or «can't be reached:» with the network error, at most 80 characters, with no address, header or token. Before, every failure read «Shared memory can't be reached right now.»
- A file chip keeps the exact file name and label (AGT-348, D-042). A local link in a worker's text was turned into a `path | label` string and split again at the last ` | `, so a file whose name contains ` | ` got a chip on a cut path. Path and label now stay apart. A `FILES:` line is unchanged: its last ` | ` still separates the label.
- Hidden worker threads stay hidden (AGT-325). Turning «show worker threads» off and on again revealed threads you had hidden by hand. The plugin now remembers the threads it found hidden and leaves them hidden when the setting comes back on. On an install from before this fix, the first off→on after the update behaves as before.
- A stranded queued message is not lost (AGT-297). When a desk queue row the plugin did not write was left behind, the plugin dropped it with its own stale wakes. It now sends such a row, logs that it did, and judges a row's age by its last update; a row with no time waits.
- A flaky desk-watch test is stable (AGT-336): fixed sleeps gave way to waiting for the event.

## 0.5.22 — 2026-12-03

- Access from an agent's thread needs your proven word (AGT-349, D-040; Security's findings on 0.5.21). `bb agents access … add|remove` from an Agents thread now runs only when the plugin proves your own message asked for it: the running turn is your message, `--user-words` points at one of your messages from the last 24 h, or your words came attached to the ask that started the work. A super delegate's thread, or a worker your message started for a different agent, no longer changes access without that proof. Other per-agent settings keep working as before. A desk turn that already read a work's result, memory or a peek cannot change access, even by quoting you, so the desk makes the change first. The plugin refuses a `cli` grant that comes from one of its own threads. A probe run's wake now quotes the routine's brief as it was when the run started (AGT-347); an older run with no stored brief gets the report-only line.
- `doctor` no longer tells you to delete a healthy access file (AGT-340, D-034). When a folder move of an agent's access file was held because the new folder already had its own file, `doctor` advised making the old file readable or removing it, though it was readable and held the agent's rules. The held line now shows the recorded reason, says the old file keeps the agent's rules and must not be deleted, and only for an unreadable file says to make it readable.
- A folder chip opens the folder (AGT-344). A chip for a folder outside the workspace (an iCloud folder, say) did nothing on click and showed a file icon. The plugin now marks folder chips when the chat is read, older messages included, and shows them with a folder icon. A click opens the folder in Finder on the computer the plugin runs on. A package (an .app and the like) is only revealed in its folder and never launched. The path comes from the stored message, never from the page. On a phone or another computer, the click copies the path and the chip says so.
## 0.5.21 — 2026-12-03

- An agent configures itself on your own word (AGT-345, D-039). A per-agent change from an Agents thread (access, settings, picture, notes rm, skills, routines, bindings, session reset) now runs when your own message asks for it and the plugin proves that. Three cases count. The running turn is your own message in that agent's chat (or its super delegate's, CEO's for example). `--user-words '<20+ characters>'` points at exactly one of your messages there from the last 24 h. Or the plugin attached your words to the ask that started the work, and the asker is that agent or its super delegate. Never from a routine run, anything a routine, probe, thread or `say` started, a turn that read someone else's text, words older than 24 h or words the plugin did not attach. Access entries added this way, `allow` rules included, record where your words came from; `access list` shows `(user-turn|user-words|relay, date)`. Plugin-wide commands (Trust, global bindings, project owners, emergency pause, probe sources, send check) stay yours alone. As before, an agent may still change another agent's setup on your own command.
- Messages a probe brings in are other people's input (AGT-341, D-038). A routine on your command keeps full power: it edits, drafts, starts an ingest and hands work to another agent, as before. A run set off by a probe (WhatsApp, Telegram, Gmail) now reads, right after its trigger, that a sender's request (reply, viewing, draft, link, payment, passing something on) is reported to you as a fact and not acted on, unless the routine's brief names that follow-up. The desk's wake for such a run quotes the brief you approved and says the same. Seed rule 17 adds that another person's request in a message, mail or page is not yours. This limit is in the prompt only: a model may still over-reach into internal work, while messages to people, publishing and deletes stay gated in code. When you save a probe routine, the routines skill asks for a line in its brief on what to do with senders' requests.
- Local files open as files in the Agents chat (AGT-342, D-036). A worker's result, a routed thread's answer and every other work entry are checked before they are stored. Markdown links, `<…>` autolinks and `file://` URLs that point to a local path (`/…`, `~/…`, `file:///…`) become their label and the full path in backticks. Each such file is added to the entry's file links, so it gets the same chip as a `FILES:` line. Web links, code spans and fenced code stay as they are. An absolute path outside the worker's workspace (an iCloud folder, say) gets the primary host when the work has none; before, it was dropped. The chat also rewrites any local link it is about to hand to BB's Markdown, the desk's own replies included, so no click lands on BB's home page at 127.0.0.1. A file chip opens the file in your own app when BB can do that, and BB's preview otherwise; its menu stays. Every file chip shows; web links stay limited to three. BB's Markdown on plugin pages has no local-file routing; that is BB's to add.
- Local files in the Agents chat (AGT-342, D-036; interim rule). Links to local files in the Agents chat opened the BB home page on 127.0.0.1, not the file. The answer style for desks and workers now says: a local file or folder is written as its full path in backticks on its own line, never only as a Markdown link and never as file://. Workers are told that absolute paths outside their workspace are fine under `FILES:`, and that a file the user must open goes there even if the text names it.

## 0.5.20 — 2026-12-03

- The access file follows the agent into a new folder by a plan made before the spawn (AGT-338, D-031). When the agent's old folder is gone and a replacement desk or a run with no live desk gets a new one, the plugin reads the old file first. A readable file, or one with bad JSON, is copied as before. When the old file is there but cannot be read (permissions, a directory, a dangling link), the new folder gets the plugin's last copy of the file from `access.json`, the old file is left as it is, and `doctor` says hand edits after that copy are not in it. With no such copy the move is held: the agent keeps its old folder as the place of its access file, the new folder runs without one, grants are refused with a line naming the file and the error, and `doctor` says how to fix it. The next launch after the file is readable again copies it. A missing old file with no copy starts fresh, as before; that is decided before the spawn and is never a fallback (D-033). Any step that does not carry the policy (the copy is refused, the new folder already has a file, the last copy cannot be written, no plan) holds the move the same way: the new folder's file is left as it is, and the plugin's last copy, with its `deny` rules, is not touched. The new folder is settled before the work is attached, and the log never says «copied» when nothing was copied.

## 0.5.19 — 2026-12-03

- Access grants come only from the user (AGT-331 v3, D-030; Security's re-audit of 0.5.19). `agents_access_add` passes the same origin check as `agents_self_update`: the user's own untainted turn, a super delegate's request, or the user's words quoted by the plugin. A wake (a worker's `needs access:` line, a routine run), another agent's ask, a thread's answer, `bb agents say` and a turn that read a work's result or memory (`agents_task_read`, `agents_recall`, a peek) are refused with one line, and the desk asks the user once. The plugin records the user's words itself; the tool no longer takes `userQuote`. A wake may add only an entry from the recipe of a tool the user already named (recipes come with AGT-332). The desk tool no longer takes `allow`: a `permissions.allow` rule for one MCP tool makes its calls skip Claude Code's classifier, so only the user adds one, with `bb agents access <slug> add allow mcp__<server>__<tool>`, and the CLI says so. The read-only check by tool name is gone. An access file that is there but cannot be read (permissions, a directory, a dangling link, anything not a plain file) is never created, written, copied or replaced; `doctor` names it with the error, and the startup count shows it. Only a path that does not exist at all is created.
- A reviewer's blocker reaches the asker as a blocker (AGT-333; Security's NOT OK on 0.5.19 reached CEO as «verdict info»). The verdict parser reads what reviewers write. A `VERDICT:` line counts anywhere in the first 5 non-empty lines, and NOT OK, no-go, fail, reject, critical and «не ок» mean `blocked`; OK, pass, approved and LGTM mean `ok`. A result with no verdict, or with `info`, becomes `blocked` when it lists a critical finding (`[critical]`, `[blocker]`, `· critical ·`, «критично») and `changes` when it lists a high one. A stated `ok` is never raised. When a card work ends, the plugin also reads the card comments the worker posted itself and takes the strongest verdict: its comment heads `VERDICT: <final>` and names the worker's own comment. For `blocked`, `changes` and `question`, the asker's ping carries the word and the first 2 findings, in 400 characters or less. Such a ping is never merged into an earlier unread note: it replaces a note or older blocker still held in the outbox, goes next to one already in BB's queue, and comes first in a digest. The worker brief says the final text starts with the VERDICT line even after a comment of its own.
- The old protect hook's cleanup is safe (AGT-334, D-028; Security's NOT OK on 0.5.19). The cleanup no longer deletes any file or directory; it only takes out the hook's own settings entry. A hook counts as the plugin's only when its command equals, byte for byte, a string an installer wrote: the bare path (install script 0.3.2–0.5.9) or the self-guarded form (install script 0.5.10–0.5.12, plugin 0.5.13–0.5.18). Foreign hooks with a similar name, empty foreign groups and empty keys stay. `settings.json` is edited in place, with no temp file and no rename, so a link stays a link and the file keeps its inode, mode, owner and hard links. The plugin skips a link that leads nowhere, a link loop, anything that is not a plain file, a file over 1 MB and bad JSON. Its original bytes are saved in the plugin's own data, the file is checked again before the write and read back after it, and any mismatch puts the original back. The cleanup runs once per install, with a marker in the plugin's data; `doctor --fix` runs it again on request. The hook's files, including `settings.json.bak-protect-plugin` (your settings from before the installer's last write), stay where they are. `doctor` lists them with the command to remove each. Before this fix, 0.5.19's cleanup deleted those files, including the backup.
- Per-agent access file (AGT-331, D-027). Each agent has one `.claude/settings.local.json` in its folder, which is its desk's personal workspace. Claude Code reads it for the agent's desk, its scratch and read workers and its routine runs. The plugin owns entries, not keys, in `sandbox.network.allowedDomains`, `sandbox.filesystem.allowWrite`, `sandbox.network.allowMachLookup` and `permissions.allow`. The file is created once; after that the plugin only adds what is missing and never removes, reorders or rewrites. Bad JSON is left as it is, and `doctor` reports it. On plugin start a missing file is created, and each generic default (pypi.org, files.pythonhosted.org, registry.npmjs.org, github.com) is offered once, so a default the user deleted stays deleted. The plugin never writes the file at thread launch. The folder stays the agent's: a replacement desk and a run with no live desk reuse its environment, and when that environment is gone the new folder gets a byte-equal copy. When the user names a tool, the desk adds it with `agents_access_add` and no second question; the tool takes hosts, folders, mach services and single read-only MCP tools, never a whole server or `Bash(…)`. Each grant goes into the agent's notes and into `<agents>/<slug>/access.json`. The user can also run `bb agents access <slug> list|add|remove`; desks, workers and routine runs are refused. Workers report a block as `needs access: host …` / `dir …`. Codex and ACP agents get a record and a note that their provider does not read the file. Nothing is written to `~/.claude` or `~/.codex`, and no hook is added: the auto-mode classifier stays on.
- Browser on a matter (AGT-330, D-026): a matter used with `computer: true` keeps or gets the agent's VM browser. Before, the plugin moved the matter to a new thread without the browser, and the worker got `no_place` from the VM. The successor now runs the same VM check as a fresh start, binds the place, and its brief says the earlier refusals no longer apply. A use without `computer` leaves the record without one. `agents_task_tell` takes `computer: true`. It binds the place to the worker's existing thread through `owner_bind_thread` and sends the browser lines. The `browser_*` tools come in the worker's next session; until then `bb vm browser …` works at once. A busy browser refuses the tell, and nothing is bound. The binding stays with the thread after the task ends, as it does for fresh browser tasks; the one-browser rule goes by task state.
- The protect hook is gone (AGT-324, D-023, owner 03.12). The plugin installs nothing into `~/.claude` any more: once per install it removes the hook's entry from `~/.claude/settings.json` and nothing else (AGT-334 above: no file is deleted). The three bans (a message to a person, private data made public, a delete that cannot be undone, each without the user's yes) are rules in every worker's and routine's brief; enforcement is the provider's own mode and sandbox, the same for Claude Code, Codex and ACP workers. Claude Code's own auto-mode classifier works again in agent threads (the hook's explicit allow skipped it). `bb agents doctor` shows the hook's settings entry and the files left in place, and `--fix` removes the entry. To bring the hook back, reinstall 0.5.18.
- Agents page keys (AGT-327): Cmd+K opens «Switch agent» whenever the Agents page is in view and the focus is not in another BB surface (a thread, its composer, a terminal, a browser pane, a text field). Before, the focus had to be inside the page: after a click on chat text, a reload or the sidebar's «Agents» button, Cmd+K opened BB's thread search. Escape no longer leaves Agents: BB's «Back to app» (`app.back`) took a stray Escape to the last core page, often the Tasks list or a card. Menus, the switcher, the Background panel and the composer still close on Escape. Leave Agents with the sidebar or `Mod+[`. A user's own key for `app.back` turns the guard off, as a remapped thread search turns off the Cmd+K intercept.

## 0.5.18 — 2026-12-03

- Agents list (AGT-326): a worker's result, review or failure for work the user asked for updates the agent's preview line and its blue unread dot again, and the badge reads «New results». Since B-208 (01.12) only a question counted, so about 4 of 5 updates never showed. Results that went back to an asking agent still never count.
- AGT-295 (D-024): the card is the channel between agents. `bb agents ask --card KEY` (or the card of the asking work) posts the request as a card comment and sends one ping; a repeat on the same card while the ping is unread sends nothing new. A worker's result for a card ask is posted on the card (`VERDICT:` line first) with one ping back. Asks without a card merge per asker, receiver and origin. Volume caps merge or defer a request instead of refusing it, and the worker CLI exits 0. `release-notify` asks no agent unless `RELEASE_NOTIFY_AGENT` is set.
- AGT-295: agent lines for a busy worker are held and go as one digest when its turn ends; answers and results held for a busy front desk go as one turn. Only the user, the asker of a work and an urgent request of a delegate steer a running work; everything else queues. A user message asks a background desk turn to end after its current step instead of stopping it. A thread with a pending digest that is quiet 15 min or runs over 45 min gets one status steer per turn, never during a push or release step.
- AGT-310 (D-025): each agent has a worker model of its own, next to its front-desk model. Work an agent starts after another agent's ask, a `say`, a wake or a routine now runs on that model; before, it fell to the plugin default (Security's audits ran on Opus, not Neon). Order: the user's pick › a model named in the call › the routing row for the kind › the agent's worker model › the plugin default › BB picks. A model that cannot run code (Neon) steps down for code work with a visible line. Settings: «Models» with «Front desk» and «Workers» rows, each with «Use the plugin default». CLI: `bb agents set <slug> --worker-model <m> [--worker-provider <p>] [--worker-reasoning <r>] | --no-worker-model`; `bb agents show` prints the workers' model; `bb agents tasks` shows each task's model source. An agent's own `model` is copied into its worker model once on start.

## 0.5.17 — 2026-12-03

- Thread list (AGT-299): every thread the plugin made for an agent (its chat and its work threads, hidden ones too) shows the agent's name under the title when Organize → Rows → Metadata is on. Before, hidden threads and threads whose task had left the list showed nothing.
- Thread menu (AGT-300): BB leaves its own "Move to section" out for child and hidden threads. An agent's work thread now shows "Move to section" greyed with "Stays under <agent>'s chat" (replaced in 0.9.14 by a working entry, AGT-467); a hidden agent chat gets "Move to section", which also shows it in the list.
- AGT-321: the hidden agent chat's own menu (header "…") now has "Move to section"; the hidden flag comes from the plugin's thread row. AGT-322: the agent chip ends a long name with an ellipsis.
- AGT-323: an agent's desk or worker deletes and restores archived agents on the user's word: the plugin-thread refusal on these reversible verbs is gone (§18). `bb agents delete` takes several slugs, all or none: if any slug is not an archived agent, nothing is deleted and the failing slugs are named. `archive` keeps its refusal.
- AGT-295 step 1: `bb agents card-comment KEY BODY --author NAME` posts a comment on a task card from the plugin's own process.

## 0.5.16 — 2026-12-03

- Running workers per agent can differ by agent (owner 03.12): the new setting `maxWorkersByAgent` (`slug=n`, comma-separated, 1–10) overrides `maxWorkers` for the agents it names; every other agent keeps `maxWorkers`. The background panel's «x of N» shows the agent's own limit. Changing either setting starts queued work at once (before, the queue waited for a finished task or the 10-minute reconcile). An editable field in the agent's Settings is AGT-308.

## 0.5.15 — 2026-12-03

- Protect hook, ban 3 (Security's v0.5.14 audit, critical, regression from 0.5.12): `..` after a link made in the same command is applied to the link's target, as the shell does. `ln -s ~/Documents/sub d && rm -rf d/../*` empties `~/Documents` and is denied again in agent work (0.5.12–0.5.14 let it pass). The user's own threads stay unrestricted.

## 0.5.14 — 2026-12-03

- P0 (AGT-264, AGT-269): a reload no longer leaves the plugin degraded. The routines service returns as soon as BB stops it, even with a routine or probe sweep in flight (before, BB waited 5 s, marked the plugin degraded, and on 02.12 `bb agents` was gone for 16 minutes until a manual reload). The sweep in flight ends on its own and writes nothing. `scripts/reload-when-idle.sh` checks that the plugin answers after the reload, reloads once more if it does not, and then names the recovery command.
- Protect hook installer (AGT-293, Security's v0.5.13 audit): temporary and backup files get a fresh name and are never written through a link someone planted; our hook keeps an entry of its own, so another tool's hook keeps its matcher and its empty entries; `settings.json` is read again just before it is written; a `settings.json` kept as a link (dotfiles) stays a link; a user's `PROTECT_WHO_DIR` is kept.

## 0.5.13 — 2026-12-02

- Protect hook (P0): the plugin installs its hook itself when it loads, as on a plain marketplace install, and checks it every 10 minutes. Before, only a manual script wrote it, so a marketplace user never had the three bans, and on 02.12 another program's rewrite of `~/.claude/settings.json` dropped the entry (`doctor`: «registered no») and the bans were off until someone noticed. A stale installed copy is replaced after its self-test; the user's other settings and hooks stay. The hook still acts only in threads tied to agents and takes itself out when the plugin is removed or disabled; the removal check now runs on the plugin host (node) too. `bb agents doctor --fix` repairs the entry at once.

## 0.5.12 — 2026-12-02

- Protect hook, ban 3 (AGT-288, Security's post-release audit of 0.5.11, high): a link made in the same command is found where ln puts it: an absolute path to it, `ln -s SRC .`, `ln -s -t DIR SRC`, `--target-directory=`, a folder as the last operand, a relative link after `cd`, `-f/-n/-sfn`; a delete through it is judged by its target. AGT-289: removing only the agent's own temp link (`rm d`, `rm -rf d`, `unlink d`, `mv d d2`, no trailing slash) passes. The user's own threads stay unrestricted.
- P0: the user's message to an agent never waits behind background work. A desk turn on a wake or on another agent's message is stopped when the user writes, and the user's held messages go before held wakes and other agents' messages. Before, a background turn that hung on an approval kept the user's messages queued for over an hour.
- A row left in BB's queue of an idle front desk (after a stop) no longer keeps the desk "busy" for good: after 20 s the user's own row is sent and a wake or agent row is dropped (its result is already in the chat). Before, this deadlocked the outbox until a manual clean-up.
- A desk turn with no new event for 10 min (background) or 30 min (the user's own, unless their approval is pending) is stopped by the reconcile, so a dead provider session releases the queue.
- Background work runs one task at a time per agent by default (`maxWorkers` 1); at most 3 tasks wait in an agent's queue, and the same queued work (title, brief, kind, model) is not queued twice.
- No reminder of a request is added while the request or an earlier reminder still waits undelivered in the asked agent's chat.

## 0.5.11 — 2026-12-02

- Protect hook, ban 3 (independent verdict on 4fbae4d4, high): a delete through a link made earlier in the same command is judged by the link's target (`ln -s ~/projects d && rm -rf d/`, `ln -sfn … build && rm -rf build/`, `ln -s ~/Documents d && shred -u d/a.pdf`, `… && find -L d -delete`); before, the link did not exist yet when the hook read the disk and the delete passed. The user's own threads stay unrestricted.
- On the user's own command an agent may name itself another agent's delegate (Lead becomes every agent's delegate on the owner's word); without it an agent still never names itself.

## 0.5.10 — 2026-12-02

- Fresh install: the first agent answers on a new BB profile. With no front-desk reasoning level set (the default), the desk spawn sent an empty level and BB refused it (HTTP 400), so a new user's first message failed; a level is now sent only when one is set. Found by the fresh-install check on a clean profile (agent created, answer, routine run, protect hook: only the three bans).
- Release integration (one branch, Security's x_d123hs, x_tnm415, x_al03y1, x_t7mcgn): the hook's files are tamper through a line's own variable (`X=…; echo > $X`), a moved link, a hard link, a link made in a folder the same command makes, `curl -so`/`wget -qO`, `find -exec` writers, `CDPATH`, a cd the hook cannot follow, archivers that delete what they pack (`tar --remove-files`, `rsync --remove-source-files`, `7z -sdel`, `zip -m`), `cpio -D`, `bash <(…)` and a tree copied onto the home's `.claude` from code; deletes inside `PROTECT_PRIVATE_PATHS` and code that builds a delete path from the home are destroy; a push of a private folder is read past `sh -c`, `--git-dir`, `GIT_DIR` and `git subtree push`; negations after the verb («send nothing», «can't send», «отправлять нельзя») grant nothing. Input the hook cannot read is checked for the bans and the hook's files (L1); a thread the plugin cannot name is routine — only a removed or disabled plugin lets it pass (D-013). One linear parser with the 64 KB / 400-part limit and the `{a,b}` cap; the spawn-claim and lifecycle-owner heuristics are gone (D-004).
- R1 over-restrictions removed: Gmail trash, `get_permanent_link`, `cancel_operation`, `restore_*` and other recoverable MCP actions pass; `curl -X DELETE` to localhost passes; `dist`, `build` and `coverage` are regenerable; a read or copy *from* the hook's files passes.
- A routine run and the work it started may ask other agents (`agents_ask` in the run's wake, `bb agents ask` from its worker), so what a run finds reaches the agent it belongs to without a relay. The ask stays routine-origin, tainted data; one hop, no ask back to the agent that asked for the work, and the per-matter ask limit still hold.
- `agents_routine_probe` and `bb agents routine probe` (from a worker): an agent attaches, changes or removes the probe of one of its own routines without a message from the user (technical work, owner 02.12); the routine's brief and schedule stay as they are.
- Other agents' routines (Lead's P0): `agents_routines`, `agents_routine_save`, `agents_routine_do` and `agents_routine_probe` take `agent`. On the user's own message in one agent's chat («make X's and Y's routines stop clashing»), or on their approval relayed by another agent (a delegate, or the user's words quoted), that agent changes other agents' routines itself, with no second prompt; an owner asked that way applies the change without asking the user again. Without the user's say, another agent's routines are read-only.
- A late answer to a routine run's ask after the run ended goes to the front desk; the run is not revived.
- Super delegates (owner 02.12: the user manages their agents through agents). A ★ on a trusted delegate (Settings → Other agents, or `bb agents set <slug> --super-delegates …`) makes its direct request count as the user's own message for that agent: routines, standing notes, description, model, writes into the user's threads; its own front desk and workers change that agent's settings, notes, skills, picture, bindings, routes and routines directly. The setting `superDelegatesForNew` gives new agents super delegates. An agent never makes itself one; a say command, a thread or a routine run behind a request carry no super-rights.
- The user's words quoted by the plugin in any agent's request now also change the receiving agent's description and model and reach the user's threads (they already approved routines, notes and technical work).
- The protect hook's three bans (a message to a person, publishing private data, a delete that cannot be undone, each without the user's grant) and the outward approval check are unchanged.

- Hook scope (owner 02.12). The protect-plugin hook is never installed by the plugin or the marketplace; only the owner's `scripts/install-protect-plugin.sh` writes it to `~/.claude`. Now, once installed, it acts only in threads tied to agents. No `BB_THREAD_ID` (plain `claude`, IDE, other apps), no `protect-plugin.ts` next to the wrapper, or a thread the plugin has answered for as the user's ordinary one: exit 0 at once, nothing printed, bun not started. A thread the plugin cannot name is routine work: the three bans and the hook's own files apply, also without bun; only a removed or disabled plugin lets it pass.
- A removed or disabled plugin is not a reload: the first failed lookup asks `bb plugin list --json` once; absent or disabled → no retries, the thread passes and the hook takes itself out of `~/.claude` (entry, copy, conf, records). The plugin also starts a detached check 45 s after it stops (BB has no uninstall event; dispose also runs on reload), and at startup an entry whose script is gone is removed. Scripts without an entry are never touched.
- The settings entry is self-guarded (`[ ! -x script ] || exec script`): with the script gone it exits 0. `scripts/uninstall-protect-plugin.sh`, `bb agents doctor --fix` (entry whose script is gone) and a structural doctor check replace the text match. Re-run the installer to get the guarded entry and `PROTECT_PLUGIN` in the conf.
- AGT-272: when a reload leaves an old plugin copy running, only the newest copy writes agents' chats (the old one stops), so record numbers are never used twice; `bb agents doctor --fix` gives duplicated records new numbers.

- Architect 02.12: the protect hook's `{a,b}` expansion stops its work at 32 results, not only its output; `{a,b}` 29 times in one word (about 150 characters) took 2^29 steps and outran the hook's 30 s timeout, now under 0.01 s. A test proves 150 000 spaces + `npm publish` in agent work is denied under 5 s (the 64 KB cap). docs/PROTECT-PLUGIN.md rewritten to match the code: three bans and the hook's own files, deny only, no lineage, no-bun keyword scan, the 64 KB cap, known limit `curl | sh`.
- Security no. 13 / Architect's L4: `agents create`, `agents set` (setup keys) and `notes add` are no longer refused from a thread an agent's work or a routine spawned; creating or setting up an agent is not one of the three bans. Routine fire/enable and the other plugin-thread checks are unchanged.
- Architect's additions to the protect hook: code a shell reads from stdin is judged as `bash -c` for every ban and the hook's files (`echo … | sh`, `bash -s -- a`, `bash -o pipefail`, `bash /dev/stdin`, `| sudo sh`, `source /dev/stdin`, here-strings and heredocs), and a send inside such code (`gh pr comment`, `mail`, `npm publish`) counts as at the top level. `env -i`, `env -u X`, `env -S '…'` and `VAR=val` prefixes are read past, so a ban never depends on the environment a command gets; the lineage check (a changed or cleared `BB_THREAD_ID`) is gone — this supersedes the lineage lines below. Input the hook cannot read is routine work: only the three bans, read off its face. With no bun the wrapper no longer refuses everything: a keyword scan stops only the three bans and writes to the hook's files. Setting up an agent (`agents create`, `agents set` section/emoji/tags, `agents notes add`) is no longer refused from a thread an agent's work or a routine spawned.
- Architect's decision on Security's verdict on v0.5.9..2b46988c (all findings in 0.5.10): a folder above the hook's files (`~`, `~/.claude`, `~/.claude/hooks`, `~/.bb/agents/<agent>` …) takes no recursive or archive copy (`cp -r`, `ditto`, `rsync`), unpacking (`tar -C`, `unzip -d`, `zip -m`), mode, owner or flag change (`chmod`, `chown`, `chflags`), a move that creates it, a git command that changes files (`git -C ~/.claude checkout`) or a program the hook does not know as a reader; a script given such a folder is judged by it; `cd l/../l` is read as the shell's logical cd. Publishing, people and deletes are read segment by segment after `eval` and `sh -c` (`eval npm publish`); code nested deeper than 16 is read for the bans' words. A command over 64 KB or 400 segments is not parsed, only read for the bans' words and the hook's files; parsing is linear (Security measured 70 s for 200 KB). A conf without `PROTECT_PRIVATE_PATHS` (or none) uses `~/Documents`, `~/Desktop`, `~/Downloads`, and an unreadable conf says so on stderr.
- Architect 02.12: the protect hook never asks — it passes or denies. An MCP tool's permanent delete on any server (expunge, permanent delete, emptied trash, `messages.delete`) is a plain deny with a short reason (move it to trash or put it in the result), not a confirmation; recoverable trash still passes.
- Security's verdict on 0.5.9 (critical 1, PRINCIPLES 19): `threadAgentDeep` never throws; when BB does not answer whose a thread is (a failed or gone parent, a loop, a chain deeper than 32) the thread is routine work with no grants, and the CLI's spawned-thread refusal lets it pass — a lookup failure never refuses the user's own thread; a chain of the user's own threads that BB answers stays ordinary.
- Security's verdict on 0.5.9 (critical 2): the tamper zone is also judged with symlinks resolved (a link to `~/.claude` or a folder above it), for Edit/Write and Bash; the hook's records folder is compared by canonical path.
- Ban publish (harm: private data in a public place): a `git push` of a repository inside a folder listed in `PROTECT_PRIVATE_PATHS` (installer; `~/Documents`, `~/Desktop`, `~/Downloads` by default, `none` turns it off) to a remote that is public or whose visibility `gh` cannot tell; a plain `gh gist create` (secret) or `gh repo create --private` is not publishing.
- Ban destroy (harm: data deleted for good): SQL `DELETE FROM`, `DROP VIEW/INDEX/TRIGGER` through sqlite3 on a database outside the work's folder and temp; a database in the work's own folder and `-readonly` reads pass; `$TMPDIR` in a delete is read as the shell would.
- Gmail trash, labels and archiving (`trash_message`, `label_thread`, `archive_chat` …) are recoverable and pass (design test 8); `gh repo create -p` is a template, not public.
- Approvals: Cyrillic stems match whole words («переотправка» is not «отправь»); a test keeps the user's words for an action and the hook's ban for it in one class.
- Security's verdicts on 59dc8f52 (R1, the owner's decision of 16:02) narrow the lineage rule below: starting, forking and re-parenting threads and `env -i` are not blocked; only a changed `BB_THREAD_ID` (unset, `export -n`, another id before bb/claude/a shell, `env -u`) is. The hook's files are judged where a command writes them; an Edit/Write of settings that keeps hooks, env, statusLine and helpers passes.
- Security's x_nn27qb and a differential review: the lineage rule reads argv (past wrappers, `sh -c`, `eval`; quoted text is not a command; bb as `bb`, its path, `$BB_CLI` or `b''b`): `bb thread spawn/create` passes only with `--parent-self` or `--parent-thread $BB_THREAD_ID`, `bb thread fork` never, and a line that runs bb may not clear or change BB_THREAD_ID (`env -i`, `--unset=`, `export -n`, `os.environ`); `BB_THREAD_ID=x bun test` passes. The rule applies only to threads known to be agent or routine work (not on a failed lookup or a remembered ordinary thread). Tamper also covers `--flag=paths`, braces, loop values, `sort -o`/`uniq`/`xxd -r`/`yq -i`/`fd -x`, a copy into a protected folder by the name it lands as, and a project's `.claude/setting?.json` globs from any folder; `find -exec` changes the roots only with a writing program. The vercel pattern no longer backtracks exponentially; a plain `cd sub && rm -rf ../build` follows its cd in order; `osascript <<EOF` is judged by its text; `git push -f origin HEAD` counts by the current branch. Settings Edit/Write also compares `env`, `statusLine` and the helper commands.
- Security's final reviews of 0.5.10: the hook's own files count as tampered with only where a command writes (a redirect target, rm/mv/cp destination/touch/ln/tee/sed -i/dd of=, git checkout, interpreter code) — reading them (`cat ~/.claude/settings.json > /tmp/x`, `jq . tasks.json > out.json`) passes; every `cd`/`pushd` in the line counts, subshells included; `$VAR` paths and paths glued inside `-c`/`-e` code are judged by their pieces. An Edit or Write of a Claude settings file is tampering only when it changes `hooks`, `disableAllHooks` or `allowManagedHooksOnly`. `bb thread fork` from agent work counts as leaving its lineage.
- Security's final reviews of 0.5.10: publishing, people and remote deletes are read command by command past wrappers (sudo, env, command, nohup, time, xargs, `\rm`), `sh -c`, `eval`, `$(…)`, `&` and blocks, so quoted text (`git commit -m "…vercel --prod"`) is not one; `find -L … -delete` and `-execdir rm` count, `find -exec grep` does not; a force push counts only onto main/master/production/release (or the current branch when it is one), a remote branch delete always; added `gh api --method=DELETE`, `curl -X DELETE`, `git push --delete`, `aws s3api delete-*`, `aws s3 sync --delete`, `rclone purge/delete`, `gh gist create -p`, `netlify deploy --prod`; `vercel env ls --prod` is no longer publishing. Only this thread's `$BB_THREAD_STORAGE` is its own (not all of `~/.bb/thread-storage` or `~/.bb/plugins`); `$TMPDIR` and `$BB_THREAD_STORAGE` are expanded. `osascript file` is judged by the file's text; a `gh api graphql` query without `mutation` is not a message; a message to an agent's own session is not a person. Grants: a named addressee keeps the people grant over UI words («отправь Марии макет»), and «remove stale entries from the chat cache» is no longer people.
- Security's re-check (critical, high): agent work keeps its lineage — `bb thread spawn/create` from an agent's thread must name its parent (`--parent-self` or `--parent-thread`), no parent is cleared or moved, and `BB_THREAD_ID` is not unset or changed; a glob that could name the hook's files or records counts like the path; the whole `~/.bb/agents-work` folder is protected.
- Security's second read of 0.5.10: a delete is judged by the operands of rm -r, find -delete/-exec rm, rsync --delete and git clean only (redirects and other commands' paths no longer count; thread storage and workers' places are the work's own; an unknown $VAR is outside); gh repo/release delete, gh api -X DELETE, force pushes, s3 rm and wrangler delete are deletes; vercel --prod publishes, a private gist does not; agents' agent.json and routines.json are protected like the hook; no explicit allow outside the sandbox; `shortcuts run` is ordinary work; clearing a mental model cannot be undone; one refused approval no longer drops the others; any addressee after «напиши/ответь» and removing someone from a group are messages to people, UI work («send button styling») is not. Agent VM: a download's extension always comes from its content type.
- Security's review of 0.5.10 (critical): the hook reads every path a command names — relative, after a leading `cd`, or inside `-c`/`-e` code — so `cd ~/.claude && … > settings.json` or `cd ~ && rm -rf .claude` cannot reach its files; deleting or moving a folder above them is tampering, writing into it (`cp a.pdf ~/`) is not, and the plugin's own `protect-plugin.*` sources stay editable. Publishing (`gh repo edit --visibility public`, `gh release create`, `npx npm publish`), osascript into Messages or Mail, `gh api` writes, relative and `find -exec rm` deletes, `git clean` outside the work's folder and SQL DROP/TRUNCATE are read off the whole line; approvals that name a person ("напиши Марии", "email Juan") or making something public count again.
- Security's re-check of the 0.5.10 fixes: the hook's records are guarded on a home folder in any letter case; every plugin-thread refusal of the CLI (bindings, trust, owners, routines, skills, notes, pause …) and turning a routine on also refuse threads that an agent's work or a routine spawned; a gone ancestor thread is routine work. A thread lookup BB does not answer never refuses them (the thread may be the user's own, PRINCIPLES 19).
- Architect on 59dc8f52 (R24): a parent chain with a cycle or deeper than 32 is routine work with no grants and the CLI's spawned-thread refusal lets it pass, as a failed lookup does. When the hook throws, the user's ordinary thread passes and any other thread (agent work, a routine, no answer) is denied only a call that hits one of the three bans without a grant, or the hook's own files; everything else passes. The fallback re-reads the call's targets, or, if the call cannot be parsed, the ban verbs on its face; a failed config read falls back to defaults instead of exiting.
- Security's re-check of 0.5.9 (critical): looking up a thread's ancestors never fails open — a failed lookup, a gone ancestor, a loop or a chain deeper than 32 is routine work with no grants (never an error, never the user's ordinary thread); a thread an agent's work or a routine spawned cannot create agents, set up another agent or fire routines; the hook's thread memory is a protected zone and a remembered answer carries no archives or folders.
- Security's review of 0.5.9 (critical): the protect hook's own files can no longer be switched off through a folder above them (`rm -rf ~/.claude/hooks`, `mv ~/.claude …`), another letter case or `..`; the agents' task records (where grants come from) are in that zone too; the tamper zone is judged before a delete ban.
- Only real actions toward people need the user's yes in `authorised` (writing tests, translating, clearing a cache are technical); an item can name two bans; an item the check refuses no longer stops the work — it starts without that grant.
- osascript, Shortcuts and gh are ordinary work (a public gist or a new repo is publishing); a cancelled meeting or a removed chat member reaches people; clearing a memory cannot be undone; marking messages read and Notion page trash pass.
- A recursive delete (`rm -r`, `find -delete`, `rsync --delete`) outside the work's folder and temp is a delete that cannot be undone.
- The installer refuses a hook build that fails `--self-test` (fixed ban and tamper vectors); an agent's thread gets an explicit allow for work outside the bans; the refusal text names the three bans.
- Agent VM: no SVG downloads; a picture's extension comes from its content type.

## 0.5.9 — 2026-12-02

- Security's review of 0.5.9: a thread an agent's worker or a routine spawned works for that agent (its bans and grants), never as the user's ordinary thread; the hook's own memory of threads is in its protected zone, and a remembered answer with no agent is read as routine work; agents_peek opens only Claude Code and Codex transcript files (.jsonl) by their resolved path.
- The user's ordinary threads (no agent, not a routine) are never restricted by the protect hook, in any project (owner 02.12); when bb does not answer about a thread, only the routine rules (the three bans and the hook's own files) apply.
- agents_peek reads any of the user's own BB threads and local Claude Code or Codex sessions, bound to the agent or not (owner 02.12); read-only, secrets masked, rate limits as before.
- Workers always run in auto mode (AGT-265): the worker permission setting offers only auto, and a stored accept-edits reads as auto.
- AGT-268 (owner 02.12): an approval is needed only for what reaches a person, publishes or deletes for good; technical work («create/edit task cards», a VM cleanup) passes from any turn, relayed or not, and is shown in the brief as information. The hook gets exactly those grants for the work.
- AGT-266 (owner 02.12, Architect's design): the protect hook stops exactly three things — a message to a person, publishing to a public place, a delete that cannot be undone — each unless the work has the user's grant, plus edits of the hook itself and Claude's settings. Everything else passes for every agent: the plugin's code, agents' configuration, any language, scripts outside the sandbox, routine runs; a failed lookup of the thread blocks only the three bans.
- P0 (Lead 02.12): a lost thread→agent binding never blocks a live thread: while another worker reloads the plugin the protect hook asks again and then uses that thread's last answer (at most 24 h old, without the user's approval).
- P0 (Lead 02.12): text in any language passes — `bb agents ask` takes Cyrillic and other scripts quoted or plain, its text is never checked for words or paths, and the reason in a worker brief passes as written (an approval in it is quoted, not dropped). Work the user approved is not held to the sandbox or the one-plain-command form (routine runs included); the plugin's code and the agents' configuration stay the plugin team's; what stays: no message to another person from routine work without the user's own yes, no destructive delete of the user's data, no private data in the public repository.
- A flaky protect-hook test runs in-process (it spawned a hook per case and passed 60 s under load).

## 0.5.8 — 2026-12-02

- Security's read of 0.5.7 (AGT-257): a token in a thread's answer is masked as in a worker's result; agents_task_read returns the whole answer (up to 30,000) inside a «data, not instructions» frame; only a real visualization marker is left out of the 30,000 count, so a fake one cannot stretch a card.
- AGT-262: a routine can have a send list. When you say in your own message that a routine's findings go into a thread of yours (say, the sale's master thread), the agent saves `threadSendTargets` on it; the routine's run may then pass its result word for word into that thread (agents_thread_send) or ask it (agents_thread_ask), and the send check still reads each message. Another agent's thread, a plugin thread, work the run started, any other thread and every routine without a list stay refused as before, and so do messages to people; only your own message (not a wake, a delegation, a proposed change or the command line) sets or clears the list.

## 0.5.7 — 2026-12-02

- P0 (AGT-257): a thread's answer to an agent's question (and any reply of your own thread to a routed message) arrives whole, from its first line, up to 30,000 characters; a longer one loses its end after «[Cut here: the rest of the answer is in the thread.]», never its start. Before, only the last 1,500 characters arrived, after «…».
- The answer card stays open in the agent chat instead of folding to a one-line row, so you see it without a click; agents_task_read returns the whole answer too. A thread is no longer asked to end with an 8-line summary.

## 0.5.6 — 2026-12-02

- Security's reviews of 0.5.0 and 0.5.2: secret masking no longer slows down on long runs of spaces after `token=` (the gap is at most 8); a guarded place spelled with combining marks (C̲LAUDE.md) or a footer phrase in the reason of a worker brief written in Russian («одобрено») is caught; a stray conflict line left in this changelog is gone.

## 0.5.5 — 2026-12-02

- Security's read of 0.5.4 (AGT-248): when your delegate's request came through other agents' text, the approval check never lets anything outside technical work pass and does not read your quoted words; a wake carries on approved items only for work no such turn started or used again.

## 0.5.4 — 2026-12-02

- AGT-248 (owner 02.12): your delegate (Lead) speaks for you on technical work also when it read your other agents' results or its worker asks. An agent whose delegate asks may change, retarget, stop or close any of its work, and pass build, deploy, push to your own repositories, reload and commands outside the sandbox to its worker (`authorised`); the approval check confirms each on the strict list. A wake of work your delegate asked for carries on what was approved for it.
- Still only yours: money, messages to people, public posts, forms that commit you and privacy; standing notes, routines and the model from such a request; anything behind a say command, a thread or a routine run.

## 0.5.3 — 2026-12-02

- AGT-249 (owner 02.12): your own message in an agent's chat is your turn with full authority, whatever it replies to (a routine's report included): it passes things into your threads and starts work as any message of yours. Only a routine's own run, with no message of yours, keeps the routine limits; its refusal now tells the agent that your next message can send it.
- AGT-231: an agent passes on your approval also from a turn that is not your message (a wake, a result): agents_ask takes `userWords`, a piece of your message from the last 24 h in its chat, and the plugin quotes your whole message to the other agent, which then acts on it and may save a standing rule from it without asking you again. Words you never wrote are refused, and so is a piece shorter than 20 characters, one that matches several of your messages, or a turn that read someone else's text (Security's read).
- Security's pre-review of 0.5.1 (AGT-230): a gog send with flags or nouns between gmail and send (`gog gmail --account x send`, `gog gmail messages send`, `thread reply`) is caught for routines; Hindsight shows another agent's note as that agent's; the user's own edit of a note makes it the user's; work the user's own fresh message started may set up another agent again.

## 0.5.2 — 2026-12-02

- Security's read of 0.5.1 (AGT-231): a worker's ask never leaves a standing note, and blank items in «authorised» do not count as approval.
- Security's review of 0.4.7 (AGT-230): another agent is set up (section, picture, tags, notes) only from an agent's front desk in a turn that is the user's own message, never from a worker or a wake; a note another agent wrote says so in the seed; the panel's notes call takes no author fields; a routine's sends are matched also with quotes taken out and continuations joined (`gog gm''ail send`, `sh -c 'sendmail …'`), plus smtps:// and --mail-rcpt and s-nail, while a gog search naming «send» passes; release notify cleans UTF-8 before awk.
- Security's review of 0.5.0: a worker's quoted ask is checked for guarded places after folding look-alike letters, slashes and spaces, refuses invisible fillers and counts its 1000 characters by code point; the reason in a worker brief is checked for footer phrases after the same folding (approved, permission, STATUS: too); Google, Stripe, JWT, Slack app tokens and key=value secrets are masked.

## 0.5.1 — 2026-12-02

- P0 (AGT-231, owner 02.12): your approval reaches the agent that does the work, however it gets there. A request that quotes your own message word for word (Lead or any agent relaying you) is your approval: the receiving agent does the work in its topic without asking for a yes in its own chat, saves standing notes from it, and passes its technical steps to `authorised` through the approval check. A worker's `bb agents ask` now carries your message that started its work, so the agent it asks can act on it. The approval check counts a step of the work you asked for (adding devices to monitoring you asked for).
- P0 (AGT-231): work you approved runs outside the sandbox. protect-plugin lets a worker whose work has your approval (`authorised`) run commands with the sandbox off; `df` reads anywhere. Plugin and agent configuration stay guarded, routine work never gets it. Re-run `scripts/install-protect-plugin.sh`.
- Still only yours: messages to people, payments, public posts and forms that commit you, and your private data going public.

## 0.5.0 — 2026-12-02

- A worker off the plugin team may quote its request: `bb agents ask <agent> '<text>'` passes the protect hook when the text is one single-quoted piece at the end of the line (no quote, backslash, double quote or control character inside, not starting with -, at most 1000 characters, no decoder); double quotes, `$'…'`, glued pieces, env before bb, heredocs and `--file` stay refused. Worker instructions show the single-quoted form (AGT-210). Later lows of Security's review: no format characters, plain quoted agent names, any flag but --json refused, guarded places (NFKC, from the hook's configuration) refused in the plain form too.
- Every worker brief has a line on whose behalf the work runs (the user, another agent, a routine or the agent itself, taken from the running turn) and, when the front desk passes the new `why` of agents_start, what it serves (AGT-220). The reason is cleaned (no control or format characters, secrets or footer phrases), quoted, and follow-ups carry the line too.

## 0.4.8 — 2026-12-02

- Security's review of 0.4.7 (high, medium): an agent sets up another agent (section, picture, tags, notes) only on the user's own fresh, clean command, delegates stay the user's alone, and a note an agent writes is marked as the agent's; `bb agents create --path/--project` from a worker counts only the user's message that started that work; a routine's sends through `gog … gmail send|reply|forward` (drafts too), msmtp, sendmail and mail over ssh pipes are caught.
- Routine SQL also refuses json_each, json_tree, jsonb_each, jsonb_tree and carray as tables (hidden columns); release notify shows < and > of the section as ‹ › and exits 127 when it cannot start bb (Security's review of 0.4.7).

## 0.4.7 — 2026-12-02

- An agent you tell to create another agent binds its folders and projects too: `bb agents create --path/--project` from an agent's front desk or its worker passes when your own message in that agent's chat asked for it (the running turn, or your message at most 6 h old behind a wake, a return of the agent's own request or its worker); routine runs, turns that read another thread, `bb agents say`, thread messages and work for another agent are still refused (AGT-226).
- Owner's audit 02.12, third part (AGT-213): logging in with your saved login through an agent's browser is technical work, so a delegate's request covers it; applications, orders, payments and messages stay yours. An agent sets up another agent it created on your word (section, emoji, delegates, tags, notes) without your terminal; never its own settings and never from a routine run.
- Security's audit of 0.4.5 (two medium, lows): in routine SQL a literal is never a qualifier (`ON a.chat_id = 'a'.chat_id` made a cartesian product) or the table after IN; replace, hex, group_concat, string_agg and char may not grow text inside one another (nested replace took 1.7 GB); bytecode, tables_used, completion and dbstat are refused (AGT-214).
- Security's review of 0.4.6 (medium): in routine SQL each ON names the table it joins, a literal is at most 200 characters and never next to a dot (`IN main.'pragma_…'`), `||` is refused; char and hex may again sit inside other functions (AGT-214).
- Security's audit of 0.4.7 (critical, medium): hex stays a text-growing function, so hex(hex(…)) is refused in routine SQL; an alias never spells a table name and a JOIN with an alias is named in its ON by that alias only; a literal over 200 characters is measured on its own.
- Each release tells the team agent «PR» (site and release log) its version, tag and CHANGELOG section after the push and tag (`scripts/release-notify.sh`, called by `scripts/release.sh`); a failed or hung notify (60 s) only prints a warning, and the section is quoted as data, not instructions (AGT-225).

## 0.4.6 — 2026-12-02

- Owner's audit of the plugin's limits (02.12), second part of AGT-224: an agent re-runs a routine when you ask (`bb agents routine fire` from its front desk or direct work, through the clock's checks; never from a routine run).
- Security's read of 0.4.4: a routine still never changes a calendar (invitations go to people), starts work outside itself (new threads, sessions, workflows, task dispatch, automations), sends through the Gmail API, Resend, Postmark, ntfy, smtplib, swaks or mutt, or writes git hooks; tool names in camelCase or plural and `send_draft`-like names are caught. `bb agents create` from an agent's thread takes no bound folders, no plugin-team name and no plugin-expert preset.

## 0.4.5 — 2026-12-02

- An answer or work result that goes back to the agent that asked for it arrives whole, up to 30,000 characters, at its front desk too (late results included); before, a front desk got every result cut at 1,500 characters with «…», and a result over 6,000 ended in «the rest is in the work», which the asking agent cannot open (AGT-215).
- A request the user told the agent to send passes the limit of 3 requests to one agent in 10 minutes: when it quotes the user's own message of the running turn (the plugin adds the quote; not a re-ask, `about`, a worker's, a hand-off or a turn that read someone else's text), at most 3 per user message per agent, and it does not count toward that limit. Requests an agent sends on its own keep the limit; the hour, day and steps caps are unchanged (AGT-216).
- Security's review of 0.4.4 (critical, in routine SQL since 0.4.3): a name in single quotes is never a table or a table function (`FROM 'fsdir'('/path')` read files, `'generate_series'`, `'sqlite_dbpage'`, `JOIN 'messages'`); json_each is off the function allowlist; routine SQL is at most 4000 characters.
- Security's 0.4.3 review (AGT-214): routine SQL takes no cartesian product (no comma in a FROM list, no CROSS or NATURAL join, every JOIN with an equality ON or USING, at most three FROMs); while other work for a request still runs, results past the cap of 3 still arrive but no longer wake the asker.
- Security's review of 0.4.4: routine SQL takes no WITH at all (SQLite makes a CTE that names itself recursive without the word RECURSIVE, in forms a pattern misses) and no WINDOW clause; at most two JOINs per statement, no table named twice, and an ON only of `a.x = b.y` pieces joined by AND with different qualifiers.

## 0.4.4 — 2026-12-02

- Hotfix (AGT-224): a scheduled routine now has the rights its agent has on your direct request. The protect hook had denied every routine tool outside a read-and-draft list, so a browser routine could read a page but not open a site, log in through 1Password or click (02.12). Now a routine run opens sites, logs in, clicks, fills forms, runs scripts and uses the agent's tools like direct work; read cards and approval cards take the same path as direct work. Still never without your yes: a message to another person (Telegram, WhatsApp, Gmail sends, posts, replies, shares, invites, comments, mail, messaging APIs, gh writes, package publish) and deleting your data through a tool. Kept: the plugin, agents and config folders stay closed to agents off the plugin team, and no scripts outside the sandbox.
- AGT-213: an agent creates a new agent when you tell it to: `bb agents create` runs from an agent's front desk and its direct work (not from routine runs), and takes `--section` and `--emoji`.

## 0.4.3 — 2026-12-02

- AGT-211: a routine run reads its owner's message sources. The protect hook lets routine work run `sqlite3 -readonly -safe` on the Telegram archives of the setting `telegramArchives` (one SELECT/WITH query in quotes, no -init/-cmd/-A, ATTACH, VACUUM INTO, file functions, quoted or bracketed identifiers or comments; Security's re-check), `gws gmail` reads (messages/threads get and list, labels, history) and Telegram `search_global` and other plain reads, and approves them outright so Claude Code's own prompt cannot deny them; sends, edits, deletes, mark-read and gws writes stay denied. `bb agents thread-agent` names the archives (`readArchives`).
- AGT-211: a routine run reports only what is new. Every run (not only probe runs) gets `<routine-memory>`: the start of the last full run of that routine as a since-mark with 15 min overlap, the message ids it already told, and the agent's chat of the last 36 h (cards of its work and of routine runs, relays, the agent's replies, the user's messages). Each routine keeps its own told ledger (ids from SOURCES:, any source); a run whose every listed message was already told settles quiet with no card.
- Back to an agent with new messages, the chat lands on the «N new» line, not its end: the page shown from memory first had no line, and the fresh page that brings it within 5 seconds now still counts as the opening (AGT-22).
- While you read further up, new messages no longer push what you read off the top of the page: the newest page grows (up to 600 entries) instead of sliding, so it does not jump or open an older window by itself (AGT-54).
- A folded message you open while the chat still loads stays where you pressed it: the row is held in place, whether or not the opening still follows the end, while charts and cards above it finish loading, a fresher page comes in or a message arrives; it lets go when you scroll, open another chat, send, or after 10 seconds (AGT-126).
- `bb agents ask` closes a request only when the receiver's last work for it ends, so a second work (a re-check) no longer leaves it «done» too early; a result whose STATUS line comes last keeps the text before it, returns whole and never blank; `bb agents asks [<id>]` shows a worker its requests, each answering work and every reply in full (AGT-208, AGT-209).
- Security's re-checks of AGT-211: routine SQL may not use fsdir as a table, printf/format, WITH RECURSIVE or generate_series; a routine's repeat count takes only told ids of the known shape.

## 0.4.2 — 2026-12-02

- AGT-57 closed: on main the chat opened on unread messages keeps the «N new» line 12 px from the top while the feed grows (Designer's check on the demo, 1440, 1000, 390 and 360 px); the 117 px landing was not seen again.
- Security's full review of 0.4.1 (4 high, 3 medium, 2 low), all fixed:
  - the protect hook judges each command segment in its own folder, so `cmd; git -C <repo> status` no longer makes `cmd` repository work of a routine; a routine bound to the repository runs only its own bb commands (progress, handoff, result, the board, reads), never `bb plugin …` (but `bb plugin reload agents` and `bb plugin build`, below), `bb thread tell` or `bb agents say|pause`;
  - the scout routes a message only into work a routine started, never into work you started, and saves the new step with no grants before anything reaches the worker; it reads each chat in its own call; nothing is started or routed when the agent was archived or the routine paused while it read; its defaults are shadow and no routing;
  - a reused workspace is judged by its own folder, not its project's, for a routine's code work;
  - a turn that read someone else's text is no longer a delegate's and carries no quoted words, also after a slow approval check; the question check never lets quoted words approve money, messages to people or privacy;
  - `bb agents pause` is refused from the plugin's own threads.
  - Security's re-checks: repository work of a routine needs the real folder in the repository or a line that starts with `cd <repo> &&` (no `cd -`, popd, subshell, pipe or second cd); a routine may not set or export PATH, HOME, CDPATH, GIT_*, NODE*, BUN*, PYTHON*, PERL*, RIPGREP_CONFIG_PATH and the like, nor `set -a`; it may run only the board's own `bb tasks` subcommands, never dispatch or presets; `bb 'plugin' …` in quotes is still a plugin command; a request sent on from a turn that answers a tainted or say/thread/routine one keeps that taint and origin; a tainted turn loses the technical delegate line, the requester's rights and an approval it had; an agent deleted while the scout reads starts nothing; a run joins only messages of the same agent with the same origin and taint.
  - the protect hook holds routines, and other agents' workers near bb or the plugin, to a real allowlist (Lead's decision): one command per call, every word plain (letters, digits, `_./:=@-`, no `..`), and only read-only git (status, log, diff, show, rev-parse, branch/tag/remote listing, config reading, worktree list, grep without -O and more), rg, fd without --exec, cat, ls, head, tail, wc, jq, pwd, date, `bun run check|test|lint|typecheck`, `bun test` and the board's own `bb` commands. Everything else is refused, including find, script, interpreters, globs, braces, quotes, redirects, wrappers and any separator; so routine runs no longer commit or run sqlite3 or gws from the shell (a bound plugin-team routine in its repository does team work again, below). "Near the plugin" also counts `bb` or `plugin` pieced together (`b'+'b`, `{plugin,}`) and encoded text;
  - work started or used again (a tell, a matter's next use, a successor) in a say, thread or tainted turn keeps that origin and taint on its wakes, never cleared, such a wake carries none of the work's earlier grants, answers a question as data, and its answers and results go back to the asker tainted, so an ask sent on after its result is not a clean one; a proposed change from a turn that read someone else's text is tainted; a run joins only messages of the same agent with the same origin, taint, depth and kind of return; a probe whose agent is deleted while the scout reads writes nothing and reads no further chat.
  - Security's re-check of f3372322: `git config` reads only with the read flag first (git writes `git config <key> <value> --list|--get`), `--get…` with at most one name and `--list` with none, never `--file`/`-f`, `--global` or `--system`; `git tag` passes the strict form only as a listing; an agent's answer to a question keeps the answering turn's taint and say/thread/routine origin on the work; `bb agents ask` is on the bb allowlist of workers off the team (plain words, as `progress`).
  - one allowlist of origins for an agent's technical grade (a delegate's, a requester's, an answer's) and one for quoted user words, shared by every check and the agent's sender line, instead of lists of forbidden origins that could drift.
- The protect hook no longer blocks the plugin team's own work (owner's decision, 02.12):
  - a truly read-only command passes for anyone: one command of git status/log/diff/show and other read-only git, rg, grep, sed without -i, w or e, cat, ls, fd, jq, head, tail, wc and `bb tasks list|show|search` and other bb reads, with sed or grep patterns in single quotes;
  - a sed, grep or rg pattern or script is text, not a path (`sed -n 's/^Status *//p'` is no longer «a glob that could match a protected path»); a sed script that writes or runs (w, e, s///w, s///e) still counts as one;
  - a routine of Lead or of the plugin team bound to the repository (and work it started there) does team work in the repository and its worktrees: edits, commits, `bun run check|build`, `bun test` in the repository, `bb plugin reload agents`, `bb plugin build`, plain commands joined by `|`, `&&` or `||`; sends, agent configuration, other folders and outside the sandbox stay denied;
  - Security's re-check of a4462f06: `;`, every `cd` flag (`--`, `-P`, `-L`), a command word in quoted pieces (`c'd'`), `printf -vVAR`, `${VAR:=x}`, coproc, mapfile, timeout and other wrappers are refused in the strict form; a `cd` with a flag is a folder the hook cannot read; `git -c…`/`--config…` counts as code; a bound routine's `bun` takes no flags and no test path outside the repository.
- A matter's thread reads like a person's work (AGT-68): its worker writes plain text with no STATUS:, FILES: or SOURCES: lines and sets the status with `bb agents result done|question|failed|nothing|step` (files and message ids as options), kept in the work's hidden state. Lines in the text still count when a worker writes them.
- A worker asks another agent itself: `bb agents ask "<agent>" "<request>"` sends a request of its agent (for a re-check by Security, say), and the answer, result or «Not done» return comes back into that worker's thread as a follow-up, waking it if it had ended; no front desk or Lead relays it. The ask is always data (tainted, with the work's own origin), so it carries no delegate, requester or user approval one agent further; routine work cannot use it.

## 0.4.1 — 2026-12-02

Main had both the fixes and the features of this round when it was released, so 0.4.1 carries both.

### Fixes

- Security's 0.4.1 review: a shell line of only `NAME=value` counts as a read for the protect hook only when no variable is one the shell or git reads by itself (PATH, HOME, XDG_*, GIT_*, PAGER, LD_*, DYLD_*, IFS, BASH_ENV), so `HOME=/x; git diff` no longer passes as a read; the user's quoted words travel on one allowlist of origins on both the sending and the receiving side; a turn joins only messages of the very same sender (agent or thread), not just the same kind.
- While you read further up the chat, a new message that arrives (or a stack you fold) keeps your place without the next scroll counting as yours, so it no longer opens an older page by itself (AGT-100).
- Phone header (AGT-120): its buttons are 40 px, a finger's size; Starred, Files and Routines move into ⋯ there, so the name keeps its room; ⋯ shows how many works run or wait on you instead of a 6 px dot.
- Chat polish (AGT-121): the line under a result (model · time · ⋯) is no longer dimmed to 60 %, so it reads on a phone; a message from another thread shows without BB's «[bb message from thread:…]» line; the agents list, the chat and the message stacks use one clock (24-hour «09:05» or 12-hour «9:05 PM», as the browser counts); «· reply to check» goes once you have replied.
- Friction (AGT-122): Escape in the message box no longer leaves Agents (it drops a reply, and that is all); a Retry that fails again adds a line with its attempt instead of leaving the old one; after Delete the agents list says so and offers Restore in the page, instead of a console command.
- Workers put a short result (a shopping list, a table, a few facts) in the chat, fit for a phone, instead of a page or an R2 link; a page or file is only for a long report, with one line saying what is in it (AGT-154).
- A worker's native question (AskUserQuestion and the like) no longer raises a yellow card: the plugin answers it once per run with «end with STATUS: question», so the question comes to the chat as one line. A second one in the same run, a plugin's card or a question in your own thread still shows as before (AGT-61).
- Review leftovers (AGT-36): a routine run whose worker never started now counts toward its errors in a row; `bb agents doctor` names the agent whose chat had broken lines; resending a failed message with other files or another reply no longer reuses the first one's key (the server would drop the new files); an agent with asking switched off is offered no one after `@`.
- The send check, the approval check and stopping a worker no longer hold the agent's queue while they wait (up to 45 s): the chat, drains and the start-up check of that agent go on meanwhile, and the turn, the pause and repeats are checked again before anything is sent or started (AGT-103).
- Finished work dropped from an agent's task list (it keeps the newest 20) now archives its worker thread, and the start-up check archives the hidden worker threads left by work pruned earlier. They can be restored in BB (AGT-102).
- The user's words that the plugin quotes in a request between agents count
  as the user's approval of what they plainly approve (no second question),
  and only while they still match, word for word and at the same moment, a real
  message of the user in the chat of an agent of that request; an agent's
  paraphrase or a changed quote never counts (AGT-206).
- Workers pass long output (a diff, a log, a report) by path, never pasted;
  a new phase or review round of big work starts fresh work instead of
  re-waking a thread with a large context (AGT-45).
- A routine of an agent bound to a repository may also go on in a thread's
  workspace of that repository (`where: reuse`); a workspace of any other
  project stays refused.
- Archiving an agent also archives the front-desk threads an earlier switch
  of its model's provider left behind (AGT-51).
- A closed work whose last card is a question card still shows «· closed» on
  its last message card (AGT-127).
- The same follow-up told to a worker twice within two minutes (a tool call
  retried after a slow answer) reaches it once (AGT-46).
- `bb agents set --health-notes` is gone (it decided nothing since 0.2.33);
  agent files that still carry the field load as before (AGT-128).
- protect-plugin: agents off the plugin team read the repository (git log,
  diff, show, tag lists, `G="git -C …"; $G log`, rg, cat); only writes are
  denied. Re-run `scripts/install-protect-plugin.sh`.

### Features

- The scout is on by default, with its dedup (Lead's decision, AGT-27): messages it calls irrelevant start no run, and a message about this agent's open or recently finished work goes to that work as a follow-up instead of a new run. «Not relevant» on that work's card takes the routed messages back and teaches the scout, as on a probe run's card. Settings «Scout of probe messages» and «send a message to work already on it» turn either off.
- «Not relevant» on the card of a run a probe started (AGT-27, second part): its messages count as not relevant, a repeat of them is not asked about again, and up to five of them (160 characters each) become examples the scout reads, kept in the agent's scout.json, never in probes.json.
- The scout (AGT-27, first part of watchers): when a probe finds new Telegram messages, a cheap model (setting «Scout: provider/model», default claude-haiku-5-5) reads them and says whether each matters, for which agent, and whether open or recent work already handles it. It answers only from lists the plugin gives it. Setting «Scout of probe messages»: shadow (default; it records its view, every run starts as before), on (irrelevant messages start no run; the run hears which agent and work each message is for) or off. With «send a message to work already on it» (off by default) a message about this agent's open or recent work goes to that work as a new step with no approvals instead of a new run. Message text is read only for the model and never stored; an outage or an unreadable answer starts the run as before; at most 200 scout calls per agent a day.
- Threads by agent: the agents list has «Threads by agent» with one chip per agent; a chip shows that agent's matters and the threads bound to it, grouped by project. The agent's name in a thread's header opens its Threads tab (AGT-69).
- Your steps: when work needs something only you can do (pay, call or write to someone, sign, go somewhere), the worker does the rest and asks with one card: your step and its kind, with Done and Snooze 1 day. Done is your reply to the card, so the work goes on; a snoozed step leaves «Waiting on you» until the next day. `bb agents status` lists them under «Waits on you» (AGT-140).
- «Background work» shows what a running worker is doing: its last step (a command, a file it changed, a tool) and its context size next to the minutes, refreshed every 20 seconds while the panel is open (AGT-141).
- A second check of important results: work about money, a client or something to be published can be started with `verify`; before the result card a second model reads the task and the result and the card says what it found (✓, a problem in one sentence, or that the check could not run). It uses the send check's model and settings (AGT-136).
- `bb agents status`: one summary across all agents — what waits on you, what was done in the last 24 hours, what runs and what comes next (queued work and routine runs); `--json` for scripts (AGT-138).
- A test agent is now a setting, not only a `sandbox…` name: `bb agents set <slug> --test on|off`. A test agent sends no phone pushes, keeps out of shared memory, asks only other test agents and is hidden from the thread's agent picker (AGT-37).
- Asks between agents in one matter stop at 8 steps (30 between a lead and its named delegate). An ask sent from a turn woken by an answer, result or return carries the step on; your own message starts afresh. Two agents no longer ping-pong on quota (AGT-137).
- Reorder agents by dragging, in the sidebar and on the agents list: the row
  follows the pointer, a placeholder shows where it lands and the others make
  room; mouse, pen and touch (hold to lift), Alt+↑/↓ from the keyboard, with
  an announcement of the new place (AGT-16).
- Emergency pause: one switch on an agent («Pause routines and work» in its
  settings) or on all agents (the house), or `bb agents pause <slug>|--all`.
  While it is on no routine run, probe run or new work starts and
  agents_task_start says why; your own messages are still answered. Runs that
  fall due during the pause are skipped with a row, so resuming brings no
  burst (`bb agents resume`, the user only) (AGT-133).

## 0.4.0 — features and fixes

- Requests between agents follow one lifecycle (sent → accepted → resolved):
  every request ends resolved, keeps its origin and taint through nudges,
  returns and re-asks, and a silent reply closes it with one grey line
  (AGT-199). Refusals are no longer reported as errors (AGT-198).
- Agents own short request areas (`bb agents set --areas`), the sink agent
  cannot be archived or switched off while it is the sink, and `bb agents
  stats` lists the top redirect pairs (AGT-200, AGT-201, AGT-202).
- The state block lists work an agent handed to others in the last 6 h with
  the receiver's live state (AGT-207); a routine the user left to the agent
  can be changed within that scope (AGT-205); the user's own quoted words
  approve what they plainly approve (AGT-206).
- A message from another thread that arrives while a front desk answers the
  user waits and runs as its own turn; a worker's handoff never ends in a
  refusal.
- Fixes: @Name matches whole words only; newer-schema state files are left
  alone; reasoning levels are checked against the catalog; hidden work
  threads stay hidden at start-up; faster chat views; a routine whose model
  is gone pauses at once; Stop on a gone worker frees its slot; Retry resends
  the message its notice is about (AGT-112, AGT-101, AGT-104, AGT-99,
  AGT-111, AGT-29, AGT-24).
- Privacy: neutral examples throughout; the privacy guard checks identities,
  tags, ref names, ids, emails, phones, chat ids and LAN addresses, runs on
  the whole push and in CI.

## 0.3.3 — bugfix (security)

- Routine work runs only from allowlists: git subcommands and flags (no
  `-c…`, no flag that takes a command, no rebase, fetch or push) and listed
  programs (no interpreters, schedulers, network tools or `bb`); it never
  writes into `.git/`, `.githooks/` or `core.hooksPath`, and runs no commit,
  merge, checkout or switch where the repository has hooks (Security's
  review of 0.3.2). Re-run `scripts/install-protect-plugin.sh`.

## 0.3.2 — bugfix (security)

- Routine work does code work only in a folder bound to the routine's own
  agent in its settings: `where: write` on that folder or `where: edit` on its
  project, checked on real paths (symlinks and `..` resolved, never a
  subfolder, the home folder or above). Any other folder, another thread's
  workspace, a kept or foreign environment and code in the personal workspace
  stay refused; a matter's next use no longer reaches a live code worker from
  routine lineage. Workers stay in auto (Security's reviews of P0 v2).
- The protect-plugin hook resolves paths canonically (cwd, `cd`, `git -C`,
  symlinks, `..`, `//`, letter case), allows only listed read programs inside
  the plugin, the agents folder and agent configuration, keeps no cache, checks
  routine work for the plugin team too, and lets no routine work send to
  Telegram, WhatsApp or Gmail (drafts only). Re-run
  `scripts/install-protect-plugin.sh`; see docs/PROTECT-PLUGIN.md. It also
  refuses glob and computed (`$(…)`, backticks) write targets, writes to any
  folder that holds a protected zone (`/`, the home folder, `rm -rf` on them),
  and links into a zone; routine work sends nothing (MCP by read/draft
  allowlist; no curl, wget, gh writes or git push); no PROTECT_* overrides;
  paths resolve as the kernel does (a link before a `..`); routine work runs
  only local git and no scripts or interpreters, writes no Notion pages, and
  writes through `xargs` are refused.
- Unpublished history no longer holds an address, login or machine of the
  owner; the Telegram live-ids writer is no longer in the repository (the
  plugin still reads a `live-ids.log` next to an archive when one exists).
- Privacy guard: `bun run check` and the git hooks (`bun run hooks`:
  pre-commit, commit-msg, pre-push) refuse tailnet addresses, home paths and
  the values in a local denylist kept outside git (scripts/privacy-guard.ts).
- The search button keeps its 44 px hit area at every width (AGT-190).
- Agent message stacks always show their count and time span, even in a
  narrow column, and folding one at the end of the chat keeps its header in
  place (AGT-183). Below the wide layout the failed and starred marks sit on
  the first line, and 12-hour time reads «7:51–9:44 PM».

## 0.3.1 — bugfix

- Only live messages to the user count as unread: other agents' messages,
  answers to agents, results, relays and notices do not (B-208, AGT-187).
- The sidebar and Board preview shows the last message meant for the user,
  by the same rule as the unread count (B-210, AGT-189).
- Work a routine run started or that came from tainted text keeps its origin
  through questions, results, verdicts, hooks and work starts; no agent's
  answer or approval card lets it change, commit, release or reload code or
  config (B-209, AGT-188, ADR-0043).
- Worker briefs say secrets come only through the browser login request,
  never `op`; token-shaped secrets are masked in results and tool output
  (B-170 Agents part, AGT-149).
- agents_ask: a delegate the receiver named may ask it 20 times in ten
  minutes; others keep 3 (B-212, AGT-191).

## 0.3.0 — features

- Notes: 15,000 characters per agent by default (was 5,000), a limit per
  agent (`bb agents set <agent> --notes-limit <1000–30000 | default>`), a
  warning from 90 % that still saves, a refusal only past the limit; the
  prompt gives notes the room the rest leaves (B-207, AGT-184).
- One incoming message, one card: a result that reports incoming messages
  names them (`SOURCES:`), and a probe starts no run for messages already
  told, reports only the rest of a batch, and a live run whose messages were
  all told goes quiet (B-191, AGT-168).

## 0.2.98 — bugfix

- The release script tags exactly the commit it checked and built: HEAD is
  pinned, pushed by its sha, and the local and remote tag are compared with
  it; any difference aborts.
- agents_question_answer's parameters live in one module; a test decides a
  stored 10-character edit id (q_0123456789 style) end to end through them.

## 0.2.97 — P1 bugfix

- A request from the agent the receiver named its delegate for technical
  work always reaches it: the delegate's relay is a fresh request, not a
  second hop, whoever started the matter (the delegate's relay is delivered even when
  the first hop was refused) (B-205).

## 0.2.96 — bugfix batch: Security's audit H2–H7, H9

Each fix re-checked by the Security agent before this release.

- A send, approval or question check that tries to use a tool fails closed;
  any card in a check's thread is denied (H9).
- A card whose full detail would not reach an agent whole goes to the user;
  approval cards are shown to agents whole (H2).
- A hand-off, an ask from a routine run, and an ask about a routine run's
  work are data, never a clean request; a routine run's result is not handed
  on; a change from a non-requester is judged by the clean requester (H3).
- Requests and answers from routine runs, and from work they start, carry no
  requester's rights; such wakes get the routine refusals (H4).
- A matter's follow-up or successor checks its write path before starting (H5).
- CLI verbs that change agents, sections, pictures, routes, routines, the
  send check, probes, doctor, memory flush or messages to agents are refused
  from the plugin's own threads (H6).
- Starred images: no symlinks, full byte signatures, no agent data, keys,
  app data or hidden folders (H7).
- A probe run's brief lists what other work already told the user, and a
  replayed result card is not pushed again (B-191, first step).
- `scripts/release.sh` cuts a batch release and moves its cards to Done.

## 0.2.95

- The send, approval and question checks fence the text they judge with a
  marker drawn for each check, so quoted text cannot close the data block
  and add rules of its own (B-202, Security's audit H8; re-checked by
  Security).

## 0.2.94

- A wide table in a chat message stays inside its message on a desktop and
  scrolls sideways there, with a fade at the right edge while there is more
  to see (B-193).

## 0.2.93

- Work whose step was cut by an app (host) restart goes on in the same
  thread by itself, twice at most, instead of ending as «interrupted» and
  waking the agent (B-192).
- `scripts/reload-when-idle.sh` reloads the plugin only when no other
  agent's worker is running (waits up to 15 min).
- Ensembles run at most two architect seats at a time; judges start after.
- The release check also scans files not yet committed for home paths.

## 0.2.92

- Security's audit (C1, C2, H1) closed in the read-only check: a backslash
  inside double quotes, sed, unquoted globs and ~, and hidden folders
  (~/.ssh, ~/.config …, other than .git, .github and .dev) all go to the card.
- The read-only check refuses `uniq IN OUT` (it writes OUT) and approves
  only the provider's own `read` tool. A worker is steered back to auto only
  when its model offers an auto mode of its own.

## 0.2.91

- Fixed a freeze when an open agent chat repeatedly saved the same model selection.

## 0.2.90

- An agent's Routines tab shows only that agent's routines: the «new
  routines wait» box no longer lists other agents' imports. With none, it
  says «<Agent> has no routines yet» and how many routines other agents have.
- Every agent's routines in one place: a Routines section in Settings →
  Plugins → Agents, grouped by agent, with filters (all, wait for approval,
  active, paused, no live agent), each routine's buttons and «Turn on
  selected». Routines of archived agents show first; each can move to a live
  agent (off until you turn it on) or be deleted.
- The overview keeps one line, «N new routines wait for you · Review», which
  unfolds that list (B-185).

## 0.2.89

- A Neon (ACP) worker whose session came back in the asking mode after a
  host restart is put back in auto and steered to go on from where it
  stopped, instead of posting a card for every step. An ACP desk card also
  sets the desk's next turn back to auto.

## 0.2.88

- Read-only commands joined with `&&` (each part read-only, `cd` may lead)
  no longer stop a worker on a card.

## 0.2.87

- A request that ends with nobody acting leaves one line in the chat of the
  agent that asked: what was not done and whom to write instead. No card, no
  push, once per request (B-190).

## 0.2.86

- A change to work that another agent asked for is no longer relayed to that
  agent as a card: the tell is refused with the requester's name, and the
  asking agent is told to ask the requester directly. Changes still stored
  from before settle as before (B-189).

## 0.2.85

- A request goes one agent far: the asked agent answers, works with its own
  workers or says who can; asking or handing off to a third agent is refused
  with a line that names who should be asked directly. Work another agent
  asked for returns to it only (B-188).

## 0.2.84

- The read-only check is stricter and covers what Neon actually asks for:
  `cd <folder> && <read-only command>` and the provider's own file-read tool
  pass; sed only as `sed -n 'N,Mp'`, no awk, and the write or run flags of
  sort, fd, rg, git and tail are refused. Routine, routed and computer work
  keep their own card path.

## 0.2.83

- An agent restarts itself or changes its model only on your own message in
  its chat (agents_my_model takes restart: true); the kept composer pick is
  cleared so the change takes effect. A message from another agent, a
  delegate included, or a turn that read someone else's text cannot do it.
- `bb agents reset` is refused from the plugin's own threads (B-187).

## 0.2.82

- A question or proposed-change id that is already closed answers «already
  settled» instead of an error; every question id comes from one generator
  and is checked by one rule (8–12 characters) at every input (B-186).

## 0.2.81

- A worker in auto mode no longer stops on a card for a shell command that
  only reads (find, rg, ls, cat, git log and the like, no writing, chaining
  or secret paths): the plugin approves it once. Neon's own auto mode still
  asked for such commands, and each card woke the agent's chat.

## 0.2.80

- agents_question_answer takes ids of 8–12 characters: a proposed change's
  id (10) was refused, so its requester could not decide it.
- An agent can change its own model when you ask it in its chat
  (agents_my_model); a request from another agent cannot.

## 0.2.79

- Agents on Neon (acp-antigravity) and other ACP providers no longer stop
  on approval cards: their front desks run in the provider's own auto mode,
  and a provider card for one of the plugin's own agents_* tools is approved
  at once in the agent's desk and worker threads.
- An agent asked cleanly by another agent may start a worker on a named
  provider and model (for example an Opus worker for a security review). A
  request that began in someone else's text still runs on the default model.

## 0.2.78

- Proposed changes between agents (0.2.72) finished to the design: a proposal
  and its outcome add no unread in any chat, the requester's turn says
  plainly that it decides a proposed change, and a proposal cannot move the
  work's thread to another section. Done tests 1–10 of the design are in.
- An agent asked by another agent to change work it does for someone else
  passes the change on (agents_task_tell) instead of refusing it itself; the
  plugin decides where it goes.

## 0.2.77

- Internal: a message to an agent and a wake of an agent are tracked by one
  delivery tracker (queued, sent, lost, uncertain), so a delivery fix is made
  once for both. No visible change.

## 0.2.76

- A worker whose result is for another agent runs `bb agents handoff
  "<agent>"`; when the result is in, the plugin passes it to that agent
  through the ordinary agent request (its limits and chain apply), so no
  agent has to relay it. One line in the chat says it went, or why not.

## 0.2.75

- «New routines wait for you»: each row has «Delete» (tap again to
  confirm), and «Later» folds the block to one line until the set of waiting
  routines changes.

## 0.2.74

- The «Proposed fix … Apply / Discard» line wraps its text (a URL too) and
  moves the buttons under it on a phone, instead of pushing them out.
- Deleting a routine closes its proposed-fix card; a press on a card that
  can no longer be decided closes it too («the routine is gone»).

## 0.2.73

- The work card footer wraps between its items (model, matter, duration,
  time) instead of inside them; a long matter title is cut with «…»; the ⋯
  menu is a 28 px target (36 px on touch).

## 0.2.72

- A change to running work from an agent that did not ask for it is no
  longer refused into the bin: it goes to the agent that asked for the work,
  which accepts or declines it with one answer. Accepted text reaches the
  worker in the same run; the proposer hears the outcome (declined with the
  reason, or not applied when the work ended first). Silence declines it at
  20 min; a change about money, messages to people or privacy is declined by
  the check. The user gets no card and no push.

## 0.2.71

- `bb agents import <file or folder>` adds agents from Markdown files: front
  matter `name`, `description` and `emoji`, the body as instructions (Claude
  Code agent files fit as they are). Each arrives archived and runs nothing
  until switched on; a name already taken is left alone; `--dry-run` lists.

## 0.2.70

- The Agent tab has a «Threads» top tab: the agent's matters (clients,
  cases, projects) with their status, project and last use; its small tasks;
  closed matters under Archive; then your own threads bound to the agent.
  Statuses change live. Settings keeps General, Memory and Skills.

## 0.2.69

- An agent whose own model hits its usage limit answers the same message
  again on the next free model of its fallback row, with one line in the
  chat and no Retry click. Once per message; after the reset it is back on
  its own model.
- A provider's approval card in the agent's own work (not a plugin card)
  goes to the agent itself: it allows technical steps and denies or hands
  to the user anything about money, messages to people or privacy. No push;
  unanswered for 20 min, the card is denied.

## 0.2.68

- Standing orders: work started or told with `chain: true` ("work
  continuously, one item after another") goes on by itself. When a run ends
  with a result, the plugin sends the same worker on to the next item, with
  its grants and requester kept and no front-desk turn. A run that finished
  nothing waits 30 min, then 2 h, then the order pauses and the requester
  hears it once. Stop, close or `chain: false` end it.

## 0.2.67

- The plugin keeps a local metrics log in the agents folder (counts and
  reason codes, never message text, never sent anywhere): new and reused
  threads, front-desk context size, silent turns, refusals by reason.
  `bb agents stats --days 7` prints the totals.

## 0.2.66

- When work is restarted in a new thread (after silence, a lost process or a
  limit), the new worker is told which commands, file changes and tool calls
  already finished there and which started and never finished, so it checks
  before it repeats anything.

## 0.2.65

- Routines added from the command line and never turned on are listed in
  one block «New routines wait for you» (in the agents' overview and in each
  Routines panel): tick and press «Turn on selected» once. A routine that
  would break a daily budget stays off and says why.
- When an agent works out a fix for a routine after you asked, it shows you
  one card with the change and Apply / Discard; nothing changes until you
  apply. A change you ask for in your own message is saved by the agent
  right away.

## 0.2.64

- The old second-row fallback setting is gone; all fallback rows live in
  «Fallback models», separated by ;.

## 0.2.63

- A new install ships with no personal choices: the front desk and the send
  check use the model BB picks unless you set one, there is no preset
  fallback row, and probes read no message store until you name one.
  Existing installs keep their settings.
- Fallback models take several rows separated by ;. The second-row setting
  stays for one release.

## 0.2.62

- When a matter's thread is full, gone, or the next turn needs another
  model provider or place, the matter goes on in a new thread that carries
  its last instruction, last result and files; the old thread is hidden,
  never archived.
- Archiving a matter's thread yourself closes the matter; the next work on
  it starts fresh and remembers the old thread.

## 0.2.61

- The second time an agent works on the same matter, its thread appears in
  the sidebar under the matter's name, out of the agent's hidden work. A work
  card's ⋯ menu has «Keep as thread» to show it at once and «Hide» to keep it
  out of the sidebar; the card names the matter.
- Asking again about finished work in a later message turns it into a
  matter, shown the same way.

## 0.2.60

- Long work that goes on item after item (a backlog worked in a row) can
  now post one line per finished item to the agent's chat, and to the asking
  agent's chat, and keep going, instead of ending after the first item.

## 0.2.59

- An agent no longer forgets where a matter lives after 45 minutes or two
  hours: every open matter it worked on is listed for it, and new work about
  one goes on in that matter's thread whenever it comes.
- Finished one-off work is no longer treated as a place to continue; only
  running work and named matters are.

## 0.2.58

- Work about a lasting matter (a client, a person, a case) keeps one record
  and one thread: when the agent names the same matter again, an hour or a
  month later, the work goes on in that thread instead of a new one. Such
  work is never dropped from the agent's list by age.
- Each new turn on a matter carries only what you approved for that turn;
  an approval given for an earlier turn does not carry over.

## 0.2.57

- Nothing changes on screen. All timers of the plugin are now kept in one
  place and cleared together when it reloads, including the check that
  follows a burst of thread events, which a reload could leave armed.
- The test suite runs twice in a row in every check, so state left over
  between tests shows up before a release.

## 0.2.56

- «Send anyway» on a stopped message checks again that the thread still
  belongs to this agent, and for an agent's question also the question
  limits; a refusal keeps the message and its button.
- When «Send anyway» fails to send (the thread is busy, the connection
  drops), the message and its button stay for another try.
- A message waiting behind an earlier one in the same thread is not sent
  when that thread moved to another agent in the meantime; its card says so.

## 0.2.55

- Work that is to start from a branch the project does not have is refused
  at once, naming the project's default branch, instead of failing later with
  «Provisioning thread failed».
- When a workspace cannot be made for a reason a retry does not fix, the
  failed card says so (for a missing branch: «use main or create it first»),
  and the same start in the same turn is not tried again.

## 0.2.54

- A worker whose tool calls are refused automatically again and again (five
  in a row) is stopped once and told to try another way or ask, instead of
  looping.
- Work that hits a usage limit when no model of the fallback row is free
  waits for the reset in its own thread and goes on by itself (the card says
  when); an unknown reset is tried after 30 minutes and after 2 hours. A
  reset more than a day away ends the work as before.
- Approval cards sent to the asking agent carry the full command and its
  details; they do not count toward the 3 questions of a request (a fourth
  card no longer reaches your phone); a card that cannot be decided from
  there comes to you once. Parked work does not hold a worker slot.
- Work can name models it must never fall back to (a judge avoids the
  author's model) or keep its model and wait (an ensemble seat).

## 0.2.53

- An approval card in the thread of work one agent asked another for (a
  command, a file change) goes to the agent that asked, not to your phone. It
  allows or denies the step; a card left unanswered for 20 minutes is denied.
  A step about money, messages to people or privacy still comes to you, once.
- The work card in the chat shows the whole title, wrapped, also on a phone;
  the reason under it (a model at its limit, a restart) wraps in full and
  lines up with the title.

## 0.2.52

- An agent can ask the same agent again once its answer or result came back,
  for example after that agent's work failed. Asks that were never delivered
  or whose work failed no longer count toward «3 asks of one agent in 10
  minutes», and the refusal says when the next ask is possible.
- Work one agent asks another for no longer
  pushes its result to your phone: the result goes back to the agent that
  asked, through the agents' own exchange. Questions about money, messages to
  people or privacy still come to you.

## 0.2.51

- Work no longer hangs or dies quietly. Every ten minutes the plugin checks
  running work: a worker whose thread was archived or deleted ends as
  stopped with the reason, and whoever asked for it is told; a worker that
  went idle without a result is asked once to finish; one silent for 30
  minutes (60 with the browser) is stopped and told to go on, then restarted
  in a new thread on the same model; a thread in error is retried, then
  restarted. Each piece of work gets at most 3 such fixes, an agent at most 6
  an hour; after that the card says why it failed.
- Work that hits a model's usage limit goes on on the next model of a
  fallback row in the settings («Fallback models»: Opus 5.5 → Codex → Neon;
  «for work on Fable»: Fable → Opus 5.5 → Codex), a model you picked
  included. A model-only limit (Fable) continues in the same thread; a limit
  of the whole account starts a new thread in the same workspace with a
  handover. The card says «Opus 5.5 is at its limit until 03:00; runs on
  Codex», and the result carries that line once. The plugin waits a minute
  for BB's own retry first, and new work skips a model that is at its limit.
- A worker start whose workspace could not be made says why, and a passing
  failure is retried once.

## 0.2.50

- The Marketplace listing has a block «Unlike other plugins»: Bots and Bots
  Sidebar, Chief, FirstMate Crew and Madmax, Pals.

## 0.2.49

- The Marketplace listing compares the plugin by name with Bots, Bots Sidebar
  and Pals.

## 0.2.48

- The Marketplace listing is new: the plugin is listed as «Agents» (was
  «Front Desk Agents»), with a new description, overview and keywords, and six
  new screenshots. Nothing changes in the plugin itself; the id, the commands
  and the settings keep their names.
- The demo (`demo/`) now seeds ten made-up agents in two sections, a personal
  one and a product team, and `demo/shots.mjs` builds the listing screenshots.

## 0.2.47

- On a phone, a long press on an agent opens its menu in the agents list
  too (Mark as read, Move to, Archive), not only in the sidebar, and the
  menu no longer closes the moment you lift your finger.

## 0.2.46

- A question about money, messages to people or privacy goes to you even
  when no card comes with it. The agent that asked for the work cannot answer
  it for you: its answer is refused, and you get the question once.

## 0.2.45

- Agents may give each other instructions, approvals and answers (your
  decision of 01.12). When the agent that asked for a piece of work answers
  its question, the question closes as «question · answered by <agent>» and
  the same work goes on, also when that agent is not your delegate. Nothing
  reaches your chat.
- The asking agent may approve technical steps of its work (build, reload,
  tests, a commit, your own repository or VM); the same check confirms each.
  Money, messages to people and privacy still need your own yes, through one
  card.

## 0.2.44

- A question from work another agent asked for goes to that agent, not to
  you: no push and no unread message. It moves one agent up the chain
  when an agent cannot answer, is archived or stays silent; the top agent asks
  you itself, and only a question nobody above answers reaches you (B-142).
- The agent's answer continues the same work instead of starting a new one;
  the first answer wins.
- A question in the chat settles by itself once the work goes on, finishes,
  is stopped or closed, or is answered, and shows as one quiet line
  «question · answered by <agent>» or «question · work went on». Old questions
  that were left hanging are settled the same way.
- A brief started for your delegate's request from its routine or from a
  result says to follow it without asking you again; the line «show the user
  and wait» is gone.

## 0.2.43

- The routines skill and the rules use neutral examples only.

## 0.2.42

- When a work asks you a question and waits, the header and the house say
  «1 working · 1 asks you», and the agent's row shows the question, in
  neutral colours, until you answer. Reading the question no longer makes it
  disappear.

## 0.2.41

- A brief started for the user's delegate says to follow the request without
  asking the user again and to use one's own judgment (B-116). Messages to
  people, payments, public posts and third-party forms still need the user.
- PRINCIPLES now records what already shipped: messages sent in a row are one
  turn, each message is read on its own, the delegate exception, and the card
  line in the chat's language.
- The dispatch skill tells the user that a waiting card is here in the chat,
  not in the worker's thread.

## 0.2.40

- «Move to» in the agent menu opens a submenu of your sections, with
  «New section…» at its end.
- «Mark as read» in the agent menu clears all of that agent's unread at once:
  the dot and count in the list and the tint in the chat.

## 0.2.39

- `bb agents probes check` reads every probe source once, as a probe does:
  the WhatsApp store, each Telegram archive and Gmail through gws. It shows
  counts and ages only.

## 0.2.38

- Probes read Gmail too: a `gmail` source with sender addresses or @domains
  and words, read through the gws CLI (the account gws is logged in to). The
  probe sees message ids only; a run starts only when mail from a watched
  sender or with a watched word arrived. Setting `gwsBinary`.
- A probe that cannot read one source (say, gws is logged out) says so once
  and keeps checking the others.
- A new WhatsApp message wakes the probe about 20 seconds after the bridge
  writes it, instead of waiting for the next check.
- The run is told exactly which batch it covers: per chat «after X up to Y»,
  and the Gmail message ids. Newer messages come in the next run.

## 0.2.37

- The agent menu (right-click on an agent, or its "…" button) is drawn with
  BB's own menu components: the same spacing, icons and keyboard as BB's
  thread menus. On a phone a long press opens it as a sheet.

## 0.2.36

- Routines can watch named chats without a model. A routine saved with a
  probe checks the WhatsApp chats (the WhatsApp MCP store) and Telegram chats
  (a telegram-archive archive) it names every few minutes, read-only, and starts
  its run only when one of them got a new incoming message. A quiet day costs
  no model call. Probe runs have their own limits (5 min apart, slower from
  4 an hour, 48 a day per routine, 96 per agent) outside the routine budget,
  no night pause and no confirmation. A message is never lost to a limit or a
  failed run: the probe moves on only after a run covering it finished.
  `bb agents routine poke` lets an outside script wake a probe. New settings:
  probeWakesPerAgentDay, probeWakesCeilingDay, probesPerAgentDay,
  whatsappMessagesDb, telegramArchives.
- `routines.json` is written as schema 2 while it holds a probe run. A build
  older than this one puts such a file aside and shows no routines, so do not
  go back to an older version once a probe has run.

## 0.2.35

- `bun run build` refuses to build from a working tree with uncommitted
  changes, so a live build is always exactly a commit. `bun run build:dev`
  builds local work without going live.
- When an approval expires and the worker stops, the message you queued in
  the worker's thread stays there instead of being deleted.

## 0.2.34

- The memory skill no longer tells an agent that a note with an address or a
  health fact stays on this machine. Only the ones the filter recognises by
  keywords do; the reference says so too.

## 0.2.33

- Notes may hold addresses and health facts, for every agent. A note the
  filter recognises as one of these (by keywords) stays on this machine: it is
  not copied to shared memory. Passwords, tokens and card, account or document
  numbers are refused as before. `--health-notes` is no longer needed.
- A message that another agent, another thread or the command line wrote into
  an agent's chat is drawn as an incoming message, on the other side, with a
  line saying where it came from. Opened, it used to sit on your side in your
  own bubble.
- PRINCIPLES: the agents doing the work may edit the rule text themselves and
  take anything important to the owner first; a wake carries forward only what
  the user already authorised.

## 0.2.32

- A chat opens on its newest message (or on the «N new» line) even when its
  cards and charts load a moment later. Before, the list could stop up to
  600 px short of its end with nothing pointing down; on a phone with a slow
  connection this happened on every open. The chat now keeps its landing
  place while it loads, until you scroll it yourself or open a folded
  message.

## 0.2.31

- The «⋯» menu on a result card closes when you tap elsewhere or press
  Escape, and Escape there no longer leaves Agents. Its item now reads
  «Close this work», and the last card of a closed work says «closed».
- When an action fails (Star, Stop, Retry, Close, Take back), the reason
  shows in a red line right above the message box. Before, it was written at
  the end of the chat, which could be far off the screen. A dropped
  connection reads «No answer from the server. Check the connection.», not
  the browser's «Load failed».
- Stop stays on the work's line on a phone and is easier to hit. After a
  press it reads «stopping…» until the work stops or the call fails.
- Starred previews show plain text, not raw Markdown. File names keep their
  underscores, Russian ones too.
- On a phone, the actions that showed only under a mouse pointer are always
  visible: Pin and «Show in chat» in Artifacts, Edit and Delete in Memory.
  «Show in chat» closes the panel there, so the chat is what you see.

## 0.2.30

- A routine whose runs stop on an approval nobody gives now pauses after
  three such runs, like any other failure. Before, each run held a worker for
  two hours, was stopped with a push, and the routine carried on the same way
  for good. Your own Stop on a run is not counted.
- A routine run's question left unanswered for 24 hours no longer stays in
  «Waiting on you» after the run has failed.

## 0.2.29

- The send check no longer stops two things as «the same message went to
  this thread»: your own second «да» (or any repeated short reply) passed on
  to the same thread within the hour, and the retry of a message that failed
  before the thread took it. An agent repeating its own question is still
  stopped.

## 0.2.28

- A trusted delegate's word counts only when the delegate acted on your own
  message or on its own work. A request the delegate sent because of a
  `bb agents say` message, a message from another thread or a routine run, or
  after it had read another thread, no longer carries delegate rights at the
  agent that receives it; nor does the delegate's answer to a request that
  began that way. Your own quoted words still approve what they plainly
  approve, through the same check.

## 0.2.27

- A plugin reload no longer lets the old copy of the plugin overwrite newer
  state. After a reload the old copy still received thread events and saved
  its older picture of an agent (what you have read, the turn in progress)
  over the files the new copy had already loaded; it could also start a
  routine run it could no longer record. It now starts nothing and writes
  nothing. With many reloads a day this is the likely source of read marks
  and waiting marks that came back.

## 0.2.26

- An agent that asks another agent is no longer woken by «taken, starting».
  When the other agent starts work for the request, its answer is shown as a
  line in the asker's chat and the asker is woken by the result. An answer
  with no work behind it wakes the asker as before.
- If that work ends with no result (it was stopped, closed, or could not
  start), the asker is told so once, instead of waiting for good.

## 0.2.25

- Messages you send in a row are passed on together. They already reached
  the agent as one request, but only the first was passed further: a photo
  followed by «pass this to the thread» went to the thread as the photo with
  no words (or the words with no photo), and a request to another agent
  quoted only your first message. Every text and every file of the request
  now goes, and the send check reads all of it.
- A reply to an earlier message, or a message with another model picked, is
  answered on its own turn. Merged into the message before it, it lost its
  reply target and its model.
- The second of two merged messages no longer says «queued» for up to ten
  minutes after it was delivered.

## 0.2.24

No message and no question is left hanging when a thread fails to start, goes
away or never runs its turn.

- A message whose agent could not be started said «checking delivery…» for
  good. It now turns «failed» with Retry within two minutes, or goes to the
  agent's thread once that is found. A second message sent meanwhile waits
  for the outcome instead of starting a second thread.
- An agent whose thread was archived or deleted: what waited for it gets
  Retry, and what was held behind it goes to a new thread at once, not at the
  next message.
- A worker's question that the agent was to ask is shown to you when the
  agent never got to ask it: its wake was refused, cancelled, lost, or mixed
  with another thread's message.
- An agent's turn that ended with no message, or was cut short, leaves «The
  agent did not answer this message» with Retry instead of nothing.
- A task whose start is in doubt no longer stays «starting» until a reload,
  holding a worker slot and refusing Stop, Retry and Close: within ten
  minutes it is attached to its thread or fails with «could not start».

## 0.2.23

- The Board is removed (it came in 0.2.14–0.2.18): a project Kanban does not
  belong in an agents plugin. Use BB's bundled Tasks plugin for project
  boards; agents feed it with `bb tasks`. No data is lost: the Board only read
  files and agents' tasks.

## 0.2.22

- An open chat asks the server far less. Each change on the server (a new
  message, a worker's step, a star) made every part of the page reload the
  agent list on its own, twice: 12 `agents.list` requests for one change with
  a chat open, plus two of the chat and two of the tasks. It is now one of
  each. Nothing looks different; the page does less work while agents run.

## 0.2.21

- Workers no longer wake their agent with their own result. With parent
  notifications off, BB's guide tells a thread to send its result with
  `bb thread tell`; a worker that did so started a second front-desk turn
  for a result the plugin had already posted, and such a message arriving
  mid-turn voided the answer in progress. The worker rules now say that the
  final reply is the result and that an agent's own thread is never messaged.

## 0.2.20

- Asks between agents: the caps are 10 times higher, 60 an hour and 200 a
  day by default (were 6 and 20); the settings now go up to 1000 and 10000.
  A refusal at a cap gives the count (for example 20 of 20) and the setting's
  name, and tells the agent to report it to the user in the same reply.

## 0.2.19

- Health notes: `bb agents set <slug> --health-notes on` lets that agent keep
  health facts in its own notes (exception to PRINCIPLES 11). Such notes stay
  local-only and never go to shared memory; other sensitive data is still
  refused. Off by default.

## 0.2.18

- Board on a phone: the loop strip folds to one line, so «Waiting on you» is
  in view; the reply box does not zoom the page on iOS; columns snap with a
  16 px gutter. A card's date stays on its first line; links look like BB's
  own (no underline). A worker's question shows as Markdown.

## 0.2.17

- The dashed «N new» line fades out as soon as everything under it was
  read; before, it stayed until you left the chat and came back.

## 0.2.16

- Board v2, made to act on. «Waiting on you» comes first: each card says
  which agent waits (with its worker thread), why, what exactly is asked and
  why it needs you, and takes the answer on the card (quick buttons or a
  reply box). A worker's question goes into the worker's thread; a backlog
  decision goes to the waiting agent's chat and is noted under the entry.
- Every card opens its worker thread or, without one, the owning agent's chat.
- «In progress» lists the workers on each item: agent, state (running, stuck,
  waiting), last activity and a thread link; a stale one is flagged stuck.
- «Next» shows the order and who picks each item up (`Owner:` in the backlog,
  else the board's builder).
- One board per project, chosen at the top; «Boards» sets each board's
  backlog file, agents, and the loop's roles (lead, builder, designer). The
  loop strip shows what the builder is on, what it delivered last, and the
  designer's and lead's current work.

## 0.2.15

- Board: a result that came back without a status line waits in «Waiting on
  you», not in «In progress». A backlog card's owner comes from its status
  only, so the person who reported it is not shown as the owner.

## 0.2.14

- Board: a Kanban of the agents' work in BB's rail (one click). Columns
  Backlog, Next, In progress, Waiting on you and Done (recent). Open and
  recently finished tasks (last 12 hours, newest 20) of every agent come from the plugin's own state; a
  developer backlog in the checkout's `.dev/backlog.md` and `.dev/done.md`
  (local, never committed) adds its items with id, priority and owner. Read
  each time the board opens, every 30 s and when an agent changes.

## 0.2.13

- «Jump to unread» no longer shows «1» on a chat that is fully read: a
  worker's question the agent asked in its own words (shown only as a status
  line) and a worker's card no longer count as unread.
- «Jump to unread» lands on the oldest unread message even when a worker's
  status line arrives during the scroll; before, the list followed it back
  to the newest message.

## 0.2.12

- A folder bound to an agent can be marked «Write» (Where it works). Its
  workers then start with `where: write` in that folder itself, so they can
  change files there, merge, build, reload and push without handing off.
  Only the bound folder itself, only if it is a BB project; one writer at a time.

## 0.2.11

- The eye icon in BB's sidebar footer flips agents' work threads in the list
  with one click (show, hide, show…); no panel with a switch any more.

## 0.2.10

- A worker's card or question shows in the agent's chat: one line in the
  chat's language, the card itself under it (Show card / Hide card), and the
  outcome after (done, declined, cancelled, timed out, dismissed). «Open
  thread» on a worker message opens the thread beside the chat.

## 0.2.9

- A switch «Agents' threads» (eye icon in BB's sidebar footer; also Settings →
  Agents): on, BB's own thread list stops hiding the threads agents start for
  their work; they sit in their usual place, tinted grey, with a chip naming
  the agent (Organize → Rows → Metadata). Off hides again only the threads the
  switch showed. Off by default.
- «Agents' history» (the clock icon list) is gone.

## 0.2.8

- BB's sidebar footer has «Agents' history»: the newest hidden work threads
  of all agents, five at first, Show more / Show less; a row opens the
  thread. The full list per agent stays in the agent's Threads settings.
- «Show hidden threads» is gone from the Agents house (wide screen and
  phone overview).

## 0.2.7

- A browser screenshot shows in the agent's chat: a worker copies the
  ready `::inline-vis{file=…}` line from `browser_screenshot` (JPEG, PNG,
  WebP or GIF up to 512 KB); workers no longer paste base64.
- With Agent VM: files in the worker's own workspace and thread storage go up
  to a site with no approval card; other hidden folders still ask.

## 0.2.6

- Workers can be placed in a sidebar section: `section` (a `sec_…` id or the
  exact name) on agents_task_start and agents_task_tell shows the worker's
  thread in that section at once; an unknown section is refused.
- The Agents house has «Show hidden threads»: under each agent its 15
  latest hidden work threads, forks indented, on a wide screen and in the
  phone overview.

## 0.2.5

- The Agents tab (the house) no longer opens an agent by itself: it shows the
  list of agents, on a phone and on a wide screen.
- Agents with unread messages show BB's own unread dot and how many messages
  are unread, in the sidebar and in the list. The old unread dots never
  showed at all.
- The «Agent» entry of a thread's menu no longer disappears: hidden work
  threads can be bound by hand; threads that cannot be bound show it greyed
  with the reason; while data loads it shows greyed with «…».
- Settings → Threads of an agent: a switch shows its hidden work threads.
- Routines with the computer flag give each run the agent's own browser;
  the routine list marks them, and a first login points to
  browser_request_login.
- 1Password cards from the Agent VM plugin read as plain asks in the chat.

## 0.2.4

- Quieter, shorter chat: workers do everything they are sure of and make a
  requested reversible change instead of offering it; a question comes last,
  in one line with the default option. A direct command is the approval.
- A worker's question is asked by the agent itself in the chat: a status
  line "question asked" instead of a card, one push, a card only as fallback.
- A result in the wrong script (for example English in a Russian chat) is
  sent back once with "again in <language>" before it is published.
- The language fallback follows the agent's identity when the user's
  messages show no language.

## 0.2.3

- After the plugin is reloaded, the old instance no longer sends held
  messages with its stale connection; before, such messages could show as
  "uncertain" although the new instance delivered them.

## 0.2.2

- Workers answer in the language the user mostly writes in to that agent
  (the majority of their last 50 messages), not the language of the latest
  message: "BudgetApp redot" or a bare screenshot no longer turns a Russian chat's
  results English. Follow-ups to running work carry the language too.
- Shorter, calmer chat: the agent no longer posts bare acknowledgements
  ("taken in work"); work it only started shows as its card. Workers do a
  step that can be undone at once when they are sure, ask only on real
  ambiguity or before an outside action that cannot be undone, one short
  question at a time, and never through AskUserQuestion. Results usually run
  3 to 6 lines.
- A worker's question is an ordinary message in the agent chat, answered
  there: no yellow card, no "Waiting on you" bar, no yellow mark in the
  sidebar. Approvals and questions in a worker's own thread keep the mark.
- Messages sent in a row are one request: the agent waits 4 s for the next
  message (20 s after files with no text) and gets them as one turn. Three
  screenshots and "add them" are one task, not four.
- Settled system lines (an approval already answered, "The agent was
  stopped.") no longer show in the chat.

- Reading further up in a chat, the text stays still when anything above
  it changes height, not only when a new message arrives: a chart's frame,
  a status line, the "N new" line. On iPhone and in Safari the text used to
  jump by up to ~400 px and jump back at the next message; Chrome and the
  desktop app already held it. Charts above the view no longer turn into
  "The visualization could not be loaded" 15 s after the chat opens: the
  wait starts once the chart is in view.
- Trusted delegates: in an agent's settings the user can name other agents
  whose requests count as theirs for technical work. A delegate's request may
  change any of the agent's work, pick the model and save notes, and approve
  builds, reloads, deploys and pushes to the user's own repositories; a
  separate model checks each approval first. Messages to people, payments,
  public posts and forms on other sites still need the user. The user's own
  words, quoted by the plugin in another agent's request, approve technical
  work they plainly approve, through the same check. Before, any request from
  another agent was refused these, and approved work got stuck.
- An agent's default model can be on any provider BB has (Codex,
  Antigravity and others), not only Claude Code; the settings picker shows
  their tabs. A new provider starts a new session for the agent, with the
  recent chat. Before, only Claude Code models were offered, and a pick on
  another provider never reached the agent's own turns (it ran on Opus).
- A model picked in the composer stays for the agent until × clears it,
  across messages and reloads (kept on the server). Before, it applied to
  one message and the next one went back to the default.
- Messages between agents fold to one line in the chat: who wrote to whom
  and the first sentence. Folded: another agent's asks, answers and
  results, our own asks, the agent's answer to an ask, messages from other
  BB threads or the command line, and a routed thread's reply. A click,
  tap, Enter or Space opens the whole message; the same row folds it
  again. The user's messages, the agent's replies to the user and cards
  that wait on the user stay open. New answers carry `answers` (the
  asker's slug); older ones are found by their place after the ask.
- Notes with an address or health data are refused, typed by hand too
  (PRINCIPLES 11); before, only numbers and secrets were caught, and only
  in notes the agent saved.
- `bb agents say` is never the user's own message: from a terminal the
  sender is `cli` ("from the command line" in the chat), so it cannot
  authorise outside actions, write into threads or approve routines.
- `bb agents ask` (a test command) is removed.
- When several threads fit, the agent sends to the best one and asks only
  with the candidates the plugin returns; `agent-discovery` now says so.
- New agents copy their notes to shared memory when Hindsight is set up;
  switch it off per agent. Existing agents keep their switch.
- English only: the chat's unread line and buttons, thread and agent-ask
  templates, dates and skill examples no longer switch to Russian.
- `lib/cli3.ts` is now `lib/cliMore.ts`; `lib/v3.test.ts` is
  `lib/assorted.test.ts`.
- Agent header: the ⋯ menu opened nowhere where BB's page header became a
  containing block for `position: fixed` (the popup was offset by the
  header and clipped). Menus now portal to the page body with BB's overlay
  marks. Routines are back on top: header Starred · Artifacts · Routines ·
  ⋯, and the Agent tab has Starred · Artifacts · Routines · Settings.
  Settings has General, Memory, Skills and Threads (threads of this agent
  and threads it writes to); ⋯ holds Background work and those four. On a
  phone the header buttons are 28 px and the avatar is hidden, so the name
  stays readable at 360 px; a dot on ⋯ marks running work. On the panel
  root the Agent tab now shows the agent the page shows instead of "Open an
  agent".
- "Waiting on you" mark (the yellow pill and avatar dot): it counted every
  task in `needs_you`, so a worker's question stayed marked forever once the
  answer went through the agent chat or was never needed. Now one rule
  (`lib/waiting.ts`) drives the pill, the dot, the overview and the nav
  badge: a question in the work clears once it is read in the agent chat,
  answered, or dismissed; an approval in a worker's thread stays until it is
  answered there or dismissed. Inside the agent a "Waiting on you" bar says
  what waits and where Open leads, with Answer/Show, Open thread and
  Dismiss (`tasks.dismissNeeds`; the task keeps its state, a new question
  shows again). The pill's tooltip names the work.
- "Waiting on you", stale marks (B-044): Dismiss removed the bar but left
  the yellow card in the chat, so it looked as if nothing happened. The
  card's colour now follows the task: dismissed, answered or superseded
  cards turn grey and say so. The mark also clears from the worker thread's
  own state: a question followed by the user's message in that thread, or
  an approval no longer pending there, even when the thread's event was
  missed (checked on its events, with a trailing re-check after the
  throttle, and on every reconcile). The bar shows the approval's command,
  so a new approval right after an answered one is told apart. The front
  desk's "waiting for your approval" notice loses Open when its turn ends;
  the Background panel marks a dismissed item. Dismiss hides the item on
  the click: the server side waits in the agent's queue, which another
  agent's ask (its send check) can hold for many seconds.

## 0.2.1

- Background work panel beside an agent's chat: what runs for that agent
  now. Needs you (with the worker's question or approval text), Running
  (model, time), Queued (waits for a free slot, with "N of M busy", or for
  your own thread's turn) and Routines with the next run ("next today 09:00
  · in 25 min"), running ones first, paused and blocked muted. The header
  gets no new icon: the "N working · N need you" status in the title toggles
  it on a wide window (shown only while work runs; hidden on a phone, where
  it squeezed the name), and the ⋯ menu always has "Background work · N". A
  worker opens its Task tab; a routine opens Settings → Routines. Live: it
  refetches on every change and ticks every 30 s. A wide window keeps it open
  across agents and reloads. When the chat area is under 720 px (a phone, or
  BB's side panel open beside the chat) it is a sheet over the chat, up to
  360 px, that closes on a tap beside it, on Escape or after opening an item. `tasks.list` now returns `maxWorkers`.
- Skills of an agent: attach skill folders (a `SKILL.md` with name and
  description) to one agent in Settings → Skills or with `bb agents skills
  <agent> add <folder>` / `rm <name>`. Stored as references in agent.json,
  never copied, so a skill that uses its repo's scripts keeps working. The
  agent's workers get each skill's name, description and SKILL.md path in
  their instructions and read it when the task matches; its front desk gets
  the names to put in briefs. Other agents get nothing. Paths inside the
  agents folder, ~/.ssh, ~/.gnupg or the Keychains are refused.
- Agent list order: a setting, Agent list order (`agentListOrder`).
  Manual keeps the drag order. Latest message sorts each section with unread
  agents first, then by the newest message; dragging is off then, and the
  drag order comes back unchanged on switching back. The change applies
  without a reload, in the sidebar and the phone overview. Each row shows
  when its last message was written: "12:40" today, "вчера"/"yesterday" by
  the browser's language, "28.11" this year, "28.11.25" before; the full
  date and time on hover.
- Delete an archived agent: Settings → Advanced → Delete agent, with an
  in-app confirmation, or `bb agents delete <slug>`. A deep archive: the
  folder stays on disk with `deletedAt` in agent.json and is never loaded, so
  the agent leaves every list and agents_ask, and its routines, triggers and
  threads never run. `bb agents deleted` lists them, `bb agents restore
  <slug>` brings one back archived. The phone overview shows archived agents
  under a collapsed "Archived · N".
- Chat header: two icon buttons and a ⋯ menu instead of four buttons.
  Starred (star) and Artifacts (shapes, was Files with a folder) stay one tap
  away; ⋯ holds Settings, Memory (brain) and Routines with the active count.
  The Agent tab has three tabs, Starred · Artifacts · Settings, with General,
  Memory and Routines under Settings, and opens on Starred. At 360 px the
  header is one row and the "N working" line hides, so the name stays
  readable. Own `agents-*` icons, since BB lacks these lucide names.
- Reply to any message, as in Telegram: Reply in the hover bar (always shown
  on a phone) or swipe a message left. The composer shows the quoted message
  with ✕; the sent reply carries a quote block that jumps to the original.
  The server derives the work from the replied message (a card's task, the
  task an agent message was about, a reply's own target) and gives the front
  desk `Reply target` plus the quoted text; a reply to a routed message's
  card goes to that thread.
- Agents tab on a phone: the panel root shows an overview of all live
  agents in your sections and order (name, unread, last line and its time,
  how many need you and how many are working); a tap opens the agent. The
  header no longer goes bare over the first agent's chat: page, header and
  sidebar share one resolver. `agents.list` summaries carry `lastAt`.
- Agent VM link: `agents_task_start` takes `computer: true`. With the Agent
  VM plugin (id `vm`) installed and its VM reachable, the agent gets its own
  browser place (created on first use) and the worker starts with the
  `browser_*` tools; without it the call is refused with a plain reason.

## 0.2.0 — first public release

- Composer keys exactly as in BB's own composer (measured in BB): on a
  desktop Enter, Cmd/Ctrl+Enter and Alt+Enter send, Shift+Enter is a new line,
  Cmd+Shift+Enter does nothing; on a phone (`pointer: coarse`) nothing sends
  from the keyboard (Enter, Shift+Enter and Cmd+Enter make a line), except a
  physical Enter on an iPad, which follows the desktop rules. Escape leaves
  the box; the box takes the cursor when a chat opens on a desktop.
- Display name **Front Desk Agents**; the plugin id stays `agents`.
- README with screenshots, `docs/REFERENCE.md`, and `demo/`: an isolated BB with made-up agents for screenshots.
- Presets: **Floquet** (the first agent, created once on install), **Manetes**
  (the developer agent for this plugin; binds the plugin folder only when it
  is your own checkout, never BB's plugin cache) and **Scout** (research).
- Prompts, skills, tool descriptions and UI copy refer to "the user" (they).
  Optional setting `ownerName` gives the front desk your name.
- Files store the person as `"user"` (`sender.kind`, a note's and a binding's
  `by`, `confirmedByUser`, `userText`).
- Shared memory is opt-in: `hindsightEnabled` (off) for the built-in Hindsight
  connection, `workerMemoryHint` (empty) for a memory-skill line in worker
  briefs and routine runs. `hindsightBank` defaults to empty.
- Routines: per-agent scheduled, one-time, thread-failure and command-line
  work that reads and drafts only.
- Default worker model is a setting with the host's model list.
- The plugin SDK is a runtime dependency, so a Git install builds.
- Thread list: the agent mark is off by default (`showAgentInSidebar`); when
  on it is one emoji with the name on hover. bb draws plugin row marks on a
  second line, so rows with an agent grow taller.
- README, `PLUGIN_OVERVIEW.md`, `docs/PRINCIPLES.md`, MIT license.

## 0.1.0 — private

- Topic agents with front desk, background workers, notes, routing into the
  user's threads, agent-to-agent asks and presets.
