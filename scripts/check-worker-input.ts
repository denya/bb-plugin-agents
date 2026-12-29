#!/usr/bin/env bun
/**
 * AGT-666 outside-gate provider ingress check.
 * Usage: bun scripts/check-worker-input.ts <provider> <captured-model-input.json>
 *
 * Validates a synthetic capture taken at model ingress (not BB's stored request):
 * - exact UTF-8 byte equality against fixture (including random tail, both alphabets, combined text items)
 * - exact ceiling-sized probe (WORK_INPUT_BYTES) arrives whole with zero truncation
 * - over-limit probe retains at least MIN_OBSERVED_RETAINED_BYTES (191,585)
 * - verified attachment digest read back by the provider (including remote host)
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { WORK_INPUT_BYTES } from "../lib/workBrief.ts";

const MIN_OBSERVED_RETAINED_BYTES = 191_585;

interface CaptureFixture {
  provider: string;
  bbVersion: string;
  providerVersion: string;
  expectedUtf8Base64: string;
  observedUtf8Base64: string;
  reportedCap?: number | null;
  attachmentExpectedDigest?: string | null;
  attachmentObservedDigest?: string | null;
  remoteAttachmentDigest?: string | null;
  ceilingProbe?: boolean;
  overLimitProbe?: boolean;
}

function fail(msg: string): never {
  console.error(`check-worker-input FAIL: ${msg}`);
  process.exit(1);
}

const [provider, fixturePath] = process.argv.slice(2);
if (!provider || !fixturePath)
  fail("usage: bun scripts/check-worker-input.ts <provider> <captured-model-input.json>");

let data: CaptureFixture;
try {
  data = JSON.parse(readFileSync(fixturePath, "utf8")) as CaptureFixture;
} catch (err) {
  fail(`could not read fixture: ${err instanceof Error ? err.message : String(err)}`);
}

if (data.provider !== provider)
  fail(`provider mismatch: expected "${provider}", fixture has "${data.provider}"`);
if (!data.bbVersion?.trim() || !data.providerVersion?.trim())
  fail("missing bbVersion or providerVersion");
if (typeof data.expectedUtf8Base64 !== "string" || typeof data.observedUtf8Base64 !== "string")
  fail("missing expectedUtf8Base64 or observedUtf8Base64");

const expected = Buffer.from(data.expectedUtf8Base64, "base64");
const observed = Buffer.from(data.observedUtf8Base64, "base64");

if (data.ceilingProbe && expected.byteLength !== WORK_INPUT_BYTES)
  fail(`ceiling probe must be exactly ${WORK_INPUT_BYTES} bytes, got ${expected.byteLength}`);

if (data.overLimitProbe) {
  if (observed.byteLength < MIN_OBSERVED_RETAINED_BYTES)
    fail(
      `over-limit retained prefix ${observed.byteLength} < minimum ${MIN_OBSERVED_RETAINED_BYTES}`,
    );
  const expectedPrefix = expected.subarray(0, observed.byteLength);
  if (!observed.equals(expectedPrefix)) fail("over-limit retained prefix drifted from expected");
} else {
  if (!observed.equals(expected))
    fail(
      `UTF-8 byte drift: expected ${expected.byteLength} bytes (${createHash("sha256").update(expected).digest("hex").slice(0, 12)}), observed ${observed.byteLength} bytes (${createHash("sha256").update(observed).digest("hex").slice(0, 12)})`,
    );
}

if (data.attachmentExpectedDigest) {
  if (data.attachmentObservedDigest !== data.attachmentExpectedDigest)
    fail(
      `attachment digest mismatch: expected ${data.attachmentExpectedDigest}, observed ${data.attachmentObservedDigest ?? "missing"}`,
    );
  if (
    data.remoteAttachmentDigest !== undefined &&
    data.remoteAttachmentDigest !== data.attachmentExpectedDigest
  )
    fail(
      `remote attachment digest mismatch: expected ${data.attachmentExpectedDigest}, observed ${data.remoteAttachmentDigest ?? "missing"}`,
    );
}

console.log(
  `check-worker-input OK: provider=${provider} bb=${data.bbVersion} pv=${data.providerVersion} bytes=${observed.byteLength}`,
);
