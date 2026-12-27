/**
 * Settings Routes
 *
 * Handles user settings for avatar display preferences and custom model lists.
 *
 * Endpoints:
 * - GET /api/settings - Get settings for authenticated user (returns defaults if none)
 * - PUT /api/settings - Update settings (partial update, upserts if none exist)
 */

const express = require('express');
const dal = require('../db/dal');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');
const { IMPLEMENTED_PROVIDER_IDS } = require('../providers/registry');
const { isPureImageModel, isImageCapableModel } = require('../providers/capabilities');
const { normalizeModelPricingInput } = require('../providers/pricingCatalog');

const router = express.Router();

// Valid avatar sizes, positions, and display modes for validation
const VALID_AVATAR_SIZES = ['small', 'medium', 'large', 'xlarge'];
const VALID_AVATAR_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const VALID_AVATAR_MODES = ['stage', 'inline', 'floating', 'off'];
const VALID_COMPACT_AVATAR_SIZES = ['small', 'medium', 'large'];

// Avatar size/position accept EITHER a named preset OR a free value:
//   size:     a preset name, or a numeric px string in [32, 480]
//   position: a preset corner, or "x,y" where x,y are 0..100 (% of available travel)
// Stored as text in the existing columns — no schema change needed.
const AVATAR_SIZE_MIN = 32;
const AVATAR_SIZE_MAX = 480;

function isValidAvatarSize(v) {
  if (typeof v !== 'string') return false;
  if (VALID_AVATAR_SIZES.includes(v)) return true;
  const n = Number(v);
  return Number.isFinite(n) && n >= AVATAR_SIZE_MIN && n <= AVATAR_SIZE_MAX;
}

function isValidAvatarPosition(v) {
  if (typeof v !== 'string') return false;
  if (VALID_AVATAR_POSITIONS.includes(v)) return true;
  const parts = v.split(',');
  if (parts.length !== 2) return false;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 100 && y >= 0 && y <= 100;
}

// All routes require authentication
router.use(authenticate);

/**
 * GET /api/settings
 * Returns settings for the authenticated user
 * If no settings exist, returns defaults
 */
router.get('/', asyncHandler(async (req, res) => {
  const settings = dal.getSettingsByUser(req.user.userId);
  res.json(settings);
}));

/**
 * PUT /api/settings
 * Update settings for the authenticated user
 * Accepts partial updates - only provided fields are updated
 * Creates settings record if none exists (upsert)
 */
// activeFileTurns (FC-03b): how many turns a just-changed file stays live in
// context. Bounded so a stray value can't inject a file for hundreds of turns.
const ACTIVE_FILE_TURNS_MIN = 0; // 0 = never inject (always tool-read)
const ACTIVE_FILE_TURNS_MAX = 20;

function isValidActiveFileTurns(v) {
  return Number.isInteger(v) && v >= ACTIVE_FILE_TURNS_MIN && v <= ACTIVE_FILE_TURNS_MAX;
}

// activeMediaTurns (MM Pass 1): how many turns a generated image stays
// visually in context on follow-up turns. 0 disables automatic re-injection.
const ACTIVE_MEDIA_TURNS_MIN = 0;
const ACTIVE_MEDIA_TURNS_MAX = 10;

function isValidActiveMediaTurns(v) {
  return Number.isInteger(v) && v >= ACTIVE_MEDIA_TURNS_MIN && v <= ACTIVE_MEDIA_TURNS_MAX;
}

// catalogProviders (Models tab redesign): the "daily drivers" provider filter
// for the Models catalog. null = "All"; otherwise an array of provider id
// strings. The set of valid ids is intentionally not enforced here — the client
// owns the provider registry, and an unknown id simply matches no models.
function isValidCatalogProviders(v) {
  return v === null || (Array.isArray(v) && v.every((p) => typeof p === 'string'));
}

// auxModel (AX-01): {provider, model} naming the cheap model used for delegated
// background work, or null for "none". The model id is NOT checked against the
// catalog — the catalog is client-owned and users add their own ids there, so
// validating against it would reject legitimate models. A provider we cannot
// dispatch to IS rejected, because that one fails at call time with nothing the
// user could act on.
function isValidAuxModel(v) {
  if (v === null) return true;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (typeof v.provider !== 'string' || typeof v.model !== 'string') return false;
  if (!v.model.trim()) return false;
  if (!IMPLEMENTED_PROVIDER_IDS.includes(v.provider)) return false;
  return !isPureImageModel(v.provider, v.model);
}

// imageModel (MM-05): {provider, model} naming the Dedicated Image Model used
// by `generate_image`, or null for "none". Accepts both pure image models
// (imagen-*, gpt-image-*, dall-e-*) and native multimodal image models.
function isValidImageModel(v) {
  if (v === null) return true;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (typeof v.provider !== 'string' || typeof v.model !== 'string') return false;
  if (!v.model.trim()) return false;
  if (!IMPLEMENTED_PROVIDER_IDS.includes(v.provider)) return false;
  return isImageCapableModel(v.provider, v.model);
}

// Supported UI display languages (I18N-02, D1). NULL / 'auto' means auto-detect.
const VALID_UI_LANGUAGES = ['en', 'ko', 'ja', 'zh-Hans', 'zh-Hant', 'es', 'fr', 'de', 'pt-BR', 'it'];

function normalizeUiLanguageInput(v) {
  if (v === null || v === '' || v === 'auto') return { ok: true, value: null };
  if (typeof v === 'string' && VALID_UI_LANGUAGES.includes(v)) return { ok: true, value: v };
  return { ok: false, value: null };
}

router.put('/', asyncHandler(async (req, res) => {
  const { avatarSize, avatarPosition, showAvatar, avatarMode, inlineAvatarSize, stageAvatarSize, avatarScrollSync, customModels, currentModelConfig, activeFileTurns, activeMediaTurns, catalogProviders, defaultPresetId, auxModel, imageModel, autoTitle, auxExpressions, uiLanguage, modelPricing, memoryWriteMode, memoryAutoTidy } = req.body;

  // Validate avatarSize if provided (preset name or numeric px string)
  if (avatarSize !== undefined && !isValidAvatarSize(avatarSize)) {
    throw AppError.validation(
      `Invalid avatarSize: ${avatarSize}. Must be a preset (${VALID_AVATAR_SIZES.join(', ')}) or a number ${AVATAR_SIZE_MIN}-${AVATAR_SIZE_MAX}.`
    );
  }

  // Validate avatarPosition if provided (preset corner or "x,y" percentages)
  if (avatarPosition !== undefined && !isValidAvatarPosition(avatarPosition)) {
    throw AppError.validation(
      `Invalid avatarPosition: ${avatarPosition}. Must be a preset (${VALID_AVATAR_POSITIONS.join(', ')}) or "x,y" with x,y in 0-100.`
    );
  }

  // Validate showAvatar if provided
  if (showAvatar !== undefined && typeof showAvatar !== 'boolean') {
    throw AppError.validation('showAvatar must be a boolean');
  }

  // Validate UIP-14 avatarMode / inlineAvatarSize / stageAvatarSize / avatarScrollSync
  if (avatarMode !== undefined && (typeof avatarMode !== 'string' || !VALID_AVATAR_MODES.includes(avatarMode))) {
    throw AppError.validation(`Invalid avatarMode: ${avatarMode}. Must be one of: ${VALID_AVATAR_MODES.join(', ')}.`);
  }
  if (inlineAvatarSize !== undefined && (typeof inlineAvatarSize !== 'string' || !VALID_COMPACT_AVATAR_SIZES.includes(inlineAvatarSize))) {
    throw AppError.validation(`Invalid inlineAvatarSize: ${inlineAvatarSize}. Must be one of: ${VALID_COMPACT_AVATAR_SIZES.join(', ')}.`);
  }
  if (stageAvatarSize !== undefined && (typeof stageAvatarSize !== 'string' || !VALID_COMPACT_AVATAR_SIZES.includes(stageAvatarSize))) {
    throw AppError.validation(`Invalid stageAvatarSize: ${stageAvatarSize}. Must be one of: ${VALID_COMPACT_AVATAR_SIZES.join(', ')}.`);
  }
  if (avatarScrollSync !== undefined && typeof avatarScrollSync !== 'boolean') {
    throw AppError.validation('avatarScrollSync must be a boolean');
  }

  // Validate customModels if provided
  if (customModels !== undefined) {
    if (typeof customModels !== 'object' || customModels === null || Array.isArray(customModels)) {
      throw AppError.validation('customModels must be an object');
    }
  }

  // Validate currentModelConfig if provided (the active model layer, WR-12).
  // null is allowed: it means "unseeded" (client re-seeds from the active persona).
  if (currentModelConfig !== undefined && currentModelConfig !== null) {
    if (typeof currentModelConfig !== 'object' || Array.isArray(currentModelConfig)) {
      throw AppError.validation('currentModelConfig must be an object or null');
    }
  }

  // Validate activeFileTurns if provided (FC-03b)
  if (activeFileTurns !== undefined && !isValidActiveFileTurns(activeFileTurns)) {
    throw AppError.validation(
      `Invalid activeFileTurns: ${activeFileTurns}. Must be an integer ${ACTIVE_FILE_TURNS_MIN}-${ACTIVE_FILE_TURNS_MAX}.`
    );
  }

  // Validate activeMediaTurns if provided (MM Pass 1)
  if (activeMediaTurns !== undefined && !isValidActiveMediaTurns(activeMediaTurns)) {
    throw AppError.validation(
      `Invalid activeMediaTurns: ${activeMediaTurns}. Must be an integer ${ACTIVE_MEDIA_TURNS_MIN}-${ACTIVE_MEDIA_TURNS_MAX}.`
    );
  }

  // Validate catalogProviders if provided (Models tab redesign)
  if (catalogProviders !== undefined && !isValidCatalogProviders(catalogProviders)) {
    throw AppError.validation('catalogProviders must be null or an array of provider id strings');
  }

  // Validate defaultPresetId if provided (AP-02). null clears it back to the
  // built-in prompt layer. Existence is checked rather than trusted: a bad id
  // would silently resolve to the built-in on every request, which looks like
  // "my preset stopped working" rather than like an error.
  if (defaultPresetId !== undefined && defaultPresetId !== null) {
    if (typeof defaultPresetId !== 'string') {
      throw AppError.validation('defaultPresetId must be a preset id or null');
    }
    if (!dal.getPromptPreset(defaultPresetId, req.user.userId)) {
      throw AppError.notFound('Preset');
    }
  }

  if (auxModel !== undefined && !isValidAuxModel(auxModel)) {
    throw AppError.validation(
      `auxModel must be null or {provider, model} with provider one of: ${IMPLEMENTED_PROVIDER_IDS.join(', ')}`
    );
  }

  if (imageModel !== undefined && !isValidImageModel(imageModel)) {
    throw AppError.validation('imageModel must be null or {provider, model} for an image-capable model');
  }

  if (auxExpressions !== undefined && typeof auxExpressions !== 'boolean') {
    throw AppError.validation('auxExpressions must be a boolean');
  }

  let normalizedUiLanguage;
  if (uiLanguage !== undefined) {
    const check = normalizeUiLanguageInput(uiLanguage);
    if (!check.ok) {
      throw AppError.validation(
        `uiLanguage must be null, "auto", or one of: ${VALID_UI_LANGUAGES.join(', ')}`
      );
    }
    normalizedUiLanguage = check.value;
  }

  let normalizedModelPricing;
  if (modelPricing !== undefined) {
    const check = normalizeModelPricingInput(modelPricing);
    if (!check.ok) {
      throw AppError.validation(check.error);
    }
    normalizedModelPricing = check.value;
  }

  if (
    memoryWriteMode !== undefined
    && (typeof memoryWriteMode !== 'string' || !dal.VALID_MEMORY_WRITE_MODES.includes(memoryWriteMode))
  ) {
    throw AppError.validation(
      `Invalid memoryWriteMode: ${memoryWriteMode}. Must be one of: ${dal.VALID_MEMORY_WRITE_MODES.join(', ')}.`
    );
  }

  if (memoryAutoTidy !== undefined && typeof memoryAutoTidy !== 'boolean') {
    throw AppError.validation('memoryAutoTidy must be a boolean');
  }

  // Build update data (only include fields that were provided)
  const updateData = {};
  if (avatarSize !== undefined) updateData.avatarSize = avatarSize;
  if (avatarPosition !== undefined) updateData.avatarPosition = avatarPosition;
  if (showAvatar !== undefined) updateData.showAvatar = showAvatar;
  if (avatarMode !== undefined) updateData.avatarMode = avatarMode;
  if (inlineAvatarSize !== undefined) updateData.inlineAvatarSize = inlineAvatarSize;
  if (stageAvatarSize !== undefined) updateData.stageAvatarSize = stageAvatarSize;
  if (avatarScrollSync !== undefined) updateData.avatarScrollSync = avatarScrollSync;
  if (customModels !== undefined) updateData.customModels = customModels;
  if (currentModelConfig !== undefined) updateData.currentModelConfig = currentModelConfig;
  if (activeFileTurns !== undefined) updateData.activeFileTurns = activeFileTurns;
  if (activeMediaTurns !== undefined) updateData.activeMediaTurns = activeMediaTurns;
  if (catalogProviders !== undefined) updateData.catalogProviders = catalogProviders;
  if (defaultPresetId !== undefined) updateData.defaultPresetId = defaultPresetId;
  if (auxModel !== undefined) updateData.auxModel = auxModel;
  if (imageModel !== undefined) updateData.imageModel = imageModel;
  if (autoTitle !== undefined) updateData.autoTitle = Boolean(autoTitle);
  if (auxExpressions !== undefined) updateData.auxExpressions = auxExpressions;
  if (uiLanguage !== undefined) updateData.uiLanguage = normalizedUiLanguage;
  if (modelPricing !== undefined) updateData.modelPricing = normalizedModelPricing;
  if (memoryWriteMode !== undefined) updateData.memoryWriteMode = memoryWriteMode;
  if (memoryAutoTidy !== undefined) updateData.memoryAutoTidy = memoryAutoTidy;

  // Upsert settings
  const settings = dal.upsertSettings(req.user.userId, updateData);

  res.json(settings);
}));

module.exports = router;
