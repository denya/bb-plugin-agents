// AGT-344: a folder chip outside the workspace (an iCloud folder) did nothing on
// click. The plugin marks folder records when the chat is read and opens a folder
// in Finder on its own host; the path comes from the stored entry, nothing runs.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { forgetFolderKinds, openArgs, openFolder, withFolderMarks } from "./folders.ts";
import type { PublicEntry } from "./types.ts";

async function world() {
  forgetFolderKinds();
  const root = mkdtempSync(join(tmpdir(), "agt344-"));
  const dir = join(root, "Case folder");
  mkdirSync(dir);
  const app = join(root, "Tool.app");
  mkdirSync(app);
  const pdf = join(root, "a.pdf");
  writeFileSync(pdf, "x");
  const { rt, store } = await fakeRuntime({});
  rt.primaryHostId = "host_1";
  const host = (path: string, hostId = "host_1") => ({
    label: path.split("/").at(-1) as string,
    target: { kind: "host" as const, hostId, path },
  });
  const e = (await store.append("s", {
    kind: "task",
    ref: "t_aaaaaa",
    event: "result",
    text: "Done",
    files: [host(dir), host(pdf), host(app), host(join(root, "gone")), host(dir, "host_2")],
  } as never)) as PublicEntry;
  return { rt, store, e, dir, pdf, app };
}

test("folder records are marked when the chat is read; files, gone paths and other hosts are not", async () => {
  const { rt, e } = await world();
  const [marked] = withFolderMarks(rt, [e]);
  const files = (marked as { files: Array<{ dir?: true }> }).files;
  expect(files.map((f) => f.dir ?? null)).toEqual([true, null, true, null, null]);
  // The stored entry itself is not changed.
  expect((e as { files: Array<{ dir?: true }> }).files[0]?.dir).toBeUndefined();
});

test("a folder chip opens in Finder; a package is only revealed; nothing else runs", async () => {
  const { rt, e, dir, pdf, app } = await world();
  const calls: string[][] = [];
  const exec = async (file: string, args: string[]) => {
    calls.push([file, ...args]);
  };
  const go = (path: string, platform = "darwin") =>
    openFolder(rt, { slug: "s", entry: e.id, path }, { exec, platform });
  expect(await go(dir)).toEqual({ opened: true });
  expect(calls[0]).toEqual(["/usr/bin/open", "-a", "Finder", dir]);
  expect(openArgs(app)).toEqual(["-R", app]);
  // A file, a path not in the message, another OS: refused, nothing runs.
  expect((await go(pdf)).opened).toBe(false);
  expect((await go("/Applications/Calculator.app")).why).toContain("no such folder");
  expect((await go(dir, "linux")).opened).toBe(false);
  expect(calls).toHaveLength(1);
  // A folder on another host.
  rt.primaryHostId = "host_2";
  expect((await go(dir)).opened).toBe(true);
  rt.primaryHostId = "host_9";
  expect((await go(dir)).why).toContain("another computer");
});
