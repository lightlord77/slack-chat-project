'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseAllowlist, isChannelAllowed } = require('./channel-guard');

test('parseAllowlist: single channel', () => {
  const set = parseAllowlist('C1234567890');
  assert.equal(set.has('C1234567890'), true);
  assert.equal(set.size, 1);
});

test('parseAllowlist: multiple channels, trims whitespace', () => {
  const set = parseAllowlist('C1234567890, C1111111111 ,C2222222222');
  assert.deepEqual([...set].sort(), ['C1111111111', 'C1234567890', 'C2222222222']);
});

test('parseAllowlist: empty/undefined yields empty set (fail-closed)', () => {
  assert.equal(parseAllowlist('').size, 0);
  assert.equal(parseAllowlist(undefined).size, 0);
});

test('isChannelAllowed: true for a channel in the allowlist', () => {
  const set = parseAllowlist('C1234567890');
  assert.equal(isChannelAllowed('C1234567890', set), true);
});

test('isChannelAllowed: false for a channel not in the allowlist', () => {
  const set = parseAllowlist('C1234567890');
  assert.equal(isChannelAllowed('C0000000000', set), false);
});

test('isChannelAllowed: false when allowlist is empty (no config = deny all, not allow all)', () => {
  const set = parseAllowlist('');
  assert.equal(isChannelAllowed('C1234567890', set), false);
});

test('isChannelAllowed: false for missing/empty channelId', () => {
  const set = parseAllowlist('C1234567890');
  assert.equal(isChannelAllowed('', set), false);
  assert.equal(isChannelAllowed(undefined, set), false);
});
