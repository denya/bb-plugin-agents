// Architect 02.12 (0.5.10): an MCP tool's permanent delete (expunge, permanent delete,
// empty trash, messages.delete) is a plain deny on every MCP server, never a
// confirmation; and no place in the hook can answer "ask" (the owner approves nothing
// by hand: the hook only passes or denies).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_DESTROY_DENY, runHook } from "../scripts/protect-plugin.ts";

type W = Record<string, unknown> | null;
const WHOS: Record<string, () => W> = {
  agent: () => ({ agent: "tech", pluginTeam: false, routineOrigin: false }),
  team: () => ({ agent: "lead", pluginTeam: true, routineOrigin: false }),
  routine: () => ({ agent: null, pluginTeam: false, routineOrigin: true }),
  unknown: () => null,
  crash: () => {
    throw new Error("bb down");
  },
};
const H = "/u-mcpdestroy";
const env = { BB_THREAD_ID: "thr_me1234" };
const hook = (tool_name: string, who: () => W) =>
  runHook(
    JSON.stringify({ tool_name, tool_input: {}, cwd: `${H}/work` }),
    env,
    H,
    "/nonexistent/protect-plugin.conf",
    who as never,
  );

const SERVERS = ["claude_ai_Gmail", "fastmail", "imap-mail", "outlook", "protonmail", "my-notes"];
const TOOLS = [
  "expunge",
  "messages_expunge",
  "empty_trash",
  "emptyTrash",
  "messages.delete",
  "permanent_delete",
  "permanentlyDeleteFile",
  "delete_permanently",
];

test("an MCP permanent delete is a plain deny on every server, in every kind of agent work", () => {
  for (const s of SERVERS)
    for (const t of TOOLS)
      for (const [name, who] of Object.entries(WHOS)) {
        const tool = `mcp__${s}__${t}`;
        const r = hook(tool, who);
        const label = `${name} ${tool}`;
        expect([label, r.code, r.out]).toEqual([label, 2, undefined]);
        expect(r.err).toBe(`Denied by protect-plugin: ${MCP_DESTROY_DENY} (${tool}).`);
        expect([label, /\bask\b|own yes|confirm|save a draft/i.test(r.err ?? "")]).toEqual([
          label,
          false,
        ]);
      }
});

test("recoverable trash, the user's own threads and a destroy grant in the task still pass", () => {
  for (const [name, who] of Object.entries(WHOS))
    for (const tool of ["mcp__claude_ai_Gmail__trash_message", "mcp__drive__trash_file"])
      expect([name, tool, hook(tool, who).code]).toEqual([name, tool, 0]);
  const user = () => ({ agent: null, pluginTeam: false, routineOrigin: false });
  const granted = () => ({
    agent: "tech",
    pluginTeam: false,
    routineOrigin: false,
    grants: ["destroy"],
  });
  for (const who of [user, granted]) {
    const r = hook("mcp__fastmail__messages.delete", who);
    expect(r.code).toBe(0);
    if (r.out) expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe("allow");
  }
});

test("the hook's source has no decision but allow (it passes or exits 2, never asks)", () => {
  const root = join(import.meta.dir, "..");
  for (const f of ["scripts/protect-plugin.ts", "scripts/protect-plugin.sh"]) {
    const src = readFileSync(join(root, f), "utf8");
    const decisions = [...src.matchAll(/permissionDecision["']?\s*:\s*["']?([A-Za-z]+)/g)].map(
      (m) => m[1],
    );
    for (const d of decisions) expect([f, d]).toEqual([f, "allow"]);
    if (f.endsWith(".ts")) expect(decisions.length).toBeGreaterThan(0);
    // ("ask" also names `bb agents ask`, a command; only a decision value counts here.)
    expect([f, /(decision|behavior)["']?\s*[:=]\s*["']ask/i.test(src)]).toEqual([f, false]);
  }
});
