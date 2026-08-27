import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { events } from "../db/repos.js";
import { apiTools, executeTool, type ToolContext } from "./tools/index.js";
import { CORE_PROMPT, systemPrompt } from "./prompt.js";

export const client = new Anthropic();

export type StopCause =
  | "completed"
  | "turn_limit"
  | "time_limit"
  | "refusal"
  | "error";

export interface RunResult {
  text: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  turns: number;
  stoppedBecause: StopCause;
  error?: string;
}

export interface RunOptions {
  mode: "chat" | "autonomous";
  messages: Anthropic.Beta.BetaMessageParam[];
  ctx: ToolContext;
  /** Called after every model turn so callers can persist a resumable checkpoint. */
  onCheckpoint?: (messages: Anthropic.Beta.BetaMessageParam[], turns: number) => void;
  maxTurns?: number;
  timeoutMs?: number;
}

/** Optional betas, in the order we drop them if the API rejects the combination. */
function betaFlags(): string[] {
  return [
    ...(config.ENABLE_COMPACTION ? ["compact-2026-01-12"] : []),
    ...(config.ENABLE_TASK_BUDGET ? ["task-budgets-2026-03-13"] : []),
    ...(config.ENABLE_REFUSAL_FALLBACK ? ["server-side-fallback-2026-06-01"] : []),
  ];
}

function textOf(message: Anthropic.Beta.BetaMessage): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/**
 * One model turn. Kept separate so the beta-degradation retry below can re-run
 * exactly the same request with a smaller feature set.
 */
async function turn(
  messages: Anthropic.Beta.BetaMessageParam[],
  mode: "chat" | "autonomous",
  betas: string[],
): Promise<Anthropic.Beta.BetaMessage> {
  const wantsBudget = betas.includes("task-budgets-2026-03-13");
  const stream = client.beta.messages.stream({
    model: config.MODEL,
    max_tokens: config.MAX_TOKENS,
    betas,
    // The frozen half of the prompt carries the cache breakpoint; the volatile
    // half (clock, memory snapshot) follows it and is re-read each turn.
    system: [
      { type: "text", text: CORE_PROMPT, cache_control: { type: "ephemeral" } },
      { type: "text", text: systemPrompt(mode) },
    ],
    messages,
    tools: apiTools,
    thinking: { type: "adaptive" },
    output_config: {
      effort: config.EFFORT,
      ...(wantsBudget
        ? { task_budget: { type: "tokens" as const, total: Math.max(20_000, config.TASK_BUDGET_TOKENS) } }
        : {}),
    },
    ...(betas.includes("compact-2026-01-12")
      ? { context_management: { edits: [{ type: "compact_20260112" as const }] } }
      : {}),
    ...(betas.includes("server-side-fallback-2026-06-01")
      ? { fallbacks: [{ model: config.FALLBACK_MODEL }] }
      : {}),
  });
  return stream.finalMessage();
}

/**
 * The agent loop. Written by hand rather than with the SDK tool runner because
 * every turn has to be checkpointed to SQLite in a form that can be replayed
 * after the process dies — the runner owns its transcript internally, this loop
 * hands it back after each turn.
 */
export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const messages = [...opts.messages];
  const maxTurns = opts.maxTurns ?? config.MAX_TURNS_PER_RUN;
  const deadline = Date.now() + (opts.timeoutMs ?? config.RUN_TIMEOUT_MIN * 60_000);
  let betas = betaFlags();
  let turns = 0;
  let lastText = "";

  while (true) {
    if (turns >= maxTurns) {
      return { text: lastText, messages, turns, stoppedBecause: "turn_limit" };
    }
    if (Date.now() > deadline) {
      return { text: lastText, messages, turns, stoppedBecause: "time_limit" };
    }

    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await turn(messages, opts.mode, betas);
    } catch (err) {
      // A rejected beta combination should degrade, not kill the run.
      if (err instanceof Anthropic.BadRequestError && betas.length > 0) {
        logger.warn(
          { err: err.message, betas },
          "request rejected with optional betas; retrying without them",
        );
        events.log("agent.beta_downgrade", err.message, { taskId: opts.ctx.taskId });
        betas = [];
        continue;
      }
      const detail = err instanceof Error ? err.message : String(err);
      logger.error({ err }, "model turn failed");
      return { text: lastText, messages, turns, stoppedBecause: "error", error: detail };
    }

    turns += 1;
    // Assistant content is pushed back verbatim: thinking and compaction blocks
    // must survive the round trip untouched.
    messages.push({ role: "assistant", content: message.content });
    const text = textOf(message);
    if (text) lastText = text;
    opts.onCheckpoint?.(messages, turns);

    if (message.stop_reason === "refusal") {
      const detail = message.stop_details
        ? `${message.stop_details.category ?? "unspecified"}: ${message.stop_details.explanation ?? ""}`
        : "no detail provided";
      return { text: lastText, messages, turns, stoppedBecause: "refusal", error: detail };
    }

    // A server-side tool hit its own iteration limit — re-send to let it continue.
    if (message.stop_reason === "pause_turn") continue;

    if (message.stop_reason === "max_tokens") {
      messages.push({
        role: "user",
        content:
          "Your previous turn was cut off at the output limit. Continue from where you stopped, " +
          "more concisely.",
      });
      opts.onCheckpoint?.(messages, turns);
      continue;
    }

    const calls = message.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
    );
    if (calls.length === 0) {
      return { text: lastText, messages, turns, stoppedBecause: "completed" };
    }

    // Parallel calls run concurrently and every result goes back in a single
    // user message — splitting them teaches the model to stop parallelising.
    const results = await Promise.all(
      calls.map(async (call): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
        logger.info({ tool: call.name, taskId: opts.ctx.taskId }, "tool call");
        const outcome = await executeTool(call.name, call.input, opts.ctx);
        return {
          type: "tool_result",
          tool_use_id: call.id,
          content: outcome.content,
          ...(outcome.isError ? { is_error: true } : {}),
        };
      }),
    );

    messages.push({ role: "user", content: results });
    opts.onCheckpoint?.(messages, turns);
  }
}
