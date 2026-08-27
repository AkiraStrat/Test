import "dotenv/config";
import { z } from "zod";

/**
 * All configuration is environment-driven so the same build can run on a laptop
 * and on EC2 with nothing but a different .env file. Parsing happens once, at
 * boot, so a missing secret is a startup crash rather than a 3am tool failure.
 */
const bool = (dflt: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? dflt : v === "true" || v === "1"));

const int = (dflt: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? dflt : Number(v)))
    .pipe(z.number().int());

const schema = z.object({
  NODE_ENV: z.string().default("production"),
  LOG_LEVEL: z.string().default("info"),
  DATA_DIR: z.string().default("./data"),

  // --- Claude ---
  ANTHROPIC_API_KEY: z.string().optional(),
  MODEL: z.string().default("claude-opus-5"),
  FALLBACK_MODEL: z.string().default("claude-opus-4-8"),
  EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("xhigh"),
  MAX_TOKENS: int(64000),
  /** Advisory token ceiling per autonomous run so a task paces itself. Min 20000. */
  TASK_BUDGET_TOKENS: int(120000),
  /** Hard stop: how many model turns one task may take before it is parked. */
  MAX_TURNS_PER_RUN: int(60),
  ENABLE_COMPACTION: bool(true),
  ENABLE_TASK_BUDGET: bool(true),
  ENABLE_REFUSAL_FALLBACK: bool(true),
  ENABLE_WEB_SEARCH: bool(true),

  // --- Telegram (the only client surface) ---
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  /** Only this chat id may talk to the assistant. Everything else is dropped. */
  TELEGRAM_OWNER_CHAT_ID: z.string().optional(),

  // --- Google (Gmail + Calendar) ---
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().default("http://localhost:5544/oauth2callback"),
  OWNER_EMAIL: z.string().optional(),
  TIMEZONE: z.string().default("UTC"),

  // --- Autonomy / safety ---
  /** Minutes an approval request waits before it auto-denies. */
  APPROVAL_TIMEOUT_MIN: int(120),
  /** Tools listed here skip the approval gate. Comma separated. */
  AUTO_APPROVE_TOOLS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  /** How often the worker looks for queued work, in ms. */
  WORKER_POLL_MS: int(5000),
  /** Wall-clock ceiling for a single autonomous run, in minutes. */
  RUN_TIMEOUT_MIN: int(45),

  // --- Playwright ---
  BROWSER_HEADLESS: bool(true),
  BROWSER_TIMEOUT_MS: int(30000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;

/** Features degrade rather than crash when their credentials are absent. */
export const features = {
  telegram: Boolean(config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_OWNER_CHAT_ID),
  google: Boolean(
    config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.GOOGLE_REFRESH_TOKEN,
  ),
};
