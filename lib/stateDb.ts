// The shared state file: one SQLite row with one JSON body. This module opens it and owns the
// transaction. It knows the quota fields only; the rest of the body passes through untouched.
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sha256 } from "./ids.ts";

export type Quota = {
  account: string;
  source: string;
  observed: number;
  until: number;
  blocked: boolean;
  accountBlocked: boolean;
  windows: string[];
};
export type State = {
  auth?: Record<string, number>;
  claims: Record<string, string>;
  book: Record<string, { until: number; observed: number; source: string }>;
  cache: Record<string, Quota>;
  refresh: Record<string, number>;
};
export const keyFor = (...parts: string[]) => sha256(JSON.stringify(parts));

let fileOf: ((root: string) => string) | null = null;
/** Says where the file is. Its owner calls this once, when it loads. */
export function useStateFile(resolve: (root: string) => string) {
  fileOf = resolve;
}

// No SDK call or model execution under a database transaction. A crashed
// process loses the lease, never the persisted creation/send intent.
export function transaction<T, S extends State = State>(root: string, fn: (state: S) => T) {
  if (!fileOf) throw new Error("The state file has no registered location");
  const path = fileOf(root);
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(
      "PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, body TEXT NOT NULL); BEGIN IMMEDIATE",
    );
    const row = db.prepare("SELECT body FROM journal WHERE id=1").get();
    // A new body holds every field its other readers, older versions too, expect to find.
    const state: S = row
      ? JSON.parse(String(row.body))
      : { cases: {}, claims: {}, book: {}, cache: {}, refresh: {}, roots: {} };
    const result = fn(state);
    const body = JSON.stringify(state);
    if (row?.body !== body) db.prepare("INSERT OR REPLACE INTO journal VALUES (1,?)").run(body);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
