'use strict';

// Pure allowlist check. Closes a real gap in the upstream (archived)
// @modelcontextprotocol/server-slack: its SLACK_CHANNEL_IDS env var
// only restricted slack_list_channels — it was never consulted by
// postMessage()/postReply(). This module is the actual enforcement
// point, checked before any network call in index.ts.

/**
 * Parses a comma-separated SLACK_CHANNEL_IDS env value into a Set of
 * trimmed channel IDs. Empty/undefined input yields an empty Set,
 * which isChannelAllowed treats as "deny everything" (fail-closed —
 * no allowlist configured means no posting, not "allow everything").
 * @param {string | undefined} envValue
 * @returns {Set<string>}
 */
function parseAllowlist(envValue) {
  if (!envValue) return new Set();
  return new Set(
    envValue
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
  );
}

/**
 * @param {string} channelId
 * @param {Set<string>} allowlist
 * @returns {boolean}
 */
function isChannelAllowed(channelId, allowlist) {
  if (!channelId) return false;
  return allowlist.has(channelId);
}

module.exports = { parseAllowlist, isChannelAllowed };
