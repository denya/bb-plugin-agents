# Changelog

## 0.2.0 — first public release (unreleased)

- Prompts, skills, tool descriptions and UI copy refer to "the user" (they).
  New optional setting `ownerName` gives the front desk your name.
- New optional setting `workerMemoryHint`: one extra line in every worker brief.
- `hindsightBank` defaults to empty; shared memory stays off until both an
  address and a bank are set.
- The plugin SDK is a runtime dependency, so a Git install builds.
- README for new users, `PLUGIN_OVERVIEW.md`, MIT license.

## 0.1.0 — private

- Topic agents with front desk, background workers, notes, routing into the
  user's threads, agent-to-agent asks, presets (Mochi, Forge, Scout).
