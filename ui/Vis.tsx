// Inline visualizations inside a message. Model-written HTML is
// never placed in BB's page: it runs in a sandboxed frame served by the
// plugin, which itself frames the HTML once more (wrapper → body).

import { Markdown, useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import type { MouseEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { rpcContract } from "../contract.ts";
import { cardKey } from "../lib/cardKey.ts";
import { rewriteLocalLinks } from "../lib/localLinks.ts";
import { VIS_THEME_VARS } from "../lib/style.ts";

import { VIS_ENTRY_MARKER as MARKER } from "../lib/visId.ts";

function themeVars(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const name of VIS_THEME_VARS) {
    const v = css.getPropertyValue(name).trim();
    if (v) out[name] = v;
  }
  return out;
}

export function VisFrame({ slug, id }: { slug: string; id: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  // A lazy frame far from the view has not started loading (B-045,
  // 2026-11-30): the 15 s wait for it starts once it is in view. Counted from
  // mount, every chart above the reading position turned into the one-line
  // "could not be loaded" 15 s after the chat opened, and the text jumped.
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || inView) return;
    const io = new IntersectionObserver((seen) => {
      if (seen.some((s) => s.isIntersecting)) setInView(true);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [inView]);
  const [source, setSource] = useState<string | null>(null);
  const rpc = useRpc<typeof rpcContract>();
  const src = `/api/v1/plugins/agents/http/vis?slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(id)}&o=${encodeURIComponent(window.location.origin)}`;

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const sendTheme = () =>
      frame.contentWindow?.postMessage(
        {
          type: "agents-vis-theme",
          vars: themeVars(),
          // A frame whose color scheme differs from the page is painted opaque (white in dark).
          scheme: getComputedStyle(document.documentElement).colorScheme,
        },
        "*",
      );
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return;
      const d = e.data as { type?: unknown; height?: unknown } | null;
      if (
        d?.type !== "agents-vis-height" ||
        typeof d.height !== "number" ||
        !Number.isFinite(d.height)
      )
        return;
      setHeight(Math.max(40, Math.min(2000, Math.ceil(d.height))));
    };
    window.addEventListener("message", onMessage);
    frame.addEventListener("load", sendTheme);
    const observer = new MutationObserver(sendTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    const timer = inView
      ? setTimeout(() => setFailed((f) => f || height === null), 15_000)
      : undefined;
    return () => {
      window.removeEventListener("message", onMessage);
      frame.removeEventListener("load", sendTheme);
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [height, inView]);

  if (source !== null)
    return (
      <div className="group/vis relative my-2">
        <Markdown content={`\`\`\`html\n${source}\n\`\`\``} />
        <button
          type="button"
          className="absolute right-2 top-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setSource(null)}
        >
          Show chart
        </button>
      </div>
    );
  if (failed && height === null)
    return (
      <p className="my-2 text-xs text-muted-foreground">The visualization could not be loaded.</p>
    );
  return (
    <div ref={box} className="group/vis relative my-2">
      {height === null ? <div className="h-[120px] animate-pulse rounded-md bg-muted/40" /> : null}
      <iframe
        ref={ref}
        src={src}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading="lazy"
        title="Visualization"
        className="block w-full border-0"
        style={{
          height: height ?? 0,
          overflow: height !== null && height >= 2000 ? "auto" : "hidden",
        }}
      />
      {/* On a touch screen the button sits under the chart, not over its corner. */}
      <button
        type="button"
        className="absolute right-0 top-0 rounded bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/vis:opacity-100 focus:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:static [@media(hover:none)_and_(pointer:coarse)]:ml-auto [@media(hover:none)_and_(pointer:coarse)]:block [@media(hover:none)_and_(pointer:coarse)]:bg-transparent [@media(hover:none)_and_(pointer:coarse)]:opacity-100"
        onClick={() =>
          void rpc
            .call("vis.source", { slug, id })
            .then((r) => setSource(r.html))
            .catch(() => undefined)
        }
      >
        Show source
      </button>
    </div>
  );
}

/**
 * Chat text keeps its line breaks, as in a messenger: a single newline
 * becomes a hard break, except inside code fences and around table rows.
 */
export function keepLineBreaks(text: string): string {
  const lines = text.split("\n");
  let fence = false;
  return lines
    .map((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        return line;
      }
      const next = lines[i + 1];
      if (fence || next === undefined || !line.trim() || !next.trim()) return line;
      if (/^\s*\|/.test(line) || /^\s*\|/.test(next) || /\s{2}$/.test(line)) return line;
      return `${line}  `;
    })
    .join("\n");
}

/** Markdown with visualizations where the text names them (only ids in `vis`). */
/**
 * AGT-342 (D-036): what the chat hands to BB's Markdown. A link to a local file opens
 * the app's own origin on this page, so it is shown as its path in backticks.
 */
export const chatMarkdown = (text: string): string => keepLineBreaks(rewriteLocalLinks(text).text);

export function taskMention(line: string): { key: string; title?: string } | null {
  const body = /^ {0,3}::task\{(.*)\}[ \t\r]*$/.exec(line)?.[1];
  if (!body) return null;
  const fields: Record<string, string> = {};
  let rest = body.trim();
  while (rest) {
    const match = /^(key|title)=(?:"([^"\r\n]*)"|'([^'\r\n]*)')(?:\s+|$)/.exec(rest);
    if (!match?.[1] || match[1] in fields) return null;
    fields[match[1]] = match[2] ?? match[3] ?? "";
    rest = rest.slice(match[0].length);
  }
  const key = cardKey(fields.key);
  if (!key) return null;
  const title = fields.title?.trim().slice(0, 300);
  return title ? { key, title } : { key };
}

/** Cross-plugin route to a card in the built-in BB Tasks plugin (`navPanel` id/path `"tasks"`). */
export const taskPanelHref = (taskKey: string): string =>
  `/plugins/tasks/tasks/task/${encodeURIComponent(taskKey)}`;

const STATUS_DOT: Record<string, string> = {
  done: "bg-emerald-500",
  in_review: "bg-violet-500",
  in_progress: "bg-amber-500",
  todo: "bg-sky-500",
  backlog: "bg-muted-foreground/60",
};

const PRIORITY_STYLE: Record<string, string> = {
  urgent: "border-destructive/30 bg-destructive/10 text-destructive",
  high: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  medium: "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400",
  low: "border-border/70 bg-muted/60 text-muted-foreground",
};

/** Collapse blank lines for the 3-line collapsed preview without losing paragraphs when expanded. */
export function compactPreview(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

export function isLongDescription(text: string): boolean {
  const compact = compactPreview(text);
  return compact.length > 160 || compact.split("\n").length > 3;
}

function TaskMention({ taskKey, title }: { taskKey: string; title?: string }) {
  const [expanded, setExpanded] = useState(false);
  const { data } = useRpcQuery({
    contract: rpcContract,
    method: "boardCard.preview",
    input: { key: taskKey },
  });
  const card = data?.card;
  const href = taskPanelHref(taskKey);
  const version = card?.version?.replace(/^(?:next-|release[- :]+|v)/i, "");
  const labels = card?.labels.filter((label) => label !== card.version) ?? [];
  const statusKey = card?.status.toLowerCase().replaceAll(" ", "_") ?? "";
  const statusLabel = card?.status ? card.status.replaceAll("_", " ") : null;
  const dotClass = STATUS_DOT[statusKey] ?? "bg-muted-foreground/60";
  const priority = card?.priority && card.priority !== "none" ? card.priority.toLowerCase() : null;
  const description = card?.description ?? "";
  const decision = card?.decision ?? null;
  const expandable = isLongDescription(description) || (!!decision && decision.length > 140);
  const hasMeta =
    Boolean(priority) ||
    Boolean(version) ||
    Boolean(card?.size) ||
    Boolean(card?.total) ||
    labels.length > 0;
  const hasBody = Boolean(description) || Boolean(decision) || hasMeta;
  const heading = card?.title || title;

  const openTask = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    window.history.pushState({}, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  const collapsedDescription = description ? compactPreview(description) : "";

  return (
    <div
      data-task-expanded={expanded ? "true" : undefined}
      className="my-2 overflow-hidden rounded-lg border border-border/80 bg-card text-card-foreground shadow-2xs [overflow-wrap:anywhere]"
    >
      <a
        href={href}
        onClick={openTask}
        className="group flex items-center gap-2 px-3 py-2 text-left no-underline transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
      >
        <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
        <span className="shrink-0 font-mono text-[11px] font-medium text-muted-foreground">
          {taskKey}
        </span>
        {heading && (
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-snug text-foreground group-hover:underline">
            {heading}
          </span>
        )}
        {!heading && <span className="min-w-0 flex-1" />}
        {statusLabel && (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
            {statusLabel}
          </span>
        )}
        <svg
          className="size-3.5 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M6 3.5L10.5 8L6 12.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </a>

      {hasBody && (
        <div className="border-t border-border/50 px-3 pt-1.5 pb-2">
          {description && (
            <p
              className={`whitespace-pre-line text-xs leading-relaxed text-muted-foreground ${
                expanded ? "" : "line-clamp-3"
              }`}
            >
              {expanded ? description : collapsedDescription}
            </p>
          )}
          {decision && (
            <p
              className={`mt-1 text-xs leading-relaxed text-muted-foreground ${
                expanded ? "" : "line-clamp-2"
              }`}
            >
              <strong className="font-medium text-foreground">Plan</strong> · {decision}
            </p>
          )}
          {expandable && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="mt-0.5 inline-flex min-h-11 min-w-11 items-center gap-1 rounded-sm text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current sm:mt-1 sm:min-h-0 sm:py-0.5"
            >
              <span>{expanded ? "Show less" : "Show more"}</span>
              <svg
                className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M4 6L8 10L12 6"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {hasMeta && (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              {priority && (
                <span
                  className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                    PRIORITY_STYLE[priority] ?? PRIORITY_STYLE.low
                  }`}
                >
                  {priority}
                </span>
              )}
              {version && (
                <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground">
                  v{version}
                </span>
              )}
              {card?.size && (
                <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                  Size {card.size}
                </span>
              )}
              {card?.total ? (
                <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                  {card.done}/{card.total} done
                </span>
              ) : null}
              {labels.map((label) => (
                <span
                  key={label}
                  className="inline-flex items-center rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                >
                  #{label}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type RichPart =
  | { kind: "md"; text: string }
  | { kind: "vis"; id: string }
  | { kind: "task"; key: string; title?: string };

export function richParts(text: string, vis?: readonly string[]): RichPart[] {
  const allowed = new Set(vis ?? []);
  const parts: RichPart[] = [];
  let buf: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    if (buf.length) parts.push({ kind: "md", text: buf.join("\n") });
    buf = [];
  };
  for (const line of text.split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark?.[1]) {
      if (!fence) fence = mark[1];
      else if (mark[1].startsWith(fence) && !mark[2]?.trim()) fence = undefined;
      buf.push(line);
      continue;
    }
    const mention = !fence && taskMention(line);
    const m = !fence && MARKER.exec(line);
    if (mention || m) {
      flush();
      if (mention) parts.push({ kind: "task", ...mention });
      // A marker that is not this entry's own draws nothing.
      if (m && allowed.has(m[1] ?? "") && m[1]) parts.push({ kind: "vis", id: m[1] });
      continue;
    }
    buf.push(line);
  }
  flush();
  return parts;
}

export function RichText({
  slug,
  text,
  vis,
}: {
  slug: string;
  text: string;
  vis: readonly string[] | undefined;
}) {
  return richParts(text, vis).map((part, i) => {
    if (part.kind === "vis") return <VisFrame key={part.id} slug={slug} id={part.id} />;
    if (part.kind === "task")
      return (
        <TaskMention
          key={`${part.key}-${i}`}
          taskKey={part.key}
          {...(part.title ? { title: part.title } : {})}
        />
      );
    return part.text.trim() ? <Markdown key={`md${i}`} content={chatMarkdown(part.text)} /> : null;
  });
}

/** A one-line preview (a reply quote) may hold a task mention mid-line: show it as «KEY · title». */
export const inlineTasks = (text: string) =>
  text.replace(/::task\{[^}\n]*\}/g, (raw) => {
    const mention = taskMention(raw);
    return mention ? [mention.key, mention.title].filter(Boolean).join(" · ") : raw;
  });

export const plainText = (text: string) =>
  richParts(text)
    .map((part) =>
      part.kind === "md"
        ? part.text
        : part.kind === "task"
          ? [part.key, part.title].filter(Boolean).join(" · ")
          : "",
    )
    .join("\n")
    .trim();
