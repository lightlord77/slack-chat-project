'use strict';

// Pure, unit-testable functions for the "addressed to the target
// Atomic session" gate. Deterministic flags only, no semantic/
// name-based guessing beyond the configured mention name.

/**
 * Escapes regex special characters in a string so it can be embedded
 * literally inside a RegExp pattern.
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a case-insensitive, whole-word regex that matches the given
 * mention name literally (special regex characters in the name are
 * escaped, so e.g. "Bot.Helper" matches only that literal string, not
 * "BotXHelper" or similar).
 * @param {string} name
 * @returns {RegExp | null} null if name is empty/missing
 */
function buildPlainTextMentionRegex(name) {
  if (!name) return null;
  const escaped = escapeRegExp(name);
  return new RegExp(`\\b${escaped}\\b`, 'i');
}

/**
 * TRUE if message.text contains a literal Slack mention of the bot,
 * i.e. the exact substring `<@BOT_USER_ID>`.
 * @param {string} text
 * @param {string} botUserId
 * @returns {boolean}
 */
function mentionsTarget(text, botUserId) {
  if (!text || !botUserId) return false;
  return text.includes(`<@${botUserId}>`);
}

/**
 * TRUE if the given thread root message was posted by the bot.
 * Pure given the root message object (caller fetches it via
 * conversations.replies before calling this).
 * @param {{ user?: string, bot_id?: string } | null | undefined} rootMessage
 * @param {string} botUserId
 * @returns {boolean}
 */
function threadRootIsTarget(rootMessage, botUserId) {
  if (!rootMessage || !botUserId) return false;
  return rootMessage.user === botUserId;
}

/**
 * Case-insensitive whole-word match on the configured BOT_MENTION_NAME,
 * ASCII word boundary (\b). Accepts known false positives (e.g.
 * off-topic mentions of the same word) by design — this flag only
 * feeds the target session's own live judgment, it never triggers an
 * automatic post by itself. Does not match a longer word containing
 * the name as a substring (word boundary excludes it) and does not
 * match accented/diacritic variants (documented limitation, not a
 * bug).
 * @param {string} text
 * @param {string} name configured BOT_MENTION_NAME
 * @returns {boolean}
 */
function plainTextMention(text, name) {
  if (!text || !name) return false;
  const re = buildPlainTextMentionRegex(name);
  if (!re) return false;
  return re.test(text);
}

module.exports = {
  escapeRegExp,
  buildPlainTextMentionRegex,
  mentionsTarget,
  threadRootIsTarget,
  plainTextMention,
};
