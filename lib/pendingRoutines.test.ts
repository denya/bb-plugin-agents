// B-171 step 2: routines never turned on, all agents, one click.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { addRoutine, changeRoutine } from "./routines.ts";
import { pendingApprovals, turnOnMany } from "./routines-view.ts";
import { newAgentJson } from "./store.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");

test("11 imported routines over 6 agents: one call turns on what fits; the rest stays off with the reason", async () => {
  const { rt } = await fakeRuntime({});
  const slugs = ["s", "a1", "a2", "a3", "a4", "a5"];
  for (const s of slugs.slice(1))
    await rt.store.create(newAgentJson({ slug: s, name: s.toUpperCase() }), "");
  for (let i = 0; i < 11; i++) {
    const slug = slugs[i % slugs.length] as string;
    await addRoutine(
      rt,
      slug,
      {
        title: `Check ${i}`,
        label: "every day at 9:10",
        brief: "Check the inbox.",
        when: { type: "cron", cron: "10 9 * * *", timezone: "Europe/Madrid" },
      },
      NOW,
    );
  }
  const pending = pendingApprovals(rt);
  expect(pending).toHaveLength(11);
  expect(pending.every((p) => !p.frequent)).toBe(true);
  // One planned run a day per agent: each agent's second routine does not fit.
  rt.settings = { ...rt.settings, routineRunsPerAgentDay: 1 };
  const results = await turnOnMany(rt, pending, NOW);
  expect(results.filter((r) => r.ok)).toHaveLength(6);
  const off = results.filter((r) => !r.ok);
  expect(off).toHaveLength(5);
  for (const r of off) expect(r.text).toContain("routineRunsPerAgentDay");
  expect(pendingApprovals(rt)).toHaveLength(5);
  // ~2.5 s on a Mac, 5.5 s on the macOS CI runner (03.12): room for a slower machine.
}, 30_000);

test("from a chat turn a never-approved routine still cannot be turned on", async () => {
  const { rt } = await fakeRuntime({});
  const out = await addRoutine(
    rt,
    "s",
    {
      title: "X",
      label: "daily",
      brief: "x",
      when: { type: "cron", cron: "10 9 * * *", timezone: "Europe/Madrid" },
    },
    NOW,
  );
  if (!("id" in out)) throw new Error("expected an id");
  await expect(
    rt.store.run("s", () =>
      changeRoutine(rt, "s", { id: out.id, action: "resume", by: "chat" }, NOW),
    ),
  ).rejects.toThrow("never been turned on");
});
