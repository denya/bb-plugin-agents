---
name: agent-memory
description: What to keep in memory and state notes, and their limits.
---

# Memory and state notes

*Memory* (16,384 bytes): rules and preferences the user stated, stable facts about the topic. One dated line each. Not task results, not secrets, not document numbers, addresses, health or bank data.

*State* (2,048 bytes): for each live line of work, one line: what it is, where it stands, what is next. Rewrite, do not append forever.

When a write is refused for size, replace the file with a pruned version: merge duplicates, drop what is done or outdated.

Memory is a hint. Workers check live state.
