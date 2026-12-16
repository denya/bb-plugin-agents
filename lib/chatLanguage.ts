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

const CHAT_LABELS = {
  Russian: {
    choice: {
      approval: {
        asks: (what: string) => `Нужно ваше разрешение: ${what}`,
        allow: "Разрешить",
        deny: "Не разрешать",
        allowed: "разрешено",
        denied: "не разрешено",
        dismissed: "закрыто без ответа",
        closed: "больше не нужно",
        subject: {
          command: "команда",
          file_change: "изменение файлов",
          plan: "план",
          tool_use: "инструмент",
          permissions: "доступ",
        },
      },
      action: "Действие:",
      other: "Другой ответ…",
      chosen: (label: string) => `Вы выбрали: «${label}»`,
      text: "Отвечено в чате",
      closed: "Больше не нужно",
      taken: "На этот вопрос уже ответили",
      placeholder: "Ваш ответ…",
      send: "Ответить",
      answered: (text: string) => `Ответ: «${text}»`,
      dismiss: "Не отвечать",
      later: "Позже",
      reply: "Ответить в чате",
      laterUntil: (time: string) => `Отложено до ${time}`,
      dismissed: "Закрыт без ответа",
      byAgent: (name: string) => `Закрыт: вы ответили в чате «${name}»`,
      work: "Работа больше не ждёт ответа",
      back: (q: string) => `Вопрос вернулся: «${q}»`,
      showFull: (size: string) => `Показать полную команду (${size})`,
      hideFull: "Свернуть",
      copy: "Копировать",
      copied: "Скопировано",
      cwd: "Папка:",
      reason: "Причина:",
      size: (chars: string, lines: number) =>
        `${chars} симв.${lines > 1 ? ` · ${lines} ${lines % 10 === 1 && lines % 100 !== 11 ? "строка" : lines % 10 >= 2 && lines % 10 <= 4 && (lines % 100 < 12 || lines % 100 > 14) ? "строки" : "строк"}` : ""}`,
      loading: "Загружаю полную команду…",
      expired: "Полный текст больше не хранится; показано начало.",
    },
    foldTag: { ask: "просит", answer: "ответ", result: "результат" },
    /** AGT-556 (D8): another agent's result the agent has not answered yet. */
    readingResult: "агент читает результат…",
    /** AGT-564: work for another agent's request that ended with no result. */
    ended: {
      stopped: (title: string) => `Работа «${title}» остановлена, результата нет`,
      byUser: (title: string) => `Вы остановили работу «${title}»`,
      closed: (title: string) => `Работа «${title}» закрыта без результата`,
      short: "остановлена",
      failed: "сбой",
    },
    workingOn: (title: string) => `Работаю над ${title}`,
    login: "Войдите в аккаунт в настройках BB, затем повторите отправку.",
    signIn: "Войти снова",
    retry: "Повторить",
    quiet: "Нечего сообщить",
    requestReturned: "Запрос возвращён",
    /** AGT-556: the agent's own note; a request that points at its card comment. */
    note: "заметка",
    routine: "Рутина",
    /** AGT-557: the header of a work thread. */
    head: {
      you: "Ждёт вас",
      work: "В работе",
      done: "Готово",
      failed: "Не получилось",
      stopped: "Остановлено",
      why: "В списке BB, потому что",
      /** What an approval asks, never its raw command. */
      allow: {
        command: "разрешить команду",
        file_change: "разрешить изменение файлов",
        plan: "одобрить план",
        tool_use: "разрешить инструмент",
        permissions: "дать доступ",
      },
    },
    cardRequest: "запрос",
    cardResult: {
      ok: "Готово",
      info: "Есть ответ",
      blocked: "Работа заблокирована",
      changes: "Нужны правки",
      question: "Есть вопрос",
    },
    from: (name: string) => `от ${name}`,
    workers: "Исполнители",
    original: "Оригинал",
    technicalDetails: "Детали проверки",
  },
  Spanish: {
    choice: {
      approval: {
        asks: (what: string) => `Hace falta tu permiso: ${what}`,
        allow: "Permitir",
        deny: "No permitir",
        allowed: "permitido",
        denied: "no permitido",
        dismissed: "cerrado sin respuesta",
        closed: "ya no hace falta",
        subject: {
          command: "comando",
          file_change: "cambio de archivos",
          plan: "plan",
          tool_use: "herramienta",
          permissions: "acceso",
        },
      },
      action: "Acción:",
      other: "Otra respuesta…",
      chosen: (label: string) => `Elegiste: «${label}»`,
      text: "Respondido en el chat",
      closed: "Ya no hace falta",
      taken: "Esta pregunta ya tiene respuesta",
      placeholder: "Tu respuesta…",
      send: "Responder",
      answered: (text: string) => `Respuesta: «${text}»`,
      dismiss: "No responder",
      later: "Más tarde",
      reply: "Responder en el chat",
      laterUntil: (time: string) => `Pospuesto hasta las ${time}`,
      dismissed: "Cerrada sin respuesta",
      byAgent: (name: string) => `Cerrada: respondiste en el chat de «${name}»`,
      work: "El trabajo ya no espera respuesta",
      back: (q: string) => `La pregunta ha vuelto: «${q}»`,
      showFull: (size: string) => `Mostrar el comando completo (${size})`,
      hideFull: "Ocultar",
      copy: "Copiar",
      copied: "Copiado",
      cwd: "Carpeta:",
      reason: "Motivo:",
      size: (chars: string, lines: number) =>
        `${chars} caracteres${lines > 1 ? ` · ${lines} líneas` : ""}`,
      loading: "Cargando el comando completo…",
      expired: "El texto completo ya no se guarda; se muestra el inicio.",
    },
    foldTag: { ask: "pide", answer: "respuesta", result: "resultado" },
    readingResult: "el agente está leyendo el resultado…",
    /** AGT-564: work for another agent's request that ended with no result. */
    ended: {
      stopped: (title: string) => `El trabajo «${title}» se detuvo sin resultado`,
      byUser: (title: string) => `Detuviste el trabajo «${title}»`,
      closed: (title: string) => `El trabajo «${title}» se cerró sin resultado`,
      short: "detenido",
      failed: "fallo",
    },
    workingOn: (title: string) => `Trabajando en ${title}`,
    login: "Inicia sesión en los ajustes de BB y vuelve a enviar el mensaje.",
    signIn: "Volver a iniciar sesión",
    retry: "Reintentar",
    quiet: "Nada que comunicar",
    requestReturned: "Solicitud devuelta",
    /** AGT-556: the agent's own note; a request that points at its card comment. */
    note: "nota",
    routine: "Rutina",
    head: {
      you: "Te espera",
      work: "En curso",
      done: "Hecho",
      failed: "No ha salido",
      stopped: "Detenido",
      why: "En la lista de BB porque",
      /** What an approval asks, never its raw command. */
      allow: {
        command: "permitir un comando",
        file_change: "permitir cambios en archivos",
        plan: "aprobar el plan",
        tool_use: "permitir una herramienta",
        permissions: "dar acceso",
      },
    },
    cardRequest: "solicitud",
    cardResult: {
      ok: "Listo",
      info: "Hay una respuesta",
      blocked: "Trabajo bloqueado",
      changes: "Se necesitan cambios",
      question: "Hay una pregunta",
    },
    from: (name: string) => `de ${name}`,
    workers: "Ejecutores",
    original: "Original",
    technicalDetails: "Detalles técnicos",
  },
  English: {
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
      size: (chars: string, lines: number) =>
        `${chars} chars${lines > 1 ? ` · ${lines} lines` : ""}`,
      loading: "Loading the full command…",
      expired: "The full text is no longer kept; showing the start.",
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
  },
};

export function chatLabels(language: string) {
  return CHAT_LABELS[language === "Russian" || language === "Spanish" ? language : "English"];
}
