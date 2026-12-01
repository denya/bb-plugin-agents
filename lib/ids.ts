import { createHash, randomBytes } from "node:crypto";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomAlnum(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += ALNUM[(bytes[i] ?? 0) % ALNUM.length];
  return out;
}

/** One-use spawn ticket, 32 hex characters. */
export const newTicket = (): string => randomBytes(16).toString("hex");
/** Task reference `t_` + six characters. */
export const newTaskRef = (): string => `t_${randomAlnum(6)}`;
/** Client key `ck_` + sixteen characters. */
export const newClientKey = (): string => `ck_${randomAlnum(16)}`;
/** Routine id `rt_` + eight characters. */
export const newRoutineId = (): string => `rt_${randomAlnum(8)}`;
/** Routine run id `rr_` + eight characters. */
export const newRunId = (): string => `rr_${randomAlnum(8)}`;
/** Attachment handle. */
export const newAttachmentHandle = (): string => `att_${randomAlnum(6)}`;

export { chatId, chatNum } from "./chatNum.ts";

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Slug from a display name: lowercase ascii, digits and dashes. */
export function slugify(name: string): string {
  const translit: Record<string, string> = {
    а: "a",
    б: "b",
    в: "v",
    г: "g",
    д: "d",
    е: "e",
    ё: "e",
    ж: "zh",
    з: "z",
    и: "i",
    й: "y",
    к: "k",
    л: "l",
    м: "m",
    н: "n",
    о: "o",
    п: "p",
    р: "r",
    с: "s",
    т: "t",
    у: "u",
    ф: "f",
    х: "h",
    ц: "c",
    ч: "ch",
    ш: "sh",
    щ: "sch",
    ъ: "",
    ы: "y",
    ь: "",
    э: "e",
    ю: "yu",
    я: "ya",
  };
  const lowered = name
    .toLowerCase()
    .split("")
    .map((ch) => translit[ch] ?? ch)
    .join("")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
  const slug = lowered
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "agent";
}

/** L19: the task ref of a wake key ("wake:t_xxxxxx:rev…"), in one place. */
export const wakeRefOf = (key: string | null | undefined): string | undefined =>
  /^wake:(t_[a-z0-9]{6}):/.exec(key ?? "")?.[1];
