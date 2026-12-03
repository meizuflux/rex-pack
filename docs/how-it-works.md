# How rex-pack works

rex-pack is a small CLI that your coding agent calls. It doesn't run models or hold credentials.
It opens worker agents in Rex panes, hands each one a brief, keeps track of the job, and brings the
report back. Rex does the heavy lifting: panes, status, input, and screen capture.

This page covers the parts in order: what Rex provides, the life of a job, the two ways rex-pack
talks to a worker, approvals, and where everything is kept. For which agent uses which protocol,
and why, see [protocols.md](protocols.md).

## What Rex provides

[Rex](https://www.superlogical.com/rex) is a terminal multiplexer built for agents. Every pane
(Rex calls it a *block*) has an ID, and the `rex` CLI can act on any of them. rex-pack uses these
pieces, all through the `rex` command:

| Rex feature | What rex-pack uses it for |
|---|---|
| `REX_BLOCK` | Each Rex pane gets this variable. rex-pack reads it to know which pane your agent is in, so workers open beside it and `cleanup` closes only your workers. |
| `rex split` | Opens each worker's pane next to yours, without taking focus, labeled with the job name. |
| Program Status Protocol | Agents running in Rex report their own state: idle, working, done, blocked, or error, plus *why* they're blocked (a permission, a question, sign-in). rex-pack reads it with `rex block call program_status`. This is how a pane worker's turn is known to be over without guessing from the screen. |
| `rex events` | A live stream of status changes for the session. `wait` follows it instead of polling. |
| `rex block call process` | Whether the worker's process is still alive, so a crash shows up as `exited`, not as a worker that never finishes. |
| `rex send` and `rex send-key` | Types the brief into a pane worker and answers its folder-trust prompt, when you allow it. |
| `rex capture` | Saves the worker's screen to `screen.txt` when something goes wrong, so you can see what it saw. |
| `rex block close` | Closes a finished worker's pane. |

A worker must report its status to Rex for the pane path to work. Claude Code, Codex, agy, grok,
and muse do it natively. rex-pack ships a small extension that adds it to Pi.

## The life of a job

1. **Brief.** Your agent calls `rex-pack launch -w WORKER -t "task"`. rex-pack makes a job folder,
   `~/.local/state/rex-pack/jobs/<id>/`, and writes `brief.md`: the task, plus the rules every
   worker gets. Those rules say to share the folder politely, touch only the task's files, leave
   git alone, and write a full report to `result.md`.
2. **Pane.** `rex split` opens a pane beside yours. What runs in it depends on the worker (see
   below).
3. **Work.** The worker reads the brief and does the task. You can watch it in its pane.
4. **Wait.** `rex-pack wait` returns when every job is settled. It exits `0` when all are done,
   `10` if one needs you, `11` if one failed, `12` if one is waiting out a usage limit, or `124`
   if one is still working. It returns as soon as any job is blocked or waiting.
5. **Report.** `rex-pack result` prints `result.md`. For structured workers, the first line,
   `Model: …`, comes from the agent itself, so it names the model that actually ran.
6. **Close.** `result` and `run` close the worker's pane once the report is read. Pass `--keep` to
   leave it open for a follow-up with `rex-pack send`.

## Two ways to talk to a worker

![How rex-pack talks to each agent](transports.gif)

**Structured.** For agents with a programmable mode, rex-pack starts a small *host* process in the
worker's pane. The host runs the agent in that mode and talks to it over a protocol: start a turn,
stream events, answer approval requests, end the turn. The pane shows a live transcript of what
the worker is doing. Claude, Codex, muse, grok, and OpenCode work this way.

What you get:

- The turn ends on the agent's own completion event for the turn rex-pack started.
- Approvals arrive as requests with the exact command, folder, and reason.
- Failures are typed: `sign_in`, `usage_limit` (with the reset time when known),
  `model_unavailable`, `overloaded`, `transport`, or `provider`.
- `workers --check` can check sign-in without sending a prompt.

The host writes everything to an event log, `~/.local/state/rex-pack/hosts/<id>/events.jsonl`.
`wait` and `status` read that log, so they keep working if the host dies. The log lives outside
every folder the worker can write to, so a worker can't rewrite its own history.

**Pane.** For agents with no structured mode, rex-pack runs the agent's normal app in the pane. It
gets past the folder-trust prompt when you pass `--trust`, types the brief with `rex send`, and
follows the agent's Rex status until the turn is over. agy and Pi work this way today. Any
structured worker that has a pane form can be switched to it with
`rex-pack config set WORKER.transport pane`.

## Durability and recovery

Structured workers (protocol 2) are built so a crash never loses a turn or sends it twice.

- **Turn record.** The host saves each turn's input to disk, then logs `turn.accepted`. It logs
  `turn.dispatching` (flushed to disk) just before handing the input to the agent, and
  `turn.confirmed` once the agent acknowledges it with its own turn ID. A later host can tell
  "never sent" from "sent" from "maybe sent", and replays original input only when it was never
  sent.
- **Epochs and fencing.** Each host generation is an epoch. A new host atomically claims
  `hosts/<id>/epochs/<n>.lease` before it writes anything, so only one host can own a job. Older
  epochs can't append to the log, answer approvals, or delete the new host's socket. A resumed
  host also checks the agent's account and model match the original before it continues.
- **Usage limits.** On a usage limit with a known reset time, the host logs `turn.waiting`, shows
  a countdown, and sends one fixed continuation message at the reset. The job's status is
  `waiting` with `reset_at`, and `wait` exits `12` at once so the calling agent can choose to wait,
  do other work, or tell the user. Transient errors (overloaded, retryable transport) back off
  inside the host for up to 10 minutes. `retry.usageLimits` turns waiting off.
- **Interruptions.** If the host or agent dies mid-turn, rex-pack confirms the old agent process
  group is gone, then starts a new epoch in a new pane on the same conversation. The new host
  reconciles before taking input: it restores a saved wait, follows a turn still running, collects
  a finished report, or sends one continuation message. `wait` does this by itself for jobs its
  parent launched, at most 3 times per job in 5 minutes (`retry.afterInterruption` turns it off).
  `rex-pack resume JOB` does it by hand and doesn't count toward that cap. `rex-pack recover`
  scans for a parent's interrupted jobs after the parent restarts.
- **Held for inspection.** When rex-pack can't tell what happened (an approval or `send` that may
  or may not have reached the agent, an ambiguous pane close, an agent that won't confirm exit), it
  marks the job `held_for_inspection` and leaves its pane open. Nothing replays or closes it by
  itself.
- **One stop authority.** `cancel` and `cleanup` write a private stop record in
  `~/.local/state/rex-pack/stops/` before they touch the pane. Every dispatch, wakeup, and resume
  checks it first, so a stopped job stays stopped.

Claude and Codex get all of this. agy (pane mode) survives Rex outages and reports an unexpected
exit clearly, with `screen.txt` when captured, but rex-pack can't resume it (run `agy --resume <id>`
yourself). Grok, OpenCode, muse, and Pi are held for inspection when interrupted.

## Approvals

![How approvals work](approvals.gif)

People use workers so they don't have to approve every routine step. So by default, each worker
runs in its agent's own automatic mode, which still has a safety check:

| Agent | Default (`approvals: auto`) | With `approvals: ask` |
|---|---|---|
| Claude | auto permission mode (Claude's classifier) | asks before tools |
| Codex | sandbox (workspace writes, no network) plus Codex's automatic reviewer | asks when the sandbox would block |
| muse | `onRequest` mode with muse's own reviewer, plus its sandbox | `promptUnmatched`: asks about anything its rules don't cover |
| agy | `--mode auto` | agy's default mode |
| grok | runs without asking (see below) | refused |
| OpenCode | its own permission rules (may ask) | refused |
| Pi | runs without asking | refused |

When an agent's own reviewer escalates something, it comes to you as a request in the worker's
pane. Type `y` to approve or `n` to decline. rex-pack never sends "always allow" or "for this
session" grants, and never switches a worker into a bypass mode. The only thing rex-pack approves
by itself is a worker writing its own `result.md`.

Grok (1.0.92, in its ACP mode) and Pi never ask before acting. They act with your full user
permissions. OpenCode follows its own permission rules instead of rex-pack's gate, so it may ask
on its own terms but cannot be forced into ask-first. rex-pack refuses `approvals: ask` for all
three rather than pretending there's a gate.

To ask a person first: `rex-pack config set WORKER.approvals ask`, or `--approvals ask` on one
launch.

## Where workers run

By default, in your current directory and branch, side by side, each on the files its task covers.
Ask for worktrees ("each in its own worktree", or `--worktree`) and rex-pack makes one per worker in
`~/.local/state/rex-pack/worktrees/<id>/`, on a new branch `rex-pack/<id>` from your current commit.
Uncommitted changes in your checkout aren't in it, and `launch` warns you if there are any.

`rex-pack cleanup` closes your workers' panes and removes each worktree and branch rex-pack made,
but only once every file the worker changed matches your checkout. Anything not yet combined is
kept, with the reason. `--force` throws it away.

## Where things live

| Path | What |
|---|---|
| `~/.local/state/rex-pack/jobs/<id>/` | `brief.md`, `result.md`, `screen.txt`, `launch.log` |
| `~/.local/state/rex-pack/jobs.sqlite` | Job metadata |
| `~/.local/state/rex-pack/hosts/<id>/` | A structured job's event log, epoch leases, and control socket |
| `~/.local/state/rex-pack/stops/` | Private stop records for cancelled jobs |
| `~/.config/rex-pack/config.json` | Saved workers, default models, effort, approvals, transport, retry |
