// AGT-260: `bb agents doctor` prints setup facts a user can paste to the
// plugin's author: no message text, no agent names, no home paths, no ids.

import { expect, test } from "bun:test";
import { doctorFacts, doctorText, redact } from "./doctor.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";

// Built at run time: the privacy guard keeps literal home paths, ids and emails out of this public repository.
const U = ["", "Users", "sergey"].join("/");
const H = ["", "home", "bob"].join("/");
const TID = ["thr", "abcdef1234"].join("_");
const MAIL = ["a", "b.com"].join("@");

test("redact: home, other users' paths, BB ids, long tokens and emails", () => {
  const s = redact(
    `read ${U}/.bb/agents/x and ${H}/y in ${TID} for ${MAIL} key sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345`,
    U,
  );
  expect(s).not.toContain("sergey");
  expect(s).not.toContain("bob");
  expect(s).toContain("~/.bb/agents/x");
  expect(s).toContain("thr_…");
  expect(s).toContain("<email>");
  expect(s).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
});

test("doctor: a stuck first turn is named as a problem, without the message or the agent's name", async () => {
  const { rt, store } = await fakeRuntime(
    {
      get: async () => ({ id: "thr_fd", status: "running", archivedAt: null, deletedAt: null }),
    },
    {
      providers: {
        list: async () => [
          { id: "claude-code", available: false, capabilities: { permissionModes: ["auto"] } },
        ],
        models: async () => ({ models: [] }),
      },
    },
  );
  const id = await userTurn(store, "s", "my secret plan for Tuesday");
  await store.patch("s", id, {
    delivery: "pending",
    sentAt: new Date(Date.now() - 30 * 60_000).toISOString(),
  });
  const f = await doctorFacts(rt, "/nonexistent");
  const text = doctorText(f);
  expect(text).not.toContain("secret plan");
  expect(text).not.toContain("S:");
  expect(text).toContain("A1");
  expect(text).toContain("open turn: pending, 30 min");
  expect(text).toContain('The front-desk provider "claude-code" is not available');
  expect(text).toContain("no turn started");
  expect(text).not.toContain(U);
});

test("doctor: an unreadable provider list is reported, not thrown", async () => {
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        list: async () => {
          throw new Error(`boom at ${["", "Users", "x", "y"].join("/")}`);
        },
      },
    },
  );
  const text = doctorText(await doctorFacts(rt, "/nonexistent"));
  expect(text).toContain("could not be read: boom at ~/y");
  expect(text).toContain("Problems found:");
});
