/**
 * Binary chat-media upload helpers (MM-02).
 *
 * Accepts images, PDFs, video, and audio attachments uploaded from the chat
 * composer via multipart/form-data and forwards them to Google Drive under
 * `Tessera/Chats/<conversationId>/`. Distinct from `fileUploads.js`, which
 * governs text/code/PDF knowledge files for workspaces and projects.
 */

const path = require('node:path');
const multer = require('multer');

const config = require('../config');
const AppError = require('./AppError');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.heic', '.heif']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.mpeg', '.mpg', '.3gp']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus']);

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.m4v': 'video/mp4',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
};

const MIME_TO_DEFAULT_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/webm': '.webm',
};

/**
 * Classify a file into its multimodal kind.
 * @param {string} [filename]
 * @param {string} [mimeType]
 * @returns {'image' | 'pdf' | 'video' | 'audio' | 'file'}
 */
function classifyMediaKind(filename = '', mimeType = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const ext = path.extname(String(filename || '')).toLowerCase();

  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video';
  if (mime.startsWith('audio/') || AUDIO_EXTS.has(ext)) return 'audio';
  return 'file';
}

/**
 * True for opaque binary media (images, video, audio) that must NEVER be
 * decoded as UTF-8 text into `<active_files>` or text editors.
 */
function isBinaryMediaFile(filename = '', mimeType = '') {
  const kind = classifyMediaKind(filename, mimeType);
  return kind === 'image' || kind === 'video' || kind === 'audio';
}

/**
 * Whether a MIME type is safe to serve with `Content-Disposition: inline`.
 * Explicitly excludes active-script formats (`image/svg+xml`, `text/html`, JS)
 * so uploaded files can never execute scripts on Solier's origin.
 */
function isSafeInlineMime(mimeType = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (!mime) return false;
  if (mime === 'image/svg+xml') return false;
  if (mime.startsWith('image/')) return true;
  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('audio/')) return true;
  if (mime === 'application/pdf') return true;
  return false;
}

/**
 * Resolve a reliable MIME type from browser-provided MIME + file extension.
 */
function resolveMediaMime(filename = '', mimeType = '') {
  const raw = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (raw && raw !== 'application/octet-stream' && raw !== 'image/svg+xml') {
    if (raw.startsWith('image/') || raw.startsWith('video/') || raw.startsWith('audio/') || raw === 'application/pdf') {
      return raw;
    }
  }
  const ext = path.extname(String(filename || '')).toLowerCase();
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

/**
 * Sanitize an uploaded media filename (strip path segments / control chars,
 * keep UTF-8 letters, ensure an appropriate extension).
 */
function sanitizeMediaFilename(rawName = '', mimeType = '') {
  const base = path.basename(String(rawName || ''))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .trim();
  const mime = resolveMediaMime(base, mimeType);
  const fallbackExt = MIME_TO_DEFAULT_EXT[mime] || '';
  if (!base || base === '.' || base === '..') {
    return `attachment${fallbackExt || '.bin'}`;
  }
  const ext = path.extname(base);
  const clipped = base.length > 180
    ? `${base.slice(0, 180 - ext.length)}${ext}`
    : base;
  if (!ext && fallbackExt) return `${clipped}${fallbackExt}`;
  return clipped;
}

/**
 * Disambiguate a filename against existing filenames in a conversation so
 * uploading two screenshots both named `image.png` keeps both intact in Drive.
 * @param {Iterable<string>} existingNames
 * @param {string} desiredName
 * @returns {string}
 */
function uniqueConversationFilename(existingNames, desiredName) {
  const taken = new Set();
  for (const n of existingNames || []) {
    if (typeof n === 'string') taken.add(n.toLowerCase());
  }
  if (!taken.has(desiredName.toLowerCase())) return desiredName;

  const ext = path.extname(desiredName);
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
  for (let i = 2; i < 10000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.chatMedia.maxFileBytes },
  fileFilter: (req, file, cb) => {
    const kind = classifyMediaKind(file.originalname, file.mimetype);
    if (kind !== 'file') {
      cb(null, true);
    } else {
      cb(
        AppError.validation(
          `Unsupported media file "${file.originalname}". Allowed: images, PDF, video, and audio files.`
        ).withI18n('errors.server.unsupportedMediaFile', { filename: file.originalname })
      );
    }
  },
});

function handleMediaUploadError(err, req, res, next) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const mb = Math.round(config.chatMedia.maxFileBytes / (1024 * 1024));
      return next(
        AppError.validation(`Media file too large. Maximum size is ${mb}MB.`)
          .withI18n('errors.server.mediaFileTooLarge', { maxMb: mb })
      );
    }
    return next(AppError.validation(`Upload error: ${err.message}`));
  }
  return next(err);
}

module.exports = {
  classifyMediaKind,
  isBinaryMediaFile,
  isSafeInlineMime,
  resolveMediaMime,
  sanitizeMediaFilename,
  uniqueConversationFilename,
  mediaUpload,
  handleMediaUploadError,
};
