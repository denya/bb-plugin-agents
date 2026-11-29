# Agents demo

A second BB server with its own data folder and its own `HOME`. Only the
Agents plugin is installed on it, plus BB's own built-in plugins. Four made-up
agents show the plugin's features. Nothing here reads your real BB, threads,
plugins, `~/.claude`, `~/.codex`, Hindsight or accounts.

| Agent | Section | What it shows |
|---|---|---|
| Atlas 🏠 | Home | image attachment, quote table, file card, bar chart, starred image, one task working |
| Juniper 🧭 | Life | day plan with headings, cost/temperature chart, two tasks working in parallel, a question from Ledger |
| Ledger 📒 | Money | two routines (a weekly check, a daily watcher), spending chart and table, asking Juniper and getting the answer, a task that needs your answer, two files |
| Manetes 🛠️ | Work | the developer agent: a code result waiting for review, a working task, a status notice, a project binding |

## Run

```sh
export DEMO_HOME=~/bb-agents-demo        # any empty folder; it becomes the demo's HOME
demo/start.sh                            # foreground; Ctrl-C stops it
# in another terminal, once:
demo/bb.sh plugin install "$PWD" --yes   # this checkout (bun install first)
demo/seed.sh                             # re-run any time to reset the demo
open http://127.0.0.1:48886/plugins/agents/home
```

The first time you open it, click through BB's welcome steps (Continue ×3,
Start using bb).

- `demo/env.sh` holds the ports (48886/48887) and the clean environment:
  `env -i`, `HOME=$DEMO_HOME`, no `BB_*` variables of your real BB.
- `demo/bb.sh` is the `bb` CLI for the demo only. It refuses to run unless
  `bb status` reports the demo's data folder.
- `demo/stub-claude` stands in for the Claude CLI so BB lists the provider.
  It runs no model and reads no credentials; sending a message in the demo
  fails on purpose.
- `demo/seed.ts` writes the agents with the plugin's own store, `extractVis`
  and `addArtifactsFromEntry`. Tasks have no threads, so the plugin never
  starts or stops anything for them.

## Screenshots

```sh
DEMO_PLAYWRIGHT=/path/to/node_modules/playwright-core/index.mjs \
CHROME="/path/to/Google Chrome for Testing" node demo/shots.mjs shots/
```

Desktop 1440×900 and phone 390×844, light and dark, with a browser profile
inside `$DEMO_HOME`. Set `ONLY=<regex>` to retake some.

## Offline install

The plugin build needs BB's frontend toolchain from npm. Without network, copy
`~/.bb/plugins/toolchain-*` into `$DEMO_HOME/.bb/plugins/` first. It holds only
npm packages.
