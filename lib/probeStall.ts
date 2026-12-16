// AGT-568 (D-136): a probe's batch whose run cannot start. The retry pauses,
// the reasons in plain words and the line the user reads. Pure: no I/O; the
// state lives on the probe (lib/probes.ts), so an edit or a restart keeps it.
import { z } from "zod";
import type { StartCause } from "./types.ts";

const MINUTE = 60_000;

/** Minutes between tries of one batch: the last one repeats. */
export const START_RETRY_MIN = [1, 5, 15] as const;
export const STALL_LINE_MS = 10 * MINUTE;
export const STALL_PUSH_MS = 30 * MINUTE;
export const STALL_REMIND_MS = 24 * 60 * MINUTE;

const isoZ = z.string().refine((value) => Number.isFinite(Date.parse(value)), "not a date");

export const START_CAUSES = [
  "limit",
  "account",
  "plan",
  "refused",
  "lost",
  "setup",
  "unconfirmed",
] as const satisfies readonly StartCause[];

export const stallZ = z.object({
  since: isoZ,
  tries: z.number().int().min(0),
  cause: z.enum(START_CAUSES),
  nextAt: isoZ,
  counted: z.literal(true).optional(),
  lineAt: isoZ.optional(),
  pushed: z.literal(true).optional(),
});

export interface ProbeStall {
  /** The first try that did not start. */
  since: string;
  tries: number;
  cause: StartCause;
  /** The next try; a poke goes ahead of it. */
  nextAt: string;
  /** It already added its one failure to the routine's «three in a row». */
  counted?: true;
  /** The last chat line about it (the first one, then a reminder a day). */
  lineAt?: string;
  pushed?: true;
}

/** When the batch is tried again after try number `tries`, made at `at`. */
export function nextStartAt(tries: number, at: number): number {
  const i = Math.min(Math.max(tries, 1), START_RETRY_MIN.length) - 1;
  return at + (START_RETRY_MIN[i] ?? 15) * MINUTE;
}

type Words = Record<StartCause, string>;
const EN: Words = {
  limit: "the model is at its usage limit",
  account: "no model account is available; if your sign-in expired, sign in again",
  plan: "its workplace could not be prepared",
  refused: "BB refused to start it",
  lost: "BB did not confirm the start",
  setup: "its preparation failed",
  unconfirmed: "it is unclear whether an earlier run of these messages started",
};
const RU: Words = {
  limit: "лимит модели исчерпан",
  account: "нет доступного аккаунта модели; если вход истёк, войдите снова",
  plan: "не удалось подготовить рабочее место",
  refused: "BB отклонил запуск",
  lost: "BB не подтвердил запуск",
  setup: "не удалась подготовка запуска",
  unconfirmed: "неясно, начался ли прежний запуск по этим сообщениям",
};
const ES: Words = {
  limit: "el modelo ha llegado a su límite de uso",
  account:
    "no hay ninguna cuenta de modelo disponible; si la sesión ha caducado, vuelve a iniciarla",
  plan: "no se pudo preparar su espacio de trabajo",
  refused: "BB rechazó el inicio",
  lost: "BB no confirmó el inicio",
  setup: "falló su preparación",
  unconfirmed: "no está claro si una ejecución anterior de estos mensajes llegó a empezar",
};

export const stallWords = (cause: StartCause): string => EN[cause];

/** The chat line and the push, in the chat's language (D-136). No names or message text. */
export function stallText(
  language: string,
  x: { title: string; since: string; cause: StartCause; waiting: number; reminder: boolean },
): string {
  if (language === "Russian")
    return `Рутина «${x.title}» ${x.reminder ? "всё ещё " : ""}не может начать работу с ${x.since}: ${RU[x.cause]}. Ждут сообщений: ${x.waiting}. Повторяю сам, ничего не потеряно.`;
  if (language === "Spanish")
    return `La rutina «${x.title}» ${x.reminder ? "sigue sin poder" : "no puede"} empezar desde ${x.since}: ${ES[x.cause]}. Mensajes en espera: ${x.waiting}. Lo reintento automáticamente; no se ha perdido nada.`;
  return `The routine «${x.title}» ${x.reminder ? "still cannot" : "cannot"} start since ${x.since}: ${EN[x.cause]}. Messages waiting: ${x.waiting}. It is retried automatically; nothing is lost.`;
}
