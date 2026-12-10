// AGT-467 (D-088): "Move to section" for every thread. BB's own entry covers a
// shown top-level thread; this plugin's entry covers the rest (child threads,
// hidden ones), and moves them the way BB's own drag does: unpin, file in the
// section, show, out from under its parent.

export const NO_SECTION = "__threads";

export interface MovableThread {
  parentThreadId: string | null;
  archivedAt: number | string | null;
  pinnedAt: number | string | null;
  sectionId: string | null;
}

/** Whether this plugin's entry shows, and which choice is current; null leaves it to BB. */
export function sectionMoveEntry(
  t: MovableThread,
  hidden: boolean,
): { current: string | null | undefined } | null {
  if (t.archivedAt !== null) return null;
  if (t.parentThreadId === null && !hidden) return null;
  // A child or a pinned thread is not in a section of the list: nothing is ticked.
  const current = t.parentThreadId === null && t.pinnedAt === null ? t.sectionId : undefined;
  return { current };
}

/** The writes BB's drag makes, in order. */
export function sectionMoveWrites(
  t: Pick<MovableThread, "parentThreadId" | "pinnedAt">,
  value: string,
): {
  unpin: boolean;
  update: { sectionId: string | null; visibility: "visible"; parentThreadId?: null };
} {
  return {
    unpin: t.pinnedAt !== null,
    update: {
      sectionId: value === NO_SECTION ? null : value,
      visibility: "visible",
      ...(t.parentThreadId !== null ? { parentThreadId: null } : {}),
    },
  };
}
