import { useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { usePortalScopeProps } from "../lib/portal-scope.ts";
import { errorText } from "./shared.ts";

const select = "min-h-11 max-w-full rounded-md border border-border bg-background px-2 text-sm";
const chip =
  "min-h-11 max-w-full rounded-md border border-border px-2 text-sm [overflow-wrap:anywhere]";

export function CirclesSettings() {
  return <CirclesForm />;
}

function CirclesForm({ sectionId }: { sectionId?: string }) {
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

  const circles = sectionId
    ? data.sections.filter((section) => section.id === sectionId)
    : data.sections;

  return (
    <div className="min-w-0 space-y-4">
      {sectionId ? (
        <p className="text-sm text-muted-foreground">
          Request checks: {data.mode === "enforce" ? "Enforce" : "Log only"}
        </p>
      ) : (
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
      )}
      {error ? (
        <p role="alert" className="break-words text-sm text-destructive-text">
          {error}
        </p>
      ) : null}
      {circles.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {sectionId
            ? "This circle is no longer available."
            : "Create a section for each circle in Agents."}
        </p>
      ) : null}
      {circles.map((circle) => {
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
                <option value="__none__">None — open section</option>
                {choices.map((agent) => (
                  <option key={agent.slug} value={agent.slug}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
            {circle.communicator === null ? (
              <p className="text-xs text-muted-foreground">
                No communicator: an ordinary open section. Circle rules do not apply to requests
                into or out of it.
              </p>
            ) : circle.communicator && !communicatorExists ? (
              <p className="text-xs text-muted-foreground">
                The configured communicator is unavailable, so this section is open for now.
              </p>
            ) : communicatorExists ? (
              <p className="text-xs text-muted-foreground">
                Closed circle: other circles see only the communicator, and their requests to any
                member go to it. Nothing is refused.
              </p>
            ) : null}
            <div className="space-y-1">
              <p className="text-sm">
                Writes to
                <span className="text-muted-foreground">
                  {" "}
                  (kept for reference; no effect on requests)
                </span>
              </p>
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
              {sectionId && !circle.writesTo?.length ? (
                <p className="text-xs text-muted-foreground">
                  {circle.writesTo === undefined ? "Links are not set yet." : "No outgoing links."}
                </p>
              ) : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function CircleConfiguration({
  sectionId,
  opener,
  onClose,
}: {
  sectionId: string;
  opener: HTMLElement;
  onClose: () => void;
}) {
  const compact = useIsCompactViewport();
  const scope = usePortalScopeProps();
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay {...scope} className="fixed inset-0 z-50 bg-black/25" />
        <Dialog.Content
          {...scope}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.focus({ preventScroll: true });
          }}
          className={`fixed inset-y-0 right-0 z-50 flex w-full flex-col overflow-hidden bg-background text-foreground ${compact ? "" : "max-w-md border-l border-border shadow-xl"}`}
        >
          <header className="flex items-center gap-2 border-b border-border px-3 py-2">
            {compact ? (
              <Dialog.Close className="flex min-h-11 min-w-11 items-center gap-1 rounded-md px-2 text-sm hover:bg-state-hover">
                <Icon name="ChevronLeft" className="size-4" />
                Back
              </Dialog.Close>
            ) : null}
            <Dialog.Title className="min-w-0 flex-1 text-base font-semibold">
              Circle configuration
            </Dialog.Title>
            {!compact ? (
              <Dialog.Close
                aria-label="Close circle configuration"
                className="flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-state-hover"
              >
                <Icon name="X" className="size-4" />
              </Dialog.Close>
            ) : null}
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
            <CirclesForm sectionId={sectionId} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
