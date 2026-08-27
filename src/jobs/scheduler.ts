import { Cron } from "croner";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { events, schedules, tasks, type Schedule } from "../db/repos.js";

/**
 * Routines live in SQLite, not in code, because the assistant creates and edits
 * them at runtime via create_routine. The scheduler re-syncs from the table so
 * a routine the agent added a minute ago starts firing without a restart.
 */
const active = new Map<string, { job: Cron; signature: string }>();

const signatureOf = (s: Schedule) => `${s.cron} ${s.goal} ${s.enabled}`;

function fire(schedule: Schedule): void {
  const task = tasks.enqueue({
    kind: "job",
    goal: schedule.goal,
    origin: "schedule",
    scheduleId: schedule.id,
    priority: 100,
  });
  events.log("schedule.fired", schedule.name, { taskId: task.id });
  logger.info({ routine: schedule.name, taskId: task.id }, "routine fired");
}

function sync(): void {
  const rows = schedules.list();
  const seen = new Set<string>();

  for (const row of rows) {
    seen.add(row.name);
    const signature = signatureOf(row);
    const existing = active.get(row.name);
    if (existing?.signature === signature) continue;

    existing?.job.stop();
    active.delete(row.name);
    if (!row.enabled) continue;

    try {
      const job = new Cron(row.cron, { timezone: config.TIMEZONE }, () => fire(row));
      active.set(row.name, { job, signature });
      logger.info({ routine: row.name, cron: row.cron, next: job.nextRun() }, "routine scheduled");
    } catch (err) {
      logger.error({ err, routine: row.name, cron: row.cron }, "invalid cron expression");
    }
  }

  for (const [name, entry] of active) {
    if (!seen.has(name)) {
      entry.job.stop();
      active.delete(name);
      logger.info({ routine: name }, "routine removed");
    }
  }
}

let resync: NodeJS.Timeout | null = null;

export function startScheduler(): void {
  sync();
  resync = setInterval(sync, 30_000);
  resync.unref();
  logger.info({ routines: active.size }, "scheduler started");
}

export function stopScheduler(): void {
  if (resync) clearInterval(resync);
  resync = null;
  for (const entry of active.values()) entry.job.stop();
  active.clear();
}

/** Seeds a first routine on an empty install so the box does something useful on day one. */
export function seedDefaultRoutines(): void {
  if (schedules.list().length > 0) return;
  schedules.upsert(
    "morning-brief",
    "0 7 * * 1-5",
    "Prepare the morning brief. Look at today's and tomorrow's calendar, and at anything " +
      "unread or important that arrived in the inbox since yesterday morning. Send one short " +
      "message: what's on today, what needs a reply and how urgently, and anything that looks " +
      "like it will go wrong. Draft replies for anything obvious. Skip sections with nothing in them.",
  );
  logger.info("seeded default 'morning-brief' routine");
}
