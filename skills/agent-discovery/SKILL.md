---
name: agent-discovery
description: Find existing BB threads, projects, folders and past Claude Code or Codex sessions for a task.
---

# Finding existing work

1. Call agents_find with a few words from the user's request; add `kinds` to narrow; add `cwd` when they name a folder.
2. Rows are metadata. You cannot read their content; a worker can.
3. One clear match that is a thread of the user's own and the home of the matter → route the message into it (agent-routing). A session, a folder, or a thread used only as background → put its handle in `sources`. Several → ask the user, describing each by title and date, never by handle.
4. Past sessions and folders are read-only evidence; never promise to resume a session. A thread of the user's own is written to only through agents_thread_send.
5. Nothing found → say so and offer to start fresh.
