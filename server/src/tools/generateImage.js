/**
 * `generate_image` Tool Executor (MM-05, docs/design/MULTIMODAL_DESIGN.md)
 *
 * Invokes the user's configured Dedicated Image Model (Google Imagen, Gemini
 * native image, or OpenAI gpt-image-*), optionally passing an existing Drive
 * image as `reference_image` for image-to-image edits, saves the full-res
 * output to Google Drive (`Tessera/Chats/<conversationId>/`), and returns a
 * vision-QC image payload directly inside the tool result so the calling model
 * (Claude, Gemini, or OpenAI) literally sees what it created before replying.
 *
 * Spend guardrail: capped at MAX_PER_TURN (2 calls per turn: initial + at most
 * 1 automatic self-correction retry).
 */

const path = require('node:path');
const dal = require('../db/dal');
const drive = require('../utils/drive');
const { getDecryptedApiKey } = require('../routes/apiKeys');
const { generateImage, VALID_ASPECT_RATIOS } = require('../providers/imageGen');
const { getModelCapabilities } = require('../providers/capabilities');
const { resolveFileStore, resolveReadStores, resolveToolDriveAuth } = require('./fileStore');
const {
  classifyMediaKind,
  resolveMediaMime,
  sanitizeMediaFilename,
  uniqueConversationFilename,
} = require('../utils/mediaUploads');
const { formatFileSize } = require('../utils/format');
const { logger } = require('../utils/logger');

const MAX_PER_TURN = 2;
// Anthropic caps individual base64 image blocks at 5 MB (binary ~3.75 MB → 5 MB b64).
// Keep vision QC inline previews comfortably beneath that limit.
const MAX_QC_IMAGE_BYTES = 3.5 * 1024 * 1024;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

function deriveSlugFilename(rawFilename, prompt, mimeType) {
  const ext = MIME_TO_EXT[mimeType] || '.png';
  if (typeof rawFilename === 'string' && rawFilename.trim()) {
    const clean = sanitizeMediaFilename(rawFilename.trim(), mimeType);
    const curExt = path.extname(clean);
    if (curExt && ['.png', '.jpg', '.jpeg', '.webp'].includes(curExt.toLowerCase())) {
      return clean;
    }
    return `${clean.replace(/\.[^.]+$/, '')}${ext}`;
  }
  const slug = String(prompt || 'generated-image')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'generated-image';
  return `${slug}${ext}`;
}

/**
 * Look up an existing image file by filename across the scopes this chat can
 * reach (conversation → project → workspace) and download its bytes from Drive.
 */
async function loadReferenceImage(auth, ctx, filename, driveApi = drive) {
  const target = String(filename || '').trim();
  if (!target) return { error: 'reference_image filename was empty.' };
  const stores = resolveReadStores({
    userId: ctx.userId,
    workspace: ctx.workspace,
    project: ctx.project,
    conversationId: ctx.conversationId,
  });
  for (const store of stores) {
    const row = store.findByName(target);
    if (!row || !row.drive_file_id) continue;
    const mime = resolveMediaMime(row.filename, row.mime_type);
    if (classifyMediaKind(row.filename, mime) !== 'image') {
      return { error: `"${row.filename}" is not an image file and cannot be used as reference_image.` };
    }
    const bytes = await driveApi.downloadFileBytes(auth, row.drive_file_id);
    return { bytes, mimeType: mime, filename: row.filename };
  }
  return { error: `Reference image "${target}" was not found in this conversation, project, or workspace.` };
}

/**
 * Execute one `generate_image` tool call.
 * @param {Object} input - { prompt, aspect_ratio?, filename?, reference_image? }
 * @param {Object} ctx - ToolContext + { imageModel, turnImageGenCount, signal, _deps? }
 */
async function executeGenerateImage(input, ctx) {
  const deps = ctx._deps || {};
  const genFn = deps.generateImage || generateImage;
  const getKeyFn = deps.getDecryptedApiKey || getDecryptedApiKey;
  const authFn = deps.resolveToolDriveAuth || resolveToolDriveAuth;
  const driveApi = deps.drive || drive;
  const dalApi = deps.dal || dal;

  const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt) {
    return { content: 'generate_image requires a non-empty prompt describing the image.', isError: true };
  }

  // Spend guardrail: at most MAX_PER_TURN calls per assistant turn.
  const count = Number(ctx.turnImageGenCount) || 0;
  if (count >= MAX_PER_TURN) {
    return {
      content: `Image generation limit reached for this turn (max ${MAX_PER_TURN} per turn). Present the image already generated or ask the user before generating another.`,
      isError: true,
    };
  }

  const imageModel = ctx.imageModel;
  if (!imageModel || !imageModel.provider || !imageModel.model) {
    return {
      content: 'No Dedicated Image Model is configured. The user can designate one in Models (e.g. Gemini Image, Imagen, or GPT Image).',
      isError: true,
    };
  }

  let apiKey;
  try {
    apiKey = getKeyFn(ctx.userId, imageModel.provider);
  } catch (err) {
    return {
      content: `Could not load API key for image provider "${imageModel.provider}": ${err.message}`,
      isError: true,
    };
  }

  const { auth, unavailable } = authFn(ctx.userId);
  if (unavailable) {
    return {
      content: `Cannot save generated image because Google Drive is unavailable: ${unavailable}`,
      isError: true,
    };
  }

  if (!ctx.conversationId) {
    return {
      content: 'Cannot save generated image without an active conversation.',
      isError: true,
    };
  }

  let referenceImage = null;
  if (typeof input?.reference_image === 'string' && input.reference_image.trim()) {
    const caps = getModelCapabilities(imageModel.provider, imageModel.model);
    if (!caps.referenceImage) {
      return {
        content: `The configured Image model (${imageModel.model}) does not support reference_image edits. Generate from text alone or switch to a reference-capable Image model (Gemini Image or GPT Image).`,
        isError: true,
      };
    }
    const loaded = await loadReferenceImage(auth, ctx, input.reference_image, driveApi);
    if (loaded.error) {
      return { content: loaded.error, isError: true };
    }
    referenceImage = loaded;
  }

  const aspectRatio = typeof input?.aspect_ratio === 'string' && VALID_ASPECT_RATIOS.has(input.aspect_ratio)
    ? input.aspect_ratio
    : undefined;

  // Increment guardrail count right before invoking the paid upstream model.
  ctx.turnImageGenCount = count + 1;

  let generated;
  try {
    generated = await genFn({
      provider: imageModel.provider,
      model: imageModel.model,
      apiKey,
      prompt,
      aspectRatio,
      referenceImage,
      signal: ctx.signal,
    });
  } catch (err) {
    logger.warn({ userId: ctx.userId, model: imageModel.model, msg: err.message }, 'generate_image upstream failed');
    return { content: `Image generation failed: ${err.message}`, isError: true };
  }

  // Record upstream image-model usage immediately after the paid provider call
  // succeeded (U-06) — even if a later Drive upload fails, the upstream call was
  // already billed. Best-effort so a DB hiccup never drops a generated image.
  try {
    if (typeof dalApi.addUsageEvent === 'function' && (ctx.userId || ctx.conversationId)) {
      const imageUsage = generated?.usage || { imagesGenerated: 1 };
      dalApi.addUsageEvent({
        userId: ctx.userId || null,
        conversationId: ctx.conversationId || null,
        personaId: ctx.personaId || null,
        kind: 'image_gen',
        turn: ctx.turnOrdinal ?? null,
        round: Number.isInteger(ctx.round) ? ctx.round : 0,
        provider: imageModel.provider,
        model: imageModel.model,
        ...imageUsage,
      });
    }
  } catch (err) {
    logger.warn({ userId: ctx.userId, model: imageModel.model, reason: err.message }, 'generate_image usage capture failed');
  }

  const mimeType = generated.mimeType || 'image/png';
  const desiredName = deriveSlugFilename(input?.filename, prompt, mimeType);
  const existing = dalApi.listConversationFiles(ctx.conversationId);
  const filename = uniqueConversationFilename(existing.map((f) => f.filename), desiredName);

  const store = resolveFileStore({ userId: ctx.userId, conversationId: ctx.conversationId });
  const folderId = await store.ensureFolder(auth);
  const uploaded = await driveApi.uploadFile(auth, {
    name: filename,
    mimeType,
    parentId: folderId,
    data: generated.bytes,
  });

  const record = store.add({
    filename,
    mimeType,
    sizeBytes: generated.bytes.length,
    driveFileId: uploaded.id,
  });
  // Keep binary image muted from `<active_files>` UTF-8 text injection.
  dalApi.setConversationFileInjectMode(record.id, ctx.conversationId, 'mute');

  const url = `/api/conversations/${encodeURIComponent(ctx.conversationId)}/files/${encodeURIComponent(record.id)}/content`;
  const includeQc = generated.bytes.length <= MAX_QC_IMAGE_BYTES;
  const qcNote = includeQc
    ? 'Inspect the attached preview image before replying; you may retry at most once this turn if there is a clear defect, otherwise ask the user before regenerating further.'
    : 'The image was saved at full resolution (too large for inline preview). Present it to the user and ask before regenerating.';

  return {
    content: `Generated "${filename}" (${formatFileSize(generated.bytes.length)}, model: ${imageModel.model}) and saved it to this chat — it is already displayed inline for the user. ${qcNote}`,
    ...(includeQc ? { image: { mimeType, base64Data: generated.bytes.toString('base64') } } : {}),
    display: {
      kind: 'generated_image',
      fileId: record.id,
      filename,
      mimeType,
      sizeBytes: generated.bytes.length,
      url,
      model: imageModel.model,
    },
  };
}

module.exports = {
  executeGenerateImage,
  MAX_PER_TURN,
  MAX_QC_IMAGE_BYTES,
  deriveSlugFilename,
};
