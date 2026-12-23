// AGT-561 (D-132): the page images of an independent check.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachedPages,
  checkPages,
  dropCopies,
  loadPages,
  MAX_PAGE_BYTES,
  pagesOpened,
  stepInput,
} from "./checkPages.ts";
import { fakeRuntime } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import { usedTool } from "./verify.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "case-files-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (text: string) => Buffer.concat([PNG, Buffer.from(text)]);

test("the fingerprint: text alone as before, with pages the vector the ingest script shares", () => {
  expect(stepInput("plain")).toBe(sha256("plain"));
  expect(stepInput("plain", [])).toBe(sha256("plain"));
  const files = [{ sha256: "a".repeat(64) }, { sha256: "b".repeat(64) }];
  expect(stepInput('Имя: "Нуньес" \\ Muñoz\nстр. 2', files)).toBe(VECTOR);
  expect(stepInput('Имя: "Нуньес" \\ Muñoz\nстр. 2', [...files].reverse())).not.toBe(VECTOR);
});
const VECTOR = "bbeab66240e2b6f82b5ad24e8401a6f32fe412433ba8aabfbc7b8583185ca7b1";

test("registration: own folders, real images, the right hash, the limits; each refusal says which", async () => {
  const { rt } = await fakeRuntime({ get: async () => ({ environmentId: "env" }) });
  const work = join(home, "work");
  mkdirSync(work);
  mkdirSync(join(home, "other"));
  Object.assign(rt.sdk, { environments: { get: async () => ({ path: work }) } });
  const put = (name: string, bytes: Buffer, dir = work) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return { path, sha256: sha256(bytes) };
  };
  const check = (files: { path: string; sha256: string }[]) =>
    checkPages(rt, "thr_w", files, { home });
  const ok = put("a.png", png("a"));
  expect(await check([ok])).toEqual([ok]);
  const foreign = put("b.png", png("b"), join(home, "other"));
  await expect(check([foreign])).rejects.toThrow("workspace or thread storage");
  symlinkSync(foreign.path, join(work, "link.png"));
  await expect(check([{ ...foreign, path: join(work, "link.png") }])).rejects.toThrow("workspace");
  await expect(check([put("fake.png", Buffer.from("text"))])).rejects.toThrow("Not a PNG");
  await expect(check([{ ...ok, sha256: "0".repeat(64) }])).rejects.toThrow("does not match");
  await expect(check(Array.from({ length: 21 }, () => ok))).rejects.toThrow("at most 20");
  const big = put("big.png", Buffer.concat([PNG, Buffer.alloc(MAX_PAGE_BYTES)]));
  await expect(check([big])).rejects.toThrow("larger than 5120 KB");
  const large = put("large.png", Buffer.concat([PNG, Buffer.alloc(MAX_PAGE_BYTES - 8)]));
  await expect(check(Array.from({ length: 9 }, () => large))).rejects.toThrow("40 MB");
  // Before the run: the registered bytes or nothing.
  expect((await loadPages([ok]))?.[0]).toMatchObject({ ext: "png" });
  writeFileSync(ok.path, png("changed"));
  expect(await loadPages([ok])).toBeNull();
  rmSync(ok.path);
  symlinkSync(foreign.path, ok.path);
  expect(await loadPages([{ ...foreign, path: ok.path }])).toBeNull();
});

test("a check may open its own copies of the pages and nothing else", () => {
  const dir = join(home, ".bb", "thread-storage", "thr_v", "Attachments");
  mkdirSync(dir, { recursive: true });
  for (const n of ["p1.png", "p2.png", "other.png"]) writeFileSync(join(dir, n), png(n));
  const request = {
    seq: 1,
    type: "client/turn/requested",
    data: {
      input: [
        { type: "text", text: "check" },
        { type: "localImage", path: "p1.png" },
        { type: "localImage", path: "p2.png" },
        { type: "localImage", path: "../../secret.png" },
      ],
    },
  };
  const item = (data: object, type = "item/completed") => ({ seq: 2, type, data: { item: data } });
  const rows = (...items: object[]) => [request, ...items.map((i) => item(i))] as never;
  const pages = attachedPages(rows(), "thr_v", home);
  expect([...pages]).toEqual([join(dir, "p1.png"), join(dir, "p2.png")]);
  const view = (name: string) => ({ type: "imageView", path: join(dir, name) });
  const all = rows(view("p1.png"), view("p1.png"), view("p2.png"));
  expect(usedTool(all, pages)).toBeNull();
  expect(pagesOpened(all, pages)).toBe(2);
  expect(pagesOpened(rows(view("p1.png")), pages)).toBe(1);
  // Without pages the ban is whole, as before.
  expect(usedTool(all)).toBe("imageView");
  // A read that brought no image is allowed but is not a page read.
  const read = { type: "fileRead", path: join(dir, "p1.png"), status: "failed" };
  expect(usedTool(rows(read), pages)).toBeNull();
  expect(pagesOpened(rows(read), pages)).toBe(0);
  symlinkSync(join(dir, "other.png"), join(dir, "p3.png"));
  const linked = new Set([...pages, join(dir, "p3.png")]);
  for (const bad of [
    view("other.png"),
    view("p3.png"),
    { type: "imageView", path: `${dir}/../Attachments/p1.png` },
    { type: "imageView" },
    { type: "fileRead", path: join(dir, "p1.png"), cmd: "cat p1.png" },
    { type: "fileRead", path: "/etc/hosts" },
    { type: "commandExecution", command: "ls" },
    { type: "fileChange", path: join(dir, "p1.png") },
  ])
    expect(usedTool(rows(view("p1.png"), bad), linked)).toBe(bad.type);
});

test("after the check its copies are removed, and only those", async () => {
  const upload = join(home, ".bb", "attachments", "proj");
  const thread = join(home, ".bb", "thread-storage", "thr_c", "Attachments");
  for (const dir of [upload, thread]) {
    mkdirSync(dir, { recursive: true });
    for (const n of ["page-1-17-ab.png", "mine.png"]) writeFileSync(join(dir, n), png(n));
  }
  await dropCopies(["page-1-17-ab.png", "mine.png", "../proj/mine.png"], "proj", "thr_c", home);
  expect([readdirSync(upload), readdirSync(thread)]).toEqual([["mine.png"], ["mine.png"]]);
});

test("the pages are sent as attachments, and a stray read stops the check", async () => {
  const { runPrompt } = await import("./verify.ts");
  const { homedir } = await import("node:os");
  const one = async (stray: boolean) => {
    let input: { type: string; path?: string }[] = [];
    const uploaded: string[] = [];
    const stopped: string[] = [];
    const { rt } = await fakeRuntime({
      spawn: async (a: { input: typeof input }) => {
        input = a.input;
        return { id: "thr_v" };
      },
      stop: async () => {
        stopped.push("thr_v");
      },
      archive: async () => ({}),
    });
    Object.assign(rt, { personalProjectId: "proj_personal", primaryHostId: "host_1" });
    rt.ensureContext = async () => undefined;
    Object.assign(rt.sdk, {
      providers: {
        list: async () => [
          { id: "codex", available: true, capabilities: { permissionModes: ["accept-edits"] } },
        ],
        models: async () => ({ models: [] }),
      },
      projects: {
        attachments: {
          upload: async ({ filename }: { filename: string }) => {
            uploaded.push(filename);
            return { type: "localImage", path: `copy-${filename}` };
          },
        },
      },
    });
    const scope = { kind: "turn", turnId: "t" };
    Object.assign(rt, {
      listEvents: async () => [
        { seq: 1, type: "client/turn/requested", data: { input } },
        { seq: 2, scope, type: "turn/started" },
        ...(stray
          ? [
              {
                seq: 3,
                scope,
                type: "item/completed",
                data: { item: { type: "fileRead", path: join(homedir(), "x.txt") } },
              },
            ]
          : []),
        {
          seq: 4,
          scope,
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "{}" } },
        },
        { seq: 5, scope, type: "turn/completed", data: { status: "completed" } },
      ],
    });
    const out = await runPrompt(rt, "check", "t", {
      provider: "codex",
      model: "m",
      reasoning: "",
      ticket: "k",
      pages: [{ bytes: png("a"), ext: "png" }],
      timeoutSec: 5,
    });
    // Neutral names: the caller's file names may hold a client's.
    expect(uploaded).toEqual(["page-1.png"]);
    expect(input[1]).toMatchObject({ type: "localImage", path: "copy-page-1.png" });
    if (stray) {
      expect(out).toMatchObject({ tool: "fileRead" });
      expect(stopped).toEqual(["thr_v"]);
    } else expect(out).toMatchObject({ text: "{}", executor: "thr_v", opened: 0 });
  };
  await Promise.all([one(false), one(true)]);
});
