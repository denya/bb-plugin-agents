import { expect, test } from "bun:test";
import { missingFromMain } from "./releaseBetaCheck.ts";

test("AGT-438: a beta-only change blocks the release; bumps and dropped ones do not", () => {
  const beta = [
    { sha: "527b625aa", pid: "p1", subject: "Running tray: one line per work (AGT-438)" },
    { sha: "e98e39ebb", pid: "p2", subject: "Build private beta.23 with the AGT-438 running tray" },
    { sha: "8e01cffcc", pid: "p3", subject: "Keep the reading position (AGT-436)" },
    { sha: "457fdbcdd", pid: "p4", subject: "Fit the front-desk model name at 360 px (AGT-437)" },
    { sha: "3ee915bee", pid: "p5", subject: "Prepare private Agents beta.17 for AGT-430" },
  ];
  const pids = new Set(["p4"]);
  const subjects = new Set(["Keep the reading position (AGT-436)"]);
  expect(missingFromMain(beta, pids, subjects).map((c) => c.sha)).toEqual(["527b625aa"]);
  expect(missingFromMain(beta, pids, subjects, ["527b625"])).toEqual([]);
});
