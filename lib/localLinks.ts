// AGT-342 (D-036): local links in Markdown. In the Agents chat BB's Markdown has no
// local-file routing, so a link to /Users/… opens the app's own origin (127.0.0.1).
// Such links are taken out of the text: label plus the full path in backticks.
// No node imports: the chat UI uses this too.

export interface LocalLink {
  /** Absolute path. */
  path: string;
  label: string | null;
}

export const isLocalDest = (d: string): boolean =>
  /^file:\/\//i.test(d) || d.startsWith("~/") || (d.startsWith("/") && !d.startsWith("//"));

/** Browser side: the destination as a path, as written (no home to expand `~` with). */
export function plainLocalPath(dest: string): string | null {
  const d = dest.trim();
  if (!isLocalDest(d)) return null;
  try {
    return /^file:\/\//i.test(d) ? decodeURIComponent(new URL(d).pathname) : decodeURI(d);
  } catch {
    return d;
  }
}

const LINK = /(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\)/g;
const AUTOLINK = /<((?:file:\/\/|~\/|\/)[^>\s][^>\n]*)>/g;
const BARE_FILE = /(^|[\s(])(file:\/\/\/[^\s)<>]+)/g;

const baseOf = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

function rewriteSpan(
  span: string,
  toPath: (dest: string) => string | null,
  out: LocalLink[],
): string {
  const show = (path: string, label: string | null) => {
    out.push({ path, label });
    const l = label?.trim();
    return l && l !== path && l !== baseOf(path) ? `${l} \`${path}\`` : `\`${path}\``;
  };
  return span
    .replace(LINK, (all, _bang: string, label: string, angled?: string, plain?: string) => {
      const path = toPath(angled ?? plain ?? "");
      return path ? show(path, label || null) : all;
    })
    .replace(AUTOLINK, (all, dest: string) => {
      const path = toPath(dest);
      return path ? show(path, null) : all;
    })
    .replace(BARE_FILE, (all, pre: string, dest: string) => {
      const path = toPath(dest);
      return path ? `${pre}${show(path, null)}` : all;
    });
}

/**
 * Markdown links, autolinks and file:// URLs whose destination is local become their
 * label and the full path in backticks; they are returned for the entry's file links.
 * Code spans and fenced blocks stay as they are; web links stay links.
 */
export function rewriteLocalLinks(
  text: string,
  toPath: (dest: string) => string | null = plainLocalPath,
): { text: string; links: LocalLink[] } {
  const links: LocalLink[] = [];
  let fence: string | null = null;
  const lines = text.split("\n").map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      const mark = (f[1] as string).slice(0, 3);
      if (fence === null) fence = mark;
      else if (mark === fence) fence = null;
      return line;
    }
    if (fence !== null) return line;
    const parts = line.split(/(`+[^`]*`+)/);
    return parts.map((p, i) => (i % 2 ? p : rewriteSpan(p, toPath, links))).join("");
  });
  const seen = new Set<string>();
  return {
    text: lines.join("\n"),
    links: links.filter((l) => {
      if (seen.has(l.path)) return false;
      seen.add(l.path);
      return true;
    }),
  };
}
