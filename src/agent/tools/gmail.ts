import { z } from "zod";
import type { gmail_v1 } from "googleapis";
import { gmail } from "../../google/auth.js";
import { config } from "../../config.js";
import { defineTool } from "./types.js";

/* ------------------------------------------------------------- MIME utils */

function header(msg: gmail_v1.Schema$Message, name: string): string {
  const found = msg.payload?.headers?.find(
    (h) => h.name?.toLowerCase() === name.toLowerCase(),
  );
  return found?.value ?? "";
}

/** Walks the MIME tree and returns the best plain-text rendering we can find. */
function extractBody(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) {
    return Buffer.from(part.body.data, "base64url").toString("utf8");
  }
  if (part.parts?.length) {
    const plain = part.parts.map(extractBody).find((t) => t.trim().length > 0);
    if (plain) return plain;
  }
  if (part.mimeType === "text/html" && part.body?.data) {
    return Buffer.from(part.body.data, "base64url")
      .toString("utf8")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  return "";
}

/** RFC 2047 encoded-word, so non-ASCII subjects survive the wire. */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7F]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function buildRaw(input: {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const lines = [
    `To: ${input.to.join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    ...(config.OWNER_EMAIL ? [`From: ${config.OWNER_EMAIL}`] : []),
    `Subject: ${encodeHeader(input.subject)}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.references ?? input.inReplyTo}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    input.body,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

/* ------------------------------------------------------------------ tools */

export const gmailSearch = defineTool({
  name: "gmail_search",
  description:
    "Search the owner's Gmail using Gmail query syntax (e.g. 'is:unread newer_than:2d', " +
    "'from:alice@example.com has:attachment'). Returns thread summaries, not full bodies. " +
    "Use gmail_read_thread to read one.",
  schema: z.object({
    query: z.string().describe("Gmail search query"),
    max_results: z.number().int().min(1).max(50).default(15),
  }),
  async run(input) {
    const api = gmail();
    const list = await api.users.threads.list({
      userId: "me",
      q: input.query,
      maxResults: input.max_results,
    });
    const threads = list.data.threads ?? [];
    if (threads.length === 0) return `No threads match: ${input.query}`;

    const summaries = await Promise.all(
      threads.map(async (t) => {
        const detail = await api.users.threads.get({
          userId: "me",
          id: t.id!,
          format: "metadata",
          metadataHeaders: ["From", "To", "Subject", "Date"],
        });
        const messages = detail.data.messages ?? [];
        const first = messages[0];
        const last = messages[messages.length - 1];
        if (!first || !last) return null;
        return [
          `thread_id: ${t.id}`,
          `subject: ${header(first, "Subject") || "(no subject)"}`,
          `from: ${header(last, "From")}`,
          `date: ${header(last, "Date")}`,
          `messages: ${messages.length}`,
          `labels: ${(last.labelIds ?? []).join(", ")}`,
          `snippet: ${last.snippet ?? ""}`,
        ].join("\n");
      }),
    );
    return summaries.filter(Boolean).join("\n---\n");
  },
});

export const gmailReadThread = defineTool({
  name: "gmail_read_thread",
  description:
    "Read every message in one Gmail thread, including plain-text bodies. Use after gmail_search.",
  schema: z.object({
    thread_id: z.string(),
    max_chars_per_message: z.number().int().min(200).max(20000).default(4000),
  }),
  async run(input) {
    const api = gmail();
    const { data } = await api.users.threads.get({
      userId: "me",
      id: input.thread_id,
      format: "full",
    });
    const messages = data.messages ?? [];
    if (messages.length === 0) return `Thread ${input.thread_id} has no messages.`;

    return messages
      .map((m) =>
        [
          `message_id: ${m.id}`,
          `rfc822_message_id: ${header(m, "Message-ID")}`,
          `from: ${header(m, "From")}`,
          `to: ${header(m, "To")}`,
          `cc: ${header(m, "Cc")}`,
          `date: ${header(m, "Date")}`,
          `subject: ${header(m, "Subject")}`,
          "",
          truncate(extractBody(m.payload).trim() || m.snippet || "(empty)", input.max_chars_per_message),
        ].join("\n"),
      )
      .join("\n=== next message ===\n");
  },
});

export const gmailDraft = defineTool({
  name: "gmail_create_draft",
  description:
    "Create a Gmail draft. Drafts are never delivered, so this runs without approval — " +
    "prefer it when you want the owner to review wording before anything is sent. " +
    "Pass thread_id and in_reply_to to make it a reply within an existing thread.",
  schema: z.object({
    to: z.array(z.string()).min(1),
    subject: z.string(),
    body: z.string(),
    cc: z.array(z.string()).optional(),
    thread_id: z.string().optional(),
    in_reply_to: z.string().optional().describe("RFC822 Message-ID being replied to"),
  }),
  async run(input) {
    const api = gmail();
    const { data } = await api.users.drafts.create({
      userId: "me",
      requestBody: {
        message: {
          threadId: input.thread_id,
          raw: buildRaw({
            to: input.to,
            cc: input.cc,
            subject: input.subject,
            body: input.body,
            inReplyTo: input.in_reply_to,
          }),
        },
      },
    });
    return `Draft created (draft_id: ${data.id}). It is saved in Gmail and has NOT been sent.`;
  },
});

export const gmailSend = defineTool({
  name: "gmail_send",
  description:
    "Send an email from the owner's account. This leaves the building and always requires " +
    "the owner's approval. If you are unsure about wording or recipients, use gmail_create_draft instead.",
  mutating: true,
  approvalSummary: (i) =>
    `Send email to ${i.to.join(", ")}${i.cc?.length ? ` (cc ${i.cc.join(", ")})` : ""}\n` +
    `Subject: ${i.subject}\n\n${i.body.slice(0, 900)}${i.body.length > 900 ? "\n…" : ""}`,
  schema: z.object({
    to: z.array(z.string()).min(1),
    subject: z.string(),
    body: z.string(),
    cc: z.array(z.string()).optional(),
    thread_id: z.string().optional(),
    in_reply_to: z.string().optional().describe("RFC822 Message-ID being replied to"),
  }),
  async run(input) {
    const api = gmail();
    const { data } = await api.users.messages.send({
      userId: "me",
      requestBody: {
        threadId: input.thread_id,
        raw: buildRaw({
          to: input.to,
          cc: input.cc,
          subject: input.subject,
          body: input.body,
          inReplyTo: input.in_reply_to,
        }),
      },
    });
    return `Sent (message_id: ${data.id}) to ${input.to.join(", ")}.`;
  },
});

export const gmailLabel = defineTool({
  name: "gmail_modify_labels",
  description:
    "Add or remove labels on a thread — this is how you archive (remove INBOX), mark read " +
    "(remove UNREAD), star, or file into a label. Reversible and invisible to anyone outside " +
    "the mailbox, so it runs without approval. Label IDs are things like INBOX, UNREAD, " +
    "STARRED, IMPORTANT, or a custom label id from gmail_list_labels.",
  schema: z.object({
    thread_id: z.string(),
    add: z.array(z.string()).default([]),
    remove: z.array(z.string()).default([]),
  }),
  async run(input) {
    if (input.add.length === 0 && input.remove.length === 0) {
      return "Nothing to do: both add and remove were empty.";
    }
    const api = gmail();
    await api.users.threads.modify({
      userId: "me",
      id: input.thread_id,
      requestBody: { addLabelIds: input.add, removeLabelIds: input.remove },
    });
    return `Thread ${input.thread_id}: added [${input.add.join(", ")}], removed [${input.remove.join(", ")}].`;
  },
});

export const gmailListLabels = defineTool({
  name: "gmail_list_labels",
  description: "List the label ids and names available in the mailbox.",
  schema: z.object({}),
  async run() {
    const api = gmail();
    const { data } = await api.users.labels.list({ userId: "me" });
    return (data.labels ?? [])
      .map((l) => `${l.id}\t${l.name}\t(${l.type})`)
      .join("\n");
  },
});

export const gmailTools = [
  gmailSearch,
  gmailReadThread,
  gmailDraft,
  gmailSend,
  gmailLabel,
  gmailListLabels,
];
