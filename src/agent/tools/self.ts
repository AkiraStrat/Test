import { z } from "zod";
import { schedules, tasks } from "../../db/repos.js";
import { defineTool } from "./types.js";

/**
 * Self-management: the assistant can queue its own follow-up work and set up
 * recurring routines. This is what turns a chat bot into something that keeps
 * working after the conversation ends.
 */
export const scheduleFollowUp = defineTool({
  name: "schedule_follow_up",
  description:
    "Queue work for yourself later — 'check whether Alice replied', 'draft the report once the " +
    "numbers land'. The follow-up runs as a fresh autonomous task with the context you provide, " +
    "so write the goal as a complete standalone instruction.",
  schema: z.object({
    goal: z.string().min(5).describe("Complete standalone instruction for the future run"),
    run_after_minutes: z
      .number()
      .int()
      .min(1)
      .max(60 * 24 * 30)
      .describe("How long from now the follow-up becomes runnable"),
    context: z.string().optional().describe("Anything the future run needs to know"),
  }),
  async run(input) {
    const runAfter = new Date(Date.now() + input.run_after_minutes * 60_000);
    const task = tasks.enqueue({
      kind: "followup",
      goal: input.goal,
      context: input.context ? { note: input.context } : undefined,
      origin: "agent",
      runAfter,
    });
    return `Queued follow-up task ${task.id}, runnable from ${runAfter.toISOString()}.`;
  },
});

export const createRoutine = defineTool({
  name: "create_routine",
  description:
    "Create or update a recurring routine on a cron schedule (5-field, evaluated in the " +
    "assistant's configured timezone). Each firing starts a fresh autonomous run with the " +
    "goal text, so write it as a complete standalone instruction. Re-using an existing name " +
    "updates that routine rather than creating a second one.",
  schema: z.object({
    name: z.string().min(1).describe("Stable identifier, e.g. 'morning-brief'"),
    cron: z.string().describe("5-field cron, e.g. '0 7 * * 1-5' for weekdays at 07:00"),
    goal: z.string().min(5).describe("Complete standalone instruction for each firing"),
  }),
  async run(input) {
    const row = schedules.upsert(input.name, input.cron, input.goal);
    return `Routine '${row.name}' saved: ${row.cron}. It takes effect immediately.`;
  },
});

export const listRoutines = defineTool({
  name: "list_routines",
  description: "List the recurring routines currently configured, with their schedules.",
  schema: z.object({}),
  async run() {
    const rows = schedules.list();
    if (rows.length === 0) return "No routines configured.";
    return rows
      .map(
        (r) =>
          `${r.enabled ? "on " : "off"} ${r.name}\t${r.cron}\tlast run: ${r.last_run_at ?? "never"}\n    ${r.goal}`,
      )
      .join("\n");
  },
});

export const removeRoutine = defineTool({
  name: "remove_routine",
  description: "Delete a recurring routine by name, or disable it while keeping the definition.",
  schema: z.object({
    name: z.string(),
    action: z.enum(["delete", "disable", "enable"]).default("delete"),
  }),
  async run(input) {
    if (input.action === "delete") {
      return schedules.remove(input.name) ? `Deleted routine '${input.name}'.` : `No routine named '${input.name}'.`;
    }
    const ok = schedules.setEnabled(input.name, input.action === "enable");
    return ok ? `Routine '${input.name}' ${input.action}d.` : `No routine named '${input.name}'.`;
  },
});

export const listTasks = defineTool({
  name: "list_recent_tasks",
  description:
    "Show your own recent task history — what ran, what it produced, what failed. Useful when " +
    "the owner asks what you have been doing, or to avoid repeating work.",
  schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
  async run(input) {
    const rows = tasks.recent(input.limit);
    if (rows.length === 0) return "No tasks yet.";
    return rows
      .map((t) =>
        [
          `#${t.id} [${t.status}] (${t.kind}, ${t.origin}) ${t.created_at}`,
          `    goal: ${t.goal.slice(0, 200)}`,
          t.result ? `    result: ${t.result.slice(0, 300)}` : null,
          t.error ? `    error: ${t.error.slice(0, 200)}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n");
  },
});

export const selfTools = [scheduleFollowUp, createRoutine, listRoutines, removeRoutine, listTasks];
