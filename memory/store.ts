import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { assertLocalFilesystemSync, secureDatabasePermissionsSync } from "./storage.ts";

export const CURRENT_SCHEMA_VERSION = 2;
export const PENDING_EXPIRY_DAYS = 14;

function assertSupportedSchema(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (row.user_version > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Database schema ${row.user_version} is newer than supported schema ` +
        `${CURRENT_SCHEMA_VERSION}. Use matching or newer Pi code.`,
    );
  }
}

export function preflightSchemaCompatibility(path: string): void {
  assertLocalFilesystemSync(path);
  if (!existsSync(path)) return;

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assertSupportedSchema(db);
  } finally {
    db.close();
  }
}

export type ReviewStatus = "pending" | "accepted" | "rejected";

export type SemanticEntry = {
  key: string;
  value: string;
  confidence: number;
  source: string;
  status: ReviewStatus;
  created_at: string;
  updated_at: string;
};

export type LessonEntry = {
  id: string;
  rule: string;
  category: string;
  source: string;
  negative: boolean;
  status: ReviewStatus;
  project: string | null;
  created_at: string;
  updated_at: string;
};

export type TriageProposal =
  | { action: "reject"; item: string }
  | { action: "merge"; source: string; target: string; mergedText: string };

export type MemoryEvent = {
  id: number;
  event_type: string;
  memory_type: string;
  memory_key: string;
  details: string;
  created_at: string;
};

/** SQLite-backed adapted store based on samfoy/pi-memory's MemoryStore. */
export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly hasFTS5: boolean;
  private closed = false;

  constructor(path: string) {
    assertLocalFilesystemSync(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    assertLocalFilesystemSync(path);
    secureDatabasePermissionsSync(path);
    preflightSchemaCompatibility(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA foreign_keys = ON");
      this.migrate();
      this.db.exec("PRAGMA journal_mode = WAL");
      secureDatabasePermissionsSync(path);
      this.hasFTS5 = this.createSearchIndexes();
      secureDatabasePermissionsSync(path);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      assertSupportedSchema(this.db);
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS semantic (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.8,
        source TEXT NOT NULL DEFAULT 'consolidation',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS lessons (
        id TEXT PRIMARY KEY,
        rule TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL DEFAULT 'consolidation',
        negative INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        project TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'
      );
      CREATE TABLE IF NOT EXISTS memory_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        memory_key TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
      this.addColumn("semantic", "confidence", "REAL NOT NULL DEFAULT 0.8");
      this.addColumn("semantic", "source", "TEXT NOT NULL DEFAULT 'consolidation'");
      this.addColumn("semantic", "status", "TEXT NOT NULL DEFAULT 'pending'");
      this.addColumn("semantic", "updated_at", "TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'");
      this.addColumn("lessons", "source", "TEXT NOT NULL DEFAULT 'consolidation'");
      this.addColumn("lessons", "status", "TEXT NOT NULL DEFAULT 'pending'");
      this.addColumn("lessons", "is_deleted", "INTEGER NOT NULL DEFAULT 0");
      this.addColumn("lessons", "project", "TEXT");
      this.addColumn("lessons", "updated_at", "TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'");
      this.db
        .prepare(
          `INSERT OR IGNORE INTO memory_meta (key, value)
           VALUES ('triage_rollout_at', datetime('now'))`,
        )
        .run();
      this.db.exec(
        "UPDATE lessons SET updated_at = created_at WHERE updated_at = '1970-01-01 00:00:00'",
      );
      this.db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((entry) => entry.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private createSearchIndexes(): boolean {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS semantic_fts
          USING fts5(key, value, content='semantic', content_rowid='rowid');
        CREATE TRIGGER IF NOT EXISTS semantic_ai AFTER INSERT ON semantic BEGIN
          INSERT INTO semantic_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
        END;
        CREATE TRIGGER IF NOT EXISTS semantic_ad AFTER DELETE ON semantic BEGIN
          INSERT INTO semantic_fts(semantic_fts, rowid, key, value)
            VALUES ('delete', old.rowid, old.key, old.value);
        END;
        CREATE TRIGGER IF NOT EXISTS semantic_au AFTER UPDATE ON semantic BEGIN
          INSERT INTO semantic_fts(semantic_fts, rowid, key, value)
            VALUES ('delete', old.rowid, old.key, old.value);
          INSERT INTO semantic_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
        END;
        CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts
          USING fts5(rule, category, content='lessons', content_rowid='rowid');
        CREATE TRIGGER IF NOT EXISTS lessons_ai AFTER INSERT ON lessons BEGIN
          INSERT INTO lessons_fts(rowid, rule, category)
            VALUES (new.rowid, new.rule, new.category);
        END;
        CREATE TRIGGER IF NOT EXISTS lessons_ad AFTER DELETE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid, rule, category)
            VALUES ('delete', old.rowid, old.rule, old.category);
        END;
        CREATE TRIGGER IF NOT EXISTS lessons_au AFTER UPDATE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid, rule, category)
            VALUES ('delete', old.rowid, old.rule, old.category);
          INSERT INTO lessons_fts(rowid, rule, category)
            VALUES (new.rowid, new.rule, new.category);
        END;
        INSERT INTO semantic_fts(semantic_fts) VALUES ('rebuild');
        INSERT INTO lessons_fts(lessons_fts) VALUES ('rebuild');
      `);
      return true;
    } catch {
      return false;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Memory database is closed");
  }

  private transaction<T>(operation: () => T): T {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private logEvent(event: string, kind: string, key: string, details = ""): void {
    this.db
      .prepare(
        "INSERT INTO events (event_type, memory_type, memory_key, details) VALUES (?, ?, ?, ?)",
      )
      .run(event, kind, key, details);
  }

  addSemantic(key: string, value: string, confidence = 0.8, source = "consolidation"): void {
    const normalized = key.toLowerCase();
    this.transaction(() => {
      const existing = this.getSemantic(normalized);
      if (existing && existing.confidence > confidence) return;
      if (existing && existing.value === value) return;
      this.db
        .prepare(`
        INSERT INTO semantic (key, value, confidence, source, status, updated_at)
        VALUES (?, ?, ?, ?, 'pending', datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value,
          confidence = excluded.confidence, source = excluded.source,
          status = 'pending', updated_at = datetime('now')
      `)
        .run(normalized, value, confidence, source);
      this.logEvent(existing ? "update" : "create", "semantic", normalized);
    });
  }

  getSemantic(key: string): SemanticEntry | undefined {
    this.assertOpen();
    return this.db.prepare("SELECT * FROM semantic WHERE key = ?").get(key.toLowerCase()) as
      | SemanticEntry
      | undefined;
  }

  editSemantic(key: string, value: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(`
        UPDATE semantic SET value = ?, status = 'pending', updated_at = datetime('now')
        WHERE key = ?
      `)
        .run(value, key.toLowerCase());
      if (result.changes > 0) this.logEvent("edit", "semantic", key.toLowerCase());
      return result.changes > 0;
    });
  }

  rejectPendingFact(key: string, expectedValue: string, expectedUpdatedAt: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE semantic SET status = 'rejected' WHERE key = ? AND value = ?
           AND status = 'pending' AND updated_at = ?`,
        )
        .run(key.toLowerCase(), expectedValue, expectedUpdatedAt);
      if (result.changes > 0) this.logEvent("rejected", "semantic", key.toLowerCase());
      return result.changes > 0;
    });
  }

  rejectPendingLesson(expected: LessonEntry): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE lessons SET status = 'rejected' WHERE id = ? AND rule = ? AND category = ?
           AND project IS ? AND negative = ? AND status = 'pending' AND is_deleted = 0
           AND updated_at = ?`,
        )
        .run(
          expected.id,
          expected.rule,
          expected.category,
          expected.project,
          Number(expected.negative),
          expected.updated_at,
        );
      if (result.changes > 0) this.logEvent("rejected", "lesson", expected.id);
      return result.changes > 0;
    });
  }

  mergePendingFact(
    targetKey: string,
    expectedValue: string,
    expectedUpdatedAt: string,
    mergedValue: string,
  ): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE semantic SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
           AND status = 'pending' AND updated_at = ?`,
        )
        .run(mergedValue, targetKey.toLowerCase(), expectedValue, expectedUpdatedAt);
      if (result.changes > 0) this.logEvent("merge", "semantic", targetKey.toLowerCase());
      return result.changes > 0;
    });
  }

  mergePendingLesson(expected: LessonEntry, mergedRule: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE lessons SET rule = ?, updated_at = datetime('now') WHERE id = ? AND rule = ?
           AND category = ? AND project IS ? AND negative = ? AND status = 'pending'
           AND is_deleted = 0 AND updated_at = ?`,
        )
        .run(
          mergedRule,
          expected.id,
          expected.rule,
          expected.category,
          expected.project,
          Number(expected.negative),
          expected.updated_at,
        );
      if (result.changes > 0) this.logEvent("merge", "lesson", expected.id);
      return result.changes > 0;
    });
  }

  setSemanticStatus(key: string, status: ReviewStatus, expectedValue?: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE semantic SET status = ? WHERE key = ?
            AND (? IS NULL OR (value = ? AND status = 'pending'))
        `)
        .run(status, key.toLowerCase(), expectedValue ?? null, expectedValue ?? null);
      if (result.changes > 0) this.logEvent(status, "semantic", key.toLowerCase());
      return result.changes > 0;
    });
  }

  listSemantic(status: ReviewStatus, limit = 100): SemanticEntry[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT * FROM semantic WHERE status = ? ORDER BY updated_at DESC LIMIT ?")
      .all(status, limit) as SemanticEntry[];
  }

  searchSemantic(query: string, limit = 10, status: ReviewStatus = "accepted"): SemanticEntry[] {
    this.assertOpen();
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    if (!this.hasFTS5) return this.searchSemanticFallback(terms, limit, status);
    const ftsQuery = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
    try {
      const rows = this.db
        .prepare(`
        SELECT s.* FROM semantic s JOIN semantic_fts fts ON s.rowid = fts.rowid
        WHERE semantic_fts MATCH ? AND s.status = ?
        ORDER BY bm25(semantic_fts) LIMIT ?
      `)
        .all(ftsQuery, status, limit) as SemanticEntry[];
      return rows.length > 0 ? rows : this.searchSemanticFallback(terms, limit, status);
    } catch {
      return this.searchSemanticFallback(terms, limit, status);
    }
  }

  searchAcceptedSemantic(query: string, limit = 10): SemanticEntry[] {
    return this.searchSemantic(query, limit, "accepted");
  }

  private searchSemanticFallback(
    terms: string[],
    limit: number,
    status: ReviewStatus,
  ): SemanticEntry[] {
    return this.listSemantic(status, 1000)
      .map((entry) => ({
        entry,
        score: terms.filter((term) =>
          `${entry.key} ${entry.value}`.toLowerCase().includes(term.toLowerCase()),
        ).length,
      }))
      .filter((match) => match.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map((match) => match.entry);
  }

  addLesson(
    rule: string,
    category = "general",
    negative = false,
    project?: string,
    source = "consolidation",
  ): { success: boolean; id?: string; reason?: string } {
    const trimmed = rule.trim();
    if (!trimmed || trimmed.length > 500) return { success: false, reason: "invalid rule" };
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          "SELECT id FROM lessons WHERE lower(trim(rule)) = lower(?) " +
            "AND status != 'rejected' AND is_deleted = 0",
        )
        .get(trimmed) as { id: string } | undefined;
      if (existing) return { success: false, id: existing.id, reason: "duplicate" };
      const rules = this.db
        .prepare("SELECT id, rule FROM lessons WHERE status != 'rejected' AND is_deleted = 0")
        .all() as Array<{ id: string; rule: string }>;
      const similar = rules.find((item) => jaccard(trimmed, item.rule) >= 0.7);
      if (similar) return { success: false, id: similar.id, reason: "similar" };
      const id = crypto.randomUUID();
      this.db
        .prepare(`
        INSERT INTO lessons (id, rule, category, source, negative, status, project, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, datetime('now'))
      `)
        .run(
          id,
          trimmed,
          category.trim().toLowerCase() || "general",
          source,
          Number(negative),
          project ?? null,
        );
      this.logEvent("create", "lesson", id, trimmed.slice(0, 100));
      return { success: true, id };
    });
  }

  listLessons(
    status: ReviewStatus,
    category?: string,
    project?: string,
    limit = 50,
  ): LessonEntry[] {
    this.assertOpen();
    const rows = this.db
      .prepare(`
      SELECT * FROM lessons WHERE status = ? AND is_deleted = 0
        AND (? IS NULL OR category = ?)
        AND (? IS NULL OR project = ? OR project IS NULL)
      ORDER BY created_at DESC LIMIT ?
    `)
      .all(
        status,
        category ?? null,
        category?.trim().toLowerCase() ?? null,
        project ?? null,
        project ?? null,
        limit,
      ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      rule: String(row.rule),
      category: String(row.category),
      source: String(row.source),
      negative: Boolean(row.negative),
      status: row.status as ReviewStatus,
      project: typeof row.project === "string" ? row.project : null,
      created_at: String(row.created_at),
    }));
  }

  listAcceptedLessons(project?: string): LessonEntry[] {
    return this.listLessons("accepted", undefined, project);
  }

  searchAccepted(query: string, limit = 15, project?: string): LessonEntry[] {
    return this.searchLessons(query, "accepted", limit, project);
  }

  private searchLessons(
    query: string,
    status: ReviewStatus,
    limit: number,
    project?: string,
  ): LessonEntry[] {
    this.assertOpen();
    const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 40);
    if (terms.length === 0) return [];
    if (this.hasFTS5) {
      const ftsQuery = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
      try {
        const rows = this.db
          .prepare(`
          SELECT l.* FROM lessons l JOIN lessons_fts fts ON l.rowid = fts.rowid
          WHERE lessons_fts MATCH ? AND l.status = ? AND l.is_deleted = 0
            AND (? IS NULL OR l.project = ? OR l.project IS NULL)
          ORDER BY bm25(lessons_fts) LIMIT ?
        `)
          .all(ftsQuery, status, project ?? null, project ?? null, limit);
        if (rows.length > 0) {
          return rows.map((row) => this.mapLesson(row as Record<string, unknown>));
        }
      } catch {
        // Use a parameterized substring query when FTS is absent or rejects terms.
      }
    }
    const conditions = terms
      .map(() => "(lower(l.rule) LIKE ? ESCAPE '!' OR lower(l.category) LIKE ? ESCAPE '!')")
      .join(" OR ");
    const patterns = terms.flatMap((term) => {
      const escaped = term.toLowerCase().replace(/[!%_]/g, "!$&");
      const pattern = `%${escaped}%`;
      return [pattern, pattern];
    });
    const rows = this.db
      .prepare(`
      SELECT l.* FROM lessons l
      WHERE l.status = ? AND l.is_deleted = 0
        AND (? IS NULL OR l.project = ? OR l.project IS NULL)
        AND (${conditions})
    `)
      .all(status, project ?? null, project ?? null, ...patterns);
    return rows
      .map((row) => this.mapLesson(row as Record<string, unknown>))
      .map((lesson) => ({
        lesson,
        score: terms.filter((term) =>
          `${lesson.rule} ${lesson.category}`.toLowerCase().includes(term.toLowerCase()),
        ).length,
      }))
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map((result) => result.lesson);
  }

  private mapLesson(row: Record<string, unknown>): LessonEntry {
    return {
      id: String(row.id),
      rule: String(row.rule),
      category: String(row.category),
      source: String(row.source),
      negative: Boolean(row.negative),
      status: row.status as ReviewStatus,
      project: typeof row.project === "string" ? row.project : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  setLessonStatus(id: string, status: ReviewStatus, expectedRule?: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE lessons SET status = ? WHERE id = ?
            AND (? IS NULL OR (rule = ? AND status = 'pending' AND is_deleted = 0))
        `)
        .run(status, id, expectedRule ?? null, expectedRule ?? null);
      if (result.changes > 0) this.logEvent(status, "lesson", id);
      return result.changes > 0;
    });
  }

  editLesson(id: string, rule: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE lessons SET rule = ?, status = 'pending', updated_at = datetime('now')
           WHERE id = ?`,
        )
        .run(rule.trim(), id);
      if (result.changes > 0) this.logEvent("edit", "lesson", id);
      return result.changes > 0;
    });
  }

  /** Edit a reviewed or pending lesson the user saw. The user's own text counts as accepted. */
  reviseLesson(id: string, expectedRule: string, rule: string): boolean {
    const next = rule.trim();
    if (!next) throw new Error("Lesson text is empty.");
    return this.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE lessons SET rule = ?, status = 'accepted', updated_at = datetime('now')
          WHERE id = ? AND rule = ?
            AND status IN ('accepted', 'pending') AND is_deleted = 0
        `)
        .run(next, id, expectedRule);
      if (result.changes > 0) this.logEvent("edit", "lesson", id);
      return result.changes > 0;
    });
  }

  /** Edit a reviewed or pending fact the user saw. The user's own text counts as accepted. */
  reviseSemantic(key: string, expectedValue: string, value: string): boolean {
    const next = value.trim();
    if (!next) throw new Error("Fact text is empty.");
    return this.transaction(() => {
      const normalized = key.toLowerCase();
      const result = this.db
        .prepare(`
          UPDATE semantic SET value = ?, status = 'accepted', updated_at = datetime('now')
          WHERE key = ? AND value = ? AND status IN ('accepted', 'pending')
        `)
        .run(next, normalized, expectedValue);
      if (result.changes > 0) this.logEvent("edit", "semantic", normalized);
      return result.changes > 0;
    });
  }

  forgetAcceptedLesson(id: string, expectedRule: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE lessons SET is_deleted = 1 WHERE id = ? AND rule = ?
            AND status = 'accepted' AND is_deleted = 0
        `)
        .run(id, expectedRule);
      if (result.changes > 0) this.logEvent("delete", "lesson", id);
      return result.changes > 0;
    });
  }

  forgetAcceptedSemantic(key: string, expectedValue: string): boolean {
    return this.transaction(() => {
      const normalized = key.toLowerCase();
      const result = this.db
        .prepare(`
          DELETE FROM semantic WHERE key = ? AND value = ? AND status = 'accepted'
        `)
        .run(normalized, expectedValue);
      if (result.changes > 0) this.logEvent("delete", "semantic", normalized);
      return result.changes > 0;
    });
  }

  deleteLesson(id: string): boolean {
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE lessons SET is_deleted = 1 WHERE id = ?").run(id);
      if (result.changes > 0) this.logEvent("delete", "lesson", id);
      return result.changes > 0;
    });
  }

  deleteSemantic(key: string): boolean {
    return this.transaction(() => {
      const result = this.db.prepare("DELETE FROM semantic WHERE key = ?").run(key.toLowerCase());
      if (result.changes > 0) this.logEvent("delete", "semantic", key.toLowerCase());
      return result.changes > 0;
    });
  }

  listEvents(limit = 50): MemoryEvent[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?")
      .all(limit) as MemoryEvent[];
  }

  expirePending(now: string): number {
    return this.transaction(() => {
      const rollout = (
        this.db.prepare("SELECT value FROM memory_meta WHERE key = 'triage_rollout_at'").get() as {
          value: string;
        }
      ).value;
      const expiryMs = PENDING_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
      const cutoff = new Date(Date.parse(now) - expiryMs).toISOString();
      const graceElapsed =
        Date.parse(now) >= Date.parse(`${rollout.replace(" ", "T")}Z`) + expiryMs;
      const facts = this.db
        .prepare(
          `UPDATE semantic SET status = 'rejected' WHERE status = 'pending' AND
           (
             (datetime(updated_at) < datetime(?) AND ? = 1) OR
             (datetime(updated_at) >= datetime(?) AND datetime(updated_at) < datetime(?))
           ) RETURNING key`,
        )
        .all(rollout, Number(graceElapsed), rollout, cutoff) as Array<{ key: string }>;
      const lessons = this.db
        .prepare(
          `UPDATE lessons SET status = 'rejected' WHERE status = 'pending' AND is_deleted = 0 AND
           (
             (datetime(updated_at) < datetime(?) AND ? = 1) OR
             (datetime(updated_at) >= datetime(?) AND datetime(updated_at) < datetime(?))
           ) RETURNING id`,
        )
        .all(rollout, Number(graceElapsed), rollout, cutoff) as Array<{ id: string }>;
      for (const fact of facts) this.logEvent("rejected_expired", "semantic", fact.key);
      for (const lesson of lessons) this.logEvent("rejected_expired", "lesson", lesson.id);
      return facts.length + lessons.length;
    });
  }

  applyTriageBatch(
    snapshot: { facts: SemanticEntry[]; lessons: LessonEntry[] },
    actions: TriageProposal[],
  ): number {
    return this.transaction(() => {
      const facts = new Map(snapshot.facts.map((fact) => [`fact:${fact.key}`, fact]));
      const lessons = new Map(snapshot.lessons.map((lesson) => [`lesson:${lesson.id}`, lesson]));
      const matchesFact = (fact: SemanticEntry) => {
        const row = this.getSemantic(fact.key);
        return (
          row?.status === "pending" &&
          row.value === fact.value &&
          row.updated_at === fact.updated_at
        );
      };
      const matchesLesson = (lesson: LessonEntry) => {
        const row = this.db.prepare("SELECT * FROM lessons WHERE id = ?").get(lesson.id) as
          | Record<string, unknown>
          | undefined;
        return (
          row &&
          row.status === "pending" &&
          Number(row.is_deleted) === 0 &&
          row.rule === lesson.rule &&
          row.category === lesson.category &&
          row.project === lesson.project &&
          Boolean(row.negative) === lesson.negative &&
          row.updated_at === lesson.updated_at
        );
      };
      let changed = 0;
      const touched = new Set<string>();
      for (const action of actions) {
        const actionKeys =
          action.action === "reject" ? [action.item] : [action.source, action.target];
        if (actionKeys.some((key) => touched.has(key))) continue;
        actionKeys.forEach((key) => touched.add(key));
        if (action.action === "reject") {
          const fact = facts.get(action.item);
          const lesson = lessons.get(action.item);
          if (fact && matchesFact(fact)) {
            this.db
              .prepare(
                "UPDATE semantic SET status = 'rejected' WHERE key = ? AND status = 'pending'",
              )
              .run(fact.key);
            this.logEvent("rejected", "semantic", fact.key);
            changed++;
          } else if (lesson && matchesLesson(lesson)) {
            this.db
              .prepare("UPDATE lessons SET status = 'rejected' WHERE id = ? AND status = 'pending'")
              .run(lesson.id);
            this.logEvent("rejected", "lesson", lesson.id);
            changed++;
          }
          continue;
        }
        const sourceFact = facts.get(action.source);
        const targetFact = facts.get(action.target);
        if (sourceFact && targetFact && matchesFact(sourceFact) && matchesFact(targetFact)) {
          this.db
            .prepare(
              `UPDATE semantic SET value = ?, updated_at = datetime('now')
               WHERE key = ? AND status = 'pending'`,
            )
            .run(action.mergedText, targetFact.key);
          this.logEvent("merge", "semantic", targetFact.key);
          changed++;
          continue;
        }
        const sourceLesson = lessons.get(action.source);
        const targetLesson = lessons.get(action.target);
        if (
          sourceLesson &&
          targetLesson &&
          matchesLesson(sourceLesson) &&
          matchesLesson(targetLesson) &&
          sourceLesson.project === targetLesson.project &&
          sourceLesson.category === targetLesson.category &&
          sourceLesson.negative === targetLesson.negative
        ) {
          this.db
            .prepare(
              `UPDATE lessons SET rule = ?, updated_at = datetime('now')
               WHERE id = ? AND status = 'pending'`,
            )
            .run(action.mergedText, targetLesson.id);
          this.logEvent("merge", "lesson", targetLesson.id);
          changed++;
        }
      }
      return changed;
    });
  }

  pendingSnapshot(): { facts: SemanticEntry[]; lessons: LessonEntry[] } {
    this.assertOpen();
    const facts = this.db
      .prepare("SELECT * FROM semantic WHERE status = 'pending' ORDER BY updated_at ASC")
      .all() as SemanticEntry[];
    const lessons = this.db
      .prepare(
        "SELECT * FROM lessons WHERE status = 'pending' AND is_deleted = 0 ORDER BY updated_at ASC",
      )
      .all()
      .map((row) => this.mapLesson(row as Record<string, unknown>));
    return { facts, lessons };
  }

  countPending(): number {
    this.assertOpen();
    const row = this.db
      .prepare(`
        SELECT (SELECT COUNT(*) FROM semantic WHERE status = 'pending')
          + (SELECT COUNT(*) FROM lessons WHERE status = 'pending' AND is_deleted = 0)
          AS count
      `)
      .get() as { count: number };
    return row.count;
  }

  stats(): { semantic: number; lessons: number; events: number } {
    this.assertOpen();
    const semantic = this.db.prepare("SELECT COUNT(*) AS count FROM semantic").get() as {
      count: number;
    };
    const lessons = this.db
      .prepare("SELECT COUNT(*) AS count FROM lessons WHERE status = 'accepted' AND is_deleted = 0")
      .get() as { count: number };
    const events = this.db.prepare("SELECT COUNT(*) AS count FROM events").get() as {
      count: number;
    };
    return { semantic: semantic.count, lessons: lessons.count, events: events.count };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function jaccard(left: string, right: string): number {
  const a = new Set(left.toLowerCase().split(/\s+/).filter(Boolean));
  const b = new Set(right.toLowerCase().split(/\s+/).filter(Boolean));
  const intersection = [...a].filter((word) => b.has(word)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 1 : intersection / union;
}
