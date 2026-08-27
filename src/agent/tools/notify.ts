import { z } from "zod";
import { defineTool } from "./types.js";

export const messageOwner = defineTool({
  name: "message_owner",
  description:
    "Send a message to the owner's chat. Use it to deliver a finished result during a long run, " +
    "to flag something that needs their attention, or to report that you are stopping and why. " +
    "For interactive conversation just reply normally — this tool is for reaching out from " +
    "background work the owner is not watching.",
  schema: z.object({
    message: z.string().min(1),
  }),
  async run(input, ctx) {
    await ctx.say(input.message);
    return "Delivered to the owner.";
  },
});

export const notifyTools = [messageOwner];
