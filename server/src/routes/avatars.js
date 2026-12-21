/**
 * Avatar Routes (OI-04 Hybrid Google Drive + Local Disk Cache & sharp WebP)
 *
 * Handles avatar, expression, and user profile portrait upload, serving, and deletion.
 * Uploads are optimized server-side via `sharp` (`libwebp` / `cwebp` engine, up to
 * 2048px, quality 90, smartSubsample, zero lossy double-encode, animated GIF/WebP
 * preserved) and stored via `utils/avatarStore`:
 *   - Google-Drive-connected users: authoritative copy in `Solier/Avatars/...` on
 *     Google Drive + fast local disk cache in `server/data/avatars/`
 *   - Local / non-Drive users (`ALLOW_DEV_LOGIN` or future PC mode): local disk
 *   - Built-in repo assets (`builtin:soli/*`): served from `assets/personas/`
 *
 * Upload/delete endpoints (require auth):
 * - POST   /api/personas/:id/avatar                    - Upload main avatar
 * - DELETE /api/personas/:id/avatar                    - Remove main avatar
 * - POST   /api/personas/:id/expressions/:name/image   - Upload expression image
 * - DELETE /api/personas/:id/expressions/:name/image   - Remove expression image
 * - POST   /api/profile/avatar                         - Upload user profile picture
 * - DELETE /api/profile/avatar                         - Remove user profile picture
 *
 * Serving endpoints (require auth):
 * - GET /api/avatars/user/avatar                       - Serve user profile picture
 * - GET /api/avatars/:personaId/avatar                 - Serve avatar image
 * - GET /api/avatars/:personaId/expressions/:name      - Serve expression image
 */

const express = require('express');
const multer = require('multer');

const dal = require('../db/dal');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const {
  AVATARS_DIR,
  BUILTIN_AVATARS_DIR,
  BUILTIN_PREFIX,
  DRIVE_PREFIX,
  MAX_AVATAR_UPLOAD_BYTES,
  isBuiltinImageRef,
  isDriveImageRef,
  parseAvatarRef,
  assertInsideAvatarsDir,
  resolveBuiltinImagePath,
  findFileByPattern,
  safeDelete,
  saveStoredAvatar,
  resolveStoredAvatarFile,
  removeStoredAvatarRef,
  deleteLocalPersonaFiles,
  collectPersonaStorageRefs,
} = require('../utils/avatarStore');

const MAX_FILE_SIZE = MAX_AVATAR_UPLOAD_BYTES; // 20 MB pre-optimization ceiling
const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
];

// =============================================================================
// MULTER SETUP (memoryStorage so raw 20 MB PNGs never write unoptimized to disk)
// =============================================================================

function fileFilter(req, file, cb) {
  if (ALLOWED_MIME_TYPES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(
      new AppError(400, 'VALIDATION_ERROR', `Invalid file type: ${file.mimetype}. Only image files are allowed.`)
        .withI18n('errors.server.invalidImageMimeType', { mimeType: file.mimetype })
    );
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE },
});

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

function avatarFilename(personaId, ext) {
  return `${personaId}_avatar${ext}`;
}

function userAvatarFilename(userId, ext) {
  return `user_${userId}_avatar${ext}`;
}

function expressionFilename(personaId, expressionName, ext) {
  return `${personaId}_expr_${expressionName}${ext}`;
}

/**
 * Delete any local cached/uploaded profile avatar file belonging to a user. Best-effort.
 * @param {string} userId
 * @returns {number} count of deleted files
 */
function deleteUserAvatarImage(userId) {
  const base = `user_${userId}_avatar`;
  const existingPath = findFileByPattern(base, AVATARS_DIR);
  if (!existingPath) return 0;
  assertInsideAvatarsDir(existingPath, AVATARS_DIR);
  safeDelete(existingPath);
  return 1;
}

/**
 * Collect the set of local cache/upload filenames in `AVATARS_DIR` a persona
 * currently references — whether stored locally or as `drive:<id>:<cacheFile>`,
 * excluding `builtin:*` repo assets.
 * @param {{avatar_filename?: string, expressions?: Object}} persona
 * @returns {Set<string>}
 */
function personaImageRefs(persona) {
  return collectPersonaStorageRefs(persona).cacheFiles;
}

/**
 * Delete every local image file in `AVATARS_DIR` belonging to a persona.
 * @param {string} personaId
 * @returns {number}
 */
function deletePersonaImages(personaId) {
  return deleteLocalPersonaFiles(personaId, AVATARS_DIR);
}

/**
 * Validate expression name (alphanumeric, hyphens, underscores)
 * @param {string} name
 * @throws {AppError} If name is invalid
 */
function validateExpressionName(name) {
  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw AppError.validation('Expression name must contain only letters, numbers, hyphens, and underscores.')
      .withI18n('errors.server.expressionNameChars');
  }
  if (name.length > 50) {
    throw AppError.validation('Expression name must be 50 characters or fewer.')
      .withI18n('errors.server.expressionNameTooLong', { max: 50 });
  }
}

function handleMulterError(err, req, res, next) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const maxMb = MAX_FILE_SIZE / (1024 * 1024);
      return next(
        AppError.validation(`File too large. Maximum size is ${maxMb} MB.`)
          .withI18n('errors.server.fileTooLarge', { maxMb })
      );
    }
    return next(AppError.validation(`Upload error: ${err.message}`));
  }
  if (err instanceof AppError) {
    return next(err);
  }
  next(err);
}

// =============================================================================
// UPLOAD / DELETE ROUTES (mounted at /api/personas)
// =============================================================================

const personaRouter = express.Router();
personaRouter.use(authenticate);

/**
 * POST /api/personas/:id/avatar
 * Upload or replace the main avatar image for a persona
 */
personaRouter.post('/:id/avatar', upload.single('avatar'), handleMulterError, asyncHandler(async (req, res) => {
  const { id: personaId } = req.params;
  const userId = req.user.userId;

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }
  if (!req.file || !req.file.buffer) {
    throw AppError.validation('No image file provided. Send a file in the "avatar" field.');
  }

  const saved = await saveStoredAvatar({
    userId,
    buffer: req.file.buffer,
    cacheBaseName: `${personaId}_avatar`,
    driveTarget: {
      scope: 'persona',
      personaId,
      personaName: persona.name,
      filenameBase: 'avatar',
    },
    previousRef: persona.avatar_filename || '',
  });

  dal.updatePersona(personaId, userId, { avatarFilename: saved.ref });

  logger.info(
    { personaId, ref: saved.ref, sizeBytes: saved.sizeBytes, driveBacked: Boolean(saved.driveFileId) },
    'Avatar uploaded'
  );

  res.json({
    avatarUrl: `/api/avatars/${personaId}/avatar`,
  });
}));

/**
 * DELETE /api/personas/:id/avatar
 * Remove the main avatar image
 */
personaRouter.delete('/:id/avatar', asyncHandler(async (req, res) => {
  const { id: personaId } = req.params;
  const userId = req.user.userId;

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  await removeStoredAvatarRef({
    userId,
    ref: persona.avatar_filename || '',
    cacheBasePattern: `${personaId}_avatar`,
  });

  dal.updatePersona(personaId, userId, { avatarFilename: '' });

  logger.info({ personaId }, 'Avatar deleted');

  res.json({ deleted: true });
}));

/**
 * POST /api/personas/:id/expressions/:name/image
 * Upload or replace an expression image
 */
personaRouter.post('/:id/expressions/:name/image', upload.single('image'), handleMulterError, asyncHandler(async (req, res) => {
  const { id: personaId, name: exprName } = req.params;
  const userId = req.user.userId;

  validateExpressionName(exprName);

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }
  if (!req.file || !req.file.buffer) {
    throw AppError.validation('No image file provided. Send a file in the "image" field.');
  }

  const expressions = persona.expressions || {};
  const previousRef = (expressions[exprName] && expressions[exprName].imageKey) || '';

  const saved = await saveStoredAvatar({
    userId,
    buffer: req.file.buffer,
    cacheBaseName: `${personaId}_expr_${exprName}`,
    driveTarget: {
      scope: 'persona',
      personaId,
      personaName: persona.name,
      filenameBase: exprName,
    },
    previousRef,
  });

  if (!expressions[exprName]) {
    expressions[exprName] = {};
  }
  expressions[exprName].imageKey = saved.ref;
  dal.updatePersona(personaId, userId, { expressions });

  logger.info(
    { personaId, expression: exprName, ref: saved.ref, sizeBytes: saved.sizeBytes, driveBacked: Boolean(saved.driveFileId) },
    'Expression image uploaded'
  );

  res.json({
    imageUrl: `/api/avatars/${personaId}/expressions/${exprName}`,
  });
}));

/**
 * DELETE /api/personas/:id/expressions/:name/image
 * Remove an expression image
 */
personaRouter.delete('/:id/expressions/:name/image', asyncHandler(async (req, res) => {
  const { id: personaId, name: exprName } = req.params;
  const userId = req.user.userId;

  validateExpressionName(exprName);

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  const expressions = persona.expressions || {};
  const previousRef = (expressions[exprName] && expressions[exprName].imageKey) || '';

  await removeStoredAvatarRef({
    userId,
    ref: previousRef,
    cacheBasePattern: `${personaId}_expr_${exprName}`,
  });

  if (expressions[exprName]) {
    expressions[exprName].imageKey = '';
    dal.updatePersona(personaId, userId, { expressions });
  }

  logger.info({ personaId, expression: exprName }, 'Expression image deleted');

  res.json({ deleted: true });
}));

// =============================================================================
// USER PROFILE AVATAR UPLOAD / DELETE ROUTES (mounted at /api/profile)
// =============================================================================

const profileAvatarRouter = express.Router();
profileAvatarRouter.use(authenticate);

/**
 * POST /api/profile/avatar
 * Upload or replace the authenticated user's profile picture
 */
profileAvatarRouter.post('/avatar', upload.single('avatar'), handleMulterError, asyncHandler(async (req, res) => {
  const userId = req.user.userId;

  if (!req.file || !req.file.buffer) {
    throw AppError.validation('No image file provided. Send a file in the "avatar" field.');
  }

  const existingProfile = dal.getUserProfile(userId);
  const saved = await saveStoredAvatar({
    userId,
    buffer: req.file.buffer,
    cacheBaseName: `user_${userId}_avatar`,
    driveTarget: {
      scope: 'profile',
      filenameBase: 'profile',
    },
    previousRef: (existingProfile && existingProfile.avatarFilename) || '',
  });

  const profile = dal.setUserProfileAvatar(userId, saved.ref);

  logger.info(
    { userId, ref: saved.ref, sizeBytes: saved.sizeBytes, driveBacked: Boolean(saved.driveFileId) },
    'User profile avatar uploaded'
  );

  res.json({
    avatarFilename: saved.ref,
    avatarUrl: '/api/avatars/user/avatar',
    updatedAt: profile.updatedAt,
  });
}));

/**
 * DELETE /api/profile/avatar
 * Remove the authenticated user's profile picture
 */
profileAvatarRouter.delete('/avatar', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const existingProfile = dal.getUserProfile(userId);

  await removeStoredAvatarRef({
    userId,
    ref: (existingProfile && existingProfile.avatarFilename) || '',
    cacheBasePattern: `user_${userId}_avatar`,
  });

  const profile = dal.setUserProfileAvatar(userId, '');

  logger.info({ userId }, 'User profile avatar deleted');

  res.json({ removed: true, updatedAt: profile.updatedAt });
}));

// =============================================================================
// SERVING ROUTES (mounted at /api/avatars)
// =============================================================================

const servingRouter = express.Router();
servingRouter.use(authenticate);

/**
 * GET /api/avatars/user/avatar
 * Serve the authenticated user's uploaded profile picture.
 * Registered before `/:personaId/avatar` so `user` is never parsed as a persona ID.
 */
servingRouter.get('/user/avatar', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const profile = dal.getUserProfile(userId);

  if (!profile.avatarFilename) {
    throw AppError.notFound('Avatar');
  }

  const resolved = await resolveStoredAvatarFile({
    userId,
    ref: profile.avatarFilename,
  });

  if (resolved.status === 'stale') {
    dal.setUserProfileAvatar(userId, '');
    throw AppError.notFound('Avatar');
  }
  if (resolved.status !== 'ok' || !resolved.filePath) {
    throw AppError.notFound('Avatar');
  }

  res.set('Cache-Control', `private, max-age=${resolved.cacheMaxAge || 86400}, must-revalidate`);
  res.sendFile(resolved.filePath);
}));

/**
 * GET /api/avatars/:personaId/avatar
 * Serve the main avatar image
 */
servingRouter.get('/:personaId/avatar', asyncHandler(async (req, res) => {
  const { personaId } = req.params;
  const userId = req.user.userId;

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  if (!persona.avatar_filename) {
    throw AppError.notFound('Avatar');
  }

  const resolved = await resolveStoredAvatarFile({
    userId,
    ref: persona.avatar_filename,
  });

  if (resolved.status === 'stale') {
    dal.updatePersona(personaId, userId, { avatarFilename: '' });
    throw AppError.notFound('Avatar');
  }
  if (resolved.status !== 'ok' || !resolved.filePath) {
    throw AppError.notFound('Avatar');
  }

  res.set('Cache-Control', `private, max-age=${resolved.cacheMaxAge || 3600}, must-revalidate`);
  res.sendFile(resolved.filePath);
}));

/**
 * GET /api/avatars/:personaId/expressions/:name
 * Serve an expression image
 */
servingRouter.get('/:personaId/expressions/:name', asyncHandler(async (req, res) => {
  const { personaId, name: exprName } = req.params;
  const userId = req.user.userId;

  validateExpressionName(exprName);

  const persona = dal.getPersonaById(personaId, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  const expressions = persona.expressions || {};
  const expr = expressions[exprName];

  if (!expr || !expr.imageKey) {
    throw AppError.notFound('Expression image');
  }

  const resolved = await resolveStoredAvatarFile({
    userId,
    ref: expr.imageKey,
  });

  if (resolved.status === 'stale') {
    expressions[exprName].imageKey = '';
    dal.updatePersona(personaId, userId, { expressions });
    throw AppError.notFound('Expression image');
  }
  if (resolved.status !== 'ok' || !resolved.filePath) {
    throw AppError.notFound('Expression image');
  }

  res.set('Cache-Control', `private, max-age=${resolved.cacheMaxAge || 3600}, must-revalidate`);
  res.sendFile(resolved.filePath);
}));

// =============================================================================
// EXPORTS
// =============================================================================

module.exports = {
  personaAvatarRouter: personaRouter,
  profileAvatarRouter,
  avatarServingRouter: servingRouter,
  AVATARS_DIR,
  BUILTIN_AVATARS_DIR,
  BUILTIN_PREFIX,
  DRIVE_PREFIX,
  MAX_FILE_SIZE,
  isBuiltinImageRef,
  isDriveImageRef,
  parseAvatarRef,
  resolveBuiltinImagePath,
  avatarFilename,
  userAvatarFilename,
  expressionFilename,
  findFileByPattern,
  safeDelete,
  personaImageRefs,
  deletePersonaImages,
  deleteUserAvatarImage,
};
