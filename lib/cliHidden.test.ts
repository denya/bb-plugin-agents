// B-029 (AGT-24): the test-only send check is kept but not listed in the general help.

import { expect, test } from "bun:test";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";

test("bb agents check is hidden from help; the user's commands are not", async () => {
  const { rt } = await fakeRuntime({});
  const cmds = moreCommands(rt, (s: string) => s) as unknown as Record<
    string,
    { hidden?: boolean }
  >;
  expect(cmds.check?.hidden).toBe(true);
  expect(cmds.stats?.hidden).toBeFalsy();
  expect(cmds.set?.hidden).toBeFalsy();
});
