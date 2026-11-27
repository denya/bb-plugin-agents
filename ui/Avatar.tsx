// Agent avatar (spec v3 section 9): image › emoji › initials on one of
// eight hues chosen by the slug.

import type { Avatar as AvatarValue } from "../lib/types.ts";

const HUES = [12, 38, 95, 150, 190, 222, 265, 320];

function hueOf(slug: string): number {
  let h = 0;
  for (const ch of slug) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return HUES[h % HUES.length] ?? HUES[0] ?? 0;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((w) => Array.from(w)[0] ?? "")
    .join("")
    .toLocaleUpperCase();
}

export const avatarUrl = (slug: string, v: number) =>
  `/api/v1/plugins/agents/http/avatar?slug=${encodeURIComponent(slug)}&v=${v}`;

export function Avatar({
  slug,
  name,
  avatar,
  size,
}: {
  slug: string;
  name: string;
  avatar: AvatarValue | null;
  size: 28 | 40 | 72 | 96;
}) {
  const box = { width: size, height: size, minWidth: size };
  if (avatar?.kind === "image")
    return (
      <img
        src={avatarUrl(slug, avatar.v)}
        alt=""
        width={size}
        height={size}
        style={{ ...box, objectFit: "cover" }}
        className="shrink-0 rounded-full bg-secondary"
        draggable={false}
      />
    );
  if (avatar?.kind === "emoji")
    return (
      <span
        aria-hidden="true"
        style={{ ...box, fontSize: Math.round(size * 0.55), lineHeight: 1 }}
        className="flex shrink-0 select-none items-center justify-center rounded-full bg-secondary"
      >
        {avatar.value}
      </span>
    );
  const hue = hueOf(slug);
  return (
    <span
      aria-hidden="true"
      style={{
        ...box,
        fontSize: Math.round(size * 0.38),
        background: `hsl(${hue} 70% 50% / 0.22)`,
        color: `hsl(${hue} 65% 50%)`,
      }}
      className="flex shrink-0 select-none items-center justify-center rounded-full font-semibold"
    >
      {initials(name)}
    </span>
  );
}
