// Screenshots of the seeded demo: desktop 1440 px and phone 390 px, light and dark.
//
//   DEMO_HOME=… DEMO_PLAYWRIGHT=/path/to/node_modules/playwright-core \
//   CHROME=/path/to/chrome node demo/shots.mjs <out dir>
//
// The browser profile lives in $DEMO_HOME/chrome-profile, never in your own.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const { chromium } = await import(process.env.DEMO_PLAYWRIGHT ?? "playwright-core");
const BASE = `http://127.0.0.1:${process.env.DEMO_PORT ?? "48886"}`;
const OUT = process.argv[2] ?? "shots";
const HOME = process.env.DEMO_HOME;
if (!HOME) throw new Error("Set DEMO_HOME");
await mkdir(OUT, { recursive: true });

const wait = (page, ms = 1500) => page.waitForTimeout(ms);

async function session(scheme, phone) {
  const ctx = await chromium.launchPersistentContext(join(HOME, "chrome-profile"), {
    executablePath: process.env.CHROME,
    headless: true,
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: phone ? 3 : 2,
    isMobile: phone,
    hasTouch: phone,
    colorScheme: scheme,
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return { ctx, page };
}

async function agent(page, slug) {
  await page.goto(`${BASE}/plugins/agents/home/${slug}`, { waitUntil: "load" });
  await wait(page, 4000);
}

async function showText(page, text) {
  await page.getByText(text, { exact: false }).first().scrollIntoViewIfNeeded();
  await wait(page, 1200);
}

async function tab(page, name) {
  await page.getByRole("tab", { name }).first().click();
  await wait(page);
}

const desktop = [
  ["01-ledger-memory", async (p) => agent(p, "ledger")],
  [
    "02-ledger-chart-table",
    async (p) => {
      await agent(p, "ledger");
      await showText(p, "How are we doing this month?");
    },
  ],
  [
    "03-juniper-itinerary-chart",
    async (p) => {
      await agent(p, "juniper");
      await showText(p, "Sun — slow day");
      await tab(p, "Starred");
    },
  ],
  [
    "04-juniper-parallel-tasks",
    async (p) => {
      await agent(p, "juniper");
      await tab(p, "Files");
    },
  ],
  [
    "05-atlas-attachment-quotes",
    async (p) => {
      await agent(p, "atlas");
      await showText(p, "clicking noise");
      await tab(p, "Settings");
    },
  ],
  [
    "07-atlas-starred-image",
    async (p) => {
      await agent(p, "atlas");
      await tab(p, "Starred");
      // Expand the starred message with the photo.
      await p.getByText("Here's the label.").last().click();
      await wait(p);
    },
  ],
  [
    "08-new-agent-presets",
    async (p) => {
      await agent(p, "atlas");
      await p.getByRole("button", { name: "New agent" }).first().click();
      await wait(p, 2000);
    },
  ],
  [
    "09-ledger-routines",
    async (p) => {
      await agent(p, "ledger");
      await tab(p, "Routines");
    },
  ],
  [
    "06-manetes-review",
    async (p) => {
      await agent(p, "manetes");
      await showText(p, "Fixed and committed locally");
    },
  ],
];

const phone = [
  [
    "11-phone-agents",
    async (p) => {
      await agent(p, "ledger");
      await p
        .getByRole("button", { name: /toggle sidebar/i })
        .first()
        .click();
      await wait(p);
    },
  ],
  ["12-phone-ledger", async (p) => agent(p, "ledger")],
  [
    "13-phone-ledger-chart",
    async (p) => {
      await agent(p, "ledger");
      await showText(p, "November: €1,074 spent");
    },
  ],
  [
    "14-phone-juniper-chart",
    async (p) => {
      await agent(p, "juniper");
      await showText(p, "Budget:");
    },
  ],
  [
    "15-phone-atlas",
    async (p) => {
      await agent(p, "atlas");
      await showText(p, "Three quotes");
    },
  ],
];

const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
for (const scheme of (process.env.SCHEMES ?? "light,dark").split(",")) {
  for (const [isPhone, list] of [
    [false, desktop],
    [true, phone],
  ]) {
    const { ctx, page } = await session(scheme, isPhone);
    for (const [name, go] of list) {
      if (only && !only.test(name)) continue;
      await go(page);
      const file = join(OUT, `${name}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log(file);
    }
    await ctx.close();
  }
}
