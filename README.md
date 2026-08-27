# Atlas

A personal assistant that runs on your own EC2 box, works while you're not
watching, and messages you on Telegram when it has something to say.

It reads and triages your mail, reasons about your real calendar, researches
things on a schedule, and grinds through long tasks over minutes or hours —
checkpointing as it goes, so a restart costs one turn instead of the whole job.
Anything that leaves the building (a sent email, an invite) stops and asks you
first, with an Approve/Deny button in the chat.

```
Telegram  ──►  task queue (SQLite)  ──►  worker  ──►  Claude + tools
   ▲                  ▲                     │              │
   │              cron routines             │         Gmail · Calendar
   └──── approvals, results ────────────────┘         web search · browser
```

## What it can do

| | |
|---|---|
| **Email** | Search and read threads, triage and archive, draft replies unattended, send with your approval |
| **Calendar** | List events, find genuinely free slots, create/move/cancel with your approval |
| **Research** | Claude's server-side web search and fetch, plus a real headless browser for JS-rendered or logged-in pages |
| **Routines** | Cron schedules it can create for itself — a weekday morning brief ships out of the box |
| **Follow-ups** | It queues its own future work: "check whether Alice replied on Thursday" |
| **Memory** | Durable facts and preferences that shape every later run |

## Quick start

```bash
cp .env.example .env      # fill in the two required sections
npm install
npm run check             # offline wiring check — no API calls, no cost
npm run dev
```

Then message your bot on Telegram.

### 1. Anthropic

Put an API key in `ANTHROPIC_API_KEY`, or leave it unset and use
`ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile — the SDK resolves
credentials in that order.

### 2. Telegram

Message [@BotFather](https://t.me/BotFather), `/newbot`, and copy the token into
`TELEGRAM_BOT_TOKEN`. Then message your new bot once and read your numeric chat
id out of:

```
https://api.telegram.org/bot<TOKEN>/getUpdates
```

Put it in `TELEGRAM_OWNER_CHAT_ID`. Every message from any other chat is
dropped, so the bot is effectively private even though its username isn't.

### 3. Google (optional — Gmail and Calendar)

In the Google Cloud console: enable the **Gmail API** and **Google Calendar
API**, then create an OAuth client ID of type *Desktop app*. Put the client id
and secret in `.env` and run, **on your laptop** (the consent screen needs a
browser):

```bash
npm run auth:google
```

It prints a `GOOGLE_REFRESH_TOKEN` to paste into the server's `.env`. Without
these three values Atlas still runs — the Gmail and Calendar tools are simply
not registered, and it says so at boot.

## Deploying to EC2

A `t3.small` running Ubuntu is plenty. **The instance needs no inbound ports at
all** — Telegram is reached by outbound long-polling — so the security group can
allow SSH only, or nothing if you use SSM Session Manager.

```bash
scp -r . ubuntu@<host>:~/atlas
ssh ubuntu@<host> 'bash ~/atlas/deploy/setup-ec2.sh'
ssh ubuntu@<host> 'nano ~/atlas/.env && pm2 restart atlas'
```

`setup-ec2.sh` installs Node 22, PM2, the dependencies, and Chromium with its
system libraries, then registers Atlas with PM2 so it survives a reboot.

Afterwards, redeploys are one command from your laptop:

```bash
HOST=ubuntu@<host> ./deploy/deploy.sh
```

It rsyncs, rebuilds, and restarts — never touching `.env` or `data/`, so your
credentials and the SQLite database survive every deploy.

```bash
pm2 logs atlas      # follow
pm2 restart atlas   # after editing .env
pm2 monit           # live resources
```

## Talking to it

Anything you type is just a message. There are a few commands:

| | |
|---|---|
| `/status` | queue and approval summary |
| `/tasks` | recent task history, including failures |
| `/routines` | recurring routines and their schedules |
| `/pending` | approvals still waiting on you |
| `/run <goal>` | start an autonomous task right now |
| `/reset` | clear the conversation (memory is kept) |

Routines are easier to set up in conversation than by editing anything:

> *"Every weekday at 6pm, look at what's on my calendar tomorrow and tell me
> what I need to prepare."*

It will call `create_routine` and the scheduler picks it up within 30 seconds.

## The approval gate

Read-only work runs unattended — that's what makes it useful. Anything that
changes the outside world pauses and sends you a card with the exact action
spelled out and two buttons.

- Deny or ignore it and the action **does not happen**; the model is told so and
  instructed not to retry.
- Ignore it for `APPROVAL_TIMEOUT_MIN` (default 2 hours) and it auto-denies.
- Decisions are written to SQLite before they're broadcast, so a restart
  mid-decision loses nothing — pending approvals are re-sent at boot.

Currently gated: `gmail_send`, `calendar_create_event`, `calendar_update_event`,
`calendar_delete_event`. Everything else — including creating Gmail *drafts* and
archiving/labelling mail — runs free, because it's reversible and invisible
outside your account.

Once you trust something, list it in `AUTO_APPROVE_TOOLS` to skip the gate:

```
AUTO_APPROVE_TOOLS=calendar_create_event
```

## Configuration

Everything lives in `.env` — see `.env.example` for the annotated list. The knobs
worth knowing:

| | |
|---|---|
| `EFFORT` | `xhigh` by default; long-horizon agentic work is where effort pays off |
| `TASK_BUDGET_TOKENS` | advisory ceiling per autonomous run, so a task paces itself instead of being cut off |
| `MAX_TURNS_PER_RUN` / `RUN_TIMEOUT_MIN` | hard stops — a runaway loop ends with a report, not a bill |
| `APPROVAL_TIMEOUT_MIN` | how long a request waits before auto-denying |
| `AUTO_APPROVE_TOOLS` | per-tool escape hatch from the gate |

## Development

```bash
npm run dev        # tsx watch, pretty logs
npm run typecheck  # includes scripts/
npm run check      # offline wiring check
npm run build      # -> dist/
npm run ask -- "what's on my calendar tomorrow?"   # one-off run, no Telegram
```

`npm run ask` is the fastest way to prove credentials work on a new box. With no
chat channel in the loop the approval gate auto-denies, so it's read-only by
construction.

## Where things are

```
src/
  index.ts           process entry: poller + scheduler + worker, graceful shutdown
  config.ts          env parsing; a missing secret is a boot crash, not a 3am failure
  agent/
    runner.ts        the agent loop — checkpoints every turn
    prompt.ts        system prompt, split into cached and volatile halves
    tools/           gmail · calendar · web · memory · self-management · notify
  channels/telegram.ts   long-polling, commands, approval buttons
  jobs/              worker (drains the queue) and scheduler (cron routines)
  db/                SQLite schema and repositories
  approvals.ts       the human-in-the-loop gate
deploy/              EC2 provisioning and redeploy scripts
```

`ARCHITECTURE.md` covers why it's built this way — the design decisions worth
disagreeing with are written down there.

## Status

Typechecks clean, boots clean, and `npm run check` passes end-to-end. The live
Claude request shape (betas, adaptive thinking, effort, task budget) has been
validated against the SDK's types but **has not been exercised against the real
API** — there were no Anthropic credentials available where this was built. Your
first `npm run ask` is the real test. If the API rejects a beta combination, the
runner logs it and automatically retries without the optional betas rather than
failing the run.
