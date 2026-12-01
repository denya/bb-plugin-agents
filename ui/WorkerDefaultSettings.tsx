// Plugin settings section: the default worker model, picked from the
// host's live provider and model catalog. Writes the three plugin settings
// defaultWorkerProvider / defaultWorkerModel / defaultWorkerReasoning.

import { useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { rpcContract } from "../contract.ts";
import { ProviderModelPicker } from "./ProviderModelPicker.tsx";
import { errorText } from "./shared.ts";

const btn =
  "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40";

export function WorkerDefaultSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "workerDefault.get", input: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const d = q.data;
  const save = async (input: { provider: string; model: string; reasoning: string }) => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("workerDefault.set", input);
      await q.refetch();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  if (!d)
    return (
      <p className="text-sm text-muted-foreground">{q.error ? errorText(q.error) : "Loading…"}</p>
    );
  const unset = !d.provider && !d.model && !d.reasoning;
  const alert =
    error ??
    (d.effective && d.effectiveError
      ? `The saved model does not work now: ${d.effectiveError} Pick another one.`
      : null);
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {d.effective ? (
          <ProviderModelPicker
            value={{
              providerId: d.effective.provider,
              model: d.effective.model,
              reasoningLevel: d.effective.reasoning || "medium",
            }}
            onChange={(v) =>
              void save({ provider: v.providerId, model: v.model, reasoning: v.reasoningLevel })
            }
            {...(d.primaryHostId
              ? { routing: { kind: "host" as const, hostId: d.primaryHostId } }
              : {})}
            disabled={busy}
            align="start"
          />
        ) : (
          <span className="text-sm text-muted-foreground">
            {d.effectiveError ?? "No provider is available right now."}
          </span>
        )}
        {unset ? null : (
          <button
            type="button"
            className={btn}
            disabled={busy}
            onClick={() => void save({ provider: "", model: "", reasoning: "" })}
          >
            Let BB pick
          </button>
        )}
      </div>
      <p className="break-words text-xs text-muted-foreground">
        {unset
          ? "Not chosen: BB uses the first available coding provider and its default model."
          : `Saved: ${d.summary}`}
      </p>
      {alert ? (
        <p className="break-words text-xs text-destructive-text" role="alert">
          {alert}
        </p>
      ) : null}
    </div>
  );
}
