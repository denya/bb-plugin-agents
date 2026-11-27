// Avatars (spec v3 section 9): set from bytes, clear, serve.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentJson } from "./types.ts";

export const MAX_AVATAR_BYTES = 512 * 1024;
export const MAX_GENERATED_BYTES = 2 * 1024 * 1024;

export type ImageExt = "png" | "jpg" | "webp";

/** Image type by magic bytes; null for anything else (spec 9). */
export function imageType(buf: Uint8Array): ImageExt | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
    return "webp";
  return null;
}

export const contentType = (ext: ImageExt) => (ext === "jpg" ? "image/jpeg" : `image/${ext}`);

export function decodeDataUrl(dataUrl: string): Buffer {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m?.[2]) throw new Error("Send a PNG, JPEG or WebP image.");
  return Buffer.from(m[2], "base64");
}

/** Writes avatar.<ext> by temp file and rename; removes another extension. */
export async function writeAvatar(
  agentDir: string,
  agent: AgentJson,
  bytes: Buffer,
  maxBytes = MAX_AVATAR_BYTES,
): Promise<number> {
  if (bytes.length > maxBytes)
    throw new Error(`The image is larger than ${Math.round(maxBytes / 1024)} KB.`);
  const ext = imageType(bytes);
  if (!ext) throw new Error("Send a PNG, JPEG or WebP image.");
  const file = `avatar.${ext}`;
  const path = join(agentDir, file);
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
  for (const other of ["png", "jpg", "webp"] as const)
    if (other !== ext) await rm(join(agentDir, `avatar.${other}`), { force: true });
  const v = agent.avatar?.kind === "image" ? agent.avatar.v + 1 : 1;
  agent.avatar = { kind: "image", file, v };
  return v;
}

export async function clearAvatar(agentDir: string, agent: AgentJson): Promise<void> {
  for (const ext of ["png", "jpg", "webp"] as const)
    await rm(join(agentDir, `avatar.${ext}`), { force: true });
  agent.avatar = null;
}

/** One grapheme cluster (spec 9, "Emoji…"). */
export function isSingleEmoji(value: string): boolean {
  const Seg = (
    Intl as unknown as {
      Segmenter?: new (
        l?: string,
        o?: { granularity: string },
      ) => { segment(s: string): Iterable<unknown> };
    }
  ).Segmenter;
  const count = Seg
    ? [...new Seg(undefined, { granularity: "grapheme" }).segment(value)].length
    : [...value].length;
  return count === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value);
}

/** Bytes of a known agent's avatar; the file name comes from agent.json. */
export async function readAvatar(
  agentDir: string,
  agent: AgentJson,
): Promise<{ bytes: Buffer; type: string } | null> {
  if (agent.avatar?.kind !== "image") return null;
  const file = agent.avatar.file;
  if (!/^avatar\.(png|jpg|webp)$/.test(file)) return null;
  try {
    const bytes = await readFile(join(agentDir, file));
    const ext = imageType(bytes);
    return ext ? { bytes, type: contentType(ext) } : null;
  } catch {
    return null;
  }
}
