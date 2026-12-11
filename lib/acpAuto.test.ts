// Agents run in auto mode; an approval
// prompt is a bug. Reproduces Security's stuck card (pint_xxxxxxxxxx: Neon
// desk, tool_use agents_find, accept-edits) and checks that an ACP agent may
// start a worker on another provider when a clean request names it.

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { spawnModeFor } from "./permission.ts";
import { secretPath } from "./readOnlyCommand.ts";
import { ownToolCard } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import type { NoticeEntry, Task, UserEntry } from "./types.ts";

const CARD = {
  id: "pint_xxxxxxxxxx",
  status: "pending",
  origin: { kind: "provider", providerId: "acp-antigravity" },
  payload: {
    kind: "approval",
    subject: { kind: "tool_use", itemId: "da526b8e44-i2", tool: "agents_find" },
    reason: null,
    availableDecisions: ["allow_once", "deny"],
  },
};

async function world() {
  const resolves: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    interactions: {
      list: async () => [],
      resolve: async (a: Record<string, unknown>) => {
        resolves.push(a);
        return {};
      },
    },
  });
  const notices = () =>
    rt.store.view("s").filter((e): e is NoticeEntry => e.kind === "notice") as NoticeEntry[];
  return { rt, resolves, notices };
}

test("Security's card: an ACP card for the plugin's own agents_find in a desk is allowed at once, no notice", async () => {
  const { rt, resolves, notices } = await world();
  rt.onInteractionPending({ id: "thr_fd" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toEqual([
    {
      threadId: "thr_fd",
      interactionId: "pint_xxxxxxxxxx",
      resolution: { decision: "allow_once", grantedPermissions: null },
    },
  ]);
  expect(notices()).toEqual([]);
});

test("AGT-314 native approvals are declined in the front desk and untouched in ordinary threads", async () => {
  const { rt, resolves, notices } = await world();
  const native = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "command", command: "pwd" } },
  };
  rt.onInteractionPending({ id: "thr_fd" } as never, native as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toEqual([
    {
      threadId: "thr_fd",
      interactionId: CARD.id,
      resolution: { decision: "deny" },
    },
  ]);
  expect(notices()).toEqual([]);
  rt.onInteractionPending({ id: "thr_plain" } as never, native as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toHaveLength(1);
});

test("the same in a worker thread: the work does not wait on the user", async () => {
  const { rt, resolves } = await world();
  const task = {
    ref: "t_acpw01",
    title: "Audit",
    state: "running",
    threadId: "thr_w",
    revision: 1,
    needsYou: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  rt.onInteractionPending({ id: "thr_w" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toHaveLength(1);
  expect(task.state).toBe("running");
  expect(task.needsYou).toBeNull();
});

test("only the plugin's own tools from a provider: a shell command or a plugin card is not allowed here", () => {
  expect(ownToolCard(CARD)).toBe(true);
  const shell = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "command", command: "rm -rf x" } },
  };
  expect(ownToolCard(shell)).toBe(false);
  const other = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "tool_use", tool: "browser_fill_secret" } },
  };
  expect(ownToolCard(other)).toBe(false);
  expect(ownToolCard({ ...CARD, origin: { kind: "plugin" } })).toBe(false);
});

test("an ACP desk runs in Antigravity's own auto mode; a Claude desk keeps the setting", async () => {
  const { rt } = await world();
  expect(rt.deskMode("acp-antigravity")).toBe("auto");
  expect(rt.deskMode("claude-code")).toBe(rt.settings.frontDeskPermissionMode);
  const sdk = {
    providers: {
      list: async () => [
        { id: "acp-antigravity", capabilities: { permissionModes: ["accept-edits", "full"] } },
      ],
      models: async () => ({
        models: [
          {
            id: "gemini-4-neon",
            model: "gemini-4-neon",
            isDefault: true,
            sessionOptions: [
              {
                id: "mode",
                type: "select",
                category: "mode",
                values: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }],
              },
            ],
          },
        ],
      }),
    },
  };
  const fit = await spawnModeFor(
    { sdk, primaryHostId: "host_1" } as never,
    "acp-antigravity",
    "gemini-4-neon",
    rt.deskMode("acp-antigravity"),
  );
  expect(fit).toEqual({ permissionMode: "accept-edits", sessionOptions: { mode: "auto" } });
});

test("a Neon agent asked cleanly may start an Opus worker on claude-code; a say-begun request may not", async () => {
  const { rt } = await fakeRuntime({});
  setReturnScheduler(() => undefined);
  for (const slug of ["lead", "security"])
    await rt.store.create(newAgentJson({ slug, name: slug }), "Rules.");
  rt.store.require("security").agent.model = {
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoning: "high",
  };
  const turn = async (origin?: "say") => {
    const e = (await rt.store.append("security", {
      kind: "user",
      text: "Audit the release diff",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender: {
        kind: "agent",
        slug: "lead",
        exchange: {
          id: "x_audit1",
          asker: "lead",
          depth: 1,
          chain: ["lead", "security"],
          ...(origin ? { origin } : {}),
        },
      },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    })) as UserEntry;
    startTurn(rt.store.require("security").agent.frontDesk, e.id);
  };
  const opus = { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" };
  await turn();
  expect(exchangeRefusal(rt, "security", "agents_task_start", opus)).toBeNull();
  await turn("say");
  expect(exchangeRefusal(rt, "security", "agents_task_start", opus)).toContain(
    "only the user picks",
  );
  // AGT-444 (C): another agent's request never proposes a continuation.
  expect(exchangeRefusal(rt, "security", "agents_propose_continuation", {})).toContain(
    "only on the user's own message",
  );
});

// AGT-513: Security's desk on Neon (antigravity-plus) asked to read its skill
// file and the plugin refused, so it took no work. A desk may read a file whose
// full path holds no secret. The card carries only the file's name; the path is
// in the thread's fileRead event with the same item id.

/** A real file under a throwaway folder; the path stands in for the live one. */
async function file(rel: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "agents-read-")), rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "x");
  return path;
}

const fileRead = (id: string, path: string) => ({
  type: "item/started",
  data: { item: { type: "fileRead", id, path, status: "pending" } },
});

/** The plugin's decision on a Neon desk's read card, given the thread's events. */
async function deskReads(name: string, events: () => Promise<unknown[]>) {
  const decisions: string[] = [];
  const { rt } = await fakeRuntime({
    interactions: {
      list: async () => [],
      resolve: async (a: { resolution: { decision: string } }) => {
        decisions.push(a.resolution.decision);
        return {};
      },
    },
    events: { list: events },
  });
  // The live card's shape: no availableDecisions, only the file's name.
  const card = {
    id: "pint_read000001",
    status: "pending",
    origin: { kind: "provider", providerId: "antigravity-plus" },
    payload: {
      kind: "approval",
      subject: { kind: "tool_use", itemId: "item-2", tool: "read", presentation: { title: name } },
      reason: null,
    },
  };
  rt.onInteractionPending({ id: "thr_fd", providerId: "antigravity-plus" } as never, card as never);
  await rt.store.run("s", async () => undefined);
  return decisions;
}

const reading = (path: string) =>
  deskReads(basename(path), async () => [
    fileRead("item-9", "/elsewhere/other.md"),
    fileRead("item-2", path),
  ]);

test("AGT-513 the Neon desk reads its skill and a tool schema: allowed once", async () => {
  for (const rel of ["skills/agent-teamwork/SKILL.md", "mcp/bb-bridge/agents_task_start.json"])
    expect(await reading(await file(rel))).toEqual(["allow_once"]);
});

test("AGT-513 a key or .env file is refused, also through a link with a plain name", async () => {
  for (const rel of [".ssh/id_ed25519", "app/.env"])
    expect(await reading(await file(rel))).toEqual(["deny"]);
  const key = await file(".ssh/config");
  const link = join(dirname(dirname(key)), "notes.md");
  await symlink(key, link);
  expect(await reading(link)).toEqual(["deny"]);
});

test("AGT-513 no full path, no read: no event, a failed lookup, no such file, a folder", async () => {
  const skill = await file("skills/x/SKILL.md");
  expect(await deskReads("SKILL.md", async () => [])).toEqual(["deny"]);
  expect(await deskReads("SKILL.md", async () => [fileRead("item-9", skill)])).toEqual(["deny"]);
  expect(
    await deskReads("SKILL.md", async () => {
      throw new Error("offline");
    }),
  ).toEqual(["deny"]);
  expect(await reading("skills/x/SKILL.md")).toEqual(["deny"]);
  expect(await reading(join(dirname(skill), "gone.md"))).toEqual(["deny"]);
  expect(await reading(dirname(skill))).toEqual(["deny"]);
});

test("AGT-513 which paths hold a secret", () => {
  for (const path of [
    "/h/.gemini/antigravity-cli/mcp/bb-bridge/agents_my_model.json",
    "/h/.bb/runtime/global-skills/a1/skills/secrets/SKILL.md",
    "/h/.claude/skills/1password-environments/SKILL.md",
    "/h/.bb/agents/security/notes.md",
    "/h/code/app/src/environment.ts",
    "/h/code/app/src/keys.ts",
  ])
    expect([path, secretPath(path)]).toEqual([path, false]);
  for (const path of [
    "/h/.ssh/id_ed25519",
    "/h/.SSH/config",
    "/h/.ssh/SKILL.md",
    "/h/.aws/config",
    "/h/.config/gcloud/configurations/config_default",
    "/h/.config/gh/hosts.yml",
    "/h/.gnupg/pubring.kbx",
    "/h/.kube/config",
    "/h/.docker/config.json",
    "/h/.azure/profile.json",
    "/h/Library/Keychains/login.keychain-db",
    "/h/.netrc",
    "/h/.npmrc",
    "/h/.pypirc",
    "/h/app/.env",
    "/h/app/.env.local",
    "/h/.config/tool/telegram.env",
    "/h/app/.envrc",
    "/h/tls/server.pem",
    "/h/tls/server.key",
    "/h/keys/id_rsa_4096",
    "/h/keys/id_ecdsa.pub",
    "/h/.gemini/oauth_creds.json",
    "/h/.codex/auth.json",
    "/h/.claude/.credentials.json",
    "/h/app/client_secret_1.json",
    "/h/app/secrets/db.yml",
    "/h/.vault-token",
    "/h/vault/1password-export.csv",
  ])
    expect([path, secretPath(path)]).toEqual([path, true]);
});

test("AGT-513 Security stays on Neon: its desk starts on antigravity-plus in auto", async () => {
  const spawns: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    {
      spawn: async (a: Record<string, unknown>) => {
        spawns.push(a);
        return { id: "thr_neon", providerId: a.providerId };
      },
      list: async () => [],
      queuedMessages: { list: async () => [] },
    },
    {
      providers: {
        list: async () => [
          {
            id: "antigravity-plus",
            capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
          },
        ],
        models: async () => ({
          models: [{ id: "gemini-4-neon", model: "gemini-4-neon", sessionOptions: [] }],
          modelLoadError: null,
        }),
      },
    },
  );
  expect(rt.deskMode("antigravity-plus")).toBe("auto");
  expect(rt.deskMode("claude-code")).toBe(rt.settings.frontDeskPermissionMode);
  const record = rt.store.require("s");
  record.agent.model = { provider: "antigravity-plus", model: "gemini-4-neon", reasoning: "high" };
  record.agent.frontDesk.threadId = null;
  await rt.chatSend("s", {
    clientKey: "ck_0000000000000001",
    text: "Audit the release",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  rt.dispose();
  expect(spawns).toHaveLength(1);
  expect(spawns[0]).toMatchObject({
    providerId: "antigravity-plus",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    permissionMode: "auto",
  });
  expect(spawns[0]).not.toHaveProperty("sessionOptions");
});
