// AGT-511 (D-108): a new worker's brief starts with the agent's static background,
// so briefs of one agent share a cacheable prefix; inside the task the user's words
// stay first (AGT-516, D-106).
import { expect, test } from "bun:test";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { ownBrief } from "./followup.ts";
import { USER_INSTRUCTION_HEADING } from "./handoffPhrases.ts";
import { renderNotes } from "./notes.ts";
import { fence } from "./seed.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Note } from "./types.ts";
import {
  appendEarlierWork,
  WORK_BRIEF_LIMIT,
  withoutBackground,
  workerBackground,
} from "./workBrief.ts";

const note = (id: string, createdAt: string, text: string): Note => ({
  id,
  text,
  kind: "preference",
  by: "user",
  createdAt,
  updatedAt: createdAt,
  rev: 1,
  sync: { state: "off", rev: 0, at: null, error: null },
});

async function world() {
  const { rt, store } = await fakeRuntime({});
  rt.settings.maxWorkers = 0;
  await store.writeFileText("s", "identity", "Agent for the accountant letters.");
  await store.writeFileText("s", "state", "Waiting for the tax certificate.");
  const rec = store.require("s");
  rec.notes.notes = [note("n_b", "2026-12-01T00:00:00.000Z", "Reply in Spanish.")];
  rec.agent.bindings = [{ path: "/tmp/agents-example", note: "Example folder" }];
  return { rt, store };
}

const work = (title: string, brief = "") =>
  ({ title, brief, kind: "other", where: { mode: "scratch" }, separate: true }) as const;

test("the background is ordered most stable first: identity, notes, bindings, state", async () => {
  const { rt } = await world();
  const bg = await workerBackground(rt, "s");
  const at = (label: string) => bg.indexOf(`${label} (reference):`);
  expect(at("Agent identity")).toBe(0);
  expect(at("Standing notes")).toBeGreaterThan(at("Agent identity"));
  expect(at("Bindings")).toBeGreaterThan(at("Standing notes"));
  expect(at("Working state")).toBeGreaterThan(at("Bindings"));
});

test("two new workers of one agent share a byte-identical background prefix; the user's words follow it", async () => {
  const { rt, store } = await world();
  const bg = await workerBackground(rt, "s");
  const briefs: string[] = [];
  for (const [title, words] of [
    ["First", "сделай пункт 2"],
    ["Second", "проверь письмо бухгалтера"],
  ] as const) {
    await userTurn(store, "s", words);
    const { ref } = await startTask(rt, "s", work(title));
    const brief = store.task("s", ref)?.brief ?? "";
    expect(brief).toStartWith(`${bg}\n\n${USER_INSTRUCTION_HEADING}\n${fence(words, true)}`);
    briefs.push(brief);
  }
  const [a = "", b = ""] = briefs;
  let common = 0;
  while (common < a.length && a[common] === b[common]) common++;
  expect(common).toBeGreaterThanOrEqual(bg.length);
  // Readers of the work itself (result check, task rows, follow-ups) skip the background.
  expect(withoutBackground(a)).toStartWith(USER_INSTRUCTION_HEADING);
  expect(ownBrief(b)).toStartWith(USER_INSTRUCTION_HEADING);
  expect(withoutBackground("no background")).toBe("no background");
  // The technical envelope (workspace, language, behalf) stays last.
  expect(a.indexOf("Result language:")).toBeGreaterThan(a.indexOf(USER_INSTRUCTION_HEADING));
});

test("a TELL to a running worker starts with the user's words and carries no background", async () => {
  const { rt, store } = await world();
  await userTurn(store, "s", "начни");
  const { ref } = await startTask(rt, "s", work("Work"));
  const task = store.task("s", ref);
  if (task) task.state = "queued";
  const words = "  Только пункт 3.\n";
  await userTurn(store, "s", words);
  await tellTask(rt, "s", { ref, message: "", mode: "queue" });
  const last = store.task("s", ref)?.lastInstruction ?? "";
  expect(last).toStartWith(`${USER_INSTRUCTION_HEADING}\n${fence(words, true)}`);
  expect(last).not.toContain("Agent identity (reference)");
});

test("over the limit the background goes to the verified attachment, and the user's words lead", async () => {
  const { rt, store } = await world();
  const uploads = new Map<string, Uint8Array>();
  Object.assign(rt.sdk.projects, {
    attachments: {
      upload: async (a: { projectId: string; filename: string; clientFile: Uint8Array }) => {
        const bytes = new Uint8Array(a.clientFile);
        const name = a.filename.replace(".txt", `-${1700000000000 + uploads.size}-abc123.txt`);
        uploads.set(name, bytes);
        return {
          type: "localFile",
          name,
          path: name,
          sourceProjectId: a.projectId,
          sizeBytes: bytes.length,
        };
      },
      read: async (a: { path: string }) => {
        const bytes = uploads.get(a.path);
        if (!bytes) throw new Error("missing");
        return { bytes, sizeBytes: bytes.length, mimeType: "text/plain" };
      },
    },
  });
  const words = "проверь всё";
  await userTurn(store, "s", words);
  const { ref } = await startTask(rt, "s", work("Big", "N".repeat(100_000)));
  const task = store.task("s", ref);
  if (!task) throw new Error("missing task");
  const plan = await rt.planWorker("s", task);
  if (typeof plan === "string") throw new Error(plan);
  const packet = plan.input[0]?.type === "text" ? plan.input[0].text : "";
  expect(packet).toStartWith(`${USER_INSTRUCTION_HEADING}\n${fence(words, true)}`);
  const file = plan.input.find((i) => i.type === "localFile");
  expect(file?.type).toBe("localFile");
  const body = new TextDecoder().decode(uploads.get(file?.type === "localFile" ? file.path : "")!);
  expect(body).toContain("Agent identity (reference)");
  expect(body).toContain("N".repeat(100_000));
});

test("a continuation puts the background before the text and earlier work; over the limit it moves to the file", async () => {
  const { rt } = await world();
  const bg = await workerBackground(rt, "s");
  const earlier = "Earlier work (reference):\nIt ran.";
  const fits = await appendEarlierWork(rt, "s", "t_x", "TEXT", earlier, rt.primaryHostId, bg);
  expect(fits).toBe(`${bg}\n\nTEXT\n\n${earlier}`);
  const long = "E".repeat(WORK_BRIEF_LIMIT);
  const over = await appendEarlierWork(rt, "s", "t_x", "TEXT", long, rt.primaryHostId, bg);
  expect(over).toStartWith("TEXT\n\nRead the earlier work in this private file");
  const path = over.match(/Full text \(\d+ characters\): (.+)$/)?.[1];
  const file = await Bun.file(path as string).text();
  expect(file).toContain(long);
  expect(file).toContain(bg);
});

test("notes with the same time sort by id, whatever order they were stored in", () => {
  const t = "2026-12-01T00:00:00.000Z";
  const a = [
    note("n_b", t, "B"),
    note("n_a", t, "A"),
    note("n_c", "2026-11-30T00:00:00.000Z", "C"),
  ];
  const rendered = renderNotes(a);
  expect(rendered).toBe(renderNotes([...a].reverse()));
  expect(rendered.split("\n").map((l) => l.slice(2, 5))).toEqual(["n_c", "n_a", "n_b"]);
});

test("no rule for replies to people stands in a worker's rules or the result check (AGT-645)", async () => {
  const { WORKER_RULES } = await import("./seed.ts");
  const { resultCheckPrompt } = await import("./resultCheck.ts");
  expect(WORKER_RULES).toContain("\n- Result language applies only to your report.\n- ");
  for (const text of [WORKER_RULES, resultCheckPrompt({ title: "T", brief: "B", result: "R" })])
    expect(text).not.toMatch(
      /inbound|incoming|correspondence|greeting, body|signature|quoted history/i,
    );
});
