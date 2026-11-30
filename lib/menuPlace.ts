// Where a popup menu goes, in window coordinates. Pure, so it is tested.

/** Where the popup goes: under the trigger, or above it when there is no room. */
export function placeMenu(
  trigger: { top: number; bottom: number; left: number; right: number },
  size: { width: number; height: number },
  view: { width: number; height: number },
  align: "start" | "end",
): { top: number; left: number } {
  const top =
    trigger.bottom + 4 + size.height > view.height - 8
      ? Math.max(8, trigger.top - 4 - size.height)
      : trigger.bottom + 4;
  const raw = align === "end" ? trigger.right - size.width : trigger.left;
  const left = Math.max(8, Math.min(raw, view.width - size.width - 8));
  return { top, left };
}
