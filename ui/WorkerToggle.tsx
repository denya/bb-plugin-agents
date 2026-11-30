// "Agents' threads" in BB's sidebar footer: one click flips the switch. On,
// BB's own thread list stops hiding the threads agents start for their work;
// the next click hides them again (lib/workerVisibility.ts). The list updates
// by itself. The same switch is in Settings → Agents.
//
// The footer's plain action gets no hooks, so this is a disclosure that flips
// the setting as it opens and closes at once.

import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef } from "react";
import type { rpcContract } from "../contract.ts";

/** A second mount right after a flip (React dev double effects) does nothing. */
let lastFlip = 0;

export function WorkerToggle({ dismiss }: { dismiss: () => void }) {
  const settings = useSettings();
  const rpc = useRpc<typeof rpcContract>();
  const done = useRef(false);
  const values = settings.values;
  useEffect(() => {
    if (done.current || !values) return;
    done.current = true;
    if (Date.now() - lastFlip > 800) {
      lastFlip = Date.now();
      void rpc
        .call("workers.setShown", { on: values.showWorkerThreads !== true })
        .catch((e) => console.warn("agents: show/hide work threads failed", e));
    }
    dismiss();
  }, [values, rpc, dismiss]);
  return null;
}
