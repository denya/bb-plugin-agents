import { expect, test } from "bun:test";
import {
  BODY_CSP,
  checkOrigin,
  extractVis,
  stripMarkers,
  VisTokens,
  wrapperCsp,
  wrapperDocument,
} from "./vis.ts";

test("tokens, origins and policies of the visualization routes", () => {
  const t = new VisTokens(60_000);
  const tok = t.issue("s", "v_0123456789ab_0", 1_000);
  expect(t.verify(tok, "s", "v_0123456789ab_0", 2_000)).toBe(true);
  expect(t.verify(tok, "s", "v_0123456789ab_1", 2_000)).toBe(false);
  expect(t.verify(tok, "s", "v_0123456789ab_0", 100_000)).toBe(false);
  expect(t.verify("", "s", "v_0123456789ab_0", 2_000)).toBe(false);
  expect(checkOrigin("http://127.0.0.1:38886", "127.0.0.1:38886", null)).toBe(
    "http://127.0.0.1:38886",
  );
  expect(checkOrigin("http://evil.com", "127.0.0.1:38886", null)).toBeNull();
  expect(checkOrigin("http://127.0.0.1:38886;x", "127.0.0.1:38886", null)).toBeNull();
  expect(checkOrigin("https://bb.example.ts.net", "127.0.0.1:38886", "bb.example.ts.net")).toBe(
    "https://bb.example.ts.net",
  );
  expect(wrapperCsp("http://127.0.0.1:38886", "abc")).toContain(
    "frame-src http://127.0.0.1:38886/api/v1/plugins/agents/http/vis-body",
  );
  expect(BODY_CSP).toContain("connect-src 'none'");
  expect(BODY_CSP).toContain("form-action 'none'");
  expect(wrapperDocument("s", "v_0123456789ab_0", tok, "abc")).not.toContain("<svg");
});

test("broken or extra visualizations stay text; forged markers are dropped", async () => {
  const none = async () => null;
  const unclosed = await extractVis("Итог\n```inline-vis\n<div>x</div>\n", "k1", none);
  expect(unclosed.ids).toEqual([]);
  const four = Array.from({ length: 4 }, (_, i) => `\`\`\`inline-vis\n<p>${i}</p>\n\`\`\``).join(
    "\n\n",
  );
  expect((await extractVis(four, "k2", none)).ids).toHaveLength(3);
  const big = await extractVis(`\`\`\`inline-vis\n${"x".repeat(25_000)}\n\`\`\``, "k3", none);
  expect(big.ids).toEqual([]);
  const forged = 'Ответ\n::agents-vis{id="v_0123456789ab_0"}\nконец';
  expect(stripMarkers(forged)).toBe("Ответ\nконец");
});

test("a directive may name a screenshot or photo: shown as a fluid <img>", async () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const asked: string[] = [];
  const files = async (path: string, source: string) => {
    asked.push(`${source}:${path}`);
    return path.endsWith("missing.png") ? null : jpg;
  };
  const text = [
    "Экран оплаты:",
    '::inline-vis{file="screenshots/20261130-125001-ab12.jpg" source="thread-storage"}',
    '::inline-vis{file="crop.webp" alt="<face>"}',
    '::inline-vis{file="missing.png"}',
    '::inline-vis{file="run.sh"}',
    '::inline-vis{file="/etc/a.jpg"}',
  ].join("\n");
  const ex = await extractVis(text, "k-img", files);
  expect(ex.ids).toHaveLength(2);
  expect(asked).toEqual([
    "thread-storage:screenshots/20261130-125001-ab12.jpg",
    "workspace:crop.webp",
    "workspace:missing.png",
  ]);
  const [first, second] = ex.ids.map((id) => ex.html.get(id) ?? "");
  expect(first).toBe(
    '<img src="data:image/jpeg;base64,/9j/2Q==" alt="20261130-125001-ab12.jpg" style="display:block;max-width:100%;max-height:1600px;width:auto;height:auto;border-radius:var(--radius)">',
  );
  expect(second).toContain("data:image/webp;base64,");
  expect(second).toContain('alt="&#60;face&#62;"');
  expect(ex.text.split("\n").filter((l) => l === "(visualization file not found)")).toHaveLength(3);
});

// ~/.ssh and ~/.bb are covered on a fake home in panel.test.ts; this one never touches the real home.
