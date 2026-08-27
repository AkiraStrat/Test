/**
 * One-off run from the terminal, without Telegram in the loop. Useful for
 * smoke-testing credentials and tools on a fresh box:
 *
 *   npm run ask -- "what is on my calendar tomorrow?"
 *
 * Mutating tools still need approval, and with no chat channel configured the
 * gate denies them automatically - so this is a read-only harness by design.
 */
import { runAgent } from "../src/agent/runner.js";
import { logger } from "../src/logger.js";

const goal = process.argv.slice(2).join(" ").trim();
if (!goal) {
  console.error('Usage: npm run ask -- "your question"');
  process.exit(1);
}

const result = await runAgent({
  mode: "chat",
  messages: [{ role: "user", content: goal }],
  ctx: {
    taskId: null,
    chatId: null,
    say: async (message) => {
      console.log(`\n[message_owner] ${message}\n`);
    },
  },
  maxTurns: 20,
});

console.log(`\n${"=".repeat(60)}\n`);
console.log(result.text || "(no output)");
console.log(`\n${"=".repeat(60)}`);
console.log(`turns: ${result.turns}  stopped: ${result.stoppedBecause}`);
if (result.error) console.log(`error: ${result.error}`);

logger.flush?.();
process.exit(result.stoppedBecause === "completed" ? 0 : 1);
