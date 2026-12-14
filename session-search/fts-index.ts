import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { discoverSessionFiles, parseSession, readSessionId } from "./parser.ts";
import type { ParsedSession } from "./parser.ts";
import { buildSummary, createYielder } from "./utils.ts";
import { assertIndexFilesSafe } from "./config.ts";
import { assertFts5Available } from "./fts5-probe.ts";
import { createEmbedder } from "./embedder.ts";
import type { Embedder, EmbedderConfig } from "./embedder.ts";

export interface SearchHit {
  session: ParsedSession;
  summary: string;
  score: number;
}

export interface IndexOptions {
  indexDir: string;
  sessionDir: string;
  archiveDirs: string[];
  embedding?: EmbedderConfig | null;
}

export class FtsSessionIndex {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private embedder: Embedder | null;

  constructor(private readonly options: IndexOptions) {
    assertFts5Available();
    this.embedder = options.embedding ? createEmbedder(options.embedding) : null;
    mkdirSync(options.indexDir, { recursive: true, mode: 0o700 });
    chmodSync(options.indexDir, 0o700);
    this.dbPath = join(options.indexDir, "sessions-fts.db");
    assertIndexFilesSafe(options.indexDir);
    try {
      // Another session may create the file at the same moment.
      closeSync(openSync(this.dbPath, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      chmodSync(this.dbPath, 0o600);
    }
    chmodExisting(`${this.dbPath}-wal`);
    chmodExisting(`${this.dbPath}-shm`);
    this.db = new DatabaseSync(this.dbPath);
    chmodSync(this.dbPath, 0o600);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    chmodExisting(`${this.dbPath}-wal`);
    chmodExisting(`${this.dbPath}-shm`);
    // Take the write lock up front. Without it the statement reads the schema
    // and then upgrades, which fails at once when another session writes.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS sessions USING fts5(
        id UNINDEXED,
        file UNINDEXED,
        archived UNINDEXED,
        startedAt UNINDEXED,
        projectSlug UNINDEXED,
        cwd UNINDEXED,
        mtimeMs UNINDEXED,
        sizeBytes UNINDEXED,
        json UNINDEXED,
        summary UNINDEXED,
        name,
        content,
        embedding UNINDEXED,
        tokenize='porter unicode61'
      )
    `);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    this.dropOldDuplicatesOnce();
  }

  async load(): Promise<number> {
    return this.size();
  }

  async sync(onProgress?: (message: string) => void): Promise<{
    added: number;
    updated: number;
    removed: number;
  }> {
    const discovered = discoverSessionFiles(
      [],
      this.options.archiveDirs.slice(1),
      this.options.sessionDir,
      this.options.archiveDirs[0] ?? "",
    );
    const filesById = new Map<
      string,
      { file: string; archived: boolean; mtime: number; size: number }
    >();
    const pause = createYielder();
    for (const entry of discovered) {
      if (pause.due()) await pause.yield();
      try {
        const stats = statSync(entry.file);
        const id = readSessionId(entry.file);
        if (!id) continue;
        const previous = filesById.get(id);
        if (!previous || stats.mtimeMs > previous.mtime) {
          filesById.set(id, {
            file: entry.file,
            archived: entry.archived,
            mtime: stats.mtimeMs,
            size: stats.size,
          });
        }
      } catch {
        // Files that vanish or cannot be read are skipped until the next sync.
      }
    }
    const current = this.db
      .prepare("SELECT id, file, mtimeMs, sizeBytes FROM sessions")
      .all() as Array<{
      id: string;
      file: string;
      mtimeMs: number;
      sizeBytes: number;
    }>;
    const currentById = new Map(current.map((row) => [String(row.id), row]));
    const removals = [...currentById.keys()].filter((id) => !filesById.has(id));
    const deleteEntry = this.db.prepare("DELETE FROM sessions WHERE id = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of removals) deleteEntry.run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const insert = this.db.prepare(`
      INSERT INTO sessions
      (id, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, json, summary, name,
       content, embedding)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const additions: string[] = [];
    const updates: string[] = [];
    for (const [id, item] of filesById) {
      if (pause.due()) await pause.yield();
      const old = currentById.get(id);
      if (
        old &&
        old.file === item.file &&
        Number(old.sizeBytes) === item.size &&
        Number(old.mtimeMs) === item.mtime
      )
        continue;
      const session = parseSession(item.file, item.archived);
      if (!session || session.userMessageCount === 0) continue;
      const searchable = buildSearchContent(session);
      const embedding = await this.embedOne(searchable);
      const storedSession = stripHeavyFields(session);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (old) deleteEntry.run(id);
        insert.run(
          session.id,
          session.file,
          session.archived ? 1 : 0,
          session.startedAt,
          session.projectSlug,
          session.cwd,
          item.mtime,
          item.size,
          JSON.stringify(storedSession),
          buildSummary(session),
          session.name ?? "",
          searchable,
          embedding,
        );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      if (old) updates.push(id);
      else additions.push(id);
      onProgress?.(`Indexed ${additions.length + updates.length} sessions`);
    }
    if (additions.length > 0) this.dedupeAfterSync();
    chmodExisting(`${this.dbPath}-wal`);
    chmodExisting(`${this.dbPath}-shm`);
    return { added: additions.length, updated: updates.length, removed: removals.length };
  }

  async search(query: string, limit = 10, project?: string): Promise<SearchHit[]> {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const clauses = ["sessions MATCH ?"];
    const args: Array<string | number> = [fts];
    const semanticClauses: string[] = [];
    const semanticArgs: Array<string | number> = [];
    if (project) {
      const projectClause = "(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)";
      clauses.push(projectClause);
      semanticClauses.push(projectClause);
      const projectPattern = `%${project.toLowerCase()}%`;
      args.push(projectPattern, projectPattern);
      semanticArgs.push(projectPattern, projectPattern);
    }
    const where = clauses.join(" AND ");
    const semanticWhere = semanticClauses.length ? semanticClauses.join(" AND ") : "1 = 1";
    const keywordRows = this.db
      .prepare(
        `SELECT id, json, summary, embedding, bm25(sessions) AS score ` +
          `FROM sessions WHERE ${where} ORDER BY score LIMIT ?`,
      )
      .all(...args, Math.max(limit * 5, 100)) as Array<{
      id: string;
      json: string;
      summary: string;
      embedding: string | null;
      score: number;
    }>;
    const keywordRanks = new Map(keywordRows.map((row, index) => [String(row.id), index + 1]));
    let semanticRanks = new Map<string, number>();
    if (this.embedder) {
      try {
        const [queryVector] = await this.embedder.embed([query.slice(0, 12_000)]);
        if (queryVector) {
          semanticRanks = this.semanticRanks(queryVector, semanticWhere, semanticArgs);
        }
      } catch {
        this.embedder = null;
      }
    }
    if (semanticRanks.size === 0) {
      return keywordRows.slice(0, limit).map((row) => ({
        session: JSON.parse(String(row.json)) as ParsedSession,
        summary: String(row.summary),
        score: 1 / (1 + Math.abs(Number(row.score))),
      }));
    }
    const scores = new Map<string, number>();
    const rankK = 60;
    for (const [id, rank] of keywordRanks) scores.set(id, 1 / (rankK + rank));
    for (const [id, rank] of semanticRanks) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (rankK + rank));
    }
    const rowsById = new Map(keywordRows.map((row) => [String(row.id), row]));
    const selectedIds = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => id);
    return selectedIds.flatMap((id) => {
      const row = rowsById.get(id) ?? this.getSearchRow(id);
      if (!row) return [];
      return [
        {
          session: JSON.parse(String(row.json)) as ParsedSession,
          summary: String(row.summary),
          score: scores.get(id) ?? 0,
        },
      ];
    });
  }

  list(
    filters: {
      project?: string;
      after?: string;
      before?: string;
      archived?: boolean;
      limit?: number;
    } = {},
  ): ParsedSession[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filters.project) {
      clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
      args.push(`%${filters.project.toLowerCase()}%`, `%${filters.project.toLowerCase()}%`);
    }
    if (filters.after) {
      clauses.push("startedAt >= ?");
      args.push(filters.after);
    }
    if (filters.before) {
      clauses.push("startedAt <= ?");
      args.push(filters.before);
    }
    if (filters.archived !== undefined) {
      clauses.push("archived = ?");
      args.push(filters.archived ? 1 : 0);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT json FROM sessions ${where} ORDER BY startedAt DESC LIMIT ?`)
      .all(...args, Math.min(filters.limit ?? 20, 50)) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(String(row.json)) as ParsedSession);
  }

  get(id: string): ParsedSession | undefined {
    const row = this.db.prepare("SELECT json FROM sessions WHERE id = ? LIMIT 1").get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(String(row.json)) as ParsedSession) : undefined;
  }

  size(): number {
    const row = this.db.prepare("SELECT count(*) AS count FROM sessions").get() as {
      count: number;
    };
    return Number(row.count);
  }

  close(): void {
    this.db.close();
  }

  private async embedOne(text: string): Promise<string | null> {
    if (!this.embedder) return null;
    try {
      const [vector] = await this.embedder.embed([text.slice(0, 12_000)]);
      return vector ? JSON.stringify(vector) : null;
    } catch {
      this.embedder = null;
      return null;
    }
  }

  private semanticRanks(
    queryVector: number[],
    where: string,
    args: Array<string | number>,
  ): Map<string, number> {
    const rows = this.db
      .prepare(`SELECT id, embedding FROM sessions WHERE ${where}`)
      .all(...args) as Array<{ id: string; embedding: string | null }>;
    const scored = rows.flatMap((row) => {
      if (!row.embedding) return [];
      try {
        const vector = JSON.parse(String(row.embedding)) as number[];
        return [{ id: String(row.id), score: cosineSimilarity(queryVector, vector) }];
      } catch {
        return [];
      }
    });
    scored.sort((a, b) => b.score - a.score);
    return new Map(scored.map((row, index) => [row.id, index + 1]));
  }

  private getSearchRow(id: string):
    | {
        json: string;
        summary: string;
        score: number;
      }
    | undefined {
    const row = this.db
      .prepare("SELECT json, summary FROM sessions WHERE id = ? LIMIT 1")
      .get(id) as { json: string; summary: string } | undefined;
    return row ? { ...row, score: 0 } : undefined;
  }

  private dropOldDuplicatesOnce(): void {
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (user_version >= 1) return;
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      this.db.exec("BEGIN IMMEDIATE");
      dropDuplicateRows(this.db);
      this.db.exec("PRAGMA user_version = 1");
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    } finally {
      this.db.exec("PRAGMA busy_timeout = 5000");
    }
  }

  private dedupeAfterSync(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      dropDuplicateRows(this.db);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function toFtsQuery(query: string): string {
  return query
    .replace(/["^*():{}\[\]]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

function buildSearchContent(session: ParsedSession): string {
  return [
    session.name,
    ...session.userMessages,
    session.assistantText,
    ...session.compactionSummaries,
    ...session.branchSummaries,
    ...session.filesModified,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function stripHeavyFields(session: ParsedSession): ParsedSession {
  return {
    ...session,
    userMessages: [],
    assistantText: "",
    firstUserMessage: session.firstUserMessage.slice(0, 200),
    compactionSummaries: session.compactionSummaries.map((summary) => summary.slice(0, 300)),
    branchSummaries: session.branchSummaries.map((summary) => summary.slice(0, 200)),
  };
}

function dropDuplicateRows(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM sessions WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, row_number() OVER (
          PARTITION BY id ORDER BY CAST(mtimeMs AS REAL) DESC, rowid DESC
        ) AS rank FROM sessions
      ) WHERE rank > 1
    )
  `);
}

function chmodExisting(path: string): void {
  if (existsSync(path)) chmodSync(path, 0o600);
}

function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length) return 0;
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index];
    normLeft += left[index] * left[index];
    normRight += right[index] * right[index];
  }
  const denominator = Math.sqrt(normLeft) * Math.sqrt(normRight);
  return denominator === 0 ? 0 : dot / denominator;
}
