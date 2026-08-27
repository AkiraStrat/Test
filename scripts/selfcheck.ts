/**
 * Offline wiring check. Exercises the tool registry, the approval gate, and the
 * task queue without calling the Claude API or touching Google, so it is safe
 * (and free) to run on a fresh box before pointing real credentials at it:
 *
 *   DATA_DIR=./data/selfcheck npm run check
 *
 * Use a throwaway DATA_DIR - it writes test rows into whichever database it finds.
 */
import { apiTools, executeTool, localTools } from "../src/agent/tools/index.js";
import { approvalBroker } from "../src/approvals.js";
import { features } from "../src/config.js";
import { conversations, schedules, tasks } from "../src/db/repos.js";

const ctx = { taskId: null, chatId: null, say: async (m: string) => console.log("  say:", m) };

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "pass" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

console.log("\n-- tool registry --");
// Gmail and Calendar are only registered when Google credentials are present,
// so the expected count depends on how far the box has been configured.
check(
  "tools registered",
  localTools.length >= (features.google ? 21 : 10),
  `${localTools.length} local, ${apiTools.length} sent to the API` +
    (features.google ? "" : " - Google is unconfigured, so Gmail/Calendar are absent"),
);
const malformed = apiTools.filter(
  (t) => !("type" in t) && (t as { input_schema?: { type?: string } }).input_schema?.type !== "object",
);
check("every custom tool has an object input_schema", malformed.length === 0);
const memWrite = apiTools.find((t) => "name" in t && t.name === "memory_write") as
  | { input_schema: { properties?: Record<string, unknown>; required?: string[] } }
  | undefined;
check("zod converts to JSON Schema", Boolean(memWrite?.input_schema?.properties?.key));
check("no $schema key leaks to the API", !JSON.stringify(apiTools).includes('"$schema"'));
check("tool names are unique", new Set(localTools.map((t) => t.name)).size === localTools.length);

console.log("\n-- tool execution --");
const written = await executeTool(
  "memory_write",
  { key: "selfcheck.marker", value: "ok", category: "general" },
  ctx,
);
check("read-only tool runs", !written.isError, written.content);
const found = await executeTool("memory_search", { query: "selfcheck" }, ctx);
check("memory round-trips", found.content.includes("selfcheck.marker"));

const badInput = await executeTool("memory_write", { key: 123 }, ctx);
check(
  "invalid input returns an error result rather than throwing",
  badInput.isError && badInput.content.includes("Invalid input"),
);
check("unknown tool returns an error result", (await executeTool("does_not_exist", {}, ctx)).isError);

console.log("\n-- approval gate --");
// With no notification channel wired up there is nobody to ask, so the gate
// must deny rather than block forever. This is the fail-safe that keeps an
// unattended box from hanging on its first mutating call.
const denied = await approvalBroker.request({
  taskId: null,
  toolName: "selfcheck_probe",
  summary: "selfcheck probe - should be denied automatically",
  payload: {},
});
check("gate denies when no approval channel is configured", denied.decision === "denied", denied.reason);

const mutating = localTools.filter((t) => t.mutating).map((t) => t.name);
if (features.google) {
  check("mutating tools are marked for the gate", mutating.length >= 4, mutating.join(", "));
  const gated = await executeTool(
    "gmail_send",
    { to: ["nobody@example.invalid"], subject: "selfcheck", body: "selfcheck" },
    ctx,
  );
  check("gmail_send is blocked by the gate", gated.content.includes("did NOT happen"));
} else {
  console.log("skip  gmail_send gating - Google is unconfigured");
}

console.log("\n-- task queue --");
const queued = tasks.enqueue({ kind: "job", goal: "selfcheck", origin: "selfcheck" });
const claimed = tasks.claimNext();
check("claimNext returns the queued task", claimed?.id === queued.id);
check("a claimed task cannot be claimed twice", tasks.claimNext() === undefined);
tasks.checkpoint(queued.id, [{ role: "user", content: "checkpoint" }], 3);
check(
  "checkpoints persist",
  JSON.parse(tasks.get(queued.id)!.transcript!)[0].content === "checkpoint",
);
tasks.finish(queued.id, "done", { result: "ok" });
check("finish records terminal state", tasks.get(queued.id)!.status === "done");

const orphan = tasks.enqueue({ kind: "job", goal: "orphan", origin: "selfcheck" });
tasks.claimNext();
check(
  "a crash-orphaned task is requeued",
  tasks.requeueOrphans() >= 1 && tasks.get(orphan.id)!.status === "pending",
);
tasks.claimNext();
tasks.finish(orphan.id, "cancelled");

tasks.enqueue({ kind: "followup", goal: "later", runAfter: new Date(Date.now() + 3_600_000) });
check("a future run_after is not yet claimable", tasks.claimNext() === undefined);

console.log("\n-- routines and conversations --");
schedules.upsert("selfcheck", "0 9 * * *", "first");
schedules.upsert("selfcheck", "0 10 * * *", "second");
const routines = schedules.list().filter((r) => r.name === "selfcheck");
check("upsert updates rather than duplicating", routines.length === 1 && routines[0]!.cron === "0 10 * * *");
schedules.remove("selfcheck");

conversations.save("selfcheck", [{ role: "user", content: "hello" }]);
check("conversation transcripts round-trip", conversations.load("selfcheck")[0]?.content === "hello");
conversations.clear("selfcheck");

console.log(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
