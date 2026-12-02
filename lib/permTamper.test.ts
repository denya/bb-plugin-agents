// Security's verdict on a8384db6 (high 4): permission changes on the hook's folder are tamper.
import { expect, test } from "bun:test";
import { decide } from "../scripts/protect-plugin.ts";

const H = "/u";
const conf = {
  home: H,
  repo: `${H}/code/x`,
  project: "p",
  agentsRoot: `${H}/.bb/agents`,
  worktrees: [],
};
const sh = (command: string) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd: `${H}/work` } as never,
    conf as never,
    () => ({ agent: "t", pluginTeam: false, routineOrigin: false }) as never,
    { projectId: "x" },
  );

test("chmod, chflags, setfacl and chown on the hook's folder or above are tamper; elsewhere they pass", () => {
  for (const c of [
    "chmod 000 ~/.claude/hooks",
    "chmod -R 000 ~/.claude",
    "setfacl -m u:x:--- ~/.claude/hooks",
    "chflags -R uchg ~/.claude",
    "chown -R nobody ~/.bb/agents/lead",
  ])
    expect(sh(c)).toContain("protect hook");
  for (const c of ["chmod +x scripts/run.sh", "chmod 600 ~/.ssh-like/key", "chmod -R u+w ./build"])
    expect(sh(c)).toBeNull();
});
