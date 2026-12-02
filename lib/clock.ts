// AGT-264 (P0, 02.12): the routines service must stop within BB's 5 s teardown. On
// 02.12 a reload waited for a sweep in flight, BB marked the plugin degraded and the new
// generation never loaded, so `bb agents` was gone for 16 minutes. The clock now returns
// as soon as the signal aborts; a sweep in flight finishes on its own (a disposed runtime
// writes and sends nothing) and its error, if any, is only logged.

/** The promise's value, or undefined as soon as the signal aborts (the promise is not cancelled). */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return resolve(undefined);
        reject(err);
      },
    );
  });
}

/** Waits ms, or less when the signal aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    // The listener goes with the wait, so ticks do not pile them up.
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Every `everyMs` runs the ticks one after another until the signal aborts; returns at
 * once on abort, even mid-tick. A tick's error goes to `onError` and the clock goes on.
 */
export async function runClock(
  signal: AbortSignal,
  everyMs: number,
  ticks: ReadonlyArray<readonly [string, () => unknown]>,
  onError: (name: string, err: unknown) => void,
): Promise<void> {
  while (!signal.aborted) {
    await pause(everyMs, signal);
    for (const [name, tick] of ticks) {
      if (signal.aborted) return;
      try {
        await untilAborted(Promise.resolve().then(tick), signal);
      } catch (err) {
        onError(name, err);
      }
    }
  }
}
