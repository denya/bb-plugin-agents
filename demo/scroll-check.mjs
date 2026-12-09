// AGT-435 stand check: scrolling up loads older entries without moving what
// they read. Writes a 500-entry history into the demo's Groceries chat, then
// in each browser scrolls up to the very top of the list (scrollTop 0) while
// the older page is on its way, and checks every frame: the entry at the top
// of the last frame before the page stays within 2 px, and no frame shows the
// new page's oldest entries instead. Exits 1 on any failure.
//
//   DEMO_HOME=… [DEMO_PORT=48886] DEMO_PLAYWRIGHT=/path/to/playwright-core/index.mjs \
//   node demo/scroll-check.mjs
//
// The plugin reads the history once: on a fresh demo run the script, then
// `demo/bb.sh plugin reload agents`, then the script again.
//
// On 0b0df11c it fails (the entry lands 279 px off in WebKit at 360 and
// 430 px, and leaves the view in Chromium at 1440 px); it passes since AGT-435.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pw = await import(process.env.DEMO_PLAYWRIGHT ?? "playwright-core");
const HOME = process.env.DEMO_HOME;
if (!HOME || !existsSync(join(HOME, ".agents-demo")))
  throw new Error("Set DEMO_HOME to a demo home");
const BASE = `http://127.0.0.1:${process.env.DEMO_PORT ?? "48886"}`;
const DIR = join(HOME, ".bb/agents/groceries");
const N = 500;

// A long history: the first page shows its end, older pages load on the way up.
{
  const start = Date.now() - N * 20 * 60_000;
  const words = "milk bread eggs apples rice coffee butter cheese pasta tomatoes".split(" ");
  const lines = [];
  for (let i = 1; i <= N; i++) {
    const id = `c_${String(i).padStart(6, "0")}`;
    const ts = new Date(start + i * 20 * 60_000).toISOString();
    const text = `#${i} ${Array.from({ length: 3 + ((i * 7) % 40) }, (_, k) => words[(i + k) % words.length]).join(" ")}`;
    lines.push(
      JSON.stringify(
        i % 2
          ? {
              id,
              ts,
              kind: "user",
              text,
              clientKey: `long-${i}`,
              sender: { kind: "user" },
              replyTo: null,
              attachments: [],
              delivery: "sent",
              queuedMessageId: null,
              messageSequence: i,
              intentSeq: null,
              stateRange: null,
              historyFor: null,
              tasksHash: null,
            }
          : { id, ts, kind: "agent", text, eventKey: `long:${id}` },
      ),
    );
  }
  writeFileSync(join(DIR, "chat.jsonl"), `${lines.join("\n")}\n`);
  const agent = JSON.parse(readFileSync(join(DIR, "agent.json"), "utf8"));
  agent.readCursor = `c_${String(N).padStart(6, "0")}`;
  writeFileSync(join(DIR, "agent.json"), JSON.stringify(agent, null, 2));
}

const LIST = "[data-agents-chat-list]";
const runs = [
  { engine: "webkit", width: 360, height: 780, touch: true },
  { engine: "webkit", width: 430, height: 900, touch: true },
  { engine: "chromium", width: 1440, height: 900, touch: false },
];
let failed = 0;
for (const r of runs) {
  const browser = await pw[r.engine].launch({ headless: true });
  const ctx = await browser.newContext({
    viewport: { width: r.width, height: r.height },
    hasTouch: r.touch,
  });
  const page = await ctx.newPage();
  // The older page takes 600 ms: they reach the top before it comes.
  await page.route("**/rpc/chat.list", async (route) => {
    if ((route.request().postData() ?? "").includes("around"))
      await new Promise((ok) => setTimeout(ok, 600));
    await route.continue();
  });
  await page.goto(`${BASE}/plugins/agents/home/groceries`);
  for (let i = 0; i < 8; i++) {
    const b = page.getByRole("button", { name: /^(Continue|Start using bb|Skip)/ }).first();
    if (!(await b.isVisible().catch(() => false))) break;
    await b.click();
    await page.waitForTimeout(500);
  }
  await page.waitForSelector(`${LIST} [data-entry]`, { timeout: 30_000 });
  await page.waitForTimeout(2500);
  // Every painted frame: the entries in view and their distance from the list's top.
  await page.evaluate((L) => {
    const el = document.querySelector(L);
    const w = [];
    window.__frames = w;
    const loop = () => {
      setTimeout(() => {
        const t = el.getBoundingClientRect().top;
        const b = el.getBoundingClientRect().bottom;
        const vis = [];
        for (const n of el.querySelectorAll("[data-entry]")) {
          const q = n.getBoundingClientRect();
          if (!q.height || q.bottom <= t + 1) continue;
          if (q.top >= b) break;
          vis.push([n.dataset.entry, Math.round(q.top - t)]);
        }
        w.push({ head: el.querySelector("[data-entry]")?.dataset.entry, vis });
      }, 0);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, LIST);
  const box = await page.locator(LIST).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const head = () =>
    page.evaluate((L) => document.querySelector(`${L} [data-entry]`)?.dataset.entry, LIST);
  const top = () => page.evaluate((L) => document.querySelector(L).scrollTop, LIST);
  for (let load = 0; load < 2; load++) {
    const h0 = await head();
    await page.evaluate((L) => {
      const el = document.querySelector(L);
      el.scrollTop = Math.min(el.scrollTop, 700);
    }, LIST);
    await page.waitForTimeout(400);
    // Up across the edge, then on to the very top.
    for (let i = 0; i < 60 && (await top()) >= 300; i++) {
      await page.mouse.wheel(0, -60);
      await page.waitForTimeout(40);
    }
    for (let i = 0; i < 20 && (await top()) > 0; i++) {
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(16);
    }
    for (let i = 0; i < 40 && (await head()) === h0; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(800);
  }
  const frames = (await page.evaluate(() => window.__frames)).filter((f) => f.head);
  await browser.close();
  let pages = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].head === frames[i - 1].head || !frames[i - 1].vis.length) continue;
    pages++;
    const [id, was] = frames[i - 1].vis[0];
    const at = (f) => Object.fromEntries(f.vis)[id];
    const off = frames
      .slice(i, i + 10)
      .filter((f) => at(f) === undefined || Math.abs(at(f) - was) > 2);
    const ok = off.length === 0;
    if (!ok) failed++;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${r.engine} ${r.width} px, page ${pages}: ${id} ${was} -> ${at(frames[i]) ?? "gone"} px, ${off.length} of 10 frames off`,
    );
  }
  if (pages < 2) {
    failed++;
    console.log(`FAIL ${r.engine} ${r.width} px: ${pages} of 2 pages came`);
  }
}
process.exit(failed ? 1 : 0);
