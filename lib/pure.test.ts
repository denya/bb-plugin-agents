import { describe, expect, test } from "bun:test";
import { fileLinks } from "./files.ts";
import { chatNum, slugify } from "./ids.ts";
import { pushBody } from "./push.ts";
import { fixedLimit, resetDecision, resetLimit } from "./reset.ts";
import { Roles } from "./roles.ts";
import { PUBLIC_ID_PATTERN, plainTaskMentions, scrub } from "./scrub.ts";
import { buildSeed } from "./seed.ts";
import { parseEnvelope, reduceTurns } from "./turns.ts";

describe("scrub", () => {
  test("replaces known task refs with titles and removes other ids", () => {
    const out = scrub(
      "Done t_abc123 in thr_9x8y and env_77 (ref t_zzz999) src:thread:thr_1 ck_aaaa att_x1",
      (r) => (r === "t_abc123" ? "Quotes" : null),
    );
    expect(out).toBe("Done «Quotes» in and");
    expect(PUBLIC_ID_PATTERN.test(out)).toBe(false);
  });
  // AGT-462: made-up ids of BB's 26-character shape.
  const A = "01AAAA0000AAAAAAAAAAAAAAA1";
  const B = "01BBBB0000BBBBBBBBBBBBBBB2";
  test("drops comment ids with the words that only pointed at them, and thread mentions (A2-A4)", () => {
    expect(scrub(`${A} (01:40, более новый, на него ссылается ${B}): beta.4`)).toBe(
      "(01:40, более новый): beta.4",
    );
    expect(scrub(`${A} (01:40, newer, referenced by ${B}): beta.4`)).toBe("(01:40, newer): beta.4");
    expect(scrub(`- ${A} (01:20): waiting for CI\n- ${B} (01:35): review (${A}, ${B})`)).toBe(
      "- (01:20): waiting for CI\n- (01:35): review",
    );
    expect(PUBLIC_ID_PATTERN.test(scrub(`Spec: ${A}. Decision ${B}`))).toBe(false);
    // A3: a whole thread mention goes, message included.
    expect(scrub("see @thread:thr_abc123#msg=4 now")).toBe("see now");
    expect(scrub("open @thread:thr_abc123.")).toBe("open.");
    // A4: ordinary codes, numbers, links and paths stay.
    const keep = `UTF-8 AGT-438 vm@0.1.10 2026-12-10 #ff8800 deadbeef 36e443e https://x.test/c/${A} /tmp/${A}/a.md id=${A} ABCDEFGHJKMNPQRSTVWXYZABCD`;
    expect(scrub(keep)).toBe(keep);
  });
  test("AGT-579: code stays as written; only the place of a removed id is tidied", () => {
    const code =
      "```ts\nconst a: string[] = [];  // none\nrun() ; b ? c : d\ncat .env\n```\n- [ ] todo";
    expect(scrub(code)).toBe(code);
    expect(scrub("run() in thr_9x8y , then [env_77] f()")).toBe("run() in, then f()");
    expect(scrub(`a (t_zzz999, t_zzz998) b (${A}) c()`)).toBe("a b c()");
    expect(scrub("```\n    indented\n```")).toBe("```\n    indented\n```");
  });
});

describe("reduceTurns", () => {
  const rows = [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "a" }, data: {} },
    {
      seq: 2,
      type: "item/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { item: { type: "agentMessage", text: "first" } },
    },
    {
      seq: 3,
      type: "item/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { item: { type: "agentMessage", text: "sub", parentToolCallId: "x" } },
    },
    {
      seq: 4,
      type: "item/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { item: { type: "agentMessage", text: " last " } },
    },
    {
      seq: 5,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { status: "completed" },
    },
    { seq: 6, type: "turn/started", scope: { kind: "turn", turnId: "b" }, data: {} },
    {
      seq: 7,
      type: "item/completed",
      scope: { kind: "turn", turnId: "b" },
      data: { item: { type: "contextCompaction" } },
    },
    {
      seq: 8,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "b" },
      data: { status: "completed" },
    },
    { seq: 9, type: "turn/started", scope: { kind: "turn", turnId: "c" }, data: {} },
    {
      seq: 10,
      type: "item/completed",
      scope: { kind: "turn", turnId: "c" },
      data: { item: { type: "agentMessage", text: "x" } },
    },
    {
      seq: 11,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "c" },
      data: { status: "failed", error: { message: "boom" } },
    },
    { seq: 12, type: "turn/started", scope: { kind: "turn", turnId: "d" }, data: {} },
    {
      seq: 12.5,
      type: "provider/error",
      scope: { kind: "turn", turnId: "d" },
      data: { message: "Provider error", detail: "bad model" },
    },
    {
      seq: 13,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "d" },
      data: { status: "interrupted" },
    },
    { seq: 14, type: "turn/started", scope: { kind: "turn", turnId: "e" }, data: {} },
  ];
  test("last root agent message, empty, failed, interrupted, open turn not reported", () => {
    const out = reduceTurns(rows);
    expect(out.map((o) => [o.turnId, o.status, o.text, o.seq])).toEqual([
      ["a", "completed", "last", 5],
      ["b", "empty", "", 8],
      ["c", "failed", "", 11],
      ["d", "interrupted", "", 13],
    ]);
    expect(out[2]?.error).toBe("boom");
    expect(out[3]?.error).toBeNull();
  });
});

describe("parseEnvelope", () => {
  test("done with files", () => {
    const env = parseEnvelope(
      "preamble\nSTATUS: done\nCompared three.\nCheapest is B.\nFILES:\n- quotes.md\n/abs/x.pdf\n",
    );
    expect(env).toEqual({
      status: "done",
      text: "Compared three.\nCheapest is B.",
      files: ["quotes.md", "/abs/x.pdf"],
    });
  });
  test("bold status and question", () => {
    expect(parseEnvelope("**STATUS: question**\nWhich year?").status).toBe("question");
  });
  test("missing status", () => {
    expect(parseEnvelope("just text").status).toBeNull();
  });
});

describe("fileLinks", () => {
  test("absolute paths inside the workspace become workspace links", () => {
    const links = fileLinks(["/ws/thr_x/out/a.md"], {
      threadId: "thr_1",
      hostId: "host_1",
      environmentId: "env_1",
      storageRoot: null,
      workspacePath: "/ws/thr_x",
    });
    expect(links).toEqual([
      { label: "a.md", target: { kind: "workspace", environmentId: "env_1", path: "out/a.md" } },
    ]);
  });
  test("maps the three kinds and links, drops non-paths", () => {
    const links = fileLinks(
      [
        "quotes.md",
        "/Users/x/out.pdf",
        "/store/thr/a/b.txt",
        "not a path  really",
        "https://x.y/docs/report | Report",
      ],
      {
        threadId: "thr_1",
        hostId: "host_1",
        environmentId: "env_1",
        storageRoot: "/store/thr",
      },
    );
    expect(links).toEqual([
      {
        label: "quotes.md",
        target: { kind: "workspace", environmentId: "env_1", path: "quotes.md" },
      },
      { label: "out.pdf", target: { kind: "host", hostId: "host_1", path: "/Users/x/out.pdf" } },
      { label: "b.txt", target: { kind: "thread-storage", threadId: "thr_1", path: "a/b.txt" } },
      { label: "Report", url: "https://x.y/docs/report" },
    ]);
  });
});

describe("resetDecision", () => {
  const base = { resetAtTokens: 128000, manual: false };
  const u = (usedTokens: number) => ({ usedTokens, modelContextWindow: 1_000_000 });
  test("unknown usage never clears", () => {
    expect(
      resetDecision({ ...base, usage: null, baselineTokens: 1, turnsSinceReset: 9 }).action,
    ).toBe("none");
  });
  test("first turn sets the baseline", () => {
    expect(
      resetDecision({ ...base, usage: u(60000), baselineTokens: null, turnsSinceReset: 1 }),
    ).toEqual({
      action: "set-baseline",
      baselineTokens: 60000,
    });
  });
  test("AGT-574: resets at 35% of the window, never before twice the start, off above 80%", () => {
    const at = (window: number, baselineTokens: number, usedTokens: number, resetAtTokens = 0) =>
      resetDecision({
        manual: false,
        resetAtTokens,
        usage: { usedTokens, modelContextWindow: window },
        baselineTokens,
        turnsSinceReset: 4,
      }).action;
    for (const [window, start, limit, setting] of [
      [1_000_000, 123_000, 350_000, 0],
      [1_000_000, 132_000, 350_000, 0],
      [828_000, 49_000, 289_800, 0],
      [200_000, 45_000, 90_000, 0],
      // A setting replaces the 35%, not the room above the start.
      [1_000_000, 123_000, 246_000, 128_000],
      [1_000_000, 60_000, 128_000, 128_000],
      // BB tells no window.
      [0, 45_000, 128_000, 0],
      [0, 123_000, 246_000, 0],
    ] as const) {
      expect([window, start, at(window, start, limit - 1, setting)]).toEqual([
        window,
        start,
        "none",
      ]);
      expect([window, start, at(window, start, limit, setting)]).toEqual([window, start, "clear"]);
    }
    // No room above the start: the model compacts its own context.
    expect(at(200_000, 123_000, 199_000)).toBe("none");
    expect(resetLimit(0, 200_000, 123_000)).toBeNull();
    expect(fixedLimit(0)).toBe(128_000);
  });
  test("no reset sooner than four turns after the previous one", () => {
    expect(
      resetDecision({ ...base, usage: u(900_000), baselineTokens: 60_000, turnsSinceReset: 3 })
        .action,
    ).toBe("none");
  });
  test("manual skips guards", () => {
    expect(
      resetDecision({
        ...base,
        manual: true,
        usage: null,
        baselineTokens: null,
        turnsSinceReset: 0,
      }).action,
    ).toBe("clear");
  });
});

describe("Roles", () => {
  test("binds only with server origin and a pending ticket, once", () => {
    const roles = new Roles();
    roles.addTicket("tk", { slug: "s", role: "worker", ref: "t_aaaaaa" });
    expect(roles.bindFromTicket("thr_1", "other", "agents", { ticket: "tk" })).toBeUndefined();
    expect(roles.bindFromTicket("thr_1", "agents", "agents", { ticket: "nope" })).toBeUndefined();
    expect(roles.bindFromTicket("thr_1", "agents", "agents", { ticket: "tk" })?.role).toBe(
      "worker",
    );
    expect(roles.bindFromTicket("thr_2", "agents", "agents", { ticket: "tk" })).toBeUndefined();
    expect(roles.get("thr_1")?.ref).toBe("t_aaaaaa");
  });
});

describe("misc", () => {
  test("slugify and chat ids", () => {
    expect(slugify("Деньги & Tax")).toBe("dengi-tax");
    expect(chatNum("c_000214")).toBe(214);
  });
  test("seed fences content and stays bounded", () => {
    const seed = buildSeed({
      name: "Budget",
      identity: "role ```x```",
      notes: [],
      state: "",
      bindings: [],
      projectName: () => null,
    });
    expect(seed).toContain("````\nrole ```x```\n````");
    expect(seed.length).toBeLessThan(16000);
  });
});

test("a failed turn takes its error from provider/error", () => {
  const out = reduceTurns([
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "f" }, data: {} },
    {
      seq: 2,
      type: "provider/error",
      scope: { kind: "turn", turnId: "f" },
      data: { message: "Provider error", detail: "There's an issue with the selected model" },
    },
    {
      seq: 3,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "f" },
      data: { status: "failed" },
    },
  ]);
  expect(out).toEqual([
    {
      turnId: "f",
      status: "failed",
      text: "",
      error: "There's an issue with the selected model",
      seq: 3,
      errorCategory: null,
      lastText: null,
    },
  ]);
});

describe("AGT-462: the owner's example (A1, display net)", () => {
  test("a retold card's comments keep their words, not their ids", () => {
    const ids = [
      "01DDDD0000DDDDDDDDDDDDDDD1",
      "01DDDD0000DDDDDDDDDDDDDDD2",
      "01DDDD0000DDDDDDDDDDDDDDD3",
      "01DDDD0000DDDDDDDDDDDDDDD4",
    ];
    const text = [
      "3. AGT-438, комментарии Dev Team",
      "",
      `${ids[0]} (01:20): «Жду результат CI».`,
      `${ids[1]} (01:37): сделал параллельный тред (36e443e в bb-plugin-vm, запушен, vm@0.1.10).`,
      `${ids[2]} (01:40, более новый, на него ссылается ${ids[3]}): поставлена beta.4.`,
    ].join("\n");
    const out = scrub(text);
    expect(PUBLIC_ID_PATTERN.test(out)).toBe(false);
    expect(out).toBe(
      [
        "3. AGT-438, комментарии Dev Team",
        "",
        "(01:20): «Жду результат CI».",
        "(01:37): сделал параллельный тред (36e443e в bb-plugin-vm, запушен, vm@0.1.10).",
        "(01:40, более новый): поставлена beta.4.",
      ].join("\n"),
    );
  });
  test("the desk seed holds the rule once, card keys allowed; a push shows a card as key and title", () => {
    const seed = buildSeed({
      name: "Desk",
      identity: "x",
      notes: [],
      state: "",
      bindings: [],
      projectName: () => null,
    });
    expect(seed.split("No internal codes").length).toBe(2);
    expect(seed).toContain("A card key (AGT-12) is not an identifier");
    expect(seed.length).toBeLessThanOrEqual(32_000);
    // A push shows a card line as its key and title.
    expect(plainTaskMentions('::task{key="agt-438" title="Chat screen"}\nDone.')).toBe(
      "AGT-438 · Chat screen\nDone.",
    );
    expect(plainTaskMentions('::task{key="AGT-455"}')).toBe("AGT-455");
    expect(pushBody('::task{key="AGT-455" title="Copy"}\nDone.')).toBe("AGT-455 · Copy Done.");
  });
});
