import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

/** Everything a tool implementation is allowed to know about its caller. */
export interface ToolContext {
  taskId: number | null;
  chatId: string | null;
  /** Free-text progress line surfaced to the owner during long runs. */
  say: (message: string) => Promise<void>;
}

export interface ToolDef<S extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>> {
  name: string;
  description: string;
  schema: S;
  /**
   * Mutating tools change something outside this process (an email is sent, an
   * invite goes out) and therefore pass through the approval gate. Read-only
   * tools run unattended — that is what makes the assistant autonomous.
   */
  mutating?: boolean;
  /** One-line, human-readable description of the pending action for the gate. */
  approvalSummary?: (input: z.infer<S>) => string;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<string>;
}

export function defineTool<S extends z.ZodObject<z.ZodRawShape>>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Converts a tool definition into the wire shape the Messages API expects. */
export function toApiTool(def: ToolDef): Anthropic.Beta.BetaTool {
  const json = zodToJsonSchema(def.schema, { $refStrategy: "none" }) as Record<string, unknown>;
  delete json.$schema;
  return {
    name: def.name,
    description: def.description,
    input_schema: {
      ...json,
      type: "object",
      additionalProperties: false,
    } as Anthropic.Beta.BetaTool["input_schema"],
  };
}

/** Compact, model-friendly rendering of a zod validation failure. */
export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}
