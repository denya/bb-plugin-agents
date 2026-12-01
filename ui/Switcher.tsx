// B-211 (AGT-190): the agent switcher. One overlay for the whole app, opened
// by Cmd+K inside the Agents panel (lib/agentSearch.ts content script), the
// header button and the palette command «Switch agent…» (Mod+Shift+K). Type a
// few letters, Enter opens that agent's chat; Tab, Cmd+K again or the last row
// open BB's own thread search. Nothing stored, no RPC of its own.

import {
  useBbNavigate,
  useSdk,
  experimental_useSidebarNavigation as useSidebarNavigation,
} from "@get-bb/plugin-sdk/app";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import {
  isSwitcherKey,
  openForeignModal,
  PANEL_MARK,
  rankAgents,
  STEP_ASIDE_MARK,
  SWITCHER_EVENT,
  type SwitchAgent,
} from "../lib/agentSearch.ts";
import { Avatar } from "./Avatar.tsx";
import { PANEL_ID, useAgents } from "./shared.ts";

/** Ask the overlay to open (or, when open, to hand over to thread search). */
export function toggleSwitcher(): boolean {
  // The overlay cancels the event when it handled it: a key is only consumed then.
  return !window.dispatchEvent(new CustomEvent(SWITCHER_EVENT, { cancelable: true }));
}

const isMac = () =>
  /mac|iphone|ipad/i.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
      navigator.platform ??
      "",
  );

/** A plugin surface that holds the focus and is on screen. */
function focusInPanel(): boolean {
  const focused = document.activeElement;
  if (!focused) return false;
  for (const el of Array.from(document.querySelectorAll(`[${PANEL_MARK}]`)))
    if (el.isConnected && el.getClientRects().length > 0 && el.contains(focused)) return true;
  return false;
}

/** Another app dialog is open: Cmd+K stays BB's. */
function foreignModal(): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some((d) =>
    openForeignModal(d, getComputedStyle(d)),
  );
}

/**
 * The Cmd+K intercept (content script). It fails open: any doubt (focus not
 * in the Agents panel, a modal, the user remapped thread search or the
 * switcher, IME, repeat) leaves the key to BB.
 */
export function mountSwitcherKey({ signal }: { signal: AbortSignal }): () => void {
  const mac = isMac();
  const onKey = (e: globalThis.KeyboardEvent) => {
    // A synthetic key is the switcher's own hand-over to BB's thread search.
    if (!e.isTrusted || !isSwitcherKey(e, mac)) return;
    if (document.documentElement.hasAttribute(STEP_ASIDE_MARK)) return;
    if (!focusInPanel() || foreignModal()) return;
    // No overlay mounted (the slot missing or broken): the key stays BB's.
    if (!toggleSwitcher()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener("keydown", onKey, { capture: true, signal });
  return () => window.removeEventListener("keydown", onKey, { capture: true });
}

/** The header button: one tap, also on a phone. Its hit area is 44 px at
 *  every width (28 + 2×8 on a phone, 32 + 2×6 from sm), and takes as little
 *  as it can of the Starred button next to it. */
export function SwitcherButton({ className }: { className: string }) {
  return (
    <button
      type="button"
      aria-label="Switch agent"
      title="Switch agent (⌘K)"
      onClick={() => toggleSwitcher()}
      className={`${className} relative before:absolute before:-inset-2 before:content-[''] sm:before:-inset-1.5`}
    >
      <Icon name="Search" className="size-4" />
    </button>
  );
}

type Row = { kind: "agent"; agent: SwitchAgent } | { kind: "threads" } | { kind: "new" };

const rowCls =
  "flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm sm:min-h-9";

export function SwitcherOverlay() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const sidebar = useSidebarNavigation();
  const openRef = useRef(open);
  openRef.current = open;
  // Where the focus was: back there on close, so Cmd+K works again at once.
  const before = useRef<HTMLElement | null>(null);
  const close = () => {
    setOpen(false);
    const el = before.current;
    before.current = null;
    requestAnimationFrame(() => {
      if (el?.isConnected) el.focus();
    });
  };

  const threadSearch = () => {
    setOpen(false);
    before.current = null;
    // BB's own Cmd+K from the page body (our intercept skips untrusted keys).
    // Checked live 01.12: sidebar activate("__bb__/search-threads") did nothing
    // on the web; it stays as the fallback when no handler took the key.
    // BB ignores Mod+K while a modal is open: wait until ours is gone.
    const handOver = (tries: number) => {
      if (document.querySelector('[role="dialog"][aria-label="Switch agent"]') && tries > 0) {
        setTimeout(() => handOver(tries - 1), 30);
        return;
      }
      (document.activeElement as HTMLElement | null)?.blur?.();
      const mac = isMac();
      const key = new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(key);
      if (!key.defaultPrevented)
        sidebar.actions.activate("__bb__/search-threads", { target: "current" });
    };
    setTimeout(() => handOver(20), 60);
  };
  const threadSearchRef = useRef(threadSearch);
  threadSearchRef.current = threadSearch;

  useEffect(() => {
    const onToggle = (e: Event) => {
      e.preventDefault();
      if (openRef.current) threadSearchRef.current();
      else {
        const f = document.activeElement;
        before.current = f instanceof HTMLElement && f !== document.body ? f : null;
        setQuery("");
        setSel(0);
        setOpen(true);
      }
    };
    window.addEventListener(SWITCHER_EVENT, onToggle);
    return () => window.removeEventListener(SWITCHER_EVENT, onToggle);
  }, []);

  // The user's own bindings win: remapped thread search or switcher → step aside.
  useEffect(() => {
    let live = true;
    void sdk.system
      .config()
      .then((c) => {
        if (!live) return;
        const own = (c.keybindingOverrides ?? []).some(
          (o) => o.command === "thread.search" || o.command === "plugin:agents/switch-agent",
        );
        document.documentElement.toggleAttribute(STEP_ASIDE_MARK, own);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [sdk]);

  useEffect(() => {
    if (open) requestAnimationFrame(() => input.current?.focus());
  }, [open]);

  if (!open) return null;
  return (
    <SwitcherDialog
      query={query}
      setQuery={(q) => {
        setQuery(q);
        setSel(0);
      }}
      sel={sel}
      setSel={setSel}
      input={input}
      onClose={close}
      onThreads={threadSearch}
      onOpenAgent={(slug) => {
        setOpen(false);
        navigate.toPluginPanel(PANEL_ID, { subPath: slug });
      }}
      onNew={() => {
        setOpen(false);
        navigate.toPluginPanel(PANEL_ID, { subPath: "new" });
      }}
    />
  );
}

function SwitcherDialog(props: {
  query: string;
  setQuery: (q: string) => void;
  sel: number;
  setSel: (n: number) => void;
  input: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onThreads: () => void;
  onOpenAgent: (slug: string) => void;
  onNew: () => void;
}) {
  const { query, setQuery, sel, setSel, input, onClose, onThreads, onOpenAgent, onNew } = props;
  const { data } = useAgents();
  const current =
    document
      .querySelector(`[${PANEL_MARK}][data-agents-current]`)
      ?.getAttribute("data-agents-current") ?? null;
  const found = useMemo(
    () => rankAgents(data?.agents ?? [], query, current),
    [data, query, current],
  );
  const none = query.trim() !== "" && found.length === 0;
  const rows: Row[] = none
    ? [{ kind: "threads" }, { kind: "new" }]
    : [...found.map((agent) => ({ kind: "agent" as const, agent })), { kind: "threads" as const }];
  const at = Math.min(sel, rows.length - 1);
  const choose = (r: Row | undefined) => {
    if (!r) return;
    if (r.kind === "agent") onOpenAgent(r.agent.slug);
    else if (r.kind === "threads") onThreads();
    else onNew();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((at + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((at - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(rows[at]);
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      onThreads();
    }
  };
  return (
    <div
      className="fixed inset-0 z-[1000] flex items-start justify-center px-4 pt-2 sm:pt-[15vh]"
      {...{ [PANEL_MARK]: "" }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-black/30"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Switch agent"
        className="relative flex max-h-[70vh] w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-lg"
      >
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Icon name="Search" className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Find an agent…"
            aria-label="Find an agent"
            autoComplete="off"
            spellCheck={false}
            className="h-12 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:h-11 sm:text-sm"
          />
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground sm:size-8"
          >
            <Icon name="X" className="size-4" />
          </button>
        </div>
        {none ? (
          <p className="px-3 pt-3 pb-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            No agent matches «{query.trim()}»
          </p>
        ) : null}
        <ul aria-label="Agents" className="min-h-0 overflow-y-auto p-1.5">
          {rows.map((r, i) => (
            <li key={r.kind === "agent" ? r.agent.slug : r.kind}>
              <button
                type="button"
                tabIndex={-1}
                aria-current={i === at ? "true" : undefined}
                onMouseMove={() => i !== at && setSel(i)}
                onClick={() => choose(r)}
                className={`${rowCls} ${i === at ? "bg-state-active" : "hover:bg-state-hover"}`}
              >
                {r.kind === "agent" ? (
                  <AgentRow
                    agent={r.agent}
                    avatar={data?.agents.find((a) => a.slug === r.agent.slug)?.avatar ?? null}
                  />
                ) : r.kind === "threads" ? (
                  <>
                    <Icon name="MessagesSquare" className="size-4 text-muted-foreground" />
                    <span className="flex-1">Search threads</span>
                    <kbd className="hidden text-xs text-muted-foreground sm:inline">Tab</kbd>
                  </>
                ) : (
                  <>
                    <Icon name="Plus" className="size-4 text-muted-foreground" />
                    <span className="flex-1">New agent</span>
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function AgentRow({
  agent,
  avatar,
}: {
  agent: SwitchAgent;
  avatar: Parameters<typeof Avatar>[0]["avatar"];
}) {
  return (
    <>
      <Avatar slug={agent.slug} name={agent.name} avatar={avatar} size={28} />
      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
      {agent.archived ? (
        <span className="shrink-0 rounded border border-border px-1.5 text-xs text-muted-foreground">
          Archived
        </span>
      ) : !agent.hasFrontDesk ? (
        <span className="shrink-0 text-xs text-muted-foreground">No messages yet</span>
      ) : null}
    </>
  );
}
