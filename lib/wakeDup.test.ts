// AGT-448 (D-070): what counts as a wake reply that only retells its card, and
// the note refusal in a wake that no longer asks the user to repeat.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { remember, rememberArgs } from "./tasks.ts";
import { numbersOf, repeatsCard, wakeRepeat } from "./wakeDup.ts";

const CARD = {
  text: "Totals.\n\n| Item | Sum |\n|---|---|\n| **Item A** | 1 351,75 |\n| Item B | 220.10 |\n| Item C | 75.00 |",
};

test("numbers and rows are compared after NBSP, decimal comma and bold are cleaned", () => {
  expect(numbersOf("1 351,75 and 1351.75, `9999` 7")).toEqual(["1351.75", "1351.75"]);
  const reply =
    "Sums:\n\n| Item | Sum |\n|---|---|\n| Item A | 1351.75 |\n| Item B | 220.10 |\n| Item C | 75.00 |";
  // "1351.75" in a cell is another row text than "1 351,75": rows match only as written.
  expect(wakeRepeat(reply, CARD)).toMatchObject({
    rows: 3,
    rowsCovered: 2,
    nums: 3,
    numsCovered: 3,
  });
  expect(repeatsCard(wakeRepeat(reply, CARD))).toBe(false);
  const same = CARD.text.replace("**Item A**", "Item A").replace("1 351,75", "1 351,75");
  expect(repeatsCard(wakeRepeat(same, CARD))).toBe(true);
  // A new number, a link or a question makes it more than a retelling.
  expect(repeatsCard(wakeRepeat(`${same}\n\nTotal 9 100.00, 4 200.00, 1 700.00`, CARD))).toBe(
    false,
  );
  expect(repeatsCard(wakeRepeat(`${same}\n\nhttps://example.com/x`, CARD))).toBe(false);
  expect(repeatsCard(wakeRepeat(`${same}\n\nFile it?`, CARD))).toBe(false);
});

test("a note refused in a wake keeps working notes and never asks the user to repeat", async () => {
  const { rt } = await fakeRuntime({});
  rt.store.require("s").agent.frontDesk.turnEntryId = "wake:t_test01:1";
  const note = remember(
    rt,
    "s",
    rememberArgs({ target: "note", op: "add", text: "Item A first." }),
  );
  await expect(note).rejects.toThrow(/Do not ask the user to repeat/);
  await expect(note).rejects.not.toThrow(/or ask the user/);
  await remember(rt, "s", rememberArgs({ target: "working", op: "append", text: "Item A first" }));
  expect(await rt.store.readFileText("s", "state")).toContain("Item A first");
});
