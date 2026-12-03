// Inline visualizations inside a message. Model-written HTML is
// never placed in BB's page: it runs in a sandboxed frame served by the
// plugin, which itself frames the HTML once more (wrapper → body).

import { Markdown, useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import type { rpcContract } from "../contract.ts";
import { rewriteLocalLinks } from "../lib/localLinks.ts";
import { VIS_THEME_VARS } from "../lib/style.ts";

const MARKER = /^\s*::agents-vis\{id="(v_[0-9a-f]{12}_[0-9])"\}\s*$/;

function themeVars(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const name of VIS_THEME_VARS) {
    const v = css.getPropertyValue(name).trim();
    if (v) out[name] = v;
  }
  return out;
}

function VisFrame({ slug, id }: { slug: string; id: string }) {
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

export function RichText({
  slug,
  text,
  vis,
}: {
  slug: string;
  text: string;
  vis: readonly string[] | undefined;
}) {
  const allowed = new Set(vis ?? []);
  const parts: Array<{ kind: "md"; text: string } | { kind: "vis"; id: string }> = [];
  let buf: string[] = [];
  for (const line of text.split("\n")) {
    const m = MARKER.exec(line);
    if (m) {
      if (buf.length) parts.push({ kind: "md", text: buf.join("\n") });
      buf = [];
      // A marker that is not this entry's own draws nothing.
      if (m[1] && allowed.has(m[1])) parts.push({ kind: "vis", id: m[1] });
      continue;
    }
    buf.push(line);
  }
  if (buf.length) parts.push({ kind: "md", text: buf.join("\n") });
  return (
    <>
      {parts.map((p, i) =>
        p.kind === "md" ? (
          p.text.trim() ? (
            <Markdown key={`md${i}`} content={chatMarkdown(p.text)} />
          ) : null
        ) : (
          <VisFrame key={p.id} slug={slug} id={p.id} />
        ),
      )}
    </>
  );
}

export const plainText = (text: string) =>
  text
    .split("\n")
    .filter((l) => !MARKER.test(l))
    .join("\n")
    .trim();
