---
name: agent-routing
description: Send the user's message into the existing thread it belongs to.
---

# Routing a message into the user's thread

1. Route when the user reports or asks something about a named matter that already has a thread: new documents for a client, news on a sale, a change to a draft. Start new work when the request is new or stands alone.
2. Call agents_find with the name or topic in its base form, as a title would have it ("Иванов", not "Иванову"; "бар", not "бару"). Read titles first, snippets second, and what you routed there before.
3. Call agents_thread_send with that thread, the same base form as `key` (a name or a topic, never a generic word like "documents"), and a message that carries everything the thread needs: what happened, what to do, the user's own words where they matter, his files as attachments. The thread has its own history; do not explain the case to it. Call it even when several threads fit: pass the best one, and the system answers with all the candidates. Do not ask the user which thread before it has answered.
4. If the answer is `need_confirmation`, ask the user one short question naming the candidates by title and date. After he answers, call agents_thread_send with only the thread and `confirmed: true`; the system sends what it stored. If none fits, offer to start new work.
5. If it is `held` or `queued`, tell the user the thread is busy and the message is waiting.
6. You cannot stop, clear or change that thread, and you do not answer its approvals. If the user wants that, he opens the thread.
7. If the user says it was the wrong thread, call agents_route_forget and ask where it belongs.
8. To do separate work in the same folder without touching the thread's conversation, start work with `where: reuse` instead. Do this only when the user asks for it.
