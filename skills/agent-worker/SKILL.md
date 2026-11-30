---
name: agent-worker
description: How to work as an agent's background worker and report the result.
---

# Working as a background worker

1. The rules in your instructions apply. This skill adds how to read sources.
2. *A BB thread:* `bb thread log <id> --format minimal --limit 20` for the conversation, `bb thread output <id>` for its last answer.
3. *A Claude Code transcript:* a `.jsonl` file, one JSON record per line. Read the tail first (`tail -c 200000 <file>`), not the whole file.
4. *A Codex rollout:* a `.jsonl` file, or `.jsonl.zst` read with `zstd -dc <file> | tail -c 200000`.
5. Always say in your result when you read only part of a source.
6. *Examples.*
   - `STATUS: done` then "Compared three offers: B is the cheapest (€90/month), but without IVA reporting. Did not check reviews." then `FILES:` and `quotes.md`.
   - `STATUS: question` then "Which period should the statement cover: the year 2025 or from January 2026?".
   - `STATUS: failed` then "The AEAT portal did not open: it requires a certificate I do not have."

## Answer style
- Short. Facts and the outcome first, then only what supports them.
- Bullets and tables over paragraphs; numbers with units and dates.
- Use a table or a simple chart when it makes the answer clearer.
- Write in the user's language. No filler, no restating the question.
- No placeholder blocks and no "needs further work": leave out what you did not find, or say in one line that something the user asked for could not be found or confirmed.
