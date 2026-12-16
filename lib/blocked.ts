// AGT-510 (D-103): a block that stopped a worker's step reaches the user as one
// plain question with «Разрешить» / «Не надо», never as a raw service line.
// Workers end with `BLOCKED: host|dir|step <value>`; older workers and routines
// still write `needs access: …`. Both lines are taken out of the shown text.
import { normaliseEntry, rejectEntry } from "./access.ts";

export interface Blocked {
  /** host/dir: the plugin opens it on «Разрешить»; step: the consent goes to the work. */
  kind: "host" | "dir" | "step";
  value: string;
}

const LINE = /^[ \t>*-]*\**(?:BLOCKED|needs access)\**:\**[ \t]*(.+)$/gim;

const clean = (s: string) =>
  s
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/^\*+|\*+$/g, "")
    .trim();

/** One value as a block: a valid host or folder, anything else a step. */
export function blockedOf(raw: string): Blocked | null {
  const v = clean(raw)
    .replace(/[.;]+$/, "")
    .slice(0, 300);
  if (!v) return null;
  const m = /^(host|dir)\s+`?([^\s`]+)`?\s*$/i.exec(v);
  if (m) {
    const e = normaliseEntry({
      kind: (m[1] ?? "").toLowerCase() as "host" | "dir",
      value: m[2] ?? "",
    });
    // The worker's value is untrusted: what could never be granted is a step.
    if (!rejectEntry(e)) return { kind: e.kind as "host" | "dir", value: e.value };
  }
  const step = /^step\s+(.+)$/is.exec(v);
  const text = clean(step ? (step[1] ?? "") : v);
  return text ? { kind: "step", value: text } : null;
}

/** Takes every BLOCKED / needs access line out of a result; the first one counts. */
export function takeBlocked(text: string): { text: string; blocked?: Blocked } {
  let blocked: Blocked | null = null;
  const out = text.replace(LINE, (_all, value: string) => {
    blocked ??= blockedOf(value);
    return "";
  });
  if (out === text) return { text };
  const tidy = out.replace(/\n{3,}/g, "\n\n").trim();
  return blocked ? { text: tidy, blocked } : { text: tidy };
}

/** Same block as one the user already answered on this work: never asked twice. */
export const blockedKey = (b: Blocked) => `${b.kind} ${b.value}`.toLowerCase();

const RU = (lang: string | null) => /^russian$/i.test(lang ?? "");

/** The buttons: the first approves (a consent option). */
export function blockedOptions(lang: string | null): [string, string] {
  return RU(lang) ? ["Разрешить", "Не надо"] : ["Allow", "Don't"];
}

/** The action a «Разрешить» approves, as the card shows it. */
export function blockedAction(b: Blocked, lang: string | null): string {
  if (b.kind === "step") return b.value;
  if (RU(lang))
    return b.kind === "host" ? `открыть доступ к ${b.value}` : `разрешить запись в ${b.value}`;
  return b.kind === "host" ? `open access to ${b.value}` : `allow writing to ${b.value}`;
}

/** The plugin's own question for a result that carried a block without one. */
export function blockedQuestion(b: Blocked, lang: string | null): string {
  const what = blockedAction(b, lang);
  return RU(lang)
    ? `Не сделано: ${what}. Работа остановилась на этом шаге. Разрешить?`
    : `Not done: ${what}. The work stopped at this step. Allow it?`;
}

/** What the waiting work reads after the user's tap. */
export function blockedAnswer(
  b: Blocked,
  allowed: boolean,
  quote: string,
  opened?: string,
): string {
  if (!allowed)
    return [
      `The user declined by tap, word for word: ${quote}`,
      "Do not do this step. Finish the work without it; do not ask about it again.",
    ].join("\n");
  if (b.kind === "step")
    return [
      `The user approved by tap, word for word: ${quote}`,
      `Do this step now: ${b.value}`,
      "If the automatic check refuses it again, do not route around it: end with STATUS: failed and one line saying the check refused this step even with the user's yes, and that everything else is done.",
    ].join("\n");
  return [
    `The user approved by tap, word for word: ${quote}`,
    `${opened ?? "Access is open now."} Do the blocked step now and finish the work.`,
  ].join("\n");
}

const plainStep = (s: string) =>
  s
    .toLowerCase()
    .replace(/[`«»"'.;]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * AGT-559: the block is about a step the user already allowed by tap for this work
 * (`approvedStep`), or one they already answered. Null: not asked yet, so it is asked.
 */
export function refusedAfterYes(
  task: { approvedStep?: string; blockedAnswered?: string[] },
  b: Blocked | undefined,
): { block: Blocked; approved: boolean } | null {
  if (!b) return null;
  const yes = plainStep(task.approvedStep ?? "");
  const step = plainStep(b.value);
  // A short fragment («git») could sit inside an unrelated approved action.
  const same =
    step === yes ||
    (Math.min(step.length, yes.length) >= 12 && (step.includes(yes) || yes.includes(step)));
  if (b.kind === "step" && yes && step && same) return { block: b, approved: true };
  return (task.blockedAnswered ?? []).includes(blockedKey(b))
    ? { block: b, approved: false }
    : null;
}

/** AGT-559: such a block ends the work with one honest line, never with the question again. */
export function refusedEnvelope<
  E extends { status: string | null; text: string; options?: string[]; action?: string },
>(env: E, r: { block: Blocked; approved: boolean }, lang: string | null): E {
  // An answered block in a finished result stays a plain result (AGT-510).
  if (env.status !== "question" && !(r.approved && (env.status === "done" || env.status === null)))
    return env;
  const what = blockedAction(r.block, lang);
  const line = r.approved
    ? RU(lang)
      ? `Не получилось: ${what}. Автоматическая проверка отклонила этот шаг и после твоего «да».`
      : `Did not work: ${what}. The automatic check refused this step even after your yes.`
    : RU(lang)
      ? `Не получилось: ${what}. Ты уже ответил об этом шаге, второй раз не спрашиваю.`
      : `Did not work: ${what}. You already answered about this step, so it is not asked again.`;
  const { options: _o, action: _a, ...rest } = env;
  // A question repeats the request for a yes: only what was done before it stays.
  const done = env.status === "question" ? doneParagraph(env.text) : env.text.trim();
  return { ...rest, status: "failed", text: [line, done].filter(Boolean).join("\n\n") } as E;
}

/** The «Сделано: …» paragraph of a blocked result. */
const doneParagraph = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .find((p) => /^\**(Сделано|Done|Hecho)/i.test(p)) ?? "";

/**
 * A result that carried a block: a done (or unmarked) result becomes a question
 * with the plugin's own line and buttons; a question keeps its words and gets
 * the buttons when it has none. Other statuses stay as they are.
 */
export function blockedEnvelope<
  E extends { status: string | null; text: string; options?: string[]; action?: string },
>(env: E, b: Blocked, lang: string | null): E {
  const options = blockedOptions(lang);
  const action = blockedAction(b, lang);
  if (env.status === "done" || env.status === null)
    return {
      ...env,
      status: "question",
      text: [env.text.trim(), blockedQuestion(b, lang)].filter(Boolean).join("\n\n"),
      options: [...options],
      action,
    };
  if (env.status === "question") {
    if (b.kind === "step")
      return {
        ...env,
        options: env.options?.length ? env.options : [...options],
        action: env.action ?? action,
      };
    // A host or folder is opened by the tap: the worker's own ACTION / OPTIONS
    // never stand in for it, and the card always names what is opened.
    const text = env.text.trim();
    return {
      ...env,
      text: text.toLowerCase().includes(b.value.toLowerCase())
        ? text
        : [text, blockedQuestion(b, lang)].filter(Boolean).join("\n\n"),
      options: [...options],
      action,
    };
  }
  return env;
}
