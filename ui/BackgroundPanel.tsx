// The background-work panel beside an agent's chat: workers that run, wait
// for a slot or wait on the user (with the question), and routines with their
// next run. A column on a wide window, a sheet over the chat on a phone.
// The grouping is lib/background.ts.

import {
  experimental_useAppPanel as useAppPanel,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import {
  background,
  panelOverlays,
  type RoutineItem,
  untilWords,
  type WorkerItem,
} from "../lib/background.ts";
import { elapsed } from "./format.ts";
import { isNarrow, setBackgroundOpen, setPanelPart } from "./panelState.ts";
import { AGENT_TAB, errorText, useTasks } from "./shared.ts";

// Refreshed by its contract tags (Runtime.signal), not by a refetch here.
function useRoutines(slug: string) {
  return useRpcQuery({ contract: rpcContract, method: "routines.list", input: { slug } });
}

type LiveLine = { step: string | null; tokens: number | null };

/** B-153 (AGT-141): running workers' last step and context; asked again every 20 s. */
function useLive(slug: string, refs: string[], now: number): Record<string, LiveLine> {
  const q = useRpcQuery({
    contract: rpcContract,
    method: "tasks.live",
    input: { slug, refs: refs.slice(0, 10), at: Math.floor(now / 20_000) },
    enabled: refs.length > 0,
  });
  return refs.length ? (q.data ?? {}) : {};
}

/** «41k tokens» from a context size. */
export function tokensWords(n: number | null): string {
  if (n === null) return "";
  return n >= 1000 ? `${Math.round(n / 1000)}k tokens` : `${n} tokens`;
}

/** Re-renders every `ms` so elapsed times and countdowns move. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

function Section({
  title,
  count,
  tone,
  children,
}: {
  title: string;
  count: number;
  tone?: "warning";
  children: ReactNode;
}) {
  return (
    <section className="px-3 pt-3">
      <h4
        className={`mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide ${
          tone === "warning" ? "text-warning-text" : "text-muted-foreground"
        }`}
      >
        {title}
        <span className="tabular-nums">{count}</span>
      </h4>
      <ul className="space-y-0.5">{children}</ul>
    </section>
  );
}

const rowClass =
  "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none";

function WorkerRow({
  item,
  now,
  onOpen,
  onShow,
  live,
}: {
  item: WorkerItem;
  now: number;
  /** A running worker's last step and context size (AGT-141). */
  live?: LiveLine | undefined;
  onOpen: (item: WorkerItem) => void;
  /** "Needs you": the row shows its card in the chat; Open opens the task. */
  onShow?: (item: WorkerItem) => void;
}) {
  const icon =
    item.group === "running" ? (
      <Icon
        name="Spinner"
        className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground"
      />
    ) : item.group === "needs" ? (
      <Icon
        name="MessageSquare"
        fallback="AlertTriangle"
        className="mt-0.5 size-3.5 shrink-0 text-warning-text"
      />
    ) : (
      <Icon name="Clock" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
    );
  const time = elapsed(item.since, now);
  return (
    <li className="flex items-start gap-0.5">
      <button
        type="button"
        className={rowClass}
        onClick={() => (onShow ? onShow(item) : onOpen(item))}
        title={onShow ? "Show in the chat" : undefined}
      >
        {icon}
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm leading-snug">{item.title}</span>
          <span className="block break-words text-xs text-muted-foreground">
            {item.detail}
            {time ? ` · ${time}` : ""}
            {live?.tokens != null ? ` · ${tokensWords(live.tokens)}` : ""}
          </span>
          {live?.step ? (
            <span className="block break-all font-mono text-[11px] leading-snug text-muted-foreground">
              {live.step}
            </span>
          ) : null}
          {item.question ? (
            <span className="mt-1 block whitespace-pre-wrap break-words rounded-md border-l-2 border-warning bg-state-hover/60 px-2 py-1 text-xs leading-snug">
              {item.question}
            </span>
          ) : null}
        </span>
      </button>
      {onShow ? (
        <button
          type="button"
          onClick={() => onOpen(item)}
          className="mt-0.5 shrink-0 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          Open
        </button>
      ) : null}
    </li>
  );
}

function RoutineRow({ item, now, onOpen }: { item: RoutineItem; now: number; onOpen: () => void }) {
  const until = item.running ? "" : untilWords(item.nextAt, now);
  return (
    <li>
      <button type="button" className={rowClass} onClick={onOpen}>
        {item.running ? (
          <Icon
            name="Spinner"
            className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground"
          />
        ) : (
          <Icon
            name="agents-routines"
            fallback="Clock"
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
        )}
        <span className={`min-w-0 flex-1 ${item.muted ? "opacity-60" : ""}`}>
          <span className="block break-words text-sm leading-snug">{item.title}</span>
          <span className="block break-words text-xs text-muted-foreground">
            {item.detail}
            {until ? ` · ${until}` : ""}
          </span>
        </span>
      </button>
    </li>
  );
}

export function BackgroundPanel({
  slug,
  agentName,
  onOpenTask,
  onShowInChat,
}: {
  slug: string;
  agentName: string;
  onOpenTask: (ref: string, title: string, threadId: string | null) => void;
  /** Scrolls the chat to the task's "needs you" card; false when it has none. */
  onShowInChat?: (ref: string) => boolean;
}) {
  const panel = useAppPanel();
  const tasks = useTasks(slug);
  const routines = useRoutines(slug);
  const now = useNow(20_000);
  const close = () => setBackgroundOpen(false);
  const bg = background(
    tasks.data?.tasks ?? [],
    routines.data?.routines ?? [],
    tasks.data?.maxWorkers ?? 5,
  );
  const live = useLive(
    slug,
    bg.running.map((w) => w.ref),
    now,
  );

  // A next run that has passed: fetch again for the new one.
  const due = bg.routines.some((r) => r.nextAt && Date.parse(r.nextAt) <= now);
  useEffect(() => {
    if (due) void routines.refetch();
  }, [due, routines.refetch]);

  // Escape closes the panel first; BB would close its whole side panel.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // An open menu takes Escape for itself.
      if (document.querySelector("[role=menu]")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setBackgroundOpen(false);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  // Beside the chat while the chat keeps room; over it when the space is
  // narrow (a phone, or BB's own side panel open next to the chat).
  const asideRef = useRef<HTMLElement>(null);
  const [overlay, setOverlay] = useState(isNarrow);
  useLayoutEffect(() => {
    const host = asideRef.current?.parentElement;
    if (!host) return;
    const fit = () => setOverlay(isNarrow() || panelOverlays(host.clientWidth));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  const afterOpen = () => {
    if (overlay) close();
  };
  const openWorker = (item: WorkerItem) => {
    onOpenTask(item.ref, item.title, item.threadId);
    afterOpen();
  };
  // A sheet over the chat closes first, or the highlight would flash behind it.
  const showWorker = (item: WorkerItem) => {
    if (!onShowInChat?.(item.ref)) return openWorker(item);
    afterOpen();
  };
  const openRoutines = () => {
    setPanelPart(slug, "routines");
    panel.openTab({ tab: AGENT_TAB });
    afterOpen();
  };

  const loading = (tasks.isLoading && !tasks.data) || (routines.isLoading && !routines.data);
  const error = tasks.error ?? routines.error;
  const empty = !loading && bg.live === 0 && bg.routines.length === 0;

  return (
    <>
      {/* As a sheet over the chat, a tap beside it closes it. */}
      {overlay ? (
        <button
          type="button"
          aria-label="Close background work"
          tabIndex={-1}
          onClick={close}
          className="absolute inset-0 z-20 bg-black/30"
        />
      ) : null}
      <aside
        ref={asideRef}
        aria-label={`${agentName}: background work`}
        className={`flex min-h-0 flex-col border-l border-border bg-background ${
          overlay
            ? "absolute inset-y-0 right-0 z-30 w-[min(360px,100%)] shadow-xl"
            : "w-72 shrink-0 xl:w-80"
        }`}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Icon
            name="agents-background"
            fallback="Loader"
            className="size-4 text-muted-foreground"
          />
          <span className="flex-1 truncate text-sm font-medium">Background</span>
          <span
            className="text-xs tabular-nums text-muted-foreground"
            title="Worker slots in use for this agent"
          >
            {bg.slots.used} of {bg.slots.max} slots
          </span>
          <button
            type="button"
            aria-label="Close"
            onClick={close}
            className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="X" className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-3">
          {loading ? <p className="p-3 text-sm text-muted-foreground">Loading…</p> : null}
          {error ? (
            <p className="p-3 text-xs text-destructive-text" role="alert">
              {errorText(error)}
            </p>
          ) : null}
          {empty ? (
            <div className="px-4 py-10 text-center">
              <p className="text-sm text-muted-foreground">Nothing runs for {agentName} now.</p>
              <p className="mt-1 text-xs text-muted-foreground/80">
                Workers and routines show here while they run or wait.
              </p>
            </div>
          ) : null}
          {bg.needs.length ? (
            <Section title="Needs you" count={bg.needs.length} tone="warning">
              {bg.needs.map((w) => (
                <WorkerRow
                  key={w.ref}
                  item={w}
                  now={now}
                  onOpen={openWorker}
                  {...(onShowInChat ? { onShow: showWorker } : {})}
                />
              ))}
            </Section>
          ) : null}
          {bg.running.length ? (
            <Section title="Running" count={bg.running.length}>
              {bg.running.map((w) => (
                <WorkerRow key={w.ref} item={w} now={now} onOpen={openWorker} live={live[w.ref]} />
              ))}
            </Section>
          ) : null}
          {bg.queued.length ? (
            <Section title="Queued" count={bg.queued.length}>
              {bg.queued.map((w) => (
                <WorkerRow key={w.ref} item={w} now={now} onOpen={openWorker} />
              ))}
            </Section>
          ) : null}
          {bg.routines.length ? (
            <Section title="Routines" count={bg.routines.length}>
              {bg.routines.map((r) => (
                <RoutineRow key={r.id} item={r} now={now} onOpen={openRoutines} />
              ))}
            </Section>
          ) : null}
        </div>
      </aside>
    </>
  );
}
