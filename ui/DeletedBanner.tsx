// AGT-122: right after a delete, the house says so and offers Restore in the
// page (the agent comes back archived), instead of a console command.

import { useRpc } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import type { rpcContract } from "../contract.ts";
import { setLastDeleted, useLastDeleted } from "./lastDeleted.ts";
import { errorText } from "./shared.ts";

const btn =
  "shrink-0 rounded-md px-2 py-1 text-sm font-medium hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";

export function DeletedBanner() {
  const rpc = useRpc<typeof rpcContract>();
  const gone = useLastDeleted();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!gone) return null;
  const restore = async () => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("agents.restore", { slug: gone.slug });
      setLastDeleted(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-2 mb-2 rounded-lg border border-border px-3 py-2 text-sm" role="status">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">«{gone.name}» was deleted.</span>
        <button type="button" className={btn} disabled={busy} onClick={() => void restore()}>
          Restore
        </button>
        <button
          type="button"
          className={`${btn} text-muted-foreground`}
          disabled={busy}
          onClick={() => setLastDeleted(null)}
        >
          Dismiss
        </button>
      </div>
      {error ? <p className="mt-1 text-xs text-destructive-text">{error}</p> : null}
    </div>
  );
}
