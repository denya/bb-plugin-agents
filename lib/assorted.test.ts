// Seed limits, sensitive patterns, chat windows, visualizations and the copy
// guard: the unit checks not covered in the other files.

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mayCopy } from "./artifacts.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { hindsightBase, noteItem } from "./hindsight.ts";
import { migrateAll } from "./migrate.ts";
import { addNote, alignSync, notesFromMemory, replaceNote } from "./notes.ts";
import { chatList } from "./ops.ts";
import { buildSeed, SEED_MAX_CHARS, seedFrameChars, WORKER_RULES } from "./seed.ts";
import { refusedKind, sensitiveKind } from "./sensitive.ts";
import { newAgentJson, Store } from "./store.ts";
import { ANSWER_STYLE } from "./style.ts";
import { LIMITS, type Note } from "./types.ts";
import {
  BODY_CSP,
  checkOrigin,
  extractVis,
  stripMarkers,
  VisTokens,
  wrapperCsp,
  wrapperDocument,
} from "./vis.ts";

const ru = (n: number) => `${"Я".repeat(n - 1)}!`;
const seedInput = (over: Partial<Parameters<typeof buildSeed>[0]> = {}) => ({
  name: "Sandbox",
  identity: "",
  notes: [] as Note[],
  state: "",
  bindings: [] as Array<{ path?: string; projectId?: string; note: string }>,
  projectName: () => null,
  ...over,
});

test("AGT-304: the seed lets file-based providers load the registered skill in the same turn", () => {
  const seed = buildSeed(seedInput());
  expect(seed).toContain("read exactly that skill's SKILL.md");
  expect(seed).toContain("All other commands, file reads, searches and edits go to a task");
  expect(seed).toContain("load the agent-routines skill");
});

test("an oversized seed is cut within 32,000 UTF-16 units, marker included, on a whole character", () => {
  const identity = "😀".repeat(15_999); // 15,999 characters, 31,998 UTF-16 units
  const seed = buildSeed(seedInput({ identity, state: "s".repeat(1_500) }));
  expect(seed.length).toBeLessThanOrEqual(32_000);
  expect(seed.endsWith("\n(cut)")).toBe(true);
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(seed)).toBe(false);
});

test("limits are characters; a full seed stays under 32,000 and keeps its ends", () => {
  const identity = `${"Правило про бюджет. ".repeat(599)}ПОСЛЕДНЯЯ СТРОКА`; // ~12,000 chars, ~22,000 bytes
  const seed = buildSeed(seedInput({ identity }));
  expect(seed).toContain("ПОСЛЕДНЯЯ СТРОКА");
  expect(seed).not.toContain("(cut)");
  const now = new Date().toISOString();
  const notes: Note[] = [];
  while (notes.map((n) => n.text).join("").length < LIMITS.notes - 600)
    notes.push({
      id: `n_${String(notes.length).padStart(6, "0")}`,
      text: "Н".repeat(480),
      kind: "preference",
      by: "agent",
      createdAt: now,
      updatedAt: now,
      rev: 1,
      sync: { state: "off", rev: 0, at: null, error: null },
    });
  const bindings = Array.from({ length: 12 }, (_, i) => ({
    path: `/p/${i}`,
    note: "x".repeat(140),
  }));
  bindings.push({ path: "/LAST/BINDING", note: "" });
  const full = buildSeed(
    seedInput({
      identity: ru(LIMITS.identity),
      notes,
      state: ru(LIMITS.state),
      bindings,
      sharedMemory: true,
    }),
  );
  expect(full.length).toBeLessThanOrEqual(SEED_MAX_CHARS);
  expect(full).toContain("/LAST/BINDING");
  // AGT-260 (02.12): raised from 7,000 for the start-line rule; rule text is not cut to fit.
  // `authorised` is additive (02.12): rule 8 says so; raised to 7,300.
  // AGT-342 (D-036): the local-file line in the answer style; 7,800.
  expect(seedFrameChars()).toBeLessThan(8_400);
});

test("shared memory off: the seed never names agents_recall; on: rule 14 does", () => {
  const off = buildSeed(seedInput());
  expect(off).not.toContain("agents_recall");
  expect(off).toContain("14. When the user refers to something");
  expect(buildSeed(seedInput({ sharedMemory: true }))).toContain("call\n    agents_recall");
});

test("the answer-style block is in the dispatcher seed and the worker rules, unchanged", () => {
  expect(buildSeed(seedInput())).toContain(ANSWER_STYLE);
  expect(WORKER_RULES).toContain(ANSWER_STYLE);
  // AGT-342 (D-036): local files as full paths in backticks; links to them open the browser here.
  expect(ANSWER_STYLE).toContain("full path as plain text in backticks");
  expect(ANSWER_STYLE).toContain("never file://");
  expect(buildSeed(seedInput())).toContain("full path as plain text in backticks");
  expect(WORKER_RULES).toContain("full path as plain text in backticks");
  expect(WORKER_RULES).toContain("Absolute paths\noutside your workspace are fine here");
  // B-175 (AGT-154): short results in the chat first, a page only for a long report.
  expect(WORKER_RULES.replace(/\s+/g, " ")).toContain(
    "A short result (a list, a table, a few facts) goes in the result itself",
  );
});

// B-032: with parent notifications off, BB's own guide tells a thread to send
// its result to the parent; a worker that does wakes its front desk for nothing.
test("worker rules: the final reply is the result, never a tell to the parent", () => {
  const rule = WORKER_RULES.replace(/\s+/g, " ");
  expect(rule).toContain("Your final reply is the result");
  expect(rule).toContain(
    "Never send it to your parent with `bb thread tell`, whatever `bb status` says about parent notifications.",
  );
  // Nor a tell into any agent's front desk (4 of 34 tells on 2026-11-30 went to another agent's).
  expect(rule).toContain(`Never message an agent's own thread (titled "Agent · …") either`);
});

test("sensitive patterns; links, UUIDs and long file names are fine", () => {
  for (const bad of [
    "IBAN ES9121000418450200051332",
    "карта 4111 1111 1111 1111",
    "4111111111111111",
    "NIE X1234567L",
    "паспорт AB1234567",
    "пароль: hunter2",
    "sk-abcdefghijklmnopqrstuvwxyz0123",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    "key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
  ]) {
    expect(sensitiveKind(bad), bad).not.toBeNull();
    // Each of these is a secret or a number: refused, not only kept local.
    expect(refusedKind(bad), bad).not.toBeNull();
  }
  for (const ok of [
    "id 123e4567-e89b-12d3-a456-426614174000",
    "см. https://www.notion.so/Clients-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z?pvs=4",
    "файл weekly-report-for-the-accountant-november-2026-final.md",
    "Показывать таблицу «было → станет» перед правками в бюджете.",
  ]) {
    expect(sensitiveKind(ok), ok).toBeNull();
    expect(refusedKind(ok), ok).toBeNull();
  }
});

test("only https on the tailnet; no credentials; trailing dot handled", () => {
  for (const bad of [
    "https://example.com",
    "http://host.example.ts.net",
    "https://user:pass@host.example.ts.net",
    "https://evil.com.",
    "https://ts.net.evil.com",
    "https://8.8.8.8",
  ])
    expect(hindsightBase(bad), bad).toMatchObject({ ok: false });
  expect(hindsightBase("https://Host.example.ts.net.:8447/")).toEqual({
    ok: true,
    base: "https://host.example.ts.net:8447",
  });
  expect(hindsightBase("https://100.100.100.100")).toMatchObject({ ok: true });
});

// Made-up examples, here and below.
const ADDRESS_AND_HEALTH = [
  "Lives at Calle Mallorca 245, 3º 2ª",
  "Адрес: ул. Ленина, д. 5, кв. 12",
  "Takes 20 mg of sertraline for depression",
  "Диагноз: диабет второго типа",
  "Alergia a la penicilina",
];

test("notes with a secret or a card, account or document number are refused, typed by hand too", () => {
  for (const by of ["agent", "user"] as const)
    for (const text of [
      "IBAN ES9121000418450200051332 для аренды",
      "карта 4111 1111 1111 1111",
      "NIE X1234567L",
      "паспорт AB1234567",
      "пароль: hunter2",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      // An address or a health fact does not carry a secret through.
      "Адрес: ул. Ленина, д. 5, кв. 12, IBAN ES9121000418450200051332",
      "Диагноз: диабет; пароль: hunter2",
      // Nor a long token that matches no named pattern.
      "Lives at Calle Mallorca 245, key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
      "Takes 20 mg of sertraline; key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
    ]) {
      const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const r = addNote(file, { text, by }, true);
      expect(r.ok, `${by}: ${text}`).toBe(false);
      if (!r.ok)
        expect(r.reason).toMatch(/password, a token, or a card, account or document number/);
      expect(file.notes).toHaveLength(0);
    }
});

test("an address or a health fact is saved by any agent and by hand, and never queued for shared memory", () => {
  for (const by of ["agent", "user"] as const)
    for (const text of ADDRESS_AND_HEALTH) {
      // The filter still knows them: that is what keeps them on this machine.
      expect(sensitiveKind(text), text).toMatch(/^(address|health)$/);
      expect(refusedKind(text), text).toBeNull();
      // Shared memory on: saved, local-only, never pending.
      const sending = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const a = addNote(sending, { text, by }, true);
      expect(a.ok, `${by}: ${text}`).toBe(true);
      if (a.ok) expect(a.note.sync.state, text).toBe("local-only");
      // Shared memory off, then switched on for the agent: still not queued.
      const later = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const b = addNote(later, { text, by }, false);
      expect(b.ok, `${by}: ${text}`).toBe(true);
      if (b.ok) expect(b.note.sync.state).toBe("off");
      expect(alignSync(later, true)).toBe(true);
      expect(later.notes.map((n) => n.sync.state)).toEqual(["local-only"]);
    }
});

test("a local-only note edited to clean text sends one document without 'replaces'", () => {
  // A note saved before refusals covered hand-typed notes.
  const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
  const a = addNote(file, { text: "Аренду платить вовремя.", by: "user" }, true);
  if (!a.ok) throw new Error("add");
  a.note.text = "IBAN ES9121000418450200051332 для аренды";
  a.note.sync.state = "local-only";
  const b = replaceNote(
    file,
    { id: a.note.id, text: "Аренду платить до 5-го числа.", by: "user" },
    true,
  );
  if (!b.ok) throw new Error("replace");
  expect(b.note.sync.state).toBe("pending");
  const item = noteItem(b.note, { slug: "s", name: "S", tags: [] }, "bb-agents");
  expect(String(item.content)).not.toContain("replaces");
  expect(String(item.content)).not.toContain("ES91");
});

test("MEMORY.md becomes dated notes; files unchanged; a second start changes nothing; sandbox stays off", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-mig-"));
  const store = new Store(root);
  await store.loadAll();
  for (const slug of ["budget-copy", "sandbox-test"]) {
    const legacy = { ...newAgentJson({ slug, name: slug }), schema: 1 } as Record<string, unknown>;
    for (const k of [
      "sectionId",
      "order",
      "avatar",
      "model",
      "hindsightTags",
      "hindsightSync",
      "seedDirty",
    ])
      delete legacy[k];
    await store.create(legacy as never, "Rules.");
    await writeFile(
      join(store.dir(slug), "MEMORY.md"),
      "- 2026-11-20: Перед изменениями в бюджете показывать таблицу.\n- 2026-11-27: Ответы короткие.\n",
    );
  }
  for (const slug of ["budget-copy", "sandbox-test"]) {
    const r = store.require(slug);
    r.notes = { schema: 1, notes: [], retractions: [] };
  }
  // The store created notes.json; remove it so the migration step runs.
  const { rm } = await import("node:fs/promises");
  for (const slug of ["budget-copy", "sandbox-test"]) await rm(join(store.dir(slug), "notes.json"));
  const memBefore = await readFile(join(store.dir("budget-copy"), "MEMORY.md"));
  await migrateAll(store, { hindsightConfigured: true });
  const notes = store.require("budget-copy").notes.notes;
  expect(notes.map((n) => [n.createdAt.slice(0, 10), n.text])).toEqual([
    ["2026-11-20", "Перед изменениями в бюджете показывать таблицу."],
    ["2026-11-27", "Ответы короткие."],
  ]);
  expect(await readFile(join(store.dir("budget-copy"), "MEMORY.md"))).toEqual(memBefore);
  expect(store.require("sandbox-test").agent.hindsightSync).toBe(false);
  expect(store.require("sandbox-test").notes.notes.every((n) => n.sync.state === "off")).toBe(true);
  expect(await migrateAll(store, { hindsightConfigured: true })).toEqual([]);
});

test("the turn's pick is on disk, so a restart keeps it", async () => {
  const { rt, root } = await fakeRuntime({});
  const fd = rt.store.require("s").agent.frontDesk;
  startTurn(fd, "c_000003");
  fd.turnPick = {
    provider: "claude-code",
    model: "claude-fable-5-2",
    reasoning: "high",
    label: "Fable 5.2 · high",
  };
  await rt.store.saveAgent("s");
  const again = new Store(root);
  await again.loadAll();
  expect(again.require("s").agent.frontDesk.turnPick?.model).toBe("claude-fable-5-2");
});

test("chat.list opens a window around an old entry and reports what is beyond it", async () => {
  const { rt } = await fakeRuntime({});
  for (let i = 0; i < 400; i++)
    await rt.store.append("s", { kind: "notice", level: "info", text: `n${i}`, eventKey: `k${i}` });
  const all = rt.store.view("s");
  const target = all[5]?.id as string;
  const win = chatList(rt, { slug: "s", around: target, limit: 200 });
  expect(win.entries.some((e) => e.id === target)).toBe(true);
  expect(win.entries.length).toBe(200);
  expect(win.hasMore).toBe(false);
  expect(win.hasNewer).toBe(true);
  const newest = chatList(rt, { slug: "s", limit: 300 });
  expect(newest.entries.some((e) => e.id === target)).toBe(false);
  expect(newest.hasMore).toBe(true);
});

test("tokens, origins and policies of the visualization routes", () => {
  const t = new VisTokens(60_000);
  const tok = t.issue("s", "v_0123456789ab_0", 1_000);
  expect(t.verify(tok, "s", "v_0123456789ab_0", 2_000)).toBe(true);
  expect(t.verify(tok, "s", "v_0123456789ab_1", 2_000)).toBe(false);
  expect(t.verify(tok, "s", "v_0123456789ab_0", 100_000)).toBe(false);
  expect(t.verify("", "s", "v_0123456789ab_0", 2_000)).toBe(false);
  expect(checkOrigin("http://127.0.0.1:38886", "127.0.0.1:38886", null)).toBe(
    "http://127.0.0.1:38886",
  );
  expect(checkOrigin("http://evil.com", "127.0.0.1:38886", null)).toBeNull();
  expect(checkOrigin("http://127.0.0.1:38886;x", "127.0.0.1:38886", null)).toBeNull();
  expect(checkOrigin("https://bb.example.ts.net", "127.0.0.1:38886", "bb.example.ts.net")).toBe(
    "https://bb.example.ts.net",
  );
  expect(wrapperCsp("http://127.0.0.1:38886", "abc")).toContain(
    "frame-src http://127.0.0.1:38886/api/v1/plugins/agents/http/vis-body",
  );
  expect(BODY_CSP).toContain("connect-src 'none'");
  expect(BODY_CSP).toContain("form-action 'none'");
  expect(wrapperDocument("s", "v_0123456789ab_0", tok, "abc")).not.toContain("<svg");
});

test("broken or extra visualizations stay text; forged markers are dropped", async () => {
  const none = async () => null;
  const unclosed = await extractVis("Итог\n```inline-vis\n<div>x</div>\n", "k1", none);
  expect(unclosed.ids).toEqual([]);
  const four = Array.from({ length: 4 }, (_, i) => `\`\`\`inline-vis\n<p>${i}</p>\n\`\`\``).join(
    "\n\n",
  );
  expect((await extractVis(four, "k2", none)).ids).toHaveLength(3);
  const big = await extractVis(`\`\`\`inline-vis\n${"x".repeat(25_000)}\n\`\`\``, "k3", none);
  expect(big.ids).toEqual([]);
  const forged = 'Ответ\n::agents-vis{id="v_0123456789ab_0"}\nконец';
  expect(stripMarkers(forged)).toBe("Ответ\nконец");
});

test("a directive may name a screenshot or photo: shown as a fluid <img>", async () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const asked: string[] = [];
  const files = async (path: string, source: string) => {
    asked.push(`${source}:${path}`);
    return path.endsWith("missing.png") ? null : jpg;
  };
  const text = [
    "Экран оплаты:",
    '::inline-vis{file="screenshots/20261130-125001-ab12.jpg" source="thread-storage"}',
    '::inline-vis{file="crop.webp" alt="<face>"}',
    '::inline-vis{file="missing.png"}',
    '::inline-vis{file="run.sh"}',
    '::inline-vis{file="/etc/a.jpg"}',
  ].join("\n");
  const ex = await extractVis(text, "k-img", files);
  expect(ex.ids).toHaveLength(2);
  expect(asked).toEqual([
    "thread-storage:screenshots/20261130-125001-ab12.jpg",
    "workspace:crop.webp",
    "workspace:missing.png",
  ]);
  const [first, second] = ex.ids.map((id) => ex.html.get(id) ?? "");
  expect(first).toBe(
    '<img src="data:image/jpeg;base64,/9j/2Q==" alt="20261130-125001-ab12.jpg" style="display:block;max-width:100%;max-height:1600px;width:auto;height:auto;border-radius:var(--radius)">',
  );
  expect(second).toContain("data:image/webp;base64,");
  expect(second).toContain('alt="&#60;face&#62;"');
  expect(ex.text.split("\n").filter((l) => l === "(visualization file not found)")).toHaveLength(3);
});

// ~/.ssh and ~/.bb are covered on a fake home in panel.test.ts; this one never touches the real home.
test("the copy guard refuses symlinks into other agents' folders and .env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agents-guard-"));
  const root = join(dir, "agents");
  await mkdir(join(root, "other"), { recursive: true });
  await writeFile(join(root, "other", "IDENTITY.md"), "x");
  await symlink(join(root, "other", "IDENTITY.md"), join(dir, "agent-link"));
  await writeFile(join(dir, ".env"), "A=1");
  const kept = join(root, "me", "kept");
  for (const p of [join(dir, "agent-link"), join(dir, ".env")])
    expect(await mayCopy(p, root, kept), p).toMatchObject({ ok: false });
});

test("a health note edits freely and stays local-only; a secret added to it refuses the edit", () => {
  const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
  const ok = addNote(file, { text: "Takes 20 mg of sertraline for depression", by: "agent" }, true);
  expect(ok.ok).toBe(true);
  if (!ok.ok) throw new Error("add");
  expect(ok.note.sync.state).toBe("local-only");
  // An edit to another health fact, with an address: kept, still local-only.
  const edit = replaceNote(
    file,
    { id: ok.note.id, text: "Диагноз: диабет, адрес: ул. Ленина, д. 5, кв. 12", by: "user" },
    true,
  );
  expect(edit.ok).toBe(true);
  if (edit.ok) expect(edit.note.sync.state).toBe("local-only");
  // A number in the edit: refused, the note keeps its text.
  const refused = replaceNote(
    file,
    { id: ok.note.id, text: "Аллергия на пенициллин, NIE X1234567L", by: "user" },
    true,
  );
  expect(refused.ok).toBe(false);
  expect(file.notes).toHaveLength(1);
  expect(file.notes[0]?.text).toBe("Диагноз: диабет, адрес: ул. Ленина, д. 5, кв. 12");
  // Edited to plain text it goes to shared memory like any other note.
  const plain = replaceNote(file, { id: ok.note.id, text: "Короткие ответы.", by: "user" }, true);
  expect(plain.ok).toBe(true);
  if (plain.ok) expect(plain.note.sync.state).toBe("pending");
});

test("a note already in shared memory, edited to an address or a health fact, stops there", () => {
  for (const was of ["pending", "synced"] as const) {
    const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
    const a = addNote(file, { text: "Счета оплачивать до 5-го числа.", by: "user" }, true);
    if (!a.ok) throw new Error("add");
    a.note.sync.state = was;
    const b = replaceNote(
      file,
      { id: a.note.id, text: "Счета приходят на ул. Ленина, д. 5, кв. 12", by: "user" },
      true,
    );
    expect(b.ok, was).toBe(true);
    // Not pending: the sender takes only pending notes, so the new text never leaves.
    if (b.ok) expect(b.note.sync.state, was).toBe("local-only");
  }
});

test("lines of an old MEMORY.md that look like an address or a health fact come in local-only", () => {
  const notes = notesFromMemory(
    [
      "- 2026-11-01: Короткие ответы, без вступлений.",
      "- 2026-11-02: Адрес: ул. Ленина, д. 5, кв. 12",
      "- 2026-11-03: Takes 20 mg of sertraline for depression",
    ].join("\n"),
    true,
    "2026-11-30T00:00:00.000Z",
  );
  expect(notes.map((n) => n.sync.state)).toEqual(["pending", "local-only", "local-only"]);
});

test("R13: unsupported top-level state is kept byte for byte before empty defaults are used", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-root-shape-"));
  const originals = { "sections.json": '{"schema":2,"sections":[]}', "bindings.json": "{}" };
  for (const [file, text] of Object.entries(originals)) await writeFile(join(root, file), text);
  const store = new Store(root);
  await store.loadAll();
  expect(store.sections).toEqual({ schema: 1, sections: [] });
  expect(store.bindings).toEqual({ schema: 1, threads: {}, projects: {} });
  expect(store.quarantined).toHaveLength(2);
  for (const [file, text] of Object.entries(originals)) {
    const aside = store.quarantined.find((path) => path.startsWith(join(root, file) + ".broken-"));
    if (!aside) throw new Error(`expected ${file} to be kept aside`);
    expect(await readFile(aside, "utf8")).toBe(text);
  }
});
