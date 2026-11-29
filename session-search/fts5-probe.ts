import { DatabaseSync } from "node:sqlite";

/** Check whether the SQLite build that ships with this Node runtime has FTS5 compiled in. */
let cached: boolean | null = null;

export function assertFts5Available(): void {
  if (cached === true) return;
  if (cached === false) throw new Error(fts5ErrorMessage());
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE _fts5_probe USING fts5(x)");
    cached = true;
  } catch {
    cached = false;
    throw new Error(fts5ErrorMessage());
  } finally {
    try {
      db.close();
    } catch {
      // noop
    }
  }
}

function fts5ErrorMessage(): string {
  return (
    "SQLite FTS5 is not available in this Node runtime. " +
    "pi-session-search requires Node 22.19+ or 24+. " +
    `Current: Node ${process.versions.node}. Upgrade Node and restart pi.`
  );
}

export function _resetFts5ProbeCache(): void {
  cached = null;
}
