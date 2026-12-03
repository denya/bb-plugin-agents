import { WHO_LINE_MAX } from "./types.ts";

export function firstIdentityLine(identity: string, name: string): string {
  return (
    identity
      .split("\n")
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line && line.toLowerCase() !== name.toLowerCase()) ?? ""
  );
}

export function whoLine(identity: string, name: string): string {
  const first = firstIdentityLine(identity, name);
  const chars = Array.from(first);
  const marker = "…(cut)";
  return chars.length <= WHO_LINE_MAX
    ? first
    : chars.slice(0, WHO_LINE_MAX - marker.length).join("") + marker;
}
