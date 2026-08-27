import type Anthropic from "@anthropic-ai/sdk";
import { db } from "./index.js";
import { config } from "../config.js";

export type TaskStatus = "pending" | "running" | "blocked" | "done" | "failed" | "cancelled";
export type TaskKind = "chat" | "job" | "followup";

export interface Task {
  id: number;
  kind: TaskKind;
  goal: string;
  context: string | null;
  status: TaskStatus;
  priority: number;
  origin: string;
  schedule_id: number | null;
  chat_id: string | null;
  transcript: string | null;
  turns: number;
  result: string | null;
  error: string | null;
  run_after: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface Approval {
  id: number;
  task_id: number | null;
  tool_name: string;
  summary: string;
  payload: string;
  status: "pending" | "approved" | "denied" | "expired";
  reason: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

export interface Schedule {
  id: number;
  name: string;
  cron: string;
  goal: string;
  enabled: number;
  created_at: string;
  last_run_at: string | null;
}

/* ------------------------------------------------------------------ tasks */

export const tasks = {
  enqueue(input: {
    kind: TaskKind;
    goal: string;
    context?: unknown;
    priority?: number;
    origin?: string;
    chatId?: string | null;
    scheduleId?: number | null;
    runAfter?: Date | null;
  }): Task {
    const row = db
      .prepare(
        `INSERT INTO tasks (kind, goal, context, priority, origin, chat_id, schedule_id, run_after)
         VALUES (@kind, @goal, @context, @priority, @origin, @chatId, @scheduleId, @runAfter)
         RETURNING *`,
      )
      .get({
        kind: input.kind,
        goal: input.goal,
        context: input.context === undefined ? null : JSON.stringify(input.context),
        priority: input.priority ?? 100,
        origin: input.origin ?? "system",
        chatId: input.chatId ?? null,
        scheduleId: input.scheduleId ?? null,
        runAfter: input.runAfter ? input.runAfter.toISOString() : null,
      }) as Task;
    return row;
  },

  /** Claims the next runnable task atomically so only one worker can hold it. */
  claimNext(): Task | undefined {
    const claim = db.transaction((): Task | undefined => {
      const next = db
        .prepare(
          `SELECT * FROM tasks
           WHERE status = 'pending'
             AND (run_after IS NULL OR run_after <= datetime('now'))
           ORDER BY priority ASC, id ASC
           LIMIT 1`,
        )
        .get() as Task | undefined;
      if (!next) return undefined;
      db.prepare(
        `UPDATE tasks SET status = 'running', started_at = datetime('now') WHERE id = ?`,
      ).run(next.id);
      return { ...next, status: "running" };
    });
    return claim();
  },

  get(id: number): Task | undefined {
    return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Task | undefined;
  },

  checkpoint(id: number, transcript: Anthropic.Beta.BetaMessageParam[], turns: number): void {
    db.prepare(`UPDATE tasks SET transcript = ?, turns = ? WHERE id = ?`).run(
      JSON.stringify(transcript),
      turns,
      id,
    );
  },

  finish(id: number, status: TaskStatus, fields: { result?: string; error?: string } = {}): void {
    db.prepare(
      `UPDATE tasks SET status = ?, result = ?, error = ?, finished_at = datetime('now')
       WHERE id = ?`,
    ).run(status, fields.result ?? null, fields.error ?? null, id);
  },

  /** Parks a task without losing its transcript, so it can be resumed later. */
  block(id: number, reason: string): void {
    db.prepare(`UPDATE tasks SET status = 'blocked', error = ? WHERE id = ?`).run(reason, id);
  },

  resume(id: number, runAfter?: Date): void {
    db.prepare(
      `UPDATE tasks SET status = 'pending', error = NULL, run_after = ? WHERE id = ?`,
    ).run(runAfter ? runAfter.toISOString() : null, id);
  },

  /**
   * A crash leaves tasks stuck in 'running'. On boot they go back to the queue;
   * their checkpointed transcript means the agent picks up where it stopped
   * rather than redoing work.
   */
  requeueOrphans(): number {
    const info = db
      .prepare(`UPDATE tasks SET status = 'pending', started_at = NULL WHERE status = 'running'`)
      .run();
    return info.changes;
  },

  recent(limit = 10): Task[] {
    return db
      .prepare(`SELECT * FROM tasks ORDER BY id DESC LIMIT ?`)
      .all(limit) as Task[];
  },

  countByStatus(): Record<string, number> {
    const rows = db
      .prepare(`SELECT status, COUNT(*) AS n FROM tasks GROUP BY status`)
      .all() as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  },
};

/* -------------------------------------------------------------- approvals */

export const approvals = {
  create(input: {
    taskId: number | null;
    toolName: string;
    summary: string;
    payload: unknown;
  }): Approval {
    const expires = new Date(Date.now() + config.APPROVAL_TIMEOUT_MIN * 60_000);
    return db
      .prepare(
        `INSERT INTO approvals (task_id, tool_name, summary, payload, expires_at)
         VALUES (?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        input.taskId,
        input.toolName,
        input.summary,
        JSON.stringify(input.payload),
        expires.toISOString(),
      ) as Approval;
  },

  get(id: number): Approval | undefined {
    return db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Approval | undefined;
  },

  /** Only resolves a still-pending approval, so a late button press is a no-op. */
  decide(id: number, status: "approved" | "denied", reason?: string): Approval | undefined {
    return db
      .prepare(
        `UPDATE approvals SET status = ?, reason = ?, decided_at = datetime('now')
         WHERE id = ? AND status = 'pending' RETURNING *`,
      )
      .get(status, reason ?? null, id) as Approval | undefined;
  },

  expireOverdue(): Approval[] {
    return db
      .prepare(
        `UPDATE approvals SET status = 'expired', decided_at = datetime('now')
         WHERE status = 'pending' AND expires_at <= datetime('now') RETURNING *`,
      )
      .all() as Approval[];
  },

  pending(): Approval[] {
    return db
      .prepare(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY id ASC`)
      .all() as Approval[];
  },
};

/* ----------------------------------------------------------------- memory */

export const memory = {
  set(key: string, value: string, category = "general"): void {
    db.prepare(
      `INSERT INTO memory (key, value, category, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value, category = excluded.category, updated_at = datetime('now')`,
    ).run(key, value, category);
  },
  get(key: string): string | undefined {
    const row = db.prepare(`SELECT value FROM memory WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  },
  delete(key: string): boolean {
    return db.prepare(`DELETE FROM memory WHERE key = ?`).run(key).changes > 0;
  },
  search(query: string, limit = 25): { key: string; value: string; category: string }[] {
    const like = `%${query}%`;
    return db
      .prepare(
        `SELECT key, value, category FROM memory
         WHERE key LIKE ? OR value LIKE ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(like, like, limit) as { key: string; value: string; category: string }[];
  },
  all(limit = 200): { key: string; value: string; category: string }[] {
    return db
      .prepare(`SELECT key, value, category FROM memory ORDER BY category, key LIMIT ?`)
      .all(limit) as { key: string; value: string; category: string }[];
  },
};

/* -------------------------------------------------------------- schedules */

export const schedules = {
  upsert(name: string, cron: string, goal: string): Schedule {
    return db
      .prepare(
        `INSERT INTO schedules (name, cron, goal) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET cron = excluded.cron, goal = excluded.goal, enabled = 1
         RETURNING *`,
      )
      .get(name, cron, goal) as Schedule;
  },
  list(): Schedule[] {
    return db.prepare(`SELECT * FROM schedules ORDER BY name`).all() as Schedule[];
  },
  setEnabled(name: string, enabled: boolean): boolean {
    return (
      db.prepare(`UPDATE schedules SET enabled = ? WHERE name = ?`).run(enabled ? 1 : 0, name)
        .changes > 0
    );
  },
  remove(name: string): boolean {
    return db.prepare(`DELETE FROM schedules WHERE name = ?`).run(name).changes > 0;
  },
  markRun(id: number): void {
    db.prepare(`UPDATE schedules SET last_run_at = datetime('now') WHERE id = ?`).run(id);
  },
};

/* ---------------------------------------------------------- conversations */

export const conversations = {
  load(chatId: string): Anthropic.Beta.BetaMessageParam[] {
    const row = db.prepare(`SELECT transcript FROM conversations WHERE chat_id = ?`).get(chatId) as
      | { transcript: string }
      | undefined;
    if (!row) return [];
    try {
      return JSON.parse(row.transcript) as Anthropic.Beta.BetaMessageParam[];
    } catch {
      return [];
    }
  },
  save(chatId: string, transcript: Anthropic.Beta.BetaMessageParam[]): void {
    db.prepare(
      `INSERT INTO conversations (chat_id, transcript, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(chat_id) DO UPDATE SET
         transcript = excluded.transcript, updated_at = datetime('now')`,
    ).run(chatId, JSON.stringify(transcript));
  },
  clear(chatId: string): void {
    db.prepare(`DELETE FROM conversations WHERE chat_id = ?`).run(chatId);
  },
};

/* ----------------------------------------------------------------- events */

export const events = {
  log(type: string, message: string, opts: { taskId?: number | null; data?: unknown } = {}): void {
    db.prepare(`INSERT INTO events (task_id, type, message, data) VALUES (?, ?, ?, ?)`).run(
      opts.taskId ?? null,
      type,
      message,
      opts.data === undefined ? null : JSON.stringify(opts.data),
    );
  },
  forTask(taskId: number, limit = 100) {
    return db
      .prepare(`SELECT * FROM events WHERE task_id = ? ORDER BY id ASC LIMIT ?`)
      .all(taskId, limit);
  },
};

/* --------------------------------------------------------------------- kv */

export const kv = {
  get(key: string): string | undefined {
    const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  },
  set(key: string, value: string): void {
    db.prepare(
      `INSERT INTO kv (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  },
};
