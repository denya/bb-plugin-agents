// AGT-260: a test BB server with the real HOME must not open the real agents folder.

import { expect, test } from "bun:test";
import { foreignServerRefusal } from "./homeGuard.ts";

const home = ["", "Users", "someone"].join("/");

test("the main server on ~/.bb opens ~/.bb/agents", () => {
  expect(
    foreignServerRefusal({ dataDir: `${home}/.bb`, agentsRoot: `${home}/.bb/agents`, home }),
  ).toBeNull();
  expect(
    foreignServerRefusal({ dataDir: `${home}/.bb/`, agentsRoot: `${home}/.bb/agents/`, home }),
  ).toBeNull();
});

test("a test server on another data directory refuses the real agents folder", () => {
  const r = foreignServerRefusal({
    dataDir: "/tmp/cleanbb/data",
    agentsRoot: `${home}/.bb/agents`,
    home,
  });
  expect(r).toContain("does not start here");
  expect(r).toContain("agentsRoot");
});

test("a test server with an agents folder of its own starts", () => {
  expect(
    foreignServerRefusal({ dataDir: "/tmp/cleanbb/data", agentsRoot: "/tmp/cleanbb/agents", home }),
  ).toBeNull();
});

test("unknown data dir with the default folder refuses; with a folder of its own it starts", () => {
  expect(foreignServerRefusal({ dataDir: null, agentsRoot: `${home}/.bb/agents`, home })).toContain(
    "could not tell",
  );
  expect(
    foreignServerRefusal({ dataDir: null, agentsRoot: "/tmp/cleanbb/agents", home }),
  ).toBeNull();
});

test("case: ~/.BB/agents is the real folder on a case-insensitive disk", () => {
  expect(
    foreignServerRefusal({
      dataDir: "/tmp/cleanbb/data",
      agentsRoot: `${home}/.BB/Agents`,
      home,
      caseInsensitive: true,
    }),
  ).toContain("does not start here");
  expect(
    foreignServerRefusal({
      dataDir: `${home}/.BB`,
      agentsRoot: `${home}/.bb/agents`,
      home,
      caseInsensitive: true,
    }),
  ).toBeNull();
});
