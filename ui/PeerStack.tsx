// B-206 (AGT-183): two or more messages between agents in a row fold into one
// glass stack. A click opens the list as it is today (each message a PeerLine);
// the header, or «Свернуть N сообщений» under a long list, folds it again.
// Mockups: Designer's peer-stack-mockups.html (card AGT-183).

import { type ReactNode, useId, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import {
  messagesLabel,
  namesLabel,
  type StackLang,
  spanLabel,
  stackWords,
} from "../lib/peerStack.ts";
import type { Avatar as AvatarValue } from "../lib/types.ts";
import { Avatar } from "./Avatar.tsx";

export interface StackMember {
  id: string;
  /** The other agent (or thread) of this message. */
  name: string;
  avatar: { slug: string; name: string; avatar: AvatarValue | null } | null;
  ts: string;
  summary: string;
  failed: boolean;
  starred: boolean;
  unread: boolean;
}

const STACK_CSS = `
.agents-peer-stack { --ps-fill: color-mix(in oklab, var(--canvas, var(--background)) 62%, transparent);
  --ps-line: color-mix(in oklab, var(--ink, var(--foreground)) 12%, transparent);
  --ps-layer: color-mix(in oklch, var(--ink, var(--foreground)) 7%, var(--canvas, var(--background))); }
.dark .agents-peer-stack, [data-theme="dark"] .agents-peer-stack {
  --ps-fill: color-mix(in oklab, var(--ink, var(--foreground)) 9%, transparent);
  --ps-line: color-mix(in oklab, var(--ink, var(--foreground)) 20%, transparent);
  --ps-layer: color-mix(in oklch, var(--ink, var(--foreground)) 14%, var(--canvas, var(--background))); }
.agents-peer-stack .ps-front { background: var(--ps-fill); border: 1px solid var(--ps-line);
  backdrop-filter: blur(18px) saturate(160%); -webkit-backdrop-filter: blur(18px) saturate(160%);
  box-shadow: inset 0 1px 0 color-mix(in oklab, white 35%, transparent), 0 1px 2px rgb(0 0 0 / .06), 0 4px 12px rgb(0 0 0 / .05);
  transition: background-color .15s, transform .12s; }
.agents-peer-stack .ps-layer { background: var(--ps-layer); border: 1px solid var(--ps-line);
  transition: transform .18s, opacity .18s; }
.agents-peer-stack .ps-l1 { transform: translateY(6px) scaleX(.96); }
.agents-peer-stack .ps-l2 { transform: translateY(12px) scaleX(.92); }
.agents-peer-stack .ps-front:hover { background: color-mix(in oklab, var(--canvas, var(--background)) 78%, transparent); }
.agents-peer-stack:has(.ps-front:hover) .ps-l1 { transform: translateY(8px) scaleX(.96); }
.agents-peer-stack:has(.ps-front:hover) .ps-l2 { transform: translateY(14px) scaleX(.92); }
.agents-peer-stack .ps-front:active { transform: scale(.985); background: var(--state-active, var(--ps-fill)); }
.agents-peer-stack .ps-front:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.agents-peer-stack[data-open="1"] .ps-layer { opacity: 0; transform: none; }
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .agents-peer-stack .ps-front { background: var(--ps-layer); } }
@media (prefers-reduced-transparency: reduce) {
  .agents-peer-stack .ps-front, .agents-peer-stack .ps-layer { background: var(--card); border-color: var(--border);
    backdrop-filter: none; -webkit-backdrop-filter: none; } }
/* A very narrow column (768 px with the side panel open): the faces give way
   so the count and the time span still fit. */
@container (max-width: 16rem) { .agents-peer-stack .ps-faces, .agents-peer-stack .ps-word { display: none; }
  .agents-peer-stack .ps-front { gap: .375rem; padding-inline: .5rem; } }
/* Line 2 below @lg: the time sits first in row-reverse, the names (with their
   « · ») after it; when less than 2.5rem is left for the names they wrap to a
   hidden second line, so the time never follows a lone dot. No display here:
   this sheet is unlayered and would beat the layered @lg:hidden. */
.agents-peer-stack .ps-line2 { flex-flow: row-reverse wrap; justify-content: flex-end;
  height: 1rem; overflow: hidden; }
.agents-peer-stack .ps-who { display: flex; flex: 1 1 2.5rem; min-width: 2.5rem; max-width: max-content; }
@media (prefers-reduced-motion: reduce) {
  .agents-peer-stack .ps-front, .agents-peer-stack .ps-layer { transition: none; } }
`;
let cssMounted = false;
function useStackCss() {
  if (cssMounted || typeof document === "undefined") return;
  cssMounted = true;
  const s = document.createElement("style");
  s.dataset.agentsPeerStack = "";
  s.textContent = STACK_CSS;
  document.head.appendChild(s);
}

export function PeerStack({
  members,
  open,
  onToggle,
  lang,
  children,
}: {
  members: readonly StackMember[];
  open: boolean;
  /** Gets the header, so the chat can keep it in place when the stack folds. */
  onToggle: (head: HTMLButtonElement | null) => void;
  lang: StackLang;
  /** The members' own rows (PeerLines), shown while open. */
  children: ReactNode;
}) {
  useStackCss();
  const listId = useId();
  const head = useRef<HTMLButtonElement>(null);
  const n = members.length;
  const w = stackWords(lang);
  const names = members.map((m) => m.name);
  const who = namesLabel(names, lang);
  const count = messagesLabel(n, lang);
  const first = members[0];
  const newest = members[n - 1];
  const span = first && newest ? spanLabel(first.ts, newest.ts) : "";
  const failed = members.filter((m) => m.failed).length;
  const starred = members.some((m) => m.starred);
  const unread = members.some((m) => m.unread);
  const faces = [
    ...new Map(members.filter((m) => m.avatar).map((m) => [m.avatar?.slug, m.avatar])).values(),
  ];
  const shown = faces.slice(0, 3);
  const marks =
    failed || starred ? (
      <>
        {failed ? (
          <span className="shrink-0 whitespace-nowrap text-xs text-destructive-text">
            ● {failed}
            <span className="ps-word"> {w.failed}</span>
          </span>
        ) : null}
        {starred ? (
          <Icon name="Star" className="size-3 shrink-0 fill-current text-warning-text" />
        ) : null}
      </>
    ) : null;
  const label = `${count} ${w.between}: ${who}, ${span}${failed ? `, ${failed} ${w.notSent}` : ""}`;
  return (
    <div
      className="agents-peer-stack @container relative my-1.5"
      data-open={open ? "1" : undefined}
      // Folded: jumps, the read clock and page loads find the stack by its newest member.
      data-entry={open ? undefined : newest?.id}
      data-entries={members.map((m) => m.id).join(" ")}
      data-unread={!open && unread ? "1" : undefined}
    >
      <div className="relative" style={{ paddingBottom: open ? 0 : n > 2 ? 12 : 6 }}>
        {!open ? (
          <>
            {n > 2 ? (
              <div
                aria-hidden
                className="ps-layer ps-l2 absolute inset-x-0 top-0 rounded-xl"
                style={{ bottom: 12 }}
              />
            ) : null}
            <div
              aria-hidden
              className="ps-layer ps-l1 absolute inset-x-0 top-0 rounded-xl"
              style={{ bottom: n > 2 ? 12 : 6 }}
            />
          </>
        ) : null}
        <button
          ref={head}
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={label}
          onClick={() => onToggle(head.current)}
          className="ps-front relative z-[1] flex min-h-14 w-full min-w-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left @lg:min-h-[52px]"
        >
          <span className="ps-faces flex shrink-0 -space-x-2">
            {shown.map((a) =>
              a ? (
                <span key={a.slug} className="rounded-full ring-2 ring-background">
                  <Avatar slug={a.slug} name={a.name} avatar={a.avatar} size={20} />
                </span>
              ) : null,
            )}
            {faces.length > 3 ? (
              <span className="flex size-5 items-center justify-center rounded-full bg-secondary text-[10px] ring-2 ring-background">
                +{faces.length - 3}
              </span>
            ) : null}
          </span>
          <span className="block min-w-0 flex-1 overflow-hidden">
            {/* Only the names truncate: the count and the time span always show. */}
            <span className="flex min-w-0 text-sm font-medium text-foreground">
              <span className="hidden min-w-0 truncate @lg:inline">{who}</span>
              <span className="shrink-0 whitespace-nowrap">
                <span className="hidden @lg:inline">&nbsp;·&nbsp;</span>
                {count}
              </span>
              {marks ? (
                <span className="ml-2 flex shrink-0 items-center gap-1.5 font-normal @lg:hidden">
                  {marks}
                </span>
              ) : null}
            </span>
            {open ? (
              <span className="block truncate text-xs text-muted-foreground">{w.fold}</span>
            ) : (
              <>
                <span className="ps-line2 flex min-w-0 text-xs text-muted-foreground @lg:hidden">
                  <span className="shrink-0 whitespace-nowrap tabular-nums">{span}</span>
                  <span className="ps-who">
                    <span className="min-w-0 truncate">{who}</span>
                    <span className="shrink-0 whitespace-nowrap">&nbsp;·&nbsp;</span>
                  </span>
                </span>
                <span className="hidden truncate text-xs text-muted-foreground @lg:block">
                  {newest?.summary ?? ""}
                </span>
              </>
            )}
          </span>
          {/* From @lg the marks sit at the right; below it they move to line 1. */}
          <span className="hidden shrink-0 items-center gap-2.5 @lg:flex">{marks}</span>
          <span className="hidden shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground @lg:inline">
            {span}
          </span>
          <Icon
            name="ChevronRight"
            className={`size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
          />
        </button>
      </div>
      {open ? (
        <fieldset
          id={listId}
          aria-label={`${count} ${w.between}`}
          className="m-0 mt-1 ml-3 min-w-0 border-0 border-l border-border p-0 pl-2"
        >
          {children}
          {n >= 4 ? (
            <button
              type="button"
              onClick={() => {
                onToggle(head.current);
                requestAnimationFrame(() => {
                  head.current?.focus();
                  head.current?.scrollIntoView({ block: "nearest" });
                });
              }}
              className="mt-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {w.fold} {count}
            </button>
          ) : null}
        </fieldset>
      ) : (
        <fieldset id={listId} hidden />
      )}
    </div>
  );
}
