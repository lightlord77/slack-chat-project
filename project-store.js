'use strict';

// Shared, dependency-free module for the directory<->channel<->intercom
// map used by both the bridge (index.js) and the vendored MCP fork
// (mcp-slack-server/index.ts, via a plain require() — see that file).
// Two long-running, separate Node processes read/write this file, so
// state lives on disk, not in memory. See README.md for the format.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STORE_PATH = path.join(__dirname, 'project-channels.json');

// Slack channel name rules (docs.slack.dev): lowercase, no spaces,
// only letters/numbers/hyphens/underscores, max 80 chars.
const SLACK_NAME_MAX = 80;

function slugifyChunk(input) {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Canonicalize a project directory path for use as a map key.
 * path.resolve (not realpath) — the directory must not need to exist
 * for this to be deterministic, and callers may canonicalize a path
 * before the directory is guaranteed reachable from this process.
 * @param {string} inputPath
 * @returns {string}
 */
function canonicalizePath(inputPath) {
  return path.resolve(inputPath);
}

/**
 * Pure, deterministic, Slack-legal channel-name slug for a project
 * directory: lowercase basename slug + first 8 hex chars of
 * sha1(absolutePath), so two directories that share a basename still
 * get different, both Slack-legal, channel names.
 * @param {string} absolutePath
 * @returns {string}
 */
function channelSlugForPath(absolutePath) {
  const resolved = canonicalizePath(absolutePath);
  const base = slugifyChunk(path.basename(resolved)) || 'project';
  const hash = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 8);
  const name = `${base}-${hash}`;
  return name.length > SLACK_NAME_MAX ? name.slice(0, SLACK_NAME_MAX) : name;
}

/**
 * Deterministic intercom_target_session convention: lowercase,
 * hyphenated slug of the directory's basename. Documented in
 * README.md — this MUST match the actual name of the Atomic session
 * running in that project directory for `intercom send to X:` to
 * resolve. Unlike channelSlugForPath, no hash suffix: intercom
 * session names are human-facing, and matching the directory's plain
 * name is the documented convention this cycle.
 * @param {string} absolutePath
 * @returns {string}
 */
function intercomTargetForPath(absolutePath) {
  const resolved = canonicalizePath(absolutePath);
  return slugifyChunk(path.basename(resolved)) || 'project';
}

/**
 * Reads the persistent map. Missing file -> empty map (fail-closed:
 * no entries means no channel is routed/allowed). Corrupt/unparseable
 * file also degrades to empty map rather than throwing and crashing a
 * long-running process — logged loudly, never silent.
 * @param {string} [storePath]
 * @returns {Record<string, {channel_id: string, channel_name: string, intercom_target_session: string, created_at: string}>}
 */
function readMap(storePath) {
  const target = storePath || STORE_PATH;
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    console.error(`[project-store] failed to read ${target}, treating as empty:`, err.message);
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`[project-store] ${target} did not contain a JSON object, treating as empty`);
      return {};
    }
    return parsed;
  } catch (err) {
    console.error(`[project-store] failed to parse ${target}, treating as empty:`, err.message);
    return {};
  }
}

/**
 * Atomic write: serialize fully, write to a temp file in the same
 * directory, then rename over the target. rename() on the same
 * filesystem is atomic, so a reader never observes a partial file —
 * it sees either the old content or the new content, never a mix.
 * Known, accepted limitation: two near-simultaneous writes to
 * *different* directories can race last-write-wins on the whole file
 * (each write re-reads then rewrites the full map). Not distributed
 * locking; acceptable given human-paced trigger cadence.
 * @param {Record<string, unknown>} map
 * @param {string} [storePath]
 */
function writeMapAtomic(map, storePath) {
  const target = storePath || STORE_PATH;
  const dir = path.dirname(target);
  const tmpPath = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  const serialized = JSON.stringify(map, null, 2) + '\n'; // throws before any fs write on bad input (e.g. circular refs)
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, target);
}

/**
 * Reads the map, sets one entry, and writes it back atomically.
 * @param {string} absolutePath
 * @param {{channel_id: string, channel_name: string, intercom_target_session: string, created_at: string}} entry
 * @param {string} [storePath]
 */
function setEntry(absolutePath, entry, storePath) {
  const resolved = canonicalizePath(absolutePath);
  const map = readMap(storePath);
  map[resolved] = entry;
  writeMapAtomic(map, storePath);
  return map;
}

/**
 * Pure lookup: find the map entry (if any) whose channel_id matches.
 * Used by the bridge to route an incoming Slack message to its
 * project's intercom target. No entry -> not a tracked project
 * channel -> caller must ignore, never fall back to a stale default.
 * @param {Record<string, {channel_id: string}>} map
 * @param {string} channelId
 * @returns {{channel_id: string, channel_name: string, intercom_target_session: string, created_at: string} | null}
 */
function findEntryByChannelId(map, channelId) {
  if (!channelId) return null;
  for (const entry of Object.values(map)) {
    if (entry && entry.channel_id === channelId) return entry;
  }
  return null;
}

/**
 * Idempotent ensure-channel logic, shared by the MCP tool
 * (slack_ensure_project_channel) and its unit tests. All Slack access
 * is injected via `deps` so this stays testable without live network
 * calls or the MCP SDK. Mutates `deps.allowlist` (a Set<string>) in
 * place so a newly created channel is immediately postable without a
 * server restart.
 *
 * @param {string} projectDir
 * @param {{
 *   fetchChannelInfo: (channelId: string) => Promise<{ok: boolean, channel?: {is_archived?: boolean}}>,
 *   createChannel: (name: string) => Promise<{ok: boolean, error?: string, channel?: {id: string}}>,
 *   inviteUser: (channelId: string, userId: string) => Promise<{ok: boolean, error?: string}>,
 *   postWelcome: (channelId: string, text: string) => Promise<unknown>,
 *   allowlist: Set<string>,
 *   ownerUserId?: string,
 *   storePath?: string,
 * }} deps
 */
async function ensureProjectChannel(projectDir, deps) {
  const { fetchChannelInfo, createChannel, inviteUser, postWelcome, allowlist, ownerUserId, storePath } = deps;
  const resolved = canonicalizePath(projectDir);
  const map = readMap(storePath);
  const existing = map[resolved];

  if (existing && existing.channel_id) {
    const info = await fetchChannelInfo(existing.channel_id);

    if (info && info.ok && info.channel && !info.channel.is_archived) {
      allowlist.add(existing.channel_id);
      return { ...existing, created: false };
    }

    // A verified "channel is genuinely gone" signal: Slack itself
    // confirms non-existence (channel_not_found) or confirms
    // archived status (ok:true, channel.is_archived:true). Only
    // these are safe grounds to recreate.
    const genuinelyGone =
      (info && info.ok === false && info.error === 'channel_not_found') ||
      (info && info.ok === true && info.channel && info.channel.is_archived === true);

    if (!genuinelyGone) {
      // Any other failure — missing_scope, network error, rate
      // limit, malformed response — means we could NOT verify the
      // channel's real state. Recreating on an unverifiable failure
      // caused a live name_taken bug in the source implementation
      // this module ports (missing channels:read scope silently
      // misread as "channel is gone"). Fail loud instead.
      throw new Error(
        `Could not verify cached channel ${existing.channel_id} for ${resolved}: ` +
          `conversations.info returned ${JSON.stringify(info)}. Refusing to blindly ` +
          `recreate — this may be a permissions or network problem, not a genuinely ` +
          `missing channel. Fix the underlying cause (e.g. missing channels:read scope) ` +
          `and retry.`
      );
    }

    console.error(
      `[project-store] cached channel ${existing.channel_id} for ${resolved} is archived or missing ` +
        `(conversations.info: ${JSON.stringify(info)}) — treating as needs-creation, not failing silently.`
    );
  }

  const channelName = channelSlugForPath(resolved);
  const createRes = await createChannel(channelName);
  if (!createRes || !createRes.ok || !createRes.channel || !createRes.channel.id) {
    throw new Error(`conversations.create failed for "${channelName}": ${createRes && createRes.error}`);
  }
  const channelId = createRes.channel.id;

  if (ownerUserId) {
    const inviteRes = await inviteUser(channelId, ownerUserId);
    if (!inviteRes || !inviteRes.ok) {
      console.error(`[project-store] conversations.invite failed for ${channelId}/${ownerUserId}: ${inviteRes && inviteRes.error}`);
    }
  } else {
    console.error('[project-store] OWNER_SLACK_USER_ID not set — skipping invite for new channel', channelId);
  }

  // Postable immediately, before persisting — matches spec: "add the
  // new channel_id to the in-memory channel-guard allowlist Set
  // immediately (no restart required)".
  allowlist.add(channelId);

  await postWelcome(channelId, `:wave: Channel created for project \`${resolved}\`.`);

  const entry = {
    channel_id: channelId,
    channel_name: channelName,
    intercom_target_session: intercomTargetForPath(resolved),
    created_at: new Date().toISOString(),
  };
  setEntry(resolved, entry, storePath);
  return { ...entry, created: true };
}

module.exports = {
  STORE_PATH,
  canonicalizePath,
  channelSlugForPath,
  intercomTargetForPath,
  readMap,
  writeMapAtomic,
  setEntry,
  findEntryByChannelId,
  ensureProjectChannel,
};
