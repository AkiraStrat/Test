import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { config, features } from "../../config.js";
import { logger } from "../../logger.js";
import { events } from "../../db/repos.js";
import { approvalBroker } from "../../approvals.js";
import { formatZodError, toApiTool, type ToolContext, type ToolDef } from "./types.js";
import { gmailTools } from "./gmail.js";
import { calendarTools } from "./calendar.js";
import { webTools } from "./web.js";
import { memoryTools } from "./memory.js";
import { selfTools } from "./self.js";
import { notifyTools } from "./notify.js";

/**
 * Tool order is deliberately stable and feature-gated at boot rather than per
 * request: the tool block is the first thing in the cached prefix, so a set
 * that changes between calls would invalidate the prompt cache every time.
 */
export const localTools: ToolDef[] = [
  ...notifyTools,
  ...memoryTools,
  ...selfTools,
  ...webTools,
  ...(features.google ? [...gmailTools, ...calendarTools] : []),
] as ToolDef[];

if (!features.google) {
  logger.warn("Google credentials absent — Gmail and Calendar tools are disabled");
}

const byName = new Map(localTools.map((t) => [t.name, t]));

/** Server-side tools run on Anthropic's infrastructure; they have no `run`. */
const serverTools: Anthropic.Beta.BetaToolUnion[] = config.ENABLE_WEB_SEARCH
  ? [
      { type: "web_search_20260209", name: "web_search", max_uses: 12 },
      { type: "web_fetch_20260209", name: "web_fetch", max_uses: 12 },
    ]
  : [];

export const apiTools: Anthropic.Beta.BetaToolUnion[] = [
  ...localTools.map(toApiTool),
  ...serverTools,
];

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/**
 * Validates, gates, and executes one tool call. Every failure path returns a
 * message the model can act on rather than throwing — a crashed tool should
 * cost one turn, not the whole run.
 */
export async function executeTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const tool = byName.get(name);
  if (!tool) {
    return { content: `Unknown tool '${name}'.`, isError: true };
  }

  const parsed = tool.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      content: `Invalid input for ${name}: ${formatZodError(parsed.error as z.ZodError)}`,
      isError: true,
    };
  }
  const input = parsed.data;

  if (tool.mutating) {
    const summary = tool.approvalSummary
      ? tool.approvalSummary(input)
      : `${name} with ${JSON.stringify(input).slice(0, 500)}`;
    const { decision, reason } = await approvalBroker.request({
      taskId: ctx.taskId,
      toolName: name,
      summary,
      payload: input,
    });
    if (decision !== "approved") {
      const detail =
        decision === "expired"
          ? "The owner did not respond in time"
          : `The owner declined${reason ? `: ${reason}` : ""}`;
      return {
        content:
          `${detail}. This action did NOT happen. Do not retry the same call — either take a ` +
          `different approach (a draft the owner can review, for instance) or stop and explain ` +
          `what you would have done.`,
        isError: false,
      };
    }
  }

  const started = Date.now();
  try {
    const content = await tool.run(input, ctx);
    events.log("tool.ok", name, {
      taskId: ctx.taskId,
      data: { ms: Date.now() - started },
    });
    return { content: content || "(no output)", isError: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, tool: name }, "tool failed");
    events.log("tool.error", `${name}: ${message}`, { taskId: ctx.taskId });
    return { content: `${name} failed: ${message}`, isError: true };
  }
}

export type { ToolContext, ToolDef };
