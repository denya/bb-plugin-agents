// AGT-122: the agent deleted last in this page session, so the house can offer
// Restore right after a delete (the agent panel is gone by then).

import { useSyncExternalStore } from "react";

export interface Deleted {
  slug: string;
  name: string;
}

let current: Deleted | null = null;
const listeners = new Set<() => void>();

export function setLastDeleted(d: Deleted | null): void {
  current = d;
  for (const l of listeners) l();
}

export function useLastDeleted(): Deleted | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => null,
  );
}
