import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { MINUTE } from "./routine-time.ts";
import { routineDo, saveRoutine, sweepRoutines, type When } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import { newAgentJson, Store } from "./store.ts";

const DUE = Date.parse("2026-12-01T10:00:00Z");
const RETRY = 5 * MINUTE;
const DOWN = "The browser VM is unavailable.";
const once: When = { type: "once", inMinutes: 60 };
beforeEach(() => setSystemTime(new Date(DUE - 60 * MINUTE)));
afterEach(() => setSystemTime());

async function fixture() {
  const events: string[] = [];
  const vm = {
    installed: true,
    modern: true,
    online: true,
    boot: async () => false,
  };
  const f = await fakeRuntime(
    {
      spawn: async () => {
        events.push("spawn");
        return { id: `thr_w${events.length}` };
      },
    },
    {
      plugins: {
        callRpc: async ({
          pluginId,
          method,
          input,
        }: {
          pluginId: string;
          method: string;
          input: unknown;
        }) => {
          if (pluginId !== "vm") return { ok: true };
          events.push(method);
          if (!vm.installed) throw new Error("no plugin");
          if (method === "integration_info")
            return { api: 1, configured: true, reachable: vm.online };
          if (method === "owner_ensure_machine" && vm.modern && input === null) {
            vm.online ||= await vm.boot();
            return { configured: true, reachable: vm.online };
          }
          if (method === "owner_ensure_place" && vm.online)
            return { place: "p", created: false, screenPath: "/p" };
          if (method === "owner_prebind" || method === "owner_bind_thread") return { place: "p" };
          throw new Error("unsupported operation");
        },
      },
    },
  );
  const kv = new Map<string, unknown>();
  Object.assign(f.rt.bb, {
    storage: {
      kv: {
        get: async (key: string) => kv.get(key),
        set: async (key: string, value: unknown) => {
          kv.set(key, value);
        },
        delete: async (key: string) => kv.delete(key),
      },
    },
  });
  let rt = f.rt;
  async function add(slug = "s", computer = true, when: When = once) {
    if (!rt.store.get(slug)) await rt.store.create(newAgentJson({ slug, name: slug }), "");
    await userTurn(rt.store, slug);
    const saved = await saveRoutine(
      rt,
      slug,
      {
        title: `Check ${slug} ${rt.store.require(slug).routines.routines.length}`,
        label: "Check",
        brief: "Check for changes.",
        when,
        computer,
        confirmed: true,
      },
      DUE - 60 * MINUTE,
    );
    if (!("id" in saved)) throw new Error("expected a live routine");
    return saved.id;
  }
  return {
    add,
    vm,
    events,
    get rt() {
      return rt;
    },
    file: (slug = "s") => rt.store.require(slug).routines,
    notices: () =>
      rt.store.slugs().flatMap((slug) => rt.store.view(slug).filter((e) => e.kind === "notice")),
    async tick(at = DUE) {
      setSystemTime(new Date(at));
      await sweepRoutines(rt, at);
    },
    async reload() {
      rt.dispose();
      const store = new Store(f.root);
      await store.loadAll();
      rt = new Runtime(rt.bb, store, rt.roles, rt.settings);
      rt.personalProjectId = "proj_personal";
      rt.primaryHostId = "host_1";
    },
  };
}

test("[S3] keep: ordinary work starts with no VM calls even without the plugin", async () => {
  const f = await fixture();
  f.vm.installed = false;
  await f.add("s", false);
  await f.tick();
  expect(f.events).toEqual(["spawn"]);
  expect(f.notices()).toEqual([]);
});

test("[S3] keep: saving only checks availability and a reachable older VM still works", async () => {
  const f = await fixture();
  f.vm.modern = false;
  await f.add();
  expect(f.events).toEqual(["integration_info"]);
  await f.tick();
  expect(f.file().runs.at(-1)?.status).toBe("running");
  expect(f.events).not.toContain("machine_start");
  expect(f.notices()).toEqual([]);
});

test("[S3] red: a cold clock run waits for the broker before binding and starting once", async () => {
  const f = await fixture();
  await f.add();
  f.events.length = 0;
  f.vm.online = false;
  const waiting = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<boolean>();
  f.vm.boot = () => {
    waiting.resolve();
    return ready.promise;
  };
  const tick = f.tick();
  await Promise.race([waiting.promise, tick]);
  const before = [...f.events];
  ready.resolve(true);
  await tick;
  await f.tick();
  expect(before).toEqual(["owner_ensure_machine"]);
  expect(f.events).toEqual([
    "owner_ensure_machine",
    "owner_ensure_place",
    "owner_prebind",
    "spawn",
    "owner_bind_thread",
  ]);
  expect(f.file().runs).toHaveLength(1);
  expect(f.file().charges).toHaveLength(1);
  expect(f.notices()).toEqual([]);
});

test("[S3] red: Run now can bring up the browser through the plugin too", async () => {
  const f = await fixture();
  const id = await f.add();
  f.vm.online = false;
  f.vm.boot = async () => true;
  expect(await routineDo(f.rt, "s", { id, action: "run" }, DUE)).toEqual({ state: "started" });
  expect(f.events).toContain("owner_ensure_machine");
  expect(f.events).not.toContain("machine_start");
});

for (const mode of ["missing", "older"] as const) {
  test(`[S3] red: ${mode} VM keeps its failed start and adds one quiet notice`, async () => {
    const f = await fixture();
    await f.add();
    await f.add("b");
    f.vm.installed = mode !== "missing";
    f.vm.modern = false;
    f.vm.online = false;
    await f.tick();
    for (const slug of ["s", "b"]) {
      expect(f.file(slug).runs.at(-1)).toMatchObject({
        status: "failed",
        note: expect.stringContaining(mode === "missing" ? "not installed" : "not reachable"),
      });
    }
    expect(f.events).not.toContain("machine_start");
    expect(f.events).not.toContain("spawn");
    expect(f.notices()).toEqual([expect.objectContaining({ level: "info", text: DOWN })]);
  });
}

test("[S4] red: a one-shot survives outage and reload, retries on time with its original slot, then expires", async () => {
  const f = await fixture();
  await f.add();
  f.vm.online = false;
  await f.tick();
  await f.reload();
  expect(f.file().charges).toHaveLength(0);
  expect(f.file().routines[0]).toMatchObject({ paused: null, failures: 0, lastStartAt: null });
  f.vm.online = true;
  f.events.length = 0;
  await f.tick(DUE + RETRY - 1);
  expect(f.events).toEqual([]);
  await f.tick(DUE + RETRY);
  await f.tick(DUE + 2 * RETRY);
  expect(f.file().runs).toEqual([
    expect.objectContaining({ status: "running", scheduledFor: new Date(DUE).toISOString() }),
  ]);
  expect(f.file().routines[0]?.paused).toBe("expired");
  expect(f.file().charges).toHaveLength(1);
  expect(f.events.filter((e) => e === "spawn")).toHaveLength(1);
});

test("[S4] red: one outage across agents and restarts, no pause or red alert, recovery rearms the notice", async () => {
  const f = await fixture();
  await f.add();
  await f.add("b");
  await f.add("c", true, { type: "once", inMinutes: 120 });
  f.vm.online = false;
  await f.tick();
  await f.reload();
  await f.tick(DUE + RETRY);
  await f.tick(DUE + 2 * RETRY);
  expect(f.notices()).toEqual([expect.objectContaining({ level: "info", text: DOWN })]);
  expect(f.events.filter((e) => e === "owner_ensure_machine")).toHaveLength(3);
  for (const slug of ["s", "b"]) {
    expect(f.file(slug).routines[0]).toMatchObject({ paused: null, failures: 0 });
    expect(f.file(slug).runs).toHaveLength(0);
  }
  f.vm.online = true;
  await f.tick(DUE + 3 * RETRY);
  expect(f.events.filter((e) => e === "spawn")).toHaveLength(2);
  f.vm.online = false;
  await f.tick(DUE + 60 * MINUTE);
  expect(f.notices().map((e) => e.text)).toEqual([DOWN, DOWN]);
});

test("[S4] red: a waiting browser slot leaves the same agent's next ordinary slot free", async () => {
  const f = await fixture();
  await f.add();
  await f.add("s", false, { type: "once", inMinutes: 61 });
  f.vm.online = false;
  await f.tick();
  f.events.length = 0;
  await f.tick(DUE + MINUTE);
  expect(f.events).toEqual(["spawn"]);
  expect(f.file().charges).toHaveLength(1);
  expect(f.file().runs.map((r) => r.status)).toEqual(["running"]);
});

test("[S4] red: pausing while offline cancels the pending retry", async () => {
  const f = await fixture();
  const id = await f.add();
  f.vm.online = false;
  await f.tick();
  await routineDo(f.rt, "s", { id, action: "pause" }, DUE + MINUTE);
  f.vm.online = true;
  f.events.length = 0;
  await f.tick(DUE + RETRY);
  expect(f.events).toEqual([]);
  expect(f.file().runs).toHaveLength(0);
});

test("[S4] red: after several missed periods only the latest eligible slot runs, with no drift", async () => {
  const f = await fixture();
  await f.add("s", true, { type: "interval", everyMinutes: 60 });
  f.vm.online = false;
  await f.tick();
  f.vm.online = true;
  await f.tick(DUE + 125 * MINUTE);
  expect(f.file().runs.map((r) => r.scheduledFor)).toEqual([
    new Date(DUE + 120 * MINUTE).toISOString(),
  ]);
  expect(f.file().routines[0]?.nextRunAt).toBe(new Date(DUE + 180 * MINUTE).toISOString());
  expect(f.file().charges).toHaveLength(1);
});

test("[S3] keep: two healthy browser runs still start after a reload", async () => {
  const f = await fixture();
  await f.add();
  await f.add("b");
  await f.reload();
  await f.tick();
  expect(f.events.filter((e) => e === "spawn")).toHaveLength(2);
  expect(f.notices()).toEqual([]);
});

test("[S4] red: a stale one-shot is marked missed without another wake or alert", async () => {
  const f = await fixture();
  await f.add();
  f.vm.online = false;
  await f.tick();
  f.events.length = 0;
  await f.tick(DUE + 24 * 60 * MINUTE + MINUTE);
  expect(f.events).toEqual([]);
  expect(f.file().runs.map((r) => r.status)).toEqual(["missed"]);
  expect(f.file().routines[0]?.paused).toBe("expired");
  expect(f.notices().map((e) => e.text)).toEqual([DOWN]);
});
