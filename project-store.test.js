'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  channelSlugForPath,
  intercomTargetForPath,
  readMap,
  writeMapAtomic,
  setEntry,
  findEntryByChannelId,
  ensureProjectChannel,
} = require('./project-store');

const SLACK_NAME_RE = /^[a-z0-9_-]+$/;

function tmpStorePath() {
  return path.join(os.tmpdir(), `project-channels-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
}

function tmpProjectDir(name) {
  return path.join(os.tmpdir(), `project-store-fixture-${process.pid}`, name);
}

// --- channelSlugForPath: pure, deterministic, Slack-legal ---

test('channelSlugForPath: same directory always produces the same slug', () => {
  const dir = tmpProjectDir('some-project');
  const a = channelSlugForPath(dir);
  const b = channelSlugForPath(dir);
  assert.equal(a, b);
});

test('channelSlugForPath: two directories with the same basename produce different, both Slack-legal names', () => {
  const a = channelSlugForPath(path.join(tmpProjectDir('parent-a'), 'foo'));
  const b = channelSlugForPath(path.join(tmpProjectDir('parent-b'), 'foo'));
  assert.notEqual(a, b);
  assert.match(a, SLACK_NAME_RE);
  assert.match(b, SLACK_NAME_RE);
  assert.ok(a.length <= 80);
  assert.ok(b.length <= 80);
});

test('channelSlugForPath: uppercase/space/dot basenames are sanitized to Slack-legal charset', () => {
  const slug = channelSlugForPath(tmpProjectDir('My Cool.Project!!'));
  assert.match(slug, SLACK_NAME_RE);
});

// --- intercomTargetForPath: pure, deterministic ---

test('intercomTargetForPath: deterministic slug of the basename', () => {
  const dir = tmpProjectDir('my-atomic-session');
  assert.equal(intercomTargetForPath(dir), 'my-atomic-session');
  assert.equal(intercomTargetForPath(dir), intercomTargetForPath(dir));
});

// --- atomic write ---

test('writeMapAtomic: write then read round-trips correctly, no temp file left behind', () => {
  const storePath = tmpStorePath();
  try {
    writeMapAtomic({ '/a/b': { channel_id: 'C1' } }, storePath);
    const map = readMap(storePath);
    assert.deepEqual(map, { '/a/b': { channel_id: 'C1' } });
    const dirEntries = fs.readdirSync(path.dirname(storePath));
    const stray = dirEntries.filter((f) => f.includes(path.basename(storePath)) && f !== path.basename(storePath));
    assert.deepEqual(stray, []);
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('writeMapAtomic: on serialization failure, previous file is left fully intact', () => {
  const storePath = tmpStorePath();
  try {
    writeMapAtomic({ '/a/b': { channel_id: 'C1' } }, storePath);
    const circular = {};
    circular.self = circular;
    assert.throws(() => writeMapAtomic(circular, storePath));
    // Previous valid content must be untouched — no partial write.
    const map = readMap(storePath);
    assert.deepEqual(map, { '/a/b': { channel_id: 'C1' } });
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('readMap: missing file yields empty map (fail-closed)', () => {
  const storePath = tmpStorePath(); // never created
  assert.deepEqual(readMap(storePath), {});
});

test('readMap: corrupt JSON yields empty map, does not throw', () => {
  const storePath = tmpStorePath();
  try {
    fs.writeFileSync(storePath, '{not valid json', 'utf8');
    assert.deepEqual(readMap(storePath), {});
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('setEntry: persists a new entry retrievable via readMap', () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('proj');
  try {
    setEntry(projectDir, { channel_id: 'C2', channel_name: 'proj', intercom_target_session: 'proj', created_at: 'x' }, storePath);
    const map = readMap(storePath);
    assert.equal(map[path.resolve(projectDir)].channel_id, 'C2');
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

// --- findEntryByChannelId: pure routing lookup ---

test('findEntryByChannelId: resolves the entry for a mapped channel', () => {
  const map = { '/a': { channel_id: 'C1', intercom_target_session: 'my-session' } };
  const entry = findEntryByChannelId(map, 'C1');
  assert.equal(entry.intercom_target_session, 'my-session');
});

test('findEntryByChannelId: returns null for an unmapped channel', () => {
  const map = { '/a': { channel_id: 'C1', intercom_target_session: 'my-session' } };
  assert.equal(findEntryByChannelId(map, 'C_UNKNOWN'), null);
});

test('findEntryByChannelId: returns null for missing/empty channelId', () => {
  const map = { '/a': { channel_id: 'C1' } };
  assert.equal(findEntryByChannelId(map, ''), null);
  assert.equal(findEntryByChannelId(map, undefined), null);
});

// --- ensureProjectChannel: idempotency, allowlist mutation, transitions ---

function makeDeps(overrides) {
  const allowlist = new Set();
  const createChannel = (name) =>
    Promise.resolve({ ok: true, channel: { id: 'C_NEW', name } });
  const fetchChannelInfo = () =>
    Promise.resolve({ ok: true, channel: { is_archived: false } });
  const inviteUser = () => Promise.resolve({ ok: true });
  const postWelcome = () => Promise.resolve({ ok: true });
  return Object.assign(
    { allowlist, createChannel, fetchChannelInfo, inviteUser, postWelcome, ownerUserId: 'U123' },
    overrides
  );
}

test('ensureProjectChannel: creates a channel on first call', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_NEW', name } });
      },
    });
    const result = await ensureProjectChannel(projectDir, deps);
    assert.equal(result.created, true);
    assert.equal(result.channel_id, 'C_NEW');
    assert.equal(createCalls, 1);
    assert.ok(deps.allowlist.has('C_NEW'));
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: idempotent — second call for the same directory does not call conversations.create again', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_NEW', name } });
      },
    });
    const first = await ensureProjectChannel(projectDir, deps);
    const second = await ensureProjectChannel(projectDir, deps);
    assert.equal(createCalls, 1);
    assert.equal(second.created, false);
    assert.equal(second.channel_id, first.channel_id);
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: recreates when the cached channel is archived, and logs the transition', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_SECOND', name } });
      },
      fetchChannelInfo: () => Promise.resolve({ ok: true, channel: { is_archived: true } }),
    });
    await ensureProjectChannel(projectDir, deps);
    // Force a stale cached entry as if it were archived on Slack's side.
    setEntry(projectDir, {
      channel_id: 'C_STALE', channel_name: 'stale', intercom_target_session: 'demo-project', created_at: 'x',
    }, storePath);
    const result = await ensureProjectChannel(projectDir, deps);
    assert.equal(result.created, true);
    assert.equal(result.channel_id, 'C_SECOND');
    assert.equal(createCalls, 2);
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: recreates when the cached channel is genuinely gone (channel_not_found)', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_SECOND', name } });
      },
      fetchChannelInfo: () => Promise.resolve({ ok: false, error: 'channel_not_found' }),
    });
    setEntry(projectDir, {
      channel_id: 'C_STALE', channel_name: 'stale', intercom_target_session: 'demo-project', created_at: 'x',
    }, storePath);
    const result = await ensureProjectChannel(projectDir, deps);
    assert.equal(result.created, true);
    assert.equal(result.channel_id, 'C_SECOND');
    assert.equal(createCalls, 1);
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: REGRESSION — missing_scope on conversations.info must NOT be treated as "channel gone"; must throw, never call conversations.create', async () => {
  // Ported regression: a live bug in the source implementation this
  // module generalizes treated a missing channels:read scope on
  // conversations.info as "channel is gone" and silently recreated
  // it, colliding with the still-live channel on the Slack side
  // (name_taken). This test pins the fix: only a verified
  // channel_not_found or is_archived:true is grounds to recreate.
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_SHOULD_NOT_BE_CREATED', name } });
      },
      fetchChannelInfo: () => Promise.resolve({ ok: false, error: 'missing_scope', needed: 'channels:read' }),
    });
    setEntry(projectDir, {
      channel_id: 'C_EXISTING', channel_name: 'existing', intercom_target_session: 'demo-project', created_at: 'x',
    }, storePath);
    await assert.rejects(
      () => ensureProjectChannel(projectDir, deps),
      /missing_scope|Could not verify/
    );
    assert.equal(createCalls, 0, 'must not attempt to recreate on an unverifiable permission error');
    // Cached entry must survive untouched — we failed loud, we did not corrupt state.
    assert.equal(readMap(storePath)[path.resolve(projectDir)].channel_id, 'C_EXISTING');
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: network/malformed fetchChannelInfo response also fails loud, does not recreate', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let createCalls = 0;
    const deps = makeDeps({
      storePath,
      createChannel: (name) => {
        createCalls += 1;
        return Promise.resolve({ ok: true, channel: { id: 'C_SHOULD_NOT_BE_CREATED', name } });
      },
      fetchChannelInfo: () => Promise.reject(new Error('fetch failed: ECONNRESET')),
    });
    setEntry(projectDir, {
      channel_id: 'C_EXISTING', channel_name: 'existing', intercom_target_session: 'demo-project', created_at: 'x',
    }, storePath);
    await assert.rejects(() => ensureProjectChannel(projectDir, deps));
    assert.equal(createCalls, 0);
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: throws on conversations.create failure, does not persist an entry', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    const deps = makeDeps({
      storePath,
      createChannel: () => Promise.resolve({ ok: false, error: 'name_taken' }),
    });
    await assert.rejects(() => ensureProjectChannel(projectDir, deps));
    assert.deepEqual(readMap(storePath), {});
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});

test('ensureProjectChannel: warns and continues (does not throw) when ownerUserId is unset', async () => {
  const storePath = tmpStorePath();
  const projectDir = tmpProjectDir('demo-project');
  try {
    let inviteCalls = 0;
    const deps = makeDeps({
      storePath,
      ownerUserId: undefined,
      inviteUser: () => {
        inviteCalls += 1;
        return Promise.resolve({ ok: true });
      },
    });
    const result = await ensureProjectChannel(projectDir, deps);
    assert.equal(result.created, true);
    assert.equal(inviteCalls, 0, 'must not attempt an invite with no configured user id');
  } finally {
    fs.rmSync(storePath, { force: true });
  }
});
