# Agent instructions

- Project notes: if a `.dev/` folder exists at the root of the main checkout (first line of `git worktree list`), read `.dev/README.md`, `.dev/backlog.md` and `.dev/not-doing.md` before a change, and update `.dev/backlog.md`, `.dev/done.md` and `.dev/decisions/` after it. The folder is local and never committed.
- Pushes: every push goes through the gate `scripts/ci-local.sh` (privacy guard, lint, typecheck, tests — exactly what GitHub Actions runs), called by the pre-push hook in `.githooks` (set by `bun install`; check `git config core.hooksPath` = `.githooks` in every clone or worktree). `git push --no-verify` is forbidden. Commits use the repo-local noreply identity only.

- When changing a feature, run `bun run test:<area>` or `bun run test:changed`. Add a regression to the owning suite only when existing tests miss that behavior. The full pre-push gate still runs every integration scenario.
- Private betas on the owner's machine: only `sh scripts/beta.sh <n>`, from pushed main; installing `bb plugin install <path>` by hand is forbidden. The script refuses unless HEAD is clean `main` equal to `origin/main` and main holds every change of the installed build (`scripts/beta-check.ts`), so installed ⊆ main ⊆ release (AGT-454, D-071).
