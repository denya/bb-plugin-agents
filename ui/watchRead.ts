import { placement, ReadClock } from "../lib/unread.ts";

export function watchRead(
  scrollRef: { readonly current: HTMLElement | null },
  unreadIdsRef: { current: Set<string> },
  commitRead: (ids: string[]) => void,
) {
  // One deadline for the nearest visible end. A new measurement never
  // postpones an existing dwell, even during continuous scrolling.
  const clock = new ReadClock();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const reset = () => {
    clearTimeout(timer);
    clock.retain(new Set());
  };
  const measure = () => {
    if (disposed) return;
    clearTimeout(timer);
    const root = scrollRef.current;
    const ids = unreadIdsRef.current;
    if (!root || !ids.size || document.visibilityState !== "visible" || !document.hasFocus())
      return reset();
    const now = performance.now();
    const box = root.getBoundingClientRect();
    const all = Array.from(root.querySelectorAll<HTMLElement>("[data-entry]"));
    const tracked = new Set<string>();
    all.forEach((el, i) => {
      const id = el.dataset.entry;
      if (!id || !ids.has(id) || el.dataset.unread !== "1") return;
      tracked.add(id);
      let j = i + 1;
      while (j < all.length && el.contains(all[j] ?? null)) j++;
      const nextTop = all[j]?.getBoundingClientRect().top ?? null;
      clock.observe(id, placement(el.getBoundingClientRect(), box, nextTop), now);
    });
    clock.retain(tracked);
    const done = clock.tick(now, true);
    if (done.length) {
      unreadIdsRef.current = new Set([...ids].filter((id) => !done.includes(id)));
      commitRead(done);
    }
    const deadline = clock.nextDeadline();
    if (deadline !== null)
      timer = setTimeout(measure, Math.max(0, Math.ceil(deadline - performance.now())));
  };

  window.addEventListener("blur", reset);
  window.addEventListener("focus", measure);
  document.addEventListener("visibilitychange", measure);
  return {
    measure,
    dispose: () => {
      disposed = true;
      reset();
      window.removeEventListener("blur", reset);
      window.removeEventListener("focus", measure);
      document.removeEventListener("visibilitychange", measure);
    },
  };
}
