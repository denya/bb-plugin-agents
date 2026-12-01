// B-140 done test 4: a base branch is checked before the spawn.
import { expect, test } from "bun:test";
import { branchExists } from "./runtime.ts";
import { provisioningHint } from "./watchdog.ts";

const listing = (o: Partial<Parameters<typeof branchExists>[0]> = {}) => ({
  branches: [] as string[],
  remoteBranches: [] as string[],
  branchesTruncated: false,
  remoteBranchesTruncated: false,
  selectedBranch: null,
  ...o,
});

test("branchExists: local, remote, selected, missing, truncated", () => {
  expect(branchExists(listing({ branches: ["main", "release-prep"] }), "release-prep")).toBe(true);
  expect(branchExists(listing({ remoteBranches: ["origin/feat"] }), "feat")).toBe(true);
  expect(branchExists(listing({ branches: ["main"] }), "release-prep")).toBe(false);
  expect(
    branchExists(listing({ selectedBranch: { kind: "missing", name: "x" }, branches: ["x"] }), "x"),
  ).toBe(false);
  expect(branchExists(listing({ selectedBranch: { kind: "remote", name: "x" } }), "x")).toBe(true);
  expect(branchExists(listing({ branchesTruncated: true }), "x")).toBe(true);
});

test("provisioningHint: only a missing reference gets the hint", () => {
  expect(provisioningHint("fatal: invalid reference: rp", null)).toBe(
    "Base branch «rp» does not exist; use main or create it first.",
  );
  expect(provisioningHint("fatal: invalid reference: rp", "other")).toContain("«other»");
  expect(provisioningHint("environment host timed out", "rp")).toBeNull();
});

test("planWhere: a branch the project does not have is refused before the spawn", async () => {
  const { fakeRuntime } = await import("./fakes.ts");
  const { rt } = await fakeRuntime(
    {},
    {
      projects: {
        list: async () => [],
        get: async () => ({ id: "proj_x", sources: [{ hostId: "host_1", path: "/r" }] }),
        branches: async ({ selectedBranch }: { selectedBranch: string }) => ({
          branches: ["main", "release-prep"],
          remoteBranches: ["origin/main"],
          branchesTruncated: false,
          remoteBranchesTruncated: false,
          defaultBranch: "main",
          originDefaultBranch: "origin/main",
          selectedBranch: {
            name: selectedBranch,
            kind: ["main", "release-prep"].includes(selectedBranch) ? "local" : "missing",
          },
        }),
      },
      hosts: { get: async () => ({ status: "connected" }), list: async () => [] },
    },
  );
  const bad = await rt.planWhere({ mode: "edit", projectId: "proj_x", branch: "nope" });
  expect(bad).toBe(
    "Base branch «nope» does not exist in that project; leave branch out to start from main, or create the branch first.",
  );
  const ok = await rt.planWhere({ mode: "edit", projectId: "proj_x", branch: "release-prep" });
  expect(typeof ok).toBe("object");
});
