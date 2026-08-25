# Slack \u2194 Atomic Intercom Bridge (template)

A Slack listener that forwards messages into running Atomic sessions
via the `intercom` extension, plus a vendored, hardened MCP Slack
server so those Atomic sessions can reply back to Slack.

## v2: channel per project

The bridge no longer watches one static, hand-configured channel.
Instead:

1. Your Atomic session calls the `slack_ensure_project_channel` MCP
   tool with a project directory's absolute path.
2. If that directory has never been seen before, a dedicated Slack
   channel is created for it, the configured owner is invited (if
   `OWNER_SLACK_USER_ID` is set), and the mapping (directory →
   channel_id → channel_name → intercom_target_session) is persisted
   to `project-channels.json` (gitignored, generated at runtime).
3. If that directory already has a channel, the existing one is
   verified and reused — no duplicate channel, no manual bookkeeping.
4. The bridge process re-reads that mapping on every incoming Slack
   message and routes it to the right project's Atomic session by
   `intercom send to <intercom_target_session>: ...`. An unmapped
   channel is ignored — it never falls back to a stale default.

Net effect: clone this repo, fill in config, run it — and every
project directory you point Atomic at gets its own dedicated Slack
channel automatically, with no manual per-channel setup.

### The `intercom_target_session` naming convention

`intercom_target_session` for a project is derived automatically from
that project directory's basename: lowercased, non-alphanumeric runs
collapsed to a single hyphen (e.g. `/path/to/My Cool.Project` →
`my-cool-project`). **This derived name must match the actual name of
the Atomic session running in that directory** — that's how `intercom
send to <name>: ...` resolves a live recipient. If you name your
Atomic sessions differently from your directory basenames, the bridge
will still create the channel but messages will fail to deliver
(logged, retried, then queued to `failed-messages.jsonl` — no silent
loss, but no delivery either until the names line up).

## Prerequisites (read this before anything else)

This bridge does not run standalone. It requires:

1. **The Atomic CLI installed and on `PATH`** (the bridge invokes it
   via `atomic --no-builtin-tools --tools intercom -p "..."` for every
   forwarded message).
2. **The Intercom extension enabled** in your Atomic setup — this is
   the only tool the bridge's `atomic -p` invocation is allowed to
   use (see Security below).
3. **A running, named Atomic session per project** whose name matches
   that project directory's derived `intercom_target_session` (see
   above). The bridge only sends `intercom send to <name>: ...` — it
   does not start, name, or manage sessions for you. If no session
   with that name is running, the intercom send fails and the message
   goes to the retry queue, then the failed-messages log.
4. **`mcp-slack-server` configured as an MCP server** for each Atomic
   session that should be able to create/reuse project channels and
   reply to Slack. See "Setup (MCP server)" below.

None of the above is optional. Cloning this repo and filling in env
vars gets the *bridge* running; it does not get you a working
end-to-end pipeline unless a correctly-named Atomic session is also
running with the MCP server wired in.

## The required config values

Set these in `.env` (copy from `.env.example`):

| Variable | What it is | Required by |
|---|---|---|
| `SLACK_BOT_TOKEN` | Bot User OAuth Token for your Slack app | bridge + MCP server |
| `SLACK_APP_TOKEN` | App-Level Token with Socket Mode enabled | bridge |
| `BOT_MENTION_NAME` | Plain-text name that triggers `plain_text_mention` (e.g. `Ops`) | bridge |
| `OWNER_SLACK_USER_ID` | Slack member ID auto-invited to newly created project channels. Optional — unset skips the invite with a logged warning, channel creation still succeeds. | MCP server |
| `SLACK_TEAM_ID` | Your Slack workspace/team ID | MCP server |
| `SLACK_CHANNEL_IDS` | Comma-separated static allowlist seed, unioned with `project-channels.json` at MCP server startup. Can be left empty. | MCP server |

`BOT_MENTION_NAME` is matched case-insensitively as a whole word.
Regex metacharacters in the value (e.g. a name like `Ops.Bot`) are
escaped automatically, so the match is always literal — it will never
become an unintentionally broad pattern.

## Build

```bash
npm install
cd mcp-slack-server && npm install && npm run build && cd ..
```

## Test

```bash
npm test
```

Runs the bridge's flag-logic tests, the channel-per-project store's
tests (idempotency, atomic-write-on-failure, the missing_scope vs.
genuinely-gone distinction), and the MCP server's channel-guard tests
(`node --test` in each). No network or live Slack workspace required
— everything under test is pure logic with injected/fake Slack calls.

## Setup (bridge process)

1. `cp .env.example .env` and fill in the required values above.
2. `./setup.sh` — generates a launchd plist from
   `com.slackbridge.plist.template`, substituting this clone's actual
   absolute path, and validates it with `plutil -lint`.
3. Follow the printed next steps to install and load the generated
   plist via `launchctl`.
4. Logs land in `bridge.out.log` / `bridge.err.log` in this directory.

## Setup (MCP server): project-local vs. user-global config

The bridge only forwards Slack \u2192 Atomic. For an Atomic session to
create/reuse a project channel and reply back to Slack, it needs
`mcp-slack-server` configured as an MCP server. There are two places
to put that config — pick based on how many project directories you
want this feature to work in.

**Option A — project-local `.mcp.json` (simplest).** Copy
`mcp.json.example` to `.mcp.json` in *this* repo (or wherever your
Atomic session for *this* project runs from), fill in the absolute
path to `mcp-slack-server/dist/index.js` plus `SLACK_TEAM_ID` and
`SLACK_CHANNEL_IDS`. Scoped to just this one clone/session — simplest
to reason about, but an Atomic session started in a different,
unrelated project directory won't see this MCP server or get the
channel-per-project behavior.

**Option B — user-global `~/.config/mcp/mcp.json`.** Same file
content, placed where Atomic loads MCP config for *any* session on
your machine regardless of which project directory it's started in.
This is what you want for the "any project directory automatically
gets a Slack channel" experience across multiple, unrelated project
directories — every Atomic session you start anywhere can call
`slack_ensure_project_channel` for its own directory. Trade-off: one
shared MCP server process/config affects every Atomic session on the
machine, so a bad token or scope change has a wider blast radius, and
you lose the "this config only applies to this one clone" isolation
of Option A.

Either way:

1. Copy `mcp.json.example`, fill in the absolute path to
   `mcp-slack-server/dist/index.js`, `SLACK_TEAM_ID`, and
   `SLACK_CHANNEL_IDS` (may be left empty — see table above).
2. Export `SLACK_BOT_TOKEN` (and `OWNER_SLACK_USER_ID`, if used) in
   the shell that starts your Atomic session *before* starting it
   (e.g. `set -a; source .env; set +a`). The MCP config references
   `${SLACK_BOT_TOKEN}` via interpolation — it is never written
   literally into a tracked file. See "Why the token uses
   interpolation" below.
3. A new Atomic session picks up the MCP config automatically on cold
   start. An already-running session needs an MCP reload to pick up a
   newly added/changed server.

## Why the MCP server is a fork, not the upstream package

Upstream `@modelcontextprotocol/server-slack` (archived) reads
`SLACK_CHANNEL_IDS` but only uses it to restrict `slack_list_channels`
— it is never consulted by `postMessage()` or `postReply()`. That
means an unmodified upstream server, configured with a channel
allowlist, will still let a caller post to *any* channel the bot
token can reach. This fork closes that gap with a real code-level
check: `channel-guard.js` exports `parseAllowlist()` /
`isChannelAllowed()`, and `index.ts` calls `isChannelAllowed()` as an
early return in both `postMessage()` and `postReply()`, before any
`fetch()` call. An empty or missing `SLACK_CHANNEL_IDS` fails closed
(all posts rejected with `channel_not_allowed`), it does not fail
open. This check is unchanged by v2 — `slack_ensure_project_channel`
mutates the *same* allowlist Set at runtime when it creates a channel,
so newly created project channels are immediately postable without a
server restart, but the fail-closed guard itself is untouched.

## Why the token uses interpolation

Writing `SLACK_BOT_TOKEN` literally into the MCP config means the
secret is exposed the moment that file is opened, copied, committed,
or printed by mistake — file permissions and `.gitignore` help but are
not code-level protection. Instead, `env.SLACK_BOT_TOKEN` in the MCP
config is set to the literal string `${SLACK_BOT_TOKEN}`, which
Atomic's MCP config loader resolves from the *environment the Atomic
process was started in*. If the variable isn't exported before
Atomic starts, the interpolation resolves empty, the server's own
startup check rejects it, and the MCP server fails to connect — a
clear, surfaced tool error, not a silent failure or a hang.

## Payload format

`channel/user/text/permalink/mentions_target=<bool>/thread_reply_to_target=<bool>/plain_text_mention=<bool>`

- `mentions_target`: TRUE only on a literal `<@BOT_USER_ID>` mention
  in the message text. No name-based/fuzzy detection.
- `thread_reply_to_target`: TRUE only if the message is a thread reply
  AND the thread's root message was posted by the bot, checked via
  `conversations.replies`. If that check itself fails, this flag
  defaults to false (fail-closed) — but the message is still
  forwarded regardless (fail-open on the primary forward: a flag
  check failing must never drop the message).
- `plain_text_mention`: TRUE on a case-insensitive whole-word match of
  `BOT_MENTION_NAME`. Does not match a longer word containing the
  name as a substring, and does not match accented/diacritic variants
  (documented limitation, not a bug).
- The bot's own user ID is cached once at startup via `auth.test`. If
  that call fails, the bridge logs a WARN and runs in degraded mode:
  `mentions_target` is always false until restart. `plain_text_mention`
  is unaffected (doesn't need the bot user ID).
- Your target Atomic session should only auto-respond when
  `mentions_target` OR `thread_reply_to_target` OR
  `plain_text_mention` is true. No other automatic trigger exists.

## Security

- `atomic -p` is invoked with `--no-builtin-tools --tools intercom`
  on every forwarded message. Slack message text is untrusted input
  from anyone with channel access; without this restriction it
  becomes a prompt with full tool access on the host machine — RCE
  via prompt injection. Only the `intercom` tool stays enabled.
- The child process is started with `spawn()` (not `execFile()`) and
  `stdio: ['ignore', 'pipe', 'pipe']`. `execFile()` leaves the
  child's stdin open and unwritten; `atomic -p` reads stdin to merge
  into the prompt and blocks forever waiting for EOF that never
  comes. Closing stdin via `'ignore'` lets it proceed immediately.
- Every `atomic -p` call has a 30s timeout, kill-on-timeout, and up to
  3 retries with exponential backoff. A message that still fails
  after all retries is appended to `failed-messages.jsonl` — no
  silent message loss.
- `project-channels.json` is written atomically (write to a temp file
  in the same directory, then `rename()`), so a reader never observes
  a partially-written file. A verified "channel is genuinely gone"
  signal (`channel_not_found`, or `is_archived: true`) is the only
  safe grounds to recreate a cached channel. Any other failure on the
  verification call — including a missing `channels:read` scope — is
  treated as *unverifiable*, not as "gone," and fails loud instead of
  silently recreating (see `project-store.test.js` for the pinned
  regression test).

## Expected Slack API / fork errors on `slack_post_message` / `slack_reply_to_thread`

| Error | Retry-able? | Meaning |
|---|---|---|
| `channel_not_allowed` | No | Fork-only: `channel_id` not in the allowlist. No network call made. |
| `channel_not_found` | No | Channel ID wrong or bot has no access |
| `not_in_channel` | No | Bot token valid but not a member of that channel |
| `is_archived` | No | Channel archived, can't post |
| `invalid_auth` | No | Token bad/revoked |
| `rate_limited` | Yes | Back off and retry |

Your Atomic session must not ignore a returned tool error. The MCP
call is synchronous in that session's live turn — errors surface
directly in the tool result, not silently.

## Provenance

This template generalizes a validated internal bridge implementation
(tested across multiple review cycles on a live Slack workspace) into
a reusable, configuration-only starting point. The forwarding logic,
error handling, channel-guard enforcement, and channel-per-project
routing (including its missing_scope regression fix) are ported
as-is; only previously hardcoded identity, channel, org, and
deployment-path values were made configurable.
