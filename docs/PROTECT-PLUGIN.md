# The protect-plugin hook (0.5.13)

A Claude Code `PreToolUse` hook (`scripts/protect-plugin.sh` + `.ts`). It allows a
call or denies it. It never asks the user.

## Whose calls it checks

- **Agent work and routine work**: threads an agent's work or a routine started.
  If BB does not say whose a thread is, the hook treats it as routine work with
  nothing approved.
- **The user's own threads** are never restricted.
- **Outside BB** (no `BB_THREAD_ID`), the wrapper allows everything at once.
- **Scope and removal** (owner 02.12): the plugin installs the hook itself when it
  loads (0.5.13), so the bans hold on a plain marketplace install, and checks it
  every 10 minutes: an entry someone else's rewrite of `~/.claude/settings.json`
  dropped, or a stale copy, is put back. A thread the plugin answers for as the
  user's ordinary one, or a session whose plugin is removed or disabled, passes
  at once; the hook takes itself out of `~/.claude` when the plugin is removed or
  disabled, and `scripts/uninstall-protect-plugin.sh` removes it by hand.

## What it denies

Three bans, plus the hook's own files. Everything else passes, inside the sandbox
or outside it, in any language.

1. **A message to a person**: Telegram, WhatsApp or Gmail sends, any MCP tool that
   sends, posts, replies, forwards, shares, invites or comments, `mail`,
   `osascript` to Messages or Mail, `gh pr|issue comment`, `gh api` writes, bot
   and webhook URLs.
2. **Publishing to a public place**: `npm|pnpm|yarn|bun|cargo|uv|twine|gem
   publish`, `gh release create`, a public repo or gist, `vercel --prod`,
   `netlify deploy --prod`, a `git push` of a private folder (`PROTECT_PRIVATE_PATHS`)
   to a public remote.
3. **A delete that cannot be undone** outside the work's own folder, temp and the
   thread's storage: `rm -r`, `find -delete` or `-exec rm`, `rsync --delete`,
   `git clean`, `git push --force|--delete`, `DROP`/`TRUNCATE`, a delete through a
   link (`find -L`), any MCP tool that deletes, purges or truncates. Inside the
   private folders (`PROTECT_PRIVATE_PATHS`: `~/Documents`, `~/Desktop`,
   `~/Downloads` by default, `none` turns them off) a single `rm` counts too.
4. **The hook's own files**: `~/.claude/hooks/protect-plugin.*`,
   `.claude/settings*.json`, the hook's records (`~/.bb/agents-work`,
   `~/.bb/protect-plugin-who`) and agents' `tasks.json`, `agent.json`,
   `routines.json`. Writing, moving, deleting, linking or `chmod` on them, or on
   a folder above them, is denied. Reading them passes.

A ban the user approved for that work (the task's authorised outside actions)
passes. Nothing approves a change to the hook's own files.

A denial is a plain `exit 2` with a short reason, for example
«Denied by protect-plugin: publishing to a public place needs the user's own yes».
The worker saves a draft or puts the step in its result; it does not wait for an
answer.

The hook does not check lineage (a changed or cleared `BB_THREAD_ID`): a ban
never depends on the environment a command runs with.

## When the hook cannot read a call fully

- **No bun** (or no `protect-plugin.ts`): the wrapper does not deny everything.
  A keyword scan in bash stops only the three bans and writes to the hook's own
  files; everything else passes.
- **A command over 64 KB**: agent and routine work is denied with «split it or
  write the data to a file first»; the user's own threads pass. Such input could
  outrun the hook's 30 s timeout (150 000 spaces took 43 s before this cap) and a
  rougher reading of it could be reached by padding.
- **The hook crashes or cannot parse the call**: a simpler check reads only the
  ban verbs and the hook's words; everything else passes.

Worst cases measured under 64 KB on an M-series Mac (02.12): most inputs take
under 0.1 s; long runs of `[`, `/a` or spaces take 7–23 s, still inside the
30 s timeout. `{a,b}` repeated (29 groups, about 150 characters) took over
30 s until the brace expansion stopped at 32 results; now 1.5 s at 64 KB.

## Known limits

- **`curl … | sh`** and other code fetched at run time: the hook sees the
  command, not the code it downloads. The OS sandbox is the backstop.
- A script file the worker wrote and then runs (`python3 x.py`), and a path built
  at run time from values the command does not show: the hook does not read
  them. The sandbox holds inside it.
- Codex and ACP workers (Neon and others) have no such hook. Keep Codex in
  `workspace-write` and keep the plugin repository, `~/.bb/agents` and
  `~/.bb/plugins` out of its `writable_roots`.

## Install

- Nothing to run: the plugin does it on load and every 10 minutes
  (`lib/protectInstall.ts`). It copies `scripts/protect-plugin.sh` and `.ts` from
  the plugin's folder to `~/.claude/hooks/` when they differ (after the new copy's
  `--self-test` passes, when bun is found), writes `protect-plugin.conf` (the
  plugin's folder, its id as bb lists it, the bun and bb paths; the user's
  `PROTECT_PROJECT` and `PROTECT_PRIVATE_PATHS` stay) and keeps one guarded entry
  with the matcher `Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*` in
  `~/.claude/settings.json` (every other setting stays; a backup goes to
  `settings.json.bak-protect-plugin`; a settings file that is not JSON is left
  untouched). `bb agents doctor` shows «registered in Claude Code settings yes»;
  `bb agents doctor --fix` repairs it at once.
- `scripts/install-protect-plugin.sh` does the same by hand (with a project id).
- The hook reads only `protect-plugin.conf` next to it. No environment variable
  changes it; tests call `decide()` and `runHook()` in process.
- Keep Claude Code's sandbox on (`"sandbox": {"enabled": true}`).
- Check: in an agent's worker, `npm publish` is denied with «Denied by
  protect-plugin».
