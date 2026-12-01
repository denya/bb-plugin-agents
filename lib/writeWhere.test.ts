import { expect, test } from "bun:test";
import { renderBindings } from "./seed.ts";
import { needsCodeProvider, writePathRefusal } from "./tasks.ts";

test("where: write only for a folder bound with write access", () => {
  const bindings = [
    { path: "/repo/a", note: "", write: true },
    { path: "/repo/b", note: "" },
  ];
  expect(writePathRefusal(bindings, "/repo/a")).toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/")).toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/../b")).not.toBeNull();
  expect(writePathRefusal(bindings, "/repo/b")).not.toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/sub")).not.toBeNull();
});

test("write work needs a coding provider; the front desk sees writable folders", () => {
  expect(needsCodeProvider({ kind: "text", where: { mode: "write", path: "/repo/a" } })).toBe(true);
  expect(needsCodeProvider({ kind: "judge", where: { mode: "write", path: "/repo/a" } })).toBe(
    false,
  );
  const text = renderBindings([{ path: "/repo/a", note: "src", write: true }], () => null);
  expect(text).toContain('where {mode: "write", path: "/repo/a"}');
});

// B-200 (Security's audit H5): the write path is refused before a known
// matter's follow-up or successor can start.
test("B-200: a matter's follow-up with an unbound write path is refused before anything runs", async () => {
  const { fakeRuntime, userTurn } = await import("./fakes.ts");
  const { startTask } = await import("./tasks.ts");
  const sends: unknown[] = [];
  const { rt, store } = await fakeRuntime({ send: async (a: unknown) => sends.push(a) });
  store.require("s").tasks.tasks.push({
    ref: "t_matt01",
    title: "Repo work",
    state: "done",
    threadId: "thr_m",
    revision: 1,
    where: { mode: "write", path: "/repo/a" },
    matter: { key: "repo work", title: "Repo work", uses: 1, lastUseAt: new Date().toISOString() },
  } as never);
  await userTurn(store, "s", "go on");
  await expect(
    startTask(rt, "s", {
      title: "Repo work",
      brief: "more",
      kind: "code",
      matter: "Repo work",
      where: { mode: "write", path: "/etc" },
    } as never),
  ).rejects.toThrow("where: write needs a folder bound");
  expect(sends).toEqual([]);
});
