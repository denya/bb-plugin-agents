// The six listing screenshots, made from the seeded demo: raw shots of the
// running plugin, then a 1600×1000 canvas with a caption for each.
//
//   DEMO_HOME=… DEMO_PLAYWRIGHT=/path/to/node_modules/playwright-core/index.mjs \
//   CHROME=/path/to/chrome FRAME="/path/to/iPhone 17 Pro - Silver - Portrait.png" \
//   node demo/shots.mjs docs/screenshots
//
// FRAME is an iPhone 17 Pro bezel (1350×2760, screen 1206×2622 at 72,69) from
// the frame pack of the Koubou App Store screenshot tool. It is not in this
// repository. The browser profile lives in $DEMO_HOME/chrome-profile.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const { chromium } = await import(process.env.DEMO_PLAYWRIGHT ?? "playwright-core");
const BASE = `http://127.0.0.1:${process.env.DEMO_PORT ?? "48886"}`;
const OUT = process.argv[2] ?? "shots";
const HOME = process.env.DEMO_HOME;
if (!HOME) throw new Error("Set DEMO_HOME");
const FRAME = process.env.FRAME;
if (!FRAME) throw new Error("Set FRAME to the iPhone 17 Pro bezel PNG");
const RAW = join(HOME, "raw-shots");
await mkdir(OUT, { recursive: true });
await mkdir(RAW, { recursive: true });

// The window inside the canvas, and the phone's screen without its status and home bars.
const DESK = { width: 1488, height: 836 };
const PHONE = { width: 402, height: 786 };

const wait = (page, ms = 1500) => page.waitForTimeout(ms);

async function session(phone) {
  const ctx = await chromium.launchPersistentContext(join(HOME, "chrome-profile"), {
    executablePath: process.env.CHROME,
    headless: true,
    viewport: phone ? PHONE : DESK,
    deviceScaleFactor: phone ? 3 : 2,
    isMobile: phone,
    hasTouch: phone,
    colorScheme: "light",
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return { ctx, page };
}

async function agent(page, slug) {
  await page.goto(`${BASE}/plugins/agents/home/${slug}`, { waitUntil: "load" });
  await wait(page, 4000);
}

/** Scrolls the chat so that `text` sits `top` px under the top of the page. */
async function showText(page, text, top = 120) {
  const el = page.getByText(text, { exact: false }).first();
  await el.scrollIntoViewIfNeeded();
  await el.evaluate((node, y) => {
    let box = node.parentElement;
    while (
      box &&
      !(
        box.scrollHeight > box.clientHeight + 4 &&
        /auto|scroll/.test(getComputedStyle(box).overflowY)
      )
    )
      box = box.parentElement;
    if (box) box.scrollTop += node.getBoundingClientRect().top - y;
  }, top);
  await wait(page, 1500);
}

async function tab(page, name) {
  await page.getByRole("tab", { name }).first().click();
  await wait(page);
}

const desktop = [
  [
    "hero",
    async (p) => {
      await agent(p, "money");
      await tab(p, "Artifacts");
      await showText(p, "How are we doing this month?", 96);
    },
  ],
  [
    "team",
    async (p) => {
      await agent(p, "cto");
      await tab(p, "Settings");
      await p.getByText("Memory", { exact: true }).first().click();
      await showText(p, "can we ship it in the January release", 96);
      await p.getByText("Offline sync estimate").first().click();
      await wait(p);
    },
  ],
  [
    "routines",
    async (p) => {
      await agent(p, "car-sale");
      await tab(p, "Routines");
      await showText(p, "Check every morning", 96);
    },
  ],
  [
    "models",
    async (p) => {
      await agent(p, "pm");
      await tab(p, "Settings");
      await showText(p, "Prepare release 2.4", 96);
    },
  ],
  [
    "starred",
    async (p) => {
      await agent(p, "home");
      await tab(p, "Starred");
      await showText(p, "clicking noise", 96);
      await p.getByText("Here's the label.").last().click();
      await wait(p);
    },
  ],
];

const phone = [
  [
    "phone-list",
    async (p) => {
      await agent(p, "money");
      await p
        .getByRole("button", { name: /toggle sidebar/i })
        .first()
        .click();
      await wait(p);
    },
  ],
  [
    "phone-chart",
    async (p) => {
      await agent(p, "money");
      await showText(p, "November: €1,074 spent", 150);
    },
  ],
  [
    "phone-team",
    async (p) => {
      await agent(p, "cto");
      await showText(p, "can we ship it in the January release", 80);
    },
  ],
];

const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
if (!process.env.COMPOSE_ONLY) {
  for (const [isPhone, list] of [
    [false, desktop],
    [true, phone],
  ]) {
    if (only && !list.some(([name]) => only.test(name))) continue;
    const { ctx, page } = await session(isPhone);
    for (const [name, go] of list) {
      if (only && !only.test(name)) continue;
      await go(page);
      await page.screenshot({ path: join(RAW, `${name}.png`) });
      console.log(`raw ${name}`);
    }
    await ctx.close();
  }
}

// ----- the canvases ---------------------------------------------------------------

const CAPTIONS = {
  hero: [
    "Agents",
    "For everything you do, not only code. Write in one chat; an ensemble of models works in hidden threads.",
  ],
  team: [
    "Agents that settle things between themselves",
    "The CTO asked the Code Architect and the CPO, then gave one answer. Each exchange folds to one line.",
  ],
  routines: [
    "Routines on a schedule",
    "Ask in words. The agent sets the routine up, runs it by itself and reports only when there is news.",
  ],
  models: [
    "An ensemble of models under the hood",
    "Each piece of work runs on the model that fits: here Fable writes, Codex draws and Neon gives a second opinion.",
  ],
  starred: [
    "Keep what matters",
    "Star a result or a photo. Each agent keeps its own memory, files and skills.",
  ],
  phone: [
    "The same agents on your phone",
    "Dictate a task on the go and read the answer in the same chat.",
  ],
};

const dataUrl = async (path) =>
  `data:image/png;base64,${(await readFile(path)).toString("base64")}`;

const CSS = `
  * { box-sizing: border-box; margin: 0; }
  body { width: 1600px; height: 1000px; overflow: hidden; position: relative;
    font-family: -apple-system, "SF Pro Display", "Helvetica Neue", sans-serif; color: #111827;
    background: linear-gradient(135deg, #eef1fb 0%, #f7f5f2 55%, #fbf1ea 100%); }
  h1 { position: absolute; left: 56px; top: 34px; font-size: 44px; line-height: 52px; font-weight: 700; letter-spacing: -0.02em; }
  p { position: absolute; left: 56px; top: 92px; right: 56px; font-size: 22px; line-height: 30px; color: #4b5563; }
  .win { position: absolute; left: 56px; top: 164px; width: 1488px; height: 836px; border-radius: 14px 14px 0 0;
    overflow: hidden; background: #fff; border: 1px solid rgba(17, 24, 39, 0.12); border-bottom: 0;
    box-shadow: 0 24px 60px rgba(30, 41, 59, 0.16); }
  .win img { display: block; width: 1488px; height: 836px; }
  .phones { position: absolute; left: 0; right: 0; top: 150px; display: flex; justify-content: center; gap: 72px; }
  .phone { position: relative; width: 405px; height: 828px; }
  .phone .screen { position: absolute; left: 21.6px; top: 20.7px; width: 361.8px; height: 786.6px;
    border-radius: 48px; overflow: hidden; background: #fff; }
  .phone .screen img { position: absolute; left: 0; top: 48.6px; width: 361.8px; }
  .phone .bezel { position: absolute; inset: 0; width: 405px; height: 828px; }
`;

async function compose(page, name, body) {
  const [title, sub] = CAPTIONS[name];
  await page.setContent(
    `<!doctype html><meta charset="utf-8"><style>${CSS}</style><h1>${title}</h1><p>${sub}</p>${body}`,
    { waitUntil: "load" },
  );
  await wait(page, 400);
  const file = join(OUT, `${name}.png`);
  await writeFile(file, await page.screenshot({ type: "png" }));
  console.log(file);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true });
const page = await browser.newPage({
  viewport: { width: 1600, height: 1000 },
  deviceScaleFactor: Number(process.env.SCALE ?? 1.5),
});
for (const [name] of desktop) {
  if (only && !only.test(name)) continue;
  await compose(
    page,
    name,
    `<div class="win"><img src="${await dataUrl(join(RAW, `${name}.png`))}"></div>`,
  );
}
if (!only || only.test("phone")) {
  const bezel = await dataUrl(FRAME);
  const phones = [];
  for (const [name] of phone)
    phones.push(
      `<div class="phone"><div class="screen"><img src="${await dataUrl(join(RAW, `${name}.png`))}"></div><img class="bezel" src="${bezel}"></div>`,
    );
  await compose(page, "phone", `<div class="phones">${phones.join("")}</div>`);
}
await browser.close();
