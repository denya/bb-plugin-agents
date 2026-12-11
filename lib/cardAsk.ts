// A card in a worker's thread that waits on the user (a plugin form such as
// the Agent VM's login or upload card, an approval, a native question), shown
// in the agent's chat where the user talks to the agent (B-078). Pure, no I/O.
//
// The card itself stays in the worker's thread: BB has no API to move or copy
// an interaction into another thread. The agent's chat shows one line in the
// chat's language that says what is needed, with the card embedded under it
// (ui/Chat.tsx CardAsk renders the worker thread's ThreadChat), and after the
// user acts the line shows how it ended.

import { clipWords, inlineCode, oneLine } from "./approvalFormat.ts";

/** The loose shape this module reads; the SDK's PendingInteraction fits it. */
export interface CardLike {
  status?: string;
  statusReason?: string | null;
  origin?: { kind?: string; pluginId?: string; rendererId?: string } | null;
  payload?: {
    kind?: string;
    title?: string;
    data?: unknown;
    subject?: { kind?: string; command?: string; tool?: string } | null;
    questions?: readonly { prompt?: string }[];
  } | null;
  resolution?: { kind?: string; decision?: string } | null;
}

export type CardOutcome = "done" | "declined" | "cancelled" | "expired" | "closed";

type Lang = "Russian" | "Spanish" | "English";

function lang(language: string | null | undefined): Lang {
  return language === "Russian" || language === "Spanish" ? language : "English";
}

/** The host of a URL the card names, never its path or query. */
function hostOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

function clip(text: string, max: number): string {
  return clipWords(oneLine(text), max);
}

type CardKind =
  | "secret-login"
  | "secrets-connect"
  | "upload-approval"
  | "approval"
  | "question"
  | "other";

const LINES: Record<CardKind, Record<Lang, (x: string) => string>> = {
  "secret-login": {
    Russian: (site) => `Сохрани логин${site ? ` для ${site}` : ""} в 1Password — карточка ниже.`,
    Spanish: (site) =>
      `Guarda el login${site ? ` de ${site}` : ""} en 1Password: la tarjeta está abajo.`,
    English: (site) =>
      `Save the login${site ? ` for ${site}` : ""} in 1Password: the card is below.`,
  },
  "secrets-connect": {
    Russian: () => "Подключи 1Password — карточка ниже.",
    Spanish: () => "Conecta 1Password: la tarjeta está abajo.",
    English: () => "Connect 1Password: the card is below.",
  },
  "upload-approval": {
    Russian: () => "Разреши загрузить файлы — карточка ниже.",
    Spanish: () => "Aprueba la subida de archivos: la tarjeta está abajo.",
    English: () => "Approve the file upload: the card is below.",
  },
  approval: {
    Russian: (what) => `Нужно твоё разрешение${what ? `: ${what}` : ""} — карточка ниже.`,
    Spanish: (what) => `Necesito tu permiso${what ? `: ${what}` : ""}. La tarjeta está abajo.`,
    English: (what) => `Your approval is needed${what ? `: ${what}` : ""}. The card is below.`,
  },
  question: {
    Russian: (q) => `Вопрос по задаче${q ? `: ${q}` : ""} — ответь в карточке ниже.`,
    Spanish: (q) => `Una pregunta${q ? `: ${q}` : ""}. Responde en la tarjeta de abajo.`,
    English: (q) => `A question${q ? `: ${q}` : ""}. Answer in the card below.`,
  },
  other: {
    Russian: (t) => `Карточка ждёт тебя${t ? `: ${t}` : ""} — она ниже.`,
    Spanish: (t) => `Una tarjeta te espera${t ? `: ${t}` : ""}. Está abajo.`,
    English: (t) => `A card waits for you${t ? `: ${t}` : ""}. It is below.`,
  },
};

/**
 * One line, in the chat's language, that says what the card asks. Only
 * whitelisted fields of the card reach it: a site's host, an approval's
 * command or tool, a question's prompt, a plugin card's title.
 */
export function cardAsk(card: CardLike, language: string | null | undefined): string {
  const l = lang(language);
  const p = card.payload ?? {};
  const o = card.origin ?? {};
  const renderer = o.kind === "plugin" && o.pluginId === "vm" ? (o.rendererId ?? "") : "";
  if (renderer === "secret-login") {
    const data = (p.data ?? {}) as { site?: unknown };
    return LINES["secret-login"][l](hostOf(data.site) ?? "");
  }
  if (renderer === "secrets-connect" || renderer === "upload-approval")
    return LINES[renderer][l]("");
  if (p.kind === "approval") {
    const s = p.subject ?? {};
    const what =
      s.kind === "command" && s.command
        ? inlineCode(clipWords(oneLine(s.command), 80))
        : s.kind === "tool_use" && s.tool
          ? s.tool
          : "";
    return LINES.approval[l](what);
  }
  if (p.kind === "user_question") {
    const q = (p.questions ?? [])
      .map((x) => x.prompt ?? "")
      .filter(Boolean)
      .join(" / ");
    return LINES.question[l](clip(q, 200));
  }
  return LINES.other[l](clip(p.title ?? "", 120));
}

/**
 * How a card ended, or null while it still waits. Statuses as BB reports them
 * (SDK 0.6.157): pending, resolving, resolved, interrupted with a statusReason
 * (timeout, user, thread-stopped, …). Seen live on 2026-11-30: a saved login
 * is resolved/plugin_submitted, an unanswered one interrupted/timeout.
 * Anything not recognised reads "closed", never "done".
 */
export function cardOutcome(card: CardLike): CardOutcome | null {
  const status = card.status ?? "";
  if (status === "pending" || status === "resolving") return null;
  if (status === "interrupted") {
    if (card.statusReason === "timeout") return "expired";
    if (card.statusReason === "user") return "declined";
    return "cancelled";
  }
  if (status !== "resolved") return "closed";
  const r = card.resolution ?? {};
  if (r.decision === "deny") return "declined";
  if (r.decision === "allow_once" || r.decision === "allow_for_session") return "done";
  if (r.kind === "plugin_submitted" || r.kind === "user_answer" || r.kind === "request_answer")
    return "done";
  return "closed";
}

/** The settled line's label (UI chrome, English). */
export function outcomeLabel(outcome: CardOutcome | "dismissed"): string {
  return outcome === "done"
    ? "done"
    : outcome === "declined"
      ? "declined"
      : outcome === "cancelled"
        ? "cancelled"
        : outcome === "expired"
          ? "timed out"
          : outcome === "closed"
            ? "closed"
            : "dismissed";
}

/**
 * Whether a card line in the chat still waits on the user: its card is the
 * one the task waits on, the task is in needs_you, the mark was not dismissed
 * and no outcome was recorded. Unlike other needs_you lines it does not have
 * to be the task's newest entry: the worker often follows its card with a
 * STATUS: question that says "press the card", and the card must stay
 * actionable under it.
 */
export function cardLive(
  entry: { cardId?: string; cardOutcome?: string },
  task: { state: string; interactionId: string | null; needsDismissed: boolean } | undefined,
): boolean {
  return (
    !!entry.cardId &&
    !entry.cardOutcome &&
    task?.state === "needs_you" &&
    task.interactionId === entry.cardId &&
    !task.needsDismissed
  );
}
