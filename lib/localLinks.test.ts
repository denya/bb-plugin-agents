// AGT-342 (D-036): local links leave the Markdown; each becomes a file record and its
// full path in backticks. Web links and code stay as they are.
import { expect, test } from "bun:test";
import { chatMarkdown } from "../ui/Vis.tsx";
import { fakeRuntime } from "./fakes.ts";
import { extractLocalLinks, fileLinks, withLocalLinks } from "./files.ts";
import { rewriteLocalLinks } from "./localLinks.ts";
import type { Task } from "./types.ts";

const HOME = "/home-of/user";
const ICLOUD = "/home-of/user/Library/Mobile Documents/com~apple~CloudDocs/Inbox/case";
/** A local destination left in Markdown: `](/…`, `](<…`, `](file:` or `](~`. */
const LOCAL_HREF = /\]\((?:<|\/(?!\/)|file:|~)/;

test("inline links, angled links, file:// and ~ become paths in backticks; web links and code stay", () => {
  const text = [
    `See [a.pdf](<${ICLOUD}/a b.pdf>) and [the scan](/home-of/user/a.pdf).`,
    "Also file:///home-of/user/c%20d.pdf and [home](~/e.pdf).",
    "Law: [ET](https://boe.es/buscar/act.php?id=BOE-A-2015-11430).",
    "Code: `[x](/home-of/user/keep.pdf)` stays.",
    "```",
    "[y](/home-of/user/fenced.pdf)",
    "```",
  ].join("\n");
  const out = extractLocalLinks(text, HOME);
  expect(out.links).toEqual([
    { path: `${ICLOUD}/a b.pdf`, label: "a.pdf" },
    { path: "/home-of/user/a.pdf", label: "the scan" },
    { path: "/home-of/user/e.pdf", label: "home" },
    { path: "/home-of/user/c d.pdf", label: null },
  ]);
  expect(out.text).toContain(
    `See a.pdf \`${ICLOUD}/a b.pdf\` and the scan \`/home-of/user/a.pdf\`.`,
  );
  expect(out.text).toContain("Also `/home-of/user/c d.pdf` and home `/home-of/user/e.pdf`.");
  expect(out.text).toContain("[ET](https://boe.es/buscar/act.php?id=BOE-A-2015-11430)");
  expect(out.text).toContain("`[x](/home-of/user/keep.pdf)` stays.");
  expect(out.text).toContain("[y](/home-of/user/fenced.pdf)");
  // Outside code, nothing local is left as a link.
  expect(out.text.split("\n").slice(0, 3).join("\n")).not.toMatch(LOCAL_HREF);
});

test("file records: host target with hostId; the primary host when the task has none", async () => {
  const { links } = extractLocalLinks(`[a](<${ICLOUD}/a b.pdf>)`, HOME);
  const ctx = { threadId: "thr_w1", environmentId: null, storageRoot: null };
  expect(withLocalLinks([], links, { ...ctx, hostId: "host_1" })).toEqual([
    { label: "a", target: { kind: "host", hostId: "host_1", path: `${ICLOUD}/a b.pdf` } },
  ]);
  // No duplicates of a FILES: record already there.
  const one = withLocalLinks([], links, { ...ctx, hostId: "host_1" });
  expect(withLocalLinks(one, links, { ...ctx, hostId: "host_1" })).toHaveLength(1);
  // The runtime fills hostId from the primary host when the task has none.
  const { rt, store } = await fakeRuntime({});
  const task = {
    ref: "t_aaaaaa",
    revision: 1,
    title: "Case",
    threadId: "thr_w1",
    hostId: null,
    environmentId: null,
    modelLabel: "w",
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  await rt.taskEntry("s", task, "result", "a:result", {
    text: `Done: [CLIENT - Silencio Positivo.pdf](<${ICLOUD}/CLIENT - Silencio Positivo.pdf>)`,
  });
  const e = store.view("s").at(-1) as { text: string; files?: unknown[] };
  // Regression of the routed result that opened 127.0.0.1: no local href, one host record.
  expect(e.text).not.toMatch(LOCAL_HREF);
  expect(e.text).toContain(`\`${ICLOUD}/CLIENT - Silencio Positivo.pdf\``);
  expect(e.files).toEqual([
    {
      label: "CLIENT - Silencio Positivo.pdf",
      target: { kind: "host", hostId: "host_1", path: `${ICLOUD}/CLIENT - Silencio Positivo.pdf` },
    },
  ]);
});

test("the chat UI never hands BB's Markdown a local href (a desk reply included)", () => {
  const md = chatMarkdown(
    `Готово: [скан](</home-of/user/My Files/скан.pdf>), [BOE](https://boe.es/x)`,
  );
  expect(md).not.toMatch(LOCAL_HREF);
  expect(md).toContain("скан `/home-of/user/My Files/скан.pdf`");
  expect(md).toContain("[BOE](https://boe.es/x)");
  // Browser side: file:// decoded, `~` kept as written.
  expect(rewriteLocalLinks("file:///home-of/user/a%20b.pdf [h](~/h.pdf)").text).toBe(
    "`/home-of/user/a b.pdf` h `~/h.pdf`",
  );
});

test("AGT-348 (D-042): a ' | ' in a file name or a label stays whole; FILES text is unchanged", () => {
  const ctx = { threadId: "thr_w1", environmentId: null, storageRoot: null, hostId: "host_1" };
  const odd = `${ICLOUD}/Plan | v2.pdf`;
  expect(withLocalLinks([], [{ path: odd, label: null }], ctx)).toEqual([
    { label: "Plan | v2.pdf", target: { kind: "host", hostId: "host_1", path: odd } },
  ]);
  const long = `Scan | page 1 ${"x".repeat(200)}`;
  const [rec] = withLocalLinks([], [{ path: "/home-of/user/a.pdf", label: long }], ctx);
  expect(rec?.label).toBe(long.slice(0, 120));
  // A FILES line: the last " | " still separates the label.
  expect(fileLinks(["/home-of/user/a.pdf | The scan", "https://boe.es/x.pdf"], ctx)).toEqual([
    { label: "The scan", target: { kind: "host", hostId: "host_1", path: "/home-of/user/a.pdf" } },
    { label: "boe.es · x.pdf", url: "https://boe.es/x.pdf" },
  ]);
});
