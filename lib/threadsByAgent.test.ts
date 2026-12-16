// B-073 (AGT-69): one agent's matters and threads, by project.

import { expect, test } from "bun:test";
import { groupByProject } from "./threadsByAgent.ts";

test("rows group by project, newest first; a thread that is also a matter shows once", () => {
  const g = groupByProject([
    { threadId: "a", title: "Boiler Ivanov", project: "Clients", at: "2026-12-01", kind: "matter" },
    { threadId: "b", title: "Build", project: "Plugin", at: "2026-12-02", kind: "thread" },
    { threadId: "a", title: "Boiler Ivanov", project: "Clients", at: "2026-11-30", kind: "thread" },
    { threadId: "c", title: "Fees", project: "Clients", at: "2026-11-29", kind: "thread" },
    { threadId: null, title: "Draft", project: "", at: "2026-11-28", kind: "matter" },
  ]);
  expect(g.map((x) => [x.project, x.rows.map((r) => r.title)])).toEqual([
    ["Plugin", ["Build"]],
    ["Clients", ["Boiler Ivanov", "Fees"]],
    ["", ["Draft"]],
  ]);
});
