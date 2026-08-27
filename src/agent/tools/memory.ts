import { z } from "zod";
import { memory } from "../../db/repos.js";
import { defineTool } from "./types.js";

/**
 * Durable facts about the owner and their world. The system prompt is rendered
 * with a snapshot of this table on every run, so anything written here changes
 * how the assistant behaves from the next run onwards.
 */
export const memoryWrite = defineTool({
  name: "memory_write",
  description:
    "Save a durable fact, preference, or standing instruction. Use a stable, descriptive key " +
    "(e.g. 'prefs.meeting_length', 'people.alice.role') — writing the same key again overwrites " +
    "it. Save things that will still matter next week, not scratch notes for the current task.",
  schema: z.object({
    key: z.string().min(1),
    value: z.string().min(1),
    category: z
      .enum(["preference", "person", "project", "routine", "general"])
      .default("general"),
  }),
  async run(input) {
    memory.set(input.key, input.value, input.category);
    return `Saved ${input.key}.`;
  },
});

export const memorySearch = defineTool({
  name: "memory_search",
  description:
    "Search saved memory by substring across keys and values. The system prompt already " +
    "contains a snapshot, so use this only to dig for something not shown there.",
  schema: z.object({
    query: z.string(),
    limit: z.number().int().min(1).max(100).default(25),
  }),
  async run(input) {
    const hits = memory.search(input.query, input.limit);
    if (hits.length === 0) return `No memory entries match "${input.query}".`;
    return hits.map((h) => `[${h.category}] ${h.key} = ${h.value}`).join("\n");
  },
});

export const memoryForget = defineTool({
  name: "memory_forget",
  description: "Delete a memory entry that is wrong or no longer true.",
  schema: z.object({ key: z.string() }),
  async run(input) {
    return memory.delete(input.key) ? `Forgot ${input.key}.` : `No entry named ${input.key}.`;
  },
});

export const memoryTools = [memoryWrite, memorySearch, memoryForget];
