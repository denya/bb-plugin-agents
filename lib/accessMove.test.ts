// AGT-338 (D-031): the access file follows the agent into a new folder by a plan made
// before the spawn; an unreadable old file is never read around, replaced or deleted.
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessMove,
  accessFilePath,
  DEFAULT_ACCESS,
  entryId,
  type FileState,
  mergeAccess,
  planAccessMove,
  writeBook,
} from "./access.ts";
import { grantAccess } from "./accessGrant.ts";
import { bookOf, settleAccessFolder } from "./accessRuntime.ts";
import { doctorFacts, doctorText } from "./doctor.ts";
import { fakeRuntime, startTurn, waitFor } from "./fakes.ts";
import { startTask } from "./tasks.ts";
import type { UserEntry } from "./types.ts";

type Env = { path: string; status: string; lifecycle: { phase: string } };
const SNAP = '{\n  "permissions": {\n    "deny": ["Bash(rm:*)"]\n  }\n}\n';

async function world() {
  const envs = new Map<string, Env>();
  const threadEnv = new Map<string, string>();
  const order: string[] = [];
  let onSpawn: ((bPath: string) => void) | null = null;
  const folder = (id: string) => {
    const path = mkdtempSync(join(tmpdir(), `agt338-${id}-`));
    envs.set(id, { path, status: "ready", lifecycle: { phase: "active" } });
    return path;
  };
  let n = 0;
  const { rt } = await fakeRuntime(
    {
      spawn: async (a: Record<string, unknown>) => {
        order.push("spawn");
        n += 1;
        const id = `thr_w${n}`;
        const env = a.environment as { type: string; environmentId?: string };
        if (env.type === "reuse" && env.environmentId) threadEnv.set(id, env.environmentId);
        else {
          folder(`env_new${n}`);
          threadEnv.set(id, `env_new${n}`);
        }
        onSpawn?.(envs.get(threadEnv.get(id) as string)?.path as string);
        return { id };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: threadEnv.get(threadId) ?? null,
        projectId: "proj_personal",
        status: "active",
      }),
      update: async () => ({}),
      archive: async () => ({}),
      send: async () => ({ delivery: "sent", messageSequence: 1 }),
    },
    {
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const e = envs.get(environmentId);
          if (!e) throw new Error("gone");
          return e;
        },
      },
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 2 };
  const rec = rt.store.require("s");
  // The agent's folder A, whose environment BB no longer has.
  const a = mkdtempSync(join(tmpdir(), "agt338-A-"));
  rec.agent.accessFolder = { environmentId: "env_gone", path: a };
  const fileA = accessFilePath(a);
  mergeAccess(fileA, [{ kind: "host", value: "api.example.com" }]);
  // Every default already offered, so the sync after a move adds nothing (B stays byte-equal).
  const setSnapshot = (s: string | null, offerAll = true) => {
    const { file, book } = bookOf(rt, "s");
    book.snapshot = s;
    if (offerAll) book.offeredDefaults = DEFAULT_ACCESS.map(entryId);
    writeBook(file, book);
  };
  return {
    rt,
    rec,
    a,
    fileA,
    envs,
    order,
    folder,
    threadEnv,
    setSnapshot,
    onSpawn: (f: (bPath: string) => void) => {
      onSpawn = f;
    },
  };
}

/** Breaks A's file in one of three ways; returns a restore. */
function breakFile(file: string, how: "eacces" | "dangling" | "dir"): () => void {
  if (how === "eacces") {
    chmodSync(file, 0o000);
    return () => chmodSync(file, 0o600);
  }
  rmSync(file);
  if (how === "dangling") symlinkSync(join(file, "..", "gone.json"), file);
  else mkdirSync(file);
  return () => rmSync(file, { recursive: true, force: true });
}

async function deskSpawn(w: Awaited<ReturnType<typeof world>>) {
  w.rec.agent.frontDesk.threadId = null;
  await w.rt.chatSend("s", {
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    text: "hi",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  } as never);
  await waitFor(() => w.order.includes("spawn"));
  await waitFor(
    () =>
      bookOf(w.rt, "s").book.lastMove != null ||
      w.rec.agent.accessFolder?.environmentId !== "env_gone",
  );
}

async function desklessRun(w: Awaited<ReturnType<typeof world>>) {
  w.rec.agent.frontDesk.threadId = null;
  startTurn(w.rec.agent.frontDesk, null);
  const e = (await w.rt.store.append("s", {
    kind: "user",
    text: "go",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(w.rec.agent.frontDesk, e.id);
  await startTask(w.rt, "s", {
    title: "Read",
    brief: "Read it.",
    kind: "text",
    where: { mode: "scratch" },
  });
  await waitFor(() => w.order.includes("spawn"));
  await waitFor(() => bookOf(w.rt, "s").book.lastMove != null);
}

test("31: the pure plan for every old state, with and without a snapshot", () => {
  const states: FileState[] = [
    { status: "ok", json: {}, entries: [], text: "{}" },
    { status: "invalid", why: "not valid JSON" },
    { status: "missing" },
    { status: "unreadable", why: "EACCES" },
  ];
  const got = states.map((s) => [planAccessMove(s, "x"), planAccessMove(s, null)]);
  expect(got).toEqual([
    ["copy", "copy"],
    ["copy", "copy"],
    ["snapshot", "fresh"],
    ["snapshot", "held"],
  ] as AccessMove[][]);
});

for (const path of ["desk", "deskless"] as const)
  for (const how of ["eacces", "dangling", "dir"] as const)
    test(`${path === "desk" ? 32 : 33}: ${path}, A unreadable (${how}), snapshot present: B gets the snapshot, A untouched`, async () => {
      if (how === "eacces" && process.getuid?.() === 0) return;
      const w = await world();
      w.setSnapshot(SNAP);
      const restore = breakFile(w.fileA, how);
      const before = statSync(w.fileA, { throwIfNoEntry: false });
      try {
        await (path === "desk" ? deskSpawn(w) : desklessRun(w));
        const b = w.rec.agent.accessFolder;
        expect(b?.environmentId).not.toBe("env_gone");
        const got = readFileSync(accessFilePath(b?.path as string), "utf8");
        expect(got).toBe(SNAP);
        expect(JSON.parse(got).permissions.deny).toEqual(JSON.parse(SNAP).permissions.deny);
        const mv = bookOf(w.rt, "s").book.lastMove;
        expect(mv?.how).toBe("snapshot");
        expect(mv?.why).toBe(
          how === "eacces"
            ? "EACCES"
            : how === "dangling"
              ? "a dangling link"
              : "not a regular file",
        );
        const after = statSync(w.fileA, { throwIfNoEntry: false });
        expect(after?.mode).toBe(before?.mode);
        expect(after?.ino).toBe(before?.ino);
      } finally {
        restore();
      }
    });

test("34: A unreadable, no snapshot: held (A stays, nothing in B, the work spawns); readable again: copied and adopted", async () => {
  if (process.getuid?.() === 0) return;
  const w = await world();
  w.setSnapshot(null);
  chmodSync(w.fileA, 0o000);
  await desklessRun(w);
  expect(w.rec.agent.accessFolder?.path).toBe(w.a);
  const mv = bookOf(w.rt, "s").book.lastMove;
  expect(mv).toMatchObject({ how: "held", why: "EACCES" });
  expect(existsSync(mv?.to as string)).toBe(false);
  expect(w.rec.tasks.tasks.at(-1)?.threadId).toBeTruthy();
  chmodSync(w.fileA, 0o600);
  w.order.length = 0;
  w.rec.tasks.tasks.forEach((t) => {
    t.state = "closed";
  });
  await desklessRun(w);
  const b = w.rec.agent.accessFolder;
  expect(b?.path).not.toBe(w.a);
  // The copy keeps A's grant; the usual sync then adds the offered defaults on top.
  expect(readFileSync(accessFilePath(b?.path as string), "utf8")).toContain("api.example.com");
  expect(bookOf(w.rt, "s").book.lastMove?.how).toBe("copy");
});

test("35: A's state is read before the spawn; the new folder is settled before attachWorker", async () => {
  if (process.getuid?.() === 0) return;
  const w = await world();
  w.setSnapshot(null);
  chmodSync(w.fileA, 0o000);
  // Readable again at the spawn: a plan read after it would copy, not hold.
  w.onSpawn(() => chmodSync(w.fileA, 0o600));
  const attach = w.rt.attachWorker.bind(w.rt);
  let settledFirst = false;
  w.rt.attachWorker = (async (...args: Parameters<typeof attach>) => {
    settledFirst = bookOf(w.rt, "s").book.lastMove != null;
    return attach(...args);
  }) as typeof attach;
  await desklessRun(w);
  expect(bookOf(w.rt, "s").book.lastMove?.how).toBe("held");
  expect(settledFirst).toBe(true);
});

test("36: a grant while held is refused; A untouched; the line names A and the reason", async () => {
  if (process.getuid?.() === 0) return;
  const w = await world();
  w.setSnapshot(null);
  chmodSync(w.fileA, 0o000);
  try {
    await desklessRun(w);
    await expect(
      w.rt.store.run("s", () =>
        grantAccess(w.rt, "s", { hosts: ["cdn.example.com"], reason: "x" }, "cli"),
      ),
    ).rejects.toThrow(`The access file ${w.fileA} cannot be read (EACCES)`);
  } finally {
    chmodSync(w.fileA, 0o600);
  }
  expect(readFileSync(w.fileA, "utf8")).not.toContain("cdn.example.com");
});

test("37: doctor prints the snapshot and held lines; the log never says copied when nothing was", async () => {
  if (process.getuid?.() === 0) return;
  const logs: string[] = [];
  const w = await world();
  const info = w.rt.bb.log.info;
  const warn = w.rt.bb.log.warn;
  w.rt.bb.log.info = (m: string) => {
    logs.push(m);
  };
  w.rt.bb.log.warn = (m: string) => {
    logs.push(m);
  };
  w.setSnapshot(SNAP);
  chmodSync(w.fileA, 0o000);
  try {
    await desklessRun(w);
    const t1 = doctorText(await doctorFacts(w.rt, "/nonexistent"));
    expect(t1).toContain("access restored from the plugin's last copy; hand edits to");
    const w2 = await world();
    w2.rt.bb.log.info = w.rt.bb.log.info;
    w2.rt.bb.log.warn = w.rt.bb.log.warn;
    w2.setSnapshot(null);
    chmodSync(w2.fileA, 0o000);
    try {
      await desklessRun(w2);
      const t2 = doctorText(await doctorFacts(w2.rt, "/nonexistent"));
      expect(t2).toContain("access held (EACCES): new folders run without this file;");
      expect(t2).toContain("do not delete it; fix: make ");
      expect(t2).not.toContain("remove it");
    } finally {
      chmodSync(w2.fileA, 0o600);
    }
  } finally {
    chmodSync(w.fileA, 0o600);
    w.rt.bb.log.info = info;
    w.rt.bb.log.warn = warn;
  }
  const moves = logs.filter((l) => l.startsWith("access: s "));
  expect(moves.some((l) => l.includes("restored from snapshot") && l.includes("EACCES"))).toBe(
    true,
  );
  expect(moves.some((l) => l.includes("held:") && l.includes("not carried (EACCES)"))).toBe(true);
  expect(moves.some((l) => l.includes("file copied"))).toBe(false);
});

const B_OWN = '{\n  "permissions": {\n    "allow": []\n  }\n}\n';

test("38: A unreadable, snapshot has deny, B already has a file: held; B, snapshot and A untouched; the work spawns", async () => {
  if (process.getuid?.() === 0) return;
  const w = await world();
  w.setSnapshot(SNAP);
  chmodSync(w.fileA, 0o000);
  w.onSpawn((bPath) => {
    mkdirSync(join(bPath, ".claude"), { recursive: true });
    writeFileSync(accessFilePath(bPath), B_OWN);
  });
  try {
    await desklessRun(w);
  } finally {
    chmodSync(w.fileA, 0o600);
  }
  expect(w.rec.agent.accessFolder?.path).toBe(w.a);
  const { book } = bookOf(w.rt, "s");
  expect(book.snapshot).toBe(SNAP);
  expect(book.lastMove?.how).toBe("held");
  expect(book.lastMove?.why).toContain(`${book.lastMove?.to} has a file`);
  expect(readFileSync(book.lastMove?.to as string, "utf8")).toBe(B_OWN);
  expect(w.rec.tasks.tasks.at(-1)?.threadId).toBeTruthy();
});

for (const c of [
  { name: "B has a file, snapshot present", bFile: true, snap: true, want: "held" },
  {
    name: "A removed after the plan, snapshot present",
    bFile: false,
    snap: true,
    want: "snapshot",
  },
  { name: "A removed after the plan, no snapshot", bFile: false, snap: false, want: "held" },
] as const)
  test(`39: plan copy, the copy is refused (${c.name}): ${c.want}, never fresh`, async () => {
    const w = await world();
    w.setSnapshot(c.snap ? SNAP : null);
    w.onSpawn((bPath) => {
      if (c.bFile) {
        mkdirSync(join(bPath, ".claude"), { recursive: true });
        writeFileSync(accessFilePath(bPath), B_OWN);
      } else rmSync(w.fileA);
    });
    await desklessRun(w);
    const { book } = bookOf(w.rt, "s");
    expect(book.lastMove?.how).toBe(c.want);
    expect(book.lastMove?.why).toStartWith("copy failed: ");
    expect(book.snapshot).toBe(c.snap ? SNAP : null);
    if (c.want === "held") {
      // AGT-340: A is readable here; doctor shows the reason and never says to delete A.
      const t = doctorText(await doctorFacts(w.rt, "/nonexistent"));
      expect(t).toContain("access held (copy failed: ");
      expect(t).toContain("keeps the agent's rules, do not delete it");
      expect(t).not.toContain("remove it");
      expect(t).not.toContain("fix: make");
      expect(w.rec.agent.accessFolder?.path).toBe(w.a);
      if (c.bFile) expect(readFileSync(book.lastMove?.to as string, "utf8")).toBe(B_OWN);
      else expect(existsSync(book.lastMove?.to as string)).toBe(false);
    } else {
      expect(w.rec.agent.accessFolder?.path).not.toBe(w.a);
      expect(readFileSync(book.lastMove?.to as string, "utf8")).toBe(SNAP);
    }
  });

test("40: a move with a previous folder and no plan is held", async () => {
  const w = await world();
  w.setSnapshot(SNAP);
  const bPath = w.folder("env_b");
  w.threadEnv.set("thr_x", "env_b");
  expect(await settleAccessFolder(w.rt, "s", "thr_x", null)).toBeNull();
  const { book } = bookOf(w.rt, "s");
  expect(w.rec.agent.accessFolder?.path).toBe(w.a);
  expect(book.lastMove).toMatchObject({ how: "held", why: "no plan" });
  expect(book.snapshot).toBe(SNAP);
  expect(existsSync(accessFilePath(bPath))).toBe(false);
});

test("41: planned fresh (A ENOENT, no snapshot) still adopts B with defaults", async () => {
  const w = await world();
  w.setSnapshot(null, false);
  rmSync(w.fileA);
  await desklessRun(w);
  const b = w.rec.agent.accessFolder;
  expect(b?.path).not.toBe(w.a);
  expect(bookOf(w.rt, "s").book.lastMove?.how).toBe("fresh");
  expect(readFileSync(accessFilePath(b?.path as string), "utf8")).toContain("registry.npmjs.org");
});
