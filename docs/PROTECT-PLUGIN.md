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
   canonical paths, default deny inside the protected zones, no scripts or inline
   code outside the sandbox for agents' workers, no sends from routine lineage.
4. **The brief line** for agents off `pluginTeam` (every provider).

## What the owner installs in ~/.claude

- First reload the plugin with 0.3.2 (`bb agents thread-agent` must report
  `routineOrigin`), then run `scripts/install-protect-plugin.sh <plugin BB project id>` from the
  plugin's main checkout, once now and again after each release that changes
  `scripts/protect-plugin.*`: the installed copy does not follow the repository.
  It copies the hook to `~/.claude/hooks/`, writes `protect-plugin.conf`
  (repository, project, agents folder, bun path) and sets the hook's matcher to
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

- Sends other than MCP tools and `gws gmail` (another CLI, `curl` to an API,
  a script): the brief only.
- A script file the worker wrote and then runs (`python3 x.py`): inside the
  sandbox, layer 2 holds; outside it, the hook denies scripts and inline code
  for agents' workers.
- A path built at run time from values the command does not show (an
  environment variable set by a script, a file's contents).
