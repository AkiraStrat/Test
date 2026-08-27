import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * SQLite is the durability story for the whole assistant. Everything that must
 * survive a PM2 restart lives here: queued work, half-finished transcripts,
 * pending approvals, and long-term memory. WAL mode keeps the cron scheduler,
 * the Telegram poller, and the worker from blocking each other.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,               -- 'chat' | 'job' | 'followup'
  goal        TEXT NOT NULL,
  context     TEXT,                        -- JSON blob handed to the agent
  status      TEXT NOT NULL DEFAULT 'pending',
                                           -- pending|running|blocked|done|failed|cancelled
  priority    INTEGER NOT NULL DEFAULT 100,
  origin      TEXT NOT NULL DEFAULT 'system',
  schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
  chat_id     TEXT,
  transcript  TEXT,                        -- JSON MessageParam[] checkpoint
  turns       INTEGER NOT NULL DEFAULT 0,
  result      TEXT,
  error       TEXT,
  run_after   TEXT,                        -- ISO8601; task is invisible until then
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority, id);

CREATE TABLE IF NOT EXISTS approvals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  tool_name  TEXT NOT NULL,
  summary    TEXT NOT NULL,
  payload    TEXT NOT NULL,                -- JSON of the exact tool input
  status     TEXT NOT NULL DEFAULT 'pending', -- pending|approved|denied|expired
  reason     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);

CREATE TABLE IF NOT EXISTS memory (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  category   TEXT NOT NULL DEFAULT 'general',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_memory_category ON memory(category);

CREATE TABLE IF NOT EXISTS schedules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  cron        TEXT NOT NULL,
  goal        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  last_run_at TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  chat_id    TEXT PRIMARY KEY,
  transcript TEXT NOT NULL,                -- JSON MessageParam[]
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  ts      TEXT NOT NULL DEFAULT (datetime('now')),
  type    TEXT NOT NULL,
  message TEXT,
  data    TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, id);

CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

fs.mkdirSync(path.resolve(config.DATA_DIR), { recursive: true });

export const db = new Database(path.join(path.resolve(config.DATA_DIR), "atlas.sqlite"));
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("foreign_keys = ON");
db.exec(SCHEMA);

logger.info({ dir: config.DATA_DIR }, "database ready");
