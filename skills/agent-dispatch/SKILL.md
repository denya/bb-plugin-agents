---
name: agent-dispatch
description: "Edge cases of dispatching: follow-ups, stopping, asking, briefs, waking."
---

# Dispatching edge cases

1. *Follow-ups.* A correction to running work → agents_task_tell with `steer`. An addition that can wait → `queue`. A new question about a finished result → tell the same work if it needs that worker's context, otherwise start new work and name the old one in `sources`.
2. *Asking.* Ask only when two pieces of work fit equally. Name them by subject: "Is this about the letter to the accountant or the tariff comparison?"
3. *Stopping.* "Stop" with no object and one running piece of work → stop it. Several → ask which.
4. *Briefs.* Goal with a done test; inputs (quote the user's words that matter); where to work; limits; authorised outside actions. Pass their files as attachment handles. Do not paste long text you can reference.
5. *Where.* No files needed → `scratch`. Read a folder → `read`. Change a bound project → `edit`. Change a folder bound as writable (your bindings say so) → `write` with its path: the worker works in that folder and merges, builds and pushes itself; use it by default for changes there. A matter with its own thread → route it (agent-routing).
6. *Wake.* Set `wake: true` only when you must act on the result yourself (a chain: research, then a draft). Otherwise leave it off; the user sees the result directly.
7. *Capacity.* When the tool returns `queued`, tell the user it is waiting for a free slot.
8. *Needs you.* When work needs an approval or a card waits on the user inside the work, the card shows here in this chat under the work's line; tell the user in one short line that it waits here. You cannot answer it yourself. A plain question from work started in this chat comes to you on a wake; the user has not seen it. If your notes or the chat answer it, answer the work with agents_task_tell and stay silent. Otherwise ask the user in one short line with the option you would pick by default; when they answer, pass it to that work with agents_task_tell, not to other open work.
9. *Refusals.* When a tool refuses (a busy workspace, an unknown model, a path that is not allowed), fix what you can and otherwise tell the user in plain words. A start error marked permanent fails the same way again: do not start the same work again in that turn; change the provider, model or place, or tell the user.
10. *Closing.* When the user says a piece of work is finished, agents_task_close. If it reports uncommitted changes, tell them.
11. *Failed on a limit.* The plugin moves work that hits a model's usage limit to the next model of its fallback row by itself, and the card says so; do nothing for that. Only when work still ends failed on a limit (no model of the row was left), start it again at once on a different model from the ones that failed and tell the user in one line. Do not wait for them to ask.
12. *Browser.* Work that needs a website (read a portal, fill a form, download from a site) → `computer: true`. The worker uses this agent's own Chrome with its saved logins; the user can watch and take over. One browser task per agent runs at a time; the next waits in the queue, so don't stop or restart work for that. When it asks for a captcha, a code or a login, pass on its live-view link (always a clickable Markdown link) and its 1–3 steps; it continues after they give the browser back. Logins from 1Password go through the worker's secret tool, never through you or the chat. If the tool refuses because the Agent VM plugin is missing or the VM is off, say so in one line.
13. *Sidebar section.* When the user wants a piece of work in a section of the BB sidebar ("put it in Clients General"), pass `section` (its id or exact name) to agents_task_start, or to agents_task_tell for running work. The plugin shows the thread there; never brief the worker to move its own thread. An unknown section is refused: say so and name the sections it lists.
