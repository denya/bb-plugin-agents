// Seeds the isolated demo: ten fictional agents in two sections with chats, tasks, notes,
// files, charts and stars, written with the plugin's own store and helpers.
// Run with the plugin disabled (demo/seed.sh does that), then enable it.
//
//   bun demo/seed.ts --root <agents dir> --home <demo home> --host <host id> [--project <id>]
//
// Every name, number and file here is made up. Re-running replaces the demo.

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addArtifactsFromEntry } from "../lib/artifacts.ts";
import { latestAtOrBefore, nextAfter } from "../lib/routine-time.ts";
import { scopeHashOf } from "../lib/routines.ts";
import { emptyFrontDesk, newAgentJson, Store } from "../lib/store.ts";
import type {
  AgentJson,
  AttachmentRecord,
  ChatEntry,
  FileLinkRecord,
  Note,
  NoteKind,
  Routine,
  Task,
  TaskEvent,
  TaskKind,
  TaskState,
  UserEntry,
} from "../lib/types.ts";
import { extractVis, writeVisFiles } from "../lib/vis.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    home: { type: "string" },
    host: { type: "string" },
    project: { type: "string" },
  },
});
if (!values.root || !values.home || !values.host) {
  console.error(
    "usage: bun demo/seed.ts --root <dir> --home <dir> --host <hostId> [--project <id>]",
  );
  process.exit(2);
}
const ROOT = values.root;
const HOME = values.home;
const HOST = values.host;
const PROJECT = values.project ?? null;
// The seed deletes ROOT: only ever the agents folder of a marked demo home.
if (!existsSync(join(HOME, ".agents-demo")) || resolve(ROOT) !== resolve(HOME, ".bb", "agents")) {
  console.error(`refusing: ${ROOT} is not <demo home>/.bb/agents of a marked demo home`);
  process.exit(3);
}

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

// ----- demo files on disk -------------------------------------------------------

async function demoFile(rel: string, body: string | Buffer): Promise<string> {
  const path = join(HOME, "Demo", rel);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body);
  return path;
}

const hostFile = (label: string, path: string): FileLinkRecord => ({
  label,
  target: { kind: "host", hostId: HOST, path },
});

// A made-up appliance plate (demo/assets), attached to Home's first message.
const LABEL_PNG = await readFile(new URL("./assets/boiler-label.png", import.meta.url));

// ----- builders -----------------------------------------------------------------

interface AgentSpec {
  slug: string;
  name: string;
  emoji: string;
  section: string;
  order: number;
  identity: string;
  state: string;
  bindings: AgentJson["bindings"];
  notes: Array<[NoteKind, "agent" | "user", string]>;
}

class ChatBuilder {
  lines: ChatEntry[] = [];
  tasks: Task[] = [];
  stars: string[] = [];
  private n = 0;
  private visHtml = new Map<string, string>();

  constructor(readonly slug: string) {}

  private next(ts: string) {
    this.n += 1;
    return { id: `c_${String(this.n).padStart(6, "0")}`, ts };
  }

  you(min: number, text: string, attachments: AttachmentRecord[] = [], star = false) {
    const base = this.next(ago(min));
    this.lines.push({
      ...base,
      kind: "user",
      text,
      clientKey: `demo-${this.slug}-${this.n}`,
      sender: { kind: "user" },
      replyTo: null,
      attachments,
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: this.n,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
    if (star) this.stars.push(base.id);
  }

  async agent(min: number, raw: string, star = false) {
    const base = this.next(ago(min));
    const key = `demo:${this.slug}:${base.id}`;
    const ex = await extractVis(raw, key, async () => null);
    for (const [id, html] of ex.html) this.visHtml.set(id, html);
    this.lines.push({
      ...base,
      kind: "agent",
      text: ex.text,
      ...(ex.ids.length ? { vis: ex.ids } : {}),
      eventKey: key,
    });
    if (star) this.stars.push(base.id);
  }

  notice(min: number, text: string) {
    this.lines.push({ ...this.next(ago(min)), kind: "notice", level: "info", text });
  }

  /** A message from another agent (an ask) or from another BB thread. */
  from(min: number, sender: UserEntry["sender"], text: string) {
    this.lines.push({
      ...this.next(ago(min)),
      kind: "user",
      text,
      clientKey: `demo-${this.slug}-${this.n}`,
      sender,
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: this.n,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
  }

  /** This agent's answer to another agent's ask: it folds to one line. */
  answer(min: number, asker: string, text: string) {
    const base = this.next(ago(min));
    this.lines.push({
      ...base,
      kind: "agent",
      text,
      answers: asker,
      eventKey: `demo:${this.slug}:${base.id}`,
    });
  }

  relay(min: number, dir: "out" | "in", peer: string, text: string, title: string | null) {
    this.lines.push({
      ...this.next(ago(min)),
      kind: "relay",
      dir,
      peer,
      text,
      title,
      exchange: `x_demo_${this.slug}_${this.n}`,
    });
  }

  task(t: {
    ref: string;
    title: string;
    kind: TaskKind;
    state: TaskState;
    model: string;
    provider?: string;
    modelId?: string;
    startedMin: number;
    finishedMin?: number;
    brief: string;
  }) {
    this.tasks.push({
      ref: t.ref,
      title: t.title,
      kind: t.kind,
      state: t.state,
      threadId: null,
      spawnTicket: null,
      spawnTicketAt: null,
      projectId: null,
      environmentId: null,
      hostId: null,
      provider: t.provider ?? "claude-code",
      model: t.modelId ?? (t.model === "Opus 5.5" ? "claude-opus-5-5" : "claude-sonnet-5-5"),
      modelLabel: t.model,
      reasoning: "medium",
      where: { mode: "scratch" },
      sources: [],
      attachments: [],
      authorised: [],
      wake: true,
      wakeDelivery: null,
      brief: t.brief,
      lastInstruction: null,
      revision: 1,
      eventCursor: 0,
      needsYou: null,
      result: null,
      stoppedByPlugin: false,
      createdAt: ago(t.startedMin + 1),
      startedAt: ago(t.startedMin),
      finishedAt: t.finishedMin !== undefined ? ago(t.finishedMin) : null,
      closedAt: null,
    });
  }

  async taskEvent(
    min: number,
    ref: string,
    event: TaskEvent,
    extra: { text?: string; files?: FileLinkRecord[]; ranMs?: number; star?: boolean } = {},
  ) {
    const task = this.tasks.find((t) => t.ref === ref);
    if (!task) throw new Error(`no task ${ref}`);
    const base = this.next(ago(min));
    const key = `demo:${this.slug}:${base.id}`;
    let text = extra.text;
    let vis: string[] = [];
    if (text !== undefined) {
      const ex = await extractVis(text, key, async () => null);
      for (const [id, html] of ex.html) this.visHtml.set(id, html);
      text = ex.text;
      vis = ex.ids;
    }
    this.lines.push({
      ...base,
      kind: "task",
      task: ref,
      thread: null,
      event,
      title: task.title,
      model: task.modelLabel,
      ...(text !== undefined ? { text } : {}),
      ...(extra.files ? { files: extra.files } : {}),
      ...(vis.length ? { vis } : {}),
      ...(extra.ranMs !== undefined ? { ranMs: extra.ranMs } : {}),
      eventKey: key,
    });
    if (event === "result" && text !== undefined)
      task.result = { status: "done", text, turnId: null };
    if (extra.star) this.stars.push(base.id);
  }

  /** `unread`: how many of the last lines are new to you (0: all read). */
  async write(store: Store, unread = 0) {
    const record = store.require(this.slug);
    record.agent.readCursor = this.lines[this.lines.length - 1 - unread]?.id ?? null;
    await store.saveAgent(this.slug);
    const dir = store.dir(this.slug);
    await writeFile(
      join(dir, "chat.jsonl"),
      this.lines.map((l) => JSON.stringify(l)).join("\n") + (this.lines.length ? "\n" : ""),
    );
    await writeVisFiles(dir, this.visHtml);
    record.tasks = { schema: 1, tasks: this.tasks };
    await store.saveTasks(this.slug);
    record.artifacts = { schema: 1, items: [] };
    for (const line of this.lines)
      if (line.kind === "task" && line.files?.length) addArtifactsFromEntry(record.artifacts, line);
    const first = record.artifacts.items[0];
    if (first) first.pinnedAt = ago(30);
    await store.saveArtifacts(this.slug);
    record.starred = {
      schema: 1,
      items: this.stars.map((id, i) => ({ key: `e:${id}`, at: ago(60 - i) })),
    };
    await store.saveStarred(this.slug);
  }
}

async function makeAgent(store: Store, spec: AgentSpec, sectionId: string) {
  const agent = newAgentJson({
    slug: spec.slug,
    name: spec.name,
    bindings: spec.bindings,
    order: spec.order,
    sectionId,
  });
  agent.createdAt = ago(60 * 24 * 12);
  agent.avatar = { kind: "emoji", value: spec.emoji };
  agent.frontDesk = emptyFrontDesk();
  await store.create(agent, spec.identity);
  await store.writeFileText(spec.slug, "state", spec.state);
  const record = store.require(spec.slug);
  record.notes = {
    schema: 1,
    retractions: [],
    notes: spec.notes.map(([kind, by, text], i): Note => {
      const at = ago(60 * 24 * (10 - i));
      return {
        id: `n_demo${String(i).padStart(2, "0")}`,
        text,
        kind,
        by,
        createdAt: at,
        updatedAt: at,
        rev: 1,
        sync: { state: "local-only", rev: 1, at: null, error: null },
      };
    }),
  };
  await store.saveNotes(spec.slug);
  await store.saveAgent(spec.slug);
}

// ----- charts (inline-vis) --------------------------------------------------------
// BB 0.50.1 defines no --chart-N variables, so each one carries a fallback colour.

const SPEND_CHART = `\`\`\`inline-vis
<div style="font-family:var(--font-sans);color:var(--foreground)">
  <div style="display:flex;gap:16px;font-size:12px;color:var(--muted-foreground);margin-bottom:8px">
    <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--chart-1,oklch(62% .15 250));margin-right:6px"></span>Spent, €</span>
    <span><span style="display:inline-block;width:10px;height:2px;background:var(--foreground);margin-right:6px;vertical-align:middle"></span>Budget, €</span>
  </div>
  <div id="bars" style="display:grid;gap:8px"></div>
  <script>
    const rows=[["Food",412,450],["Eating out",238,180],["Transport",96,120],["Home",143,150],["Fun",121,100],["Gifts",64,80]];
    const max=480, el=document.getElementById("bars");
    for(const [name,spent,budget] of rows){
      const over=spent>budget;
      el.insertAdjacentHTML("beforeend",
        '<div style="display:grid;grid-template-columns:84px 1fr 56px;align-items:center;gap:8px;font-size:13px">'+
        '<span style="color:var(--muted-foreground)">'+name+'</span>'+
        '<div style="position:relative;height:18px;background:color-mix(in srgb,var(--border) 45%,transparent);border-radius:4px">'+
        '<div style="height:100%;width:'+(spent/max*100)+'%;background:'+(over?'var(--warning)':'var(--chart-1,oklch(62% .15 250))')+';border-radius:4px"></div>'+
        '<div style="position:absolute;top:-3px;bottom:-3px;left:'+(budget/max*100)+'%;width:2px;background:var(--foreground)"></div></div>'+
        '<span style="text-align:right;font-family:var(--font-mono);font-size:12px">'+spent+'</span></div>');
    }
  </script>
</div>
\`\`\``;

const TRIP_CHART = `\`\`\`inline-vis
<div style="font-family:var(--font-sans);color:var(--foreground)">
  <svg viewBox="0 0 640 250" style="width:100%;height:250px" role="img" aria-label="Daily cost and high temperature, Lisbon trip">
    <g font-size="11" fill="var(--muted-foreground)">
      <text x="8" y="14">€ per day</text><text x="632" y="14" text-anchor="end">High, °C</text>
    </g>
    <g id="g"></g>
  </svg>
  <script>
    const days=[["Thu 11",182,21],["Fri 12",146,22],["Sat 13",205,24],["Sun 14",118,23],["Mon 15",96,20]];
    const g=document.getElementById("g"),x0=48,w=110,base=222,scale=0.5;
    let line="";
    days.forEach(([d,eur,t],i)=>{
      const x=x0+i*w, h=eur*scale;
      g.insertAdjacentHTML("beforeend",
        '<rect x="'+(x+18)+'" y="'+(base-h)+'" width="52" height="'+h+'" rx="4" fill="var(--chart-2,oklch(66% .12 185))"/>'+
        '<text x="'+(x+44)+'" y="'+(base-h-6)+'" text-anchor="middle" font-size="12" fill="var(--foreground)">€'+eur+'</text>'+
        '<text x="'+(x+44)+'" y="'+(base+18)+'" text-anchor="middle" font-size="11" fill="var(--muted-foreground)">'+d+'</text>');
      const ty=40+(24-t)*12; line+=(i?"L":"M")+(x+44)+" "+ty+" ";
      g.insertAdjacentHTML("beforeend",'<circle cx="'+(x+44)+'" cy="'+ty+'" r="4" fill="var(--chart-4,oklch(64% .19 25))"/><text x="'+(x+56)+'" y="'+(ty-6)+'" font-size="11" fill="var(--chart-4,oklch(64% .19 25))">'+t+'°</text>');
    });
    g.insertAdjacentHTML("afterbegin",'<path d="'+line+'" fill="none" stroke="var(--chart-4,oklch(64% .19 25))" stroke-width="2"/>');
  </script>
</div>
\`\`\``;

const ENERGY_CHART = `\`\`\`inline-vis
<div style="font-family:var(--font-sans);color:var(--foreground)">
  <svg viewBox="0 0 640 180" style="width:100%;height:180px" role="img" aria-label="Electricity use per month, kWh">
    <g id="e"></g>
  </svg>
  <script>
    const m=[["Jun",212],["Jul",268],["Aug",291],["Sep",233],["Oct",204],["Nov",246]];
    const g=document.getElementById("e"),max=320,base=150;
    g.insertAdjacentHTML("beforeend",'<text x="0" y="12" font-size="11" fill="var(--muted-foreground)">kWh per month</text>');
    m.forEach(([mon,k],i)=>{
      const x=40+i*100,h=k/max*120,last=i===m.length-1;
      g.insertAdjacentHTML("beforeend",
        '<rect x="'+x+'" y="'+(base-h)+'" width="56" height="'+h+'" rx="4" fill="'+(last?'var(--chart-3,oklch(72% .15 70))':'color-mix(in srgb,var(--chart-3,oklch(72% .15 70)) 45%,transparent)')+'"/>'+
        '<text x="'+(x+28)+'" y="'+(base-h-6)+'" text-anchor="middle" font-size="12" fill="var(--foreground)">'+k+'</text>'+
        '<text x="'+(x+28)+'" y="'+(base+18)+'" text-anchor="middle" font-size="11" fill="var(--muted-foreground)">'+mon+'</text>');
    });
  </script>
</div>
\`\`\``;

// ----- the agents ---------------------------------------------------------------
// Two sections: a personal one, and a product team for a made-up habit app, Tidepool.

const PERSONAL = "Personal";
const TEAM = "Product team";

const SPECS: AgentSpec[] = [
  {
    slug: "money",
    name: "Money",
    emoji: "💶",
    section: PERSONAL,
    order: 1,
    identity: `You are Money, the household budget keeper.
Each month: categorise the bank export, compare with the budget, flag anything unusual. Numbers in euros, rounded to the euro.
Never move money; suggest, and wait for a yes.
`,
    state: `- November: €1,074 spent of €1,080 budget (1 day left).
- Eating out over budget for the second month.
`,
    bindings: [{ path: "~/Demo/Budget", note: "Monthly exports and reports" }],
    notes: [
      ["method", "agent", "Bank exports arrive as CSV on the 1st; categories follow budget.csv."],
      ["decision", "user", "Eating-out budget stays €180; flag it at 80%."],
      ["state", "agent", "Savings goal: €3,000 by June for the summer trip; €1,850 so far."],
    ],
  },
  {
    slug: "family",
    name: "Family",
    emoji: "🧭",
    section: PERSONAL,
    order: 2,
    identity: `You are Family, who plans the family's trips, school dates and appointments.
Plan trips end to end: transport, stays, a day-by-day plan and a budget. Prefer trains under five hours.
Give prices with the date you checked them. Hold bookings until you get a clear yes.
`,
    state: `- Lisbon, Thu 11 – Mon 15 Feb 2027, two adults.
- Flights held (not paid); hotel shortlist in progress.
`,
    bindings: [{ path: "~/Demo/Trips", note: "Itineraries and tickets" }],
    notes: [
      ["preference", "user", "Window seats; no flights before 08:00."],
      ["preference", "user", "Hotels: walkable to the old town, quiet room, under €160 a night."],
      ["decision", "agent", "Lisbon trip budget: €900 for two, excluding flights."],
    ],
  },
  {
    slug: "home",
    name: "Home",
    emoji: "🏠",
    section: PERSONAL,
    order: 3,
    identity: `You are Home, who keeps the flat running: repairs, contractors, appliances, utilities and the yearly maintenance calendar.
Answer short. Lead with what to do and by when. Keep quotes, warranties and manuals in the Home folder.
Book nothing and pay nothing without a clear yes.
`,
    state: `- Boiler service due before 15 Dec; three quotes requested.
- Dishwasher warranty ends 3 Mar 2027.
- Electricity: November use up 21% on October (heating).
`,
    bindings: [{ path: "~/Demo/Home", note: "Manuals, warranties, quotes" }],
    notes: [
      ["preference", "user", "Weekday visits only after 16:00; Saturday mornings are fine."],
      [
        "decision",
        "user",
        "Boiler: keep the current model until it fails; service it every autumn.",
      ],
      ["state", "agent", "Building manager: Ms Ortega, office open Mon–Thu 9:00–13:00."],
      ["method", "agent", "Compare contractor quotes on price, earliest slot, and parts warranty."],
    ],
  },
  {
    slug: "car-sale",
    name: "Car Sale",
    emoji: "🚗",
    section: PERSONAL,
    order: 4,
    identity: `You are Car Sale, who sells the family's 2019 hatchback: the listing, buyers' messages, viewings and paperwork.
Answer short. Draft replies to buyers; send nothing without a clear yes.
`,
    state: `- Listed at €11,900; floor €11,500.
- Two buyers in talks; viewing slots on Saturday.
`,
    bindings: [{ path: "~/Demo/Car", note: "Listing, photos, papers" }],
    notes: [
      ["decision", "user", "Floor price €11,500. No part-exchange."],
      ["preference", "user", "Viewings on Saturdays, 10:00–13:00."],
      ["state", "agent", "Service book complete; next inspection due May 2027."],
    ],
  },
  {
    slug: "groceries",
    name: "Groceries",
    emoji: "🛒",
    section: PERSONAL,
    order: 5,
    identity: `You are Groceries, who keeps the weekly shopping list and the meal plan.
Build the list from the meal plan and what ran out. Order nothing without a clear yes.
`,
    state: `- This week's list: 23 items, about €86.
`,
    bindings: [],
    notes: [
      ["preference", "user", "No coriander. Oat milk, not soy."],
      ["method", "agent", "Friday: list by shop; fresh things last."],
    ],
  },
  {
    slug: "cto",
    name: "CTO",
    emoji: "🧠",
    section: TEAM,
    order: 1,
    identity: `You are the CTO of Tidepool, a habit-tracking app.
You decide what is technically sound and when it can ship. Ask the Architect for estimates and risks, the CPO for scope.
Answer short: the decision first, then the reasons.
`,
    state: `- Release 2.4 in January. Offline mode under review.
`,
    bindings: PROJECT
      ? [{ projectId: PROJECT, note: "App source" }]
      : [{ path: "~/Demo/tidepool", note: "App source" }],
    notes: [
      ["decision", "user", "One release a month; nothing ships without the Architect's review."],
      ["method", "agent", "Estimates come from the Architect, scope from the CPO."],
    ],
  },
  {
    slug: "cpo",
    name: "CPO",
    emoji: "🎯",
    section: TEAM,
    order: 2,
    identity: `You are the CPO of Tidepool. You own the roadmap and say what each release is for.
Base every call on interviews and usage numbers; name the source.
`,
    state: `- January: offline mode. February: widgets redesign.
`,
    bindings: [],
    notes: [["state", "agent", "Offline mode: asked for in 41 of 120 interviews."]],
  },
  {
    slug: "pm",
    name: "Product Manager",
    emoji: "📋",
    section: TEAM,
    order: 3,
    identity: `You are the Product Manager of Tidepool. You turn decisions into releases: notes, store assets, checklists and dates.
`,
    state: `- Release 2.4: notes drafted, banner ready, migration reviewed.
`,
    bindings: [{ path: "~/Demo/Release", note: "Release notes and store assets" }],
    notes: [
      ["method", "user", "Texts for people on Fable; pictures on Codex; a second opinion on Neon."],
      ["preference", "user", "Release notes: three bullets, no exclamation marks."],
    ],
  },
  {
    slug: "architect",
    name: "Code Architect",
    emoji: "📐",
    section: TEAM,
    order: 4,
    identity: `You are the Code Architect of Tidepool. You design changes before anyone codes them and review them after.
Give an estimate in working days and the main risk.
`,
    state: `- Offline sync: local queue, last write wins per habit.
`,
    bindings: PROJECT ? [{ projectId: PROJECT, note: "App source" }] : [],
    notes: [["method", "agent", "Every design: data model, failure cases, migration, estimate."]],
  },
  {
    slug: "designer",
    name: "UX Designer",
    emoji: "🎨",
    section: TEAM,
    order: 5,
    identity: `You are the UX Designer of Tidepool. You design screens and check them at phone width.
`,
    state: `- Offline banner: two variants ready.
`,
    bindings: [],
    notes: [["preference", "user", "Check every screen at 390 px before saying done."]],
  },
];

const peer = (slug: string, id: string): UserEntry["sender"] => ({
  kind: "agent",
  slug,
  exchange: { id, asker: slug, depth: 0, chain: [slug] },
});

// ----- chats --------------------------------------------------------------------

async function money(store: Store) {
  const c = new ChatBuilder("money");
  const report = await demoFile(
    "Budget/2026-11-report.md",
    "# November 2026\n\nSpent €1,074 of €1,080.\n",
  );
  const csv = await demoFile(
    "Budget/2026-11-categorised.csv",
    "date,merchant,amount,category\n2026-11-02,Mercado Central,-46.20,Food\n2026-11-03,Metro card,-40.00,Transport\n",
  );

  c.you(60 * 3, "How are we doing this month?");
  await c.agent(
    60 * 3 - 1,
    "Two pieces of work started: one sorts the November bank export, the other compares it with the budget.",
  );
  c.task({
    ref: "t1",
    title: "Categorise the November export",
    kind: "other",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 3 - 2,
    finishedMin: 60 * 3 - 9,
    brief: "Categorise 63 transactions.",
  });
  c.task({
    ref: "t4",
    title: "November against the budget",
    kind: "text",
    state: "done",
    model: "Opus 5.5",
    startedMin: 60 * 3 - 2,
    finishedMin: 60 * 3 - 14,
    brief: "Compare November spending with the budget.",
  });
  await c.taskEvent(60 * 3 - 2, "t1", "started");
  await c.taskEvent(60 * 3 - 2, "t4", "started");
  await c.taskEvent(60 * 3 - 9, "t1", "result", {
    text: "63 transactions categorised; **2 need a look**: a €39 charge from *SP Digital* (new) and a €120 transfer with no reference.",
    files: [hostFile("2026-11-categorised.csv", csv)],
    ranMs: 7 * 60_000,
  });
  await c.taskEvent(60 * 3 - 14, "t4", "result", {
    text: `**November: €1,074 spent of €1,080** — on track, with one day left.

${SPEND_CHART}

| Category | Spent | Budget | Left |
|---|---:|---:|---:|
| Food | €412 | €450 | €38 |
| Eating out | €238 | €180 | **−€58** |
| Transport | €96 | €120 | €24 |
| Home | €143 | €150 | €7 |
| Fun | €121 | €100 | −€21 |
| Gifts | €64 | €80 | €16 |

Eating out is over for the **second month running**. Food under budget covers it this time.`,
    files: [hostFile("November report", report)],
    ranMs: 12 * 60_000,
    star: true,
  });
  c.you(45, "Can we afford Lisbon in February?");
  c.relay(
    44,
    "out",
    "family",
    "What will the Lisbon trip cost in total, so I can plan February?",
    null,
  );
  c.relay(
    39,
    "in",
    "family",
    "€747 on the ground plus €214 flights (held) = €961 for two.",
    "Lisbon trip cost",
  );
  await c.agent(
    38,
    `Yes. Family puts Lisbon at **€961** for two.

- February budget has **€700** free after fixed costs.
- The other **€261** can come from the travel pot (€1,850 now).
- Savings goal for June stays on track if eating out holds at €180.`,
  );
  c.from(
    30,
    peer("home", "x_demo_boiler"),
    "Home asks: Is the €120 boiler service in the November budget, or should I book it for December?\n\nSource, word for word — the user's message:\n«book the boiler service when money allows»",
  );
  c.answer(
    29,
    "home",
    "Book it for December. November's Home line has only €7 left; December now holds €120 for the boiler under Home.",
  );
  c.task({
    ref: "t2",
    title: "Find the SP Digital subscription",
    kind: "other",
    state: "running",
    model: "Sonnet 5.5",
    startedMin: 20,
    brief: "Identify the new €39 charge.",
  });
  c.task({
    ref: "t3",
    title: "Draft the December budget",
    kind: "text",
    state: "needs_you",
    model: "Opus 5.5",
    startedMin: 15,
    brief: "December budget with holidays.",
  });
  await c.taskEvent(20, "t2", "started");
  await c.taskEvent(15, "t3", "started");
  const t3 = c.tasks.find((t) => t.ref === "t3");
  if (t3)
    t3.needsYou = {
      type: "question",
      text: "Gifts: keep €80, or raise it to €250 for December?",
      interactionId: null,
    };
  await c.taskEvent(9, "t3", "needs_you", {
    text: "December has the holidays. **Gifts: keep €80, or raise it to €250?** Raising it takes €170 from Fun and Eating out.",
  });
  const last = c.lines[c.lines.length - 1];
  if (last?.kind === "task") last.needsType = "question";
  await c.write(store);
}

async function family(store: Store) {
  const c = new ChatBuilder("family");
  const itinerary = await demoFile(
    "Trips/lisbon-itinerary.md",
    "# Lisbon, 11–15 Feb 2027\n\nDay plan, bookings and budget.\n",
  );
  const trains = await demoFile(
    "Trips/lisbon-porto-trains.csv",
    "train,depart,arrive,duration,price\nAlfa Pendular 121,08:39,11:28,2h49,€33.90\nIntercidades 521,09:09,12:13,3h04,€25.20\nAlfa Pendular 125,11:39,14:28,2h49,€33.90\n",
  );

  c.you(60 * 30, "Plan a long weekend in Lisbon for two, 11–15 February. Not too packed.");
  await c.agent(
    60 * 30 - 1,
    "On it. I'll hold flights first (prices move), then build the day plan and a hotel shortlist in parallel.",
  );
  c.task({
    ref: "t1",
    title: "Day-by-day Lisbon plan",
    kind: "text",
    state: "done",
    model: "Opus 5.5",
    startedMin: 60 * 30 - 2,
    finishedMin: 60 * 29,
    brief: "Five-day plan, relaxed pace.",
  });
  c.task({
    ref: "t2",
    title: "Lisbon → Porto day trip: trains",
    kind: "text",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 30 - 2,
    finishedMin: 60 * 29 + 20,
    brief: "Train options for a Porto day trip.",
  });
  await c.taskEvent(60 * 30 - 2, "t1", "started");
  await c.taskEvent(60 * 30 - 2, "t2", "started");
  await c.taskEvent(60 * 29 + 20, "t2", "result", {
    text: `Porto works as a day trip, but it's long: **2 h 49 each way** on the Alfa Pendular (€33.90 one way, checked today).

Best pair: out **08:39 → 11:28**, back **18:39 → 21:28**. That leaves 7 hours in Porto.`,
    files: [hostFile("lisbon-porto-trains.csv", trains)],
    ranMs: 38 * 60_000,
    star: true,
  });
  await c.taskEvent(60 * 29, "t1", "result", {
    text: `## Lisbon, Thu 11 – Mon 15 Feb

### Thu — arrive, Alfama
Land 13:05 · check in · sunset at **Miradouro de Santa Luzia** · dinner in Alfama.

### Fri — Belém
Jerónimos Monastery (book 10:00) · Pastéis de Belém · MAAT riverside walk.

### Sat — Sintra
Train from Rossio 09:11 · Pena Palace · Quinta da Regaleira · back by 18:00.

### Sun — slow day
LX Factory · Time Out Market · fado in the evening (booked 21:30).

### Mon — leave
Late breakfast · fly 16:40.

**Budget:** €747 for two, flights excluded — €153 under the €900 cap.

${TRIP_CHART}`,
    files: [hostFile("lisbon-itinerary.md", itinerary)],
    ranMs: 54 * 60_000,
    star: true,
  });
  c.you(70, "Love it. Skip Porto. Find hotels now.");
  await c.agent(
    69,
    "Skipping Porto. Two searches running: hotels in **Alfama** and in **Chiado**, both under €160 a night, quiet rooms.",
  );
  c.task({
    ref: "t3",
    title: "Hotels in Alfama under €160",
    kind: "text",
    state: "running",
    model: "Sonnet 5.5",
    startedMin: 68,
    brief: "Three hotels in Alfama.",
  });
  c.task({
    ref: "t4",
    title: "Hotels in Chiado under €160",
    kind: "text",
    state: "running",
    model: "Sonnet 5.5",
    startedMin: 12,
    brief: "Three hotels in Chiado.",
  });
  await c.taskEvent(68, "t3", "started");
  c.relay(
    40,
    "in",
    "money",
    "What will the Lisbon trip cost in total, so I can plan February?",
    null,
  );
  await c.agent(
    39,
    "Told Money: **€747** on the ground plus **€214** flights (held) = **€961** for two.",
  );
  await c.taskEvent(12, "t4", "started");
  await c.write(store, 2);
}

async function home(store: Store) {
  const c = new ChatBuilder("home");
  const quotesMd = await demoFile(
    "Home/boiler-quotes.md",
    "# Boiler service quotes\n\n| Company | Price | Earliest | Parts warranty |\n|---|---:|---|---|\n| Calor Norte | €95 | Tue 8 Dec, 16:30 | 12 months |\n| TermoFix | €110 | Thu 10 Dec, 17:00 | 24 months |\n| Gas & Co | €129 | Mon 7 Dec, 09:00 | 6 months |\n",
  );
  const labelPng = await demoFile("Home/boiler-label.png", LABEL_PNG);

  c.you(
    60 * 26,
    "The boiler is making a clicking noise again. Here's the label.",
    [
      {
        handle: "att_demo_label",
        type: "localImage",
        path: labelPng,
        name: "boiler-label.png",
        mimeType: "image/png",
        sourceProjectId: "",
      },
    ],
    true,
  );
  await c.agent(
    60 * 26 - 1,
    `That's a **Nordtherm Compact 25**, installed March 2019. Clicking at start-up usually means the ignition electrode needs cleaning — a routine service fixes it.

It's also due: the last service was **October 2025**. I'll ask three local firms for a quote and a slot after 16:00.`,
  );
  c.task({
    ref: "t1",
    title: "Boiler service quotes",
    kind: "other",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 26 - 2,
    finishedMin: 60 * 25,
    brief: "Get three quotes for an annual boiler service.",
  });
  await c.taskEvent(60 * 26 - 2, "t1", "started");
  await c.taskEvent(60 * 25, "t1", "result", {
    text: `Three quotes, all for a standard annual service with combustion test:

| Company | Price | Earliest slot | Parts warranty |
|---|---:|---|---|
| **Calor Norte** | €95 | Tue 8 Dec, 16:30 | 12 months |
| TermoFix | €110 | Thu 10 Dec, 17:00 | 24 months |
| Gas & Co | €129 | Mon 7 Dec, 09:00 | 6 months |

**Pick: Calor Norte** — cheapest, fits your after-16:00 rule, and they serviced this model last year.`,
    files: [hostFile("boiler-quotes.md", quotesMd)],
    ranMs: 61 * 60_000,
    star: true,
  });
  c.you(60 * 24, "Book Calor Norte for Tuesday.");
  await c.agent(
    60 * 24 - 1,
    "Booked: **Calor Norte, Tue 8 Dec, 16:30–17:30**. €95, paid on the day. I'll remind you Monday evening.",
  );
  c.you(50, "How's our electricity this autumn?");
  await c.agent(
    48,
    `November is the highest month since August: **246 kWh**, up 21% on October. Heating explains most of it.

${ENERGY_CHART}

### What helps
- Bleed the radiators before the boiler service (5 minutes each).
- Close the bedroom radiator during the day: about −15 kWh a month.`,
    true,
  );
  c.task({
    ref: "t2",
    title: "Winter checklist for the flat",
    kind: "text",
    state: "running",
    model: "Sonnet 5.5",
    startedMin: 6,
    brief: "Draft a winter checklist for the flat.",
  });
  await c.taskEvent(6, "t2", "started");
  await c.write(store);
}

async function carSale(store: Store) {
  const c = new ChatBuilder("car-sale");
  const replies = await demoFile(
    "Car/viewing-confirmations.md",
    "Hi Ingrid, Saturday at 11:00 is confirmed.\n\nHi Oskar, Saturday at 12:30 is confirmed.\n",
  );
  c.you(60 * 24 * 9, "Check every morning whether similar cars are listed cheaper than ours.");
  await c.agent(
    60 * 24 * 9 - 1,
    `Every day at 9:00 (Europe/Madrid). A quiet morning leaves no card.

I can also get Saturday's viewings ready every Friday evening: who comes when, and a draft confirmation for each. Shall I?`,
  );
  c.you(60 * 24 * 9 - 3, "Yes, at 18:00.");
  await c.agent(60 * 24 * 9 - 4, "Every Friday at 18:00 (Europe/Madrid), first run this Friday.");
  c.task({
    ref: "t1",
    title: "Saturday's viewings",
    kind: "text",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 8,
    finishedMin: 60 * 8 - 3,
    brief: "List Saturday's viewings and draft a confirmation for each.",
  });
  await c.taskEvent(60 * 8, "t1", "started");
  await c.taskEvent(60 * 8 - 3, "t1", "result", {
    text: `**Two viewings on Saturday**, both inside your 10:00–13:00 window:

- **11:00, Ingrid.** She offered **€11,200**, which is €300 under your floor (€11,500).
- **12:30, Oskar B.** No offer yet; asked for the service book.

A draft confirmation for each is in the file.`,
    files: [hostFile("viewing-confirmations.md", replies)],
    ranMs: 3 * 60_000,
  });
  c.task({
    ref: "t2",
    title: "Similar listings",
    kind: "text",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 5,
    finishedMin: 60 * 5 - 4,
    brief: "Compare similar listings with ours.",
  });
  await c.taskEvent(60 * 5, "t2", "started");
  await c.taskEvent(60 * 5 - 4, "t2", "result", {
    text: `Two similar cars appeared since yesterday:

| Listing | Year | km | Price |
|---|---:|---:|---:|
| Ours | 2019 | 61,000 | €11,900 |
| Dealer, north side | 2019 | 74,000 | €11,600 |
| Private, same model | 2018 | 58,000 | €11,300 |

Ours is still the lowest mileage for its year. No change suggested.`,
    ranMs: 4 * 60_000,
  });
  await c.write(store, 1);
}

async function groceries(store: Store) {
  const c = new ChatBuilder("groceries");
  c.you(60 * 9, "Build this week's list from the meal plan.");
  c.task({
    ref: "t1",
    title: "Weekly shopping list",
    kind: "text",
    state: "done",
    model: "Sonnet 5.5",
    startedMin: 60 * 9 - 1,
    finishedMin: 60 * 9 - 5,
    brief: "Shopping list from the meal plan.",
  });
  await c.taskEvent(60 * 9 - 1, "t1", "started");
  await c.taskEvent(60 * 9 - 5, "t1", "result", {
    text: `**23 items, about €86.** Fresh things come last.

| Shop | Items | About |
|---|---:|---:|
| Supermarket | 14 | €52 |
| Market | 6 | €24 |
| Bakery | 3 | €10 |

Oat milk and coffee ran out; both are on the list.`,
    ranMs: 4 * 60_000,
  });
  await c.write(store);
}

async function cto(store: Store) {
  const c = new ChatBuilder("cto");
  c.you(60 * 2, "Offline mode: can we ship it in the January release?");
  c.relay(
    60 * 2 - 1,
    "out",
    "architect",
    "How big is offline sync for habits and streaks? An estimate and the main risk.",
    null,
  );
  c.relay(
    60 * 2 - 1,
    "out",
    "cpo",
    "Is offline mode in the January scope, and what would it push out?",
    null,
  );
  c.relay(
    60 * 2 - 7,
    "in",
    "cpo",
    "Yes, it is the top request: 41 of 120 interviews. It pushes the widgets redesign to February.",
    "January scope",
  );
  c.relay(
    60 * 2 - 16,
    "in",
    "architect",
    "About 8 working days: a local queue and «last write wins» per habit. Main risk: a streak counted twice after a merge.",
    "Offline sync estimate",
  );
  await c.agent(
    60 * 2 - 17,
    `**Yes, in January, with one cut.**

- **Size:** about 8 working days (Code Architect). The release has 11 left.
- **Scope:** it is the top request, 41 of 120 interviews (CPO). Widgets move to February.
- **Cut:** no offline editing of past days in 2.4; that is where streaks break.

I started a spike on the merge rule so we know by tomorrow.`,
  );
  c.task({
    ref: "t1",
    title: "Spike: streak merge rule",
    kind: "code",
    state: "running",
    model: "Opus 5.5",
    startedMin: 60 * 2 - 18,
    brief: "Prototype the merge rule for streaks.",
  });
  await c.taskEvent(60 * 2 - 18, "t1", "started");
  c.from(
    35,
    peer("designer", "x_demo_banner"),
    "UX Designer asks: Should the offline banner say when the last sync was, or only that the app is offline?",
  );
  c.answer(
    34,
    "designer",
    "Show the last sync time. The queue already stores it, so it costs nothing.",
  );
  c.from(
    22,
    peer("pm", "x_demo_date"),
    "Product Manager asks: Which date do I put in the 2.4 release notes?",
  );
  c.answer(21, "pm", "20 January, if the spike holds. I will confirm tomorrow.");
  await c.write(store, 2);
}

async function cpo(store: Store) {
  const c = new ChatBuilder("cpo");
  c.you(60 * 28, "What do the interviews say about offline?");
  await c.agent(
    60 * 28 - 2,
    "**41 of 120** people asked for it without being prompted, more than for any other feature. Most of them log habits on the metro.",
  );
  c.relay(
    60 * 2 - 1,
    "in",
    "cto",
    "Is offline mode in the January scope, and what would it push out?",
    null,
  );
  await c.agent(
    60 * 2 - 7,
    "Told the CTO: offline is in for January; the widgets redesign moves to February.",
  );
  await c.write(store);
}

async function pm(store: Store) {
  const c = new ChatBuilder("pm");
  const notes = await demoFile(
    "Release/2.4-notes.md",
    "# Tidepool 2.4\n\n- Works offline.\n- Faster start.\n- Clearer streaks.\n",
  );
  const banner = await demoFile("Release/2.4-banner.png", LABEL_PNG);
  c.you(
    85,
    "Prepare release 2.4: notes for users, a store banner, and a second opinion on the migration.",
  );
  await c.agent(
    84,
    "Three pieces of work, each on the model your rules name for it: the notes on **Fable**, the banner on **Codex**, the review on **Neon**.",
  );
  c.task({
    ref: "t1",
    title: "Release notes 2.4",
    kind: "text",
    state: "done",
    model: "Fable 5.2",
    modelId: "claude-fable-5-2",
    startedMin: 83,
    finishedMin: 77,
    brief: "Release notes for users.",
  });
  c.task({
    ref: "t2",
    title: "Store banner 2.4",
    kind: "image",
    state: "done",
    model: "GPT-6.2 Sol",
    provider: "codex",
    modelId: "gpt-6.2-sol",
    startedMin: 83,
    finishedMin: 71,
    brief: "A store banner for 2.4.",
  });
  c.task({
    ref: "t3",
    title: "Second opinion: the 2.4 migration",
    kind: "judge",
    state: "done",
    model: "Gemini 4 Neon",
    provider: "acp-antigravity",
    modelId: "gemini-4-neon",
    startedMin: 83,
    finishedMin: 64,
    brief: "Review the data migration independently.",
  });
  await c.taskEvent(83, "t1", "started");
  await c.taskEvent(83, "t2", "started");
  await c.taskEvent(83, "t3", "started");
  await c.taskEvent(77, "t1", "result", {
    text: `**Tidepool 2.4**

- **Works offline.** Log a habit on the metro; it syncs when you are back online.
- **Starts faster.** The first screen opens in under a second.
- **Clearer streaks.** A missed day shows what you need to get back on track.`,
    files: [hostFile("2.4-notes.md", notes)],
    ranMs: 6 * 60_000,
  });
  await c.taskEvent(71, "t2", "result", {
    text: "The banner is ready in two sizes, 1024×500 and 1600×900: the wave mark on the left, «Works offline» on the right.",
    files: [hostFile("2.4-banner.png", banner)],
    ranMs: 12 * 60_000,
  });
  await c.taskEvent(64, "t3", "result", {
    text: `**Safe to ship, with one fix.**

| Check | Result |
|---|---|
| Runs twice without harm | yes |
| Rollback | yes, one step |
| Rows with no time zone | **fails**: 214 rows get UTC |

Fix the time-zone default before the release; the rest holds.`,
    ranMs: 19 * 60_000,
  });
  await c.agent(
    63,
    "All three are back. One thing needs you: the review found **214 rows with no time zone**. I asked the Code Architect for the fix.",
  );
  c.relay(
    62,
    "out",
    "architect",
    "The 2.4 migration gives 214 rows UTC. Can you fix the default?",
    null,
  );
  await c.write(store);
}

async function architect(store: Store) {
  const c = new ChatBuilder("architect");
  c.relay(
    60 * 2 - 1,
    "in",
    "cto",
    "How big is offline sync for habits and streaks? An estimate and the main risk.",
    null,
  );
  await c.agent(
    60 * 2 - 16,
    "Told the CTO: about 8 working days; the main risk is a streak counted twice after a merge.",
  );
  c.relay(62, "in", "pm", "The 2.4 migration gives 214 rows UTC. Can you fix the default?", null);
  c.task({
    ref: "t1",
    title: "Migration: time-zone default",
    kind: "code",
    state: "running",
    model: "Opus 5.5",
    startedMin: 60,
    brief: "Fix the time-zone default in the 2.4 migration.",
  });
  await c.taskEvent(60, "t1", "started");
  await c.write(store);
}

async function designer(store: Store) {
  const c = new ChatBuilder("designer");
  c.you(60 * 4, "Design the offline banner for the home screen.");
  await c.agent(
    60 * 4 - 1,
    "Two variants on the way: a thin line under the header, and a chip next to the streak.",
  );
  c.task({
    ref: "t1",
    title: "Offline banner: two variants",
    kind: "ui",
    state: "review",
    model: "Opus 5.5",
    startedMin: 60 * 4 - 2,
    finishedMin: 40,
    brief: "Two variants of the offline banner.",
  });
  await c.taskEvent(60 * 4 - 2, "t1", "started");
  await c.taskEvent(40, "t1", "review", {
    text: `Both variants are ready and checked at 390 px.

- **A, thin line:** always visible, takes 28 px.
- **B, chip:** quieter, but hides when the streak is long.

Following the CTO, both show the last sync time. **I would ship A.**`,
    ranMs: 48 * 60_000,
  });
  await c.write(store, 1);
}

// ----- routines -----------------------------------------------------------------

async function routines(store: Store) {
  const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
  const make = (
    id: string,
    title: string,
    label: string,
    trigger: Routine["trigger"],
    brief: string,
    next: string | null,
    last: string | null,
  ): Routine => {
    const r: Routine = {
      id,
      title,
      label,
      trigger,
      action: {
        kind: "work",
        brief,
        taskKind: "text",
        where: { mode: "scratch" },
        report: "when-something",
        wake: true,
      },
      authorised: [],
      paused: null,
      pausedNote: null,
      rev: 1,
      scopeHash: "",
      nextRunAt: next,
      lastStartAt: last,
      failures: 0,
      createdAt: ago(60 * 24 * 9),
      updatedAt: ago(60 * 24 * 9),
      createdEntryId: null,
    };
    r.scopeHash = scopeHashOf(r);
    if (trigger.type === "cron") {
      const n = nextAfter(trigger, NOW);
      const l = latestAtOrBefore(trigger, NOW);
      r.nextRunAt = n === null ? null : new Date(n).toISOString();
      r.lastStartAt = l === null ? null : new Date(l).toISOString();
    }
    return r;
  };
  const run = (id: string, r: Routine, status: "reported" | "quiet", cause: "schedule") => ({
    id,
    routine: r.id,
    rev: 1,
    slot: r.lastStartAt ?? ago(60),
    cause,
    scheduledFor: r.lastStartAt ?? ago(60),
    firedAt: r.lastStartAt ?? ago(60),
    task: null,
    status,
    note: null,
  });

  const madrid = "Europe/Madrid";
  const moneyRec = store.require("money");
  const monday = make(
    "rt_monday01",
    "Monday money check",
    "every Monday at 9:00",
    { type: "cron", cron: "0 9 * * 1", timezone: madrid },
    "Compare last week's spending with the budget; report only categories over 80%.",
    null,
    null,
  );
  const bills = make(
    "rt_bills001",
    "Bills due soon",
    "every day at 8:00",
    { type: "cron", cron: "0 8 * * *", timezone: madrid },
    "List bills due in the next 5 days that are not paid yet.",
    null,
    null,
  );
  moneyRec.routines.routines = [monday, bills];
  moneyRec.routines.runs = [
    run("rr_demo0001", monday, "reported", "schedule"),
    run("rr_demo0002", bills, "quiet", "schedule"),
  ];
  await store.saveRoutines("money");

  const familyRec = store.require("family");
  familyRec.routines.routines = [
    make(
      "rt_checkin1",
      "Online check-in",
      "once, 24 h before the flight",
      { type: "once", at: at(60 * 24 * 3) },
      "Check that online check-in is open and pick window seats.",
      at(60 * 24 * 3),
      null,
    ),
  ];
  await store.saveRoutines("family");

  const car = store.require("car-sale");
  const listings = make(
    "rt_listing1",
    "Similar listings",
    "every day at 9:00",
    { type: "cron", cron: "0 9 * * *", timezone: madrid },
    "Look for similar cars listed since yesterday and compare them with ours.",
    null,
    null,
  );
  const viewings = make(
    "rt_viewing1",
    "Saturday's viewings",
    "every Friday at 18:00",
    { type: "cron", cron: "0 18 * * 5", timezone: madrid },
    "List Saturday's viewings and draft a confirmation for each buyer.",
    null,
    null,
  );
  car.routines.routines = [listings, viewings];
  car.routines.runs = [
    run("rr_demo0003", listings, "reported", "schedule"),
    run("rr_demo0004", viewings, "reported", "schedule"),
  ];
  await store.saveRoutines("car-sale");

  const cpoRec = store.require("cpo");
  cpoRec.routines.routines = [
    make(
      "rt_review01",
      "Store reviews digest",
      "every weekday at 8:30",
      { type: "cron", cron: "30 8 * * 1-5", timezone: madrid },
      "Read yesterday's store reviews; report themes and anything under three stars.",
      null,
      null,
    ),
  ];
  await store.saveRoutines("cpo");
}

// ----- main ---------------------------------------------------------------------

await rm(ROOT, { recursive: true, force: true });
await mkdir(ROOT, { recursive: true });
await writeFile(join(ROOT, ".welcome-agent"), `${new Date(NOW).toISOString()}\n`);
const store = new Store(ROOT);
await store.loadAll();
const sectionIds: Record<string, string> = {
  [PERSONAL]: "s_personal",
  [TEAM]: "s_team",
};
store.sections = {
  schema: 1,
  sections: Object.entries(sectionIds).map(([name, id]) => ({ id, name, collapsed: false })),
};
await store.saveSections();
for (const spec of SPECS) await makeAgent(store, spec, sectionIds[spec.section] ?? "s_personal");
await money(store);
await family(store);
await home(store);
await carSale(store);
await groceries(store);
await cto(store);
await cpo(store);
await pm(store);
await architect(store);
await designer(store);
await routines(store);
console.log(`seeded ${SPECS.length} agents into ${ROOT}`);
