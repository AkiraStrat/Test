import { z } from "zod";
import type { calendar_v3 } from "googleapis";
import { calendar } from "../../google/auth.js";
import { config } from "../../config.js";
import { defineTool } from "./types.js";

function describe(e: calendar_v3.Schema$Event): string {
  const start = e.start?.dateTime ?? e.start?.date ?? "?";
  const end = e.end?.dateTime ?? e.end?.date ?? "?";
  const attendees = (e.attendees ?? [])
    .map((a) => `${a.email}${a.responseStatus ? ` (${a.responseStatus})` : ""}`)
    .join(", ");
  return [
    `event_id: ${e.id}`,
    `title: ${e.summary ?? "(untitled)"}`,
    `when: ${start} → ${end}`,
    e.location ? `location: ${e.location}` : null,
    attendees ? `attendees: ${attendees}` : null,
    e.status ? `status: ${e.status}` : null,
    e.description ? `notes: ${e.description.slice(0, 500)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

const timeField = z
  .string()
  .describe("RFC3339 timestamp, e.g. 2026-09-01T14:00:00-07:00, or YYYY-MM-DD for all-day");

function toEventTime(value: string): calendar_v3.Schema$EventDateTime {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? { date: value }
    : { dateTime: value, timeZone: config.TIMEZONE };
}

export const calendarList = defineTool({
  name: "calendar_list_events",
  description:
    "List calendar events in a time window. Use this before proposing or moving anything so " +
    "you are reasoning about the real schedule rather than assumptions.",
  schema: z.object({
    time_min: timeField.describe("Start of window (inclusive)"),
    time_max: timeField.describe("End of window (exclusive)"),
    calendar_id: z.string().default("primary"),
    query: z.string().optional().describe("Free-text filter"),
    max_results: z.number().int().min(1).max(100).default(50),
  }),
  async run(input) {
    const api = calendar();
    const { data } = await api.events.list({
      calendarId: input.calendar_id,
      timeMin: new Date(input.time_min).toISOString(),
      timeMax: new Date(input.time_max).toISOString(),
      q: input.query,
      maxResults: input.max_results,
      singleEvents: true,
      orderBy: "startTime",
    });
    const items = data.items ?? [];
    if (items.length === 0) return `No events between ${input.time_min} and ${input.time_max}.`;
    return `Timezone: ${config.TIMEZONE}\n\n${items.map(describe).join("\n---\n")}`;
  },
});

export const calendarFreeBusy = defineTool({
  name: "calendar_find_free_slots",
  description:
    "Return busy blocks across one or more calendars in a window, so you can pick a time that " +
    "actually works. Gaps between the returned blocks are free.",
  schema: z.object({
    time_min: timeField,
    time_max: timeField,
    calendar_ids: z.array(z.string()).default(["primary"]),
  }),
  async run(input) {
    const api = calendar();
    const { data } = await api.freebusy.query({
      requestBody: {
        timeMin: new Date(input.time_min).toISOString(),
        timeMax: new Date(input.time_max).toISOString(),
        timeZone: config.TIMEZONE,
        items: input.calendar_ids.map((id) => ({ id })),
      },
    });
    const lines: string[] = [`Timezone: ${config.TIMEZONE}`];
    for (const [id, cal] of Object.entries(data.calendars ?? {})) {
      const busy = (cal.busy ?? []).map((b) => `  ${b.start} → ${b.end}`);
      lines.push(`${id}: ${busy.length ? "\n" + busy.join("\n") : "completely free"}`);
      for (const err of cal.errors ?? []) lines.push(`  error: ${err.reason}`);
    }
    return lines.join("\n");
  },
});

export const calendarCreate = defineTool({
  name: "calendar_create_event",
  description:
    "Create a calendar event. If attendees are given, Google emails them an invitation, so " +
    "this requires approval. Always check availability first with calendar_find_free_slots.",
  mutating: true,
  approvalSummary: (i) =>
    `Create event "${i.title}"\n${i.start} → ${i.end}` +
    (i.attendees?.length ? `\nInvites: ${i.attendees.join(", ")}` : "\nNo attendees (private hold)") +
    (i.location ? `\nLocation: ${i.location}` : ""),
  schema: z.object({
    title: z.string(),
    start: timeField,
    end: timeField,
    attendees: z.array(z.string()).optional(),
    description: z.string().optional(),
    location: z.string().optional(),
    calendar_id: z.string().default("primary"),
  }),
  async run(input) {
    const api = calendar();
    const { data } = await api.events.insert({
      calendarId: input.calendar_id,
      sendUpdates: input.attendees?.length ? "all" : "none",
      requestBody: {
        summary: input.title,
        description: input.description,
        location: input.location,
        start: toEventTime(input.start),
        end: toEventTime(input.end),
        attendees: input.attendees?.map((email) => ({ email })),
      },
    });
    return `Created event ${data.id}: ${data.summary} (${data.htmlLink}).`;
  },
});

export const calendarUpdate = defineTool({
  name: "calendar_update_event",
  description:
    "Move or edit an existing event. Attendees are notified, so this requires approval. " +
    "Only the fields you pass are changed.",
  mutating: true,
  approvalSummary: (i) =>
    `Update event ${i.event_id}\n` +
    Object.entries(i)
      .filter(([k, v]) => v !== undefined && k !== "event_id" && k !== "calendar_id")
      .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)
      .join("\n"),
  schema: z.object({
    event_id: z.string(),
    title: z.string().optional(),
    start: timeField.optional(),
    end: timeField.optional(),
    description: z.string().optional(),
    location: z.string().optional(),
    attendees: z.array(z.string()).optional(),
    calendar_id: z.string().default("primary"),
  }),
  async run(input) {
    const api = calendar();
    const { data } = await api.events.patch({
      calendarId: input.calendar_id,
      eventId: input.event_id,
      sendUpdates: "all",
      requestBody: {
        ...(input.title !== undefined ? { summary: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.start !== undefined ? { start: toEventTime(input.start) } : {}),
        ...(input.end !== undefined ? { end: toEventTime(input.end) } : {}),
        ...(input.attendees !== undefined
          ? { attendees: input.attendees.map((email) => ({ email })) }
          : {}),
      },
    });
    return `Updated event ${data.id}: ${data.summary} (${data.start?.dateTime ?? data.start?.date}).`;
  },
});

export const calendarDelete = defineTool({
  name: "calendar_delete_event",
  description: "Cancel an event. Attendees are notified, so this requires approval.",
  mutating: true,
  approvalSummary: (i) => `Cancel event ${i.event_id} on calendar ${i.calendar_id}`,
  schema: z.object({
    event_id: z.string(),
    calendar_id: z.string().default("primary"),
  }),
  async run(input) {
    const api = calendar();
    await api.events.delete({
      calendarId: input.calendar_id,
      eventId: input.event_id,
      sendUpdates: "all",
    });
    return `Deleted event ${input.event_id}.`;
  },
});

export const calendarTools = [
  calendarList,
  calendarFreeBusy,
  calendarCreate,
  calendarUpdate,
  calendarDelete,
];
