/**
 * Gemini Files API staging & YouTube URL helpers (MM-04).
 *
 * - YouTube URLs require zero downloading or scraping: Gemini natively accepts
 *   `{ file_data: { file_uri: "https://www.youtube.com/watch?v=..." } }`.
 * - Local video/audio files stored in Google Drive that exceed the 4 MB inline
 *   threshold are uploaded temporarily via Gemini's resumable Files API
 *   (`upload/v1beta/files`, auto-expires after 48h). Returned `fileUri`s are
 *   cached in memory per `(userId, driveFileId)` so multi-turn follow-ups reuse
 *   the staged URI without re-uploading.
 */

const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');

const GEMINI_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const GEMINI_FILES_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'www.youtu.be',
]);

// Cache staged Gemini file URIs per `${userId}:${driveFileId}` until 10m before expiry.
const FILE_URI_CACHE_MAX = 64;
const EXPIRY_SAFETY_MARGIN_MS = 10 * 60 * 1000;
const FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const stagedUriCache = new Map(); // key -> { fileUri, mimeType, expiresAt }

/**
 * Strictly validate and canonicalize a YouTube URL to
 * `https://www.youtube.com/watch?v=<11-char-id>`. Returns null for anything
 * other than a valid YouTube watch/shorts/youtu.be URL.
 * @param {string} raw
 * @returns {{ videoId: string, url: string } | null}
 */
function normalizeYouTubeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YT_HOSTS.has(host)) return null;

  let videoId = null;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0];
    if (seg) videoId = seg;
  } else if (parsed.pathname === '/watch') {
    videoId = parsed.searchParams.get('v');
  } else if (parsed.pathname.startsWith('/shorts/') || parsed.pathname.startsWith('/live/')) {
    const seg = parsed.pathname.split('/').filter(Boolean)[1];
    if (seg) videoId = seg;
  }

  if (!videoId || !YOUTUBE_ID_RE.test(videoId)) return null;
  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

function getCachedStagedUri(cacheKey) {
  const hit = stagedUriCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    stagedUriCache.delete(cacheKey);
    return null;
  }
  return hit;
}

function setCachedStagedUri(cacheKey, entry) {
  if (stagedUriCache.size >= FILE_URI_CACHE_MAX) {
    const oldest = stagedUriCache.keys().next().value;
    if (oldest !== undefined) stagedUriCache.delete(oldest);
  }
  stagedUriCache.set(cacheKey, entry);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Upload raw media bytes to the Gemini Files API via resumable upload, wait
 * for PROCESSING → ACTIVE when required (video clips), and cache the `fileUri`.
 *
 * @param {Object} opts
 * @param {string} opts.apiKey
 * @param {string} opts.userId
 * @param {string} opts.driveFileId
 * @param {string} opts.filename
 * @param {string} opts.mimeType
 * @param {Buffer} opts.bytes
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.pollIntervalMs] - override for fast unit tests
 * @param {number} [opts.maxPollAttempts] - override for fast unit tests
 * @returns {Promise<{ fileUri: string, mimeType: string }>}
 */
async function uploadToGeminiFiles({
  apiKey,
  userId,
  driveFileId,
  filename,
  mimeType,
  bytes,
  signal,
  pollIntervalMs = 1500,
  maxPollAttempts = 20,
}) {
  if (!apiKey) {
    throw AppError.provider('Google API key is required to stage media via the Gemini Files API.');
  }
  const cacheKey = `${userId}:${driveFileId}`;
  const cached = getCachedStagedUri(cacheKey);
  if (cached) {
    return { fileUri: cached.fileUri, mimeType: cached.mimeType };
  }

  // Step 1: initiate resumable upload session.
  const startRes = await fetch(GEMINI_UPLOAD_URL, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: filename || 'attachment' } }),
    signal,
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    logger.warn({ status: startRes.status, errText: errText.slice(0, 300) }, 'Gemini Files API start failed');
    throw AppError.provider(`Gemini Files API upload failed (${startRes.status}).`);
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw AppError.provider('Gemini Files API did not return an upload URL.');
  }

  // Step 2: upload raw bytes & finalize.
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(bytes.length),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: bytes,
    signal,
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    logger.warn({ status: uploadRes.status, errText: errText.slice(0, 300) }, 'Gemini Files API finalize failed');
    throw AppError.provider(`Gemini Files API upload transfer failed (${uploadRes.status}).`);
  }

  const uploaded = await uploadRes.json();
  let fileInfo = uploaded?.file || uploaded;
  if (!fileInfo?.uri) {
    throw AppError.provider('Gemini Files API response missing file URI.');
  }

  // Step 3: video files typically enter PROCESSING briefly before ACTIVE.
  let attempts = 0;
  while (fileInfo.state === 'PROCESSING' && attempts < maxPollAttempts) {
    attempts++;
    await sleep(pollIntervalMs, signal);
    const resourceName = fileInfo.name.startsWith('files/') ? fileInfo.name : `files/${fileInfo.name}`;
    const pollRes = await fetch(`${GEMINI_FILES_BASE}/${resourceName}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal,
    });
    if (!pollRes.ok) {
      throw AppError.provider(`Gemini Files API status check failed (${pollRes.status}).`);
    }
    const polled = await pollRes.json();
    fileInfo = polled?.file || polled;
  }

  if (fileInfo.state === 'FAILED') {
    throw AppError.provider('Gemini could not process the uploaded video file.');
  }
  if (fileInfo.state === 'PROCESSING') {
    throw AppError.provider('Gemini video processing timed out. Try a shorter clip or retry in a moment.');
  }

  const parsedExpiry = fileInfo.expirationTime ? Date.parse(fileInfo.expirationTime) : NaN;
  const expiresAt = Number.isFinite(parsedExpiry)
    ? Math.max(Date.now() + 60_000, parsedExpiry - EXPIRY_SAFETY_MARGIN_MS)
    : Date.now() + FALLBACK_TTL_MS;

  const entry = {
    fileUri: fileInfo.uri,
    mimeType: fileInfo.mimeType || mimeType,
    expiresAt,
  };
  setCachedStagedUri(cacheKey, entry);

  logger.info(
    { userId, driveFileId, filename, bytes: bytes.length, state: fileInfo.state || 'ACTIVE' },
    'Staged media via Gemini Files API'
  );

  return { fileUri: entry.fileUri, mimeType: entry.mimeType };
}

module.exports = {
  normalizeYouTubeUrl,
  uploadToGeminiFiles,
  _stagedUriCache: stagedUriCache,
};
