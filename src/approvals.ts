import { EventEmitter } from "node:events";
import { approvals, events, type Approval } from "./db/repos.js";
import { config } from "./config.js";
import { logger } from "./logger.js";

export type Decision = "approved" | "denied" | "expired";

type Notifier = (approval: Approval) => Promise<void> | void;

/**
 * Human-in-the-loop gate. Anything that changes the outside world — sending
 * mail, writing to the calendar — pauses here until the owner presses a button
 * in Telegram. The decision is recorded in SQLite first and broadcast second,
 * so a restart mid-wait loses the in-memory waiter but never the decision.
 */
class ApprovalBroker extends EventEmitter {
  private notifier: Notifier | null = null;
  private sweeper: NodeJS.Timeout | null = null;

  setNotifier(fn: Notifier): void {
    this.notifier = fn;
  }

  async request(input: {
    taskId: number | null;
    toolName: string;
    summary: string;
    payload: unknown;
  }): Promise<{ decision: Decision; approvalId: number; reason?: string }> {
    if (config.AUTO_APPROVE_TOOLS.includes(input.toolName)) {
      events.log("approval.auto", `auto-approved ${input.toolName}`, { taskId: input.taskId });
      return { decision: "approved", approvalId: -1 };
    }

    const approval = approvals.create(input);
    events.log("approval.requested", input.summary, {
      taskId: input.taskId,
      data: { approvalId: approval.id, tool: input.toolName },
    });
    logger.info({ approvalId: approval.id, tool: input.toolName }, "approval requested");

    if (this.notifier) {
      try {
        await this.notifier(approval);
      } catch (err) {
        logger.error({ err, approvalId: approval.id }, "failed to deliver approval request");
      }
    } else {
      // Nobody can answer, so denying beats hanging until the timeout.
      approvals.decide(approval.id, "denied", "no notification channel configured");
      return {
        decision: "denied",
        approvalId: approval.id,
        reason: "no notification channel configured",
      };
    }

    const settled = await this.wait(approval.id);
    return { decision: settled.status as Decision, approvalId: approval.id, reason: settled.reason ?? undefined };
  }

  private wait(id: number): Promise<Approval> {
    return new Promise((resolve) => {
      const onDecided = (a: Approval) => {
        if (a.id !== id) return;
        this.off("decided", onDecided);
        clearInterval(poll);
        resolve(a);
      };
      this.on("decided", onDecided);

      // Belt-and-braces: catches decisions written by another process and the
      // expiry sweep, so a waiter can never hang forever on a missed event.
      const poll = setInterval(() => {
        const current = approvals.get(id);
        if (current && current.status !== "pending") onDecided(current);
      }, 5_000);
    });
  }

  /** Called by the Telegram channel when the owner presses approve/deny. */
  decide(id: number, decision: "approved" | "denied", reason?: string): Approval | undefined {
    const updated = approvals.decide(id, decision, reason);
    if (updated) {
      events.log(`approval.${decision}`, updated.summary, {
        taskId: updated.task_id,
        data: { approvalId: id },
      });
      this.emit("decided", updated);
    }
    return updated;
  }

  startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      for (const expired of approvals.expireOverdue()) {
        logger.warn({ approvalId: expired.id }, "approval expired");
        events.log("approval.expired", expired.summary, { taskId: expired.task_id });
        this.emit("decided", expired);
      }
    }, 30_000);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }
}

export const approvalBroker = new ApprovalBroker();
