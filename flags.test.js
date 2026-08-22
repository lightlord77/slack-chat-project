'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  escapeRegExp,
  buildPlainTextMentionRegex,
  mentionsTarget,
  threadRootIsTarget,
  plainTextMention,
} = require('./flags');

const BOT_ID = 'U0TESTBOT01';
const MENTION_NAME = 'TestBot';

test('mentionsTarget: true on literal <@BOT_ID> mention', () => {
  assert.equal(mentionsTarget(`hey <@${BOT_ID}> can you check this`, BOT_ID), true);
});

test('mentionsTarget: false when no mention present', () => {
  assert.equal(mentionsTarget('hey testbot can you check this', BOT_ID), false);
});

test('mentionsTarget: false when mentioning a different user id', () => {
  assert.equal(mentionsTarget('hey <@U9999999999>', BOT_ID), false);
});

test('mentionsTarget: false on empty/missing text', () => {
  assert.equal(mentionsTarget('', BOT_ID), false);
  assert.equal(mentionsTarget(undefined, BOT_ID), false);
});

test('mentionsTarget: false when botUserId is missing (degraded mode)', () => {
  assert.equal(mentionsTarget(`hey <@${BOT_ID}>`, undefined), false);
});

test('threadRootIsTarget: true when root message user is the bot', () => {
  assert.equal(threadRootIsTarget({ user: BOT_ID }, BOT_ID), true);
});

test('threadRootIsTarget: false when root message user is someone else', () => {
  assert.equal(threadRootIsTarget({ user: 'U1111111111' }, BOT_ID), false);
});

test('threadRootIsTarget: false when root message is missing/null', () => {
  assert.equal(threadRootIsTarget(null, BOT_ID), false);
  assert.equal(threadRootIsTarget(undefined, BOT_ID), false);
});

test('threadRootIsTarget: false when botUserId is missing', () => {
  assert.equal(threadRootIsTarget({ user: BOT_ID }, undefined), false);
});

test('plainTextMention: true on standalone mention name (capitalized as configured)', () => {
  assert.equal(plainTextMention('TestBot, can you check this?', MENTION_NAME), true);
});

test('plainTextMention: true case-insensitive (lowercase text)', () => {
  assert.equal(plainTextMention('hey testbot can you check this', MENTION_NAME), true);
});

test('plainTextMention: true case-insensitive (uppercase text)', () => {
  assert.equal(plainTextMention('TESTBOT PLEASE RESPOND', MENTION_NAME), true);
});

test('plainTextMention: true with trailing punctuation', () => {
  assert.equal(plainTextMention('testbot?', MENTION_NAME), true);
  assert.equal(plainTextMention('hey testbot,', MENTION_NAME), true);
});

test('plainTextMention: false on a longer word containing the name (word-boundary excludes partial match)', () => {
  assert.equal(plainTextMention('ask testbotter about this', MENTION_NAME), false);
});

test('plainTextMention: false when the name is not present at all', () => {
  assert.equal(plainTextMention('hey team, status update please', MENTION_NAME), false);
});

test('plainTextMention: false on empty/missing text or name', () => {
  assert.equal(plainTextMention('', MENTION_NAME), false);
  assert.equal(plainTextMention(undefined, MENTION_NAME), false);
  assert.equal(plainTextMention('testbot', ''), false);
  assert.equal(plainTextMention('testbot', undefined), false);
});

test('escapeRegExp: escapes all regex metacharacters', () => {
  assert.equal(escapeRegExp('a.b*c?d^e$f{g}h(i)j|k[l]m\\n'), 'a\\.b\\*c\\?d\\^e\\$f\\{g\\}h\\(i\\)j\\|k\\[l\\]m\\\\n');
});

test('buildPlainTextMentionRegex: name with a regex metacharacter (Bot.Helper) matches only the literal name', () => {
  const re = buildPlainTextMentionRegex('Bot.Helper');
  // Literal match, case-insensitive.
  assert.equal(re.test('hey Bot.Helper are you there'), true);
  assert.equal(re.test('hey bot.helper are you there'), true);
  // Must NOT behave as "Bot<any char>Helper" — the metachar is escaped,
  // so a different character in that position must not match.
  assert.equal(re.test('hey BotXHelper are you there'), false);
  assert.equal(re.test('hey Bot_Helper are you there'), false);
});

test('plainTextMention: name with regex metacharacter end-to-end (via plainTextMention)', () => {
  assert.equal(plainTextMention('hey Bot.Helper are you there', 'Bot.Helper'), true);
  assert.equal(plainTextMention('hey BotXHelper are you there', 'Bot.Helper'), false);
});

test('buildPlainTextMentionRegex: returns null for empty/missing name', () => {
  assert.equal(buildPlainTextMentionRegex(''), null);
  assert.equal(buildPlainTextMentionRegex(undefined), null);
});
