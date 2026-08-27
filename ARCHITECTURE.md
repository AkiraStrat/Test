# Architecture

Notes on why Atlas is built the way it is. The decisions worth arguing with are
here rather than buried in comments.

## The shape

One Node process, kept alive by PM2, holding three loops:

- **Telegram long-poller** — reads updates, drops anything not from the owner,
  turns messages into tasks and button presses into approval decisions.
- **Scheduler** — cron routines read from SQLite, re-synced every 30 seconds.
- **Worker** — claims one task at a time and runs the agent loop against it.

They communicate only through SQLite. Nothing is held in memory that matters
after a crash.

## Why the Claude API and a hand-written loop

There were four options for the agent harness:

| Option | Why not |
|---|---|
| **Managed Agents** | Anthropic hosts the loop *and* a sandbox. The sandbox is the value, and Atlas doesn't want one — its tools reach *out* to Gmail, Calendar, and a browser on your own box, holding your own OAuth credentials. Paying for hosted compute you don't use, and losing local credential custody, is the wrong trade here. |
| **Claude Agent SDK** | Claude Code as a library: file editing, bash, a coding harness. A personal assistant needs none of it. |
| **SDK Tool Runner** | The right shape, and the recommended default — but it owns the transcript internally. |
| **Manual loop** | What we use. |

The deciding requirement was **resumption**. An autonomous run can be forty
turns long and span an hour of wall-clock; the box will be restarted mid-run by
a deploy, a reboot, or PM2's memory ceiling. Atlas persists the full
`messages[]` to SQLite after *every* turn, so a restart replays into the exact
state the run was in. The tool runner drives the loop for you, which means it
also holds the transcript — you'd be reconstructing what you already had. The
manual loop hands the array back after each turn (`runner.ts`, `onCheckpoint`),
which is precisely the hook the durability story needs.

The cost is that `pause_turn`, `max_tokens`, and `refusal` are handled by hand.
That's about fifteen lines, and handling them explicitly is a feature — a
`pause_turn` silently ending a run is a real failure mode.

## Request configuration

- **Model** `claude-opus-5` with `thinking: {type: "adaptive"}` and
  `effort: xhigh`. Long-horizon agentic work is exactly where effort pays for
  itself; `EFFORT` is configurable for the routine stuff.
- **Streaming** always, because `max_tokens` is 64k and non-streaming requests
  that large hit HTTP timeouts.
- **Compaction** (`compact-2026-01-12`) — an hour-long run can exceed the
  context window. Assistant content is pushed back *verbatim*, never as
  extracted text, because thinking and compaction blocks must survive the round
  trip intact.
- **Task budgets** (`task-budgets-2026-03-13`) — an advisory ceiling the model
  can see, so a long task paces itself and finishes gracefully instead of being
  guillotined. `MAX_TURNS_PER_RUN` and `RUN_TIMEOUT_MIN` are the hard stops
  behind it.
- **Refusal fallback** — a policy decline reruns on `FALLBACK_MODEL` inside the
  same call rather than dropping the task on the floor.

Every one of these is a beta and every one is individually switchable. If the
API rejects the combination, `runner.ts` catches the `BadRequestError`, logs it,
drops all optional betas, and retries the same turn once. A stale beta flag
should degrade the assistant, not break it.

**Prompt caching.** The system prompt is deliberately split. The frozen
instructions carry the `cache_control` breakpoint; the clock and the memory
snapshot sit *after* it, where they can change every turn without invalidating
anything. For the same reason the tool list is assembled once at boot and
feature-gated there — a tool set that varied per request would blow the cache on
every call, since tools render before `system` in the cached prefix.

## The approval gate

The gate is what makes autonomy safe enough to be worth having, so it's a
first-class object (`approvals.ts`) rather than a check inside each tool.

The line is **"does this leave the building?"** Sending mail and touching events
with attendees do. Creating a Gmail draft, archiving, labelling, and reading do
not — they're reversible and invisible to anyone outside the account, so gating
them would cost all the value and buy nothing. The system prompt leans on this
explicitly: when the model isn't confident, the *draft* is the right move, and
it costs no approval at all.

Three properties matter:

1. **Durable.** The request row is written before the notification is sent, and
   the decision is written before it's broadcast. A restart mid-decision loses
   the in-memory waiter, never the decision — and the in-memory wait has a
   5-second DB poll behind it precisely so a missed event can't hang a run.
2. **Fail-safe, not fail-open.** No notification channel configured means an
   immediate deny, not an indefinite block. Overdue requests auto-deny on a
   30-second sweep.
3. **Legible to the model.** A denial returns an ordinary tool result — not an
   error — saying the action did not happen and that retrying is not the answer.
   The model can then take the reversible path or stop and explain itself.

## Durability

Everything that matters is a row.

- `tasks` — the queue, with `transcript` as a per-turn checkpoint. `claimNext`
  is a transaction, so a task can't be claimed twice.
- On boot, anything left in `running` by a dead process is requeued; the worker
  sees the checkpoint and tells the model it was interrupted and to continue
  rather than restart.
- `run_after` makes tasks invisible until their time comes — that's what
  `schedule_follow_up` writes to.
- `schedules` holds routines, so the ones the model creates for itself at 3am
  are still there after a deploy.
- `memory` is what carries context across runs, and it's rendered into the
  system prompt each turn.

**Single concurrency is deliberate.** The worker runs one task at a time. There
is one mailbox, one calendar, and one approval channel; parallel runs would race
on all three and produce a confusing stream of half-finished notifications. If
throughput ever matters, the honest fix is a second instance with its own
database, not a bigger pool.

## Trimming

Two different limits, often confused:

- **Context** is handled server-side by compaction.
- **Storage** is capped at 80 messages per stored conversation, and the trim
  only ever cuts at a plain user message. Cutting anywhere else would orphan a
  `tool_use` block from its `tool_result` and the next request would be
  rejected — a bug that only shows up after a conversation gets long enough.

## Playwright

Claude's server-side `web_search` and `web_fetch` do the great majority of the
reading, and they're cheaper and faster. Playwright earns its place for the two
things they can't do: client-rendered apps, and pages behind a login. The tool
description says so explicitly, so the model doesn't reach for the heavy option
by default.

Drop a Playwright `storageState` JSON at `$DATA_DIR/browser-state.json` and
saved sessions are reused automatically — that's the intended path for anything
requiring a login. The browser is launched lazily and shared across calls, so
the memory cost is zero until something actually needs it.

## Security posture

- **No inbound ports.** Telegram is outbound long-polling. The security group
  can be SSH-only, or closed entirely with SSM.
- **One authorised chat.** Every update from any other chat id is dropped, and
  callback buttons re-check the sender — so a forwarded approval card is inert
  in someone else's hands.
- **Credentials stay on your box.** One Google refresh token in `.env`, never
  logged; pino redacts tokens and secrets by path.
- **`.env` and `data/` are excluded from deploys** and from git, so redeploying
  can't clobber credentials or the database.

## Known limits

- The single-process design means a wedged Playwright call blocks the queue for
  as long as its timeout. `BROWSER_TIMEOUT_MS` bounds this.
- Telegram's 4096-character limit means long outputs arrive in chunks; the
  splitter prefers paragraph boundaries but it's still several messages.
- Gmail bodies are extracted to plain text with a hand-rolled HTML stripper.
  It's fine for prose and poor on newsletters with heavy markup.
- The conversation is a single rolling transcript per chat, so there's no notion
  of separate threads or topics.
