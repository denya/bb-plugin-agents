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
   For routine lineage, sends are an allowlist: MCP tools pass only by the exact
   Telegram, WhatsApp and Gmail lists, drafts, the Agents plugin's own `agents_*`
   tools, Hindsight `retain`, and tools whose
   name reads only (get, list, search, read, fetch, query, find, download, view …,
   with no create, update, send, add, mark … in it). Bash runs no `curl`, `wget`,
   `ssh`, `scp`, remote `rsync`, `nc`, mail, `osascript`, `git push`, `gh` other
   than `view`/`list`/`status`/`diff`/`checks`/`search`, or `publish`. Notion is
   read only (pages are shared). Git runs only local subcommands (status, log,
   diff, show, add, commit, checkout, merge, rebase, stash, tag, worktree …;
   `config` only to read), never with `-c`, `--config-env`, `--exec-path`, an
   alias or `GIT_*` variables, and nothing writes into `.git/` (hooks and config
   run commands). No script or interpreter runs (python, node, bun, sh of a file,
   `./tool` …): it could open a socket. This includes `bun test`.
   A plugin-team routine may change the plugin repository and its worktrees when
   one of its agent's bound folders (`routineFolders` from `bb agents
   thread-agent`) is exactly the repository root or a worktree root (a folder
   above it, such as `~/code`, does not count); agent configuration, the agents
   folder, `~/.bb/plugins`, sends and steps outside the sandbox stay denied, also
   when one command touches both.
   The hook reads fixed values only: `protect-plugin.conf` next to it (repository,
   project, agents folder, bun and bb paths). No environment variable
   (`PROTECT_CONF`, `PROTECT_WHO`, `PROTECT_REPO`, `BB_CLI` …) changes it; tests
   call `decide()` in process or install a copy with its own conf.
4. **The brief line** for agents off `pluginTeam` (every provider).

## What the owner installs in ~/.claude

- First reload the plugin with 0.3.2 (`bb agents thread-agent` must report
  `routineOrigin`), then run `scripts/install-protect-plugin.sh <plugin BB project id>` from the
  plugin's main checkout, once now and again after each release that changes
  `scripts/protect-plugin.*`: the installed copy does not follow the repository.
  It copies the hook to `~/.claude/hooks/`, writes `protect-plugin.conf`
  (repository, project, agents folder, bun and bb paths; it stops if `bb` is
  found neither on PATH nor in `BB_CLI`) and sets the hook's matcher to
  `Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*` in `~/.claude/settings.json`.
- Keep Claude Code's sandbox on (`"sandbox": {"enabled": true}` in
  `~/.claude/settings.json`) and keep the plugin repository, `~/.bb/agents` and
  `~/.bb/plugins` out of `sandbox.filesystem.allowWrite`.
- Set the plugin's `pluginTeam` setting to the agents that may work on the plugin
  (for example `lead,forge,designer`); everyone else gets the brief line and the hook.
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
