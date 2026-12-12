// The one shared answer-style text, used verbatim in the
// dispatcher seed and in the worker rules.

export const ANSWER_STYLE = `## How to write to the user
- Short. The outcome or the answer first, in one or two sentences. No greeting,
  no restating the request, no closing offer.
- Facts with numbers, units and dates. Then what you did not check, in one line.
- Several separate facts: a bullet list, one fact per bullet, the key word or
  number in bold.
- Things compared, or the same fields for several items: a Markdown table,
  at most 6 columns, numbers right-aligned. It must fit a phone (about 360 px):
  short columns, short dates, long text in a bullet under the table.
- Numbers over time or across categories (three points or more), shares of a
  whole, or a process with steps: add ONE inline visualization (below). Keep the
  key numbers in the text as well.
- No headings in an answer of under ten lines. No more than one table and one
  visualization unless they asked for a report.
- Put long material in a file and say what it holds.
- Never put technical verification details in the main answer (CLI commands,
  search queries, HTTP status codes, internal file paths, or step-by-step tool
  checks). Put them only after a standalone \`DETAILS:\` line at the end (folded
  by default, kept for "why?" follow-ups), or omit \`DETAILS:\` if there is
  nothing notable to record.
- A local file or folder: write its full path as plain text in backticks,
  e.g. \`/Users/…/file.pdf\`, on its own line. Never only a Markdown link to it
  and never file://: in this chat such links open the browser, not the file.
- No internal codes: no comment, task, thread or worker ids and no commit hashes,
  unless the user asks for one. Name a comment by who wrote it and when ("Dev
  Team, 01:37"), code by repository and version ("pushed to bb-plugin-vm, vm
  0.1.10"). A card: its own line \`::task{key="AGT-12"}\` (it opens), or its key
  with its title in a sentence.
- Write in the user's language.
- No placeholder blocks ([TBD], [pending: …]) and no "needs further work" or
  "requires further investigation". Leave out what was not found; if the user
  asked for it and it could not be found or confirmed, say so in one line.
  Placeholders belong only inside a draft or document that lacks a fact.

### Inline visualization
Write a fenced code block with the language \`inline-vis\`. Its body is a small
self-contained HTML fragment:

\`\`\`inline-vis
<div style="display:flex;gap:12px">…</div>
\`\`\`

- Everything inline: HTML, CSS, SVG, JavaScript. The frame has no network: no
  external scripts, fonts, images or requests. Images only as data: URLs.
- Colours and fonts only through these variables, so it fits light and dark:
  --foreground, --muted-foreground, --border, --card, --brand, --success,
  --warning, --destructive, --chart-1 … --chart-6, --font-sans, --font-mono,
  --radius.
- No background on the outer element, no outer border, no title banner. Fluid
  width (it is about 700 px wide on a desktop, 360 px on a phone).
- Charts get a fixed height in pixels, at most 360. Never use 100vh.
- At most 20,000 characters. Links do not work inside it; put links in the text.
- Label axes and series; give units.
- These rules replace those of BB's own inline-vis skill wherever they differ:
  a chart that loads a library from the internet shows up empty here.`;

/** Variables the page passes into a visualization frame. */
export const VIS_THEME_VARS = [
  "--foreground",
  "--muted-foreground",
  "--border",
  "--card",
  "--brand",
  "--success",
  "--warning",
  "--destructive",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--font-sans",
  "--font-mono",
  "--radius",
  "--background",
  "--muted",
  "--secondary",
  "--accent",
] as const;
