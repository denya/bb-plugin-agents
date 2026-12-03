// Small display helpers shared by the page components.

import { clockLabel } from "../lib/agentOrder.ts";

export function decodeSlug(subPath: string): string {
  const first = subPath.split("/")[0] ?? "";
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

export function elapsed(fromIso: string | null, now = Date.now()): string {
  if (!fromIso) return "";
  const from = Date.parse(fromIso);
  if (!Number.isFinite(from)) return "";
  const s = Math.max(0, Math.round((now - from) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  const yesterday = new Date(today.getTime() - 86_400_000).toDateString() === d.toDateString();
  if (same) return "Today";
  if (yesterday) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

export function timeLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : clockLabel(d);
}
