// B-198 (Security's audit H7): a starred «image» is served only when its bytes are that image.
import { expect, test } from "bun:test";
import { imageBytesMatch } from "./stars.ts";

test("imageBytesMatch: real headers pass; a key or text named .png does not", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const webp = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");
  const key = new TextEncoder().encode("-----BEGIN OPENSSH PRIVATE KEY-----");
  expect(imageBytesMatch(png, "image/png")).toBe(true);
  expect(imageBytesMatch(jpg, "image/jpeg")).toBe(true);
  expect(imageBytesMatch(webp, "image/webp")).toBe(true);
  expect(imageBytesMatch(key, "image/png")).toBe(false);
  expect(imageBytesMatch(png, "image/jpeg")).toBe(false);
  expect(imageBytesMatch(new Uint8Array(), "image/gif")).toBe(false);
  expect(imageBytesMatch(new TextEncoder().encode("GIF89a.."), "image/gif")).toBe(true);
  expect(imageBytesMatch(new TextEncoder().encode("GIF8xx"), "image/gif")).toBe(false);
  expect(imageBytesMatch(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), "image/png")).toBe(
    false,
  );
});
