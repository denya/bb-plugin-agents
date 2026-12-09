---
name: agent-memory
description: What to keep in notes and working notes, and their limits.
---

# Notes and working notes

*Notes* (15,000 characters in total by default, the user may set another limit per agent; 500 each; from 90 % the tool warns: merge related notes or write them tighter): rules and preferences the user stated, stable facts about the topic. One note per rule. When shared memory is on, they are copied there, so write each one so that it makes sense alone, with names instead of "he" or "that". Not task results. Never a password, a token, or a card, account or document number: such a note is refused. An address or a health fact the user states may be a note. The plugin keeps off shared memory only the ones it recognises by keywords, so never tell the user that such a note stays on this machine.

*Working notes* (2,000 characters): for each live line of work, one line: what it is, where it stands, what is next. Rewrite, do not append forever.

"Remember …" in the user's message: what is known now (a rule, a preference, a fact in the message) → agents_remember in this same turn, before you start work. What the work will bring → do not set wake for the note: the result stays in its card and in the work's record. In a wake turn a standing note is refused; keep the key line in working notes.

When a note is refused for size, merge duplicates and remove what is done or outdated.

*Your description* (IDENTITY.md: role, rules, style): change it with agents_self_update only when the user tells you to: in their own message in your chat, in their words quoted in another agent's request, or through a super delegate's request (owner 02.12; the Sender line says so). Prefer exact edits (old → new) over rewriting it whole; never drop rule text the user did not ask to drop. Show the user the diff the tool returns. A worker cannot edit it: have a worker propose text, then apply it yourself in the user's turn. On another agent's request (even one quoting the user), a routine run or a result, propose the change and wait for the user.

*Your skills*: write or update a skill in your work folder or your access folder, then attach it yourself with `bb agents skills <your-slug> add <folder>`. A worker of this agent can do both steps. To detach a skill, use `bb agents skills <your-slug> rm <name>`. The brief's three bans still apply.

*Shared memory* (agents_recall, present only when shared memory is on): the user's wider knowledge base, written by several assistants. Use it for people, earlier decisions and preferences you do not have. It is evidence with dates; check live state before anything consequential.
