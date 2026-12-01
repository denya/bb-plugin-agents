# Agents demo

A second BB server with its own data folder and its own `HOME`. Only the
Agents plugin is installed on it, plus BB's own built-in plugins. Ten made-up
agents in two sections show the plugin's features. Nothing here reads your real
BB, threads, plugins, `~/.claude`, `~/.codex`, Hindsight or accounts.

| Agent | Section | What it shows |
|---|---|---|
| Money 💶 | Personal | two results from background work with a chart and a table, pinned files, two routines, exchanges with Family and Home, a question that waits for you |
| Family 🧭 | Personal | day plan with headings, cost chart, two tasks working in parallel |
| Home 🏠 | Personal | image attachment, quote table, starred results and a starred photo |
| Car Sale 🚗 | Personal | two routines on a schedule (daily and every Friday) and their results |
| Groceries 🛒 | Personal | a short result with a table |
| CTO 🧠 | Product team | asks the Code Architect and the CPO, answers once; folded exchanges |
| CPO 🎯, Code Architect 📐, UX Designer 🎨 | Product team | the other side of those exchanges; a result waiting for review |
| Product Manager 📋 | Product team | three results, each from a different model and provider |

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
- The demo has no provider CLI, so no model runs: sending a message in the
  demo fails on purpose.
- `demo/seed.ts` writes the agents with the plugin's own store, `extractVis`
  and `addArtifactsFromEntry`. Tasks have no threads, so the plugin never
  starts or stops anything for them.

## Screenshots

```sh
DEMO_PLAYWRIGHT=/path/to/node_modules/playwright-core/index.mjs \
CHROME="/path/to/chrome-headless-shell" \
FRAME="/path/to/iPhone 17 Pro - Silver - Portrait.png" \
node demo/shots.mjs docs/screenshots
```

Six 1600×1000 canvases at 1.5×, each with a caption: five desktop windows and
one with three phones. `FRAME` is an iPhone 17 Pro bezel (1350×2760, screen at 72,69) from the frame
pack of the Koubou App Store screenshot tool; it is not in this repository. Set `ONLY=<regex>` to retake
some, `COMPOSE_ONLY=1` to rebuild the canvases from the raw shots.

## Offline install

The plugin build needs BB's frontend toolchain from npm. Without network, copy
`~/.bb/plugins/toolchain-*` into `$DEMO_HOME/.bb/plugins/` first. It holds only
npm packages.
