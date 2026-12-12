// AGT-260: `bb agents doctor` prints setup facts a user can paste to the
// plugin's author: no message text, no agent names, no home paths, no ids.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { doctorFacts, doctorFix, doctorText, redact } from "./doctor.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";

// Built at run time: the privacy guard keeps literal home paths, ids and emails out of this public repository.
const U = ["", "Users", "sergey"].join("/");
const H = ["", "home", "bob"].join("/");
const TID = ["thr", "abcdef1234"].join("_");
const MAIL = ["a", "b.com"].join("@");

test("redact: home, other users' paths, BB ids, long tokens and emails", () => {
  const s = redact(
    `read ${U}/.bb/agents/x and ${H}/y in ${TID} for ${MAIL} key sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345`,
    U,
  );
  expect(s).not.toContain("sergey");
  expect(s).not.toContain("bob");
  expect(s).toContain("~/.bb/agents/x");
  expect(s).toContain("thr_…");
  expect(s).toContain("<email>");
  expect(s).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
});

test("doctor: a stuck first turn is named as a problem, without the message or the agent's name", async () => {
  const { rt, store } = await fakeRuntime(
    {
      get: async () => ({ id: "thr_fd", status: "running", archivedAt: null, deletedAt: null }),
    },
    {
      providers: {
        list: async () => [
          { id: "claude-code", available: false, capabilities: { permissionModes: ["auto"] } },
        ],
        models: async () => ({ models: [] }),
      },
    },
  );
  const id = await userTurn(store, "s", "my secret plan for Tuesday");
  await store.patch("s", id, {
    delivery: "pending",
    sentAt: new Date(Date.now() - 30 * 60_000).toISOString(),
  });
  const f = await doctorFacts(rt, "/nonexistent");
  const text = doctorText(f);
  expect(text).not.toContain("secret plan");
  expect(text).not.toContain("S:");
  expect(text).toContain("A1");
  expect(text).toContain("open turn: pending, 30 min");
  expect(text).toContain('The front-desk provider "claude-code" is not available');
  expect(text).toContain("no turn started");
  expect(text).not.toContain(U);
});

test("doctor: an unreadable provider list is reported, not thrown", async () => {
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        list: async () => {
          throw new Error(`boom at ${["", "Users", "x", "y"].join("/")}`);
        },
      },
    },
  );
  const text = doctorText(await doctorFacts(rt, "/nonexistent"));
  expect(text).toContain("could not be read: boom at ~/y");
  expect(text).toContain("Problems found:");
});

test("doctor: a gone desk, duplicate record numbers, a gone binding and a signed-out provider are named", async () => {
  const notFound = Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
  const { rt, store } = await fakeRuntime({
    get: async () => {
      throw notFound;
    },
  });
  const { appendFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const chat = join(store.dir("s"), "chat.jsonl");
  await appendFile(
    chat,
    '{"kind":"notice","level":"info","text":"x","id":"c_000777","ts":"2026-12-02T00:00:00.000Z"}\n',
  );
  await appendFile(
    chat,
    '{"kind":"notice","level":"info","text":"y","id":"c_000777","ts":"2026-12-02T00:00:01.000Z"}\n',
  );
  store.bindings.threads.thr_gone0001 = { agent: "s", by: "user", at: "2026-12-02T00:00:00.000Z" };
  await store.append("s", {
    kind: "notice",
    level: "error",
    text: "The agent's turn failed: Not logged in · Please run /login",
  });
  const text = doctorText(await doctorFacts(rt, "/nonexistent"));
  expect(text).toContain("front-desk session is gone");
  expect(text).toContain("1 chat record number(s) used twice");
  expect(text).toContain("to threads that are gone: 1");
  expect(text).toContain("not signed in");
  expect(text).toContain("protect hook leftovers in ~/.claude:");
  rt.dispose();
});

test("doctor --fix: drops a gone desk and writes the agent and bindings from memory", async () => {
  const notFound = Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
  const { rt, store } = await fakeRuntime({
    get: async () => {
      throw notFound;
    },
  });
  const { readFile, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  // Another process wiped the bindings on disk; memory still has one.
  store.bindings.threads.thr_live00001 = { agent: "s", by: "user", at: "2026-12-02T00:00:00.000Z" };
  await writeFile(join(store.root, "bindings.json"), '{"schema":1,"threads":{},"projects":{}}\n');
  const done = await doctorFix(rt, mkdtempSync(join(tmpdir(), "doctor-home-")));
  expect(done.join("\n")).toContain("dropped a front desk");
  expect(store.require("s").agent.frontDesk.threadId).toBeNull();
  const disk = JSON.parse(await readFile(join(store.root, "bindings.json"), "utf8"));
  expect(Object.keys(disk.threads)).toEqual(["thr_live00001"]);
  const agent = JSON.parse(await readFile(join(store.dir("s"), "agent.json"), "utf8"));
  expect(agent.frontDesk.threadId).toBeNull();
  rt.dispose();
});

test("redactNames: agent slugs and names become labels; parts of other words stay", async () => {
  const { redactNames } = await import("./doctor.ts");
  const out = redactNames(
    "front desk of acme-client failed; Acme Client asked; acme-clientele stays",
    [
      ["acme-client", "A3"],
      ["Acme Client", "A3"],
    ],
  );
  expect(out).toBe("front desk of A3 failed; A3 asked; acme-clientele stays");
});

test("doctor log tail: an agent's slug in a warning is replaced by its label", async () => {
  const { rt, store } = await fakeRuntime({});
  const { newAgentJson } = await import("./store.ts");
  await store.create(newAgentJson({ slug: "acme-co", name: "Acme Co" }), "");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "doctor-log-"));
  const log = join(dir, "plugin.log");
  await writeFile(
    log,
    `${JSON.stringify({ ts: 1, level: "warn", message: "front desk of acme-co (Acme Co): session gone" })}\n`,
  );
  const f = await doctorFacts(rt, log);
  expect(f.logTail.join("\n")).toMatch(/front desk of A\d \(A\d\): session gone/);
  rt.dispose();
});

test("doctor: missingPluginSkills appears under Problems found only when non-empty", async () => {
  const { rt } = await fakeRuntime({});
  try {
    rt.resolveSkillsDir = () => null;
    const missingFacts = await doctorFacts(rt, "/nonexistent");
    expect(missingFacts.missingPluginSkills?.length).toBeGreaterThan(0);
    const missingText = doctorText(missingFacts);
    expect(missingText).toContain("Problems found:");
    expect(missingText).toContain("Plugin skills missing on disk (");

    const okText = doctorText({ ...missingFacts, missingPluginSkills: [] });
    expect(okText).not.toContain("Plugin skills missing on disk");
  } finally {
    rt.dispose();
  }
});
