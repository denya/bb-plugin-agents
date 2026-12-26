// The language of a chat, from what the user writes. Pure, no I/O.

// Words that mark a language. A bare name, brand or number ("BudgetApp redot")
// marks none, so it never decides the language on its own.
const SPANISH_WORDS =
  /(?<!\p{L})(que|qué|para|por|una|los|las|del|está|están|hola|gracias|pero|cómo|como|con|sin|esto|eso|hay|mañana|hoy|ayer|también|muy|bien|sí|vale|dónde|cuándo|cuánto|porque|necesito|puedes|quiero)(?!\p{L})/giu;
const ENGLISH_WORDS =
  /(?<!\p{L})(the|and|is|are|was|were|please|what|how|why|when|where|can|could|would|should|you|your|this|that|these|with|from|have|has|do|does|did|not|it's|i'm|i|my|me|we|our|hello|hi|thanks|thank|check|show|tell|make|add|find|need|want|there)(?!\p{L})/giu;

/** The language a text is written in: Russian, Spanish, English, or null when it shows none. */
export function languageOf(text: string): "Russian" | "Spanish" | "English" | null {
  if (/[а-яё]/i.test(text)) return "Russian";
  const es = (text.match(SPANISH_WORDS)?.length ?? 0) + (/[ñ¿¡]/i.test(text) ? 2 : 0);
  const en = text.match(ENGLISH_WORDS)?.length ?? 0;
  if (es === 0 && en === 0) return /[áéíóú]/i.test(text) ? "Spanish" : null;
  return es >= en ? "Spanish" : "English";
}

/** languageOf, English when the text shows no language. */
export function detectLanguage(text: string): string {
  return languageOf(text) ?? "English";
}

/**
 * The language of a conversation: the majority over the user's recent messages
 * that show one, so a short Latin word ("BudgetApp redot") or a bare screenshot
 * does not switch it. A tie goes to the latest decisive message. Without any
 * such message, the fallback text decides (callers put the agent's identity
 * first in it, so a new chat follows the agent's language, not English).
 */
export function conversationLanguage(texts: readonly string[], fallback: string): string {
  const counts = new Map<string, number>();
  let latest = "";
  for (const t of texts) {
    const lang = languageOf(t);
    if (!lang) continue;
    counts.set(lang, (counts.get(lang) ?? 0) + 1);
    latest = lang;
  }
  if (!counts.size) return detectLanguage(fallback);
  let best = latest;
  for (const [lang, n] of counts) if (n > (counts.get(best) ?? 0)) best = lang;
  return best;
}

/**
 * Every word the plugin itself writes or draws is English, whatever language the
 * chat is in (the owner, 17.12: «Всё, что в BB-плагин сделано, пусть на английском
 * будет написано»). The agents answer in the user's language; their words never
 * come from here.
 */
export const CHAT_LABELS = {
  choice: {
    approval: {
      asks: (what: string) => `Your approval is needed: ${what}`,
      allow: "Allow",
      deny: "Deny",
      allowed: "allowed",
      denied: "denied",
      dismissed: "closed without an answer",
      closed: "no longer needed",
      subject: {
        command: "command",
        file_change: "file changes",
        plan: "plan",
        tool_use: "tool",
        permissions: "access",
      },
    },
    action: "Action:",
    other: "Other answer…",
    chosen: (label: string) => `You chose: «${label}»`,
    text: "Answered in the chat",
    closed: "No longer needed",
    taken: "This question is already answered",
    placeholder: "Your answer…",
    send: "Answer",
    answered: (text: string) => `Answered: «${text}»`,
    dismiss: "Don't answer",
    later: "Later",
    reply: "Answer in the chat",
    laterUntil: (time: string) => `Put off until ${time}`,
    dismissed: "Closed without an answer",
    byAgent: (name: string) => `Closed: you answered in «${name}»'s chat`,
    work: "The work no longer waits on it",
    back: (q: string) => `A question is back: «${q}»`,
    showFull: (size: string) => `Show full command (${size})`,
    hideFull: "Hide",
    copy: "Copy",
    copied: "Copied",
    cwd: "Folder:",
    reason: "Reason:",
    size: (chars: string, lines: number) => `${chars} chars${lines > 1 ? ` · ${lines} lines` : ""}`,
    loading: "Loading the full command…",
    expired: "The full text is no longer kept; showing the start.",
    whatLabel: "What it does:",
    whyLabel: "Why your approval is needed:",
    summarizing: "Summarizing command…",
    summaryFailed: "Summary unavailable — inspect the command before allowing.",
    summaryPartial: (lines: string) =>
      `Summary covers part of the command (${lines} lines total); inspect the full command before allowing.`,
    detectedRisk: (risks: string) => `Detected: ${risks}`,
    showCommand: (size: string) => `Show command (${size})`,
    bans: {
      people: "a message to a person or a payment",
      publish: "a publication",
      destroy: "deleting the user's data",
    },
  },
  foldTag: { ask: "asks", answer: "answer", result: "result" },
  readingResult: "the agent is reading the result…",
  /** AGT-564: work for another agent's request that ended with no result. */
  ended: {
    stopped: (title: string) => `The work «${title}» was stopped, no result`,
    byUser: (title: string) => `You stopped the work «${title}»`,
    closed: (title: string) => `The work «${title}» was closed without a result`,
    short: "stopped",
    failed: "failed",
  },
  workingOn: (title: string) => `Working on ${title}`,
  waitingToStart: (title: string) => `Waiting to start: ${title}`,
  login: "Sign in from BB Settings, then retry your message.",
  signIn: "Sign in again",
  retry: "Retry",
  quiet: "nothing to report",
  requestReturned: "Request returned",
  /** AGT-556: the agent's own note; a request that points at its card comment. */
  note: "note",
  routine: "Routine",
  head: {
    you: "Waits for you",
    work: "Working",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
    why: "In BB's list because",
    /** What an approval asks, never its raw command. */
    allow: {
      command: "allow a command",
      file_change: "allow file changes",
      plan: "approve the plan",
      tool_use: "allow a tool",
      permissions: "give access",
    },
  },
  cardRequest: "request",
  cardResult: {
    ok: "Done",
    info: "Response received",
    blocked: "Work blocked",
    changes: "Changes needed",
    question: "Question received",
  },
  from: (name: string) => `from ${name}`,
  workers: "Workers",
  original: "Original",
  technicalDetails: "Technical details",
};
