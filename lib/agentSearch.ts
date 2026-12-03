// B-211 (AGT-190): the Cmd+K agent switcher's list. Pure, shared by the
// overlay and its tests. Design: architect ensemble 01.12, verdict base D
// (~/.bb/thread-storage/architect-ensembles/cmdk-agents/verdict.md).

/** The fields of an agent the switcher reads (a subset of AgentSummary). */
export interface SwitchAgent {
  slug: string;
  name: string;
  archived: boolean;
  lastAt: string | null;
  needsYou: number;
  hasFrontDesk: boolean;
}

/** Which match put a row where it is: lower ranks first. */
function tier(a: SwitchAgent, q: string): number {
  const name = a.name.toLowerCase();
  if (name.startsWith(q)) return 0;
  if (name.split(/[\s\-_.·/]+/u).some((w) => w.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  if (a.slug.toLowerCase().includes(q)) return 3;
  return -1;
}

const stamp = (s: string | null) => (s ? Date.parse(s) || 0 : 0);

/**
 * The rows for `query`: an empty query lists live agents, most recently
 * active first, without the one in view. A query matches name and slug:
 * name prefix, then a word of the name, then anywhere in the name, then the
 * slug; no fuzzy matching. Archived agents only for a query, after all live
 * ones. Ties: most recent first, then by name.
 */
export function rankAgents(
  agents: readonly SwitchAgent[],
  query: string,
  current: string | null = null,
): SwitchAgent[] {
  const q = query.trim().toLowerCase();
  const byRecent = (a: SwitchAgent, b: SwitchAgent) =>
    stamp(b.lastAt) - stamp(a.lastAt) || a.name.localeCompare(b.name);
  if (!q) return agents.filter((a) => !a.archived && a.slug !== current).sort(byRecent);
  return agents
    .map((a) => ({ a, t: tier(a, q) }))
    .filter((x) => x.t >= 0)
    .sort((x, y) => Number(x.a.archived) - Number(y.a.archived) || x.t - y.t || byRecent(x.a, y.a))
    .map((x) => x.a);
}

/** The window event every way in (key, button, palette) sends to the overlay. */
export const SWITCHER_EVENT = "agents:switcher-toggle";

/** The marker on the plugin's own surfaces; the Cmd+K intercept acts only inside them. */
export const PANEL_MARK = "data-agents-panel";

/** Set on <html> when the user remapped thread search or the switcher: the intercept steps aside. */
export const STEP_ASIDE_MARK = "data-agents-cmdk-off";

export interface KeyLike {
  code: string;
  key?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
}

/** Cmd+K on a Mac, Ctrl+K elsewhere, by key position (any layout); no other modifier, no repeat. */
export function isSwitcherKey(e: KeyLike, mac: boolean): boolean {
  if (e.code !== "KeyK" || e.repeat || e.isComposing || e.altKey || e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** What the modal test reads of an element (a DOM Element in the app, a fake in tests). */
export interface ModalLike {
  getAttribute(name: string): string | null;
  closest(selector: string): unknown;
  getClientRects(): { length: number };
}

/**
 * AGT-190: an app dialog that is really open. BB keeps its
 * mobile sheets mounted below 768 px while closed (aria-modal="true",
 * data-state="closed", inside an aria-hidden ancestor); those must not keep
 * Cmd+K from the Agents panel. Skipped: ours, closed, hidden by an ancestor
 * (aria-hidden, inert, hidden), not on screen, invisible by style.
 */
export function openForeignModal(
  d: ModalLike,
  style?: { visibility?: string; display?: string; opacity?: string } | null,
): boolean {
  if (d.closest(`[${PANEL_MARK}]`)) return false;
  if (d.getAttribute("data-state") === "closed") return false;
  if (d.getAttribute("aria-hidden") === "true") return false;
  if (d.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
  if (d.getClientRects().length === 0) return false;
  if (style && (style.visibility === "hidden" || style.display === "none" || style.opacity === "0"))
    return false;
  return true;
}

/** Set on <html> when the user remapped BB's `app.back`: the Escape guard steps aside (AGT-327). */
export const BACK_ASIDE_MARK = "data-agents-back-off";

/**
 * AGT-327: BB surfaces other than the Agents page. With the focus in one of
 * them, Cmd+K and Escape stay BB's: a thread, its composer, a terminal, a
 * browser pane.
 */
export const FOREIGN_SURFACE =
  "[data-thread-window], [data-app-composer], [data-app-terminal], [data-app-browser]";

/** What the focus test reads of the focused element (a DOM Element in the app, a fake in tests). */
export interface FocusLike {
  tagName: string;
  isContentEditable?: boolean;
  getAttribute(name: string): string | null;
  closest(selector: string): unknown;
}

/** A text field, an editor or anything that takes typing: its keys are its own. */
export function isEditable(f: FocusLike): boolean {
  const tag = f.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (f.isContentEditable || f.getAttribute("role") === "textbox") return true;
  return !!f.closest('[contenteditable="true"], .cm-editor, .monaco-editor');
}

/**
 * AGT-327: the focus (outside the Agents panel) sits in another BB surface:
 * an editable element, a thread, terminal or browser pane, or a split pane
 * that does not hold the Agents page. Body and BB's left sidebar are not
 * foreign: that is where a click on chat text or the sidebar leaves it.
 */
export function focusInForeignSurface(f: FocusLike | null, inOtherPane: boolean): boolean {
  if (!f) return false;
  const tag = f.tagName.toUpperCase();
  if (tag === "BODY" || tag === "HTML") return false;
  return inOtherPane || isEditable(f) || !!f.closest(FOREIGN_SURFACE);
}

/**
 * AGT-327: the Agents page owns Cmd+K and Escape when the focus is in its
 * panel, or when the page is in view and the focus is not in another BB
 * surface. Any doubt (a foreign modal, the user's own bindings) steps aside.
 */
export function ownsKey(s: {
  focusInPanel: boolean;
  agentsPageVisible: boolean;
  focusInForeignSurface: boolean;
  foreignModal: boolean;
  stepAside: boolean;
}): boolean {
  if (s.stepAside || s.foreignModal) return false;
  return s.focusInPanel || (s.agentsPageVisible && !s.focusInForeignSurface);
}

/**
 * AGT-327: a plain Escape nobody on the Agents page handled. BB core would
 * take it as `app.back` and leave Agents (to the Tasks list, say); the guard
 * cancels it so it does nothing, as the composer already does (AGT-122).
 */
export function isLooseEscape(e: KeyLike & { defaultPrevented: boolean }): boolean {
  if (e.key !== "Escape" || e.repeat || e.isComposing || e.defaultPrevented) return false;
  return !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}
