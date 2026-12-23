// AGT-627: the one quiet row at the top of the overview. Left, the work of all
// agents in numbers: a tap opens the list under it (ui/WorkList.tsx), folded until
// then. Right, all threads, everything saved, and the small settings.

import { useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { type LabelPart, workLabel } from "../lib/houseView.ts";
import type { HouseWorks, WorkRow } from "../lib/houseWorks.ts";
import { HouseSettings } from "./HouseSettings.tsx";
import { toggleWork, useWorkOpen } from "./panelState.ts";
import { useDocumentVisible, useNow } from "./useNow.ts";
import { focusRing, WorkList } from "./WorkList.tsx";

const TONE: Record<LabelPart["tone"], string> = {
  warning: "text-warning-text",
  destructive: "text-destructive-text",
  muted: "text-muted-foreground",
};

const iconButton = `flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground pointer-coarse:size-10 ${focusRing}`;

/** Reads the list: on every change of an agent, and once a minute for what only time changes. */
function useHouseWorks() {
  const visible = useDocumentVisible();
  const now = useNow(20_000, visible);
  const q = useRpcQuery({
    contract: rpcContract,
    method: "works.list",
    input: { at: Math.floor(now / 60_000) },
    enabled: visible,
  });
  // The next minute's read keeps the rows on screen until it comes.
  const last = useRef<HouseWorks | undefined>(undefined);
  if (q.data) last.current = q.data;
  return { data: q.data ?? last.current, error: q.error, now, refetch: q.refetch };
}

export function HouseBar({
  onOpenWork,
  onThreads,
  onSaved,
  probesStopped,
  activeProbes,
  housePaused,
  stopProbes,
  pauseAll,
}: {
  onOpenWork: (row: WorkRow) => void;
  onThreads: () => void;
  onSaved: () => void;
  probesStopped: boolean;
  activeProbes: number;
  housePaused: string | null;
  stopProbes: (on: boolean) => void;
  pauseAll: (on: boolean) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error, now, refetch } = useHouseWorks();
  const open = useWorkOpen();
  const label = workLabel(data);
  return (
    <>
      <div className="mx-2 mb-1 flex min-w-0 items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          title={label.map((p) => p.text).join(" · ")}
          onClick={toggleWork}
          className={`mr-auto flex min-h-8 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-sm hover:bg-state-hover pointer-coarse:min-h-10 ${focusRing}`}
        >
          <Icon
            name="ChevronRight"
            className={`size-3.5 shrink-0 text-muted-foreground ${open ? "rotate-90" : ""}`}
          />
          <span className="min-w-0 truncate text-muted-foreground">
            {label.map((p, i) => (
              <span key={p.tone}>
                {i ? " · " : ""}
                <span className={TONE[p.tone]}>{p.text}</span>
              </span>
            ))}
          </span>
        </button>
        <button
          type="button"
          aria-label="All threads"
          title="All threads"
          onClick={onThreads}
          className={iconButton}
        >
          <Icon name="MessagesSquare" fallback="MessageSquare" className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Saved"
          title="Saved"
          onClick={onSaved}
          className={iconButton}
        >
          <Icon name="Star" className="size-4" />
        </button>
        <HouseSettings
          buttonClass={iconButton}
          probesStopped={probesStopped}
          activeProbes={activeProbes}
          housePaused={housePaused}
          stopProbes={stopProbes}
          pauseAll={pauseAll}
          onThreads={onThreads}
          onSaved={onSaved}
        />
      </div>
      {error ? (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive-text">
          The list of work could not be read{data ? ": it may be out of date" : ""}.
        </p>
      ) : null}
      {open && data ? (
        <WorkList
          data={data}
          now={now}
          onOpen={onOpenWork}
          run={(method, slug, task) => rpc.call(method, { slug, task })}
          reread={() => refetch().catch(() => undefined)}
        />
      ) : null}
    </>
  );
}
