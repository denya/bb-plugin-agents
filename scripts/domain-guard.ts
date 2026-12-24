// Domain guard (ADR 0063): the core knows agents, tasks, threads, routines, sources,
// models and approvals. It holds no one's kind of work, and a brief's text never switches
// behaviour or grants a right. A process with its own words, order of steps or matching
// rules lives in that user's skill or script and calls the CLI.
//
// This repository is public: the list below holds only generic words. Never add a real
// name of a person, agent, section, client or company; those go in the private denylist
// that scripts/privacy-guard.ts reads.
//
// What is still in the code is counted per check and file in domain-guard.baseline.json.
// A count that grows, or a file new to a check, fails; a count that shrinks passes and
// asks for a lower baseline. Matches are counted, not lines, so reformatting changes nothing.
//
//   bun scripts/domain-guard.ts            check (part of `bun run guard` and the push gate)
//   bun scripts/domain-guard.ts --update   lower the baseline; never raises a number

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SCOPE = ["lib", "server.ts", "contract.ts", "app.tsx", "ui", "skills", "hooks"];
/** Tests, fakes, fixtures and data hold invented examples. */
const SKIP = /\.test\.tsx?$|(?:fakes|fixtures)\.tsx?$|(?:^|\/)fixtures\/|\.json$/i;
export const BASELINE = "scripts/domain-guard.baseline.json";

/** Check → file → number of matches allowed. */
export type Baseline = Record<string, Record<string, number>>;
export type Hit = { check: string; file: string; line: number; text: string };

const CASE_FILE = /^lib\/(?:.*\/)?case[^/]*$/i;

const CHECKS: { id: string; why: string; re: RegExp; skip?: (file: string) => boolean }[] = [
  {
    id: "A",
    why: "an identifier of one kind of work",
    re: /\b(?!caseInsensitive)case[A-Z]\w*|CaseThreads\w*|\w*[a-z]Case(?:Fact|Parked|Thread)\w*|(?:attach|bind|open|release|restore)Case|sweepCases|ownCase\w*|(?<![A-Z])CASE_\w+/g,
  },
  {
    id: "B",
    why: "a command, role or phrase of one kind of work",
    re: /case-(?:step|deliver|bind|open|release|restore|thread|root|reserve|delivery|attempt)|routine-case|routine\s+cases|\[Case\s+update|case\s+(?:delivery|journal|routine|section|binding|fact)/gi,
  },
  {
    id: "C",
    why: "a word of one trade",
    re: /@username|\bvisas?\b|\bresidency\b|\bimmigration\b|\bextranjer\w*|\bgestor\w*|\brelocation\b|\bempadron\w*|\bingest\b|\bfiling\b/gi,
  },
  {
    id: "D",
    why: "a prompt phrase of one kind of work",
    re: /client['’]s\s+(?:case|name)|money\s+lines/gi,
  },
  {
    id: "E",
    why: "one source's event ids outside the source readers",
    re: /`tg:|\^tg:/g,
    skip: (f) => /^lib\/(?:probe|tg)[^/]*$|^skills\//.test(f),
  },
  {
    id: "F",
    why: "a case file, or an import of one from another file",
    re: /\b(?:from|import|require)\s*\(?\s*["'](?:\.{1,2}|@)\/(?:[^"'\n]*\/)?case[^"'\n]*["']/gi,
    skip: (f) => CASE_FILE.test(f),
  },
  {
    id: "G",
    why: "a brief's text switches behaviour",
    // Allowed by argument: whether the brief names the task's own work folder.
    re: /brief\s*\??\.\s*includes\((?!\s*`\.\/\$\{(?:\w+\.)*workDir\}\/`\s*,?\s*\))/g,
  },
  {
    id: "H",
    why: "the deleted guess, from its words, that a text is a letter (D-254)",
    re: /\b(?:is)?correspondence\s*\(|\b(?:const|let|var|function|class)\s+(?:(?:is)?correspondence|unquoted|phraseLanguage|DraftLanguage)\b|\b(?:INBOUND_LABEL|SHORT_REQUEST|REPLY_CHECK\w*|withoutQuotedHistory|openingRequest|composedRequest|replyLanguage|replyCheck|replyWork|draftLanguage|draftProblem|draftResult|draftPartLanguage)\b|check-draft|Reply language check:/gi,
  },
  {
    id: "I",
    why: "the deleted retry by a result's script, or the rule for replies to people (AGT-645)",
    re: /\b(?:wrongScript|expectedLanguage|askAgainInLanguage)\b|substantive\s+inbound|greeting,\s+body\s+and\s+closing|foreign\s+greeting/gi,
  },
];

const RULE = "the core holds no one's kind of work (ADR 0063)";
const label = (h: Hit) =>
  `${h.check} ${h.file}:${h.line}: ${CHECKS.find((c) => c.id === h.check)?.why}: ${h.text}; ${RULE}`;

function files(root: string): string[] {
  return SCOPE.flatMap((entry) => {
    const path = join(root, entry);
    if (!existsSync(path)) return [];
    if (!statSync(path).isDirectory()) return [entry];
    return readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => `${entry}${join(f.parentPath, f.name).slice(path.length)}`);
  })
    .filter((f) => !SKIP.test(f))
    .sort();
}

/** Every match in the scope, by check, file and line. */
export function scan(root: string): Hit[] {
  const sources = files(root).map((file) => ({
    file,
    text: readFileSync(join(root, file), "utf8"),
  }));
  return CHECKS.flatMap(({ id, re, skip }) =>
    sources.flatMap(({ file, text }) => {
      if (id === "F" && CASE_FILE.test(file)) return [{ check: id, file, line: 1, text: file }];
      if (skip?.(file)) return [];
      return [...text.matchAll(re)].map((m) => ({
        check: id,
        file,
        line: text.slice(0, m.index).split("\n").length,
        text: m[0].replace(/\s+/g, " "),
      }));
    }),
  );
}

export function countHits(hits: readonly Hit[]): Baseline {
  const out: Baseline = {};
  for (const { check: id, file } of hits) {
    out[id] ??= {};
    out[id][file] = (out[id][file] ?? 0) + 1;
  }
  return out;
}

/** A missing baseline allows nothing. */
export function readBaseline(root: string): Baseline {
  const path = join(root, BASELINE);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

/**
 * `errors`: every hit of a file that has more matches than the baseline allows (which of
 * them is new cannot be told). `shrunk`: entries the baseline can lower.
 */
export function check(root: string, hits = scan(root)): { errors: string[]; shrunk: string[] } {
  const allowed = readBaseline(root);
  const now = countHits(hits);
  const errors = hits.flatMap((h) => {
    const max = allowed[h.check]?.[h.file] ?? 0;
    const count = now[h.check]?.[h.file] ?? 0;
    return count > max ? [`${label(h)} (${max} allowed, ${count} found)`] : [];
  });
  const shrunk = Object.entries(allowed).flatMap(([id, byFile]) =>
    Object.entries(byFile).flatMap(([file, max]) => {
      const count = now[id]?.[file] ?? 0;
      return count < max ? [`${id} ${file}: ${max} → ${count}`] : [];
    }),
  );
  return { errors, shrunk };
}

/** Lowers the baseline to today's counts. If any number would rise, writes nothing and returns why. */
export function update(root: string): string[] {
  const hits = scan(root);
  const { errors, shrunk } = check(root, hits);
  if (!errors.length && shrunk.length)
    writeFileSync(join(root, BASELINE), `${JSON.stringify(countHits(hits), null, 2)}\n`);
  return errors;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode && mode !== "--update") {
    console.error(`domain guard: unknown mode ${mode}`);
    process.exit(2);
  }
  const root = resolve(import.meta.dir, "..");
  const { errors, shrunk } = check(root);
  if (errors.length) {
    const what = mode ? "--update never raises a number; nothing written" : "remove what is new";
    console.error(`domain guard: ${what}:\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  if (mode) {
    update(root);
    console.log(`domain guard: ${shrunk.length} baseline entries lowered.`);
  } else if (shrunk.length)
    console.log(
      `domain guard: less than the baseline; lower it with \`bun scripts/domain-guard.ts --update\`:\n  ${shrunk.join("\n  ")}`,
    );
}
