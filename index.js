'use strict';

const { App, LogLevel } = require('@slack/bolt');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { mentionsTarget, threadRootIsTarget, plainTextMention } = require('./flags');
const { readMap, findEntryByChannelId } = require('./project-store');

const FAILED_QUEUE_PATH = path.join(__dirname, 'failed-messages.jsonl');
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;
const ATOMIC_TIMEOUT_MS = 30000; // spawn() normally completes in a few
// seconds; 30s is generous headroom for a slow `atomic -p` invocation,
// not a workaround for a known issue.

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN;
const BOT_MENTION_NAME = process.env.BOT_MENTION_NAME;

const REQUIRED_ENV = {
  SLACK_BOT_TOKEN,
  SLACK_APP_TOKEN,
  BOT_MENTION_NAME,
};

const missing = Object.entries(REQUIRED_ENV)
  .filter(([, value]) => !value)
  .map(([key]) => key);

if (missing.length > 0) {
  console.error(
    `[slack-bridge] Missing required env vars: ${missing.join(', ')}. See .env.example.`
  );
  process.exit(1);
}

const app = new App({
  token: SLACK_BOT_TOKEN,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

// Cached at startup via auth.test. If that call fails, stays null and
// the bridge runs in degraded mode: mentions_target is always false
// (fail-closed on this flag), main forwarding is unaffected. Logged
// explicitly below, not a silent failure.
let botUserId = null;

function buildPermalink(channel, ts) {
  // Fallback synthetic permalink if chat.getPermalink call fails/unavailable.
  const tsPart = ts.replace('.', '');
  return `https://slack.com/archives/${channel}/p${tsPart}`;
}

async function getThreadRootIsTarget(client, channel, threadTs) {
  if (!threadTs) return false;
  try {
    const res = await client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 1,
      oldest: threadTs,
    });
    const root = res.messages && res.messages[0];
    return threadRootIsTarget(root, botUserId);
  } catch (err) {
    // Fail-closed on this flag only. The main message forward below
    // is unaffected — a thread-check failure must not lose the message.
    console.error('[slack-bridge] conversations.replies failed, thread_reply_to_target=false:', err.message);
    return false;
  }
}

app.message(async ({ message, client, say }) => {
  // Dynamic per-project routing: re-read the persisted map on every
  // message — this is a separate long-running process from the MCP
  // fork that writes new entries via slack_ensure_project_channel,
  // and a new project channel can be created at any time while the
  // bridge is already running. No channel_id entry -> not a tracked
  // project channel -> ignore. Never fall back to a static default;
  // a dropped message is safer than misrouting to a stale target.
  const routeEntry = findEntryByChannelId(readMap(), message.channel);
  if (!routeEntry || !routeEntry.intercom_target_session) return;
  if (message.subtype) return; // skip joins, edits, bot_message, etc.
  if (!message.user) return; // no user = not a human message
  if (message.bot_id) return; // ignore bot's own / other bots' messages

  const text = message.text || '';

  let permalink;
  try {
    const res = await client.chat.getPermalink({
      channel: message.channel,
      message_ts: message.ts,
    });
    permalink = res.permalink;
  } catch (err) {
    console.error('[slack-bridge] getPermalink failed, using fallback:', err.message);
    permalink = buildPermalink(message.channel, message.ts);
  }

  const mentionsFlag = mentionsTarget(text, botUserId);
  const threadFlag = await getThreadRootIsTarget(client, message.channel, message.thread_ts);
  const plainTextFlag = plainTextMention(text, BOT_MENTION_NAME);

  const payload =
    `${message.channel}/${message.user}/${text}/${permalink}` +
    `/mentions_target=${mentionsFlag}/thread_reply_to_target=${threadFlag}` +
    `/plain_text_mention=${plainTextFlag}`;
  const cmd = `intercom send to ${routeEntry.intercom_target_session}: ${payload}`;

  sendToAtomic(cmd, payload, 0);
});

function sendToAtomic(cmd, payload, attempt) {
  // --no-builtin-tools + --tools intercom: Slack message text is
  // untrusted input from anyone with channel access. Without this,
  // it becomes a prompt with full bash/write/edit access on the
  // host machine (RCE via prompt injection). Only intercom stays
  // enabled.
  //
  // spawn (not execFile) with stdio: ['ignore', 'pipe', 'pipe'] —
  // execFile leaves the child's stdin as an open, unwritten pipe;
  // `atomic -p` reads stdin to merge into the prompt and blocks
  // forever waiting for EOF that never comes. Closing stdin (via
  // 'ignore') lets it proceed immediately.
  const child = spawn(
    'atomic',
    ['--no-builtin-tools', '--tools', 'intercom', '-p', cmd],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, ATOMIC_TIMEOUT_MS);

  child.on('close', (code) => {
    clearTimeout(timer);
    if (code !== 0) {
      const errorMessage = timedOut
        ? `timed out after ${ATOMIC_TIMEOUT_MS}ms`
        : `exited with code ${code}: ${stderr.trim()}`;
      if (attempt < MAX_RETRIES - 1) {
        const delay = RETRY_BASE_MS * Math.pow(2, attempt);
        console.error(
          `[slack-bridge] atomic -p failed (attempt ${attempt + 1}/${MAX_RETRIES}), retrying in ${delay}ms:`,
          errorMessage
        );
        setTimeout(() => sendToAtomic(cmd, payload, attempt + 1), delay);
        return;
      }
      console.error('[slack-bridge] atomic -p failed after all retries:', errorMessage);
      appendFailedMessage(payload, errorMessage);
      return;
    }
    console.log('[slack-bridge] forwarded message:', payload, '|', stdout.trim());
  });

  child.on('error', (err) => {
    clearTimeout(timer);
    console.error('[slack-bridge] failed to spawn atomic:', err.message);
    appendFailedMessage(payload, `spawn error: ${err.message}`);
  });
}

function appendFailedMessage(payload, errorMessage) {
  const entry = JSON.stringify({
    payload,
    error: errorMessage,
    failedAt: new Date().toISOString(),
  });
  try {
    fs.appendFileSync(FAILED_QUEUE_PATH, entry + '\n');
  } catch (writeErr) {
    console.error('[slack-bridge] could not write to failed-messages.jsonl:', writeErr.message);
  }
}

app.error((error) => {
  console.error('[slack-bridge] app error:', error);
});

(async () => {
  try {
    const authRes = await app.client.auth.test({ token: SLACK_BOT_TOKEN });
    botUserId = authRes.user_id;
    console.log(`[slack-bridge] auth.test ok, bot user id: ${botUserId}`);
  } catch (err) {
    console.warn(
      '[slack-bridge] WARN: auth.test failed at startup — running in degraded mode.',
      'mentions_target will always be false until restart. Error:',
      err.message
    );
  }

  await app.start();
  console.log('[slack-bridge] running (Socket Mode). Routing per project-channels.json (dynamic).');
})();
