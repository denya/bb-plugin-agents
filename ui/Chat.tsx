import { Answer } from "./Answer.tsx";
// The chat: user bubbles, agent replies and results as
// native messages, one status line per running task, a hover action bar.

import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_FileLink as FileLink,
  ThreadChat,
  UrlLink,
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  experimental_useCanOpenFileExternally as useCanOpenFileExternally,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  createContext,
  type ReactNode,
  type TouchEvent,
  use,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { cardLive, outcomeLabel } from "../lib/cardAsk.ts";
import { CHAT_LABELS } from "../lib/chatLanguage.ts";
import { edgeLoad, nextQuestion, showToEnd, waitingInChat } from "../lib/chatNav.ts";
import { chatNum } from "../lib/chatNum.ts";
import {
  anchorCorrection,
  atBottomOnArrival,
  findAnchor,
  firstFrameLands,
  followStep,
  followsOwnSend,
  followTakenOver,
  growPage,
  holdAfterFold,
  holdTrim,
  isAtBottom,
  JUMP_SETTLE_MS,
  jumping,
  keepEdge,
  type LandingFollow,
  LINE_LATE_MS,
  LINE_TOP_GAP_PX,
  type ListGeometry,
  landing,
  landingWhileHeld,
  listSettled,
  OWN_SCROLL_INPUTS,
  ownScrollEvent,
  PAGE_ANCHORS,
  type PageAnchor,
  type Placed,
  pageShift,
  pressChangedContent,
  pressHeld,
  scrollsByInput,
  sendFollows,
  settleIn,
  wasAtBottomBefore,
} from "../lib/chatScroll.ts";
import {
  approvalChoice,
  chatTier,
  latestTaskEntries,
  oneLineResult,
  READING_MAX_MS,
  readingNow,
  runsNow,
  settledReturn,
  tierContext,
  userDecided,
} from "../lib/chatTier.ts";
import { type ExchangeStepData, type FeedInputItem, planFeed } from "../lib/exchangeGroup.ts";
import { shownLevel } from "../lib/handoffPlan.ts";
import { deskStatusLabel, type LiveStatus } from "../lib/liveStatus.ts";
import { type Part, visibleParts } from "../lib/oneAnswer.ts";
import type { TaskView } from "../lib/ops.ts";
import {
  answeredAsks,
  cardRequest,
  cardResult,
  duplicateReturnEntries,
  endedReturn,
  isRequestReturn,
  peerFold,
  peerSummary,
  returnedResult,
  withoutBbPrefix,
  withoutLate,
} from "../lib/peerLine.ts";
import { groupStacks, type StackItem, stackOpen } from "../lib/peerStack.ts";
import { settledLabel } from "../lib/questions.ts";
import { SWIPE_REPLY_PX, swipeAxis, swipeOffset } from "../lib/reply.ts";
import {
  queuedLabel,
  type RunningItem,
  runningItems,
  runningPhaseBadge,
  type StackSummary,
  stackQueuedLabel,
  stackSummary,
  workCountLabel,
} from "../lib/runningBar.ts";
import { type SettledNote, settledNote } from "../lib/settledNote.ts";
import { splitResultDetails } from "../lib/turns.ts";
import type {
  AgentEntry,
  Avatar as AvatarValue,
  ChoiceView,
  FileLinkRecord,
  NoticeEntry,
  PublicEntry,
  TaskEntry,
  UserEntry,
} from "../lib/types.ts";
import {
  countBelow,
  countsForUnread,
  type Divider,
  dividerLabel,
  firstUnread,
  isMessageTask,
  isRead,
  jumpDirection,
  LINE_FADE_MS,
  lastMessageCardOfTask,
  nextDivider,
  unreadEntries,
} from "../lib/unread.ts";
import { shownResult } from "../lib/verdictLine.ts";
import { Avatar } from "./Avatar.tsx";
import { BackgroundPanel } from "./BackgroundPanel.tsx";
import { ChatRows, type RowAccess } from "./ChatRows.tsx";
import { ApprovalSummaryBlock, ChoiceCard } from "./ChoiceCard.tsx";
import { Composer, type ModelValue, type ReplyTarget } from "./Composer.tsx";
import { ExchangeGroup, type ResolvedExchangeBlock } from "./ExchangeBlock.tsx";
import { dayLabel, elapsed, timeLabel } from "./format.ts";
import {
  HEADER_TONE,
  MessageHeader,
  type MessageHeaderProps,
  runTime,
  TieLine,
  TimeStamp,
} from "./MessageHeader.tsx";
import { PeerStack, type StackMember } from "./PeerStack.tsx";
import {
  clearBack,
  clearScroll,
  focusStar,
  NEWEST,
  useBack,
  useBackgroundOpen,
  useScrollRequest,
} from "./panelState.ts";
import { AnswerLink, AnswersLine, JumpTo } from "./ReplyChain.tsx";
import { measureResultCut } from "./resultPreview.ts";
import {
  AGENT_TAB,
  errorText,
  PANEL_ID,
  TASK_TAB,
  useAgents,
  useChat,
  useTasks,
} from "./shared.ts";
import { useDocumentVisible, useNow } from "./useNow.ts";
import { inlineTasks, plainText, RichText, VisFrame } from "./Vis.tsx";
import { watchRead } from "./watchRead.ts";

/** Opens an entry's star in the Starred part of the Agent panel. */
const ShowStar = createContext<(entryId: string) => void>(() => undefined);

function StarMark({ entryId }: { entryId: string }) {
  const show = useContext(ShowStar);
  return (
    <button
      type="button"
      aria-label="Show in Starred"
      title="Show in Starred"
      onClick={() => show(entryId)}
      className="inline-flex items-center rounded-sm hover:opacity-70"
    >
      <Icon name="Star" className="size-3 fill-current text-warning-text" />
    </button>
  );
}

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * Nothing in a message is wider than the column: long words and links wrap.
 * BB's Markdown already scrolls tables and code sideways in their own block.
 * Tables are compact so five short columns fit a phone (390 px): small cell
 * padding, a modest minimum width and 13 px text on narrow screens; text
 * wraps, nothing is cut, and a wider table still scrolls.
 * `@container`: BB sizes a table block by 100cqw (to break out of a narrow
 * column); here that must be the message, not the whole panel, or a wide table
 * spills out of the bubble on a desktop.
 */
const CONTAIN =
  "@container [overflow-wrap:anywhere] [&_table]:[overflow-wrap:normal] [&_td]:min-w-10 [&_th]:whitespace-nowrap [&_td]:px-1.5 [&_th]:px-1.5 [&_td]:py-1 [&_th]:py-1 max-sm:[&_table]:text-[13px] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_img]:max-w-full";

/**
 * A table wider than the message fades at its right edge while there is more to
 * scroll. CSS only: a scroll timeline runs only on a box that overflows, so a
 * table that fits gets no fade, and the fade goes at the end of the scroll.
 */
const TABLE_FADE =
  '@property --agents-table-fade{syntax:"<length>";inherits:false;initial-value:0px}' +
  "@keyframes agents-table-fade{0%,90%{--agents-table-fade:24px}100%{--agents-table-fade:0px}}" +
  "[data-agents-text] div:has(>table){animation:agents-table-fade linear both;animation-timeline:scroll(self inline);" +
  "mask-image:linear-gradient(to right,#000 calc(100% - var(--agents-table-fade)),transparent)}";

/**
 * An unread message: a faint accent (ring) tint that fades once they have read it. The
 * padding is there read or not, so nothing moves when the tint goes.
 */
function tint(unread: boolean | undefined): string {
  return `rounded-xl px-3 py-1.5 -mx-3 transition-colors duration-700 motion-reduce:transition-none ${unread ? "bg-ring/[0.08]" : "bg-transparent"}`;
}

// ----- reply: swipe on touch screens, quote above a reply -------------------------

/**
 * Swipe a message left to reply, as in messengers. A drag that starts in
 * something that scrolls sideways (a table, code) is left alone.
 */
function useSwipeReply(onReply: (() => void) | undefined) {
  const drag = useRef<{
    x: number;
    y: number;
    id: number;
    axis: "x" | "y" | null;
    dx: number;
  } | null>(null);
  const [dx, setDx] = useState(0);
  if (!onReply) return { handlers: {}, style: undefined, dx: 0 };
  const reset = () => {
    drag.current = null;
    setDx(0);
  };
  const handlers = {
    // The browser pans only vertically from a message; a drag to the left is
    // ours, not BB's swipe to the side panel (swipe right still opens the sidebar).
    style: { touchAction: "pan-y" } as const,
    "data-no-secondary-panel-swipe": "",
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      // On iOS the target can be a text node.
      const node = e.target as Node | null;
      const el = node instanceof Element ? node : (node?.parentElement ?? null);
      if (!t || e.touches.length > 1 || el?.closest("pre, table, .overflow-x-auto, button, a")) {
        drag.current = null;
        return;
      }
      drag.current = { x: t.clientX, y: t.clientY, id: t.identifier, axis: null, dx: 0 };
    },
    onTouchMove: (e: TouchEvent) => {
      const d = drag.current;
      const t = d ? Array.from(e.touches).find((x) => x.identifier === d.id) : undefined;
      if (!d || !t || d.axis === "y") return;
      const mx = t.clientX - d.x;
      d.axis ??= swipeAxis(mx, t.clientY - d.y);
      if (d.axis !== "x") return;
      // A reply swipe is this message's: BB's own sideways gestures must not see it.
      e.stopPropagation();
      d.dx = swipeOffset(mx);
      setDx(d.dx);
    },
    onTouchEnd: () => {
      const fire = (drag.current?.dx ?? 0) <= -SWIPE_REPLY_PX;
      reset();
      if (fire) {
        navigator.vibrate?.(10);
        onReply();
      }
    },
    onTouchCancel: reset,
  };
  const style = dx ? { transform: `translateX(${dx}px)` } : undefined;
  return { handlers, style, dx };
}

/** The arrow that shows behind a message while it is swiped. */
function SwipeHint({ dx }: { dx: number }) {
  if (!dx) return null;
  const ready = dx <= -SWIPE_REPLY_PX;
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full ${ready ? "bg-brand text-brand-foreground" : "bg-secondary text-muted-foreground"}`}
      style={{ opacity: Math.min(1, -dx / SWIPE_REPLY_PX) }}
    >
      <Icon name="CornerDownLeft" className="size-3.5" />
    </span>
  );
}

/** The quoted message above a reply; a click shows the original. */
function QuoteBlock({
  by,
  text,
  onClick,
}: {
  by: string;
  text: string;
  onClick: (() => void) | null;
}) {
  const shown = inlineTasks(text);
  const body = (
    <>
      <span className="block truncate font-medium text-brand">{by}</span>
      {shown ? <span className="block truncate text-muted-foreground">{shown}</span> : null}
    </>
  );
  const cls =
    "block w-full min-w-0 max-w-full rounded-md border-l-2 border-brand bg-foreground/5 px-2 py-1 text-left text-xs leading-4";
  return onClick ? (
    <button
      type="button"
      className={`${cls} hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
      title="Show the original message"
      aria-label={`Show the original message from ${by}${shown ? `: ${shown}` : ""}`}
      onClick={onClick}
    >
      {body}
    </button>
  ) : (
    <span className={cls}>{body}</span>
  );
}

// ----- hover action bar -----------------------------------------------

function ActionBar({
  starred,
  onStar,
  onCopy,
  onReply,
  align,
  anchor = "right",
}: {
  starred: boolean;
  onStar: () => void;
  onCopy: () => void;
  onReply?: (() => void) | undefined;
  align: "left" | "right";
  /**
   * The edge of its box the hover bar hangs from. A short bubble on the
   * incoming side takes "left": hung from its right edge, the bar would reach
   * past the list's left edge.
   */
  anchor?: "left" | "right";
}) {
  const [copied, setCopied] = useState(false);
  const btn =
    "flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:size-9";
  return (
    <div
      className={`pointer-events-none absolute -top-3 ${anchor === "left" ? "left-0" : "right-0"} z-10 flex gap-0.5 rounded-lg border border-border bg-background p-0.5 opacity-0 shadow-sm transition-opacity group-focus-within/msg:pointer-events-auto group-focus-within/msg:opacity-100 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:pointer-events-auto [@media(hover:none)_and_(pointer:coarse)]:static [@media(hover:none)_and_(pointer:coarse)]:mt-1 [@media(hover:none)_and_(pointer:coarse)]:w-fit [@media(hover:none)_and_(pointer:coarse)]:border-0 [@media(hover:none)_and_(pointer:coarse)]:bg-transparent [@media(hover:none)_and_(pointer:coarse)]:p-0 [@media(hover:none)_and_(pointer:coarse)]:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:shadow-none ${align === "right" ? "[@media(hover:none)_and_(pointer:coarse)]:ml-auto" : "[@media(hover:none)_and_(pointer:coarse)]:-ml-1.5"}`}
    >
      <button
        type="button"
        className={btn}
        aria-label={starred ? "Unstar" : "Star"}
        aria-pressed={starred}
        title={starred ? "Unstar" : "Star"}
        onClick={onStar}
      >
        <Icon
          name="Star"
          className={`size-3.5 ${starred ? "fill-current text-warning-text" : ""}`}
        />
      </button>
      <button
        type="button"
        className={btn}
        aria-label="Copy text"
        title={copied ? "Copied" : "Copy text"}
        onClick={() => {
          onCopy();
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
      </button>
      {onReply ? (
        <button type="button" className={btn} aria-label="Reply" title="Reply" onClick={onReply}>
          <Icon name="CornerDownLeft" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

// ----- user message -------------------------------------------------------------------

function UserMessage({
  entry,
  starred,
  onStar,
  quote,
  onQuote,
  onReply,
  onRetry,
  unread,
}: {
  entry: UserEntry;
  starred: boolean;
  onStar: () => void;
  /** The replied message as shown above the bubble. */
  quote: { by: string; text: string } | null;
  onQuote: (() => void) | null;
  onReply: () => void;
  onRetry: () => void;
  unread?: boolean | undefined;
}) {
  // Only a message from another agent's thread can be unread; the user's own never.
  const fromElsewhere = entry.sender.kind !== "user";
  const swipe = useSwipeReply(onReply);
  // AGT-121: a thread's message shows without BB's «[bb message from thread:…]» line.
  const shownText = entry.sender.kind === "agent-thread" ? withoutBbPrefix(entry.text) : entry.text;
  // The user's own words sit on their side, in their bubble. A message another
  // agent, another thread or the command line wrote is an incoming one: on the
  // other side, outlined, with a line saying where it came from. It must
  // never look like something the user wrote.
  return (
    <div
      className={`group/msg relative flex ${fromElsewhere ? `my-1.5 justify-start ${tint(unread)}` : "my-3 justify-end"}`}
      data-entry={entry.id}
      data-unread={unread ? "1" : undefined}
      data-sender={entry.sender.kind}
      {...swipe.handlers}
    >
      <SwipeHint dx={swipe.dx} />
      <div
        className={`flex min-w-0 max-w-[85%] flex-col gap-1 ${fromElsewhere ? "items-start" : "items-end"}`}
        style={swipe.style}
      >
        {entry.sender.kind === "agent-thread" ? (
          <span className="text-xs text-muted-foreground">From another thread, not from you</span>
        ) : entry.sender.kind === "cli" ? (
          <span className="text-xs text-muted-foreground">From the command line, not from you</span>
        ) : null}
        <div className="relative min-w-0 max-w-full">
          <div
            className={`whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-6 [overflow-wrap:anywhere] ${fromElsewhere ? "border border-border bg-background text-foreground" : "bg-secondary text-secondary-foreground"}`}
          >
            {quote ? (
              <div className="mb-1.5 whitespace-normal">
                <QuoteBlock by={quote.by} text={quote.text} onClick={onQuote} />
              </div>
            ) : null}
            {shownText}
          </div>
          <ActionBar
            align={fromElsewhere ? "left" : "right"}
            anchor={fromElsewhere ? "left" : "right"}
            starred={starred}
            onStar={onStar}
            onCopy={() => void copyToClipboard({ text: shownText })}
            onReply={onReply}
          />
        </div>
        {entry.attachments.length ? (
          <div
            className={`flex flex-wrap gap-1 ${fromElsewhere ? "justify-start" : "justify-end"}`}
          >
            {entry.attachments.map((a) => (
              <span
                key={a.handle}
                className="flex items-center gap-1 rounded-md border border-border px-1.5 text-xs text-muted-foreground"
              >
                <Icon name="File" className="size-3" />
                {a.name}
              </span>
            ))}
          </div>
        ) : null}
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {starred ? <StarMark entryId={entry.id} /> : null}
          <AnswerLink chain={entry.chain} />
          {entry.pick ? <span>Front desk: {entry.pick.label}</span> : null}
          {entry.delivery === "pending" && Date.now() - Date.parse(entry.ts) < 15 * 60_000 ? (
            <span>sending…</span>
          ) : null}
          {entry.delivery === "queued" ? <span>queued</span> : null}
          {entry.delivery === "uncertain" ? <span>checking delivery…</span> : null}
          {entry.delivery === "failed" ? (
            <span className="text-destructive-text">
              failed ·{" "}
              <button type="button" className="underline" onClick={onRetry}>
                Retry
              </button>
            </span>
          ) : null}
          <span title={new Date(entry.ts).toLocaleString()}>{timeLabel(entry.ts)}</span>
        </span>
      </div>
    </div>
  );
}

// ----- agent reply and result (one component) ------------------------------------------

/**
 * AGT-342 (D-036): a click opens the file in the user's own app when BB can (an
 * iCloud path outside any workspace included); otherwise BB's preview. The link's
 * own menu (Open with, folder) stays.
 */
function LocalFileLink({
  target,
  className,
  children,
}: {
  target: Extract<FileLinkRecord, { target: unknown }>["target"];
  className: string;
  children: ReactNode;
}) {
  const nav = useBbNavigate();
  const external = useCanOpenFileExternally(target);
  return (
    <FileLink
      target={target}
      className={className}
      onClick={(e) => {
        if (!external) return;
        if (nav.experimental_openFileExternally({ target, location: null })) e.preventDefault();
      }}
    >
      {children}
    </FileLink>
  );
}

/**
 * AGT-344: a folder chip. BB's FileLink and its external open do nothing for a
 * folder, so the plugin opens it in Finder on its own host (the path comes from
 * the stored message). Where that cannot happen (a phone, another computer) the
 * path is copied and the chip says so.
 */
function FolderLink({
  slug,
  entryId,
  target,
  className,
  children,
}: {
  slug: string;
  entryId: string;
  target: Extract<FileLinkRecord, { target: unknown }>["target"];
  className: string;
  children: ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const here = useCanOpenFileExternally(target);
  const [note, setNote] = useState<string | null>(null);
  const copy = (why: string) => {
    void copyToClipboard({ text: target.path });
    setNote(`${why}: path copied`);
  };
  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        title={target.path}
        className={className}
        onClick={() => {
          setNote(null);
          if (!here) return copy("Not on this device");
          void rpc
            .call("files.openFolder", { slug, entry: entryId, path: target.path })
            .then((r) => (r.opened ? undefined : copy(r.why ?? "Could not open")))
            .catch(() => copy("Could not open"));
        }}
      >
        {children}
      </button>
      {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
    </span>
  );
}

function FilesLine({
  slug,
  entryId,
  files,
  onMore,
}: {
  slug: string;
  entryId: string;
  files: readonly FileLinkRecord[];
  onMore: () => void;
}) {
  if (!files.length) return null;
  // AGT-342: every local file shows (inline links become file records); web links up to 3.
  let urls = 0;
  const shown = files.filter((f) => !("url" in f) || ++urls <= 3);
  const rest = files.length - shown.length;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      {shown.map((f) =>
        "url" in f ? (
          <UrlLink
            key={f.url}
            href={f.url}
            className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
          >
            <Icon name="Link" className="size-3.5 text-muted-foreground" />
            {f.label}
          </UrlLink>
        ) : f.dir ? (
          <FolderLink
            key={`${f.target.kind}:${f.target.path}`}
            slug={slug}
            entryId={entryId}
            target={f.target}
            className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
          >
            <Icon name="Folder" className="size-3.5 text-muted-foreground" />
            {f.label}
          </FolderLink>
        ) : (
          <LocalFileLink
            key={`${f.target.kind}:${f.target.path}`}
            target={f.target}
            className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
          >
            <Icon name="File" className="size-3.5 text-muted-foreground" />
            {f.label}
          </LocalFileLink>
        ),
      )}
      {rest > 0 ? (
        <button
          type="button"
          className="text-xs text-muted-foreground hover:text-foreground"
          onClick={onMore}
        >
          and {rest} more
        </button>
      ) : null}
    </div>
  );
}

function workResult(entry: PublicEntry): boolean {
  return (
    returnedResult(entry) ||
    (entry.kind === "task" &&
      (entry.event === "result" || entry.event === "review" || entry.event === "failed"))
  );
}

function splitEntryDetails(entry: PublicEntry & { text: string }): {
  text: string;
  details?: string;
} {
  const stored = entry.kind === "task" || entry.kind === "agent" ? entry.details : undefined;
  const split = splitResultDetails(entry.text);
  const details = stored ?? split.details;
  return { text: split.text, ...(details ? { details } : {}) };
}

/** AGT-556 (D8): a jump opens the details it leads to (AgentChat `reveal`). */
const OPEN_DETAILS = "agents-open-details";

function TechnicalDetails({
  slug,
  details,
  label,
}: {
  slug: string;
  details: string | undefined;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const shown = !!details;
  useEffect(() => {
    const el = shown ? toggle.current : null;
    if (!el) return;
    const show = () => setOpen(true);
    el.addEventListener(OPEN_DETAILS, show);
    return () => el.removeEventListener(OPEN_DETAILS, show);
  }, [shown]);
  if (!details) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        ref={toggle}
        data-details-toggle=""
        onClick={() => setOpen((v) => !v)}
        className="mt-1.5 -ml-1.5 inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)_and_(pointer:coarse)]:-my-2 [@media(hover:none)_and_(pointer:coarse)]:py-2.5 [@media(hover:none)_and_(pointer:coarse)]:min-h-11"
      >
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          className="size-3.5 shrink-0 text-muted-foreground/70"
          aria-hidden
        />
        <span>{label}</span>
      </button>
      {open ? (
        <div
          id={detailsId}
          data-result-details=""
          className="mt-1 border-l-2 border-border/70 pl-2.5 py-0.5 text-xs leading-5 text-muted-foreground [&_code]:text-[11px] [&_p]:my-1 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0.5"
        >
          <RichText slug={slug} text={details} vis={undefined} />
        </div>
      ) : null}
    </div>
  );
}

function WorkResultText({
  slug,
  text,
  vis,
}: {
  slug: string;
  text: string;
  vis?: string[] | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [bottom, setBottom] = useState<number>();
  const [prefix, setPrefix] = useState("");
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const firstHidden = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const body = content.current;
    const list = body?.closest<HTMLElement>("[data-agents-chat-list]");
    if (!body || !list) return;
    let restore: (() => void) | undefined;
    const measure = () => {
      const cut = measureResultCut(body, list.clientHeight);
      restore?.();
      restore = undefined;
      firstHidden.current = cut?.firstHidden ?? null;
      setBottom(cut?.bottom);
      setPrefix(expanded ? "" : (cut?.paragraph?.text ?? ""));
      if (expanded || !cut) return;

      // Inert keeps clipped links, controls and frames out of keyboard and AT navigation.
      const hidden = cut.hidden.filter((node) => !node.inert);
      for (const node of hidden) node.inert = true;
      cut.paragraph?.node.setAttribute("aria-hidden", "true");
      restore = () => {
        for (const node of hidden) node.inert = false;
        cut.paragraph?.node.removeAttribute("aria-hidden");
      };
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(list);
    resize.observe(body);
    const mutation = new MutationObserver(measure);
    mutation.observe(body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-task-expanded"],
    });
    return () => {
      resize.disconnect();
      mutation.disconnect();
      restore?.();
    };
  }, [expanded]);

  const folded = bottom !== undefined;
  const previewHeight = expanded ? undefined : bottom;
  return (
    <>
      <div id={id}>
        <div
          className={
            previewHeight === undefined
              ? undefined
              : "flow-root overflow-clip [&_[inert]]:invisible"
          }
          style={
            previewHeight === undefined
              ? undefined
              : {
                  maxHeight: previewHeight,
                  maskImage: "linear-gradient(#000 calc(100% - 28px), transparent)",
                }
          }
        >
          <div ref={content} className="flow-root">
            <RichText slug={slug} text={text} vis={vis} />
          </div>
        </div>
        {prefix ? <span className="sr-only">{prefix}</span> : null}
      </div>
      {folded ? (
        <button
          ref={toggle}
          type="button"
          className="my-1 inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-[#0369a1] hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current [html.dark_&]:text-[#7dd3fc] forced-colors:text-[LinkText]"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={(event) => {
            const byKeyboard = event.detail === 0;
            const reveal = firstHidden.current;
            flushSync(() => setExpanded(!expanded));
            if (!byKeyboard || !toggle.current) return;
            if (expanded) {
              toggle.current.focus();
              toggle.current.scrollIntoView({ block: "nearest" });
              return;
            }
            const list = toggle.current.closest("[data-agents-chat-list]");
            if (
              !list ||
              toggle.current.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom
            )
              return;
            const target = reveal ?? content.current?.parentElement?.nextElementSibling;
            if (!(target instanceof HTMLElement)) return;
            if (!target.hasAttribute("tabindex")) {
              target.tabIndex = -1;
              target.addEventListener("blur", () => target.removeAttribute("tabindex"), {
                once: true,
              });
            }
            target.focus({ preventScroll: true });
          }}
        >
          <Icon name={expanded ? "ChevronUp" : "ChevronDown"} className="size-4" aria-hidden />
          {expanded ? "Show less" : "Show full result"}
        </button>
      ) : null}
    </>
  );
}

function AgentMessage({
  slug,
  entry,
  detailsLabel,
  starred,
  onStar,
  header,
  warning,
  footer,
  onReply,
  unread,
}: {
  slug: string;
  entry: PublicEntry & { text: string; vis?: string[] };
  detailsLabel: string;
  starred: boolean;
  onStar: () => void;
  /** AGT-501: the one right-hung header line (title, run time, arrow, time). */
  header?: MessageHeaderProps | undefined;
  warning?: boolean;
  footer?: ReactNode;
  onReply?: (() => void) | undefined;
  unread?: boolean | undefined;
}) {
  const swipe = useSwipeReply(onReply);
  const { text, details } = splitEntryDetails(entry);
  return (
    <div
      className={`group/msg relative my-1.5 ${tint(unread)}`}
      data-entry={entry.id}
      data-unread={unread ? "1" : undefined}
      {...swipe.handlers}
    >
      <SwipeHint dx={swipe.dx} />
      <div className={warning ? "border-l-2 border-warning pl-3" : ""} style={swipe.style}>
        {header ? (
          <div className="mb-0.5">
            <MessageHeader
              {...header}
              lead={
                <>
                  {starred ? <StarMark entryId={entry.id} /> : null}
                  {header.lead}
                </>
              }
              extra={
                <>
                  <AnswerLink chain={entry.chain} />
                  {header.extra}
                </>
              }
            />
          </div>
        ) : null}
        <AnswersLine chain={entry.chain} />
        <div data-agents-text className={`min-w-0 text-sm leading-6 ${CONTAIN}`}>
          {workResult(entry) ? (
            <WorkResultText slug={slug} text={text} vis={entry.vis} />
          ) : (
            <RichText slug={slug} text={text} vis={entry.vis} />
          )}
          <TechnicalDetails slug={slug} details={details} label={detailsLabel} />
        </div>
        {footer}
      </div>
      <ActionBar
        align="left"
        // AGT-501: hung from the left, so the hover bar does not cover the time.
        anchor="left"
        starred={starred}
        onStar={onStar}
        onCopy={() =>
          void copyToClipboard({
            text: plainText(text),
          })
        }
        onReply={onReply}
      />
    </div>
  );
}

/**
 * AGT-637: an answer made of several parts (ui/Answer.tsx) is a message like any
 * other: the same header, reply chain, swipe and actions. They act on the part
 * the reader sees last, the newest words of the answer.
 */
function AnswerMessage({
  entry,
  parts,
  starredPart,
  onStar,
  onReply,
  header,
  unread,
  children,
}: {
  entry: PublicEntry;
  parts: Part[];
  /** The part that carries a star, if any. */
  starredPart: Part | undefined;
  onStar: (part: Part) => void;
  onReply: (part: Part) => void;
  header: (part: Part) => MessageHeaderProps;
  unread: boolean;
  children: ReactNode;
}) {
  const shown = visibleParts(parts);
  const main = shown.at(-1) ?? parts.at(-1)!;
  // The stored entry, not its display copy: a reply quotes the whole message.
  const original = parts.find((p) => p.id === main.id) ?? main;
  const reply = () => onReply(original);
  const swipe = useSwipeReply(reply);
  return (
    <div
      className={`group/msg relative my-1.5 min-w-0 ${tint(unread)}`}
      data-entry={entry.id}
      data-unread={unread ? "1" : undefined}
      {...swipe.handlers}
    >
      <SwipeHint dx={swipe.dx} />
      <div style={swipe.style}>
        <div className="mb-0.5">
          <MessageHeader
            {...header(original)}
            lead={starredPart ? <StarMark entryId={starredPart.id} /> : null}
            extra={<AnswerLink chain={entry.chain} />}
          />
        </div>
        <AnswersLine chain={entry.chain} />
        {children}
      </div>
      <ActionBar
        align="left"
        anchor="left"
        starred={!!starredPart}
        onStar={() => onStar(starredPart ?? original)}
        onCopy={() =>
          void copyToClipboard({
            text: (shown.length ? shown : parts)
              .map((p) => plainText(shownResult(p.text ?? "").text))
              .join("\n\n"),
          })
        }
        onReply={reply}
      />
    </div>
  );
}

/**
 * AGT-637: the agent's message about an approval card that is settled by now:
 * dimmed and folded, «Card answered · 3:32 PM». Its words may be the desk's own
 * decision, so they stay readable: up to two lines, the rest under a tap. Beside
 * them on a wide chat, the card's end stands below them on a narrow one.
 */
function SettledNoteLine({
  entry,
  note,
  unread,
  children,
}: {
  entry: AgentEntry;
  note: SettledNote;
  unread: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div
      className={`@container my-0.5 ${open ? "" : tint(unread)}`}
      data-entry={open ? undefined : entry.id}
      data-unread={!open && unread ? "1" : undefined}
      data-settled-note=""
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-left text-xs text-muted-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          className="size-3.5 shrink-0"
          aria-hidden
        />
        <Icon name={note.answered ? "Check" : "X"} className="size-3.5 shrink-0" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col gap-x-1.5 py-1 @md:flex-row @md:items-center">
          <span
            className={`min-w-0 flex-1 break-words ${open ? "hidden @md:block" : "line-clamp-2"}`}
          >
            {open ? "" : plainText(entry.text).replace(/\s+/g, " ").trim()}
          </span>
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap opacity-70">
            {note.label} · <TimeStamp ts={note.at} />
          </span>
        </span>
      </button>
      <div id={id} className="opacity-70">
        {open ? children : null}
      </div>
    </div>
  );
}

/** A text on one line, cut to `max` characters. */
const oneLineText = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

// ----- AGT-448: a result whose content the desk's reply carries ------------------

/**
 * One line (44 px under a finger): status, title, run time, the tracker card, files and Open.
 * A tap on the line shows the whole result card in place (its own folding, AGT-447).
 * AGT-556: also the line of a result, review or failure that is not the user's
 * (work another agent asked for). Nothing on the line is drawn over anything
 * else: the title and the label after it give way (truncate), the card chip,
 * files, run time and the time keep their width at the right edge.
 */
function CompactResult({
  entry,
  boardCard,
  unread,
  latest,
  suffix,
  onOpen,
  onRetry,
  children,
}: {
  entry: TaskEntry;
  boardCard?: string | undefined;
  unread?: boolean | undefined;
  /** The entry is its task's newest: only then «reading» can still be true. */
  latest: boolean;
  /** «blocked», «changes», «question»: the verdict the result states. */
  suffix?: string | undefined;
  onOpen?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  // AGT-556 (D3): a card its wake never settled stops «reading» by itself.
  const [now, setNow] = useState(() => Date.now());
  const reading = readingNow(entry, latest, now);
  useEffect(() => {
    if (!reading) return;
    const left = Date.parse(entry.ts) + READING_MAX_MS - Date.now();
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, left) + 50);
    return () => clearTimeout(timer);
  }, [reading, entry.ts]);
  const failed = entry.event === "failed";
  const files = entry.files?.length ?? 0;
  return (
    <div
      className={`@container my-0.5 ${open ? "" : tint(unread)}`}
      data-entry={open ? undefined : entry.id}
      data-unread={!open && unread ? "1" : undefined}
      data-compact-result=""
    >
      <div
        className="flex min-h-8 [@media(pointer:coarse)]:min-h-11 min-w-0 items-center gap-1 text-sm"
        title={entry.model ? `Worker: ${entry.model}` : undefined}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          aria-label={open ? "Hide result" : "Show result"}
          onClick={() => setOpen(!open)}
          className="flex min-h-8 [@media(pointer:coarse)]:min-h-11 shrink-0 items-center gap-1.5 rounded-md px-1 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          {reading ? (
            <Icon
              name="Spinner"
              className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
              aria-hidden
            />
          ) : failed ? (
            <Icon name="CircleX" className="size-3.5 shrink-0 text-destructive-text" aria-hidden />
          ) : (
            <Icon
              name="Check"
              className={`size-3.5 shrink-0 ${entry.event === "review" ? "text-muted-foreground" : "text-success"}`}
              aria-hidden
            />
          )}
        </button>
        {/* Denis 10.12: a click on the blue title opens the thread; «›» after it. */}
        {onOpen ? (
          <button
            type="button"
            aria-label={`Open thread: ${entry.title}`}
            onClick={onOpen}
            data-part="title"
            className={`flex min-h-8 min-w-12 items-center gap-0.5 rounded font-medium hover:underline [@media(pointer:coarse)]:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${HEADER_TONE.work}`}
          >
            <span className="truncate">{entry.title}</span>
            <Icon name="ChevronRight" className="size-3.5 shrink-0" aria-hidden />
          </button>
        ) : (
          <span data-part="title" className={`min-w-12 truncate font-medium ${HEADER_TONE.work}`}>
            {entry.title}
          </span>
        )}
        {/* The outcome is a short word: the title gives way to it first, down to
            a few letters, and only then the outcome itself is cut. */}
        {failed || suffix ? (
          <span
            data-part="outcome"
            className="flex min-w-0 shrink-[0.0001] items-center gap-1.5 text-xs text-muted-foreground"
          >
            {failed ? <span className="shrink-0 text-destructive-text">· failed</span> : null}
            {suffix ? <span className="min-w-0 truncate">· {suffix}</span> : null}
          </span>
        ) : null}
        {/* What is left of the line toggles too. It clips: a label never leaves it. */}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={() => setOpen(!open)}
          data-part="label"
          className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 overflow-hidden rounded-md px-1 text-left text-xs text-muted-foreground hover:bg-state-hover [@media(pointer:coarse)]:min-h-11"
        >
          {reading ? (
            <span className="hidden min-w-0 truncate @sm:block">
              · Agent is reading the result…
            </span>
          ) : null}
        </button>
        {/* AGT-501: run time and the time at the right edge, while folded;
            the full card below has its own header. */}
        {!open ? (
          <span
            data-part="meta"
            className="flex shrink-0 items-center gap-1.5 pr-0 text-xs text-muted-foreground"
          >
            {boardCard ? (
              <span className="hidden rounded border border-border px-1 font-mono @sm:inline">
                {boardCard}
              </span>
            ) : null}
            {files > 0 ? (
              <span className="inline-flex items-center gap-0.5">
                <Icon name="File" className="size-3" aria-hidden />
                {files}
              </span>
            ) : null}
            {onRetry ? (
              <button
                type="button"
                className="rounded px-1 hover:bg-state-hover hover:text-foreground [@media(pointer:coarse)]:-my-3 [@media(pointer:coarse)]:py-3"
                onClick={onRetry}
              >
                Retry
              </button>
            ) : null}
            {!reading && entry.ranMs !== undefined ? (
              <span className="hidden tabular-nums @sm:inline">{runTime(entry.ranMs)}</span>
            ) : null}
            {entry.carriedBy ? <AnswerLink chain={entry.chain} /> : null}
            <TimeStamp ts={entry.ts} />
          </span>
        ) : null}
      </div>
      {entry.inReplyTo && !open ? (
        <div className="pl-7">
          <TieLine to={entry.inReplyTo} align="left" />
        </div>
      ) : null}
      <div id={id}>{open ? children : null}</div>
    </div>
  );
}

// ----- AGT-556 (D5.2): the user's decision on a question, one line ----------------

/** «command · allowed»: what a settled approval was about and how it ended. */
function approvalLine(choice: ChoiceView, labels: (typeof CHAT_LABELS)["choice"]): string {
  const words = labels.approval;
  const how =
    choice.state === "chosen"
      ? choice.chosen?.option === 0
        ? words.allowed
        : words.denied
      : choice.state === "dismissed"
        ? words.dismissed
        : choice.state === "answered-in-text"
          ? labels.text
          : words.closed;
  return `${words.subject[choice.detail?.subjectKind ?? "command"]} · ${how}`;
}

/**
 * «✓ You chose: «Allow» · <the action> · time». The question the user answered
 * shows on a tap, with the card as it closed. One row instead of a «question ·
 * answered by the user» line next to a «You chose» frame.
 */
function DecisionLine({
  slug,
  entry,
  choice,
  labels,
  onOpen,
  onError,
}: {
  slug: string;
  entry: TaskEntry | AgentEntry;
  choice: ChoiceView;
  labels: (typeof CHAT_LABELS)["choice"];
  onOpen?: (() => void) | undefined;
  onError: (text: string) => void;
}) {
  const [shown, setShown] = useState(false);
  const id = useId();
  const picked =
    choice.chosen && choice.chosen.option >= 0 ? choice.options[choice.chosen.option] : undefined;
  const typed = choice.text ? oneLineText(choice.text, 80) : "";
  const label =
    choice.state === "chosen" && picked
      ? labels.chosen(picked.label)
      : typed
        ? labels.answered(typed)
        : labels.text;
  const approval = approvalChoice(choice);
  // Allowed, or any other answer: a check. Denied or closed with no answer: a cross.
  const refused =
    approval &&
    (choice.state === "dismissed" ||
      choice.state === "closed" ||
      (choice.state === "chosen" && choice.chosen?.option !== 0));
  return (
    <div className="@container my-1 min-w-0" data-entry={entry.id} data-decision="">
      <button
        type="button"
        aria-expanded={shown}
        aria-controls={id}
        onClick={() => setShown((v) => !v)}
        className="flex min-h-9 w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-left text-sm hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        <Icon
          name={refused ? "X" : "Check"}
          className={`size-3.5 shrink-0 ${refused ? "text-muted-foreground" : "text-success"}`}
          aria-hidden
        />
        {approval ? (
          // Whose work gives way on a phone; what it was and the decision stay whole.
          <>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {choice.head ?? ("title" in entry ? entry.title : "")}
            </span>
            <span className="shrink-0 whitespace-nowrap text-xs font-medium">
              {approvalLine(choice, labels)}
            </span>
          </>
        ) : (
          <>
            <span className="min-w-0 max-w-[70%] shrink-0 truncate font-medium">{label}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {choice.action ? `· ${choice.action}` : ""}
            </span>
          </>
        )}
        <span className="flex shrink-0 items-center text-xs text-muted-foreground">
          <TimeStamp ts={choice.chosen?.at || entry.ts} />
        </span>
      </button>
      <div id={id}>
        {shown ? (
          <div className="ml-2 border-l border-border pl-2">
            {entry.kind === "task" ? (
              <MessageHeader
                title={entry.title}
                tone="work"
                suffix="· question"
                tie={entry.inReplyTo}
                ts={entry.ts}
                open={onOpen ? { label: `Open thread: ${entry.title}`, onOpen } : undefined}
              />
            ) : null}
            <ChoiceCard
              slug={slug}
              choice={choice}
              labels={labels}
              // The card shows the command itself: never the question with the same code.
              showQuestion={!choice.detail}
              onOther={() => undefined}
              onError={onError}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ----- a message between agents: one line, open on click --------------------------

const FOLD_TAG: Record<string, string> = {
  ask: "asks",
  answer: "answer",
  result: "result",
  failed: "failed",
  note: "note",
};

/** The one-line row of a message between agents; a button that opens it. */
function PeerLine({
  entryId,
  open,
  onToggle,
  self,
  other,
  outgoing,
  avatar,
  tag,
  tagLabel,
  solo,
  mark,
  waits,
  summary,
  whole,
  ts,
  starred,
  unread,
  children,
}: {
  /** Set while folded, so jumps and the unread line find the row. */
  entryId: string | null;
  open: boolean;
  onToggle: () => void;
  /** This chat's agent; on a narrow chat the row names only the other side. */
  self: string;
  other: string;
  outgoing: boolean;
  avatar: { slug: string; name: string; avatar: AvatarValue | null } | null;
  tag: string | null;
  /** The tag's word, when it has one. */
  tagLabel?: string | undefined;
  /** AGT-556: the agent's own note: its name alone, no arrow to anyone. */
  solo?: boolean | undefined;
  /** AGT-579: what became of the agent's own request: «cancelled», «not sent». */
  mark?: string | undefined;
  /** AGT-579: the request has not gone out yet, and why; a line of its own, so a phone shows it. */
  waits?: string | undefined;
  summary: string;
  /** AGT-556: a card pointer («AGT-1 · Changes needed») is never cut; the name gives way. */
  whole?: boolean | undefined;
  ts: string;
  starred: boolean;
  unread?: boolean | undefined;
  /** The whole message, while open; the row stays the same element, so focus stays. */
  children?: ReactNode;
}) {
  return (
    <div
      className={`@container my-0.5 ${open ? "" : tint(unread)}`}
      data-entry={entryId ?? undefined}
      data-unread={entryId && unread ? "1" : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        title={open ? "Fold" : "Show the whole message"}
        onClick={onToggle}
        className={`flex min-h-8 w-full min-w-0 items-center gap-x-1.5 rounded-md px-1 text-left text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${waits ? "flex-wrap py-1" : ""}`}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3 shrink-0" />
        {avatar ? (
          <span className="hidden shrink-0 @lg:inline-flex">
            <Avatar slug={avatar.slug} name={avatar.name} avatar={avatar.avatar} size={20} />
          </span>
        ) : null}
        {/* A phone-width chat drops this agent's own name, the avatar and the
            time, so the summary keeps room: "→ Juniper", "Juniper →". */}
        <span
          className={`truncate font-medium text-foreground/80 ${whole ? "min-w-0" : "max-w-[40%] shrink-0"}`}
          title={solo ? other : outgoing ? `${self} → ${other}` : `${other} → ${self}`}
        >
          {solo ? (
            other
          ) : outgoing ? (
            <>
              <span className="hidden @lg:inline">{self} </span>→ {other}
            </>
          ) : (
            <>
              {other} →<span className="hidden @lg:inline"> {self}</span>
            </>
          )}
        </span>
        {tag ? (
          <span
            className={`shrink-0 rounded px-1 text-[11px] ${tag === "failed" ? "text-destructive-text" : "bg-secondary"}`}
          >
            {tagLabel ?? FOLD_TAG[tag] ?? tag}
          </span>
        ) : null}
        {mark ? (
          <span className="shrink-0 rounded bg-secondary px-1 text-[11px]">{mark}</span>
        ) : null}
        <span className={whole ? "grow whitespace-nowrap shrink-0" : "min-w-0 flex-1 truncate"}>
          {open ? "" : summary}
        </span>
        {starred ? (
          <Icon name="Star" className="size-3 shrink-0 fill-current text-warning-text" />
        ) : null}
        {/* AGT-501: the time at every width, at the right edge. */}
        <TimeStamp ts={ts} />
        {waits ? (
          <span className="flex min-w-0 basis-full items-start gap-1 pl-[18px] text-[11px] leading-4">
            <Icon name="Clock" className="mt-0.5 size-3 shrink-0" />
            <span className="line-clamp-2 min-w-0 break-words">{waits}</span>
          </span>
        ) : null}
      </button>
      {children}
    </div>
  );
}

// ----- question line (B-142) -------------------------------------------------------

/**
 * A worker's question that waits on another agent, or that is settled: a
 * status line «question → <agent> · waiting» / «question · answered by <agent>»,
 * with the question's text behind a toggle. Never unread, never yellow.
 */
function QuestionLine({ entry, onOpen }: { entry: TaskEntry; onOpen: () => void }) {
  const [shown, setShown] = useState(false);
  const label = entry.settled
    ? `question · ${settledLabel(entry.settled)}`
    : entry.askedUser
      ? // AGT-504: the user answers it on the card in the front desk's chat.
        `question → you, in ${entry.askedOf}'s chat · waiting`
      : entry.askedOf
        ? `question → ${entry.askedOf} · waiting`
        : "question";
  const btn =
    "rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground";
  return (
    <div className="my-2 text-xs text-muted-foreground" data-entry={entry.id}>
      <MessageHeader
        title={entry.title}
        tone="work"
        suffix={`· ${label}`}
        lead={
          <Icon name={entry.settled ? "Check" : "MessageSquare"} className="size-3.5 shrink-0" />
        }
        details={entry.model ? [`Worker: ${entry.model}`] : undefined}
        tie={entry.inReplyTo}
        ts={entry.ts}
        extra={
          entry.text ? (
            <button
              type="button"
              className={btn}
              aria-expanded={shown}
              onClick={() => setShown((v) => !v)}
            >
              {shown ? "Hide" : "Show"}
            </button>
          ) : null
        }
        open={entry.thread ? { label: `Open thread: ${entry.title}`, onOpen } : undefined}
      />
      {shown && entry.text ? (
        <div className="mt-1 whitespace-pre-wrap break-words border-l border-border pl-2">
          {entry.text.replace(/^\s*::agents-vis\b.*$/gm, "").trim()}
        </div>
      ) : null}
    </div>
  );
}

// Only live labels subscribe to the clock. The history and composer stay the same children.
const ChatActivity = createContext<{
  now: number;
  statuses: Readonly<Record<string, { activity?: LiveStatus }>>;
}>({ now: 0, statuses: {} });

function ActivityClock({
  slug,
  running,
  pendingAt,
  children,
}: {
  slug: string;
  running: readonly RunningItem[];
  pendingAt: string | undefined;
  children: ReactNode;
}) {
  const pollRefs = running
    .filter((item) => item.state === "running" && item.threadId)
    .slice(0, 10)
    .map((item) => item.ref);
  const visible = useDocumentVisible();
  const waitingToStart = pendingAt && Date.now() - Date.parse(pendingAt) < 120_000;
  const now = useNow(1000, visible && (running.length > 0 || !!waitingToStart));
  const liveWork = useRpcQuery({
    contract: rpcContract,
    method: "tasks.live",
    input: { slug, refs: pollRefs, at: Math.floor(now / 30_000), statusOnly: true },
    enabled: visible && pollRefs.length > 0,
  });
  const lastLiveWork = useRef<typeof liveWork.data>(undefined);
  if (liveWork.data) lastLiveWork.current = liveWork.data;
  const liveStatuses = liveWork.data ?? lastLiveWork.current ?? {};
  return (
    <ChatActivity.Provider value={{ now, statuses: liveStatuses }}>
      {children}
    </ChatActivity.Provider>
  );
}

function DeskLine({
  name,
  working,
  pending,
  firstSend,
  justSent,
}: {
  name: string;
  working: boolean;
  pending: { at: string; first: boolean } | null | undefined;
  firstSend: boolean;
  justSent: boolean;
}) {
  const age = pending ? Math.max(0, use(ChatActivity).now - Date.parse(pending.at)) : null;
  const label = deskStatusLabel({
    name,
    working,
    age,
    first: pending?.first || (justSent && firstSend),
    justSent,
  });
  return label ? (
    <p className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pt-1.5 text-xs text-muted-foreground md:px-6">
      <Icon name="Spinner" className="size-3.5 shrink-0 animate-spin" />
      <span>{label}</span>
    </p>
  ) : null;
}

// ----- status line ---------------------------------------------------------------

function StatusLine({
  entry,
  task,
  live,
  onRetry,
  onOpen,
  onTakeBack,
  onOpenThread,
  stoppedLabel,
  retryLabel,
}: {
  entry: TaskEntry;
  task: TaskView | undefined;
  /** A needs_you line the task still waits on (lib/waiting.ts needsCardLive). */
  live: boolean;
  onRetry: () => void;
  onOpen: () => void;
  onTakeBack: () => void;
  onOpenThread: (threadId: string) => void;
  /** The plugin's own words (AGT-574). */
  stoppedLabel: string;
  retryLabel: string;
}) {
  const approval = entry.event === "needs_you" && live;
  // A needs_you line that no longer waits: dismissed, or settled in the thread.
  const settled = entry.event === "needs_you" && !live;
  const settledLabel = task?.needsDismissed ? "dismissed" : "answered";
  // AGT-556 (D2): work runs only while its task says so; a «started» line whose
  // task ended, or whose record is gone, has no spinner and no timer.
  const running = (entry.event === "started" || entry.event === "queued") && runsNow(task);
  const clock = running ? use(ChatActivity) : null;
  const routed = entry.link ?? null;
  const btn =
    "rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground";
  if (routed) {
    // A message in the user's own thread. No Stop or Retry: the thread is theirs.
    const w = task?.routed?.waiting;
    const label =
      entry.event === "needs_you"
        ? settled
          ? `${entry.needsType === "approval" ? "approval" : "question"} in the thread · ${settledLabel}`
          : entry.needsType === "approval"
            ? "needs you: an approval in the thread"
            : "needs you: a question in the thread"
        : entry.event === "started"
          ? `working${task?.startedAt ? ` · ${elapsed(task.startedAt, clock?.now)}` : ""}`
          : entry.event === "stopped"
            ? stoppedLabel
            : w === "busy"
              ? "waiting: the thread is busy"
              : w === "held"
                ? "waiting for your earlier message there"
                : "sent, working";
    return (
      <div className="my-2" data-entry={entry.id}>
        <MessageHeader
          title={`↗ ${routed.title}`}
          tie={entry.inReplyTo}
          tone={approval ? "warning" : "work"}
          suffix={`— ${label}`}
          lead={
            running ? (
              <Icon name="Spinner" className="size-3.5 shrink-0 animate-spin" />
            ) : (
              <Icon
                name={approval ? "AlertCircle" : "CircleX"}
                className={`size-3.5 shrink-0 ${approval ? "text-warning-text" : ""}`}
              />
            )
          }
          ts={entry.ts}
          extra={
            task?.routed?.canTakeBack ? (
              <button type="button" className={btn} onClick={onTakeBack}>
                Take back
              </button>
            ) : null
          }
          open={{
            label: `Open thread: ${routed.title}`,
            onOpen: () => onOpenThread(routed.threadId),
          }}
        />
      </div>
    );
  }
  // A finished or waiting line. AGT-556: running work has no line in the chat:
  // the tray above the composer shows it, with Stop (lib/chatTier.ts).
  // AGT-574: the agent passed the user's request to its worker and said nothing.
  const label = entry.handOff
    ? entry.event === "queued"
      ? "queued for a worker"
      : "passed to a worker"
    : entry.askedBy
      ? "question asked"
      : entry.event === "stopped"
        ? stoppedLabel
        : settled
          ? `${entry.needsType === "approval" ? "approval" : "question"} · ${settledLabel}`
          : entry.needsType === "approval"
            ? "approval needed"
            : "question in the work";
  // B-146/B-147: why it was stopped.
  const note = entry.event === "stopped" ? entry.text : null;
  const openable = Boolean(entry.thread || task?.threadId);
  return (
    <div
      className={`my-2 text-xs ${approval ? "text-warning-text" : "text-muted-foreground"}`}
      data-entry={entry.id}
    >
      <MessageHeader
        title={entry.title}
        tie={entry.inReplyTo}
        tone={approval ? "warning" : "work"}
        suffix={`· ${label}`}
        lead={
          <Icon
            name={
              entry.handOff
                ? "ArrowRight"
                : entry.askedBy
                  ? "MessageSquare"
                  : approval
                    ? "AlertCircle"
                    : "CircleX"
            }
            className="size-3.5 shrink-0"
          />
        }
        details={
          entry.model || task?.modelLabel
            ? [`Worker: ${entry.model || task?.modelLabel}`]
            : undefined
        }
        ts={entry.ts}
        extra={
          entry.event === "stopped" ? (
            <button type="button" className={btn} onClick={onRetry}>
              {retryLabel}
            </button>
          ) : null
        }
        open={openable ? { label: `Open thread: ${entry.title}`, onOpen } : undefined}
      />
      {note ? (
        // B-167: wrapped in full and aligned with the title (icon 14 px + gap 8 px).
        <div className="whitespace-normal break-words pl-[22px]">{note}</div>
      ) : null}
    </div>
  );
}

// ----- AGT-370: work running now, above the composer --------------------------------------

/**
 * AGT-438: one line per work item in a tray lighter than the chat: no command
 * line, nothing yellow (yellow is kept for what waits on the user). Only the
 * arrow at the end of a line opens the worker; with two or more items the tray
 * is a stack that the line's body expands and the header collapses.
 */
function RunningBar({
  items,
  onOpen,
  onStop,
  onResize,
}: {
  items: readonly RunningItem[];
  onOpen: (i: RunningItem) => void;
  /** AGT-556: Stop lives here. Resolves to the task's state after the call, null when it failed. */
  onStop: (i: RunningItem) => Promise<string | null>;
  /** The tray is about to change its height (the chat keeps its place). */
  onResize?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const stacked = items.length > 1;
  const rest = useRef<HTMLDivElement>(null);
  // Fewer than two: no stack, and the next one starts collapsed.
  useEffect(() => {
    if (!stacked) setExpanded(false);
  }, [stacked]);
  const open = stacked && expanded;
  // Hidden lines stay out of keyboard and screen-reader navigation.
  useLayoutEffect(() => {
    if (rest.current) rest.current.inert = !open;
  }, [open, stacked]);
  if (items.length === 0) return null;
  const [first, ...others] = items;
  if (!first) return null;
  const { statuses, now } = use(ChatActivity);
  const summary = stackSummary(items);
  const countLabel = workCountLabel(summary.count - summary.waiting, summary.waiting);
  const toggle = (next: boolean) => {
    onResize?.();
    setExpanded(next);
  };
  const row = (i: RunningItem, opts: { top: boolean; stackHead: boolean }) => (
    <RunningRow
      key={i.ref}
      item={i}
      activity={statuses[i.ref]?.activity}
      now={now}
      top={opts.top}
      stack={opts.stackHead && !open ? summary : null}
      onExpand={opts.stackHead && !open ? () => toggle(true) : null}
      onOpen={() => onOpen(i)}
      onStop={() => onStop(i)}
    />
  );
  return (
    <section
      aria-label="Working now"
      className="mx-auto mt-1 w-full max-w-3xl px-2 text-xs text-muted-foreground md:px-6"
    >
      <div
        className={`relative transition-[margin] duration-[180ms] ease-out motion-reduce:transition-none ${
          stacked && !open ? "mb-[11px]" : "mb-0"
        }`}
      >
        {stacked ? (
          <div
            aria-hidden="true"
            className={`transition-opacity duration-[180ms] ease-out motion-reduce:transition-none ${
              open ? "opacity-0" : "opacity-100"
            }`}
          >
            <span className="absolute inset-x-2.5 -bottom-[5px] h-3.5 rounded-b-xl border border-t-0 border-border bg-muted/30" />
            {items.length > 2 ? (
              <span className="absolute inset-x-5 -bottom-[10px] h-3.5 rounded-b-xl border border-t-0 border-border bg-muted/30 opacity-70" />
            ) : null}
          </div>
        ) : null}
        {/* Opaque under the tint, so the layers under a collapsed stack do not show through. */}
        <div className="relative rounded-xl bg-background">
          <div className="overflow-hidden rounded-xl border border-border bg-muted/50">
            {open ? (
              <button
                type="button"
                aria-expanded="true"
                onClick={() => toggle(false)}
                className="flex h-7 w-full items-center gap-2 border-b border-border px-2.5 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground hover:bg-state-hover"
              >
                <span>{countLabel}</span>
                <span className="ml-auto flex items-center gap-1">
                  Collapse
                  <Icon name="ChevronUp" className="size-3.5" />
                </span>
              </button>
            ) : null}
            <div className={open ? "max-h-[220px] overflow-y-auto" : undefined}>
              {row(first, { top: true, stackHead: stacked })}
              {stacked ? (
                <div
                  ref={rest}
                  className={`grid transition-[grid-template-rows] duration-[180ms] ease-out motion-reduce:transition-none ${
                    open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
                  }`}
                >
                  <div className="min-h-0 overflow-hidden">
                    {others.map((i) => row(i, { top: false, stackHead: false }))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function RunningRow({
  item: i,
  activity,
  now,
  top,
  stack,
  onExpand,
  onOpen,
  onStop,
}: {
  item: RunningItem;
  activity: LiveStatus | undefined;
  now: number;
  top: boolean;
  /** The collapsed stack's summary, shown on its one line. */
  stack: StackSummary | null;
  onExpand: (() => void) | null;
  onOpen: () => void;
  onStop: () => Promise<string | null>;
}) {
  // A stop can take up to 20 s: the control says so until the task's state
  // changes or the call fails (H5).
  const [stopping, setStopping] = useState(false);
  const taskState = i.state;
  useEffect(() => setStopping(false), [taskState]);
  const waiting = i.state === "queued" || activity?.phase === "quiet";
  const queued = stack ? stack.queuedTotal : i.queued;
  const queuedText = stack ? stackQueuedLabel(stack) : queuedLabel(i.queued);
  const time = i.state !== "queued" && i.startedAt ? elapsed(i.startedAt, now) : "";
  const phaseBadge = runningPhaseBadge(i.state, activity?.phase, !!i.waitsFor);
  // The collapsed stack's line stands for several works: no single note or Stop on it.
  const note = stack ? null : i.note;
  // AGT-579: work that waits for other work has not started on its model; what
  // it waits for takes that place, on two lines where one is too narrow.
  const model = i.waitsFor && note ? "" : i.modelLabel;
  const body = (
    <>
      <Icon
        name={waiting ? "Clock" : "Spinner"}
        className={`size-[13px] shrink-0 ${waiting ? "" : "animate-spin"}`}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-[1px]">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span
            className="min-w-0 flex-1 truncate text-[13px] font-medium leading-[17px] text-foreground"
            title={i.title}
          >
            {i.title}
          </span>
          {/* The collapsed stack keeps the time; its count follows, never replaces it. */}
          {time ? (
            <span className="shrink-0 whitespace-nowrap text-[11px] leading-[15px] tabular-nums text-muted-foreground">
              {time}
            </span>
          ) : null}
          {stack ? (
            <span className="h-[19px] min-w-[20px] shrink-0 rounded-full bg-state-hover px-[5px] text-center text-[11px] font-semibold leading-[19px] tabular-nums text-foreground">
              {stack.count}
            </span>
          ) : null}
          {queued > 0 ? (
            <span
              className="inline-flex shrink-0 items-center gap-[3px] text-[11px] tabular-nums text-muted-foreground"
              role="img"
              aria-label={queuedText}
              title={queuedText}
            >
              <Icon name="MessageSquare" className="size-3" />
              {queued}
            </span>
          ) : null}
        </span>
        {model || phaseBadge || note ? (
          <span className="flex min-w-0 items-center gap-[5px] text-[11px] leading-[14px] text-muted-foreground/80">
            {model ? <span className="min-w-0 truncate">{model}</span> : null}
            {phaseBadge ? (
              <span
                className={`shrink-0 whitespace-nowrap font-medium ${phaseBadge.warn ? "text-warning-text" : "text-muted-foreground"}`}
              >
                {model ? `· ${phaseBadge.label}` : phaseBadge.label}
              </span>
            ) : null}
            {/* AGT-556: why it was restarted or moved to another model, after the model. */}
            {note ? (
              <span
                className={`min-w-0 flex-1 ${i.waitsFor ? "line-clamp-2 break-words" : "truncate"}`}
                title={note}
              >
                {model || phaseBadge ? `· ${note}` : note}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </>
  );
  const bodyClass = "flex min-w-0 flex-1 items-center gap-2 py-[5px] pl-2.5 pr-1.5";
  return (
    <div
      className={`flex min-h-[42px] items-stretch [@media(pointer:coarse)]:min-h-11 ${top ? "" : "border-t border-border"}`}
    >
      {onExpand && stack ? (
        <button
          type="button"
          aria-expanded="false"
          aria-label={`Expand: ${workCountLabel(stack.count - stack.waiting, stack.waiting)}`}
          onClick={onExpand}
          className={`${bodyClass} text-left hover:bg-state-hover`}
        >
          {body}
        </button>
      ) : (
        <div className={bodyClass}>{body}</div>
      )}
      {stack ? null : (
        <button
          type="button"
          aria-label={`Stop: ${i.title}`}
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            const before = taskState;
            void onStop().then((after) => {
              // The call failed, or it is over and nothing changed (the work
              // was not running any more, or is still stopping): the control
              // comes back. A changed state reaches this line with the next data.
              if (after === null || after === before) setStopping(false);
            });
          }}
          // 44 px to the touch (AGT-556 acceptance 12).
          className="flex min-w-11 shrink-0 items-center justify-center border-l border-border px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:hover:bg-transparent"
        >
          {stopping ? "stopping…" : "Stop"}
        </button>
      )}
      <button
        type="button"
        aria-label={`Open worker: ${i.title}`}
        onClick={onOpen}
        className="flex w-9 shrink-0 items-center justify-center border-l border-border text-muted-foreground hover:bg-state-hover hover:text-foreground [@media(pointer:coarse)]:w-11"
      >
        <Icon name="ChevronRight" className="size-[18px]" />
      </button>
    </div>
  );
}

// ----- a worker's card, in the agent's chat (B-078) -------------------------------------------

/**
 * A card in a worker's thread that waits on the user (a login, an upload, an
 * approval, a question), shown where the user talks to the agent: one line of
 * what is needed, and the card itself under it (the
 * worker thread's own view, where BB renders the card and its buttons). Once
 * the card is answered the line stays, folded, with how it ended.
 */
function CardAsk({
  entry,
  task,
  live,
  expanded,
  labels,
  onToggle,
  onOpen,
}: {
  entry: TaskEntry;
  task: TaskView | undefined;
  live: boolean;
  expanded: boolean;
  labels: (typeof CHAT_LABELS)["choice"];
  onToggle: () => void;
  onOpen: () => void;
}) {
  const threadId = task?.threadId ?? entry.thread;
  const btn =
    "rounded px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-state-hover [@media(hover:none)_and_(pointer:coarse)]:px-2.5 [@media(hover:none)_and_(pointer:coarse)]:py-1.5";
  if (!live) {
    const outcome =
      entry.cardOutcome ??
      (task?.needsDismissed && task.interactionId === entry.cardId ? "dismissed" : null);
    return (
      <div className="my-2" data-entry={entry.id}>
        <MessageHeader
          title={entry.text ?? entry.title}
          tie={entry.inReplyTo}
          tone="work"
          suffix={`· ${outcome ? outcomeLabel(outcome) : "closed"}`}
          lead={
            <Icon name={outcome === "done" ? "Check" : "CircleX"} className="size-3.5 shrink-0" />
          }
          details={[
            entry.text ? entry.title : "",
            entry.model || task?.modelLabel ? `Worker: ${entry.model || task?.modelLabel}` : "",
          ]}
          ts={entry.ts}
          open={threadId ? { label: `Open thread: ${entry.title}`, onOpen } : undefined}
        />
      </div>
    );
  }
  return (
    <section
      aria-label="Waiting on you"
      className="my-2 rounded-md border-l-2 border-warning bg-warning/10 py-1.5 pl-2 pr-1"
      data-entry={entry.id}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Icon name="AlertCircle" className="mt-0.5 size-4 shrink-0 text-warning-text" />
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm text-foreground">
            {entry.approvalDetail
              ? labels.approval.asks(labels.approval.subject[entry.approvalDetail.subjectKind])
              : (entry.text ?? entry.title)}
          </p>
          <p
            className="break-words text-xs text-muted-foreground"
            title={
              entry.model || task?.modelLabel
                ? `Worker: ${entry.model || task?.modelLabel}`
                : undefined
            }
          >
            {entry.title}
          </p>
          {entry.inReplyTo ? <TieLine to={entry.inReplyTo} align="left" /> : null}
        </div>
        <span className="flex shrink-0 flex-wrap justify-end gap-0.5">
          {threadId ? (
            <button type="button" className={btn} onClick={onToggle} aria-expanded={expanded}>
              {expanded ? "Hide card" : "Show card"}
            </button>
          ) : null}
        </span>
      </div>
      {entry.approvalDetail ? (
        <div className="mt-1.5 mr-1">
          <ApprovalSummaryBlock detail={entry.approvalDetail} labels={labels} />
        </div>
      ) : null}
      {expanded && threadId ? (
        <div className="mt-1.5 mr-1 h-[min(420px,55vh)] overflow-hidden rounded-md border border-border bg-background">
          <ThreadChat threadId={threadId} variant="compact" />
        </div>
      ) : null}
    </section>
  );
}

// ----- what waits on the user (lib/waiting.ts) ------------------------------------------------

function Notice({
  slug,
  entry,
  onAction,
  open = false,
  onToggle,
}: {
  slug: string;
  entry: NoticeEntry;
  /** AGT-580: `entry.details` are shown, under the line. */
  open?: boolean;
  onToggle?: () => void;
  onAction: (e: NoticeEntry & { editApply?: boolean }) => void;
}) {
  const copy = entry.loginLanguage ? CHAT_LABELS : null;
  const tall = !!entry.details || !!entry.action || !!copy;
  const line = (
    <div
      // B-177: the text wraps (a URL too) and the buttons move under it on a narrow column.
      className={`${entry.details ? "" : "my-2 "}flex flex-wrap items-start gap-x-2 gap-y-1 text-xs ${shownLevel(entry) === "error" ? "text-destructive-text" : "text-muted-foreground"}`}
    >
      <Icon
        name={shownLevel(entry) === "error" ? "AlertCircle" : "Info"}
        // The first line of the text, with the button's height beside it when there is one.
        className={`${tall ? "mt-[9px]" : "mt-px"} size-3.5 shrink-0`}
      />
      <span
        className={`${tall && !entry.details ? "py-2" : ""} min-w-[12rem] flex-1 break-words [overflow-wrap:anywhere]`}
      >
        {entry.details ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex min-h-8 w-full items-start gap-1.5 rounded-md py-2 text-left hover:underline [overflow-wrap:anywhere]"
          >
            <Icon name={open ? "ChevronDown" : "ChevronRight"} className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0">{entry.text}</span>
          </button>
        ) : entry.settled ? (
          `${entry.text.replace(/\.$/, "")}: answered.`
        ) : (
          entry.text
        )}
      </span>
      {copy ? (
        <Button size="sm" variant="ghost" asChild>
          <a href="/settings/providers">{copy.signIn}</a>
        </Button>
      ) : null}
      {entry.action === "retry-front-desk" ? (
        <Button size="sm" variant="ghost" onClick={() => onAction(entry)}>
          {copy?.retry ?? "Retry"}
        </Button>
      ) : null}
      {entry.action === "open-front-desk-interaction" && !entry.settled ? (
        <Button size="sm" variant="ghost" onClick={() => onAction(entry)}>
          Open
        </Button>
      ) : null}
      {entry.action === "send-anyway" && entry.blockedId ? (
        <Button size="sm" variant="ghost" onClick={() => onAction(entry)}>
          Send anyway
        </Button>
      ) : null}
      {entry.action === "routine-edit" && entry.routineId && !entry.settled ? (
        <span className="ml-auto flex shrink-0 gap-1">
          <Button size="sm" variant="ghost" onClick={() => onAction({ ...entry, editApply: true })}>
            Apply
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onAction({ ...entry, editApply: false })}
          >
            Discard
          </Button>
        </span>
      ) : null}
    </div>
  );
  if (!entry.details) return line;
  // AGT-580: what the agent wrote is not the error: its usual colour, size and markup.
  return (
    <div className="my-2">
      {line}
      {open ? (
        <div className="mt-1 min-w-0 pl-[22px] text-sm leading-6 text-foreground [overflow-wrap:anywhere]">
          <RichText slug={slug} text={entry.details} vis={undefined} />
        </div>
      ) : null}
    </div>
  );
}

function Pane({
  threadId,
  title,
  onClose,
}: {
  threadId: string;
  title: string;
  onClose: () => void;
}) {
  return (
    <aside
      className="flex min-h-0 w-1/2 flex-col border-l border-border bg-background max-md:absolute max-md:inset-0 max-md:z-30 max-md:w-full max-md:border-l-0"
      aria-label={title}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm">
        <span className="flex-1 truncate font-medium">{title}</span>
        <Button size="sm" variant="ghost" aria-label="Close" onClick={onClose}>
          <Icon name="X" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <ThreadChat threadId={threadId} variant="compact" />
      </div>
    </aside>
  );
}

// ----- the chat -----------------------------------------------------------------------------

/**
 * The reading position (B-045): the element at the list's top edge (lib/chatScroll.ts
 * findAnchor), then the next few rows that start in view in case it leaves
 * the page (a "working…" line goes when its result comes), each with its
 * distance from the list's top; and the scroll position it was measured at.
 */
interface Reading {
  top: number;
  anchors: Array<{ node: Element; offset: number }>;
}

/** The children of an element as laid out; a wrapper with no box of its own is looked through. */
function placedChildren(of: Element): Placed<Element>[] {
  const out: Placed<Element>[] = [];
  for (const c of Array.from(of.children)) {
    const r = c.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      if (c.children.length) out.push(...placedChildren(c));
      continue;
    }
    out.push({ node: c, top: r.top, bottom: r.bottom });
  }
  return out;
}

function measureReading(el: HTMLElement): Reading | null {
  const content = el.firstElementChild;
  if (!content || el.clientHeight <= 0) return null;
  const box = el.getBoundingClientRect();
  const rows = placedChildren(content);
  const first = findAnchor<Element>((of) => (of ? placedChildren(of) : rows), box.top, box.bottom);
  if (!first) return null;
  const anchors = [{ node: first.node, offset: first.top - box.top }];
  for (const r of rows) {
    if (anchors.length >= 4) break;
    if (r.top > first.top && r.top < box.bottom && !r.node.contains(first.node))
      anchors.push({ node: r.node, offset: r.top - box.top });
  }
  return { top: el.scrollTop, anchors };
}

/** How far to scroll so what they read is back where it was: the first anchor still on the page decides. */
function readingShift(el: HTMLElement, r: Reading): number {
  const top = el.getBoundingClientRect().top;
  for (const a of r.anchors) {
    if (!a.node.isConnected) continue;
    const box = a.node.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) continue;
    return anchorCorrection(a.offset, box.top - top);
  }
  return 0;
}

/** AGT-436: the top-level entries in view, by id, with their distance from the list's top. */
function measurePage(el: HTMLElement): PageAnchor[] {
  const box = el.getBoundingClientRect();
  if (box.height <= 0) return [];
  const selector = "[data-entry], [data-entries]";
  const out: PageAnchor[] = [];
  for (const n of Array.from(el.querySelectorAll<HTMLElement>(selector))) {
    if (n.parentElement?.closest(selector)) continue;
    const r = n.getBoundingClientRect();
    if (!r.height || r.bottom <= box.top) continue;
    if (r.top >= box.bottom || out.length >= PAGE_ANCHORS) break;
    // A folded stack is found again by any of its members.
    const id = n.dataset.entry ?? n.dataset.entries?.split(" ")[0];
    if (id) out.push({ id, offset: r.top - box.top });
  }
  return out;
}

/** AGT-436: an entry's distance from the list's top, or null when it is not on the page. */
function entryOffset(el: HTMLElement, id: string): number | null {
  const key = CSS.escape(id);
  const n =
    el.querySelector<HTMLElement>(`[data-entry="${key}"]`) ??
    el.querySelector<HTMLElement>(`[data-entries~="${key}"]`);
  if (!n) return null;
  const r = n.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return r.top - el.getBoundingClientRect().top;
}

/** AGT-436: a page asked for at an edge that has not come by then is given up. */
const PAGE_WAIT_MS = 15_000;

export function AgentChat({
  slug,
  agentName,
  personalProjectId,
  hostId,
  defaultModel,
  workerModel,
  onOpenFiles,
}: {
  slug: string;
  agentName: string;
  personalProjectId: string | null;
  hostId: string | null;
  defaultModel: ModelValue;
  workerModel: ModelValue;
  onOpenFiles: () => void;
}) {
  // Null shows the newest page; `around` shows a window of older entries.
  const [win, setWin] = useState<{ around: string; keep?: string } | null>(null);
  // The entry a window was opened for: it is centred (a jump) and may flash.
  const [target, setTarget] = useState<{ anchor: string; flash: boolean } | null>(null);
  // AGT-436: a page loaded at an edge, on its way: the window asked for, when
  // it was asked for, and the entries in view noted in the render that brings
  // it (lib/chatScroll.ts pageShift). It alone moves the list for that page.
  const pageKeep = useRef<{ around: string; at: number; snap: PageAnchor[] | null } | null>(null);
  // Set while our jump scrolls (lib/chatScroll.ts JUMP_SETTLE_MS): an entry
  // arriving meanwhile must not pull the list back to the newest one, and its
  // scroll events load no page.
  const jumpUntil = useRef(0);
  const chat = useChat(slug, win ?? {});
  /** AGT-54: the reader is above the end of the newest page (kept by the scroll handler). */
  const readingUp = useRef(false);
  const grownPage = useRef<{ slug: string; entries: PublicEntry[] } | null>(null);
  // Paging between windows of older entries: the old page stays
  // on screen until the next one arrives, so the list never empties and the
  // reading position survives. Only between windows: "Jump to latest" keeps
  // its own landing rules, which start from an empty list.
  const held = useRef<{ slug: string; data: NonNullable<typeof chat.data> } | null>(null);
  // AGT-435: when the list last moved, and whether a finger is on it. A page
  // loaded at an edge that comes while the list moves waits, the old page on
  // screen, until it stops (lib/chatScroll.ts listSettled).
  const lastMove = useRef(0);
  const touching = useRef(false);
  const [, settled] = useReducer((n: number) => n + 1, 0);
  const pageWaits =
    !!chat.data &&
    !!pageKeep.current &&
    !pageKeep.current.snap &&
    win?.around === pageKeep.current.around &&
    held.current?.slug === slug &&
    // Never past the give-up: a finger that never lifts lets it in then.
    Date.now() - pageKeep.current.at < PAGE_WAIT_MS &&
    !listSettled(lastMove.current, touching.current, Date.now());
  if (chat.data && !pageWaits) held.current = { slug, data: chat.data };
  const chatData = pageWaits
    ? held.current?.data
    : (chat.data ?? (win && held.current?.slug === slug ? held.current.data : undefined));
  const chatLoading = !chatData && chat.isLoading;
  const tasks = useTasks(slug);
  const rpc = useRpc<typeof rpcContract>();
  const panel = useAppPanel();
  const navigate = useBbNavigate();
  const agentsList = useAgents();
  const peers = useMemo(
    () => new Map((agentsList.data?.agents ?? []).map((a) => [a.slug, a])),
    [agentsList.data],
  );
  const [reply, setReply] = useState<ReplyTarget | null>(null);
  const [pane, setPane] = useState<{ threadId: string; title: string } | null>(null);
  const backgroundOpen = useBackgroundOpen();
  // One line above the composer, always in view: the outcome of an action
  // started from anywhere in the chat, an error in red (H4).
  const [flash, setFlash] = useState<{ text: string; error: boolean } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Opened messages between agents, per agent: entry ids repeat across chats.
  const [folds, setFolds] = useState<{ slug: string; ids: ReadonlySet<string> }>({
    slug,
    ids: new Set(),
  });
  const opened = folds.slug === slug ? folds.ids : NO_IDS;
  const toggleFold = (id: string) =>
    setFolds((f) => {
      const ids = new Set(f.slug === slug ? f.ids : []);
      if (!ids.delete(id)) ids.add(id);
      return { slug, ids };
    });
  // B-206: opened stacks of agent messages, per agent, in memory (collapsed by default).
  const [stackFolds, setStackFolds] = useState<{ slug: string; ids: ReadonlySet<string> }>({
    slug,
    ids: new Set(),
  });
  const stackOpened = stackFolds.slug === slug ? stackFolds.ids : NO_IDS;
  const setStack = (ids: readonly string[], open: boolean) =>
    setStackFolds((f) => {
      const next = new Set(f.slug === slug ? f.ids : []);
      for (const id of ids) open ? next.add(id) : next.delete(id);
      return { slug, ids: next };
    });
  const setStackRef = useRef(setStack);
  setStackRef.current = setStack;
  // AGT-647: expanded ExchangeBlock segments and "N earlier" groups (in-memory only).
  const [exchangeFolds, setExchangeFolds] = useState<{ slug: string; ids: ReadonlySet<string> }>({
    slug,
    ids: new Set(),
  });
  const exchangeOpened = exchangeFolds.slug === slug ? exchangeFolds.ids : NO_IDS;
  const setExchangeOpen = (segmentId: string, open: boolean) =>
    setExchangeFolds((f) => {
      const next = new Set(f.slug === slug ? f.ids : []);
      if (open) next.add(segmentId);
      else next.delete(segmentId);
      return { slug, ids: next };
    });
  const setExchangeOpenRef = useRef(setExchangeOpen);
  setExchangeOpenRef.current = setExchangeOpen;
  const [exchangeEarlier, setExchangeEarlier] = useState<{
    slug: string;
    ids: ReadonlySet<string>;
  }>({ slug, ids: new Set() });
  const earlierOpened = exchangeEarlier.slug === slug ? exchangeEarlier.ids : NO_IDS;
  const setEarlierOpen = (groupKey: string, open: boolean) =>
    setExchangeEarlier((f) => {
      const next = new Set(f.slug === slug ? f.ids : []);
      if (open) next.add(groupKey);
      else next.delete(groupKey);
      return { slug, ids: next };
    });
  const setEarlierOpenRef = useRef(setEarlierOpen);
  setEarlierOpenRef.current = setEarlierOpen;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowAccess = useRef<RowAccess | null>(null);
  /** AGT-556 (D8): a hidden return → the answer whose details hold it. */
  const carriers = useRef<Map<string, string>>(new Map());
  /** The answer a window was opened for instead of the return it holds. */
  const carrierAsked = useRef<string | null>(null);
  // The landing that follows late growth until they scroll (B-124,
  // lib/chatScroll.ts followStep): its target, or null once they scroll, a
  // navigation of ours takes the view, or a window of older entries opens.
  const following = useRef<LandingFollow>(null);
  // The list's geometry right after the landing's last scroll (followTakenOver).
  const landed = useRef<ListGeometry | null>(null);
  const inWindow = useRef(false);
  inWindow.current = !!win;
  // A navigation of ours takes the view (a reveal, a page or a window of older
  // entries, a jump): the landing stops following, and a landing whose first
  // frame has not come yet is off (firstFrameLands).
  const navSeq = useRef(0);
  const pageLanding = useRef<{ anchors: PageAnchor[]; until: number } | null>(null);
  // B-137 (AGT-126): the row they pressed and its distance from the list's
  // top, kept until they scroll themselves (lib/chatScroll.ts pressHeld).
  const pressedRow = useRef<{ node: HTMLElement; offset: number; at: number } | null>(null);
  const takeView = useCallback(() => {
    following.current = null;
    pressedRow.current = null;
    navSeq.current += 1;
    pageLanding.current = null;
  }, []);
  // A star or a file in the Agent panel scrolls here and flashes the
  // entry; an entry older than the loaded page opens a window around it.
  const scrollReq = useScrollRequest(slug);
  const back = useBack(slug);
  // `smooth` only within the loaded page: in a page that just loaded the
  // entry may be thousands of pixels away, and the flash would end mid-scroll.
  const reveal = useCallback(
    (asked: string, flash: boolean, smooth = flash): boolean => {
      // AGT-556 (D8): a return its answer carries has no row: land on the
      // answer and open its details, where the original is.
      const carrier = carriers.current.get(asked);
      const anchor = carrier ?? asked;
      const selector = `[data-entry="${CSS.escape(anchor)}"]`;
      let el = scrollRef.current?.querySelector<HTMLElement>(selector);
      if (!el && rowAccess.current?.has(anchor)) {
        rowAccess.current.mount(anchor);
        smooth = false;
        el = scrollRef.current?.querySelector<HTMLElement>(selector);
      }
      if (!el) {
        // AGT-647: a target inside a folded ExchangeGroup ("N earlier") or ExchangeBlock.
        const exGroup = scrollRef.current?.querySelector<HTMLElement>(
          `[data-exchange-group][data-entries~="${CSS.escape(anchor)}"]`,
        );
        if (exGroup) {
          const groupKey = exGroup.dataset.exchangeGroup;
          if (groupKey) flushSync(() => setEarlierOpenRef.current(groupKey, true));
        }
        const exSeg =
          scrollRef.current?.querySelector<HTMLElement>(
            `[data-exchange-segment="${CSS.escape(anchor)}"]`,
          ) ??
          scrollRef.current?.querySelector<HTMLElement>(
            `[data-exchange-segment][data-entries~="${CSS.escape(anchor)}"]`,
          );
        if (exSeg) {
          const segId = exSeg.dataset.exchangeSegment;
          if (segId && anchor !== segId) {
            flushSync(() => setExchangeOpenRef.current(segId, true));
            el = scrollRef.current?.querySelector<HTMLElement>(selector);
          } else {
            el = exSeg;
          }
        }
      }
      if (!el) {
        // A member of a folded stack: open the stack, then find the member.
        const stack = scrollRef.current?.querySelector<HTMLElement>(
          `[data-entries~="${CSS.escape(anchor)}"]`,
        );
        if (stack) {
          const ids = (stack.dataset.entries ?? "").split(" ").filter(Boolean);
          flushSync(() => setStackRef.current(ids, true));
          el = scrollRef.current?.querySelector<HTMLElement>(selector);
        }
      }
      if (!el) return false;
      // AGT-637: a part whose text the answer does not show: its original in the fold.
      el = el.querySelector<HTMLElement>(`[data-original="${CSS.escape(anchor)}"]`) ?? el;
      const inDetails = !!carrier || carrierAsked.current === asked;
      carrierAsked.current = null;
      const details = inDetails
        ? el.querySelector<HTMLElement>('[data-details-toggle][aria-expanded="false"]')
        : null;
      if (details) {
        // Not a click: the list keeps a pressed row where it is.
        flushSync(() => details.dispatchEvent(new Event(OPEN_DETAILS)));
        // The row that grows would stop a smooth scroll on its way.
        smooth = false;
      }
      for (
        let box = el.closest("details");
        box;
        box = box.parentElement?.closest("details") ?? null
      ) {
        box.open = true;
      }
      takeView();
      // AGT-435: a smooth jump is ours until it settles: its scroll events
      // load no page midway.
      if (smooth) jumpUntil.current = Date.now() + JUMP_SETTLE_MS;
      el.scrollIntoView({
        block: flash ? "start" : "center",
        behavior: smooth ? "smooth" : "auto",
      });
      if (!flash) return true;
      const ring = ["ring-2", "ring-brand/60", "ring-offset-4", "ring-offset-background"];
      el.classList.add("rounded-xl", ...ring);
      setTimeout(() => el.classList.remove(...ring), 1600);
      return true;
    },
    [takeView],
  );
  // AGT-639: this visit goes to the newest message, not to the «N new» line.
  const toNewest = useRef(false);
  useEffect(() => {
    if (!scrollReq) return;
    if (scrollReq.anchor === NEWEST) {
      toNewest.current = true;
      clearScroll(scrollReq.n);
      takeView();
      setWin(null);
      // The chat may be on screen already, beside the thread.
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (!reveal(scrollReq.anchor, true)) {
        setTarget({ anchor: scrollReq.anchor, flash: true });
        setWin({ around: scrollReq.anchor });
      }
      clearScroll(scrollReq.n);
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollReq, reveal, takeView]);
  // AGT-54: above the end the newest page grows instead of sliding (lib/chatScroll.ts).
  const rawEntries: PublicEntry[] = chatData?.entries ?? [];
  const entries: PublicEntry[] =
    !win && readingUp.current && grownPage.current?.slug === slug
      ? growPage(grownPage.current.entries, rawEntries, chatNum)
      : rawEntries;
  grownPage.current = win ? null : { slug, entries };
  const starred = useMemo(() => new Set(chatData?.starred ?? []), [chatData]);
  const taskByRef = useMemo(
    () => new Map((tasks.data?.tasks ?? []).map((t) => [t.ref, t])),
    [tasks.data],
  );
  const running = useMemo(() => runningItems(tasks.data?.tasks), [tasks.data]);
  const [justSentDesk, setJustSentDesk] = useState(0);
  useEffect(() => {
    if (!justSentDesk) return;
    const timer = setTimeout(() => setJustSentDesk(0), 2_000);
    return () => clearTimeout(timer);
  }, [justSentDesk]);
  const lastId = entries[entries.length - 1]?.id;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const answered = useMemo(() => answeredAsks(entries), [entries]);
  // AGT-556 (D2): the parts of an answer block count (lib/chatTier.ts).
  const latestOfTask = useMemo(() => latestTaskEntries(entries), [entries]);
  // AGT-556 (D8): one timer at the nearest end of a «reading the result» line,
  // not a ticking clock: the conversation redraws once, when the line expires.
  const [readingClock, setReadingClock] = useState(() => Date.now());
  const readingEnds = useMemo(() => {
    let first = Number.POSITIVE_INFINITY;
    for (const x of entries) {
      if (x.returnShown?.as !== "reading") continue;
      const end = Date.parse(x.ts) + READING_MAX_MS;
      if (end > readingClock && end < first) first = end;
    }
    return first;
  }, [entries, readingClock]);
  useEffect(() => {
    if (!Number.isFinite(readingEnds)) return;
    const timer = setTimeout(
      () => setReadingClock(Date.now()),
      Math.max(0, readingEnds - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [readingEnds]);
  // AGT-121: when the user last wrote; a «reply to check» before that was answered.
  const lastUserTs = useMemo(() => {
    let ts = "";
    for (const e of entries) if (e.kind === "user" && e.sender.kind === "user") ts = e.ts;
    return ts;
  }, [entries]);
  // AGT-127: a question card is drawn by its own branch, so it never carries «· closed».
  const lastCardOfTask = useMemo(() => lastMessageCardOfTask(entries), [entries]);

  // Replies (Telegram-style): who wrote a message, the chip for the composer,
  // and a jump to the original, loading a window around it when it is older.
  const authorOf = (e: PublicEntry): string => {
    if (e.kind === "user")
      return e.sender.kind === "agent"
        ? (peers.get(e.sender.slug)?.name ?? e.sender.slug)
        : e.sender.kind === "user"
          ? "You"
          : e.sender.kind === "cli"
            ? "Command line"
            : "Another thread";
    if (e.kind === "relay")
      return e.dir === "out"
        ? `→ ${peers.get(e.peer)?.name ?? e.peer}`
        : (peers.get(e.peer)?.name ?? e.peer);
    if (e.kind === "task") return e.link?.title ?? e.title;
    return agentName;
  };
  const oneLine = (s: string) => plainText(s).replace(/\s+/g, " ").trim().slice(0, 160);
  const replyTo = (e: PublicEntry) => {
    const text = "text" in e && typeof e.text === "string" ? e.text : "";
    setReply({
      entryId: e.id,
      ref: e.kind === "task" ? e.task : null,
      by: authorOf(e),
      text: oneLine(text),
    });
  };
  const jumpTo = (id: string) => {
    if (!reveal(id, true)) {
      setTarget({ anchor: id, flash: true });
      setWin({ around: id });
    }
  };
  const quoteFor = (e: UserEntry): { by: string; text: string; jump: string | null } | null => {
    if (e.quote) {
      const original = e.replyEntry ? entries.find((x) => x.id === e.replyEntry) : undefined;
      const by = original
        ? authorOf(original)
        : e.quote.by === "user"
          ? "You"
          : e.quote.by === "agent"
            ? agentName
            : e.quote.by === "relay"
              ? peers.get(e.quote.label)?.name || e.quote.label || "Another agent"
              : e.quote.label;
      return { by, text: e.quote.text, jump: e.replyEntry ?? null };
    }
    // A reply from before quotes: the task card's title, jumping to its latest card.
    if (e.replyTo) {
      const title = taskByRef.get(e.replyTo)?.title;
      return title ? { by: title, text: "", jump: latestOfTask.get(e.replyTo) ?? null } : null;
    }
    return null;
  };

  // A window just loaded: show the entry it was opened for.
  useEffect(() => {
    if (!target || chat.isFetching) return;
    const t = target;
    const frame = requestAnimationFrame(() => {
      if (reveal(t.anchor, t.flash, false)) return setTarget(null);
      // AGT-556 (D8): the window holds the return, and its answer is on another page.
      const carrier = carriers.current.get(t.anchor);
      if (!carrier) {
        // AGT-637: an entry that is gone must not hold back the paging.
        const has = entries.some(
          (e) => e.id === t.anchor || e.parts?.some((p) => p.id === t.anchor),
        );
        if (!has) setTarget(null);
        return;
      }
      carrierAsked.current = carrier;
      setTarget({ ...t, anchor: carrier });
      setWin({ around: carrier });
    });
    return () => cancelAnimationFrame(frame);
  });

  // Pages beyond the loaded one: scrolling near the top loads
  // older entries, near the bottom of a window the newer ones; "Show earlier"
  // and "Show later" do the same. What they were reading stays in place.
  const loadPage = (dir: "older" | "newer") => {
    const el = scrollRef.current;
    if (!el) return;
    // The first or last entry on screen: not every entry renders (an old
    // task's status line does not), and the anchor must be found again.
    const selector = "[data-entry], [data-entries]";
    const shown = Array.from(el.querySelectorAll<HTMLElement>(selector)).filter(
      (n) => !n.parentElement?.closest(selector),
    );
    const n = dir === "older" ? shown[0] : shown.at(-1);
    const members = n?.dataset.entries?.split(" ");
    // A folded stack represents its newest row, even when paging backwards.
    const id = rowAccess.current
      ? (dir === "older" ? rawEntries[0] : rawEntries.at(-1))?.id
      : ((dir === "older" ? members?.[0] : members?.at(-1)) ?? n?.dataset.entry);
    if (!n || !id) {
      // AGT-434: a page of hidden events still has a server cursor to page from.
      const edge = dir === "older" ? rawEntries[0] : rawEntries.at(-1);
      if (!edge) return;
      takeView();
      setTarget(null);
      setWin({ around: edge.id });
      return;
    }
    if (win?.around === id) return;
    takeView();
    // AGT-436: what they read is measured when the page comes, not now: a
    // flick goes on moving the list while the page loads.
    pageKeep.current = { around: id, at: Date.now(), snap: null };
    const box = el.getBoundingClientRect();
    const far = keepEdge(
      shown.map((node) => {
        const r = node.getBoundingClientRect();
        return { node, top: r.top, bottom: r.bottom };
      }),
      box.top,
      box.bottom,
      dir,
    );
    const ids = far?.dataset.entries?.split(" ");
    const keep = (dir === "older" ? ids?.at(-1) : ids?.[0]) ?? far?.dataset.entry;
    setWin(keep ? { around: id, keep } : { around: id });
  };

  // What the user has not read. The server keeps a cursor and the entries
  // read past it; `seen` holds what this page read since, until the
  // server's answer catches up. Each entry is read on its own:
  // reading one never reads those above it.
  const read = chatData?.read ?? null;
  const serverUnread = chatData?.unread ?? null;
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const effRead = useMemo(
    () => (read ? { cursor: read.cursor, ahead: [...read.ahead, ...seen] } : null),
    [read, seen],
  );
  const unreadHere = useMemo(
    () => (effRead ? unreadEntries(entries, effRead) : []),
    [entries, effRead],
  );
  const unreadIds = useMemo(() => new Set(unreadHere.map((e) => e.id)), [unreadHere]);
  const unreadIdsRef = useRef(unreadIds);
  useLayoutEffect(() => {
    unreadIdsRef.current = unreadIds;
  }, [unreadIds]);
  // Unread outside the loaded page: before it, or after it in a window of
  // older entries.
  const liveCount = useMemo(() => {
    if (!serverUnread || !read) return 0;
    const onPage = entries.filter((e) => countsForUnread(e) && !isRead(e, read)).length;
    return unreadHere.length + Math.max(0, serverUnread.count - onPage);
  }, [entries, read, serverUnread, unreadHere]);
  const firstLive = useMemo(
    () =>
      firstUnread({
        pageIds: entries.map((e) => e.id),
        unreadOnPage: unreadHere,
        server: serverUnread,
        readHere: seen,
      }),
    [entries, unreadHere, serverUnread, seen],
  );
  // The "N new" line stays where it was put for the visit (lib/unread.ts).
  // Derived during render so the first landing already finds it in the DOM.
  // React's "derived state" pattern: a setState during render re-renders
  // before commit, so the landing effect already finds the line.
  const [line, setLine] = useState<{ divider: Divider | null; count: number }>({
    divider: null,
    count: 0,
  });
  const [fading, setFading] = useState<Divider | null>(null);
  if (chatData) {
    const next = nextDivider(line.divider, {
      slug,
      unread: { count: liveCount, firstId: firstLive?.id ?? null, firstTs: firstLive?.ts ?? null },
      prevCount: line.count,
    });
    if (next !== line.divider || liveCount !== line.count) {
      // Everything under it was read (B-097): the line fades out, then goes.
      if (line.divider && !next && line.divider.slug === slug) setFading(line.divider);
      setLine({ divider: next, count: liveCount });
    }
  }
  const divider = line.divider;
  useEffect(() => {
    if (!fading) return;
    const t = setTimeout(() => setFading(null), LINE_FADE_MS);
    return () => clearTimeout(t);
  }, [fading]);
  // The line on screen: the live one, else the one fading out.
  const shownLine = divider ?? (fading?.slug === slug ? fading : null);

  // Read only after real viewing, page visible and
  // focused: the message's end stays in view READ_DWELL_MS, or they scroll on
  // past it after it stayed on screen that long with its end seen
  // (lib/unread.ts ReadClock). The top of a long message alone never reads
  // it. Only that entry is read.
  const measureRead = useRef<() => void>(() => {});
  const commitRead = useCallback(
    (ids: string[]) => {
      setSeen((prev) => new Set([...prev, ...ids]));
      // Not saved: they turn unread again and are read on the next look.
      void rpc
        .call("chat.markRead", { slug, entryIds: ids })
        .catch(() => setSeen((prev) => new Set([...prev].filter((id) => !ids.includes(id)))));
    },
    [rpc, slug],
  );
  useLayoutEffect(() => {
    const watcher = watchRead(scrollRef, unreadIdsRef, commitRead);
    measureRead.current = watcher.measure;
    return watcher.dispose;
  }, [commitRead]);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !unreadIds.size) {
      measureRead.current();
      return;
    }
    const resize = new ResizeObserver(() => measureRead.current());
    resize.observe(root);
    root.querySelectorAll("[data-entry]").forEach((el) => {
      resize.observe(el);
    });
    measureRead.current();
    return () => resize.disconnect();
  }, [unreadIds]);

  // "Jump to unread": points to the first unread entry, up or
  // down, and hides only while that entry is in view (lib/unread.ts).
  const [jump, setJump] = useState<"up" | "down" | null>(null);
  const jumpTarget = useCallback((): HTMLElement | null => {
    const el = scrollRef.current;
    if (!el || !firstLive || firstLive.at !== "page") return null;
    if (divider && divider.id === firstLive.id) {
      const line = el.querySelector<HTMLElement>("[data-unread-line]");
      if (line) return line;
    }
    return el.querySelector<HTMLElement>(`[data-entry="${firstLive.id}"]`);
  }, [divider, firstLive]);
  const updateJump = useCallback(() => {
    const el = scrollRef.current;
    if (!el || liveCount === 0 || !firstLive) return setJump(null);
    const box = el.getBoundingClientRect();
    if (firstLive.at !== "page") return setJump(jumpDirection({ at: firstLive.at }, box));
    // The entry itself decides whether it is in view; the line above it only
    // where the jump lands.
    const n = el.querySelector<HTMLElement>(`[data-entry="${firstLive.id}"]`);
    const r = n?.getBoundingClientRect() ?? null;
    setJump(jumpDirection({ at: "page", rect: r }, box));
  }, [liveCount, firstLive]);
  useEffect(() => {
    const frame = requestAnimationFrame(updateJump);
    return () => cancelAnimationFrame(frame);
  });
  const toUnread = () => {
    const el = scrollRef.current;
    const t = jumpTarget();
    if (!el || !firstLive) return;
    // On the page but not drawn: nothing to scroll to, and no window to open.
    if (!t && firstLive.at === "page") return;
    takeView();
    if (!t) {
      // Off the loaded page: open a window around it.
      setTarget({ anchor: firstLive.id, flash: false });
      setWin({ around: firstLive.id });
      return;
    }
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const top = el.scrollTop + t.getBoundingClientRect().top - el.getBoundingClientRect().top;
    jumpUntil.current = Date.now() + JUMP_SETTLE_MS;
    atBottom.current = false;
    el.scrollTo({ top: top - LINE_TOP_GAP_PX, behavior: reduce ? "auto" : "smooth" });
  };

  // Keep the newest entry in view; Markdown and frames grow after first paint.
  // Only when the user expects it: first show, "Jump to latest", they were already
  // at the newest message, or they just sent one. Opening a chat with unread
  // messages lands on the "N new" line instead. Reading further up, the
  // view stays put when an agent writes. Nothing here marks anything read:
  // the dwell clock above does.
  const atBottom = useRef(true);
  const sentAtEndTime = useRef(0);
  // A new entry arrives: measured while the old content
  // is still on screen, i.e. during the render that brings it, before React
  // writes it to the page. Following to the end then depends on where they
  // really were, and when they were reading further up the first entry they saw
  // stays where it was (lib/chatScroll.ts).
  const committedLast = useRef<string | undefined>(undefined);
  const beforeArrival = useRef<{ atBottom: boolean; reading: Reading | null } | null>(null);
  {
    const el = scrollRef.current;
    if (el && lastId !== committedLast.current && !beforeArrival.current && committedLast.current) {
      const box = el.getBoundingClientRect();
      const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-entry]")).map((n) => {
        const r = n.getBoundingClientRect();
        return { id: n.dataset.entry ?? "", top: r.top, bottom: r.bottom };
      });
      const last = rowAccess.current ? undefined : rows[rows.length - 1];
      beforeArrival.current = {
        // A landing that follows the end keeps them there (B-124).
        atBottom: atBottomOnArrival(
          following.current === "end" ||
            wasAtBottomBefore(el, last ? last.bottom - box.bottom : null),
          jumpUntil.current,
          Date.now(),
        ),
        reading: box.height > 0 ? measureReading(el) : null,
      };
    }
  }
  // AGT-436: the render that brings a page loaded at an edge, the old page
  // still on screen: note the entries in view where they are now.
  {
    const k = pageKeep.current;
    const el = scrollRef.current;
    if (k && !k.snap && el && chat.data && !pageWaits && win?.around === k.around)
      k.snap = measurePage(el);
  }
  // The reading position (B-045, 2026-11-30): what sits at the list's top
  // edge and its distance from the list's top, measured on every scroll.
  // Content that changes height with no new entry and no scroll of theirs (a
  // chart's frame loading or giving up, a status line, the "N new" line) is
  // put back under it before the frame is painted. Chrome anchors the scroll
  // itself and the shift is then zero; WebKit (iPhone, Safari) did it late or
  // not at all, so the text jumped and jumped back at the next message.
  // `top` is the scroll position it was measured at: a scroll since then
  // (ours, whose event comes a frame later, or Chrome's anchoring) means
  // measure again, never move back.
  const reading = useRef<Reading | null>(null);
  // New entries that arrived below while they read further up: a small hint.
  const [newBelow, setNewBelow] = useState<string | null>(null);
  const shown = useRef<{ slug: string; win: boolean; lastId?: string } | null>(null);
  // Our own scroll to the end fires a scroll event a frame later; content
  // still growing then must not count as "they scrolled away".
  const ownScrollUntil = useRef(0);
  // B-137 (AGT-126): put the row they pressed back at its place; false when no press holds one.
  const keepHeld = useCallback((el: HTMLElement): boolean => {
    const h = pressedRow.current;
    if (!h) return false;
    if (!pressHeld(h.at, Date.now(), h.node.isConnected && el.contains(h.node))) {
      pressedRow.current = null;
      return false;
    }
    const box = h.node.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) return true;
    const shift = anchorCorrection(h.offset, box.top - el.getBoundingClientRect().top);
    if (shift) {
      ownScrollUntil.current = Date.now() + 150;
      el.scrollTop += shift;
    }
    return true;
  }, []);
  const jumpFrame = useRef(0);
  const lastTop = useRef(0);
  // B-206 AC5: the spacer that keeps a folded stack's header in place at the end.
  const hold = useRef(0);
  const holdEl = useRef<HTMLDivElement>(null);
  const setHold = (px: number) => {
    hold.current = px;
    if (holdEl.current) holdEl.current.style.height = px ? `${px}px` : "";
  };
  // Older entries above a list shorter than the screen: there is nothing below
  // to scroll into, so the spacer gives the list that room.
  const moveList = useCallback((el: HTMLElement, shift: number) => {
    const top = el.scrollTop + shift;
    el.scrollTop = top;
    if (top - el.scrollTop < 1) return;
    const content = el.firstElementChild?.getBoundingClientRect().height ?? 0;
    hold.current += Math.max(0, top + el.clientHeight - content);
    if (holdEl.current) holdEl.current.style.height = `${hold.current}px`;
    el.scrollTop = top;
  }, []);
  // Another agent's chat or a new entry: the list moves anyway, the spacer goes.
  const holdFor = `${slug}:${win ? "window" : "latest"}:${entries[entries.length - 1]?.id ?? ""}`;
  useEffect(() => {
    // A page that just landed may need the spacer (moveList).
    if (!holdFor || !hold.current || pageLanding.current) return;
    hold.current = 0;
    if (holdEl.current) holdEl.current.style.height = "";
  }, [holdFor]);
  // The round "to the newest" button; set only when it flips, so scrolling
  // does not re-render the list.
  const [toEnd, setToEnd] = useState(false);
  const onListScroll = () => {
    measureRead.current();
    cancelAnimationFrame(jumpFrame.current);
    jumpFrame.current = requestAnimationFrame(updateJump);
    const el = scrollRef.current;
    if (!el) return;
    if (hold.current)
      setHold(holdTrim(hold.current, el.scrollTop, el.scrollHeight, el.clientHeight));
    reading.current = measureReading(el);
    const dy = el.scrollTop - lastTop.current;
    lastTop.current = el.scrollTop;
    if (dy) lastMove.current = Date.now();
    setToEnd(showToEnd(el, !!win));
    // A scroll of theirs that sent no input we listen for (find in page, focus
    // moving into the list): the sizes did not change, the position did.
    // Proven theirs, so our own scroll's window does not hide it (below).
    if (following.current && followTakenOver(landed.current, el)) {
      following.current = null;
      ownScrollUntil.current = 0;
    }
    const own = ownScrollEvent(Date.now(), ownScrollUntil.current, following.current);
    const edge = edgeLoad({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasMore: !!chatData?.hasMore,
      hasNewer: !!chatData?.hasNewer,
      inWindow: !!win,
      busy:
        chat.isFetching ||
        !!target ||
        pageWaits ||
        (!!pageKeep.current && Date.now() - pageKeep.current.at < PAGE_WAIT_MS),
      ownScroll: own && !jumping(jumpUntil.current, Date.now()),
      dy,
    });
    if (edge) loadPage(edge);
    if (!own) return;
    atBottom.current = isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    readingUp.current = !atBottom.current;
    if (newBelow) {
      const n = el.querySelector<HTMLElement>(`[data-entry="${newBelow}"]`);
      const box = el.getBoundingClientRect();
      if (atBottom.current || (n && n.getBoundingClientRect().top < box.bottom - 24))
        setNewBelow(null);
    }
  };
  // AGT-435: the page came while the list moves: look again once it may
  // have stopped. Each scroll event pushes the moment on.
  useEffect(() => {
    // A finger on the list: its lifting looks again (below).
    if (!pageWaits || touching.current) return;
    const t = setTimeout(settled, settleIn(lastMove.current, Date.now()) + 16);
    return () => clearTimeout(t);
  });
  // AGT-436: the page loaded at an edge is on the page, the list stopped
  // (AGT-435): the entries they read go back where they were in this same
  // commit, before the frame is painted, so nothing in between moves the
  // list. A moving list is never shifted: iOS runs a flick's momentum on in
  // its own process and its position wins over ours.
  useLayoutEffect(() => {
    const k = pageKeep.current;
    const el = scrollRef.current;
    if (!k) return;
    // Another navigation took the view, or the page never came. A page that
    // came and waits for the list to stop is never given up.
    if (win?.around !== k.around || (!chat.data && Date.now() - k.at > PAGE_WAIT_MS)) {
      pageKeep.current = null;
      return;
    }
    if (!k.snap || !el) return;
    pageKeep.current = null;
    // A guard for a list that only looked stopped: on a touch screen it takes
    // no scroll for this frame, so momentum cannot write over the shift.
    const touch = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    if (rowAccess.current) {
      ownScrollUntil.current = Date.now() + 150;
      pageLanding.current = { anchors: k.snap, until: ownScrollUntil.current };
    }
    if (touch) el.style.overflowY = "hidden";
    const found = pageShift(k.snap, (id) => entryOffset(el, id));
    if (!found)
      console.warn("[agents] AGT-436: no entry they read is on the loaded page", {
        around: k.around,
        anchors: k.snap.map((a) => a.id),
      });
    else if (found.shift) {
      ownScrollUntil.current = Date.now() + 150;
      moveList(el, found.shift);
    }
    if (touch)
      requestAnimationFrame(() => {
        el.style.overflowY = "";
      });
    reading.current = measureReading(el);
    lastTop.current = el.scrollTop;
  });
  // A finger lifts anywhere (the entry under it may have left the page): the
  // list may stop now; a page that waits looks again.
  useEffect(() => {
    const up = (e: WindowEventMap["touchend"]) => {
      if (e.touches.length || !touching.current) return;
      touching.current = false;
      lastMove.current = Date.now();
      settled();
    };
    window.addEventListener("touchend", up, { passive: true });
    window.addEventListener("touchcancel", up, { passive: true });
    return () => {
      window.removeEventListener("touchend", up);
      window.removeEventListener("touchcancel", up);
    };
  }, []);
  const hasLine = !!divider;
  // Keep what they see in place when an entry arrives and they are not at the
  // end. Where the browser anchors the scroll itself this is a no-op.
  const arrivedAtBottom = useRef(true);
  /** AGT-22: the chat this visit opened on its end from a page with no "N new" line. */
  const openedWithoutLine = useRef<{ slug: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const prevLast = committedLast.current;
    committedLast.current = lastId;
    const snap = beforeArrival.current;
    beforeArrival.current = null;
    if (!snap || !prevLast || win) return;
    // B-137: a pressed row stays put; the arrival goes below it.
    const held0 = scrollRef.current;
    if (held0 && keepHeld(held0)) {
      reading.current = measureReading(held0);
      return;
    }
    arrivedAtBottom.current = snap.atBottom;
    if (snap.atBottom || !snap.reading) return;
    const el = scrollRef.current;
    if (!el) return;
    const shift = readingShift(el, snap.reading);
    if (!shift) return;
    // B-111 (AGT-100): our own move, as in the ResizeObserver path: the next
    // scroll event is not theirs (no older page), and the keeper reads from here.
    ownScrollUntil.current = Date.now() + 150;
    el.scrollTop += shift;
    reading.current = measureReading(el);
  }, [lastId, win, keepHeld]);
  // The virtualizer can move a row without changing the container's total height.
  const restorePage = useCallback(() => {
    const page = pageLanding.current;
    const el = scrollRef.current;
    if (!page || !el) return false;
    if (Date.now() >= page.until) {
      pageLanding.current = null;
      return false;
    }
    const correction = pageShift(page.anchors, (id) => entryOffset(el, id));
    if (!correction) return false;
    if (correction.shift) {
      moveList(el, correction.shift);
      reading.current = measureReading(el);
    }
    return true;
  }, [moveList]);
  // Any other change of the content's height while they read further up
  // (B-045): put the reading position back. A ResizeObserver runs after
  // layout and before paint, so the shift is never seen. At the bottom the
  // follow rules above decide instead.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      // B-137: a pressed row stays put first.
      if (keepHeld(el)) {
        reading.current = measureReading(el);
        return;
      }
      if (restorePage()) return;
      // A landing that still follows decides instead (B-124, below).
      if (following.current) return;
      const r = reading.current;
      if (!r || atBottom.current || el.clientHeight <= 0) return;
      if (Math.abs(el.scrollTop - r.top) > 0.5) {
        reading.current = measureReading(el);
        return;
      }
      const shift = readingShift(el, r);
      if (!shift) return;
      ownScrollUntil.current = Date.now() + 150;
      el.scrollTop += shift;
      r.top = el.scrollTop;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [keepHeld]);
  // AGT-438 (D-050): the running tray grows or shrinks above the composer;
  // at the end the chat stays at the end through the 180 ms change. Further
  // up the top of the view does not move, so the read message stays put.
  const keepEndOnTray = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !atBottom.current) return;
    const until = Date.now() + 260;
    const step = () => {
      ownScrollUntil.current = Date.now() + 150;
      el.scrollTop = el.scrollHeight;
      if (Date.now() < until) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, []);
  // Land on the end or on the "N new" line, and note what they read there.
  const landOn = useCallback((el: HTMLElement, where: "end" | "line") => {
    ownScrollUntil.current = Date.now() + 150;
    const line = where === "line" ? el.querySelector<HTMLElement>("[data-unread-line]") : null;
    if (line) {
      const top = el.scrollTop + line.getBoundingClientRect().top - el.getBoundingClientRect().top;
      el.scrollTop = top - LINE_TOP_GAP_PX;
    } else el.scrollTop = el.scrollHeight;
    atBottom.current = isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    reading.current = measureReading(el);
    landed.current = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    setToEnd(showToEnd(el, inWindow.current));
  }, []);
  // The "N new" line left (everything under it read): a landing on it stops
  // before the resize, so the reading keeper puts back what they read.
  useLayoutEffect(() => {
    if (hasLine || following.current !== "line") return;
    following.current = null;
    // The follow is over, and with it our own scroll's window: a scroll of
    // theirs in what was left of it would not have counted.
    ownScrollUntil.current = 0;
  }, [hasLine]);
  // The landing follows late growth (B-124): every change of the content's
  // or the list's size lands again, until they scroll the list themselves
  // (a wheel, a moving finger, a scrolling key; a press or a resting finger
  // does not count, unless the press itself changes the content's height).
  // The reading keeper above stands aside meanwhile and takes over from what
  // is on screen when they scroll. Growth also updates the round "to the
  // newest" button.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const stop = (e: Event) => {
      if (!scrollsByInput(e.type, e instanceof KeyboardEvent ? e.key : null)) return;
      pageLanding.current = null;
      // B-137: their own scroll ends the hold of a pressed row.
      pressedRow.current = null;
      if (!following.current) return;
      following.current = null;
      // What scrolls from here is theirs: our own scroll's window is over. A
      // scroll within 150 ms of the last landing left "at the end" stale
      // otherwise, and the reading keeper stood aside for it.
      ownScrollUntil.current = 0;
      reading.current = measureReading(el);
    };
    for (const t of OWN_SCROLL_INPUTS) el.addEventListener(t, stop, { passive: true });
    // A press of theirs that changes the content's height (a folded message
    // opened): the list must not land again and carry what they pressed away
    // from under the finger. The height is compared one frame later, which is
    // before the observer below hears of the change.
    // AGT-580: the list learns a row's new height a frame late (ChatRows places the
    // rows itself), so the pressed row's own height counts as well.
    const heightOf = (row: HTMLElement | null) =>
      content.getBoundingClientRect().height +
      (row?.closest("[data-chat-key]")?.getBoundingClientRect().height ?? 0);
    let pressFrame = 0;
    // The height before the first press of a frame: a second click in the same
    // frame (a label passing its click on) must not measure after the first.
    let pressBefore: number | null = null;
    const pressed = (ev: Event) => {
      if (!following.current) return;
      // AGT-126: the row they pressed, kept in place first while what loads above it grows.
      const row =
        ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-entry]") : null;
      if (pressBefore === null) pressBefore = heightOf(row);
      cancelAnimationFrame(pressFrame);
      pressFrame = requestAnimationFrame(() => {
        const before = pressBefore;
        pressBefore = null;
        if (before === null || !following.current) return;
        if (!pressChangedContent(before, heightOf(row))) return;
        following.current = null;
        ownScrollUntil.current = 0;
        atBottom.current = isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
        const r = measureReading(el);
        // B-137 (AGT-126): until their next scroll, the pressed row is the first
        // anchor, so content that loads late above it (a chart, a card) does
        // not push it off the screen; their scroll measures afresh.
        if (r && row?.isConnected)
          r.anchors.unshift({
            node: row,
            offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top,
          });
        reading.current = r;
      });
    };
    el.addEventListener("click", pressed, { passive: true });
    // B-137 (AGT-126): a press that opens or folds a row holds that row where
    // it was (measured before the press changed anything), whether or not a
    // landing still follows: a chart or card that loads later above it, a
    // fresher page or an arrival does not move it until they scroll.
    let holdFrame = 0;
    const holdPress = (ev: Event) => {
      const row =
        ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-entry]") : null;
      if (!row || !el.contains(row)) return;
      const before = heightOf(row);
      const offset = row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const at = Date.now();
      cancelAnimationFrame(holdFrame);
      holdFrame = requestAnimationFrame(() => {
        if (!pressChangedContent(before, heightOf(row))) return;
        pressedRow.current = { node: row, offset, at };
        keepHeld(el);
      });
    };
    el.addEventListener("click", holdPress, { capture: true, passive: true });
    const ro = new ResizeObserver(() => {
      // B-137: a pressed row stays put; no landing carries it away.
      if (keepHeld(el)) {
        following.current = null;
        setToEnd(showToEnd(el, inWindow.current));
        return;
      }
      const step = followStep(following.current, {
        jumping: jumping(jumpUntil.current, Date.now()),
        lineOnPage: !!el.querySelector("[data-unread-line]"),
      });
      if (step === "stop") {
        // The line left the page: the follow and our own scroll's window end.
        if (following.current) ownScrollUntil.current = 0;
        following.current = null;
      } else if (step !== "wait" && el.clientHeight > 0) landOn(el, step);
      setToEnd(showToEnd(el, inWindow.current));
    });
    ro.observe(content);
    ro.observe(el);
    return () => {
      ro.disconnect();
      for (const t of OWN_SCROLL_INPUTS) el.removeEventListener(t, stop);
      el.removeEventListener("click", pressed);
      el.removeEventListener("click", holdPress, { capture: true });
      cancelAnimationFrame(pressFrame);
      cancelAnimationFrame(holdFrame);
      pressBefore = null;
    };
  }, [landOn, keepHeld]);
  useEffect(() => {
    if (win) {
      // Loading an edge already took the view. Do not cancel its post-layout correction.
      if (!pageLanding.current) takeView();
      shown.current = { slug, win: true, lastId };
      return;
    }
    // Still loading: keep what was shown before, so "first show" and "Jump
    // to latest" survive until the entries arrive.
    if (!lastId) return;
    const prev = shown.current;
    shown.current = { slug, win: false, lastId };
    // Nothing new (a re-render): leave the view alone.
    if (prev && prev.slug === slug && !prev.win && prev.lastId === lastId) return;
    const prevNum = chatNum(prev?.lastId ?? null);
    const arrived = entriesRef.current.filter((e) => chatNum(e.id) > prevNum);
    const sentAtEnd = followsOwnSend(
      arrived.some((e) => e.kind === "user" && e.sender.kind === "user"),
      sentAtEndTime.current,
      Date.now(),
    );
    if (sentAtEnd) sentAtEndTime.current = 0;
    const firstShow = prev?.slug !== slug;
    // AGT-22: the cached page landed this visit on the end with no line; the
    // fresh page brings the line while that landing still follows.
    const opened = openedWithoutLine.current;
    const lineLate =
      !firstShow &&
      opened?.slug === slug &&
      Date.now() - opened.at < LINE_LATE_MS &&
      following.current === "end" &&
      !sentAtEnd;
    // B-137 (AGT-126): a pressed row holds the view against a fresher page or
    // an arrival; opening the chat or a send at the end can still land.
    const listEl = scrollRef.current;
    const isHeld = !firstShow && !sentAtEnd && !!listEl && keepHeld(listEl);
    if (!isHeld) pressedRow.current = null;
    const newQuestion = arrived.some(
      (e) => (e.kind === "agent" || e.kind === "task") && e.choice?.state === "open",
    );
    if (newQuestion && !firstShow && !sentAtEnd && !prev?.win) following.current = null;
    const where = landingWhileHeld(
      landing({
        firstShow,
        backToLatest: prev?.slug === slug && prev.win,
        wasAtBottom: arrivedAtBottom.current && !newQuestion,
        sentAtEnd,
        hasUnreadLine: hasLine && !toNewest.current,
        lineLate,
      }),
      { held: isHeld, firstShow, sentAtEnd },
    );
    openedWithoutLine.current =
      firstShow && where === "end" && !hasLine ? { slug, at: Date.now() } : null;
    arrivedAtBottom.current = true;
    // Reading further up: the view stays; new entries wait, tinted, below,
    // with a small hint.
    if (where === "stay") {
      // The first new entry that shows on the page (status lines that do not
      // render are skipped).
      const shownIds = new Set(
        Array.from(
          scrollRef.current?.querySelectorAll<HTMLElement>("[data-entry]") ?? [],
          (n) => n.dataset.entry,
        ),
      );
      const firstNew = arrived.find((e) => shownIds.has(e.id) || rowAccess.current?.has(e.id));
      if (firstNew) setNewBelow((cur) => cur ?? firstNew.id);
      return;
    }
    setNewBelow(null);
    atBottom.current = where === "end";
    readingUp.current = where !== "end";
    // Late growth (Markdown, frames, cards whose data comes later) is followed
    // by the observer above until they scroll.
    following.current = where;
    landed.current = null;
    const nav = navSeq.current;
    const frame = requestAnimationFrame(() => {
      const el = scrollRef.current;
      const stillFollowing = following.current === where;
      const lands =
        !!el &&
        firstFrameLands({
          navTookOver: navSeq.current !== nav,
          jumping: jumping(jumpUntil.current, Date.now()),
          stillFollowing,
          firstShow,
        });
      if (!el || !lands) {
        // No landing: nothing to follow either, or it would land after the jump.
        if (stillFollowing) following.current = null;
        return;
      }
      landOn(el, where);
      // They scrolled before this frame: what scrolls next is theirs.
      if (!stillFollowing) ownScrollUntil.current = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [lastId, slug, win, hasLine, landOn, takeView, keepHeld]);
  // A window opened or closed, or the page changed, without a scroll. After
  // the landing effect: a landing under way updates the button itself once
  // it lands, so "↓" never flashes before the first landing frame.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && !following.current) setToEnd(showToEnd(el, !!win));
  }, [win, lastId]);

  // The newest message: in a window of older entries the newest page loads
  // ("Jump to latest"); otherwise the list scrolls to its end.
  const toLatest = () => {
    setNewBelow(null);
    takeView();
    if (win) return setWin(null);
    const el = scrollRef.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
  };
  const newCount = newBelow ? countBelow(entries, newBelow) : 0;
  const showNewBelow = newBelow && !win && (!toEnd || newCount === 0) && !(jump && liveCount > 0);

  const waiting = peers.get(slug)?.waiting ?? [];
  // Worker cards in the chat (B-078): the newest that waits opens by itself.
  const [cardOpen, setCardOpen] = useState<Record<string, boolean>>({});
  let newestLiveCard: string | null = null;
  for (const e of entries)
    if (e.kind === "task" && e.cardId && cardLive(e, taskByRef.get(e.task))) newestLiveCard = e.id;
  const lastWaiting = useRef<string | null>(null);
  const [visibleQuestions, setVisibleQuestions] = useState<Set<string>>(new Set());
  const ids = waitingInChat(waiting)
    .map((i) => i.entryId)
    .join(" ");
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !ids) return;
    const anchors = ids.split(" ");
    const measure = () => {
      const box = root.getBoundingClientRect();
      const seen = new Set(
        anchors.filter((id) => {
          const rect = root
            .querySelector(`[data-entry="${CSS.escape(id)}"]`)
            ?.getBoundingClientRect();
          return rect?.height && rect.top >= box.top - 1 && rect.top < box.bottom;
        }),
      );
      setVisibleQuestions((old) =>
        old.size === seen.size && [...seen].every((id) => old.has(id)) ? old : seen,
      );
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(root);
    if (root.firstElementChild) resize.observe(root.firstElementChild);
    const changes = new MutationObserver(measure);
    changes.observe(root, { childList: true, subtree: true });
    root.addEventListener("scroll", measure, { passive: true });
    return () => {
      resize.disconnect();
      changes.disconnect();
      root.removeEventListener("scroll", measure);
    };
  }, [ids, slug]);
  const offscreen = waiting.filter((i) => !i.entryId || !visibleQuestions.has(i.entryId));
  const toNextWaiting = () => {
    const next = nextQuestion(waiting, offscreen, lastWaiting.current);
    if (!next) return;
    lastWaiting.current = next.entryId ?? next.ref;
    if (next.entryId) jumpTo(next.entryId);
    else if (next.threadId) {
      if (next.routed) navigate.toThread(next.threadId);
      else open(next.ref, next.title, next.threadId);
    }
  };
  useEffect(() => {
    if (!waiting.length) lastWaiting.current = null;
    if (
      target &&
      target.anchor === lastWaiting.current &&
      !waiting.some((i) => i.entryId === target.anchor)
    ) {
      setTarget(null);
      toNextWaiting();
    }
  });
  // From the Background panel: the task's waiting card, else its newest
  // "needs you" card on the page. False when there is none to show.
  const showTaskInChat = (ref: string): boolean => {
    const fromWaiting = waiting.find((i) => i.ref === ref)?.entryId;
    const onPage = [...entries]
      .reverse()
      .find((e) => e.kind === "task" && e.task === ref && e.event === "needs_you")?.id;
    const id = fromWaiting ?? onPage;
    if (!id) return false;
    lastWaiting.current = id;
    jumpTo(id);
    return true;
  };

  const toNewBelow = () => {
    const el = scrollRef.current;
    const id = newBelow;
    setNewBelow(null);
    takeView();
    const n = id ? el?.querySelector<HTMLElement>(`[data-entry="${id}"]`) : null;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Gone from the page (a newer page dropped it): the newest message.
    const top = n
      ? el.scrollTop + n.getBoundingClientRect().top - el.getBoundingClientRect().top
      : el.scrollHeight;
    el.scrollTo({ top: top - LINE_TOP_GAP_PX, behavior: reduce ? "auto" : "smooth" });
  };

  const say = useCallback((text: string, error = true) => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlash({ text, error });
    flashTimer.current = setTimeout(() => setFlash(null), 6000);
  }, []);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );
  /** Runs an action; false when it failed (the error is on the strip). */
  const act = useCallback(
    async (work: () => Promise<unknown>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (err) {
        say(errorText(err));
        return false;
      }
    },
    [say],
  );
  const star = (id: string) =>
    void act(() =>
      rpc.call("stars.set", { slug, key: `e:${id}`, starred: !starred.has(`e:${id}`) }),
    );
  const open = (ref: string, title: string, thread: string | null) => {
    const ok = panel.openTab({ tab: TASK_TAB, params: { slug, task: ref, thread, title }, title });
    if (!ok && thread) setPane({ threadId: thread, title });
  };
  const onNotice = (e: NoticeEntry & { editApply?: boolean }) => {
    if (e.action === "routine-edit" && e.routineId && e.editAt && e.editApply !== undefined) {
      const input = { slug, id: e.routineId, at: e.editAt, apply: e.editApply };
      void act(async () => {
        const r = await rpc.call("routines.edit", input);
        say(r.text, !r.ok);
      });
    }
    if (e.action === "retry-front-desk")
      void act(() => rpc.call("frontdesk.retry", { slug, notice: e.id }));
    if (e.action === "send-anyway" && e.blockedId) {
      const id = e.blockedId;
      void act(() => rpc.call("route.sendAnyway", { slug, id }));
    }
    if (e.action === "open-front-desk-interaction")
      void act(async () => {
        const r = await rpc.call("frontdesk.thread", { slug, purpose: "interaction" });
        if (r.threadId) setPane({ threadId: r.threadId, title: "Agent approval" });
      });
  };

  let lastDay = "";
  const copy = CHAT_LABELS;
  const rows: ReactNode[] = [];
  // B-206: rows of messages between agents (row index → entry id) and what a stack shows of them.
  const duplicateReturns = duplicateReturnEntries(entries);
  const memberAt = new Map<number, string>();
  const stackMeta = new Map<string, StackMember>();
  const awaitedIds = new Set<string>();
  const waitingIds = new Set(waiting.flatMap((i) => (i.entryId ? [i.entryId] : [])));
  // AGT-556 (D1): only the newest block of a root lists what still runs for it.
  const newestOfRoot = new Map<string, string>();
  for (const x of entries)
    if ((x.kind === "task" || x.kind === "agent") && x.answer)
      newestOfRoot.set(x.answer.root, x.id);
  carriers.current = new Map(
    entries.flatMap((x) =>
      x.returnShown?.as === "hidden" ? [[x.id, x.returnShown.by] as [string, string]] : [],
    ),
  );
  // AGT-647 (SPEC v2): plan talk rows, exchange groups (above Activity), and non-exchange activity.
  const feedInput: FeedInputItem[] = [];
  for (const logged of entries) {
    if (duplicateReturns.has(logged.id)) continue;
    const original = settledReturn(logged, readingClock);
    const ctx = tierContext(original, {
      tasks: taskByRef,
      latestOfTask,
      waiting: waitingIds,
      answered,
    });
    const tier = chatTier(original, ctx);
    if (tier === "hidden") continue;
    const d = dayLabel(original.ts);
    feedInput.push({ entry: original, tier, ...(d ? { day: d } : {}) });
  }
  const plannedFeed = planFeed(feedInput);
  const exchangeEntryIds = new Set<string>();
  for (const part of plannedFeed) {
    if (part.kind !== "exchanges") continue;
    for (const block of part.blocks) for (const id of block.entryIds) exchangeEntryIds.add(id);
  }
  const entryStarts: Array<{ id: string; start: number }> = [];
  for (const logged of entries) {
    if (duplicateReturns.has(logged.id)) continue;
    if (exchangeEntryIds.has(logged.id)) continue;
    // AGT-556 (D8): «reading the result» ends by itself after ten minutes.
    const original = settledReturn(logged, readingClock);
    // A pointer at a card comment: «AGT-1 · changes needed», «AGT-1 · request».
    const card = cardResult(original);
    const request = card ? null : cardRequest(original);
    const pointer = card
      ? `${card.card} · ${copy.cardResult[card.verdict]}`
      : request
        ? `${request.card} · ${copy.cardRequest}`
        : null;
    // AGT-556 (D5.1): a leading VERDICT line is protocol between agents. The
    // chat shows the text without it; the stored entry never changes.
    const stated =
      original.kind !== "notice" &&
      !(original.kind === "user" && original.sender.kind === "user") &&
      typeof original.text === "string"
        ? shownResult(withoutLate(original.text))
        : null;
    // AGT-564: work that was stopped says so.
    const ended = endedReturn(original);
    const said = ended
      ? copy.ended[ended.byUser ? "byUser" : ended.how](ended.title)
      : (stated?.text ?? null);
    const e =
      said !== null && "text" in original && said !== original.text
        ? ({ ...original, text: said } as typeof original)
        : original;
    const verdictSuffix =
      stated?.verdict && stated.verdict !== "ok" && stated.verdict !== "info"
        ? copy.cardResult[stated.verdict]
        : undefined;
    const isUnread = unreadIds.has(e.id);
    // AGT-556: talk stays in sight, activity folds into the run's one block.
    const ctx = tierContext(e, { tasks: taskByRef, latestOfTask, waiting: waitingIds, answered });
    const task = e.kind === "task" ? taskByRef.get(e.task) : undefined;
    const latest = ctx.latest;
    // Yellow only while the task still waits on this card (B-044).
    const live = ctx.needsLive;
    const tier = chatTier(e, ctx);
    if (tier === "hidden") continue;
    const entryStart = rows.length;
    entryStarts.push({ id: e.id, start: entryStart });
    /** What the block's head shows of this entry, when it is activity. */
    const meta = (m: {
      name?: string;
      work?: string;
      avatar?: StackMember["avatar"];
      summary: string;
      failed?: boolean;
    }) =>
      stackMeta.set(e.id, {
        id: e.id,
        name: m.name ?? "",
        work: m.work,
        avatar: m.avatar ?? null,
        ts: e.ts,
        summary: m.summary,
        failed: m.failed ?? false,
        starred: starred.has(`e:${e.id}`),
        unread: isUnread,
      });
    /** Every row this entry drew belongs to the block, an opened one too. */
    const member = () => {
      if (tier !== "activity") return;
      for (let i = entryStart; i < rows.length; i++) memberAt.set(i, e.id);
    };
    if (e.parts && (e.kind === "task" || e.kind === "agent")) {
      rows.push(
        <AnswerMessage
          key={e.id}
          entry={e}
          parts={e.parts}
          starredPart={e.parts.find((p) => starred.has(`e:${p.id}`))}
          onStar={(p) => star(p.id)}
          onReply={replyTo}
          unread={isUnread}
          header={(p) =>
            p.kind === "task"
              ? {
                  title: p.title,
                  tone: "work",
                  tie: p.inReplyTo,
                  suffix: p.event === "failed" ? "· failed" : undefined,
                  failed: p.event === "failed",
                  ranMs: p.ranMs,
                  ts: p.ts,
                  open: p.thread
                    ? {
                        label: `Open thread: ${p.title}`,
                        onOpen: () => open(p.task, p.title, p.thread),
                      }
                    : undefined,
                }
              : { title: "Front desk", tone: "desk", ts: p.ts }
          }
        >
          <Answer
            labels={copy}
            parts={e.parts}
            pending={(tasks.data?.tasks ?? []).filter(
              (t) =>
                t.answerRoot === e.answer?.root &&
                newestOfRoot.get(t.answerRoot ?? "") === e.id &&
                ["starting", "running", "queued", "needs_you"].includes(t.state),
            )}
            body={(p) => (
              <div className={CONTAIN}>
                <WorkResultText slug={slug} text={shownResult(p.text ?? "").text} vis={p.vis} />
                <TechnicalDetails slug={slug} details={p.details} label={copy.technicalDetails} />
              </div>
            )}
            files={(p) => (
              <>
                <FilesLine slug={slug} entryId={p.id} files={p.files ?? []} onMore={onOpenFiles} />
                {p.event === "failed" &&
                taskByRef.get(p.task)?.state === "failed" &&
                latestOfTask.get(p.task) === p.id ? (
                  <button
                    type="button"
                    onClick={() => void act(() => rpc.call("tasks.retry", { slug, task: p.task }))}
                  >
                    {copy.retry}
                  </button>
                ) : null}
              </>
            )}
            vis={(id) => <VisFrame slug={slug} id={id} />}
            open={(p) => open(p.task, p.title, p.thread)}
            actions={(p) => (
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() =>
                    void copyToClipboard({ text: plainText(shownResult(p.text ?? "").text) })
                  }
                >
                  Copy
                </button>
                <button type="button" onClick={() => replyTo(p)}>
                  Reply
                </button>
                <button type="button" onClick={() => star(p.id)}>
                  {starred.has(`e:${p.id}`) ? "Unstar" : "Star"}
                </button>
              </div>
            )}
          />
        </AnswerMessage>,
      );
      continue;
    }
    if (isRequestReturn(e)) {
      const subject = "text" in e ? /^Not done: «(.+?)»\. «/.exec(e.text ?? "")?.[1] : undefined;
      // AGT-504 (D-100): a notice about agent traffic joins the run's one line.
      const peerSlug =
        e.kind === "relay"
          ? e.peer
          : e.kind === "user" && e.sender.kind === "agent"
            ? e.sender.slug
            : null;
      meta({
        name: peerSlug ? (peers.get(peerSlug)?.name ?? peerSlug) : "",
        summary: [copy.requestReturned, subject].filter(Boolean).join(" · "),
      });
      rows.push(
        <div key={e.id} data-entry={e.id} data-unread={isUnread ? "1" : undefined}>
          <Notice
            slug={slug}
            entry={{
              id: e.id,
              ts: e.ts,
              kind: "notice",
              level: "info",
              text: [copy.requestReturned, subject].filter(Boolean).join(" · "),
            }}
            onAction={onNotice}
          />
        </div>,
      );
      member();
      continue;
    }
    // Messages between agents fold to one line; a click opens the whole one.
    const fold = peerFold(e, answered);
    // AGT-556 (D8): the agent has not answered yet; the line says so, not the result's text.
    const awaited = e.returnShown?.as === "reading";
    if (awaited) awaitedIds.add(e.id);
    const foldStart = rows.length;
    const foldLine = (open: boolean, full?: ReactNode) => {
      if (!fold) return null;
      const peerSlug =
        e.kind === "relay"
          ? e.peer
          : e.kind === "user" && e.sender.kind === "agent"
            ? e.sender.slug
            : (fold.peer ?? null);
      const peer = peerSlug ? peers.get(peerSlug) : undefined;
      // AGT-556 (D5.3): the agent's own note carries its name, not «Another thread».
      const note = e.kind === "agent" && !peerSlug;
      const other =
        e.kind === "task"
          ? (e.link?.title ?? e.title)
          : peerSlug
            ? (peer?.name ?? peerSlug)
            : note
              ? agentName
              : e.kind === "user" && e.sender.kind === "cli"
                ? "Command line"
                : "Another thread";
      const text = "text" in e && typeof e.text === "string" ? e.text : "";
      const title = fold.title ? `${fold.title}: ` : "";
      // A pointer says all it has on the line; the opened row keeps the whole text.
      const summary = pointer ?? `${title}${awaited ? copy.readingResult : peerSummary(text)}`;
      meta({
        name: note ? "" : other,
        ...(e.kind === "task" ? { work: other } : {}),
        avatar: peerSlug
          ? { slug: peerSlug, name: peer?.name ?? peerSlug, avatar: peer?.avatar ?? null }
          : null,
        summary,
        failed: fold.tag === "failed",
      });
      return (
        <PeerLine
          key={e.id}
          entryId={open ? null : e.id}
          open={open}
          onToggle={() => toggleFold(e.id)}
          self={agentName}
          other={other}
          outgoing={fold.from === "self"}
          avatar={
            peerSlug
              ? { slug: peerSlug, name: peer?.name ?? peerSlug, avatar: peer?.avatar ?? null }
              : null
          }
          tag={pointer ? null : fold.tag}
          tagLabel={
            fold.tag === "note"
              ? copy.note
              : fold.tag === "failed"
                ? copy.ended.failed
                : fold.tag === "ask" || fold.tag === "answer" || fold.tag === "result"
                  ? copy.foldTag[fold.tag]
                  : undefined
          }
          solo={note}
          mark={
            e.kind === "relay" && e.dropped
              ? e.dropped === "cancelled"
                ? "cancelled"
                : "not sent"
              : undefined
          }
          waits={
            e.kind === "relay" && e.unsent
              ? `not sent yet${e.unsent.waitsFor ? ` · waits for «${e.unsent.waitsFor}»` : ""}`
              : undefined
          }
          summary={open ? "" : summary}
          whole={!!pointer}
          ts={e.ts}
          starred={starred.has(`e:${e.id}`)}
          unread={open ? false : isUnread}
        >
          {full}
        </PeerLine>
      );
    };
    if (fold && !opened.has(e.id)) {
      rows.push(foldLine(false));
      member();
      continue;
    }
    if (e.kind === "user" && e.sender.kind === "agent") {
      // Another agent's ask, or its answer/result for our ask.
      const peer = peers.get(e.sender.slug);
      const ret = e.sender.returnOf;
      rows.push(
        <AgentMessage
          key={e.id}
          slug={slug}
          entry={e}
          detailsLabel={copy.technicalDetails}
          starred={starred.has(`e:${e.id}`)}
          onStar={() => star(e.id)}
          unread={isUnread}
          onReply={() => replyTo(e)}
          header={
            fold
              ? undefined
              : {
                  title: `${ret ? (peer?.name ?? e.sender.slug) : copy.from(peer?.name ?? e.sender.slug)}${ret?.title ? ` · ${ret.title}` : ""}`,
                  tone: "peer",
                  suffix: verdictSuffix ? `· ${verdictSuffix}` : undefined,
                  lead: (
                    <Avatar
                      slug={e.sender.slug}
                      name={peer?.name ?? e.sender.slug}
                      avatar={peer?.avatar ?? null}
                      size={20}
                    />
                  ),
                  ts: e.ts,
                  open:
                    ret?.kind === "result"
                      ? {
                          label: `Open ${peer?.name ?? e.sender.slug}'s chat`,
                          onOpen: () =>
                            navigate.toPluginPanel(PANEL_ID, {
                              subPath: e.sender.kind === "agent" ? e.sender.slug : "",
                            }),
                        }
                      : undefined,
                }
          }
        />,
      );
    } else if (e.kind === "relay") {
      const peer = peers.get(e.peer);
      rows.push(
        <AgentMessage
          key={e.id}
          slug={slug}
          entry={e}
          detailsLabel={copy.technicalDetails}
          starred={starred.has(`e:${e.id}`)}
          onStar={() => star(e.id)}
          unread={isUnread}
          onReply={() => replyTo(e)}
          header={
            fold
              ? undefined
              : {
                  title:
                    e.dir === "out"
                      ? `→ ${peer?.name ?? e.peer}`
                      : `${peer?.name ?? e.peer}${e.title ? ` · ${e.title}` : ""}`,
                  tone: "peer",
                  suffix: verdictSuffix ? `· ${verdictSuffix}` : undefined,
                  lead:
                    e.dir === "out" ? null : (
                      <Avatar
                        slug={e.peer}
                        name={peer?.name ?? e.peer}
                        avatar={peer?.avatar ?? null}
                        size={20}
                      />
                    ),
                  ts: e.ts,
                }
          }
        />,
      );
    } else if (e.kind === "user") {
      const quote = quoteFor(e);
      const jump = quote?.jump ?? null;
      rows.push(
        <UserMessage
          key={e.id}
          entry={e}
          starred={starred.has(`e:${e.id}`)}
          onStar={() => star(e.id)}
          unread={isUnread}
          quote={quote}
          onQuote={jump ? () => jumpTo(jump) : null}
          onReply={() => replyTo(e)}
          onRetry={() => void act(() => rpc.call("chat.retrySend", { slug, entryId: e.id }))}
        />,
      );
    } else if (
      e.kind === "agent" &&
      e.choice &&
      e.choice.state !== "open" &&
      approvalChoice(e.choice)
    ) {
      // AGT-564: a settled approval is one line: whose work, what, the decision, the time.
      if (tier === "activity")
        meta({
          work: e.choice.head,
          summary: [e.choice.head, approvalLine(e.choice, copy.choice)].filter(Boolean).join(" · "),
        });
      rows.push(
        <DecisionLine
          key={e.id}
          slug={slug}
          entry={e}
          choice={e.choice}
          labels={copy.choice}
          onError={(text) => say(text)}
        />,
      );
    } else if (e.kind === "agent") {
      const message = (
        <AgentMessage
          key={e.id}
          slug={slug}
          // AGT-564: the card below shows the command; the message only asks.
          entry={
            e.choice?.detail
              ? {
                  ...e,
                  text: copy.choice.approval.asks(
                    copy.choice.approval.subject[e.choice.detail.subjectKind],
                  ),
                }
              : e
          }
          detailsLabel={copy.technicalDetails}
          starred={starred.has(`e:${e.id}`)}
          onStar={() => star(e.id)}
          unread={isUnread}
          onReply={() => replyTo(e)}
          header={{ title: "Front desk", tone: "desk", ts: e.ts }}
          footer={
            e.carriedFiles?.length || e.carriedVis?.length || e.ownerProposal ? (
              <>
                {e.carriedFiles?.length ? (
                  <FilesLine
                    slug={slug}
                    entryId={e.id}
                    files={e.carriedFiles}
                    onMore={onOpenFiles}
                  />
                ) : null}
                {e.carriedVis?.map((id) => (
                  <VisFrame key={id} slug={slug} id={id} />
                ))}
                {e.ownerProposal ? (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                    {e.ownerProposal.files.map((file, index) => (
                      <a
                        className="text-brand underline"
                        href={`/api/v1/plugins/agents/http/owner-proposal-file?slug=${encodeURIComponent(slug)}&entry=${encodeURIComponent(e.id)}&index=${index}`}
                        key={file.source}
                        download={file.name}
                      >
                        {file.name}
                      </a>
                    ))}
                    {e.ownerProposalReview === "revoked" ? (
                      <span className="text-muted-foreground">Proposal revoked</span>
                    ) : (
                      <>
                        {e.ownerProposalReview === "reviewed" ? (
                          <span className="text-muted-foreground">Reviewed</span>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void act(() =>
                              rpc.call("chat.ownerProposalReview", {
                                slug,
                                entryId: e.id,
                                revoke: e.ownerProposalReview === "reviewed",
                              }),
                            )
                          }
                        >
                          {e.ownerProposalReview === "reviewed"
                            ? "Revoke proposal"
                            : "Mark reviewed"}
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </>
            ) : null
          }
        />
      );
      // AGT-637: the card it speaks of is settled: no longer a live statement.
      const note = settledNote(e);
      rows.push(
        note ? (
          <SettledNoteLine key={e.id} entry={e} note={note} unread={isUnread}>
            {message}
          </SettledNoteLine>
        ) : (
          message
        ),
      );
    } else if (e.kind === "task" && e.cardId) {
      // A worker's card: shown whether or not it is the task's newest entry (B-078).
      const waitsHere = cardLive(e, task);
      const thread = task?.threadId ?? e.thread;
      if (tier === "activity") meta({ work: e.title, summary: e.text ?? e.title });
      rows.push(
        <CardAsk
          key={e.id}
          entry={e}
          task={task}
          live={waitsHere}
          expanded={waitsHere && (cardOpen[e.id] ?? e.id === newestLiveCard)}
          labels={copy.choice}
          onToggle={() =>
            setCardOpen((m) => ({ ...m, [e.id]: !(m[e.id] ?? e.id === newestLiveCard) }))
          }
          onOpen={() => open(e.task, e.title, thread)}
        />,
      );
    } else if (e.kind === "task" && e.choice && userDecided(e.choice)) {
      // AGT-556 (D5.2): a question the user answered is one line: their decision.
      const thread = task?.threadId ?? e.thread;
      rows.push(
        <DecisionLine
          key={e.id}
          slug={slug}
          entry={e}
          choice={e.choice}
          labels={copy.choice}
          onOpen={thread ? () => open(e.task, e.title, thread) : undefined}
          onError={(text) => say(text)}
        />,
      );
    } else if (e.kind === "task") {
      if (tier === "activity" && e.event === "needs_you" && isMessageTask(e)) {
        // A question or step of work the user did not ask for: a quiet line.
        meta({ work: e.title, summary: peerSummary(e.text ?? "") });
        rows.push(
          <QuestionLine
            key={e.id}
            entry={e}
            onOpen={() => open(e.task, e.title, task?.threadId ?? e.thread)}
          />,
        );
      } else if (isMessageTask(e)) {
        const suffix =
          e.event === "review"
            ? latest && e.ts > lastUserTs
              ? " · reply to check"
              : ""
            : e.event === "failed"
              ? " · failed"
              : e.event === "needs_you" && e.needsType === "step"
                ? live
                  ? " · your step"
                  : " · step"
                : e.event === "needs_you" && e.needsType !== "question"
                  ? live
                    ? " · needs your answer"
                    : latest && task?.needsDismissed
                      ? " · dismissed"
                      : " · question"
                  : "";
        const thread = task?.threadId ?? e.thread;
        const link = e.link ?? null;
        const canManage = !link && latest && !!task && task.state !== "closed";
        // The task's last card says it was closed: its "closed" line itself is hidden.
        const closedHere = !link && task?.state === "closed" && lastCardOfTask.get(e.task) === e.id;
        const model = e.model || task?.modelLabel;
        const header: MessageHeaderProps = {
          title: link ? `↗ ${link.title}` : e.title,
          tie: e.inReplyTo,
          tone: live ? "warning" : "work",
          suffix:
            [suffix.trim(), verdictSuffix ? `· ${verdictSuffix}` : ""].filter(Boolean).join(" ") ||
            undefined,
          failed: e.event === "failed",
          // AGT-501: the model and matter on hover or a tap, never as a line.
          details: link
            ? undefined
            : [model ? `Worker: ${model}` : "", task?.matter ? `matter: ${task.matter.title}` : ""],
          ranMs: e.ranMs,
          ts: e.ts,
          open: link
            ? {
                label: `Open thread: ${link.title}`,
                // A worker's own thread opens beside the chat; a routed one is the user's.
                onOpen: () =>
                  task?.routed
                    ? navigate.toThread(link.threadId)
                    : open(e.task, e.title, link.threadId),
              }
            : thread
              ? { label: `Open thread: ${e.title}`, onOpen: () => open(e.task, e.title, thread) }
              : undefined,
          // Denis 10.12: no ⋯ menu; a failed work keeps Retry on the line.
          extra:
            canManage && e.event === "failed" ? (
              <button
                type="button"
                className="shrink-0 rounded px-1 hover:bg-state-hover hover:text-foreground"
                onClick={() => void act(() => rpc.call("tasks.retry", { slug, task: e.task }))}
              >
                Retry
              </button>
            ) : closedHere ? (
              <span className="shrink-0">closed</span>
            ) : null,
        };
        const message = (
          <AgentMessage
            key={e.id}
            slug={slug}
            entry={{ ...e, text: e.text ?? "" }}
            detailsLabel={copy.technicalDetails}
            starred={starred.has(`e:${e.id}`)}
            onStar={() => star(e.id)}
            unread={isUnread}
            header={header}
            warning={live}
            footer={
              <>
                {link ? null : (
                  <FilesLine
                    slug={slug}
                    entryId={e.id}
                    files={e.files ?? []}
                    onMore={onOpenFiles}
                  />
                )}
                {e.event === "needs_you" && e.needsType === "step" && live ? (
                  // D-069 (AGT-442): Done closes the card and nothing goes on; to
                  // go on, the user replies to the card. Snooze hides it for a day.
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-state-hover"
                      onClick={() =>
                        void act(() => rpc.call("tasks.doneStep", { slug, task: e.task }))
                      }
                    >
                      <Icon name="Check" className="size-3.5" />
                      Done
                    </button>
                    <button
                      type="button"
                      className="inline-flex h-8 items-center rounded-md px-2.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      onClick={() =>
                        void act(() =>
                          rpc.call("tasks.snoozeStep", { slug, task: e.task, hours: 24 }),
                        )
                      }
                    >
                      Snooze 1 day
                    </button>
                  </div>
                ) : null}
              </>
            }
            onReply={() => replyTo(e)}
          />
        );
        // AGT-448 (D-070): the desk's reply carries this result; the card is one line.
        // AGT-556 (D6): so is a result, review or failure that is not the user's.
        const line = oneLineResult(e);
        if (line && tier === "activity")
          meta({
            name: e.returnedTo ?? "",
            work: e.title,
            summary: peerSummary(e.text ?? ""),
            failed: e.event === "failed",
          });
        rows.push(
          line ? (
            <CompactResult
              key={e.id}
              entry={e}
              boardCard={task?.boardCard}
              unread={isUnread}
              latest={latest}
              suffix={verdictSuffix}
              onOpen={thread ? () => open(e.task, e.title, thread) : undefined}
              onRetry={
                canManage && e.event === "failed"
                  ? () => void act(() => rpc.call("tasks.retry", { slug, task: e.task }))
                  : undefined
              }
            >
              {message}
            </CompactResult>
          ) : (
            message
          ),
        );
      } else if (e.event === "needs_you" && (e.settled || e.askedOf)) {
        // B-142: a question that went to the asking agent, or is settled: one
        // quiet line, shown wherever it sits (not only as the task's newest).
        if (tier === "activity")
          meta({ name: e.askedOf ?? "", work: e.title, summary: peerSummary(e.text ?? "") });
        rows.push(
          <QuestionLine
            key={e.id}
            entry={e}
            onOpen={() => open(e.task, e.title, task?.threadId ?? e.thread)}
          />,
        );
      } else if ((latest || e.handOff) && e.event !== "closed") {
        if (tier === "activity")
          meta({ work: e.link?.title ?? e.title, summary: e.text ?? e.event });
        rows.push(
          <StatusLine
            key={e.id}
            entry={e}
            task={task}
            live={live}
            onRetry={() => void act(() => rpc.call("tasks.retry", { slug, task: e.task }))}
            onOpen={() => open(e.task, e.title, task?.threadId ?? e.thread)}
            onTakeBack={() => void act(() => rpc.call("tasks.takeBack", { slug, task: e.task }))}
            onOpenThread={(threadId) => navigate.toThread(threadId)}
            stoppedLabel={copy.ended.short}
            retryLabel={copy.retry}
          />,
        );
      }
    } else if (e.kind === "notice") {
      // A settled system line (an approval already answered, a turn the user
      // stopped) is noise in the agent chat: only lines that still
      // ask for something, or report an error, show.
      // AGT-556: one that only informs is activity; an error or a pending
      // action stays in sight (lib/chatTier.ts hides the settled ones).
      if (tier === "activity") meta({ summary: e.text });
      // AGT-580: `data-entry` is what holds a pressed row in place while it opens.
      rows.push(
        <div key={e.id} data-entry={e.id}>
          <Notice
            slug={slug}
            entry={e}
            onAction={onNotice}
            open={opened.has(e.id)}
            onToggle={() => toggleFold(e.id)}
          />
        </div>,
      );
    }
    const pending = waiting.find(
      (i) => i.entryId === e.id && i.type !== "choice" && i.type !== "step",
    );
    if (pending)
      rows.push(
        <button
          key={`${e.id}:dismiss`}
          type="button"
          className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover"
          onClick={() =>
            void rpc
              .call("tasks.dismissNeeds", { slug, task: pending.ref })
              .catch((err) => say(errorText(err)))
          }
        >
          {pending.routed || pending.type === "question" ? "Dismiss" : "Dismiss and stop"}
        </button>,
      );
    // AGT-496: a question with answer buttons, under the message that asks it.
    // AGT-556 (D5.2): a task's question the user decided is the decision line
    // above; one settled without them is a quiet line that says how it ended.
    if (
      (e.kind === "agent" || e.kind === "task") &&
      e.choice &&
      !(e.kind === "task" && (userDecided(e.choice) || tier === "activity")) &&
      !(e.kind === "agent" && e.choice && e.choice.state !== "open" && approvalChoice(e.choice))
    ) {
      rows.push(
        <ChoiceCard
          key={`${e.id}:choice`}
          slug={slug}
          choice={e.choice}
          labels={copy.choice}
          showQuestion={false}
          onOther={() => replyTo(e)}
          onError={(text) => say(text)}
        />,
      );
    }
    if (fold && rows.length > foldStart) rows.push(foldLine(true, rows.splice(foldStart)));
    member();
  }
  const entryRowMap = new Map<string, ReactNode[]>();
  for (let i = 0; i < entryStarts.length; i++) {
    const cur = entryStarts[i]!;
    const end = i + 1 < entryStarts.length ? entryStarts[i + 1]!.start : rows.length;
    const rendered = rows
      .slice(cur.start, end)
      .filter((r) => r !== null && r !== undefined && r !== false);
    if (rendered.length) entryRowMap.set(cur.id, rendered);
  }
  const aliases = new Map<string, string>();
  for (const entry of entries) {
    for (const part of entry.parts ?? []) aliases.set(part.id, entry.id);
  }
  const selfActor = {
    slug,
    name: agentName,
    avatar: peers.get(slug)?.avatar ?? null,
  };
  const renderStepBody = (step: ExchangeStepData) => {
    const raw = step.entry;
    const ended = endedReturn(raw);
    const rawText = "text" in raw && typeof raw.text === "string" ? withoutLate(raw.text) : "";
    const stated = raw.kind !== "notice" && rawText ? shownResult(rawText) : null;
    const displayText = ended
      ? copy.ended[ended.byUser ? "byUser" : ended.how](ended.title)
      : (stated?.text ?? rawText);
    return (
      <AgentMessage
        slug={slug}
        entry={{ ...raw, text: displayText } as PublicEntry & { text: string; vis?: string[] }}
        detailsLabel={copy.technicalDetails}
        starred={starred.has(`e:${raw.id}`)}
        onStar={() => star(raw.id)}
        unread={unreadIds.has(raw.id)}
        onReply={() => replyTo(raw)}
        header={undefined}
      />
    );
  };
  // AGT-647 (SPEC v2): emit rows in plannedFeed order (exchanges above non-exchange Activity).
  const items: StackItem<ReactNode>[] = [];
  let unreadEmitted = false;
  const emitDividers = (ts: string, keyId: string, matchIds: readonly string[]) => {
    const day = dayLabel(ts);
    if (day && day !== lastDay) {
      lastDay = day;
      items.push({
        kind: "other",
        row: (
          <div key={`day:${keyId}`} className="my-4 text-center text-xs text-muted-foreground">
            {day}
          </div>
        ),
      });
    }
    if (!unreadEmitted && shownLine && matchIds.includes(shownLine.id)) {
      unreadEmitted = true;
      const below = countBelow(entries, shownLine.id);
      const label = dividerLabel(
        chatData?.hasNewer ? Math.max(below, liveCount) : below,
        shownLine.ts,
      );
      items.push({
        kind: "other",
        row: (
          <div
            key="unread-line"
            data-unread-line={divider ? "" : undefined}
            className={`my-4 flex items-center gap-3 text-[11px] font-medium tabular-nums text-ring transition-opacity duration-700 motion-reduce:transition-none ${divider ? "opacity-100" : "opacity-0"}`}
          >
            <span aria-hidden className="h-0 flex-1 border-t border-dashed border-ring/60" />
            <span className="shrink-0">{label}</span>
            <span aria-hidden className="h-0 flex-1 border-t border-dashed border-ring/60" />
          </div>
        ),
      });
    }
  };
  for (const part of plannedFeed) {
    if (part.kind === "talk") {
      emitDividers(part.entry.ts, part.entry.id, [part.entry.id]);
      for (const row of entryRowMap.get(part.entry.id) ?? []) items.push({ kind: "other", row });
      continue;
    }
    if (part.kind === "exchanges") {
      const groupKey = `xg:${part.blocks[0]!.segmentId}`;
      const allIds = part.blocks.flatMap((b) => b.entryIds);
      emitDividers(part.blocks[0]!.startedAt, part.blocks[0]!.segmentId, allIds);
      const resolved: ResolvedExchangeBlock[] = part.blocks.map((b) => {
        for (const id of b.entryIds) aliases.set(id, b.segmentId);
        const peer = peers.get(b.peerSlug);
        return {
          ...b,
          self: selfActor,
          peer: {
            slug: b.peerSlug,
            name: peer?.name ?? b.peerSlug,
            avatar: peer?.avatar ?? null,
          },
          unread: b.entryIds.some((id) => unreadIds.has(id)),
          starred: b.entryIds.some((id) => starred.has(`e:${id}`)),
        };
      });
      items.push({
        kind: "other",
        row: (
          <ExchangeGroup
            key={groupKey}
            groupKey={groupKey}
            blocks={resolved}
            openIds={exchangeOpened}
            earlierOpen={earlierOpened.has(groupKey)}
            onToggleBlock={(segId, head) => {
              const wasOpen = exchangeOpened.has(segId);
              const before = wasOpen && head ? head.getBoundingClientRect().top : null;
              if (before !== null && head)
                requestAnimationFrame(() => {
                  const el = scrollRef.current;
                  const shift = head.getBoundingClientRect().top - before;
                  if (!el || !head.isConnected || shift <= 0.5) return;
                  setHold(holdAfterFold(hold.current, shift));
                  ownScrollUntil.current = Date.now() + 150;
                  el.scrollTop += shift;
                });
              setExchangeOpen(segId, !wasOpen);
            }}
            onToggleEarlier={() => setEarlierOpen(groupKey, !earlierOpened.has(groupKey))}
            onJump={(targetId) => jumpTo(targetId)}
            onOpenPeerChat={(peerSlug) => navigate.toPluginPanel(PANEL_ID, { subPath: peerSlug })}
            renderStepBody={renderStepBody}
          />
        ),
      });
      continue;
    }
    for (const entry of part.entries) {
      emitDividers(entry.ts, entry.id, [entry.id]);
      for (const row of entryRowMap.get(entry.id) ?? [])
        items.push({ kind: "member", id: entry.id, row });
    }
  }
  const shownRows: ReactNode[] = groupStacks(items).map((part) => {
    if (part.kind === "row") return part.row;
    for (const id of part.ids) aliases.set(id, `stack:${part.ids[0]}`);
    const members = part.ids.map((id) => stackMeta.get(id)).filter((m): m is StackMember => !!m);
    // A single opened message that a second one joins keeps the stack open.
    const isOpen = stackOpen(part.ids, stackOpened) || part.ids.some((id) => opened.has(id));
    return (
      <PeerStack
        key={`stack:${part.ids[0]}`}
        members={members}
        open={isOpen}
        note={awaitedIds.has(part.ids.at(-1) ?? "") ? copy.readingResult : undefined}
        onToggle={(head) => {
          // Folding shrinks the list; at the end the browser clamps the scroll
          // and the header drops. Put it back where it was (AC5).
          const before = isOpen && head ? head.getBoundingClientRect().top : null;
          if (before !== null && head)
            requestAnimationFrame(() => {
              const el = scrollRef.current;
              const shift = head.getBoundingClientRect().top - before;
              if (!el || !head.isConnected || shift <= 0.5) return;
              setHold(holdAfterFold(hold.current, shift));
              ownScrollUntil.current = Date.now() + 150;
              el.scrollTop += shift;
            });
          setStack(part.ids, !isOpen);
          if (isOpen)
            setFolds((f) => {
              const ids = new Set(f.slug === slug ? f.ids : []);
              for (const id of part.ids) ids.delete(id);
              return { slug, ids };
            });
        }}
      >
        {part.rows}
      </PeerStack>
    );
  });

  const showStar = (entryId: string) => {
    focusStar(slug, `e:${entryId}`);
    panel.openTab({ tab: AGENT_TAB });
  };
  const content = (
    <ShowStar.Provider value={showStar}>
      <JumpTo.Provider value={jumpTo}>
        <div className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-clip">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
            {back ? (
              <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-4">
                <div className="pointer-events-auto flex items-center rounded-full border border-border bg-background/95 shadow-sm backdrop-blur">
                  <button
                    type="button"
                    onClick={() => {
                      focusStar(slug, back.key);
                      panel.openTab({ tab: AGENT_TAB });
                    }}
                    className="flex h-8 items-center gap-1.5 rounded-l-full pl-3 pr-2 text-xs font-medium hover:bg-state-hover"
                  >
                    <Icon name="ArrowLeft" className="size-3.5" />
                    Back to Starred
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss"
                    onClick={clearBack}
                    className="flex size-8 items-center justify-center rounded-r-full text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  >
                    <Icon name="X" className="size-3.5" />
                  </button>
                </div>
              </div>
            ) : null}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div
                ref={scrollRef}
                data-agents-chat-list
                style={{
                  overscrollBehaviorY: chatData?.hasMore || chatData?.hasNewer ? "none" : undefined,
                }}
                onScroll={onListScroll}
                onTouchStart={() => {
                  pageLanding.current = null;
                  touching.current = true;
                }}
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
              >
                <div className="mx-auto w-full min-w-0 max-w-3xl px-4 py-4 md:px-6">
                  <style>{TABLE_FADE}</style>
                  {chatLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
                  {!chatLoading && entries.length === 0 ? (
                    <p className="mt-12 text-center text-sm text-muted-foreground">
                      Write the first message. {agentName} starts when you send it.
                    </p>
                  ) : null}
                  {chatData?.hasMore && entries[0] ? (
                    <div className="mb-2 text-center">
                      <button
                        type="button"
                        className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        onClick={() => loadPage("older")}
                      >
                        Show earlier
                      </button>
                    </div>
                  ) : null}
                  <ChatRows
                    rows={shownRows}
                    aliases={aliases}
                    keep={[
                      "unread-line",
                      firstLive?.id,
                      newBelow ?? undefined,
                      ...(pageKeep.current?.snap?.map((row) => row.id) ?? []),
                    ]}
                    scroll={scrollRef}
                    measureRead={measureRead}
                    restorePage={restorePage}
                    access={rowAccess}
                  />
                  {win && chatData?.hasNewer ? (
                    <div className="mt-2 text-center">
                      <button
                        type="button"
                        className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        onClick={() => loadPage("newer")}
                      >
                        Show later
                      </button>
                    </div>
                  ) : null}
                  <div ref={holdEl} aria-hidden />
                </div>
              </div>
            </div>
            <DeskLine
              name={agentName}
              working={chatData?.working ?? false}
              pending={chatData?.deskPending}
              firstSend={entries.length === 0}
              justSent={justSentDesk > 0}
            />
            <RunningBar
              items={running}
              onResize={keepEndOnTray}
              onOpen={(i) => open(i.ref, i.title, i.threadId)}
              onStop={async (i) => {
                let after: string | null = null;
                const ok = await act(async () => {
                  after = (await rpc.call("tasks.stop", { slug, task: i.ref })).state;
                });
                return ok ? after : null;
              }}
            />
            {win || toEnd || showNewBelow || (jump && liveCount > 0) ? (
              <nav
                aria-label="Message navigation"
                className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-end gap-2 px-3 text-xs font-medium text-muted-foreground md:px-6"
              >
                {jump && liveCount > 0 ? (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={toUnread}
                    aria-label={`Jump to unread: ${liveCount}`}
                    className="mr-auto flex h-8 items-center gap-1 rounded-md px-2 hover:bg-state-hover hover:text-foreground pointer-coarse:h-10"
                  >
                    <Icon
                      name={jump === "up" ? "ArrowUp" : "ArrowDown"}
                      className="size-3.5 text-ring"
                    />
                    Jump to unread
                    <span className="rounded-full bg-ring/15 px-1.5 tabular-nums text-ring">
                      {liveCount}
                    </span>
                  </button>
                ) : null}
                {showNewBelow || win || toEnd ? (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={showNewBelow ? toNewBelow : toLatest}
                    aria-label={
                      showNewBelow
                        ? "New messages"
                        : newCount
                          ? `To the newest message: ${newCount} new`
                          : "To the newest message"
                    }
                    className="flex h-8 items-center gap-1 rounded-md px-2 hover:bg-state-hover hover:text-foreground pointer-coarse:h-10"
                  >
                    {showNewBelow ? "New messages" : "Jump to latest"}
                    {newCount && !showNewBelow ? (
                      <span className="tabular-nums">{newCount}</span>
                    ) : null}
                    <Icon name="ArrowDown" className="size-4" />
                  </button>
                ) : null}
              </nav>
            ) : null}
            {flash ? (
              <div
                role={flash.error ? "alert" : "status"}
                className={`mx-auto flex w-full max-w-3xl items-start gap-2 px-4 pt-1.5 text-xs md:px-6 ${flash.error ? "text-destructive-text" : "text-muted-foreground"}`}
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{flash.text}</span>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => setFlash(null)}
                  className="-my-0.5 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground [@media(hover:none)_and_(pointer:coarse)]:-my-2.5 [@media(hover:none)_and_(pointer:coarse)]:size-9"
                >
                  <Icon name="X" className="size-3.5" />
                </button>
              </div>
            ) : null}
            <Composer
              questionJump={
                offscreen.length ? (
                  <button
                    type="button"
                    aria-label={`Next question, ${waiting.length} total`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={toNextWaiting}
                    className="flex h-8 min-w-9 shrink-0 pointer-coarse:size-10 items-center justify-center gap-1 rounded-full border border-warning bg-background px-1 text-xs tabular-nums text-warning-text shadow-sm hover:bg-state-hover"
                  >
                    <Icon name="ArrowUp" className="size-4" />
                    {waiting.length}
                  </button>
                ) : null
              }
              slug={slug}
              agentName={agentName}
              personalProjectId={personalProjectId}
              hostId={hostId}
              defaultModel={defaultModel}
              workerModel={workerModel}
              reply={reply}
              setReply={setReply}
              onHeightChange={keepEndOnTray}
              onSend={() => {
                const el = scrollRef.current;
                const atEnd =
                  !!el &&
                  el.clientHeight > 0 &&
                  isAtBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
                const now = Date.now();
                sentAtEndTime.current = sendFollows(atEnd, !!win) ? now : 0;
                setJustSentDesk(now);
              }}
              onSendFailed={() => {
                sentAtEndTime.current = 0;
                setJustSentDesk(0);
              }}
            />
          </div>
          {pane ? (
            <Pane threadId={pane.threadId} title={pane.title} onClose={() => setPane(null)} />
          ) : backgroundOpen ? (
            // One panel at a time beside the chat: an open thread pane wins.
            <BackgroundPanel
              slug={slug}
              agentName={agentName}
              onOpenTask={open}
              onShowInChat={showTaskInChat}
            />
          ) : null}
        </div>
      </JumpTo.Provider>
    </ShowStar.Provider>
  );
  return (
    <ActivityClock slug={slug} running={running} pendingAt={chatData?.deskPending?.at}>
      {content}
    </ActivityClock>
  );
}
