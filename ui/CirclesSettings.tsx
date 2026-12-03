import { useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { rpcContract } from "../contract.ts";
import { errorText } from "./shared.ts";

const select = "min-h-10 max-w-full rounded-md border border-border bg-background px-2 text-sm";
const chip =
  "min-h-10 max-w-full rounded-md border border-border px-2 text-sm [overflow-wrap:anywhere]";

export function CirclesSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const query = useRpcQuery({ contract: rpcContract, method: "circles.list", input: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (save: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await save();
      await query.refetch();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const data = query.data;
  if (!data)
    return (
      <p className="text-sm text-muted-foreground">
        {query.error ? errorText(query.error) : "Loading circles…"}
      </p>
    );
  const configuredLinks = data.sections.some((section) => section.writesTo !== undefined);
  const communicators = new Set(data.sections.map((section) => section.communicator));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <label className="flex min-w-0 flex-col gap-1 text-sm font-medium">
          Personal bot
          <select
            className={select}
            value={data.personalBot}
            disabled={busy}
            onChange={(e) => {
              const personalBot = e.target.value;
              void change(() => rpc.call("circles.settings", { personalBot }));
            }}
          >
            <option value="">None</option>
            {data.agents
              .filter((agent) => !communicators.has(agent.slug))
              .map((agent) => (
                <option key={agent.slug} value={agent.slug}>
                  {agent.name}
                </option>
              ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-sm font-medium">
          Request checks
          <select
            className={select}
            value={data.mode}
            disabled={busy}
            onChange={(e) => {
              const mode = e.target.value === "enforce" ? "enforce" : "log-only";
              void change(() => rpc.call("circles.settings", { mode }));
            }}
          >
            <option value="log-only">Log only</option>
            <option value="enforce" disabled={!configuredLinks}>
              Enforce
            </option>
          </select>
        </label>
      </div>
      {error ? (
        <p role="alert" className="break-words text-sm text-destructive-text">
          {error}
        </p>
      ) : null}
      {data.sections.length === 0 ? (
        <p className="text-sm text-muted-foreground">Create a section for each circle in Agents.</p>
      ) : null}
      {data.sections.map((circle) => {
        const members = data.agents.filter((agent) => agent.sectionId === circle.id);
        const choices = members.filter((agent) => agent.slug !== data.personalBot);
        const communicatorExists = choices.some((agent) => agent.slug === circle.communicator);
        return (
          <section
            key={circle.id}
            className="min-w-0 space-y-3 rounded-lg border border-border p-3"
          >
            <h3 className="text-sm font-semibold [overflow-wrap:anywhere]">
              {circle.name}{" "}
              <span className="font-normal text-muted-foreground">· {members.length}</span>
            </h3>
            <label className="flex min-w-0 flex-col gap-1 text-sm">
              Communicator
              <select
                aria-label={`Communicator for ${circle.name}`}
                className={select}
                value={
                  circle.communicator === null
                    ? "__none__"
                    : communicatorExists
                      ? circle.communicator
                      : ""
                }
                disabled={busy}
                onChange={(e) => {
                  const communicator = e.target.value === "__none__" ? null : e.target.value;
                  void change(() => rpc.call("circles.save", { circle: circle.id, communicator }));
                }}
              >
                <option value="" disabled>
                  Choose an agent
                </option>
                <option value="__none__">None</option>
                {choices.map((agent) => (
                  <option key={agent.slug} value={agent.slug}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
            {circle.communicator === null ? (
              <p className="text-xs text-destructive-text">
                No communicator. This circle is closed to new requests from other circles when
                enforcement is on.
              </p>
            ) : circle.communicator && !communicatorExists ? (
              <p className="text-xs text-muted-foreground">
                The configured communicator is unavailable.
              </p>
            ) : null}
            <div className="space-y-1">
              <p className="text-sm">Writes to</p>
              <div className="flex flex-wrap gap-1.5">
                {data.sections
                  .filter((target) => target.id !== circle.id)
                  .map((target) => {
                    const on = circle.writesTo?.includes(target.id) ?? false;
                    return (
                      <button
                        key={target.id}
                        type="button"
                        className={`${chip} ${on ? "bg-secondary text-foreground" : "text-muted-foreground"}`}
                        aria-pressed={on}
                        aria-label={`${circle.name} writes to ${target.name}`}
                        disabled={busy}
                        onClick={() =>
                          void change(() =>
                            rpc.call("circles.save", {
                              circle: circle.id,
                              link: { circle: target.id, on: !on },
                            }),
                          )
                        }
                      >
                        {target.name}
                      </button>
                    );
                  })}
                {circle.writesTo === undefined ? (
                  <button
                    type="button"
                    className={chip}
                    disabled={busy}
                    onClick={() =>
                      void change(() =>
                        rpc.call("circles.save", { circle: circle.id, noLinks: true }),
                      )
                    }
                  >
                    Set no links
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
