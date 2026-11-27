// Starred messages and results (spec v3 10.2).

import type { PublicEntry, StarredJson } from "./types.ts";
import { withoutVis } from "./vis.ts";

export const STAR_KEY = /^e:(c_\d{6})$/;

export function setStar(
  file: StarredJson,
  key: string,
  starred: boolean,
  now = new Date().toISOString(),
): boolean {
  const has = file.items.some((i) => i.key === key);
  if (starred && !has) {
    file.items.push({ key, at: now });
    return true;
  }
  if (!starred && has) {
    file.items = file.items.filter((i) => i.key !== key);
    return true;
  }
  return false;
}

export interface StarRow {
  key: string;
  kind: "user" | "agent" | "result";
  text: string;
  by: string;
  title: string | null;
  ts: string;
  anchor: string;
}

/** Rows newest star first; keys whose entry is gone are dropped (spec 10.2). */
export function starRows(
  file: StarredJson,
  entries: readonly PublicEntry[],
  agentName: string,
): StarRow[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out: StarRow[] = [];
  for (const item of [...file.items].sort((a, b) => b.at.localeCompare(a.at))) {
    const id = STAR_KEY.exec(item.key)?.[1];
    const e = id ? byId.get(id) : undefined;
    if (!e || e.kind === "notice") continue;
    const text = withoutVis(e.text ?? "")
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, 2)
      .join("\n");
    if (e.kind === "user")
      out.push({
        key: item.key,
        kind: "user",
        text,
        by: "You",
        title: null,
        ts: e.ts,
        anchor: e.id,
      });
    else if (e.kind === "agent")
      out.push({
        key: item.key,
        kind: "agent",
        text,
        by: agentName,
        title: null,
        ts: e.ts,
        anchor: e.id,
      });
    else
      out.push({
        key: item.key,
        kind: "result",
        text,
        by: agentName,
        title: e.title,
        ts: e.ts,
        anchor: e.id,
      });
  }
  return out;
}
