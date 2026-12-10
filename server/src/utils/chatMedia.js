/**
 * Server-side Drive media resolution for chat messages (MM-02).
 *
 * The client sends lightweight `{ type: 'drive_media', fileId, filename,
 * mimeType, mediaKind }` blocks in user messages instead of stuffing multi-MB
 * base64 blobs into chat JSON bodies. Right before provider dispatch, this
 * module verifies conversation ownership, downloads the file bytes from Google
 * Drive (with per-request deduplication and a total byte budget), checks the
 * active model's capabilities, and replaces each block with the standard
 * internal content block shape (`image`, `document`, `audio`, `video`) that
 * Anthropic, Gemini, and OpenAI providers already translate.
 */

const config = require('../config');
const defaultDal = require('../db/dal');
const defaultDrive = require('./drive');
const { getModelCapabilities } = require('../providers/capabilities');
const { normalizeYouTubeUrl, uploadToGeminiFiles } = require('../providers/geminiFiles');
const { classifyMediaKind, resolveMediaMime } = require('./mediaUploads');
const { logger } = require('./logger');

/**
 * Does a messages array contain at least one `drive_media` or `youtube_video` block?
 * Cheap scan so text-only chats pay zero overhead.
 */
function hasDriveMediaBlocks(messages) {
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const b of m.content) {
      if (b && (b.type === 'drive_media' || b.type === 'youtube_video')) return true;
    }
  }
  return false;
}

/**
 * Replace `drive_media` and `youtube_video` blocks with compact human-readable
 * placeholders for `/api/chat/preview` (Request Inspector) without hitting
 * Drive or dumping MBs of base64 into the preview response.
 */
function summarizeDriveMediaForPreview(messages) {
  if (!hasDriveMediaBlocks(messages)) return messages;
  return messages.map((msg) => {
    if (!Array.isArray(msg?.content)) return msg;
    const content = msg.content.map((block) => {
      if (!block) return block;
      if (block.type === 'youtube_video') {
        const yt = normalizeYouTubeUrl(block.url);
        return {
          type: 'text',
          text: `[YouTube video: ${yt ? yt.url : (block.url || 'invalid URL')}]`,
        };
      }
      if (block.type !== 'drive_media') return block;
      const name = block.filename || block.fileId || 'attachment';
      const mime = block.mimeType || 'application/octet-stream';
      const kind = block.mediaKind || classifyMediaKind(name, mime);
      return {
        type: 'text',
        text: `[Drive media (${kind}): ${name} — ${mime}, fileId=${block.fileId}]`,
      };
    });
    return { ...msg, content };
  });
}

/**
 * Resolve all `{ type: 'drive_media', fileId, ... }` blocks in `messages` into
 * provider-ready blocks (`image`, `document`, `audio`, `video`), newest-turn
 * prioritized when applying the total byte budget so the latest user turn's
 * attachments always win over very old turns in a long media-heavy thread.
 *
 * Security: every `fileId` is looked up strictly inside `conversationId`, which
 * is verified to belong to `userId`. A client can never read another user's or
 * another conversation's Drive files.
 *
 * @param {Array} messages
 * @param {Object} opts
 * @param {string} opts.userId
 * @param {string|null} opts.conversationId
 * @param {string} opts.provider
 * @param {string} opts.model
 * @param {Object} [opts.dal] - test seam
 * @param {Object} [opts.drive] - test seam
 * @param {number} [opts.maxTotalBytes]
 * @param {number} [opts.maxInlineVideoBytes]
 * @returns {Promise<{ messages: Array, warnings: string[] }>}
 */
async function resolveDriveMediaInMessages(messages, opts) {
  if (!hasDriveMediaBlocks(messages)) {
    return { messages, warnings: [] };
  }

  const {
    userId,
    conversationId,
    provider,
    model,
    apiKey = null,
    signal = undefined,
    dal = defaultDal,
    drive = defaultDrive,
    stageGeminiFile = uploadToGeminiFiles,
    maxTotalBytes = config.chatMedia.maxRequestMediaBytes,
    maxInlineVideoBytes = config.chatMedia.maxInlineVideoBytes,
  } = opts;

  const warnings = [];
  const caps = getModelCapabilities(provider, model);

  // First resolve YouTube video blocks (MM-04) — they need no Drive lookup or
  // conversation file row, only strict URL validation and `caps.video`.
  const ytResolved = messages.map((msg) => {
    if (!Array.isArray(msg?.content)) return msg;
    const hasYt = msg.content.some((b) => b && b.type === 'youtube_video');
    if (!hasYt) return msg;
    const content = msg.content.map((b) => {
      if (!b || b.type !== 'youtube_video') return b;
      const yt = normalizeYouTubeUrl(b.url);
      if (!yt) {
        return { type: 'text', text: `[Invalid YouTube URL omitted]` };
      }
      if (!caps.video) {
        return {
          type: 'text',
          text: `[Earlier YouTube video not viewable by active model: ${yt.url}]`,
        };
      }
      // Gemini native YouTube `file_data.file_uri` — no mime_type needed.
      return { type: 'video', fileUri: yt.url };
    });
    return { ...msg, content };
  });

  // If only YouTube blocks were present (no drive_media), we're done.
  const anyDriveMedia = ytResolved.some(
    (m) => Array.isArray(m?.content) && m.content.some((b) => b && b.type === 'drive_media')
  );
  if (!anyDriveMedia) {
    return { messages: ytResolved, warnings };
  }

  // Verify the conversation belongs to this user before resolving any file row.
  const convo = conversationId ? dal.getConversationMeta(conversationId, userId) : null;
  if (!convo) {
    warnings.push('Drive media attachments skipped: conversation not found.');
    const degraded = ytResolved.map((msg) => {
      if (!Array.isArray(msg?.content)) return msg;
      return {
        ...msg,
        content: msg.content.map((b) =>
          b && b.type === 'drive_media'
            ? { type: 'text', text: `[Attachment unavailable: ${b.filename || 'file'}]` }
            : b
        ),
      };
    });
    return { messages: degraded, warnings };
  }

  let auth = null;
  try {
    auth = drive.getAuthForUser(userId);
  } catch (err) {
    logger.warn({ userId, conversationId, code: err.code }, 'Drive media resolution skipped: Drive unavailable');
    warnings.push('Google Drive is unavailable, so Drive-stored attachments could not be loaded.');
  }

  // Collect all drive_media slots in reverse message order (newest turn first)
  // so the byte budget always protects the newest message's attachments.
  const slots = [];
  for (let mi = ytResolved.length - 1; mi >= 0; mi--) {
    const content = ytResolved[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let bi = content.length - 1; bi >= 0; bi--) {
      if (content[bi] && content[bi].type === 'drive_media') {
        slots.push({ mi, bi, block: content[bi] });
      }
    }
  }

  // Cache downloads per Drive file id within this single request.
  const downloadCache = new Map();
  const resolvedByKey = new Map(); // `${mi}:${bi}` → replacement block
  let budgetUsed = 0;

  for (const { mi, bi, block } of slots) {
    const key = `${mi}:${bi}`;
    const label = block.filename || 'attachment';

    if (!block.fileId || typeof block.fileId !== 'string') {
      resolvedByKey.set(key, { type: 'text', text: `[Attachment unavailable: ${label}]` });
      continue;
    }

    const row = dal.getConversationFile(block.fileId, conversationId);
    if (!row || !row.drive_file_id) {
      resolvedByKey.set(key, { type: 'text', text: `[Attachment no longer exists: ${label}]` });
      continue;
    }

    const filename = row.filename || label;
    const mimeType = resolveMediaMime(filename, row.mime_type || block.mimeType);
    const kind = block.mediaKind || classifyMediaKind(filename, mimeType);

    // Capability gate: if the user switched to a model that cannot read this
    // media type (e.g., an earlier Gemini audio/video turn now continued on
    // Claude), degrade cleanly to a text note instead of sending a 400.
    const supported = (
      (kind === 'image' && caps.vision) ||
      (kind === 'pdf' && caps.pdf) ||
      (kind === 'audio' && caps.audio) ||
      (kind === 'video' && caps.video)
    );
    if (!supported) {
      resolvedByKey.set(key, {
        type: 'text',
        text: `[Earlier ${kind} attachment "${filename}" is not supported by the active model]`,
      });
      continue;
    }

    if (!auth) {
      resolvedByKey.set(key, { type: 'text', text: `[Attachment unavailable (Drive disconnected): ${filename}]` });
      continue;
    }

    // Large video/audio on Gemini (> maxInlineVideoBytes): stage via Gemini
    // Files API instead of stuffing multi-MB base64 into the JSON body (MM-04).
    const knownSize = Number(row.size_bytes) || 0;
    const canStageGemini = provider === 'google' && Boolean(apiKey) && (kind === 'video' || kind === 'audio');
    const needsStagingByMeta = knownSize > maxInlineVideoBytes && (kind === 'video' || kind === 'audio');

    if (kind === 'video' && knownSize > maxInlineVideoBytes && !canStageGemini) {
      const mb = Math.round(maxInlineVideoBytes / (1024 * 1024));
      warnings.push(`Video "${filename}" exceeds the ${mb}MB inline limit.`);
      resolvedByKey.set(key, {
        type: 'text',
        text: `[Video "${filename}" exceeds the ${mb}MB inline limit]`,
      });
      continue;
    }

    if (!needsStagingByMeta && knownSize > 0 && budgetUsed + knownSize > maxTotalBytes) {
      warnings.push(`Older attachment "${filename}" was omitted to stay within the per-request media size budget.`);
      resolvedByKey.set(key, {
        type: 'text',
        text: `[Earlier ${kind} attachment omitted due to size budget: ${filename}]`,
      });
      continue;
    }

    let bytes = downloadCache.get(row.drive_file_id);
    if (!bytes) {
      try {
        bytes = await drive.downloadFileBytes(auth, row.drive_file_id);
        downloadCache.set(row.drive_file_id, bytes);
      } catch (err) {
        logger.warn({ userId, conversationId, fileId: row.id, msg: err.message }, 'Failed to download Drive media');
        warnings.push(`Could not load "${filename}" from Google Drive.`);
        resolvedByKey.set(key, { type: 'text', text: `[Attachment could not be loaded from Drive: ${filename}]` });
        continue;
      }
    }

    if ((kind === 'video' || kind === 'audio') && bytes.length > maxInlineVideoBytes) {
      if (canStageGemini) {
        try {
          const staged = await stageGeminiFile({
            apiKey,
            userId,
            driveFileId: row.drive_file_id,
            filename,
            mimeType,
            bytes,
            signal,
          });
          resolvedByKey.set(key, {
            type: kind,
            fileUri: staged.fileUri,
            mimeType: staged.mimeType || mimeType,
          });
          continue;
        } catch (err) {
          logger.warn({ userId, conversationId, fileId: row.id, msg: err.message }, 'Gemini Files API staging failed');
          warnings.push(`Could not stage "${filename}" via Gemini Files API: ${err.message}`);
          resolvedByKey.set(key, { type: 'text', text: `[Media could not be uploaded to Gemini: ${filename}]` });
          continue;
        }
      }
      if (kind === 'video') {
        const mb = Math.round(maxInlineVideoBytes / (1024 * 1024));
        warnings.push(`Video "${filename}" exceeds the ${mb}MB inline limit.`);
        resolvedByKey.set(key, {
          type: 'text',
          text: `[Video "${filename}" exceeds the ${mb}MB inline limit]`,
        });
        continue;
      }
    }

    if (budgetUsed + bytes.length > maxTotalBytes) {
      warnings.push(`Older attachment "${filename}" was omitted to stay within the per-request media size budget.`);
      resolvedByKey.set(key, {
        type: 'text',
        text: `[Earlier ${kind} attachment omitted due to size budget: ${filename}]`,
      });
      continue;
    }

    budgetUsed += bytes.length;
    const base64 = bytes.toString('base64');

    if (kind === 'image') {
      resolvedByKey.set(key, {
        type: 'image',
        source: { type: 'base64', media_type: mimeType, data: base64 },
      });
    } else if (kind === 'pdf') {
      resolvedByKey.set(key, {
        type: 'document',
        filename,
        source: { type: 'base64', media_type: 'application/pdf', data: base64 },
      });
    } else if (kind === 'audio') {
      resolvedByKey.set(key, {
        type: 'audio',
        source: { type: 'base64', media_type: mimeType, data: base64 },
      });
    } else if (kind === 'video') {
      resolvedByKey.set(key, {
        type: 'video',
        source: { type: 'base64', media_type: mimeType, data: base64 },
      });
    } else {
      resolvedByKey.set(key, { type: 'text', text: `[Attachment: ${filename}]` });
    }
  }

  const out = ytResolved.map((msg, mi) => {
    if (!Array.isArray(msg?.content)) return msg;
    const nextContent = msg.content.map((block, bi) => {
      if (!block || block.type !== 'drive_media') return block;
      return resolvedByKey.get(`${mi}:${bi}`) || { type: 'text', text: '[Attachment unavailable]' };
    });
    return { ...msg, content: nextContent };
  });

  return { messages: out, warnings };
}

const MAX_ACTIVE_GENERATED_MEDIA = 2;

/**
 * Collect Drive-backed generated images from the last `activeMediaTurns`
 * assistant turns of a conversation so the model retains visual context for
 * follow-up questions without breaking prompt caching on earlier turns.
 *
 * @param {string|null} conversationId
 * @param {number} activeMediaTurns - 0 disables injection
 * @param {Set<string>} [excludeFileIds] - fileIds already present in messages
 * @returns {Array<Object>} `drive_media` blocks (chronological order, capped)
 */
function collectRecentGeneratedMedia(userId, conversationId, activeMediaTurns, excludeFileIds = new Set()) {
  if (!userId || !conversationId || !Number.isInteger(activeMediaTurns) || activeMediaTurns <= 0) {
    return [];
  }
  let rows;
  try {
    rows = defaultDal.getMessagesByConversation(conversationId, userId);
  } catch (err) {
    logger.warn({ conversationId, msg: err.message }, 'Could not load messages for activeMediaTurns');
    return [];
  }
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const assistantMsgs = rows.filter((m) => m && m.role === 'assistant');
  const windowMsgs = assistantMsgs.slice(-activeMediaTurns);
  const picked = [];
  const seen = new Set(excludeFileIds);

  // Walk newest-first so the cap keeps the most recent generated images.
  for (let i = windowMsgs.length - 1; i >= 0 && picked.length < MAX_ACTIVE_GENERATED_MEDIA; i--) {
    const atts = Array.isArray(windowMsgs[i].attachments) ? windowMsgs[i].attachments : [];
    for (let j = atts.length - 1; j >= 0 && picked.length < MAX_ACTIVE_GENERATED_MEDIA; j--) {
      const att = atts[j];
      if (!att || att.type !== 'generated' || !att.fileId) continue;
      if (seen.has(att.fileId)) continue;
      seen.add(att.fileId);
      picked.push({
        type: 'drive_media',
        fileId: att.fileId,
        filename: att.fileName || 'generated-image.png',
        mimeType: att.mimeType || 'image/png',
        mediaKind: 'image',
      });
    }
  }

  return picked.reverse();
}

/**
 * Attach additional content blocks (e.g., active generated media) onto the
 * final user message without mutating the caller's array or earlier turns.
 * @param {Array} messages
 * @param {Array<Object>} blocks
 * @returns {Array}
 */
function attachBlocksToLastUserMessage(messages, blocks) {
  if (!Array.isArray(messages) || !Array.isArray(blocks) || blocks.length === 0) return messages;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return messages;

  const target = messages[lastUserIdx];
  const existing = Array.isArray(target.content)
    ? target.content
    : (typeof target.content === 'string' && target.content ? [{ type: 'text', text: target.content }] : []);
  const next = messages.slice();
  next[lastUserIdx] = {
    ...target,
    content: [...blocks, ...existing],
  };
  return next;
}

module.exports = {
  hasDriveMediaBlocks,
  summarizeDriveMediaForPreview,
  resolveDriveMediaInMessages,
  collectRecentGeneratedMedia,
  attachBlocksToLastUserMessage,
};
