# Slack \u2194 Atomic Intercom Bridge (template)

A one-way Slack listener that forwards messages from a single channel
into a running Atomic session via the `intercom` extension, plus a
vendored, hardened MCP Slack server so that Atomic session can reply
back to Slack.

## Prerequisites (read this before anything else)

This bridge does not run standalone. It requires:

1. **The Atomic CLI installed and on `PATH`** (the bridge invokes it
   via `atomic --no-builtin-tools --tools intercom -p "..."` for every
   forwarded message).
2. **The Intercom extension enabled** in your Atomic setup — this is
   the only tool the bridge's `atomic -p` invocation is allowed to
   use (see Security below).
3. **A running, named Atomic session that is the delivery target.**
   The bridge only sends `intercom send to <INTERCOM_TARGET_SESSION>:
   ...` — it does not start, name, or manage that session for you.
   If no session with that name is running, the intercom send fails
   and the message goes to the retry queue, then the failed-messages
   log. This dependency does not go away by configuring the bridge —
   you must have that session up before messages can be delivered.

None of the above is optional. Cloning this repo and filling in env
vars gets the *bridge* running; it does not get you a working
end-to-end pipeline unless an Atomic session by that name is also
running.

## The 5 required config values

Set these in `.env` (copy from `.env.example`):

| Variable | What it is |
|---|---|
| `SLACK_BOT_TOKEN` | Bot User OAuth Token for your Slack app |
| `SLACK_APP_TOKEN` | App-Level Token with Socket Mode enabled |
| `SLACK_CHANNEL_ID` | The single channel this bridge watches and is allowed to act in |
| `BOT_MENTION_NAME` | Plain-text name that triggers `plain_text_mention` (e.g. `Ops`) |
| `INTERCOM_TARGET_SESSION` | Name of the running Atomic session that receives forwarded messages |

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

Runs the bridge's flag-logic unit tests and the MCP server's
channel-guard unit tests (`node --test` in each). No network or live
Slack workspace required — everything under test is pure logic.

## Setup (bridge process)

1. `cp .env.example .env` and fill in the 5 values above.
2. `./setup.sh` — generates a launchd plist from
   `com.slackbridge.plist.template`, substituting this clone's actual
   absolute path, and validates it with `plutil -lint`.
3. Follow the printed next steps to install and load the generated
   plist via `launchctl`.
4. Logs land in `bridge.out.log` / `bridge.err.log` in this directory.

## Setup (Atomic \u2192 Slack replies, via MCP)

The bridge only forwards Slack \u2192 Atomic. For your Atomic session to
reply back to Slack, it needs `mcp-slack-server` configured as an MCP
server.

1. Copy `mcp.json.example` to your project's `.mcp.json` (or your
   preferred Atomic MCP config location) and fill in the absolute
   path to `mcp-slack-server/dist/index.js`, plus `SLACK_TEAM_ID` and
   `SLACK_CHANNEL_IDS`.
2. Export `SLACK_BOT_TOKEN` in the shell that starts your Atomic
   session *before* starting it (e.g. `set -a; source .env; set +a`).
   The MCP config references `${SLACK_BOT_TOKEN}` via interpolation —
   it is never written literally into a tracked file. See "Why the
   token uses interpolation" below.
3. A new Atomic session picks up `.mcp.json` automatically on cold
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
open.

## Why the token uses interpolation

Writing `SLACK_BOT_TOKEN` literally into `.mcp.json` means the secret
is exposed the moment that file is opened, copied, committed, or
printed by mistake — file permissions and `.gitignore` help but are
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

## Expected Slack API / fork errors on `slack_post_message` / `slack_reply_to_thread`

| Error | Retry-able? | Meaning |
|---|---|---|
| `channel_not_allowed` | No | Fork-only: `channel_id` not in `SLACK_CHANNEL_IDS`. No network call made. |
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
error handling, and channel-guard enforcement are ported as-is; only
the previously hardcoded mention name, intercom target session, and
deployment paths were made configurable.
