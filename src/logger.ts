import pino from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.LOG_LEVEL,
  base: undefined,
  redact: {
    paths: [
      "*.apiKey",
      "*.api_key",
      "*.token",
      "*.refresh_token",
      "*.access_token",
      "*.authorization",
      "ANTHROPIC_API_KEY",
      "TELEGRAM_BOT_TOKEN",
      "GOOGLE_REFRESH_TOKEN",
      "GOOGLE_CLIENT_SECRET",
    ],
    censor: "[redacted]",
  },
  ...(config.NODE_ENV !== "production"
    ? { transport: { target: "pino-pretty", options: { colorize: true } } }
    : {}),
});

export type Logger = typeof logger;
