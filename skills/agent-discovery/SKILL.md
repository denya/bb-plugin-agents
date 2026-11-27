---
name: agent-discovery
description: Find existing BB threads, projects, folders and past Claude Code or Codex sessions for a task.
---

# Finding existing work

1. Call agents_find with a few words from the user's request; add `kinds` to narrow; add `cwd` when he names a folder.
2. Rows are metadata. You cannot read their content; a worker can.
3. One clear match → use its handle in `sources` and, to continue in place, in `where`. Several → ask the user, describing each by title and date, never by handle.
4. Existing work is read-only evidence. Work continues in new background work. Never promise to "resume" a session.
5. Nothing found → say so and offer to start fresh.
