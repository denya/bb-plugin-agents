// AGT-647: inter-agent exchange block (Designer SPEC v1, CTO SPEC v2).
// One quiet row in a thin frame with two avatars and a status wire; expands in
// place into chronological steps.

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import {
  type ExchangeBlockData,
  type ExchangeStatus,
  type ExchangeStepData,
  isPinnedExchange,
} from "../lib/exchangeGroup.ts";
import { agentNames, spanLabel } from "../lib/peerStack.ts";
import type { Avatar as AvatarValue } from "../lib/types.ts";
import { Avatar } from "./Avatar.tsx";

export interface ExchangeActor {
  slug: string;
  name: string;
  avatar: AvatarValue | null;
}

export interface ResolvedExchangeBlock extends ExchangeBlockData {
  peer: ExchangeActor;
  self: ExchangeActor;
  unread: boolean;
  starred: boolean;
}

const EXCHANGE_CSS = `
.xb{container-type:inline-size;margin:8px 0;border:1px solid var(--border-hairline,var(--border));border-radius:10px;background:var(--surface-raised,var(--card));overflow:clip;color:var(--muted-foreground);font-size:12px;line-height:16px}
.xb-item+.xb-item,.xb-more+.xb-item,.xb-old+.xb-item{border-top:1px solid var(--border-hairline,var(--border))}
.xb-item-inner{border-top:1px solid var(--border-hairline,var(--border))}
.xb-btn{font:inherit;color:inherit;background:none;border:0;text-align:left;cursor:pointer}
.xb-btn:focus-visible{outline:2px solid var(--ring);outline-offset:-2px;border-radius:9px}
.xb-head{display:grid;width:100%;min-height:36px;padding:0 10px 0 8px;column-gap:8px;align-items:center;grid-template-columns:auto fit-content(38%) minmax(0,1fr) auto 14px;grid-template-areas:"wire name sum meta chev"}
.xb-head:hover{background:var(--state-hover)}
.xb-name{grid-area:name;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500;color:color-mix(in oklab,var(--foreground) 85%,transparent)}
.xb-sum{grid-area:sum;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.xb-meta{grid-area:meta;display:grid;justify-items:end;align-items:center;white-space:nowrap;font-variant-numeric:tabular-nums}
.xb-meta>*{grid-area:1/1}
.xb-when{display:inline-flex;align-items:center;gap:4px}
.xb-hint{opacity:0;color:var(--foreground);pointer-events:none}
.xb-chev{grid-area:chev;width:14px;height:14px;transition:transform .16s}
.xb-item[data-open="1"] .xb-chev{transform:rotate(90deg)}
@container(min-width:28.001rem){
  @media(hover:hover){.xb-head:hover .xb-hint{opacity:1}.xb-head:hover .xb-hint+.xb-when{opacity:0}}
  .xb-head:focus-visible .xb-hint{opacity:1}
  .xb-head:focus-visible .xb-hint+.xb-when{opacity:0}
}
.xb-item[data-s=waiting] .xb-state,.xb-item[data-s=working] .xb-state,.xb-item[data-s=question] .xb-state{color:var(--timeline-accent,var(--brand))}
.xb-item[data-s=failed] .xb-state{color:var(--destructive-text,var(--destructive))}
.xb-state{font-weight:500}
.xb-wire{grid-area:wire;display:flex;align-items:center}
.xb-link{position:relative;width:18px;height:20px;flex:none;display:flex;align-items:center;justify-content:center}
.xb-link i{position:absolute;left:1px;right:1px;top:9.25px;height:1.5px;border-radius:1px;background:color-mix(in oklab,var(--foreground) 38%,transparent)}
.xb-link b{width:3px;height:3px;margin:0 1px;border-radius:50%;background:var(--timeline-accent,var(--brand))}
.xb-item[data-s=waiting] .xb-link b,.xb-item[data-s=working] .xb-link b{animation:xb-run 1.5s infinite ease-in-out}
.xb-link b:nth-child(2){animation-delay:.18s}.xb-link b:nth-child(3){animation-delay:.36s}
@keyframes xb-run{0%,70%,100%{opacity:.25}30%{opacity:1}}
.xb-item[data-s=dropped] .xb-link b,.xb-item[data-s=answered-below] .xb-link b,.xb-item[data-s=unsent] .xb-link b{background:var(--muted-foreground);opacity:.5}
.xb-link svg{position:relative;width:12px;height:12px}
.xb-item[data-s=failed] .xb-link{color:var(--destructive-text,var(--destructive))}
.xb-item[data-s=question] .xb-link{color:var(--timeline-accent,var(--brand))}
@container(max-width:28rem){
  .xb-head{min-height:52px;padding:7px 10px 7px 8px;row-gap:2px;grid-template-columns:auto minmax(0,1fr) auto 14px;grid-template-areas:"wire name meta chev" "wire sum sum chev"}
  .xb-hint{display:none}
  .xb-item[data-s=question] .xb-ago,.xb-item[data-s=unsent] .xb-ago,.xb-item[data-s=dropped] .xb-ago,.xb-item[data-s=answered-below] .xb-ago{display:none}
}
.xb-body{padding:10px 12px 10px 8px;border-top:1px solid var(--border-hairline,var(--border))}
.xb-step{position:relative;display:grid;grid-template-columns:20px minmax(0,1fr);column-gap:8px;padding-bottom:12px}
.xb-step:not(:last-of-type):before{content:"";position:absolute;left:9.25px;top:23px;bottom:3px;width:1.5px;border-radius:1px;background:var(--border)}
.xb-step-h{display:flex;gap:6px;min-height:20px;align-items:center;min-width:0}
.xb-step-h strong{font-weight:500;color:var(--foreground);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.xb-step-h span{white-space:nowrap}
.xb-step-h time{margin-left:auto;font-variant-numeric:tabular-nums;white-space:nowrap}
.xb-step-t{margin-top:2px;font-size:13px;line-height:20px;color:var(--foreground);overflow-wrap:anywhere}
.xb-step[data-k=ask] .xb-step-t,.xb-step[data-k=ask] .xb-step-t [data-agents-text]{color:var(--muted-foreground)}
.xb-step-t.xb-clamp-ask{max-height:60px;overflow:hidden;mask-image:linear-gradient(to bottom,#000 68%,transparent)}
.xb-step-t.xb-clamp-ans{max-height:320px;overflow:hidden;mask-image:linear-gradient(to bottom,#000 82%,transparent)}
.xb-step-all{display:inline-flex;align-items:center;padding:2px 0;color:var(--muted-foreground)}
.xb-step-all:hover,.xb-open:hover{color:var(--foreground);text-decoration:underline}
.xb-dot{width:20px;height:20px;display:flex;align-items:center;justify-content:center}
.xb-dot:before{content:"";width:7px;height:7px;border-radius:50%;background:color-mix(in oklab,var(--foreground) 38%,var(--background))}
.xb-footer{display:flex;flex-wrap:wrap;gap:12px;margin-left:28px;align-items:center}
.xb-open{display:inline-flex;align-items:center;gap:2px;padding:0;min-height:24px;color:var(--muted-foreground)}
.xb-more{display:grid;grid-template-columns:auto minmax(0,1fr) auto 14px;gap:8px;align-items:center;width:100%;min-height:36px;padding:0 10px 0 8px}
.xb-more .xb-chev{grid-area:auto}
.xb-more:hover{background:var(--state-hover)}
.xb-more>span:nth-child(2){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.xb-faces{display:flex;align-items:center}
.xb-faces>*+*{margin-left:-6px}
.xb-face-ring{border-radius:9999px;box-shadow:0 0 0 1.5px var(--background)}
.xb-more[aria-expanded=true] .xb-chev{transform:rotate(90deg)}
.xb-mid-steps{margin:0 0 10px 28px;display:inline-flex;align-items:center;gap:4px;min-height:24px;color:var(--muted-foreground)}
.xb-mid-steps:hover{color:var(--foreground);text-decoration:underline}
@media(pointer:coarse){
  .xb-more,.xb-open,.xb-step-all,.xb-mid-steps{min-height:44px}
}
@media(prefers-reduced-motion:reduce){
  .xb *{animation:none!important;transition:none!important}
  .xb-link b{opacity:.8}
}
`;

let cssMounted = false;
function useExchangeCss() {
  if (cssMounted || typeof document === "undefined") return;
  cssMounted = true;
  const s = document.createElement("style");
  s.dataset.agentsExchangeBlock = "";
  s.textContent = EXCHANGE_CSS;
  document.head.appendChild(s);
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
function fmtTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : timeFmt.format(d);
}

function fmtElapsed(iso: string, now: number): string {
  const start = Date.parse(iso);
  if (!Number.isFinite(start)) return "";
  const sec = Math.max(1, Math.floor((now - start) / 1000));
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min`;
  const hr = Math.floor(min / 60);
  return `${hr} h`;
}

function stepVerb(step: ExchangeStepData): string {
  if (step.failed || step.kind === "returned") return "failed";
  if (step.kind === "ask") return "asked";
  if (step.kind === "question") return "asked back";
  if (step.kind === "receipt") return "accepted";
  return "answered";
}

function WireLink({ status }: { status: ExchangeStatus }) {
  if (status === "done") {
    return (
      <span className="xb-link">
        <i />
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="xb-link">
        <svg
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M3 3l6 6M9 3l-6 6" />
        </svg>
      </span>
    );
  }
  if (status === "question") {
    return (
      <span className="xb-link">
        <svg
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4.2 4.3a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.7-.9 1.3v.3" />
          <circle cx="6" cy="9.6" r=".6" fill="currentColor" stroke="none" />
        </svg>
      </span>
    );
  }
  return (
    <span className="xb-link">
      <b />
      <b />
      <b />
    </span>
  );
}

function ExchangeStepRow({
  step,
  author,
  renderStepBody,
}: {
  step: ExchangeStepData;
  author: ExchangeActor;
  renderStepBody: (step: ExchangeStepData) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);

  const isAsk = step.kind === "ask";
  const isReceipt = step.kind === "receipt";
  const isSilentRead = step.kind === "read";

  useEffect(() => {
    if (isReceipt || isSilentRead || expanded) return;
    const el = textRef.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded, isReceipt, isSilentRead]);

  if (isSilentRead) {
    return (
      <div className="xb-step" data-k="read" data-entry={step.entry.id}>
        <div className="xb-dot" aria-hidden="true" />
        <div className="min-w-0">
          <div className="xb-step-h">
            <strong>Read, no reply</strong>
            <time>{fmtTime(step.ts)}</time>
          </div>
        </div>
      </div>
    );
  }

  if (isReceipt) {
    const hasText = !!step.summary;
    return (
      <div className="xb-step" data-k="receipt" data-entry={step.entry.id}>
        <div className="xb-dot" aria-hidden="true" />
        <div className="min-w-0">
          <div className="xb-step-h">
            {hasText ? (
              <button
                type="button"
                className="xb-btn"
                aria-expanded={receiptOpen}
                onClick={() => setReceiptOpen((v) => !v)}
              >
                <strong>Accepted</strong>
              </button>
            ) : (
              <strong>Accepted</strong>
            )}
            <time>{fmtTime(step.ts)}</time>
          </div>
          {receiptOpen ? <div className="xb-step-t">{renderStepBody(step)}</div> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="xb-step" data-k={isAsk ? "ask" : step.kind} data-entry={step.entry.id}>
      <div aria-hidden="true">
        <Avatar slug={author.slug} name={author.name} avatar={author.avatar} size={20} />
      </div>
      <div className="min-w-0">
        <div className="xb-step-h">
          <strong>{author.name}</strong>
          <span>{stepVerb(step)}</span>
          <time>{fmtTime(step.ts)}</time>
        </div>
        <div
          ref={textRef}
          className={`xb-step-t${!expanded ? (isAsk ? " xb-clamp-ask" : " xb-clamp-ans") : ""}`}
        >
          {renderStepBody(step)}
        </div>
        {overflows && !expanded ? (
          <button type="button" className="xb-btn xb-step-all" onClick={() => setExpanded(true)}>
            Show all
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ExchangeRow({
  block,
  open,
  now,
  onToggle,
  onJump,
  onOpenPeerChat,
  renderStepBody,
}: {
  block: ResolvedExchangeBlock;
  open: boolean;
  now: number;
  onToggle: (head: HTMLButtonElement | null) => void;
  onJump: (targetId: string) => void;
  onOpenPeerChat: (peerSlug: string) => void;
  renderStepBody: (step: ExchangeStepData) => ReactNode;
}) {
  const bodyId = useId();
  const headRef = useRef<HTMLButtonElement>(null);
  const [showAllSteps, setShowAllSteps] = useState(false);

  const left = block.askedBy === "self" ? block.self : block.peer;
  const right = block.askedBy === "self" ? block.peer : block.self;
  const arrow = block.askedBy === "self" ? "→" : "←";
  const displayName = `${arrow} ${block.peer.name}`;
  const displaySummary = block.continuedFromTs
    ? `To ${fmtTime(block.continuedFromTs)} · ${block.summary}`
    : block.summary;

  const endTime = fmtTime(block.endedAt);
  const elapsed = fmtElapsed(block.startedAt, now);

  let stateWord = "";
  let agoText = "";
  if (block.status === "waiting") {
    stateWord = "Waiting";
    agoText = ` · ${elapsed}`;
  } else if (block.status === "working") {
    stateWord = "Working";
    agoText = ` · ${elapsed}`;
  } else if (block.status === "question") {
    stateWord = "Asked back";
    agoText = ` · ${endTime}`;
  } else if (block.status === "failed") {
    stateWord = "Failed";
    agoText = ` · ${endTime}`;
  } else if (block.status === "unsent") {
    stateWord = "Not sent yet";
    agoText = ` · ${endTime}`;
  } else if (block.status === "dropped") {
    stateWord = block.droppedReason === "cancelled" ? "Cancelled" : "Not sent";
    agoText = ` · ${endTime}`;
  } else if (block.status === "answered-below") {
    stateWord = "Answered below";
    agoText = block.continuedAtTs ? ` · ${fmtTime(block.continuedAtTs)}` : "";
  }

  const ariaStatus = stateWord ? `${stateWord}${agoText.replace(" · ", ", ")}` : endTime;
  const ariaLabel = `${left.name} asked ${right.name}. ${ariaStatus}. ${displaySummary}`;

  const foldMiddle = block.steps.length > 5 && !showAllSteps;
  const visibleSteps = foldMiddle ? [block.steps[0]!, ...block.steps.slice(-3)] : block.steps;
  const hiddenCount = block.steps.length - 4;

  return (
    <div
      className="xb-item"
      data-s={block.status}
      data-open={open ? "1" : undefined}
      data-exchange-segment={block.segmentId}
      data-entry={open ? undefined : block.segmentId}
      data-entries={block.entryIds.join(" ")}
      data-unread={!open && block.unread ? "1" : undefined}
    >
      <button
        ref={headRef}
        type="button"
        className="xb-btn xb-head"
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={ariaLabel}
        onClick={() => onToggle(headRef.current)}
      >
        <span className="xb-wire" aria-hidden="true">
          <Avatar slug={left.slug} name={left.name} avatar={left.avatar} size={20} />
          <WireLink status={block.status} />
          <Avatar slug={right.slug} name={right.name} avatar={right.avatar} size={20} />
        </span>
        <span className="xb-name">{displayName}</span>
        <span className="xb-sum">{displaySummary}</span>
        <span className="xb-meta">
          <span className="xb-hint" aria-hidden="true">
            {open ? "Hide details" : "Show details"}
          </span>
          <span className="xb-when">
            {block.starred ? (
              <Icon name="Star" className="size-3 shrink-0 fill-current text-warning" aria-hidden />
            ) : null}
            {!open && block.unread ? (
              <span className="size-1.5 shrink-0 rounded-full bg-brand" aria-hidden />
            ) : null}
            {stateWord ? (
              <>
                <span className="xb-state">{stateWord}</span>
                {agoText ? <span className="xb-ago">{agoText}</span> : null}
              </>
            ) : (
              <span>{endTime}</span>
            )}
          </span>
        </span>
        <Icon name="ChevronRight" className="xb-chev" aria-hidden />
      </button>

      {open ? (
        <div id={bodyId} className="xb-body">
          {visibleSteps.map((step, idx) => {
            const author = step.dir === "out" ? block.self : block.peer;
            return (
              <div key={step.entry.id}>
                {foldMiddle && idx === 1 ? (
                  <button
                    type="button"
                    className="xb-btn xb-mid-steps"
                    onClick={() => setShowAllSteps(true)}
                  >
                    {hiddenCount} more steps
                  </button>
                ) : null}
                <ExchangeStepRow step={step} author={author} renderStepBody={renderStepBody} />
              </div>
            );
          })}
          <div className="xb-footer">
            {block.status === "answered-below" && block.nextSegmentId ? (
              <button
                type="button"
                className="xb-btn xb-open"
                onClick={() => onJump(block.nextSegmentId!)}
              >
                Answer at {fmtTime(block.continuedAtTs)} ›
              </button>
            ) : null}
            {block.peer.slug ? (
              <button
                type="button"
                className="xb-btn xb-open"
                onClick={() => onOpenPeerChat(block.peer.slug)}
              >
                Open {block.peer.name}’s chat ›
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ExchangeGroup({
  groupKey,
  blocks,
  openIds,
  earlierOpen,
  onToggleBlock,
  onToggleEarlier,
  onJump,
  onOpenPeerChat,
  renderStepBody,
}: {
  groupKey: string;
  blocks: readonly ResolvedExchangeBlock[];
  openIds: ReadonlySet<string>;
  earlierOpen: boolean;
  onToggleBlock: (segmentId: string, head: HTMLButtonElement | null) => void;
  onToggleEarlier: () => void;
  onJump: (targetId: string) => void;
  onOpenPeerChat: (peerSlug: string) => void;
  renderStepBody: (step: ExchangeStepData) => ReactNode;
}) {
  useExchangeCss();
  const hasLive = blocks.some((b) => b.status === "waiting" || b.status === "working");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasLive) return;
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, [hasLive]);

  // Designer section 4: up to 3 visible; 4+ folds older finished ones into "N earlier",
  // while unfinished/failed exchanges stay pinned outside "N earlier".
  let earlier: ResolvedExchangeBlock[] = [];
  let visible: ResolvedExchangeBlock[] = [...blocks];
  if (blocks.length >= 4) {
    const head = blocks.slice(0, -3);
    const tail = blocks.slice(-3);
    const pinned = head.filter((b) => isPinnedExchange(b.status));
    earlier = head.filter((b) => !isPinnedExchange(b.status));
    visible = [...pinned, ...tail];
  }

  const earlierNames = agentNames(earlier.map((b) => b.peer.name));
  const earlierSpan =
    earlier.length > 0 ? spanLabel(earlier[0]!.startedAt, earlier.at(-1)!.endedAt) : "";
  const earlierFaces = [...new Map(earlier.map((b) => [b.peer.slug, b.peer])).values()].slice(0, 3);
  const allEntries = blocks.flatMap((b) => b.entryIds).join(" ");

  return (
    <div className="xb" data-exchange-group={groupKey} data-entries={allEntries}>
      {earlier.length > 0 ? (
        <>
          <button
            type="button"
            className="xb-btn xb-more"
            aria-expanded={earlierOpen}
            onClick={onToggleEarlier}
          >
            <span className="xb-faces" aria-hidden="true">
              {earlierFaces.map((p) => (
                <span key={p.slug} className="xb-face-ring">
                  <Avatar slug={p.slug} name={p.name} avatar={p.avatar} size={20} />
                </span>
              ))}
            </span>
            <span>
              {earlier.length} earlier{earlierNames ? ` · ${earlierNames}` : ""}
            </span>
            <span>{earlierSpan}</span>
            <Icon name="ChevronRight" className="xb-chev" aria-hidden />
          </button>
          {earlierOpen
            ? earlier.map((b) => (
                <ExchangeRow
                  key={b.segmentId}
                  block={b}
                  open={openIds.has(b.segmentId)}
                  now={now}
                  onToggle={(head) => onToggleBlock(b.segmentId, head)}
                  onJump={onJump}
                  onOpenPeerChat={onOpenPeerChat}
                  renderStepBody={renderStepBody}
                />
              ))
            : null}
        </>
      ) : null}
      {visible.map((b) => (
        <ExchangeRow
          key={b.segmentId}
          block={b}
          open={openIds.has(b.segmentId)}
          now={now}
          onToggle={(head) => onToggleBlock(b.segmentId, head)}
          onJump={onJump}
          onOpenPeerChat={onOpenPeerChat}
          renderStepBody={renderStepBody}
        />
      ))}
    </div>
  );
}
