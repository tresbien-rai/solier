/**
 * Personas Routes
 *
 * REST API endpoints for persona management.
 * A persona defines an AI character's name, system prompt, prefill, avatar,
 * expression set, and model configuration.
 *
 * Endpoints:
 * - GET    /api/personas      - List all personas for the user
 * - GET    /api/personas/:id  - Get a single persona
 * - POST   /api/personas      - Create a new persona
 * - PUT    /api/personas/:id  - Update a persona
 * - DELETE /api/personas/:id  - Delete a persona (cascades to conversations)
 */

const express = require('express');
const path = require('path');
const dal = require('../db/dal');
const drive = require('../utils/drive');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const { normalizeLocalizedMeta, validateLocalizedMeta } = require('../utils/localizedNames');
const {
  validateBundle,
  MAX_TRAIT_PICKS: TRAIT_MAX_PICKS,
  TRAIT_ID_PATTERN,
  MAX_TRAIT_TEXT: TRAIT_TEXT_MAX,
  MAX_TRAIT_TEXT_TOTAL: TRAIT_TEXT_TOTAL_MAX,
  MAX_PROFILE_KEYS: PROFILE_MAX_KEYS,
  MAX_PROFILE_KEY: PROFILE_KEY_MAX,
  MAX_PROFILE_VALUE: PROFILE_VALUE_MAX,
  MAX_PROFILE_TOTAL: PROFILE_TOTAL_MAX,
  MAX_CALLING_CARD: CALLING_CARD_MAX,
} = require('../utils/personaBundle');
const {
  buildCallingCardRequest,
  sanitizeCallingCardReply,
} = require('../prompts/callingCard');
const { getProviderModule, buildAuxModelParams } = require('../providers/registry');
const { getDecryptedApiKey } = require('./apiKeys');
const {
  AVATARS_DIR,
  safeDelete,
  saveStoredAvatar,
  removePersonaAvatarAssets,
  collectPersonaStorageRefs,
} = require('../utils/avatarStore');

const router = express.Router();

// Display-field caps. These are card-layout budgets, not data limits — a
// tagline that wraps to three lines breaks the tile grid, so we trim rather
// than reject (the client counts down to the same numbers).
const TAGLINE_MAX = 80;
const ROLE_LABEL_MAX = 24;

// Persona section caps (PS-01). Generous — a detailed character fits well
// inside them — but present, because every one of these is sent on every
// message of every conversation with that persona.
const SECTION_MAX_KEYS = 12;
const SECTION_KEY_MAX = 40;
const SECTION_VALUE_MAX = 8000;
const SECTION_TOTAL_MAX = 24000;

// Persona trait caps (PT-04) come from utils/personaBundle.js, shared with
// import. Same reasoning as above: a customised trait's text is sent on every
// message. The largest library section has ~30 traits, so 64 picks per
// section is a bound, not a limit anyone meets.

// All routes require authentication
router.use(authenticate);

/**
 * Validate + normalize one of the short display strings (tagline, roleLabel):
 * must be a string, trimmed, and truncated to `max`.
 * @param {*} value - Raw value from the request body
 * @param {string} field - Field name, for the error message
 * @param {number} max - Maximum length after trimming
 * @returns {string} The normalized value
 */
function normalizeDisplayField(value, field, max) {
  if (typeof value !== 'string') {
    throw AppError.validation(`${field} must be a string`);
  }
  return value.trim().slice(0, max);
}

/**
 * Validate the persona `sections` object (PS-01).
 *
 * Shape only — the server does NOT know the section vocabulary. That lives in
 * js/persona-sections.js, which also does the assembly, and duplicating it here
 * would give two lists to keep in step for no gain: the server has always
 * accepted arbitrary persona prompt text, so restricting which KEYS that text
 * arrives under protects nothing. What it does enforce is size, because these
 * are sent on every message.
 *
 * @param {unknown} sections
 * @returns {Object} the object to store
 */
function validatePersonaSections(sections) {
  if (typeof sections !== 'object' || Array.isArray(sections) || sections === null) {
    throw AppError.validation('sections must be an object');
  }
  const keys = Object.keys(sections);
  if (keys.length > SECTION_MAX_KEYS) {
    throw AppError.validation(`A persona may have at most ${SECTION_MAX_KEYS} sections`);
  }
  let total = 0;
  for (const key of keys) {
    if (key.length > SECTION_KEY_MAX) {
      throw AppError.validation('A section name is too long');
    }
    const value = sections[key];
    if (typeof value !== 'string') {
      throw AppError.validation('Each section must be a string');
    }
    if (value.length > SECTION_VALUE_MAX) {
      throw AppError.validation(`Each section must be ${SECTION_VALUE_MAX} characters or fewer`);
    }
    total += value.length;
  }
  if (total > SECTION_TOTAL_MAX) {
    throw AppError.validation(`The persona sections are too long (limit ${SECTION_TOTAL_MAX} characters)`);
  }
  return sections;
}

/**
 * Validate the persona `traits` object (PT-04) and return it normalized.
 *
 * Shape only, like `sections`: the trait library (js/persona-traits.js) is
 * client code, and the server never assembles a persona prompt, so it does not
 * check that an id exists or which section it belongs to — the assembly drops
 * anything it doesn't know. What it does enforce is the shape the client
 * relies on and the size, since customised text is sent on every message.
 *
 * Normalizing drops any field other than `id` and `text` from each entry, and
 * a repeated id in one section keeps its first entry instead of failing: the
 * client auto-saves every field of every persona, so rejecting here would
 * silently lose the user's other edits over a duplicate the assembly already
 * ignores (js/persona-traits.js resolveTraits).
 *
 * @param {unknown} traits - { sectionId: [{ id, text? }] }
 * @returns {Object} the object to store
 */
function validatePersonaTraits(traits) {
  if (typeof traits !== 'object' || Array.isArray(traits) || traits === null) {
    throw AppError.validation('traits must be an object');
  }
  const keys = Object.keys(traits);
  if (keys.length > SECTION_MAX_KEYS) {
    throw AppError.validation(`A persona may have traits in at most ${SECTION_MAX_KEYS} sections`);
  }
  const out = {};
  let total = 0;
  for (const key of keys) {
    if (key.length > SECTION_KEY_MAX || key === '__proto__') {
      throw AppError.validation('Invalid section name');
    }
    const picks = traits[key];
    if (!Array.isArray(picks)) {
      throw AppError.validation('Each section\'s traits must be a list');
    }
    if (picks.length > TRAIT_MAX_PICKS) {
      throw AppError.validation(`A section may have at most ${TRAIT_MAX_PICKS} traits`);
    }
    const seen = new Set();
    out[key] = [];
    for (const pick of picks) {
      if (!pick || typeof pick !== 'object' || Array.isArray(pick)) {
        throw AppError.validation('Each trait must be an object');
      }
      if (typeof pick.id !== 'string' || !TRAIT_ID_PATTERN.test(pick.id)) {
        throw AppError.validation('Each trait needs a valid id');
      }
      if (seen.has(pick.id)) continue;
      seen.add(pick.id);
      if (pick.text === undefined) {
        out[key].push({ id: pick.id });
        continue;
      }
      if (typeof pick.text !== 'string') {
        throw AppError.validation('A customised trait\'s text must be a string');
      }
      if (pick.text.length > TRAIT_TEXT_MAX) {
        throw AppError.validation(`A customised trait must be ${TRAIT_TEXT_MAX} characters or fewer`);
      }
      total += pick.text.length;
      out[key].push({ id: pick.id, text: pick.text });
    }
  }
  if (total > TRAIT_TEXT_TOTAL_MAX) {
    throw AppError.validation(`The customised traits are too long (limit ${TRAIT_TEXT_TOTAL_MAX} characters)`);
  }
  return out;
}

/**
 * Validate the persona `profile` object (migration 018) and return it
 * normalized (trimmed, empty values omitted). Shape and size only, like
 * `sections`: the client owns the field vocabulary (js/persona-sections.js).
 *
 * @param {unknown} profile
 * @returns {Object}
 */
function validatePersonaProfile(profile) {
  if (typeof profile !== 'object' || Array.isArray(profile) || profile === null) {
    throw AppError.validation('profile must be an object');
  }
  const keys = Object.keys(profile);
  if (keys.length > PROFILE_MAX_KEYS) {
    throw AppError.validation(`A persona profile may have at most ${PROFILE_MAX_KEYS} fields`);
  }
  const out = {};
  let total = 0;
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (key.length > PROFILE_KEY_MAX) {
      throw AppError.validation('A profile field name is too long');
    }
    const raw = profile[key];
    if (typeof raw !== 'string') {
      throw AppError.validation('Each profile field must be a string');
    }
    const value = raw.trim();
    if (!value) continue;
    if (value.length > PROFILE_VALUE_MAX) {
      throw AppError.validation(`Each profile field must be ${PROFILE_VALUE_MAX} characters or fewer`);
    }
    total += value.length;
    out[key] = value;
  }
  if (total > PROFILE_TOTAL_MAX) {
    throw AppError.validation(`The persona profile is too long (limit ${PROFILE_TOTAL_MAX} characters)`);
  }
  return out;
}

function validateCallingCard(callingCard) {
  if (typeof callingCard !== 'string') {
    throw AppError.validation('callingCard must be a string');
  }
  const trimmed = callingCard.trim();
  if (trimmed.length > CALLING_CARD_MAX) {
    throw AppError.validation(`Calling card must be ${CALLING_CARD_MAX} characters or fewer`);
  }
  return trimmed;
}

/**
 * Format a persona record for API response
 * Converts snake_case DB fields to camelCase
 * @param {Object} persona - Persona record from DAL (with parsed JSON fields)
 * @returns {Object} Formatted persona object
 */
function formatPersona(persona) {
  return {
    id: persona.id,
    userId: persona.user_id,
    name: persona.name,
    tagline: persona.tagline || '',
    roleLabel: persona.role_label || '',
    localizedMeta: normalizeLocalizedMeta(persona.localizedMeta ?? persona.localized_meta),
    systemPrompt: persona.system_prompt,
    sections: persona.sections || {},
    traits: persona.traits || {},
    profile: persona.profile || {},
    callingCard: persona.calling_card || '',
    prefill: persona.prefill,
    avatarFilename: persona.avatar_filename,
    expressions: persona.expressions,
    modelConfig: persona.modelConfig,
    isStarter: Boolean(persona.is_starter),
    retiredAt: persona.retired_at ?? null,
    memoryCount: Number(persona.memory_count || 0),
    createdAt: persona.created_at,
    updatedAt: persona.updated_at,
  };
}

/**
 * After an edit, delete image files (both local disk cache and Google Drive
 * files) that the update orphaned — an expression that was removed or had its
 * image cleared/replaced, or an avatar that was cleared or replaced.
 * Best-effort; never throws.
 * @param {string} userId
 * @param {Object} before - DAL-shaped persona before the update
 * @param {Object} after - DAL-shaped persona after the update
 */
async function pruneOrphanedByEdit(userId, before, after) {
  const prevRefs = collectPersonaStorageRefs(before);
  const nextRefs = collectPersonaStorageRefs(after);

  for (const filename of prevRefs.cacheFiles) {
    if (!nextRefs.cacheFiles.has(filename)) {
      safeDelete(path.join(AVATARS_DIR, filename));
    }
  }

  const droppedDriveIds = [...prevRefs.driveFileIds].filter((id) => !nextRefs.driveFileIds.has(id));
  if (droppedDriveIds.length > 0 && userId && drive.userHasDriveConfigured(userId)) {
    try {
      const auth = drive.getAuthForUser(userId);
      await Promise.all(droppedDriveIds.map((id) => drive.deleteFile(auth, id).catch(() => false)));
    } catch (err) {
      logger.warn({ userId, msg: err.message }, 'Best-effort Drive orphan prune failed after persona edit');
    }
  }
}

/**
 * GET /api/personas
 * Returns all personas for the authenticated user, ordered by updatedAt desc.
 */
router.get('/', asyncHandler(async (req, res) => {
  dal.ensureStarterPersona(req.user.userId);
  const personas = dal.getPersonasByUser(req.user.userId);
  res.json(personas.map(formatPersona));
}));

/**
 * GET /api/personas/:id
 * Returns a single persona (only if owned by user).
 */
router.get('/:id', asyncHandler(async (req, res) => {
  const persona = dal.getPersonaById(req.params.id, req.user.userId);

  if (!persona) {
    throw AppError.notFound('Persona');
  }

  res.json(formatPersona(persona));
}));

/**
 * POST /api/personas
 * Body: { name, systemPrompt?, prefill?, expressions?, modelConfig? }
 * Creates a persona linked to the authenticated user.
 */
router.post('/', asyncHandler(async (req, res) => {
  const { name, tagline, roleLabel, localizedMeta, systemPrompt, sections, traits, profile, callingCard, prefill, expressions, modelConfig } = req.body;

  if (!name || typeof name !== 'string' || name.trim() === '') {
    throw AppError.validation('Name is required').withI18n('errors.server.personaNameRequired');
  }

  if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
    throw AppError.validation('systemPrompt must be a string');
  }
  if (sections !== undefined) validatePersonaSections(sections);
  const cleanTraits = traits === undefined ? undefined : validatePersonaTraits(traits);
  const cleanProfile = profile === undefined ? undefined : validatePersonaProfile(profile);
  const cleanCallingCard = callingCard === undefined ? undefined : validateCallingCard(callingCard);
  const cleanLocalizedMeta = localizedMeta === undefined ? undefined : validateLocalizedMeta(localizedMeta);
  if (prefill !== undefined && typeof prefill !== 'string') {
    throw AppError.validation('prefill must be a string');
  }
  if (expressions !== undefined && (typeof expressions !== 'object' || Array.isArray(expressions) || expressions === null)) {
    throw AppError.validation('expressions must be an object');
  }
  if (modelConfig !== undefined) {
    if (typeof modelConfig !== 'object' || Array.isArray(modelConfig) || modelConfig === null) {
      throw AppError.validation('modelConfig must be an object');
    }
    if (
      modelConfig.memoryWriteMode !== undefined
      && modelConfig.memoryWriteMode !== null
      && modelConfig.memoryWriteMode !== ''
      && (typeof modelConfig.memoryWriteMode !== 'string' || !dal.VALID_MEMORY_WRITE_MODES.includes(modelConfig.memoryWriteMode))
    ) {
      throw AppError.validation(
        `Invalid modelConfig.memoryWriteMode: ${modelConfig.memoryWriteMode}. Must be one of: ${dal.VALID_MEMORY_WRITE_MODES.join(', ')}.`
      );
    }
    if (
      modelConfig.chatReferenceEnabled !== undefined
      && modelConfig.chatReferenceEnabled !== null
      && typeof modelConfig.chatReferenceEnabled !== 'boolean'
    ) {
      throw AppError.validation('modelConfig.chatReferenceEnabled must be a boolean');
    }
    if (
      modelConfig.browseSolierEnabled !== undefined
      && modelConfig.browseSolierEnabled !== null
      && typeof modelConfig.browseSolierEnabled !== 'boolean'
    ) {
      throw AppError.validation('modelConfig.browseSolierEnabled must be a boolean');
    }
  }

  const persona = dal.createPersona(req.user.userId, {
    name: name.trim(),
    tagline: tagline === undefined ? '' : normalizeDisplayField(tagline, 'tagline', TAGLINE_MAX),
    roleLabel: roleLabel === undefined ? '' : normalizeDisplayField(roleLabel, 'roleLabel', ROLE_LABEL_MAX),
    localizedMeta: cleanLocalizedMeta,
    systemPrompt,
    sections,
    traits: cleanTraits,
    profile: cleanProfile,
    callingCard: cleanCallingCard,
    prefill,
    expressions,
    modelConfig,
  });

  res.status(201).json(formatPersona(persona));
}));

/**
 * POST /api/personas/import
 * Body: a parsed `.solier` persona carte bundle (`solier.bundle`).
 *
 * Creates a new persona from an untrusted bundle. Everything is validated by
 * validateBundle first; images are written only after the persona row exists
 * (they're named by persona id). Deliberately ignores any model pin or
 * file-tool setting the bundle might carry — an import lands in shared model
 * mode with tools off, because neither is the exporter's decision to make
 * about the importer's account.
 *
 * Declared before `/:id` routes would matter for GET, but this is the only
 * POST subpath so there's no shadowing to worry about.
 */
router.post('/import', express.json({ limit: '64mb' }), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { persona: incoming, avatar, expressionImages } = validateBundle(req.body);

  const created = dal.createPersona(userId, {
    id: incoming.id || undefined,
    name: incoming.name,
    tagline: incoming.tagline,
    roleLabel: incoming.roleLabel,
    localizedMeta: incoming.localizedMeta,
    systemPrompt: incoming.systemPrompt,
    sections: incoming.sections,
    traits: incoming.traits,
    profile: incoming.profile,
    callingCard: incoming.callingCard || '',
    prefill: '',
    expressions: incoming.expressions,
    modelConfig: {}, // shared mode; never inherit a pin or toolsEnabled
  });

  let savedCount = 0;
  try {
    const expressions = { ...incoming.expressions };

    if (avatar) {
      const savedAvatar = await saveStoredAvatar({
        userId,
        buffer: avatar.buffer,
        cacheBaseName: `${created.id}_avatar`,
        driveTarget: {
          scope: 'persona',
          personaId: created.id,
          personaName: incoming.name,
          filenameBase: 'avatar',
        },
      });
      savedCount += 1;
      dal.updatePersona(created.id, userId, { avatarFilename: savedAvatar.ref });
    }

    for (const image of expressionImages) {
      const savedExpr = await saveStoredAvatar({
        userId,
        buffer: image.buffer,
        cacheBaseName: `${created.id}_expr_${image.name}`,
        driveTarget: {
          scope: 'persona',
          personaId: created.id,
          personaName: incoming.name,
          filenameBase: image.name,
        },
      });
      savedCount += 1;
      if (expressions[image.name]) expressions[image.name].imageKey = savedExpr.ref;
    }
    if (expressionImages.length > 0) {
      dal.updatePersona(created.id, userId, { expressions });
    }
  } catch (err) {
    // Don't leave a half-built persona behind: roll back the row and any
    // local/Drive files already stored, then surface the failure cleanly.
    await removePersonaAvatarAssets({ userId, personaId: created.id });
    try {
      dal.deletePersona(created.id, userId);
    } catch (cleanupErr) {
      logger.error({ err: cleanupErr, personaId: created.id }, 'Failed to roll back imported persona');
    }
    logger.error({ err, personaId: created.id }, 'Persona import failed writing images');
    if (err instanceof AppError) throw err;
    throw AppError.server('Could not save the imported persona images');
  }

  logger.info(
    { personaId: created.id, expressions: Object.keys(incoming.expressions).length, images: savedCount },
    'Persona imported'
  );

  res.status(201).json(formatPersona(dal.getPersonaById(created.id, userId)));
}));

/**
 * PUT /api/personas/:id
 * Body: partial update fields
 * Updates persona (only if owned by user) and bumps updatedAt.
 */
router.put('/:id', asyncHandler(async (req, res) => {
  const { name, tagline, roleLabel, localizedMeta, systemPrompt, sections, traits, profile, callingCard, prefill, avatarFilename, expressions, modelConfig } = req.body;
  const updateData = {};

  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw AppError.validation('Name must be a non-empty string').withI18n('errors.server.personaNameNonEmpty');
    }
    updateData.name = name.trim();
  }
  if (tagline !== undefined) {
    updateData.tagline = normalizeDisplayField(tagline, 'tagline', TAGLINE_MAX);
  }
  if (roleLabel !== undefined) {
    updateData.roleLabel = normalizeDisplayField(roleLabel, 'roleLabel', ROLE_LABEL_MAX);
  }
  if (localizedMeta !== undefined) {
    updateData.localizedMeta = validateLocalizedMeta(localizedMeta);
  }
  if (systemPrompt !== undefined) {
    if (typeof systemPrompt !== 'string') {
      throw AppError.validation('systemPrompt must be a string');
    }
    updateData.systemPrompt = systemPrompt;
  }
  if (sections !== undefined) {
    updateData.sections = validatePersonaSections(sections);
  }
  if (traits !== undefined) {
    updateData.traits = validatePersonaTraits(traits);
  }
  if (profile !== undefined) {
    updateData.profile = validatePersonaProfile(profile);
  }
  if (callingCard !== undefined) {
    updateData.callingCard = validateCallingCard(callingCard);
  }
  if (prefill !== undefined) {
    if (typeof prefill !== 'string') {
      throw AppError.validation('prefill must be a string');
    }
    updateData.prefill = prefill;
  }
  if (avatarFilename !== undefined) {
    if (typeof avatarFilename !== 'string') {
      throw AppError.validation('avatarFilename must be a string');
    }
    updateData.avatarFilename = avatarFilename;
  }
  if (expressions !== undefined) {
    if (typeof expressions !== 'object' || Array.isArray(expressions) || expressions === null) {
      throw AppError.validation('expressions must be an object');
    }
    updateData.expressions = expressions;
  }
  if (modelConfig !== undefined) {
    if (typeof modelConfig !== 'object' || Array.isArray(modelConfig) || modelConfig === null) {
      throw AppError.validation('modelConfig must be an object');
    }
    if (
      modelConfig.memoryWriteMode !== undefined
      && modelConfig.memoryWriteMode !== null
      && modelConfig.memoryWriteMode !== ''
      && (typeof modelConfig.memoryWriteMode !== 'string' || !dal.VALID_MEMORY_WRITE_MODES.includes(modelConfig.memoryWriteMode))
    ) {
      throw AppError.validation(
        `Invalid modelConfig.memoryWriteMode: ${modelConfig.memoryWriteMode}. Must be one of: ${dal.VALID_MEMORY_WRITE_MODES.join(', ')}.`
      );
    }
    if (
      modelConfig.chatReferenceEnabled !== undefined
      && modelConfig.chatReferenceEnabled !== null
      && typeof modelConfig.chatReferenceEnabled !== 'boolean'
    ) {
      throw AppError.validation('modelConfig.chatReferenceEnabled must be a boolean');
    }
    if (
      modelConfig.browseSolierEnabled !== undefined
      && modelConfig.browseSolierEnabled !== null
      && typeof modelConfig.browseSolierEnabled !== 'boolean'
    ) {
      throw AppError.validation('modelConfig.browseSolierEnabled must be a boolean');
    }
    updateData.modelConfig = modelConfig;
  }

  // When an edit reshapes the avatar or expression set, we need the pre-update
  // state to know which image files it orphans.
  const willReshapeImages = expressions !== undefined || avatarFilename !== undefined;
  const before = willReshapeImages
    ? dal.getPersonaById(req.params.id, req.user.userId)
    : null;

  const persona = dal.updatePersona(req.params.id, req.user.userId, updateData);

  if (!persona) {
    throw AppError.notFound('Persona');
  }

  if (before) {
    await pruneOrphanedByEdit(req.user.userId, before, persona);
  }

  res.json(formatPersona(persona));
}));

/**
 * POST /api/personas/:id/retire
 * Soft-deletes ("retires") a custom persona while keeping its permanent ID,
 * avatar, expressions, memories, and linked chats intact.
 */
router.post('/:id/retire', asyncHandler(async (req, res) => {
  const persona = dal.getPersonaById(req.params.id, req.user.userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  if (persona.is_starter) {
    throw AppError.validation("Soli is Solier's built-in companion and cannot be retired")
      .withI18n('errors.server.soliCannotRetire');
  }

  if (!persona.retired_at && dal.countActivePersonasByUser(req.user.userId) <= 1) {
    throw AppError.validation('Cannot retire the last active persona')
      .withI18n('errors.server.personaCannotRetireLast');
  }

  const updated = dal.retirePersona(req.params.id, req.user.userId);
  res.json(formatPersona(updated));
}));

/**
 * POST /api/personas/:id/restore
 * Restores a previously retired persona back into active use with the same ID.
 */
router.post('/:id/restore', asyncHandler(async (req, res) => {
  const persona = dal.getPersonaById(req.params.id, req.user.userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  const updated = dal.restorePersona(req.params.id, req.user.userId);
  res.json(formatPersona(updated));
}));

/**
 * DELETE /api/personas/:id
 * Permanently retires (hard-deletes) a persona, deleting its unfiled personal
 * chats + persona-tier memories while turning shared Workspace/Project chats
 * into read-only archives.
 */
router.delete('/:id', asyncHandler(async (req, res) => {
  // Verify the persona exists and belongs to the user before counting
  const persona = dal.getPersonaById(req.params.id, req.user.userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  if (persona.is_starter) {
    throw AppError.validation("Soli is Solier's built-in companion and cannot be deleted")
      .withI18n('errors.server.soliCannotDelete');
  }

  // Block deleting the last remaining active persona, surfacing a 400 VALIDATION_ERROR
  if (!persona.retired_at && dal.countActivePersonasByUser(req.user.userId) <= 1) {
    throw AppError.validation('Cannot delete the last remaining persona')
      .withI18n('errors.server.personaCannotDeleteLast');
  }

  const deleted = dal.deletePersona(req.params.id, req.user.userId);

  if (!deleted) {
    throw AppError.notFound('Persona');
  }

  // DB rows cascade away, so remove local cached/uploaded files and best-effort
  // trash the persona's subfolder under `Solier/Avatars/` on Google Drive.
  await removePersonaAvatarAssets({ userId: req.user.userId, personaId: req.params.id });

  res.json({ deleted: true });
}));

/**
 * POST /api/personas/:id/reset
 * Reset the built-in starter companion (Soli) back to system defaults while
 * keeping conversations intact (QoL Pass 3 Option 2).
 */
router.post('/:id/reset', asyncHandler(async (req, res) => {
  const persona = dal.getPersonaById(req.params.id, req.user.userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }
  if (!persona.is_starter) {
    throw AppError.validation('Only the built-in starter persona can be reset to defaults')
      .withI18n('errors.server.personaResetOnlyStarter');
  }

  const updated = dal.resetStarterPersona(req.params.id, req.user.userId);
  await removePersonaAvatarAssets({ userId: req.user.userId, personaId: req.params.id });
  res.json(formatPersona(updated));
}));

/**
 * POST /api/personas/:id/calling-card
 * Explicitly generate a concise internal Calling card summary for a Persona
 * using the user's configured Aux model (MEM-01, MEMORY_SYSTEM_DESIGN.md D5).
 *
 * Accepts optional live draft overrides `{ name?, roleLabel?, tagline?, assembledPrompt? }`
 * so clicking Generate in the editor before the 1000ms autosave tick reflects
 * what is currently on screen, saves the generated calling card on the persona,
 * and logs a `usage_events` row with `kind: 'persona_card'`.
 */
router.post('/:id/calling-card', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const persona = dal.getPersonaById(req.params.id, userId);
  if (!persona) {
    throw AppError.notFound('Persona');
  }

  const settings = dal.getSettingsByUser(userId);
  const aux = settings?.auxModel;
  const providerModule = aux && aux.provider ? getProviderModule(aux.provider) : null;
  if (!providerModule || !aux?.model) {
    throw AppError.validation('Pick an Aux model in Models before generating a calling card.')
      .withI18n('errors.server.callingCardNoAuxModel');
  }

  let apiKey = null;
  try {
    apiKey = getDecryptedApiKey(userId, aux.provider);
  } catch {
    apiKey = null;
  }
  if (!apiKey) {
    throw AppError.validation('Add an API key for your Aux model in Models first.')
      .withI18n('errors.server.callingCardNoAuxKey');
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const draftName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : persona.name;
  const draftRole = typeof body.roleLabel === 'string' ? body.roleLabel.trim() : (persona.role_label || '');
  const draftTagline = typeof body.tagline === 'string' ? body.tagline.trim() : (persona.tagline || '');
  const assembledPrompt = typeof body.assembledPrompt === 'string' ? body.assembledPrompt : '';

  const promptReq = buildCallingCardRequest({
    name: draftName,
    roleLabel: draftRole,
    tagline: draftTagline,
    profile: persona.profile,
    sections: persona.sections,
    traits: persona.traits,
    systemPrompt: persona.system_prompt,
    assembledPrompt,
  });
  if (!promptReq) {
    throw AppError.validation('Add some character details, traits, or prompt text before generating a calling card.')
      .withI18n('errors.server.callingCardEmptyPersona');
  }

  let data;
  try {
    data = await providerModule.chatRaw(apiKey, {
      model: aux.model,
      messages: promptReq.messages,
      systemPrompt: promptReq.system,
      modelParams: buildAuxModelParams(providerModule, aux.model, { maxTokens: 1024 }),
    });
  } catch (err) {
    logger.warn({ userId, personaId: persona.id, provider: aux.provider, msg: err.message }, 'calling card aux generation failed');
    if (err instanceof AppError) throw err;
    throw AppError.provider(err.message || 'Aux model request failed');
  }

  try {
    const usage = providerModule.extractUsage(data);
    if (usage) {
      dal.addUsageEvent({
        userId,
        conversationId: null,
        personaId: persona.id,
        kind: 'persona_card',
        turn: null,
        round: 0,
        provider: aux.provider,
        model: aux.model,
        ...usage,
      });
    }
  } catch (err) {
    logger.warn({ userId, personaId: persona.id, msg: err.message }, 'calling card usage capture failed');
  }

  const rawReply = providerModule.formatChatResult(data, aux.model).text;
  const callingCard = sanitizeCallingCardReply(rawReply, CALLING_CARD_MAX);
  if (!callingCard) {
    throw AppError.provider('Aux model returned an empty calling card. Try again or check your Aux model settings.')
      .withI18n('errors.server.callingCardEmptyReply');
  }

  const updated = dal.updatePersona(persona.id, userId, { callingCard });
  logger.info({ userId, personaId: persona.id, provider: aux.provider, model: aux.model }, 'persona calling card generated');
  res.json({
    callingCard,
    persona: formatPersona(updated || persona),
  });
}));

module.exports = router;
// For server/src/routes/test-persona-traits.js.
module.exports.validatePersonaTraits = validatePersonaTraits;
module.exports.validatePersonaProfile = validatePersonaProfile;
