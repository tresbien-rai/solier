/**
 * Orphaned avatar/expression image sweep & 250 MB Drive-cache LRU eviction (OI-01..04)
 *
 * Two reconciliation jobs over `server/data/avatars/`:
 *   1. **Orphan sweep:** deletes unreferenced files on disk (respecting dotfiles,
 *      `tmp_*` atomic write staging files, and the 5-minute mtime grace window).
 *   2. **Drive-cache LRU bound (`DEFAULT_MAX_CACHE_BYTES = 250 MB`):** when total
 *      bytes in `AVATARS_DIR` exceed the cache budget, evicts the least-recently-
 *      touched (`mtimeMs`) local cache copies of `drive:<id>:<cacheFile>` portraits
 *      until within budget. Pure local-only portraits (from `ALLOW_DEV_LOGIN` or
 *      offline PC mode, where Google Drive is not backing the file) are NEVER
 *      evicted; evicted `drive:*` portraits transparently re-fetch from Google
 *      Drive on next view.
 */

const fs = require('fs');
const path = require('path');
const dal = require('../db/dal');
const { logger } = require('../utils/logger');
const {
  AVATARS_DIR,
  DEFAULT_MAX_CACHE_BYTES,
  parseAvatarRef,
  collectPersonaStorageRefs,
} = require('../utils/avatarStore');

const DEFAULT_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 30 * 1000;

/**
 * Partition all DB-referenced avatar filenames into:
 *   - `referenced`: every local cache/upload filename currently in use
 *   - `evictableDriveCache`: filenames backed by Google Drive (`drive:*`) and
 *     not referenced by any local-only record, making them safe for LRU eviction
 * @returns {{ referenced: Set<string>, evictableDriveCache: Set<string> }}
 */
function collectReferenceSets() {
  const referenced = new Set();
  const driveBacked = new Set();
  const localOnly = new Set();

  for (const persona of dal.getAllPersonaImageRefs()) {
    const refs = collectPersonaStorageRefs(persona);
    for (const f of refs.cacheFiles) referenced.add(f);
    for (const f of refs.driveCacheFiles) driveBacked.add(f);
    for (const f of refs.localOnlyFiles) localOnly.add(f);
  }

  for (const rawRef of dal.getAllUserProfileAvatarRefs()) {
    const parsed = parseAvatarRef(rawRef);
    if (!parsed) continue;
    if (parsed.kind === 'local') {
      referenced.add(parsed.cacheFilename);
      localOnly.add(parsed.cacheFilename);
    } else if (parsed.kind === 'drive') {
      referenced.add(parsed.cacheFilename);
      driveBacked.add(parsed.cacheFilename);
    }
  }

  const evictableDriveCache = new Set();
  for (const f of driveBacked) {
    if (!localOnly.has(f)) evictableDriveCache.add(f);
  }

  return { referenced, evictableDriveCache };
}

/**
 * Build the set of every image filename in `AVATARS_DIR` referenced by any
 * persona or user profile in the DB.
 * @returns {Set<string>}
 */
function collectReferencedFiles() {
  return collectReferenceSets().referenced;
}

/**
 * Delete unreferenced orphan files in `avatarsDir`, then enforce the soft LRU
 * size cap across Drive-backed cache files. Synchronous and best-effort.
 *
 * @param {{ graceMs?: number, maxCacheBytes?: number, avatarsDir?: string }} [opts]
 * @returns {{ scanned: number, referenced: number, deleted: number, evicted: number, cacheBytes: number }}
 */
function sweepOrphanedAvatars({
  graceMs = DEFAULT_GRACE_MS,
  maxCacheBytes,
  avatarsDir = AVATARS_DIR,
} = {}) {
  let files;
  try {
    files = fs.readdirSync(avatarsDir);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ err, dir: avatarsDir }, 'avatar sweep: cannot read directory');
    }
    return { scanned: 0, referenced: 0, deleted: 0, evicted: 0, cacheBytes: 0 };
  }

  const envCap = Number(process.env.AVATAR_CACHE_MAX_BYTES);
  const budget = Number.isFinite(maxCacheBytes) && maxCacheBytes >= 0
    ? maxCacheBytes
    : (Number.isFinite(envCap) && envCap > 0 ? envCap : DEFAULT_MAX_CACHE_BYTES);

  const { referenced, evictableDriveCache } = collectReferenceSets();
  const cutoff = Date.now() - graceMs;
  let deleted = 0;
  let totalBytes = 0;
  const evictCandidates = [];

  for (const filename of files) {
    if (filename.startsWith('.')) continue;       // dotfiles, e.g. .gitkeep
    if (filename.startsWith('tmp_')) continue;    // in-flight upload / atomic cache write

    const filePath = path.join(avatarsDir, filename);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    if (!referenced.has(filename)) {
      if (stat.mtimeMs > cutoff) {
        totalBytes += stat.size;
        continue; // too fresh — maybe mid-upload
      }
      try {
        fs.unlinkSync(filePath);
        deleted += 1;
      } catch (err) {
        if (err.code !== 'ENOENT') {
          logger.warn({ err, filename }, 'avatar sweep: failed to delete orphan');
        }
      }
      continue;
    }

    totalBytes += stat.size;
    if (evictableDriveCache.has(filename) && stat.mtimeMs <= cutoff) {
      evictCandidates.push({ filename, filePath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }

  let evicted = 0;
  if (totalBytes > budget && evictCandidates.length > 0) {
    evictCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of evictCandidates) {
      if (totalBytes <= budget) break;
      try {
        fs.unlinkSync(item.filePath);
        totalBytes = Math.max(0, totalBytes - item.size);
        evicted += 1;
      } catch (err) {
        if (err.code !== 'ENOENT') {
          logger.warn({ err, filename: item.filename }, 'avatar sweep: failed to evict cached Drive portrait');
        }
      }
    }
  }

  logger.info(
    { scanned: files.length, referenced: referenced.size, deleted, evicted, cacheBytes: totalBytes },
    'avatar sweep complete'
  );
  return { scanned: files.length, referenced: referenced.size, deleted, evicted, cacheBytes: totalBytes };
}

function startAvatarSweep({ intervalMs, initialDelayMs = DEFAULT_INITIAL_DELAY_MS } = {}) {
  if (process.env.NODE_ENV === 'test' || process.env.AVATAR_SWEEP_ENABLED === 'false') {
    return null;
  }

  const interval =
    intervalMs || Number(process.env.AVATAR_SWEEP_INTERVAL_MS) || DEFAULT_INTERVAL_MS;

  const run = () => {
    try {
      sweepOrphanedAvatars();
    } catch (err) {
      logger.error({ err }, 'avatar sweep crashed');
    }
  };

  const first = setTimeout(run, initialDelayMs);
  if (first.unref) first.unref();

  const timer = setInterval(run, interval);
  if (timer.unref) timer.unref();

  logger.info({ intervalMs: interval }, 'avatar sweep scheduled');
  return timer;
}

module.exports = {
  sweepOrphanedAvatars,
  startAvatarSweep,
  collectReferencedFiles,
  collectReferenceSets,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_CACHE_BYTES,
};
