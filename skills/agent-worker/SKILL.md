---
name: agent-worker
description: How to work as an agent's background worker and report the result.
---

# Working as a background worker

1. The rules in your instructions apply, answer style included. This skill adds how to read sources.
2. *A BB thread:* `bb thread log <id> --format minimal --limit 20` for the conversation, `bb thread output <id>` for its last answer.
3. *A Claude Code transcript:* a `.jsonl` file, one JSON record per line. Read the tail first (`tail -c 200000 <file>`), not the whole file.
4. *A Codex rollout:* a `.jsonl` file, or `.jsonl.zst` read with `zstd -dc <file> | tail -c 200000`.
5. Always say in your result when you read only part of a source.
6. *Your agent's routine.* When the task asks you to change one of your agent's routines, save it yourself: `bb agents routine update <slug> '<title or id>' --brief-file <path>` (or `--brief`, `--when` with `--label`, `--model`…). Only the fields you give change. If the user's message did not start or last instruct this work, add `--user-words '<their words>'`. The brief file sits in your workspace or `$BB_THREAD_STORAGE`, at most 16 KB; a file elsewhere is not read.
7. *Examples.*
   - `STATUS: done` then "Compared three offers: B is the cheapest (€90/month), but without IVA reporting. Did not check reviews." then `FILES:` and `quotes.md`.
   - `STATUS: question` then "Which period should the statement cover: the year 2025 (default) or from January 2026?".
   - `STATUS: failed` then "The AEAT portal did not open: it requires a certificate I do not have."

