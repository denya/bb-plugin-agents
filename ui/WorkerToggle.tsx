// "Agents' threads" in BB's sidebar footer: one switch. On, BB's own thread
// list stops hiding the threads agents start for their work; off hides them
// again (lib/workerVisibility.ts). The same switch is in Settings → Agents.

import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { rpcContract } from "../contract.ts";
import { errorText } from "./shared.ts";

export function WorkerToggle(_: { dismiss: () => void }) {
  const settings = useSettings();
  const rpc = useRpc<typeof rpcContract>();
  const saved = settings.values?.showWorkerThreads === true;
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const on = pending ?? saved;
  const flip = () => {
    const next = !on;
    setPending(next);
    setError(null);
    rpc
      .call("workers.setShown", { on: next })
      .catch((e) => setError(errorText(e)))
      .finally(() => setPending(null));
  };
  return (
    <div className="flex flex-col gap-1 px-1 py-1">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        disabled={settings.isLoading || pending !== null}
        onClick={flip}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover disabled:opacity-60"
      >
        <span
          aria-hidden
          className={`flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors ${on ? "bg-foreground" : "bg-muted-foreground/30"}`}
        >
          <span
            className={`size-3 rounded-full bg-background shadow-sm transition-transform ${on ? "translate-x-3" : ""}`}
          />
        </span>
        <span className="min-w-0 flex-1">Show agents' threads in the list</span>
      </button>
      <p className="px-2 text-[11px] leading-4 text-muted-foreground">
        {on
          ? "Their work threads are in the list, grey, with the agent's name (Organize → Rows → Metadata)."
          : "Threads agents start for their work are hidden."}
      </p>
      {error ? (
        <p className="px-2 text-[11px] text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
