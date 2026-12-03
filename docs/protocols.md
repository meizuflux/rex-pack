# Which protocol each agent uses, and why

Most coding agents can be driven two ways: through their interactive app (what you type into), or
through a programmable mode meant for other tools. rex-pack prefers the programmable mode, because
then approvals, models, errors, and the end of a turn arrive as data instead of being read off a
screen.

The rule is the one [T3 Code](https://github.com/pingdotgg/t3code) follows: **use an agent's own
protocol when it has one, use ACP when that's all it offers, and fall back to the app in a pane
when it has neither.**

| Worker | How rex-pack talks to it | Command it runs |
|---|---|---|
| `claude` | Claude Agent SDK | your installed `claude` |
| `codex` | Codex app-server (JSON-RPC) | `codex app-server` |
| `muse` | MSP, muse's own protocol | `muse serve` |
| `grok` | ACP | `grok agent stdio` |
| `opencode` | ACP | `opencode acp` |
| `agy` | Pane (the app, driven through Rex) | `agy` |
| `pi` | Pane, with a Rex status extension | `pi` |

## ACP

The [Agent Client Protocol](https://agentclientprotocol.com) is an open standard, started by Zed,
for a tool to drive a coding agent. The tool launches the agent and they exchange JSON-RPC messages
over its standard input and output:

- `initialize`, then `session/new` with a working folder;
- `session/prompt` to start a turn, which stays open until the turn ends with a stop reason;
- `session/update` notifications for streamed text and tool calls;
- `session/request_permission` when the agent wants approval, with one-time or standing choices;
- `session/cancel` to stop.

Its strength is that it's shared. One ACP client in rex-pack works with any agent that speaks it,
with no per-agent code beyond small settings. Its limit is that it covers only what agents have in
common. Model choice, approval modes, and effort are optional extras that each agent may or may not
expose.

**Grok uses ACP** because it's the only programmable mode grok offers. Through it, rex-pack sets
grok's model and reasoning effort from the options grok lists, and gets typed failures and the
report back. One catch: in this mode, grok 1.0.92 runs commands and writes files without asking,
even in its own ask-first mode. So rex-pack refuses `approvals: ask` for grok.

**OpenCode uses ACP too**, through `opencode acp`, and only that way: it has no pane mode. rex-pack
sets the provider-qualified model first, then reads the refreshed options and sets effort, so it
never sends an effort the selected model doesn't advertise. An unknown model or effort fails as
`model_unavailable` before any prompt. It never maps approvals onto OpenCode's `build`/`plan`
session mode. OpenCode's own permission rules decide when to ask, and they are broad by default;
rex-pack refuses `approvals: ask` rather than promise a gate OpenCode does not enforce. Use
OpenCode only for work you would run yourself. ACP `authenticate` does not prove provider
credentials, so `workers --check` reports OpenCode's sign-in as `unverified`. OpenCode has no
folder-trust prompt, but project config that loads plugins and `.opencode` plugin/tool folders run
code, so they need `--trust-hooks`.

agy also has an ACP mode (`agy acp`). rex-pack still drives agy through its app for now. The ACP
client is generic, so moving agy over later is mostly configuration.

## Muse uses MSP, not ACP

Muse offers both ACP (`muse acp`) and its own protocol, MSP (`muse serve`). rex-pack first tried
ACP, and it worked, except for one thing: muse's ACP mode has no way to set reasoning effort, so
every muse worker would run at high.

MSP is muse's native protocol, the way app-server is Codex's. It covers everything:

- `session/setModel`, and `session/setReasoningEffort` (none through ultra), each confirmed by an
  event, so rex-pack logs the values muse actually used;
- approval modes and permission profiles: `onRequest` with muse's reviewer for auto,
  `promptUnmatched` with `:ask-me` for asking you;
- `turn/start`, `turn/completed`, `turn/interrupt`, and approval requests with the real command;
- `turn/steer`, which can add input to a running turn (rex-pack doesn't use this yet).

So muse uses MSP. ACP stays for agents such as grok and OpenCode that expose it as their
programmable mode.

## Claude and Codex

**Claude** runs through the Claude Agent SDK, using your installed `claude` and your Claude plan
sign-in. rex-pack refuses to start a Claude worker if it would use an API key or any other
credential, so jobs never bill an API account by surprise.

**Codex** runs as `codex app-server`, and rex-pack speaks its JSON-RPC protocol: threads, turns,
approval requests, and errors such as usage limits with their reset time.
For native Computer Use, the worker pane shows the target app and requested action. Press
`y` to allow that call or `n` to decline it. Keep the ChatGPT desktop app running to see
its menu indicator on that Mac.

## The pane path

agy and Pi run their normal apps in a Rex pane. rex-pack types the brief with `rex send` and reads
the agent's Rex program status to know when the turn is over and whether it's waiting on you. It
works, but it knows less: an error is whatever the screen says, and a blocked worker means you look
at its pane. Any structured worker that has a pane form can be put on this path with
`rex-pack config set WORKER.transport pane`.
