// Agent avatar (spec v3 section 9): image › emoji › initials on one of
// eight hues chosen by the slug.

import { type ActivityCounts, activityMarks } from "../lib/activity.ts";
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

type Size = 20 | 28 | 40 | 72 | 96;

/** The avatar with its activity marks (19.6): ring, up to three dots, "+". */
export function Avatar({
  slug,
  name,
  avatar,
  size,
  activity,
}: {
  slug: string;
  name: string;
  avatar: AvatarValue | null;
  size: Size;
  activity?: ActivityCounts | null;
}) {
  const m = activityMarks(name, activity, size);
  if (!m.ring && !m.dots.length && !m.plus)
    return <Face slug={slug} name={name} avatar={avatar} size={size} />;
  const dot = size <= 28 ? 4 : 6;
  return (
    <span
      className="relative inline-flex shrink-0"
      style={{ width: size, height: size }}
      role="img"
      aria-label={m.label}
      title={m.label}
    >
      <Face slug={slug} name={name} avatar={avatar} size={size} />
      {m.ring ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-[3px] rounded-full border-2 border-brand/25 border-t-brand animate-spin motion-reduce:animate-none motion-reduce:border-brand"
          style={{ animationDuration: "1.4s" }}
        />
      ) : null}
      {m.dots.length || m.plus ? (
        <span
          aria-hidden="true"
          className="absolute -bottom-0.5 -right-0.5 flex items-center gap-px rounded-full bg-background px-px py-px"
        >
          {m.dots.map((d, i) => (
            <span
              key={`${d}${i}`}
              style={{ width: dot, height: dot }}
              className={`rounded-full ${d === "needs" ? "bg-warning" : d === "work" ? "bg-muted-foreground" : "border border-muted-foreground"}`}
            />
          ))}
          {m.plus ? (
            <span className="text-[8px] font-semibold leading-none text-muted-foreground">+</span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function Face({
  slug,
  name,
  avatar,
  size,
}: {
  slug: string;
  name: string;
  avatar: AvatarValue | null;
  size: Size;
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
