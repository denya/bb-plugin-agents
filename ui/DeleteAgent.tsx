// "Delete agent" for an archived agent (lib/deepArchive.ts): an inline
// confirmation, then the agent is gone from every list; its files stay.

import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../contract.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { setLastDeleted } from "./lastDeleted.ts";
import { errorText, PANEL_ID } from "./shared.ts";

const btn =
  "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40";
const action =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs disabled:opacity-40";

export function DeleteAgent({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!agent.archived) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("agents.delete", { slug: agent.slug });
      setLastDeleted({ slug: agent.slug, name: agent.name });
      navigate.toPluginPanel(PANEL_ID, { subPath: "", replace: true });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <div>
      {confirm ? (
        <fieldset className="rounded-lg border border-destructive/40 px-3 py-2">
          <legend className="sr-only">Confirm delete</legend>
          <p className="text-xs">
            Delete «{agent.name}»? It disappears from every list, and its routines never run again.
            Its files stay on disk: the agents list offers Restore right after.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={`${action} border-destructive/50 text-destructive-text`}
              onClick={() => void run()}
            >
              <Icon name="Trash2" className="size-3.5" />
              Delete
            </button>
            <button
              type="button"
              disabled={busy}
              className={action}
              onClick={() => setConfirm(false)}
            >
              Cancel
            </button>
          </div>
        </fieldset>
      ) : (
        <button
          type="button"
          className={`${btn} hover:text-destructive-text`}
          onClick={() => setConfirm(true)}
        >
          Delete agent
        </button>
      )}
      {error ? (
        <p className="text-xs text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
