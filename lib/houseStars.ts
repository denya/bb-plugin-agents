// AGT-627: the starred messages and results of every live agent in one list.
//
// Pure, and safe for the page's bundle: lib/panel.ts allStars gathers the input.

import type { StarRow } from "./stars.ts";
import type { StarredJson } from "./types.ts";

export interface StarsAgent {
  slug: string;
  name: string;
  archived: boolean;
  /** When each was starred. */
  stars: StarredJson["items"];
  /** The same rows the agent's own «Starred» part shows. */
  rows: readonly StarRow[];
}

/** A row of one agent's «Starred» part, with whose it is. */
export type HouseStar = StarRow & { slug: string; agent: string };

/** The newest star first, as in each agent's own part. */
export function houseStars(agents: readonly StarsAgent[]): HouseStar[] {
  return agents
    .filter((a) => !a.archived)
    .flatMap((a) => {
      const starred = new Map(a.stars.map((s) => [s.key, s.at]));
      return a.rows.map((row) => ({
        at: starred.get(row.key) ?? "",
        row: { ...row, slug: a.slug, agent: a.name },
      }));
    })
    .sort((x, y) => y.at.localeCompare(x.at) || x.row.slug.localeCompare(y.row.slug))
    .map((x) => x.row);
}
