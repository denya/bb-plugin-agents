# Protecting the plugin from other agents' workers (0.3.2)

Layers, strongest first:

1. **The plugin itself, every provider.** Routine lineage (a routine run, work it
   started, an ask sent from it) never starts `kind: "code"` work or work in an
   `edit`, `write` or `reuse` place, never tells or stops such work, and
   `planWorker` refuses it a code place or a kept environment. Its workers run in
   the personal workspace only.
2. **The OS sandbox** (Claude Code `sandbox`, Codex `workspace-write`): writes only
   in the worker's own workspace and temp folders. It is the only layer that sees
   a path a script computes at run time.
3. **The PreToolUse hook** (`scripts/protect-plugin.sh` + `.ts`, Claude Code only):
   canonical paths (resolved component by component as the kernel does: a symlink
   is followed before a `..` after it, a dangling link to its target), default
   deny inside the protected zones, no scripts or inline
   code outside the sandbox for agents' workers, no sends from routine lineage.
   It fails closed on what it cannot read: a write target or a writing program's
   argument with `$(…)`, backticks, `<(…)` or an unknown `$VAR` (text after `-m`,
   `--body`, `--title` stays allowed, so `git commit -m "$(cat <<'EOF' …)"` works);
   a glob that could match a zone, agent configuration or an ancestor of a zone
   (`CLAUDE.m*`, `~/code/bb-plugin-agen?s/f`); and any folder that holds a zone,
   however short (`/`, `/Users`, `~`), so `rm`, `mv`, `cp`, `chmod`, `ln -s` on it
   are denied. Substitutions inside `${…}` and `$((…))` are checked too; a
   heredoc body counts as commands when a shell or runner may read it. `ln` is
   checked with its target read from the link's own folder, and a symlink made in
   the same command as a `..` path is denied. A writing program behind `xargs` or
   `parallel` is denied (its arguments are not visible). Known costs for non-team
   workers: a loop over computed values (`for f in $(ls); do cp …`) and
   `… | xargs rm` are denied.
   Routine lineage runs from allowlists only, end to end:
   - AGT-211, reads of the owner's message sources: `sqlite3 -readonly -safe` with
     shape flags only (-header, -csv, -json …; never -init, -cmd, -A, -vfs) on a
     Telegram archive the setting `telegramArchives` names (`latest.db` must
     resolve inside its own folder), with SQL in one quoted argument where every
     statement is SELECT or WITH (no ATTACH, VACUUM, PRAGMA, writes,
     writefile/readfile/edit/load_extension even quoted or bracketed, no comments, dot-commands); -safe makes sqlite3 itself refuse file and shell functions; only routine lineage takes this path, other callers keep the earlier checks; outright approval only for the known servers telegram-mcp*, whatsapp, claude_ai_Gmail/gmail; `gws gmail users
     messages|threads get|list`, `labels list|get`, `history list`, `getProfile`
     with `--params '<json>'`, `--format`, `--page-*` only (never --output,
     --json, --upload); each optionally followed by one `| head|tail -n N`.
     These, and the exact Telegram, Gmail and WhatsApp read tools (not drafts),
     are approved outright on stdout (`permissionDecision: allow`): a routine run
     cannot answer Claude Code's own prompt, which it denies at once.
   - MCP tools: the exact Telegram, WhatsApp and Gmail lists, drafts, the Agents
     plugin's own `agents_*` tools, Hindsight `retain`, and tools whose name reads
     only (get, list, search, read, fetch, query, find, download, view …, with no
     create, update, send, add, mark … in it). Notion is read only.
   - Bash programs: text and file tools only (`ls`, `cat`, `head`, `tail`, `wc`,
     `grep`, `rg` without `--pre`, `fd` without `-x`, `find` without
     `-exec`/`-delete`, `sed` without `e`/`w`, `awk` without `-f`, `system`,
     pipes or `>`, `sort`, `uniq`, `cut`, `tr`, `jq`, `diff`, `echo`, `printf`,
     `mkdir`, `touch`, `cp`, `mv`, `rm`, `tee`, `date`, `pwd`, `basename`,
     `dirname`, `realpath`, `test`, …), `sqlite3 -readonly` with the SQL on the
     command line, `xargs` only in front of an allowed reading program, `gh` only
     `view`/`list`/`status`/`diff`/`checks`/`search`, `gws gmail +triage`, and git
     as below. Anything else is denied: interpreters and scripts (including
     `bun test`), `curl`, `openssl`, `dig`, `ping`, `xcrun`, `crontab`, `at`,
     `launchctl`, `tmux`, `screen`, `nohup`, `osascript`, `open`, `bb`, a program
     by path, a program with its own `VAR=…` environment.
   - Git: status, log, diff, show, branch, rev-parse, ls-files, ls-tree, blame,
     grep, cat-file, describe, shortlog, merge-base, add, commit, checkout,
     switch, restore, stash, merge, tag (lightweight), mv, rm, `config` to read;
     each with its own list of flags. Denied: any `-c…`, `--config`,
     `--config-env`, `--exec-path`, any other global option but `-C` and
     `--no-pager`, and every flag that takes a command, an editor or a pager
     (`rebase -x`, `grep -O`, `merge -s/-X`, `--ext-diff`, `-p`/`add -p`, `-e`).
     No rebase, fetch, pull, push or worktree.
   - No writes into `.git/`, `.githooks/` or the folder `core.hooksPath` names
     (the repository's, a worktree's common, and the global config). While the
     repository has any hook, a routine runs no `git commit`, `merge`, `checkout`
     or `switch` (hooks run code from the repository, such as this plugin's
     `bun scripts/privacy-guard.ts`).
   A plugin-team routine may change the plugin repository and its worktrees when
   one of its agent's bound folders (`routineFolders` from `bb agents
   thread-agent`) is exactly the repository root or a worktree root (a folder
   above it, such as `~/code`, does not count); agent configuration, the agents
   folder, `~/.bb/plugins`, sends and steps outside the sandbox stay denied, also
   when one command touches both. Such a routine does code work there (owner's
   decision, 02.12): when every folder a command works in (the cwd, or each `cd` /
   `git -C` target) is the repository or a worktree, it may also run `bb` (any
   subcommand), `git fetch` and `git pull --ff-only` from `origin` (no URL, no
   other remote, no refspec), git steps that fire the repository's hooks, and the
   repository's own tooling: `bun run check|build|test|lint|typecheck`,
   `bun test`, `bunx biome`, `bunx tsc`. No other interpreter (`bun -e`, `node`,
   `python` …), no `git push` or other send, no `-c` or command-taking git flag,
   no writes to `.git/`, `.githooks/` or agent configuration. Note: `bun run …`
   runs `package.json` scripts and the hooks run repository code, both of which
   the routine may edit; the OS sandbox is the backstop for what they do.
   Owner's decision (02.12): a truly read-only command is never blocked, for
   anyone (one command: read-only git, rg, grep, sed without `-i`/`w`/`e`, cat,
   ls, fd, jq, head, tail, wc, bb reads; patterns in single quotes); a sed, grep
   or rg pattern is text, not a path, unless the sed script writes or runs. A
   bound plugin-team routine (Lead's included) in the repository or a worktree
   does team work there: plain commands joined by `|`, `&&`, `||`, commits, the
   repository's tooling, `bb plugin reload agents` and `bb plugin build`; `;`,
   `cd` flags, quoted command words, substitutions, wrappers and interpreters
   stay refused, as do sends and agent configuration.
   The hook reads fixed values only: `protect-plugin.conf` next to it (repository,
   project, agents folder, bun and bb paths). No environment variable
   (`PROTECT_CONF`, `PROTECT_WHO`, `PROTECT_REPO`, `BB_CLI` …) changes it; tests
   call `decide()` in process or install a copy with its own conf.
4. **The brief line** for agents off `pluginTeam` (every provider).

An agent's own description (`IDENTITY.md`) is changed by its front desk through
the plugin's `agents_self_update` on the user's own message in its chat (AGT-263), never by a
worker: the hook keeps denying workers the agents folder, their own agent's too.

## What the owner installs in ~/.claude

- First reload the plugin with 0.3.2 (`bb agents thread-agent` must report
  `routineOrigin`), then run `scripts/install-protect-plugin.sh <plugin BB project id>` from the
  plugin's main checkout, once now and again after each release that changes
  `scripts/protect-plugin.*`: the installed copy does not follow the repository.
  It copies the hook to `~/.claude/hooks/`, writes `protect-plugin.conf`
  (repository, project, agents folder, bun and bb paths; it stops if `bb` is
  found neither on PATH nor in `BB_CLI`) and sets the hook's matcher to
  `Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*` in `~/.claude/settings.json`.
- Scope and removal (02.12): the hook is opt-in (the plugin never installs it) and acts only in
  threads tied to agents; every other session passes at once. It removes itself when the
  plugin is removed or disabled; `scripts/uninstall-protect-plugin.sh` removes it by hand.
- Keep Claude Code's sandbox on (`"sandbox": {"enabled": true}` in
  `~/.claude/settings.json`) and keep the plugin repository, `~/.bb/agents` and
  `~/.bb/plugins` out of `sandbox.filesystem.allowWrite`.
- Set the plugin's `pluginTeam` setting to the agents that may work on the plugin
  (for example `dev-lead,builder`); everyone else gets the brief line and the hook.
- Check: in a worker of a non-team agent, `echo x > <repo>/x` is denied with
  «Denied by protect-plugin».

## Codex workers

- No PreToolUse hook here; layers 1, 2 and 4 apply.
- Keep Codex in `workspace-write` (never `danger-full-access`) and keep the plugin
  repository, `~/.bb/agents` and `~/.bb/plugins` out of `writable_roots` in
  `~/.codex/config.toml`.
- Not verified as of 2026-12-01: which Codex sandbox BB's provider picks for the
  `auto` permission mode. Check it in a worker with `bb thread options <thread>`.

## Neon and other ACP workers

- No hook and no OS sandbox from BB; layers 1 and 4 only.
- Keep plugin-team agents' code work on claude-code, and do not give non-team
  agents' code work (`where: edit|write`) on the plugin's project to an ACP
  provider.

## What the hook cannot see

- Sends from a script file or a CLI the hook does not list (routine lineage):
  inline code is scanned for `curl`, `requests.post`, `fetch(` and the like, a
  script file is not; the brief and the plugin's own routine gate apply.
- A script file the worker wrote and then runs (`python3 x.py`): inside the
  sandbox, layer 2 holds; outside it, the hook denies scripts and inline code
  for agents' workers.
- A path built at run time from values the command does not show (an
  environment variable set by a script, a file's contents).
