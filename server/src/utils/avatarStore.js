/**
 * Unified Avatar & Portrait Storage Layer (OI-04).
 *
 * Centralizes:
 *   1. High-fidelity `sharp` (`libwebp` / `cwebp`) image optimization:
 *      - Capped at `2048 × 2048` (`withoutEnlargement: true`)
 *      - `quality: 90`, `alphaQuality: 95`, `smartSubsample: true`, `effort: 6`
 *      - Zero double-compression passthrough for already-compact static WebPs
 *      - Full frame preservation for animated GIFs and animated WebPs
 *   2. Storage-backend abstraction for hosted web vs. local/offline PC runs:
 *      - `builtin:<pack>/<file>` — committed repo assets under `assets/personas/`
 *      - `drive:<driveFileId>:<cacheFilename>` — authoritative source in
 *        `Solier/Avatars/` on the user's Google Drive + fast local disk cache in
 *        `server/data/avatars/` (re-hydrated transparently on cache miss, and
 *        eligible for soft 250 MB LRU cache eviction)
 *      - `<localFilename>` — pure local disk storage when Google Drive is not
 *        configured (`ALLOW_DEV_LOGIN` or future local PC mode), never evicted
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const defaultDrive = require('./drive');
const AppError = require('./AppError');
const { logger } = require('./logger');

const AVATARS_DIR = path.resolve(__dirname, '../../data/avatars');
const BUILTIN_AVATARS_DIR = path.resolve(__dirname, '../../../assets/personas');

const BUILTIN_PREFIX = 'builtin:';
const DRIVE_PREFIX = 'drive:';

const BUILTIN_REF_RE = /^builtin:([a-z0-9_-]+\/[a-z0-9_-]+\.(?:webp|png|jpg|jpeg|gif))$/i;
const DRIVE_REF_RE = /^drive:([A-Za-z0-9_-]{2,160}):([A-Za-z0-9_.-]+\.(?:webp|png|jpg|jpeg|gif))$/i;
const LOCAL_REF_RE = /^[A-Za-z0-9_.-]+\.(?:webp|png|jpg|jpeg|gif)$/i;

const MAX_AVATAR_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB pre-optimization ceiling
const AVATAR_MAX_EDGE = 2048;
const WEBP_QUALITY = 90;
const WEBP_ALPHA_QUALITY = 95;
const WEBP_EFFORT = 6;
const PASSTHROUGH_WEBP_MAX_BYTES = 1.5 * 1024 * 1024; // 1.5 MB
const PASSTHROUGH_GIF_MAX_BYTES = 3 * 1024 * 1024;    // 3 MB

const DEFAULT_MAX_CACHE_BYTES = 250 * 1024 * 1024;     // 250 MB soft LRU budget
const LRU_TOUCH_THROTTLE_MS = 60 * 1000;               // avoid utimes churn on bursts

const ALLOWED_SHARP_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);

/** Deduplicate concurrent cache-miss Drive downloads by `driveFileId`. */
const inflightDownloads = new Map();

try {
  fs.mkdirSync(AVATARS_DIR, { recursive: true });
} catch (err) {
  logger.error({ err, dir: AVATARS_DIR }, 'Failed to ensure avatars directory exists');
}

// =============================================================================
// Reference Parsing & Path Guards
// =============================================================================

function isBuiltinImageRef(ref) {
  return typeof ref === 'string' && ref.startsWith(BUILTIN_PREFIX);
}

function isDriveImageRef(ref) {
  return typeof ref === 'string' && ref.startsWith(DRIVE_PREFIX);
}

function formatDriveAvatarRef(driveFileId, cacheFilename) {
  return `${DRIVE_PREFIX}${driveFileId}:${cacheFilename}`;
}

/**
 * Parse a stored avatar/expression reference string into its storage descriptor.
 * @param {unknown} ref
 * @returns {{ kind: 'builtin'|'drive'|'local'|'invalid', ref: string, builtinRel?: string, driveFileId?: string, cacheFilename?: string }|null}
 */
function parseAvatarRef(ref) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(BUILTIN_PREFIX)) {
    const m = trimmed.match(BUILTIN_REF_RE);
    if (!m) return { kind: 'invalid', ref: trimmed };
    return { kind: 'builtin', ref: trimmed, builtinRel: m[1] };
  }

  if (trimmed.startsWith(DRIVE_PREFIX)) {
    const m = trimmed.match(DRIVE_REF_RE);
    if (!m || m[2].includes('..')) return { kind: 'invalid', ref: trimmed };
    return {
      kind: 'drive',
      ref: trimmed,
      driveFileId: m[1],
      cacheFilename: m[2],
    };
  }

  if (!LOCAL_REF_RE.test(trimmed) || trimmed.includes('..')) {
    return { kind: 'invalid', ref: trimmed };
  }
  return {
    kind: 'local',
    ref: trimmed,
    cacheFilename: trimmed,
  };
}

function assertInsideAvatarsDir(filePath, avatarsDir = AVATARS_DIR) {
  const base = path.resolve(avatarsDir);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    logger.warn({ filePath, resolved, avatarsDir: base }, 'Path traversal attempt blocked');
    throw AppError.notFound('Avatar');
  }
}

function resolveBuiltinImagePath(ref) {
  const parsed = parseAvatarRef(ref);
  if (!parsed || parsed.kind !== 'builtin') {
    throw AppError.notFound('Avatar');
  }
  const resolved = path.resolve(BUILTIN_AVATARS_DIR, parsed.builtinRel);
  if (!resolved.startsWith(BUILTIN_AVATARS_DIR + path.sep)) {
    logger.warn({ ref, resolved }, 'Builtin avatar path traversal attempt blocked');
    throw AppError.notFound('Avatar');
  }
  return resolved;
}

function safeDelete(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ err, filePath }, 'Failed to delete avatar file');
    }
  }
}

function findFileByPattern(basePattern, avatarsDir = AVATARS_DIR) {
  try {
    const files = fs.readdirSync(avatarsDir);
    const match = files.find((f) => {
      const dot = f.lastIndexOf('.');
      const nameWithoutExt = dot === -1 ? f : f.substring(0, dot);
      return nameWithoutExt === basePattern;
    });
    return match ? path.join(avatarsDir, match) : null;
  } catch {
    return null;
  }
}

function writeCacheAtomic(avatarsDir, cacheFilename, buffer, basePatternToReplace = null) {
  fs.mkdirSync(avatarsDir, { recursive: true });
  const finalPath = path.join(avatarsDir, cacheFilename);
  assertInsideAvatarsDir(finalPath, avatarsDir);

  const tmpName = `tmp_cache_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(avatarsDir, tmpName);
  assertInsideAvatarsDir(tmpPath, avatarsDir);

  fs.writeFileSync(tmpPath, buffer);
  if (basePatternToReplace) {
    const existingPath = findFileByPattern(basePatternToReplace, avatarsDir);
    if (existingPath && path.resolve(existingPath) !== path.resolve(finalPath)) {
      assertInsideAvatarsDir(existingPath, avatarsDir);
      safeDelete(existingPath);
    }
  }
  fs.renameSync(tmpPath, finalPath);
  return finalPath;
}

function touchCacheFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const nowMs = Date.now();
    if (nowMs - stat.mtimeMs < LRU_TOUCH_THROTTLE_MS) return;
    const nowSec = nowMs / 1000;
    fs.utimesSync(filePath, nowSec, nowSec);
  } catch {
    // Non-fatal if vanished concurrently.
  }
}

// =============================================================================
// High-Fidelity `sharp` (`libwebp` / `cwebp`) Image Optimization
// =============================================================================

/**
 * Optimize an uploaded or imported portrait buffer using Google's `libwebp` via `sharp`.
 * - Preserves compact `<= 2048px` static WebPs untouched (zero lossy double-encode).
 * - Preserves animated GIFs and animated WebPs without flattening frames.
 * - Converts PNG/JPEG/oversized WebP/static GIF to WebP (`2048px` max edge,
 *   `quality: 90`, `alphaQuality: 95`, `smartSubsample: true`, `effort: 6`).
 *
 * @param {Buffer} inputBuffer
 * @param {{ maxEdge?: number }} [opts]
 * @returns {Promise<{ buffer: Buffer, mimeType: string, ext: string, animated: boolean, passthrough: boolean }>}
 */
async function optimizeAvatarImage(inputBuffer, { maxEdge = AVATAR_MAX_EDGE } = {}) {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
    throw AppError.validation('Empty or missing image data.');
  }

  let meta;
  try {
    meta = await sharp(inputBuffer, { animated: true, limitInputPixels: 100_000_000 }).metadata();
  } catch {
    throw AppError.validation('Invalid or unreadable image file.');
  }

  if (!meta || !ALLOWED_SHARP_FORMATS.has(meta.format)) {
    throw AppError.validation('Unsupported image format. Choose a PNG, JPG, GIF, or WebP image.');
  }

  const width = meta.width || 0;
  const frameHeight = meta.pageHeight || meta.height || 0;
  const withinBounds = width > 0 && frameHeight > 0 && width <= maxEdge && frameHeight <= maxEdge;
  const isAnimated = (meta.pages || 1) > 1;

  if (isAnimated) {
    if (meta.format === 'webp' && withinBounds) {
      return {
        buffer: inputBuffer,
        mimeType: 'image/webp',
        ext: '.webp',
        animated: true,
        passthrough: true,
      };
    }
    if (meta.format === 'gif' && withinBounds && inputBuffer.length <= PASSTHROUGH_GIF_MAX_BYTES) {
      return {
        buffer: inputBuffer,
        mimeType: 'image/gif',
        ext: '.gif',
        animated: true,
        passthrough: true,
      };
    }

    const animOut = await sharp(inputBuffer, { animated: true, limitInputPixels: 100_000_000 })
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({
        quality: WEBP_QUALITY,
        alphaQuality: WEBP_ALPHA_QUALITY,
        effort: 4,
      })
      .toBuffer();

    if (withinBounds && inputBuffer.length <= animOut.length) {
      const isGif = meta.format === 'gif';
      return {
        buffer: inputBuffer,
        mimeType: isGif ? 'image/gif' : 'image/webp',
        ext: isGif ? '.gif' : '.webp',
        animated: true,
        passthrough: true,
      };
    }
    return {
      buffer: animOut,
      mimeType: 'image/webp',
      ext: '.webp',
      animated: true,
      passthrough: false,
    };
  }

  // Static WebP already within bounds and compact: preserve exact bytes.
  if (meta.format === 'webp' && withinBounds && inputBuffer.length <= PASSTHROUGH_WEBP_MAX_BYTES) {
    return {
      buffer: inputBuffer,
      mimeType: 'image/webp',
      ext: '.webp',
      animated: false,
      passthrough: true,
    };
  }

  const outBuffer = await sharp(inputBuffer, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({
      quality: WEBP_QUALITY,
      alphaQuality: WEBP_ALPHA_QUALITY,
      smartSubsample: true,
      effort: WEBP_EFFORT,
    })
    .toBuffer();

  // If already a WebP within bounds and re-encoding didn't shrink it, keep original bytes.
  if (meta.format === 'webp' && withinBounds && inputBuffer.length <= outBuffer.length) {
    return {
      buffer: inputBuffer,
      mimeType: 'image/webp',
      ext: '.webp',
      animated: false,
      passthrough: true,
    };
  }

  return {
    buffer: outBuffer,
    mimeType: 'image/webp',
    ext: '.webp',
    animated: false,
    passthrough: false,
  };
}

// =============================================================================
// Hybrid Google Drive (`Solier/Avatars/`) + Local Disk Cache Operations
// =============================================================================

/**
 * Optimize and store a persona portrait, expression image, or user profile avatar.
 * - When the user account has Google Drive configured: uploads to `Solier/Avatars/...`
 *   first (failing cleanly with `AppError.drive` if Drive fails), writes the
 *   local disk cache copy, and returns `drive:<driveFileId>:<cacheFilename>`.
 * - When Google Drive is not configured (`ALLOW_DEV_LOGIN` or local PC mode):
 *   stores `<cacheFilename>` directly on local disk.
 *
 * @param {Object} opts
 * @param {string} opts.userId
 * @param {Buffer} opts.buffer
 * @param {string} opts.cacheBaseName - e.g. `{personaId}_avatar`, `{personaId}_expr_happy`, `user_{userId}_avatar`
 * @param {{ scope: 'persona'|'profile', personaId?: string, personaName?: string, filenameBase: string }} opts.driveTarget
 * @param {string} [opts.previousRef]
 * @param {Object} [opts.driveApi]
 * @param {string} [opts.avatarsDir]
 * @returns {Promise<{ ref: string, cacheFilename: string, mimeType: string, sizeBytes: number, driveFileId: string|null }>}
 */
async function saveStoredAvatar({
  userId,
  buffer,
  cacheBaseName,
  driveTarget,
  previousRef = '',
  driveApi = defaultDrive,
  avatarsDir = AVATARS_DIR,
}) {
  const optimized = await optimizeAvatarImage(buffer);
  const cacheFilename = `${cacheBaseName}${optimized.ext}`;
  const prevParsed = parseAvatarRef(previousRef);

  if (driveApi.userHasDriveConfigured(userId)) {
    const auth = driveApi.getAuthForUser(userId);
    const parentId = driveTarget.scope === 'persona'
      ? await driveApi.ensurePersonaAvatarsFolder(auth, driveTarget.personaId, driveTarget.personaName)
      : await driveApi.ensureAvatarsRootFolder(auth);

    const driveName = `${driveTarget.filenameBase}${optimized.ext}`;
    const uploaded = await driveApi.uploadFile(auth, {
      name: driveName,
      mimeType: optimized.mimeType,
      parentId,
      data: optimized.buffer,
    });

    writeCacheAtomic(avatarsDir, cacheFilename, optimized.buffer, cacheBaseName);

    if (prevParsed && prevParsed.kind === 'drive' && prevParsed.driveFileId !== uploaded.id) {
      try {
        await driveApi.deleteFile(auth, prevParsed.driveFileId);
      } catch (err) {
        logger.warn({ userId, driveFileId: prevParsed.driveFileId, msg: err.message }, 'Best-effort cleanup of replaced Drive avatar failed');
      }
    }

    return {
      ref: formatDriveAvatarRef(uploaded.id, cacheFilename),
      cacheFilename,
      mimeType: optimized.mimeType,
      sizeBytes: optimized.buffer.length,
      driveFileId: uploaded.id,
    };
  }

  writeCacheAtomic(avatarsDir, cacheFilename, optimized.buffer, cacheBaseName);
  return {
    ref: cacheFilename,
    cacheFilename,
    mimeType: optimized.mimeType,
    sizeBytes: optimized.buffer.length,
    driveFileId: null,
  };
}

/**
 * Resolve a stored avatar reference to a readable local file path, transparently
 * re-fetching and caching `drive:<id>:<cacheFile>` portraits from Google Drive
 * on a local cache miss.
 *
 * @param {Object} opts
 * @param {string} opts.userId
 * @param {string} opts.ref
 * @param {Object} [opts.driveApi]
 * @param {string} [opts.avatarsDir]
 * @returns {Promise<{ status: 'ok'|'missing'|'stale', filePath?: string, cacheMaxAge?: number, fromCache?: boolean }>}
 */
async function resolveStoredAvatarFile({
  userId,
  ref,
  driveApi = defaultDrive,
  avatarsDir = AVATARS_DIR,
}) {
  const parsed = parseAvatarRef(ref);
  if (!parsed || parsed.kind === 'invalid') {
    return { status: 'missing' };
  }

  if (parsed.kind === 'builtin') {
    const builtinPath = resolveBuiltinImagePath(parsed.ref);
    if (!fs.existsSync(builtinPath)) {
      return { status: 'missing' };
    }
    return { status: 'ok', filePath: builtinPath, cacheMaxAge: 86400, fromCache: true };
  }

  const localPath = path.join(avatarsDir, parsed.cacheFilename);
  assertInsideAvatarsDir(localPath, avatarsDir);

  if (parsed.kind === 'local') {
    if (!fs.existsSync(localPath)) {
      return { status: 'stale' };
    }
    return { status: 'ok', filePath: localPath, cacheMaxAge: 3600, fromCache: true };
  }

  // `drive:<driveFileId>:<cacheFilename>`
  if (fs.existsSync(localPath)) {
    touchCacheFile(localPath);
    return { status: 'ok', filePath: localPath, cacheMaxAge: 86400, fromCache: true };
  }

  // Cache miss: deduplicate concurrent fetches for the same Drive file ID.
  const inflightKey = `${avatarsDir}::${parsed.driveFileId}`;
  let downloadPromise = inflightDownloads.get(inflightKey);
  if (!downloadPromise) {
    downloadPromise = (async () => {
      const auth = driveApi.getAuthForUser(userId);
      const bytes = await driveApi.downloadFileBytes(auth, parsed.driveFileId);
      return writeCacheAtomic(avatarsDir, parsed.cacheFilename, bytes);
    })();
    inflightDownloads.set(inflightKey, downloadPromise);
  }

  try {
    const hydratedPath = await downloadPromise;
    return { status: 'ok', filePath: hydratedPath, cacheMaxAge: 86400, fromCache: false };
  } catch (err) {
    if (err?.i18nKey === 'errors.server.driveFileMissing' || err?.statusCode === 404) {
      return { status: 'stale' };
    }
    throw err;
  } finally {
    if (inflightDownloads.get(inflightKey) === downloadPromise) {
      inflightDownloads.delete(inflightKey);
    }
  }
}

/**
 * Remove a single avatar/expression/profile reference from local disk cache and
 * (when `drive:*`) from Google Drive. Never touches `builtin:*` assets.
 * Best-effort on Drive delete so deleting a missing file never blocks cleanup.
 */
async function removeStoredAvatarRef({
  userId,
  ref,
  cacheBasePattern = null,
  driveApi = defaultDrive,
  avatarsDir = AVATARS_DIR,
}) {
  const parsed = parseAvatarRef(ref);
  if (parsed && (parsed.kind === 'local' || parsed.kind === 'drive')) {
    const filePath = path.join(avatarsDir, parsed.cacheFilename);
    assertInsideAvatarsDir(filePath, avatarsDir);
    safeDelete(filePath);
  }
  if (cacheBasePattern) {
    const byPattern = findFileByPattern(cacheBasePattern, avatarsDir);
    if (byPattern) {
      assertInsideAvatarsDir(byPattern, avatarsDir);
      safeDelete(byPattern);
    }
  }
  if (parsed && parsed.kind === 'drive' && userId && driveApi.userHasDriveConfigured(userId)) {
    try {
      const auth = driveApi.getAuthForUser(userId);
      await driveApi.deleteFile(auth, parsed.driveFileId);
    } catch (err) {
      logger.warn({ userId, driveFileId: parsed.driveFileId, msg: err.message }, 'Best-effort Drive avatar delete failed');
    }
  }
}

/**
 * Delete all local cache files belonging to `personaId` (`{personaId}_avatar.*`
 * and `{personaId}_expr_*`) and best-effort trash the persona's subfolder under
 * `Solier/Avatars/` on Google Drive when `userId` has Drive configured.
 */
async function removePersonaAvatarAssets({
  userId = null,
  personaId,
  driveApi = defaultDrive,
  avatarsDir = AVATARS_DIR,
}) {
  const deletedLocal = deleteLocalPersonaFiles(personaId, avatarsDir);
  let driveTrashed = false;
  if (userId && driveApi.userHasDriveConfigured(userId)) {
    try {
      const auth = driveApi.getAuthForUser(userId);
      driveTrashed = await driveApi.trashPersonaAvatarsFolder(auth, personaId);
    } catch (err) {
      logger.warn({ userId, personaId, msg: err.message }, 'Best-effort Drive persona avatar folder trash failed');
    }
  }
  return { deletedLocal, driveTrashed };
}

/**
 * Synchronous local-only cleanup of `{personaId}_avatar.*` and `{personaId}_expr_*`
 * in `AVATARS_DIR`. Preserves existing synchronous signature for `deletePersonaImages`.
 */
function deleteLocalPersonaFiles(personaId, avatarsDir = AVATARS_DIR) {
  const avatarBase = `${personaId}_avatar`;
  const exprPrefix = `${personaId}_expr_`;
  let files;
  try {
    files = fs.readdirSync(avatarsDir);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ err, personaId }, 'Failed to list avatars dir for persona cleanup');
    }
    return 0;
  }
  let deleted = 0;
  for (const f of files) {
    const dot = f.lastIndexOf('.');
    const nameWithoutExt = dot === -1 ? f : f.substring(0, dot);
    if (nameWithoutExt === avatarBase || f.startsWith(exprPrefix)) {
      safeDelete(path.join(avatarsDir, f));
      deleted += 1;
    }
  }
  return deleted;
}

/**
 * Collect detailed local-cache and Drive references for a DAL-shaped persona.
 * Excludes `builtin:*` repo assets completely.
 * @param {{ avatar_filename?: string, expressions?: Object }} persona
 */
function collectPersonaStorageRefs(persona) {
  const cacheFiles = new Set();
  const driveCacheFiles = new Set();
  const localOnlyFiles = new Set();
  const driveFileIds = new Set();

  const visit = (rawRef) => {
    const parsed = parseAvatarRef(rawRef);
    if (!parsed) return;
    if (parsed.kind === 'local') {
      cacheFiles.add(parsed.cacheFilename);
      localOnlyFiles.add(parsed.cacheFilename);
    } else if (parsed.kind === 'drive') {
      cacheFiles.add(parsed.cacheFilename);
      driveCacheFiles.add(parsed.cacheFilename);
      driveFileIds.add(parsed.driveFileId);
    }
  };

  if (persona) {
    visit(persona.avatar_filename);
    const expressions = persona.expressions || {};
    for (const expr of Object.values(expressions)) {
      if (expr && expr.imageKey) visit(expr.imageKey);
    }
  }

  return { cacheFiles, driveCacheFiles, localOnlyFiles, driveFileIds };
}

module.exports = {
  AVATARS_DIR,
  BUILTIN_AVATARS_DIR,
  BUILTIN_PREFIX,
  DRIVE_PREFIX,
  MAX_AVATAR_UPLOAD_BYTES,
  AVATAR_MAX_EDGE,
  DEFAULT_MAX_CACHE_BYTES,
  isBuiltinImageRef,
  isDriveImageRef,
  formatDriveAvatarRef,
  parseAvatarRef,
  assertInsideAvatarsDir,
  resolveBuiltinImagePath,
  safeDelete,
  findFileByPattern,
  optimizeAvatarImage,
  saveStoredAvatar,
  resolveStoredAvatarFile,
  removeStoredAvatarRef,
  removePersonaAvatarAssets,
  deleteLocalPersonaFiles,
  collectPersonaStorageRefs,
};
