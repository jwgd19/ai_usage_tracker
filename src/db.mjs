import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 3;

export function openDatabase(dbPath, { readonly = false } = {}) {
  if (!readonly && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  db.exec('PRAGMA busy_timeout = 5000;');

  if (!readonly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    migrateDatabase(db);
  }

  return db;
}

function migrateDatabase(db) {
  const row = db.prepare('PRAGMA user_version;').get();
  const currentVersion = Number(row?.user_version ?? 0);

  if (currentVersion >= SCHEMA_VERSION) {
    return;
  }

  if (currentVersion < 1) {
    db.exec(`
      BEGIN;

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gpt', 'gemini')),
        source TEXT NOT NULL CHECK (source IN ('gpt_codex', 'gpt_web', 'gemini_antigravity', 'gemini_web')),
        session_hash TEXT,
        model TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_turns_at ON turns(at);
      CREATE INDEX IF NOT EXISTS idx_turns_source_at ON turns(source, at);

      CREATE TABLE IF NOT EXISTS token_usage (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gpt', 'gemini')),
        source TEXT NOT NULL CHECK (source IN ('gpt_codex', 'gemini_antigravity')),
        model TEXT,
        input_uncached INTEGER NOT NULL CHECK (input_uncached >= 0),
        input_cached INTEGER NOT NULL CHECK (input_cached >= 0),
        output INTEGER NOT NULL CHECK (output >= 0),
        reasoning INTEGER CHECK (reasoning IS NULL OR reasoning >= 0)
      );

      CREATE INDEX IF NOT EXISTS idx_token_usage_at ON token_usage(at);
      CREATE INDEX IF NOT EXISTS idx_token_usage_source_at ON token_usage(source, at);

      CREATE TABLE IF NOT EXISTS cursors (
        file_hash TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        offset INTEGER NOT NULL DEFAULT 0,
        mtime INTEGER NOT NULL DEFAULT 0,
        file_size INTEGER NOT NULL DEFAULT 0,
        state TEXT
      );

      CREATE TABLE IF NOT EXISTS web_heartbeats (
        event_id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        client_at INTEGER NOT NULL,
        site TEXT NOT NULL CHECK (site IN ('gpt_web', 'gemini_web')),
        active_tabs INTEGER NOT NULL CHECK (active_tabs >= 0),
        ext_version TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_web_heartbeats_site_at ON web_heartbeats(site, at);

      PRAGMA user_version = 1;
      COMMIT;
    `);
  }

  if (currentVersion < 2) {
    db.exec(`
      BEGIN;

      CREATE TABLE IF NOT EXISTS sync_runs (
        id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('gpt_web', 'gemini_web')),
        status TEXT NOT NULL CHECK (status IN ('ok', 'auth_required', 'error')),
        turns_added INTEGER NOT NULL DEFAULT 0 CHECK (turns_added >= 0),
        turns_seen INTEGER NOT NULL DEFAULT 0 CHECK (turns_seen >= 0),
        skipped_non_turns INTEGER NOT NULL DEFAULT 0 CHECK (skipped_non_turns >= 0),
        lookback_days INTEGER NOT NULL DEFAULT 0 CHECK (lookback_days >= 0),
        error_code TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_runs_source_finished ON sync_runs(source, finished_at);

      PRAGMA user_version = 2;
      COMMIT;
    `);
  }
  if (currentVersion < 3) {
    db.exec(`
      BEGIN;
      ALTER TABLE sync_runs ADD COLUMN coverage_checked INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 3;
      COMMIT;
    `);
  }
}

export function createStatements(db) {
  return {
    insertTurn: db.prepare(`
      INSERT OR IGNORE INTO turns (id, at, provider, source, session_hash, model)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertTokenUsage: db.prepare(`
      INSERT OR IGNORE INTO token_usage (
        id, at, provider, source, model, input_uncached, input_cached, output, reasoning
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getCursor: db.prepare(`
      SELECT file_hash, source, offset, mtime, file_size, state
      FROM cursors
      WHERE file_hash = ?
    `),
    upsertCursor: db.prepare(`
      INSERT INTO cursors (file_hash, source, offset, mtime, file_size, state)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_hash) DO UPDATE SET
        source = excluded.source,
        offset = excluded.offset,
        mtime = excluded.mtime,
        file_size = excluded.file_size,
        state = excluded.state
    `),
    insertSyncRun: db.prepare(`
      INSERT OR REPLACE INTO sync_runs (
        id, started_at, finished_at, source, status,
        turns_added, turns_seen, skipped_non_turns, lookback_days, error_code, coverage_checked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
  };
}

export function runInTransaction(db, fn) {
  db.exec('BEGIN;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}
