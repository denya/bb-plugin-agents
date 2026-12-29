import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

// Prefixes ending in * cover a family. Other entries are exact names.
const areas = {
  routines: "routine* case* stalledDelivery pendingRoutines clock browserRoutineStart",
  probes: "probe* classifier* sources* inbox* watchdog decisionMaker tgLive tgWatch waWatch",
  desk: "desk* homeAgent homeGuard retiredDesks acp* agentWorkerModel outbox pick retryEntry selfModel timers turnRun turns wake*",
  workers:
    "worker* eventsUnread spawn* homeFolder delegate superDelegate background verify computer browserQueue check checkPages disposed fallback followup recovery refusedStart deliveredWork startErrors startMark tokenMetrics tokenUsage liveStatus threadMessage",
  access:
    "access* blocked bans banCheck permission authority toolGate owner behalf writer* foreign* agentCreate agentDeleteGuard agentImport bindings checkModel folder* hookCleanup pluginTeam quietTest selfIdentity userApprovedChange userConsent writeWhere",
  routing:
    "briefRecord* wholeDelivery startPlanner continuedWork completeReview latestInstructionCheck route* send workSend question* handoff* handover quoteTrust shownReplyWhole linkedDialogue deferredFiles prerequisiteComment deferredParts ledger after chain exchange card* approvalExplain ask reply* mention agentRequest agent-delegation task-delivery agentCard deliveryTracker handedOff limits longReturn nativeQuestion nativeQuestionFollowUp pause progress push pushAudience recordedEvents refetch requestUserMessages requestLife resultCheck review silent sinkGuard steps taskLifeTable waiting",
  memory:
    "notes* memsync recall* store matter* identity seed hindsight migrate dataFence deepArchive threadAgentDeep",
  ui: "composer* chat* panel runningBar menu* sidebar* sectionMove stars starImage reorder order unread* rowMark agentNav agentOrder agentSearch landingFollow peerLine resultPreview peerStack exchangeGroup taskMention switcherKey circles threadsByAgent uploadCard digestNudge vis uiRpcInput houseWorks houseView houseThreads houseStars",
  cli: "cli* readOnlyCommand doctor tasks agentSkills pluginSkills presets",
  release:
    "release* cleanTree guard privacy english language* plainLine pure branchCheck errorText localLinks maskSecrets metrics approvalExpiry houseStatus",
};

const e2e = ["route-flow", "routineCross", "superDelegate", "chain", "turnRun", "deskProvider"];

export function testPlan() {
  const tests = [...new Bun.Glob("**/*.test.ts").scanSync({ cwd: resolve(root, "lib") })].sort();
  const names = Object.keys(areas);
  const plan = new Map(names.map((name) => [name, [] as string[]]));
  plan.set("e2e", []);
  const rules = Object.values(areas).map((patterns) => patterns.split(" "));
  for (const file of tests) {
    const stem = file.slice(0, -".test.ts".length);
    const matches = names.filter((_, i) =>
      rules[i]?.some((rule) =>
        rule.endsWith("*") ? stem.startsWith(rule.slice(0, -1)) : stem === rule,
      ),
    );
    if (matches.length !== 1)
      throw new Error(`${file}: expected one test area, got ${matches.join(", ") || "none"}`);
    const area = matches[0];
    if (area) plan.get(area)?.push(`lib/${file}`);
    if (e2e.includes(stem)) plan.get("e2e")?.push(`lib/${file}`);
  }
  return plan;
}

if (import.meta.main) {
  const plan = testPlan();
  const area = process.argv[2];
  if (!area) for (const [name, files] of plan) console.log(`${name}\t${files.length} files`);
  else {
    const files = plan.get(area);
    if (!files?.length) throw new Error(`Unknown or empty test area: ${area}`);
    const run = Bun.spawnSync([process.execPath, "test", "--parallel", ...files], {
      cwd: root,
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exit(run.exitCode ?? 1);
  }
}
