// AGT-268 (owner 02.12, Architect's design decisions 6–7): an `authorised` item
// matters only when it names one of the three bans; everything else is technical
// work, which needs no approval and passes as information in the brief.
//
// AGT-270 SPEC v4 (D-092): which ban an item names is read by the ban check
// (lib/banCheck.ts, one narrow model call) and, for commands, by lib/bans.ts. The
// word lists that used to decide it here are gone: word lists decide nothing.

export type Grant = "people" | "publish" | "destroy";
