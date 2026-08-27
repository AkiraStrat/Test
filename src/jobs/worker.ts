import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { conversations, events, schedules, tasks, type Task } from "../db/repos.js";
import { runAgent } from "../agent/runner.js";
import { sendMessage } from "../channels/telegram.js";
import type { ToolContext } from "../agent/tools/index.js";

/** Stored transcripts are capped so a months-long chat cannot grow without bound. */
const MAX_STORED_MESSAGES = 80;

/**
 * Trims from the front, but only ever cuts at a plain user message. Cutting
 * anywhere else would orphan a tool_use block from its tool_result and the API
 * would reject the next request.
 */
function trimTranscript(
  messages: Anthropic.Beta.BetaMessageParam[],
): Anthropic.Beta.BetaMessageParam[] {
  if (messages.length <= MAX_STORED_MESSAGES) return messages;
  const target = messages.length - MAX_STORED_MESSAGES;
  for (let i = target; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const isToolResults =
      Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result");
    if (!isToolResults) return messages.slice(i);
  }
  return messages;
}

function openingMessage(task: Task): Anthropic.Beta.BetaMessageParam {
  const context = task.context ? `\n\nContext:\n${task.context}` : "";
  const preamble =
    task.kind === "followup"
      ? "This is a follow-up you queued for yourself earlier. Goal:"
      : task.origin === "schedule"
        ? "A scheduled routine just fired. Goal:"
        : "Autonomous task. Goal:";
  return { role: "user", content: `${preamble}\n\n${task.goal}${context}` };
}

async function runTask(task: Task): Promise<void> {
  const isChat = task.kind === "chat";
  const chatId = task.chat_id ?? config.TELEGRAM_OWNER_CHAT_ID ?? null;
  let spokeToOwner = false;

  const ctx: ToolContext = {
    taskId: task.id,
    chatId,
    say: async (message: string) => {
      spokeToOwner = true;
      await sendMessage(message, chatId ? { chatId } : {});
    },
  };

  // A resumed task keeps its checkpointed transcript, so a restart mid-run
  // costs one turn rather than the whole task.
  let messages: Anthropic.Beta.BetaMessageParam[];
  if (task.transcript) {
    messages = JSON.parse(task.transcript) as Anthropic.Beta.BetaMessageParam[];
    messages.push({
      role: "user",
      content:
        "You were interrupted by a restart. Review what you already did above and continue " +
        "from there - do not repeat completed work.",
    });
    logger.info({ taskId: task.id, turns: task.turns }, "resuming task from checkpoint");
  } else if (isChat && chatId) {
    messages = [...conversations.load(chatId), { role: "user", content: task.goal }];
  } else {
    messages = [openingMessage(task)];
  }

  const result = await runAgent({
    mode: isChat ? "chat" : "autonomous",
    messages,
    ctx,
    onCheckpoint: (msgs, turns) => tasks.checkpoint(task.id, msgs, turns),
    ...(isChat ? { maxTurns: 25, timeoutMs: 10 * 60_000 } : {}),
  });

  if (isChat && chatId) {
    conversations.save(chatId, trimTranscript(result.messages));
  }

  const suffix: Record<typeof result.stoppedBecause, string | null> = {
    completed: null,
    turn_limit: "\n\n(I hit my turn limit for this task and stopped here.)",
    time_limit: "\n\n(I hit my time limit for this task and stopped here.)",
    refusal: `\n\n(I stopped: ${result.error ?? "declined"}.)`,
    error: `\n\n(I hit an error: ${result.error ?? "unknown"}.)`,
  };

  if (isChat) {
    await sendMessage((result.text || "(no reply)") + (suffix[result.stoppedBecause] ?? ""));
  } else if (!spokeToOwner || result.stoppedBecause !== "completed") {
    // Autonomous runs are supposed to report via message_owner. If one finishes
    // without doing so, or ends badly, surface it anyway rather than go silent.
    await sendMessage(
      `Task #${task.id} - ${task.goal.slice(0, 120)}\n\n` +
        (result.text || "(no output)") +
        (suffix[result.stoppedBecause] ?? ""),
    );
  }

  const ok = result.stoppedBecause === "completed";
  tasks.finish(task.id, ok ? "done" : "failed", {
    result: result.text.slice(0, 8000),
    ...(ok ? {} : { error: `${result.stoppedBecause}${result.error ? `: ${result.error}` : ""}` }),
  });
  if (task.schedule_id) schedules.markRun(task.schedule_id);

  events.log("task.finished", `${result.stoppedBecause} after ${result.turns} turns`, {
    taskId: task.id,
  });
  logger.info(
    { taskId: task.id, turns: result.turns, stopped: result.stoppedBecause },
    "task finished",
  );
}

let running = false;

/**
 * Single-concurrency worker. One task at a time is deliberate: the assistant
 * shares one mailbox, one calendar, and one approval channel, so parallel runs
 * would race each other and confuse the owner.
 */
export function startWorker(): void {
  running = true;
  void (async () => {
    logger.info("worker started");
    while (running) {
      const task = tasks.claimNext();
      if (!task) {
        await new Promise((r) => setTimeout(r, config.WORKER_POLL_MS));
        continue;
      }
      logger.info({ taskId: task.id, kind: task.kind }, "task claimed");
      try {
        await runTask(task);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ err, taskId: task.id }, "task crashed");
        tasks.finish(task.id, "failed", { error: message });
        await sendMessage(`Task #${task.id} crashed: ${message}`).catch(() => {});
      }
    }
    logger.info("worker stopped");
  })();
}

export function stopWorker(): void {
  running = false;
}
