// B-206 (AGT-183): two or more messages between agents in a row fold into one
// stack. AGT-504 (D-100): its head is one muted line «Agents · N · names ·
// time». A click opens the list as it is today (each message a PeerLine); the
// head, or «Свернуть N сообщений» under a long list, folds it again.
// AGT-556: the block holds every row that is not the user's conversation
// (lib/chatTier.ts): «Activity · N · names · ● k failed · 14:11–14:19». With no
// agent in it, the newest work's title stands for the names.

import { type ReactNode, useId, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import {
  activityCount,
  agentNames,
  eventsLabel,
  namesLabel,
  type StackLang,
  spanLabel,
  stackWords,
} from "../lib/peerStack.ts";
import type { Avatar as AvatarValue } from "../lib/types.ts";
import { Avatar } from "./Avatar.tsx";
import { TimeStamp } from "./MessageHeader.tsx";

export interface StackMember {
  id: string;
  /** The other agent (or thread) of this message; "" when the row names none. */
  name: string;
  /** The work this row is about, for a block that names no agent. */
  work?: string | undefined;
  avatar: { slug: string; name: string; avatar: AvatarValue | null } | null;
  ts: string;
  summary: string;
  failed: boolean;
  starred: boolean;
  unread: boolean;
}

const STACK_CSS = `
.agents-peer-stack .ps-front:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
/* A very narrow column: the faces give way so the count and the time still fit. */
@container (max-width: 16rem) { .agents-peer-stack .ps-faces, .agents-peer-stack .ps-word { display: none; } }
/* A phone-width column shows when the block ended, a wider one its whole span. */
.agents-peer-stack .ps-span { display: none; }
@container (min-width: 26rem) { .agents-peer-stack .ps-span { display: inline; } .agents-peer-stack .ps-last { display: none; } }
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
  note,
  children,
}: {
  members: readonly StackMember[];
  open: boolean;
  /** Gets the header, so the chat can keep it in place when the stack folds. */
  onToggle: (head: HTMLButtonElement | null) => void;
  lang: StackLang;
  /** AGT-556 (D8): what happens with the newest row now, before the names. */
  note?: string | undefined;
  /** The members' own rows (PeerLines), shown while open. */
  children: ReactNode;
}) {
  useStackCss();
  const listId = useId();
  const head = useRef<HTMLButtonElement>(null);
  const n = members.length;
  const w = stackWords(lang);
  const names = members.map((m) => m.name);
  const count = eventsLabel(n, lang);
  const first = members[0];
  const newest = members[n - 1];
  const span = first && newest ? spanLabel(first.ts, newest.ts) : "";
  const who = agentNames(names) || ([...members].reverse().find((m) => m.work)?.work ?? "");
  const failed = members.filter((m) => m.failed).length;
  const starred = members.some((m) => m.starred);
  const unread = members.some((m) => m.unread);
  const faces = [
    ...new Map(members.filter((m) => m.avatar).map((m) => [m.avatar?.slug, m.avatar])).values(),
  ];
  const label = `${activityCount(n, lang)}${note ? `, ${note}` : ""}${who ? `: ${namesLabel(names, lang) || who}` : ""}, ${span}${failed ? `, ${failed} ${w.failed}` : ""}`;
  // AGT-504 (D-100): the run is one muted line «Agents · N · names · time»,
  // like a message header (D-098); a tap opens the messages in place.
  return (
    <div
      className="agents-peer-stack @container relative my-1"
      data-open={open ? "1" : undefined}
      // Folded: jumps, the read clock and page loads find the stack by its newest member.
      data-entry={open ? undefined : newest?.id}
      data-entries={members.map((m) => m.id).join(" ")}
      data-unread={!open && unread ? "1" : undefined}
    >
      <button
        ref={head}
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
        onClick={() => onToggle(head.current)}
        className="ps-front flex min-h-9 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground [@media(pointer:coarse)]:min-h-11"
      >
        <Icon
          name="ChevronRight"
          className={`size-3.5 shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        <span className="ps-faces flex shrink-0 -space-x-1.5">
          {faces.slice(0, 3).map((a) =>
            a ? (
              <span key={a.slug} className="rounded-full ring-2 ring-background">
                <Avatar slug={a.slug} name={a.name} avatar={a.avatar} size={18} />
              </span>
            ) : null,
          )}
        </span>
        <span className="shrink-0 whitespace-nowrap font-medium">{activityCount(n, lang)}</span>
        <span className="min-w-0 flex-1 truncate">
          {note || who ? <span aria-hidden>·&nbsp;</span> : null}
          {[note, who].filter(Boolean).join(" · ")}
        </span>
        {failed ? (
          <span className="shrink-0 whitespace-nowrap text-destructive-text">
            ● {failed}
            <span className="ps-word"> {w.failed}</span>
          </span>
        ) : null}
        {starred ? (
          <Icon name="Star" className="size-3 shrink-0 fill-current text-warning-text" />
        ) : null}
        {unread && !open ? (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-ring" />
        ) : null}
        {newest ? (
          <>
            <span className="ps-last shrink-0">
              <TimeStamp ts={newest.ts} />
            </span>
            <span
              className="ps-span shrink-0 whitespace-nowrap tabular-nums"
              title={new Date(newest.ts).toLocaleString()}
            >
              {span}
            </span>
          </>
        ) : null}
      </button>
      {open ? (
        <fieldset
          id={listId}
          aria-label={count}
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
