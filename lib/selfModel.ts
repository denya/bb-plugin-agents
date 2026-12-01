/**
 * An agent may change its own model or mode when
 * the user asks for it. Only from the user's own message in the agent's chat;
 * another agent, a wake or a say message cannot do it.
 */
import { userTurn } from "./ask.ts";
import { type AgentSummary, updateAgent } from "./ops.ts";
import type { Runtime } from "./runtime.ts";

export async function setOwnModel(
  rt: Runtime,
  slug: string,
  args: { provider: string; model: string; reasoning: string },
): Promise<{ model: AgentSummary["defaultModel"]; note: string }> {
  if (!userTurn(rt, slug))
    throw new Error(
      "Refused: only the user's own message can change your model. Tell them it stays as it is.",
    );
  const out = await updateAgent(rt, {
    slug,
    model: { provider: args.provider, model: args.model, reasoning: args.reasoning },
  });
  await rt.store.run(slug, () =>
    rt.store.appendLog(
      slug,
      `model set by the agent at the user's request: ${args.provider}/${args.model}:${args.reasoning}`,
    ),
  );
  return {
    model: out.defaultModel,
    note: "Saved. Your next turn starts on it (a new session when the provider changes). Agents on ACP providers run in auto mode.",
  };
}
