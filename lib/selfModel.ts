/**
 * (B-187) An agent changes its own model or
 * restarts its own session only on the user's own message in its chat, in a
 * turn nothing else's text has entered. Another agent (a delegate too), a
 * wake, a say message or a worker cannot.
 *
 * Owner 02.12 (amends the above): the user's own words quoted by the plugin in
 * another agent's request, and a super delegate's direct request, count too.
 */
import { userSayOfTurn } from "./delegate.ts";
import { userCommandTurn } from "./exchange.ts";
import { type AgentSummary, setAgentPick, updateAgent } from "./ops.ts";
import type { Runtime } from "./runtime.ts";

export interface OwnModelArgs {
  provider?: string | undefined;
  model?: string | undefined;
  reasoning?: string | undefined;
  restart?: boolean | undefined;
  /** AGT-310: desk (default) or the agent's workers. */
  for?: "desk" | "workers" | undefined;
  /** With for: workers, back to the plugin default. */
  default?: boolean | undefined;
}

export async function setOwnModel(
  rt: Runtime,
  slug: string,
  args: OwnModelArgs,
): Promise<{
  model: AgentSummary["defaultModel"] | null;
  session: string;
  mode: string;
  workers?: string;
}> {
  // Owner 02.12: also the user's words quoted in another agent's request, or a super delegate's request.
  if (!userCommandTurn(rt, slug) && !userSayOfTurn(rt, slug))
    throw new Error(
      "Refused: only the user's own message (or their words quoted by another agent, or a super delegate's request) can change your model or restart you. Tell them it stays as it is.",
    );
  if (args.for === "workers") {
    if (!args.default && !args.model)
      throw new Error("Give the model (provider and reasoning optional), or default: true.");
    const s = await updateAgent(rt, {
      slug,
      workerModel: args.default
        ? null
        : {
            ...(args.provider ? { provider: args.provider } : {}),
            model: args.model as string,
            ...(args.reasoning ? { reasoning: args.reasoning } : {}),
          },
    });
    await rt.store.run(slug, () =>
      rt.store.appendLog(
        slug,
        `worker model set by the agent at the user's request: ${s.ownWorkerModel ? `${s.workerModel.providerId}/${s.workerModel.model}:${s.workerModel.reasoningLevel}` : "plugin default"}`,
      ),
    );
    const w = s.workerModel;
    return {
      model: null,
      session: "unchanged",
      mode: `workers ${rt.settings.workerPermissionMode}`,
      workers: `${[w.providerId, w.model, w.reasoningLevel].filter(Boolean).join(" / ") || "BB picks"} (${s.ownWorkerModel ? "agent" : "plugin default"})`,
    };
  }
  const changes = !!(args.provider || args.model || args.reasoning);
  if (!changes && !args.restart)
    throw new Error("Give provider, model and reasoning, or restart: true.");
  const before = rt.store.require(slug).agent.model;
  let summary: AgentSummary | null = null;
  if (changes) {
    const provider = args.provider ?? before?.provider ?? rt.settings.frontDeskProvider;
    const model = args.model ?? (args.provider ? undefined : before?.model);
    const reasoning = args.reasoning ?? before?.reasoning;
    if (!model || !reasoning)
      throw new Error("Give the model and reasoning too when you change the provider.");
    summary = await updateAgent(rt, { slug, model: { provider, model, reasoning } });
    // The composer's kept pick wins over the agent's model: clear it, or nothing changes.
    await setAgentPick(rt, slug, null);
  }
  await rt.store.run(slug, async () => {
    const a = rt.store.require(slug).agent;
    // A fresh session from the next message: a new model, or the restart asked for.
    if (a.frontDesk.threadId) a.seedDirty = true;
    await rt.store.saveAgent(slug);
    await rt.store.appendLog(
      slug,
      changes
        ? `model set by the agent at the user's request: ${a.model?.provider}/${a.model?.model}:${a.model?.reasoning}`
        : "restart asked by the user",
    );
  });
  const provider = summary?.defaultModel.providerId ?? rt.deskModel(slug, null).provider;
  return {
    model: summary?.defaultModel ?? null,
    session: "fresh from the next message",
    mode: `desk ${rt.deskMode(provider)}, workers ${rt.settings.workerPermissionMode}`,
  };
}
