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

test("a test server with an agents folder of its own starts; an unknown data dir is no proof", () => {
  expect(
    foreignServerRefusal({ dataDir: "/tmp/cleanbb/data", agentsRoot: "/tmp/cleanbb/agents", home }),
  ).toBeNull();
  expect(
    foreignServerRefusal({ dataDir: null, agentsRoot: `${home}/.bb/agents`, home }),
  ).toBeNull();
});
