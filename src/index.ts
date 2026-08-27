import { config, features } from "./config.js";
import { logger } from "./logger.js";
import { tasks } from "./db/repos.js";
import { approvalBroker } from "./approvals.js";
import { replayPendingApprovals, sendMessage, startTelegram, stopTelegram } from "./channels/telegram.js";
import { seedDefaultRoutines, startScheduler, stopScheduler } from "./jobs/scheduler.js";
import { startWorker, stopWorker } from "./jobs/worker.js";
import { closeBrowser } from "./agent/tools/web.js";

/**
 * Everything runs in one process: the Telegram long-poller, the cron scheduler,
 * and the task worker. PM2 keeps it alive; SQLite makes a restart cheap.
 */
async function main(): Promise<void> {
  logger.info(
    {
      model: config.MODEL,
      effort: config.EFFORT,
      telegram: features.telegram,
      google: features.google,
      timezone: config.TIMEZONE,
    },
    "atlas starting",
  );

  if (!config.ANTHROPIC_API_KEY) {
    logger.warn(
      "ANTHROPIC_API_KEY is not set - the SDK will fall back to ANTHROPIC_AUTH_TOKEN or an " +
        "`ant auth login` profile. If neither exists, every run will fail.",
    );
  }

  const orphans = tasks.requeueOrphans();
  if (orphans > 0) logger.warn({ orphans }, "requeued tasks left running by a previous process");

  seedDefaultRoutines();
  approvalBroker.startSweeper();
  startTelegram();
  startScheduler();
  startWorker();

  await replayPendingApprovals().catch((err) =>
    logger.error({ err }, "failed to replay pending approvals"),
  );

  if (features.telegram && orphans > 0) {
    await sendMessage(`Restarted. ${orphans} task(s) picked up where they left off.`);
  }

  logger.info("atlas ready");
}

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");

  stopWorker();
  stopScheduler();
  stopTelegram();
  approvalBroker.stopSweeper();
  await closeBrowser();

  // The worker checkpoints after every turn, so an in-flight task is safe to
  // abandon here - it will be requeued and resumed on the next boot.
  setTimeout(() => process.exit(0), 1_000).unref();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (err) => logger.error({ err }, "unhandled rejection"));
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "uncaught exception");
  process.exit(1);
});

main().catch((err) => {
  logger.fatal({ err }, "failed to start");
  process.exit(1);
});
