import { config, features } from "../config.js";
import { logger } from "../logger.js";
import { approvalBroker } from "../approvals.js";
import { approvals, conversations, kv, schedules, tasks, type Approval } from "../db/repos.js";

const API = `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}`;
const MAX_LEN = 4000; // Telegram's hard limit is 4096; leave headroom for suffixes.

interface InlineButton {
  text: string;
  callback_data: string;
}

async function call<T = unknown>(method: string, body: unknown): Promise<T | null> {
  try {
    const res = await fetch(`${API}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!json.ok) {
      logger.error({ method, description: json.description }, "telegram api error");
      return null;
    }
    return json.result ?? null;
  } catch (err) {
    logger.error({ err, method }, "telegram request failed");
    return null;
  }
}

function chunk(text: string): string[] {
  if (text.length <= MAX_LEN) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_LEN) {
    // Prefer breaking on a blank line, then a newline, then anywhere.
    const window = rest.slice(0, MAX_LEN);
    const cut =
      window.lastIndexOf("\n\n") > MAX_LEN * 0.5
        ? window.lastIndexOf("\n\n")
        : window.lastIndexOf("\n") > MAX_LEN * 0.5
          ? window.lastIndexOf("\n")
          : MAX_LEN;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function sendMessage(
  text: string,
  opts: { chatId?: string; buttons?: InlineButton[][] } = {},
): Promise<void> {
  if (!features.telegram) {
    logger.info({ text: text.slice(0, 200) }, "telegram disabled; message not delivered");
    return;
  }
  const chatId = opts.chatId ?? config.TELEGRAM_OWNER_CHAT_ID;
  const parts = chunk(text.trim() || "(empty)");
  for (const [i, part] of parts.entries()) {
    const isLast = i === parts.length - 1;
    await call("sendMessage", {
      chat_id: chatId,
      text: part,
      disable_web_page_preview: true,
      ...(isLast && opts.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
    });
  }
}

/* -------------------------------------------------------- approval surface */

async function deliverApproval(approval: Approval): Promise<void> {
  await sendMessage(
    `Approval needed — ${approval.tool_name}` +
      (approval.task_id ? ` (task #${approval.task_id})` : "") +
      `\n\n${approval.summary}\n\nExpires ${approval.expires_at} UTC.`,
    {
      buttons: [
        [
          { text: "Approve", callback_data: `ap:${approval.id}:y` },
          { text: "Deny", callback_data: `ap:${approval.id}:n` },
        ],
      ],
    },
  );
}

/* ---------------------------------------------------------------- commands */

const HELP = `Commands:
/status    queue and approval summary
/tasks     recent task history
/routines  recurring routines
/pending   approvals still waiting
/run <goal>  start an autonomous task now
/reset     clear the conversation history (memory is kept)
/help      this message

Anything else is just a message to me.`;

function handleCommand(text: string): string | null {
  const [command, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ");

  switch (command) {
    case "/help":
    case "/start":
      return HELP;

    case "/status": {
      const counts = tasks.countByStatus();
      const pending = approvals.pending().length;
      const routines = schedules.list().filter((r) => r.enabled).length;
      return [
        "Tasks: " +
          (Object.entries(counts)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ") || "none yet"),
        `Approvals waiting: ${pending}`,
        `Active routines: ${routines}`,
      ].join("\n");
    }

    case "/tasks":
      return (
        tasks
          .recent(10)
          .map(
            (t) =>
              `#${t.id} [${t.status}] ${t.kind} — ${t.goal.slice(0, 120)}` +
              (t.error ? `\n    error: ${t.error.slice(0, 160)}` : ""),
          )
          .join("\n") || "No tasks yet."
      );

    case "/routines":
      return (
        schedules
          .list()
          .map((r) => `${r.enabled ? "on " : "off"} ${r.name} — ${r.cron}\n    ${r.goal.slice(0, 160)}`)
          .join("\n") || "No routines configured."
      );

    case "/pending": {
      const list = approvals.pending();
      if (list.length === 0) return "Nothing waiting on you.";
      return list.map((a) => `#${a.id} ${a.tool_name}: ${a.summary.slice(0, 200)}`).join("\n---\n");
    }

    case "/run": {
      if (!arg) return "Give me a goal: /run summarise everything unread from this week";
      const task = tasks.enqueue({ kind: "job", goal: arg, origin: "owner", priority: 50 });
      return `Queued task #${task.id}. I'll message you when it's done.`;
    }

    case "/reset":
      conversations.clear(config.TELEGRAM_OWNER_CHAT_ID!);
      return "Conversation cleared. Saved memory is untouched.";

    default:
      return command?.startsWith("/") ? `Unknown command ${command}.\n\n${HELP}` : null;
  }
}

/* ---------------------------------------------------------------- polling */

interface Update {
  update_id: number;
  message?: { chat: { id: number }; text?: string; from?: { id: number } };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number };
    message?: { chat: { id: number }; message_id: number; text?: string };
  };
}

async function handleCallback(cb: NonNullable<Update["callback_query"]>): Promise<void> {
  const owner = String(cb.from.id) === config.TELEGRAM_OWNER_CHAT_ID;
  if (!owner) {
    await call("answerCallbackQuery", { callback_query_id: cb.id, text: "Not authorised." });
    return;
  }

  const match = /^ap:(\d+):(y|n)$/.exec(cb.data ?? "");
  if (!match) {
    await call("answerCallbackQuery", { callback_query_id: cb.id });
    return;
  }

  const id = Number(match[1]);
  const decision = match[2] === "y" ? "approved" : "denied";
  const updated = approvalBroker.decide(id, decision, "decided in Telegram");
  const outcome = updated
    ? decision === "approved"
      ? "Approved."
      : "Denied."
    : "Already resolved or expired.";

  await call("answerCallbackQuery", { callback_query_id: cb.id, text: outcome });
  if (cb.message) {
    // Rewrite the card so the buttons cannot be pressed twice.
    await call("editMessageText", {
      chat_id: cb.message.chat.id,
      message_id: cb.message.message_id,
      text: `${cb.message.text ?? `Approval #${id}`}\n\n→ ${outcome}`,
      reply_markup: { inline_keyboard: [] },
    });
  }
}

async function handleUpdate(update: Update): Promise<void> {
  if (update.callback_query) {
    await handleCallback(update.callback_query);
    return;
  }

  const msg = update.message;
  const text = msg?.text?.trim();
  if (!msg || !text) return;

  if (String(msg.chat.id) !== config.TELEGRAM_OWNER_CHAT_ID) {
    logger.warn({ chatId: msg.chat.id }, "ignoring message from non-owner chat");
    return;
  }

  const reply = handleCommand(text);
  if (reply !== null) {
    await sendMessage(reply);
    return;
  }

  // Conversation is highest priority — the owner is sitting there waiting.
  tasks.enqueue({
    kind: "chat",
    goal: text,
    origin: "owner",
    priority: 1,
    chatId: String(msg.chat.id),
  });
}

let running = false;

export function startTelegram(): void {
  if (!features.telegram) {
    logger.warn("TELEGRAM_BOT_TOKEN/TELEGRAM_OWNER_CHAT_ID not set — chat channel disabled");
    return;
  }

  approvalBroker.setNotifier(deliverApproval);
  running = true;

  void (async () => {
    logger.info("telegram long-poll started");
    while (running) {
      const offset = Number(kv.get("telegram.offset") ?? 0);
      const updates = await call<Update[]>("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message", "callback_query"],
      });

      if (!updates) {
        // Network blip or API error: back off rather than hammering.
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }

      for (const update of updates) {
        // Advance the offset before handling, so one poisonous update cannot
        // wedge the poller in a permanent retry loop.
        kv.set("telegram.offset", String(update.update_id + 1));
        try {
          await handleUpdate(update);
        } catch (err) {
          logger.error({ err, updateId: update.update_id }, "failed to handle update");
        }
      }
    }
  })();
}

export function stopTelegram(): void {
  running = false;
}

/** Re-announces anything still waiting after a restart. */
export async function replayPendingApprovals(): Promise<void> {
  const pending = approvals.pending();
  if (pending.length === 0) return;
  await sendMessage(`Picking up after a restart — ${pending.length} approval(s) still waiting.`);
  for (const approval of pending) await deliverApproval(approval);
}
