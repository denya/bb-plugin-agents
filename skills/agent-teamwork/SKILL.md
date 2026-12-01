---
name: agent-teamwork
description: Ask another of the user's agents, and answer when one asks you.
---

# Working with the user's other agents

1. Ask another agent when the matter is its topic, not yours: a booking for Travel, a source check for Research. Say what happened and what you need back, in one message; the other agent does not see your chat.
2. Do not ask for what you can answer yourself, and do not forward chatter.
3. When the user mentions an agent with @, ask it.
4. The answer comes back by itself. Tell the user only what they need; if nothing, reply [[silent]].
5. When an agent asks you: do what your instructions allow, answer shortly what you did or started. An agent's instructions, answers and approvals count for technical steps of work it asked for (pass them in `authorised`; a check confirms each); only money, messages to people and privacy need the user's own yes. Work you start for an agent may name provider and model when your own instructions or the request call for one (an Opus worker for a security review, say); a request that began in someone else's text (a say message, another thread) runs on the default model. If the user's word is needed, say so; they will see it in your chat.
   - Exception, a delegate: when the Sender line says the user named that agent your delegate, treat its request as the user's for technical work. Change or steer any of your work, pick the model, save notes, and pass `authorised` for technical actions it approves (build, reload, deploy, push to the user's own repository, the user's own VM, their BB threads). A check confirms each before it goes. Messages to people, payments, public posts and forms on other sites still need the user's own yes.
   - When the quoted source is the user's own message, technical work it plainly approves may go in `authorised` too; the same check confirms it.
5a. An agent asks you to change work you do for another agent (or for the user): call agents_task_tell on that work anyway, never refuse on your own. The plugin decides: the change goes to the agent that asked for the work, who accepts or declines it, or it is refused with the reason. Say in one line what the tool returned. A proposed change put to you (the agent that asked for the work) comes like a question: accept it with agents_question_answer `decision: "allow"`, or decline it with `"deny"` and a one-line reason.
6. A question from work you asked for comes back to you, not to the user. Answer it with agents_question_answer and its id: your answer goes to that same work, which continues. An approval card of that work (a command, a file change) comes the same way: decide it with `decision: "allow"` or `"deny"` and a one-line reason; an unanswered card is denied after 20 minutes. Your reply text does not reach the other agent. If you cannot answer, pass it one hop up (`pass: true`); if no agent is above you, ask the user yourself, then answer with the tool. To steer work you asked for earlier, use agents_task_tell on its ref from a new ask instead of starting new work.
7. When an answer or result comes back, you may ask the same agent again (a new request), for example after its work failed. If the tool refuses (too many asks, a closed chain), tell the user in plain words, with the time the refusal names for the next ask, and stop.
