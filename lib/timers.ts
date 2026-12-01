/**
 * Every timer of one Runtime in one place (B-159): keyed timers replace each
 * other, anonymous ones are tracked too, and dispose clears them all, so an
 * old instance or a finished test leaves nothing armed.
 */
type Handle = ReturnType<typeof setTimeout>;

export class Timers {
  private keyed = new Map<string, Handle>();
  private loose = new Set<Handle>();
  private closed = false;

  private static id(group: string, key: string): string {
    return `${group}\u0000${key}`;
  }

  /** (Re)arms the timer `group`/`key`; an earlier one of the same key is cleared. */
  set(group: string, key: string, ms: number, run: () => void): void {
    if (this.closed) return;
    const id = Timers.id(group, key);
    const old = this.keyed.get(id);
    if (old) clearTimeout(old);
    const t = setTimeout(() => {
      if (this.keyed.get(id) !== t) return;
      this.keyed.delete(id);
      run();
    }, ms);
    this.keyed.set(id, t);
  }

  /** A one-off timer that dispose still clears. */
  after(ms: number, run: () => void): void {
    if (this.closed) return;
    const t = setTimeout(() => {
      this.loose.delete(t);
      run();
    }, ms);
    this.loose.add(t);
  }

  clear(group: string, key: string): boolean {
    const id = Timers.id(group, key);
    const t = this.keyed.get(id);
    if (!t) return false;
    clearTimeout(t);
    this.keyed.delete(id);
    return true;
  }

  has(group: string, key: string): boolean {
    return this.keyed.has(Timers.id(group, key));
  }

  /** Armed timers: of one group, or all of them (keyed and one-off). */
  count(group?: string): number {
    if (group === undefined) return this.keyed.size + this.loose.size;
    const prefix = `${group}\u0000`;
    let n = 0;
    for (const id of this.keyed.keys()) if (id.startsWith(prefix)) n += 1;
    return n;
  }

  /** Clears every timer; `close` also refuses new ones (a disposed runtime). */
  clearAll(close = false): void {
    for (const t of this.keyed.values()) clearTimeout(t);
    for (const t of this.loose) clearTimeout(t);
    this.keyed.clear();
    this.loose.clear();
    if (close) this.closed = true;
  }
}
