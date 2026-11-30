// Inline visualizations: extraction from message text, the
// per-agent vis/ files, and the two sandboxed HTTP routes.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const VIS_ID = /^v_[0-9a-f]{12}_[0-9]$/;
export const MAX_VIS_CHARS = 20_000;
export const MAX_VIS_PER_MESSAGE = 3;
export const MAX_VIS_FILE_BYTES = 512 * 1024;

/** A visualization found in a text, before it is stored. */
export type FoundVis =
  | { kind: "fence"; html: string }
  | { kind: "file"; path: string; source: "workspace" | "thread-storage" };

export interface Extracted {
  /** Text with each visualization replaced by `::agents-vis{id="…"}`. */
  text: string;
  ids: string[];
  /** HTML per id, ready to write. */
  html: Map<string, string>;
}

/** vis id: v_ + 12 hex of sha256(eventKey) + _ + ordinal. */
export function visId(eventKey: string, ordinal: number): string {
  return `v_${createHash("sha256").update(eventKey).digest("hex").slice(0, 12)}_${ordinal}`;
}

/** Step 0: the plugin's own marker can never come from model text. */
export function stripMarkers(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*::agents-vis\b/.test(line))
    .join("\n");
}

const DIRECTIVE = /^\s*::inline-vis\{([^}]*)\}\s*$/;

/** Picture files a directive may name; the plugin wraps them in an <img>. */
const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

function imageType(file: string): string | null {
  const ext = /\.([a-z]+)$/i.exec(file)?.[1]?.toLowerCase() ?? "";
  return IMAGE_TYPES[ext] ?? null;
}

/** A picture as a visualization: fluid width, so it fits a phone. */
export function imageVis(bytes: Buffer, mimeType: string, alt: string): string {
  const a = alt.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`).slice(0, 200);
  return `<img src="data:${mimeType};base64,${bytes.toString("base64")}" alt="${a}" style="display:block;max-width:100%;max-height:1600px;width:auto;height:auto;border-radius:var(--radius)">`;
}

function directiveAttrs(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/([a-z-]+)="([^"]*)"/g))
    if (m[1] && m[2] !== undefined) out[m[1]] = m[2];
  return out;
}

/**
 * Finds closed ```inline-vis fences and ::inline-vis{file=…} directive lines
 * outside other code fences, at most three; returns the text with a marker per
 * accepted visualization. A directive names an .html file or a picture (.jpg,
 * .png, .webp, .gif: a screenshot or a photo), which is shown as an image.
 * `resolveFile` reads a directive's file (null: not found or not allowed).
 */
export async function extractVis(
  raw: string,
  eventKey: string,
  resolveFile: (path: string, source: "workspace" | "thread-storage") => Promise<Buffer | null>,
): Promise<Extracted> {
  const lines = stripMarkers(raw).split("\n");
  const out: string[] = [];
  const ids: string[] = [];
  const html = new Map<string, string>();
  let i = 0;
  let otherFence: string | null = null;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)\s*$/.exec(line);
    if (otherFence !== null) {
      out.push(line);
      if (fence && fence[2] === otherFence && !fence[3]) otherFence = null;
      i++;
      continue;
    }
    if (fence && fence[3] === "inline-vis" && ids.length < MAX_VIS_PER_MESSAGE) {
      const close = fence[2] ?? "```";
      let j = i + 1;
      const body: string[] = [];
      while (
        j < lines.length &&
        !new RegExp(`^\\s*${close.replace(/[`~]/g, (c) => `\\${c}`)}\\s*$`).test(lines[j] ?? "")
      ) {
        body.push(lines[j] ?? "");
        j++;
      }
      const content = body.join("\n");
      if (j < lines.length && content.trim() && content.length <= MAX_VIS_CHARS) {
        const id = visId(eventKey, ids.length);
        ids.push(id);
        html.set(id, content);
        out.push(`::agents-vis{id="${id}"}`);
        i = j + 1;
        continue;
      }
      // Unclosed or too long: stays an ordinary code block.
      otherFence = close;
      out.push(line);
      i++;
      continue;
    }
    if (fence && fence[3] !== undefined) {
      otherFence = fence[2] ?? null;
      out.push(line);
      i++;
      continue;
    }
    const dir = DIRECTIVE.exec(line);
    if (dir && ids.length < MAX_VIS_PER_MESSAGE) {
      const attrs = directiveAttrs(dir[1] ?? "");
      const file = attrs.file ?? "";
      const source = attrs.source === "thread-storage" ? "thread-storage" : "workspace";
      const image = imageType(file);
      const ok =
        file !== "" &&
        !file.startsWith("/") &&
        !file.split("/").includes("..") &&
        (/\.html?$/i.test(file) || image !== null);
      const bytes = ok ? await resolveFile(file, source) : null;
      const content =
        bytes && bytes.length > 0
          ? image
            ? imageVis(bytes, image, attrs.alt ?? file.split("/").pop() ?? "")
            : bytes.toString("utf8")
          : null;
      if (content?.trim()) {
        const id = visId(eventKey, ids.length);
        ids.push(id);
        html.set(id, content);
        out.push(`::agents-vis{id="${id}"}`);
      } else {
        out.push("(visualization file not found)");
      }
      i++;
      continue;
    }
    out.push(line);
    i++;
  }
  return { text: out.join("\n"), ids, html };
}

/** Text without visualizations, for push, last line, state blocks, copy. */
export function withoutVis(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*::agents-vis\b/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function writeVisFiles(agentDir: string, html: Map<string, string>): Promise<void> {
  if (html.size === 0) return;
  const dir = join(agentDir, "vis");
  await mkdir(dir, { recursive: true });
  for (const [id, content] of html) {
    const path = join(dir, `${id}.html`);
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  }
}

export async function readVis(agentDir: string, id: string): Promise<string | null> {
  if (!VIS_ID.test(id)) return null;
  try {
    const path = join(agentDir, "vis", `${id}.html`);
    if (!(await stat(path)).isFile()) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

// ----- tokens --------------------------------------------------------------

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export class VisTokens {
  private readonly key = randomBytes(32);
  constructor(private readonly ttlMs = 5 * 60_000) {}

  private sig(slug: string, id: string, expiry: number): Buffer {
    return createHmac("sha256", this.key).update(`${slug}\n${id}\n${expiry}`).digest();
  }

  issue(slug: string, id: string, now = Date.now()): string {
    const expiry = now + this.ttlMs;
    return `${b64url(String(expiry))}.${b64url(this.sig(slug, id, expiry))}`;
  }

  verify(token: string, slug: string, id: string, now = Date.now()): boolean {
    const [e, s] = token.split(".");
    if (!e || !s) return false;
    const expiry = Number(Buffer.from(e, "base64url").toString("utf8"));
    if (!Number.isFinite(expiry) || expiry < now) return false;
    const want = this.sig(slug, id, expiry);
    const got = Buffer.from(s, "base64url");
    return got.length === want.length && timingSafeEqual(got, want);
  }
}

// ----- documents and headers -------------------------------------------------

const ORIGIN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/** `o` must name exactly the host this request was sent to. */
export function checkOrigin(
  o: string | null,
  host: string | null,
  forwardedHost: string | null,
): string | null {
  if (!o || !ORIGIN.test(o)) return null;
  const want = (forwardedHost ?? host ?? "").toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(want)) return null;
  const hostPart = o.replace(/^https?:\/\//, "");
  const withDefaultPort = (h: string, scheme: string) =>
    h.includes(":") ? h : `${h}:${scheme === "https" ? 443 : 80}`;
  const scheme = o.startsWith("https") ? "https" : "http";
  if (withDefaultPort(hostPart, scheme) !== withDefaultPort(want, scheme) && hostPart !== want)
    return null;
  return o;
}

export const BODY_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

export function wrapperCsp(origin: string, nonce: string): string {
  return `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-src ${origin}/api/v1/plugins/agents/http/vis-body; base-uri 'none'; form-action 'none'`;
}

const COMMON_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function wrapperDocument(slug: string, id: string, token: string, nonce: string): string {
  const q = `slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}iframe{border:0;width:100%;height:120px;display:block}</style></head><body><iframe id="f" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Visualization" src="vis-body?${q}"></iframe><script nonce="${nonce}">
(function(){var f=document.getElementById("f");var SCHEME=${SCHEME_RE};
window.addEventListener("message",function(e){var d=e.data;if(!d||typeof d!=="object")return;
if(e.source===f.contentWindow&&d.type==="agents-vis-height"&&typeof d.height==="number"&&isFinite(d.height)){var h=Math.max(1,Math.min(4000,Math.ceil(d.height)));f.style.height=h+"px";parent.postMessage({type:"agents-vis-height",height:h},"*");}
else if(e.source===parent&&d.type==="agents-vis-theme"&&d.vars&&typeof d.vars==="object"){var s=typeof d.scheme==="string"&&SCHEME.test(d.scheme)?d.scheme:null;if(s)document.documentElement.style.colorScheme=s;f.contentWindow.postMessage({type:"agents-vis-theme",vars:d.vars,scheme:s},"*");}});})();
</script></body></html>`;
}

/** Color schemes a frame may take from the page, so it stays transparent in dark mode. */
const SCHEME_RE = "/^(normal|light|dark|light dark|dark light)$/";

/**
 * Fallback theme for a client that passes no colour variables (seen on the
 * iPhone app): charts keep visible colours. Values the page posts override these.
 */
const FALLBACK_VARS =
  ":root{--foreground:CanvasText;--muted-foreground:GrayText;--border:color-mix(in srgb,CanvasText 18%,transparent);--card:transparent;--brand:#6366f1;--success:#16a34a;--warning:#d97706;--destructive:#dc2626;--chart-1:#6366f1;--chart-2:#0891b2;--chart-3:#d97706;--chart-4:#a855f7;--chart-5:#e11d48;--chart-6:#65a30d;--radius:6px}";

const BASE_STYLE =
  "<style>" +
  FALLBACK_VARS +
  "html,body{margin:0;padding:0}body{background:transparent;color:var(--foreground);font:14px/1.5 var(--font-sans,system-ui,sans-serif);overflow-x:auto;overflow-y:hidden}</style>";

const REPORTER = `<script>(function(){
function post(){var b=document.body;if(!b)return;var h=Math.ceil(Math.max(b.scrollHeight,b.getBoundingClientRect().height));parent.postMessage({type:"agents-vis-height",height:h},"*");}
window.addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data;if(!d||d.type!=="agents-vis-theme"||!d.vars||typeof d.vars!=="object")return;
if(typeof d.scheme==="string"&&${SCHEME_RE}.test(d.scheme))document.documentElement.style.colorScheme=d.scheme;
for(var k in d.vars){var v=d.vars[k];if(/^--[a-z0-9-]+$/.test(k)&&typeof v==="string"&&v.length<200)document.documentElement.style.setProperty(k,v);}post();});
function start(){post();if(window.ResizeObserver)new ResizeObserver(post).observe(document.body);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
window.addEventListener("load",post);})();</script>`;

/** Full document (by its first characters) or fragment. */
export function bodyDocument(stored: string): string {
  const head = `${BASE_STYLE}${REPORTER}`;
  const start = stored.trimStart().slice(0, 20).toLowerCase();
  if (start.startsWith("<!doctype") || start.startsWith("<html")) {
    if (/<head[^>]*>/i.test(stored)) return stored.replace(/<head[^>]*>/i, (m) => `${m}${head}`);
    return stored.replace(/<html[^>]*>/i, (m) => `${m}<head>${head}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${stored}</body></html>`;
}

export function htmlResponse(
  body: string,
  status: number,
  extra: Record<string, string>,
): Response {
  return new Response(body, { status, headers: { ...COMMON_HEADERS, ...extra } });
}

export const notFound = () =>
  new Response("Not found", { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });
