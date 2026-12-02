// B-011 (AGT-27): the scout. A cheap model reads the new messages a probe
// found and says, for each, whether it matters, which agent it is for and
// whether work already open (or finished lately) handles it. It answers only
// from closed lists the plugin hands it; anything else counts as «this agent,
// new work». It never acts: the probe decides from its verdicts, and an
// outage or an unreadable answer fires the run as before (RFC-0003 §5).

import { dataFence } from "./verify.ts";

export interface ScoutItem {
  /** The probe's message id («chat|message»). */
  id: string;
  chat: string;
  from: string;
  at: string;
  text: string;
}

export interface ScoutAgent {
  slug: string;
  name: string;
  role: string;
}

export interface ScoutWork {
  ref: string;
  agent: string;
  title: string;
  state: string;
  /** ISO: when it finished, or null while open. */
  finishedAt: string | null;
}

export interface ScoutVerdict {
  id: string;
  relevant: boolean;
  /** A slug from the list, or null for the probe's own agent. */
  agent: string | null;
  /** A ref from the list of the chosen agent's work, or null for new work. */
  ref: string | null;
}

const cut = (s: string, n: number) => {
  const a = [...s.replace(/\s+/g, " ").trim()];
  return a.length <= n ? a.join("") : `${a.slice(0, n - 1).join("")}…`;
};

export function scoutPrompt(c: {
  owner: ScoutAgent;
  watch: { title: string; brief: string };
  items: readonly ScoutItem[];
  agents: readonly ScoutAgent[];
  works: readonly ScoutWork[];
  /** AGT-27: messages the user marked not relevant before, as examples. */
  notRelevant?: readonly string[];
}): string {
  const f = dataFence();
  return [
    "You sort new messages for a personal assistant program. Do not use any tools. Read only what is below and answer with one JSON array, nothing else, one object per message id:",
    '[{"id": "<message id>", "relevant": true|false, "agent": "<agent slug from the list, or null>", "work": "<work ref from the list, or null>"}]',
    "",
    `relevant: true when the message is something «${c.owner.name}» (or another listed agent) should act on or know, as the watch below says; false for greetings, thanks, chatter, ads, automatic notices and anything already answered.`,
    "agent: the listed agent whose job the message is; null means the watching agent itself.",
    "work: when the message continues one listed work of that agent (the same client, case or thread of talk), its ref; null for something new. Never invent a slug or a ref.",
    "",
    f.intro,
    f.open,
    `Watching agent: ${c.owner.slug} — ${c.owner.name}: ${cut(c.owner.role, 300)}`,
    `What the watch is for: ${cut(c.watch.title, 120)}. ${cut(c.watch.brief, 600)}`,
    "",
    "Agents:",
    ...c.agents.map((a) => `- ${a.slug} — ${a.name}: ${cut(a.role, 200)}`),
    "",
    "Work open or finished in the last two days:",
    ...(c.works.length
      ? c.works.map(
          (w) =>
            `- ${w.ref} (agent ${w.agent}, ${w.finishedAt ? `finished ${w.finishedAt.slice(0, 16)}` : w.state}): ${cut(w.title, 160)}`,
        )
      : ["- none"]),
    ...(c.notRelevant?.length
      ? [
          "",
          "The user marked messages like these not relevant before; treat similar ones as not relevant:",
          ...c.notRelevant.map((x) => `- ${cut(x, 160)}`),
        ]
      : []),
    "",
    "New messages:",
    ...c.items.map(
      (i) =>
        `- id ${i.id} · chat «${cut(i.chat, 80)}» · from ${cut(i.from, 60)} · ${i.at}: ${cut(i.text, 800)}`,
    ),
    f.close,
  ].join("\n");
}

/**
 * The model's answer to verdicts, only for the asked ids and only with slugs
 * and refs from the lists; a ref that belongs to another agent than the one
 * chosen, or an unknown value, falls back to null. Ids it leaves out are absent.
 */
export function parseScout(
  text: string,
  known: { ids: readonly string[]; agents: readonly string[]; works: readonly ScoutWork[] },
): Map<string, ScoutVerdict> {
  const out = new Map<string, ScoutVerdict>();
  const at = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (at < 0 || end <= at) return out;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(at, end + 1));
  } catch {
    return out;
  }
  if (!Array.isArray(raw)) return out;
  const ids = new Set(known.ids);
  const agents = new Set(known.agents);
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ids.has(id) || out.has(id) || typeof o.relevant !== "boolean") continue;
    const agent = typeof o.agent === "string" && agents.has(o.agent) ? o.agent : null;
    const work = typeof o.work === "string" ? known.works.find((w) => w.ref === o.work) : undefined;
    const ref = work && (work.agent === agent || agent === null) ? work.ref : null;
    out.set(id, {
      id,
      relevant: o.relevant,
      agent: ref && agent === null ? (work?.agent ?? null) : agent,
      ref: o.relevant ? ref : null,
    });
  }
  return out;
}
