// AGT-606: the answers of `bb agents independent-check`, in one table of the delivery
// database. Other tables of that file belong to other modules and are not touched here.

import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";

export type StoredCheck = {
  /** `provider/model` that gave the answer. */
  executor: string;
  state: "complete" | "insufficient";
  result: string;
  missing: string[];
};

const SCHEMA = `CREATE TABLE IF NOT EXISTS checks (
  slug TEXT NOT NULL, input_hash TEXT NOT NULL, executor TEXT NOT NULL, state TEXT NOT NULL,
  result TEXT, missing TEXT, at INTEGER NOT NULL, PRIMARY KEY (slug, input_hash, executor)
);`;

function transact<T>(root: string, fn: (db: DatabaseSync) => T): T {
  const path = join(root, "delivery.sqlite");
  // Made private before SQLite writes the first page.
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; BEGIN IMMEDIATE;");
    db.exec(SCHEMA);
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    // Closing rolls back what was not committed.
    db.close();
  }
}

/** What this agent holds for this input, newest first. Who may use it is the caller's rule. */
export function storedChecks(store: Store, slug: string, inputHash: string): StoredCheck[] {
  return transact(store.root, (db) =>
    db
      .prepare(
        "SELECT executor, state, result, missing FROM checks WHERE slug=? AND input_hash=? ORDER BY at DESC, executor",
      )
      .all(slug, inputHash)
      .map((r) => ({
        executor: String(r.executor),
        state: r.state as StoredCheck["state"],
        result: String(r.result ?? ""),
        missing: JSON.parse(String(r.missing ?? "[]")),
      })),
  );
}

/** Refused for a copy of the plugin that no longer owns the folder. */
export function keepCheck(store: Store, slug: string, inputHash: string, c: StoredCheck): void {
  transact(store.root, (db) => {
    store.assertWriter();
    db.prepare("INSERT OR REPLACE INTO checks VALUES (?,?,?,?,?,?,?)").run(
      slug,
      inputHash,
      c.executor,
      c.state,
      c.result,
      JSON.stringify(c.missing),
      Date.now(),
    );
  });
}
