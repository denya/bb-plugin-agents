export const CARD_KEY = /^[A-Z][A-Z0-9]{0,15}-\d{1,7}$/;

/** A plain card key (`AGT-295`), upper-cased, or null. */
export function cardKey(raw: string | undefined | null): string | null {
  const key = (raw ?? "").trim().toUpperCase();
  return CARD_KEY.test(key) ? key : null;
}
