import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userTurn } from "./fakes.ts";
import { A, CARD, handoffWorld, work } from "./handoffWorld.ts";
import { sha256 } from "./ids.ts";
import { fence } from "./seed.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import * as workBrief from "./workBrief.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
// The baseline has no byte budget. Keep its non-boundary cases runnable.
const limit = "WORK_INPUT_BYTES" in workBrief ? Number(workBrief.WORK_INPUT_BYTES) : undefined;
const inline = (items: { text?: string; type: string }[]) =>
  items
    .filter((i) => i.type === "text")
    .map((i) => i.text)
    .join("\n\n");
async function setup(remote = true) {
  const w = await handoffWorld();
  const { rt, store } = w;
  const uploads = new Map<string, { prefix: string; name: string; bytes: Uint8Array }>();
  const projectId = remote ? "proj_other" : "proj_personal";
  if (remote)
    rt.planWhere = async () => ({
      projectId,
      environment: { type: "host", hostId: "remote", workspace: { type: "personal" } },
    });
  Object.assign(rt.sdk.projects, {
    attachments: {
      upload: async (a: {
        projectId: string;
        filename: string;
        clientFile: Blob | Uint8Array | ArrayBuffer;
      }) => {
        if (a.projectId !== projectId) throw new Error("Wrong project");
        const bytes =
          a.clientFile instanceof Uint8Array
            ? a.clientFile
            : new Uint8Array(await new Response(a.clientFile).arrayBuffer());
        const prefix = a.filename.slice(0, -4);
        if (!/^brief-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.txt$/i.test(a.filename))
          throw new Error("Expected a brief UUID");
        const name = `${prefix}-${1700000000000 + uploads.size}-abc123.txt`;
        const path = name;
        uploads.set(path, { prefix, name, bytes });
        return {
          type: "localFile",
          name,
          path,
          sourceProjectId: projectId,
          sizeBytes: bytes.length,
          mimeType: "text/plain",
        };
      },
      read: async (a: { projectId: string; path: string }) => {
        const bytes = uploads.get(a.path)?.bytes;
        if (!bytes || a.projectId !== projectId) throw new Error("Missing file");
        return { bytes, mimeType: "text/plain", sizeBytes: bytes.length };
      },
    },
  });
  const first = await userTurn(store, A, "Linked.");
  const current = await userTurn(store, A, "Do this.");
  await store.patch(A, current, { replyEntry: first });
  const { ref } = await startTask(rt, A, { ...work, brief: "Desk." });
  const task = store.task(A, ref) as Task;
  const plan = async (t: Task) => {
    const p = await rt.planWorker(A, t);
    if (typeof p === "string") throw new Error(p);
    const files = p.input.filter((i) => i.type === "localFile" && i.path !== "other.txt");
    if (t.attachments.includes("other"))
      expect(
        p.input.some(
          (i) =>
            i.type === "localFile" && i.path === "other.txt" && i.sourceProjectId === projectId,
        ),
      ).toBe(true);
    expect(files.length).toBeLessThanOrEqual(1);
    const text = inline(p.input);
    if (limit !== undefined) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit);
    const file = files[0];
    if (file?.type !== "localFile") return { text, body: "" };
    const stored = uploads.get(file.path);
    if (!stored) throw new Error("No matching upload");
    expect(file).toMatchObject({
      visibility: "agent-only",
      sourceProjectId: projectId,
      sizeBytes: stored.bytes.length,
    });
    const pointer = `Read the rest of this brief in the attached file whose name starts with ${stored.prefix} before working.`;
    expect(text.split(pointer).length).toBe(2);
    expect(text.includes(stored.name) || text.includes(`${stored.prefix}.txt`)).toBe(false);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(stored.bytes);
    expect(t).toMatchObject({
      briefDelivery: {
        name: stored.name,
        path: file.path,
        digest: sha256(body),
        bytes: stored.bytes.length,
      },
    });
    return { text, body };
  };
  return { ...w, task, plan, uploads };
}

test("[S2] red no gap at any byte around the boundary including visible text and the join", async () => {
  const { task, plan } = await setup();
  if (limit === undefined) throw new Error("Missing WORK_INPUT_BYTES");
  expect(limit).toBe(96 * 1024);
  const t = { ...task };
  Reflect.deleteProperty(t, "briefParts");
  const link = "linked ".repeat(120);
  if (!t.dialogue) throw new Error("Missing dialogue");
  t.dialogue = { ...t.dialogue, entries: [{ entryId: "e_first", text: link }] };
  const block = `Recent dialogue (reference):\n${fence(link, true)}`;
  const tail = `\n\n${block}\n\n${t.words}`;
  for (let delta = -256; delta <= 256; delta++) {
    t.brief = "x".repeat(limit - Buffer.byteLength(tail) + delta);
    const { text, body } = await plan({ ...t });
    expect(text.includes(t.brief)).toBe(true);
    expect(text.endsWith(`\n\n${t.words}`)).toBe(true);
    expect(
      delta <= 0 ? text === t.brief + tail && !body : body === block && !text.includes(link),
    ).toBe(true);
  }
}, 15000);

test("[S2] red the old near-full window always delivers the dialogue inline on both machines", async () => {
  for (const remote of [true, false]) {
    const { task, plan } = await setup(remote);
    Reflect.deleteProperty(task, "briefParts");
    if (!task.dialogue) throw new Error("Missing dialogue");
    const link = "a".repeat(900);
    task.dialogue.entries = [{ entryId: "e_first", text: link }];
    for (const n of [29760, 29800, 29950, 29999, 30000, 30001]) {
      task.brief = "x".repeat(n);
      const { text, body } = await plan(task);
      expect(text.includes(task.brief) && text.includes(link) && !body).toBe(true);
    }
  }
});

test("[S2] red Cyrillic and four-byte text overflow by bytes into one readable file on either host", async () => {
  for (const remote of [true, false]) {
    const { rt, store, plan, comments } = await setup(remote);
    const linked = `Start\n${"я🌐".repeat(32000)}\nEnd`;
    const id = await userTurn(store, A, linked);
    const current = await userTurn(store, A, "Only the last item.");
    await store.patch(A, current, { replyEntry: id });
    const { ref } = await startTask(rt, A, {
      ...work,
      title: "Other",
      brief: "Use both.",
      card: CARD,
    });
    const t = store.task(A, ref) as Task;
    const sourceProjectId = t.projectId as string;
    rt.attachmentRecords = () =>
      new Map([
        [
          "other",
          {
            handle: "other",
            name: "other.txt",
            path: "other.txt",
            sourceProjectId,
            type: "localFile",
            mimeType: "text/plain",
          },
        ],
      ]);
    t.attachments = ["other"];
    const { text, body } = await plan(t);
    expect(body === `Recent dialogue (reference):\n${fence(linked, true)}`).toBe(true);
    expect(text).toContain("Use both.");
    expect(text).toContain("Result language:");
    expect(text).not.toContain("original chat");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.includes(linked)).toBe(false);
  }
});

test("[S2] red an oversized visible echo cannot crowd out the order or the technical tail", async () => {
  const { rt, store, plan } = await setup();
  const words = `Start ${"界".repeat(65000)} End`;
  await userTurn(store, A, words);
  const { ref } = await startTask(rt, A, { ...work, title: "Large", brief: "Check it." });
  const { text, body } = await plan(store.task(A, ref) as Task);
  expect([text, body].some((s) => s.includes(words))).toBe(true);
  expect([text, body].some((s) => s.includes("Check it."))).toBe(true);
  expect(text.includes("Result language:")).toBe(true);
});

test("[S2] red mismatched upload bytes refuse before spawn with a visible failed work and no false start", async () => {
  const { rt, store } = await setup();
  let spawned = 0;
  Object.assign(rt.sdk.threads, {
    spawn: async () => {
      spawned++;
      throw new Error("Unexpected spawn");
    },
  });
  const read = rt.sdk.projects.attachments.read;
  rt.sdk.projects.attachments.read = async (a) => {
    const r = await read(a);
    return { ...r, bytes: new Uint8Array(r.sizeBytes) };
  };
  const id = await userTurn(store, A, "界".repeat(65000));
  const current = await userTurn(store, A, "Next.");
  await store.patch(A, current, { replyEntry: id });
  await expect(
    startTask(rt, A, { ...work, title: "New work", brief: "Check it." }),
  ).rejects.toThrow("could not verify");
  expect(spawned).toBe(0);
  const t = store.require(A).tasks.tasks.at(-1) as Task;
  expect(t.state).toBe("failed");
  expect(t.result?.text).toContain("could not verify");
  const events = store.view(A).filter((e) => e.kind === "task" && e.task === t.ref);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: "failed",
    audience: "user",
    text: expect.stringContaining("could not verify"),
  });
});

test("[S2] keep small visible and private inputs retain the original card and order", async () => {
  const { task, plan, uploads, comments } = await setup();
  const { text, body } = await plan(task);
  expect(text).toStartWith(task.brief);
  expect(text).toEndWith("\n\nDo this.");
  expect(text).toContain("Linked.");
  expect(body).toBe("");
  expect(uploads.size + comments.length).toBe(0);
});

test("[S2] red a card never substitutes for the previous reply in a delayed worker input", async () => {
  const { rt, store, plan, comments } = await setup();
  const shown = "Original reply.\n---\nWorking state (reference):\nLast detail.";
  await store.append(A, { kind: "agent", text: shown });
  await userTurn(store, A, "Use that reply.");
  const { ref } = await startTask(rt, A, {
    ...work,
    title: "Other",
    brief: "Use both.",
    card: CARD,
  });
  const t = store.task(A, ref) as Task;
  const { text, body } = await plan(t);
  expect(text).toContain(shown);
  expect(body).toBe("");
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain(shown);
});
