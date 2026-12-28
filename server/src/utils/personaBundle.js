/**
 * Persona bundle (`carte.<Name>.solier`) — format definition + import validation
 *
 * A bundle is a single self-contained JSON document describing one persona,
 * with its avatar and expression art inlined as base64 data. Plain JSON rather
 * than a zip so a shared persona can be read in any text editor BEFORE it is
 * imported — you can see the system prompt you're about to run. It gzips well
 * if size ever becomes a problem, which is a non-breaking change since the
 * schema stays identical.
 *
 * The envelope carries `kind` (`"persona"` for `carte.<Name>.solier`, `"preset"`
 * for `folio.<Name>.solier`) so workspaces/projects can reuse the same `.solier`
 * extension and envelope later instead of growing bespoke formats.
 *
 *   {
 *     "format": "solier.bundle",
 *     "version": 1,
 *     "kind": "persona",
 *     "exportedAt": 1753142400000,
 *     "persona": {
 *       "name": "Vega",
 *       "tagline": "Reads the footnotes so you never have to.",
 *       "roleLabel": "Researcher",
 *       "systemPrompt": "...",
 *       "avatar": { "mimeType": "image/webp", "data": "<base64>" } | null,
 *       "expressions": {
 *         "happy": { "emoji": "😄", "image": { "mimeType": "...", "data": "..." } | null }
 *       }
 *     }
 *   }
 *
 * EVERYTHING here is untrusted — a bundle arrives from another person. Nothing
 * in it is used without passing through validateBundle().
 *
 * Deliberately NOT part of the format:
 * - id / userId / timestamps — regenerated on import.
 * - modelConfig — a fixed model pin would reference a model the importer may
 *   not have configured, breaking the persona on first send. Imports land in
 *   shared mode.
 * - toolsEnabled — file-tool access is the importer's decision about their own
 *   Drive, never the exporter's. Imports are always tools-off.
 */

const config = require('../config');
const { sanitizeExpressionNames } = require('../prompts/tessera');
const AppError = require('./AppError');
const { normalizeLocalizedMeta } = require('./localizedNames');

// DATA, not branding — deliberately NOT `config.brand` (BR-01 / BR-03). This
// string is written into every `.solier` file (`carte.<Name>.solier` and
// `folio.<Name>.solier`), and imports are rejected unless it matches.
const BUNDLE_FORMAT = 'solier.bundle';
const BUNDLE_VERSION = 1;
const BUNDLE_KIND_PERSONA = 'persona';

// Caps. These bound how much work a single import can cause; the request body
// limit on the route is the outer bound.
const MAX_NAME = 80;
const MAX_TAGLINE = 80;
const MAX_ROLE_LABEL = 24;
const MAX_SYSTEM_PROMPT = 100_000;
// Persona sections (PS-01). Bound an import the same way the write route bounds
// an edit, and generously: a bundle is a file someone chose to import.
const MAX_SECTION_KEYS = 12;
const MAX_SECTION_KEY = 40;
const MAX_SECTION_VALUE = 8000;
const MAX_SECTION_TOTAL = 24_000;
// Persona traits (PT-04). Shared with the write route (routes/personas.js), so
// an import can never store picks that the next save would reject. The id
// pattern also matches js/persona-traits.js's library ids (tested there).
const MAX_TRAIT_PICKS = 64;
const TRAIT_ID_PATTERN = /^[a-z0-9_]{1,64}$/;
const MAX_TRAIT_TEXT = 2000;
const MAX_TRAIT_TEXT_TOTAL = 24_000;
// Persona profile fields (migration 018). Shared with routes/personas.js so an
// import can never store a profile object that the next save would reject.
const MAX_PROFILE_KEYS = 16;
const MAX_PROFILE_KEY = 40;
const MAX_PROFILE_VALUE = 4000;
const MAX_PROFILE_TOTAL = 16_000;
const MAX_CALLING_CARD = 1200;
const BUNDLE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXPRESSIONS = 48;
const MAX_EMOJI = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // matches the 20 MB pre-optimization avatar upload limit

/**
 * Image types we accept, keyed by MIME, with the magic bytes that actually
 * prove it. The declared mimeType is a hint; the bytes decide.
 */
const IMAGE_TYPES = {
  'image/png': { ext: '.png', check: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: '.jpg', check: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: '.gif', check: (b) => b.length > 6 && b.subarray(0, 6).toString('latin1').match(/^GIF8[79]a$/) !== null },
  'image/webp': { ext: '.webp', check: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

/**
 * Trim a value to a string of at most `max` characters.
 * @param {unknown} value
 * @param {number} max
 * @returns {string} '' when the value isn't a usable string
 */
function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Decode and verify one inlined image.
 *
 * The declared mimeType is never trusted on its own — the decoded bytes must
 * match that type's magic number. This is what stops a bundle from smuggling
 * arbitrary content onto disk under an image extension.
 *
 * @param {unknown} image - { mimeType, data } from the bundle
 * @param {string} where - Label for the error message
 * @returns {{ buffer: Buffer, mimeType: string, ext: string }|null} null when absent
 */
function decodeImage(image, where) {
  if (image === null || image === undefined) return null;
  if (typeof image !== 'object') {
    throw AppError.validation(`${where}: image must be an object`);
  }

  const mimeType = typeof image.mimeType === 'string' ? image.mimeType.toLowerCase() : '';
  const spec = IMAGE_TYPES[mimeType];
  if (!spec) {
    throw AppError.validation(`${where}: unsupported image type "${image.mimeType}"`)
      .withI18n('errors.server.bundleUnsupportedImage', { where, mimeType: image.mimeType });
  }
  if (typeof image.data !== 'string' || image.data.length === 0) {
    throw AppError.validation(`${where}: image data must be a base64 string`);
  }
  // Reject before allocating: base64 is 4 chars per 3 bytes.
  if (image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) {
    const maxMb = MAX_IMAGE_BYTES / 1024 / 1024;
    throw AppError.validation(`${where}: image exceeds ${maxMb}MB`)
      .withI18n('errors.server.bundleImageTooLarge', { where, maxMb });
  }

  let buffer;
  try {
    buffer = Buffer.from(image.data, 'base64');
  } catch {
    throw AppError.validation(`${where}: image data is not valid base64`);
  }
  if (buffer.length === 0) {
    throw AppError.validation(`${where}: image data is empty`);
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    const maxMb = MAX_IMAGE_BYTES / 1024 / 1024;
    throw AppError.validation(`${where}: image exceeds ${maxMb}MB`)
      .withI18n('errors.server.bundleImageTooLarge', { where, maxMb });
  }
  if (!spec.check(buffer)) {
    throw AppError.validation(`${where}: image contents don't match declared type ${mimeType}`);
  }

  return { buffer, mimeType, ext: spec.ext };
}

/**
 * Validate an untrusted persona bundle and return the pieces needed to create
 * the persona. Throws AppError.validation on anything malformed.
 *
 * @param {unknown} bundle - Parsed bundle JSON
 * @returns {{
 *   persona: { name: string, tagline: string, roleLabel: string, systemPrompt: string, sections: Object, traits: Object, expressions: Object },
 *   avatar: { buffer: Buffer, mimeType: string, ext: string }|null,
 *   expressionImages: Array<{ name: string, buffer: Buffer, mimeType: string, ext: string }>
 * }}
 */
/**
 * Sanitize the persona sections of an imported bundle (PS-01).
 *
 * TOLERANT, not strict: a bundle is an untrusted file that may have been
 * written by an older Tessera (no sections at all), a newer one (sections this
 * build has never heard of), or hand-edited. None of those should fail an
 * import — the worst outcome is a persona missing a part the user can retype,
 * and the best is that a future section survives a round-trip through this
 * version untouched.
 *
 * Keys are kept as-is for that forward-compatibility reason; only shape and
 * size are enforced.
 *
 * @param {unknown} raw
 * @returns {Object} section id -> text
 */
function sanitizeSections(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let total = 0;
  for (const key of Object.keys(raw)) {
    if (Object.keys(out).length >= MAX_SECTION_KEYS) break;
    if (typeof key !== 'string' || key.length > MAX_SECTION_KEY) continue;
    if (typeof raw[key] !== 'string') continue;
    const value = str(raw[key], MAX_SECTION_VALUE);
    if (total + value.length > MAX_SECTION_TOTAL) break;
    total += value.length;
    out[key] = value;
  }
  return out;
}

/**
 * Sanitize the trait picks of an imported bundle (PT-04).
 *
 * Tolerant for the same reasons as sections: a bundle from before PT-04 has
 * none, and one from a newer Tessera may pick traits this build doesn't know.
 * Unknown ids are kept (the assembly skips them, D8), so a round-trip through
 * an older build doesn't lose them. Malformed entries are dropped one by one
 * rather than failing the import; a customised trait keeps its own text.
 *
 * @param {unknown} raw
 * @returns {Object} section id -> [{ id, text? }]
 */
function sanitizeTraits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let total = 0;
  for (const key of Object.keys(raw)) {
    if (Object.keys(out).length >= MAX_SECTION_KEYS) break;
    if (key === '__proto__' || key.length > MAX_SECTION_KEY || !Array.isArray(raw[key])) continue;
    const picks = [];
    const seen = new Set();
    for (const pick of raw[key]) {
      if (picks.length >= MAX_TRAIT_PICKS) break;
      if (!pick || typeof pick !== 'object' || typeof pick.id !== 'string') continue;
      if (!TRAIT_ID_PATTERN.test(pick.id) || seen.has(pick.id)) continue;
      seen.add(pick.id);
      const text = str(pick.text, MAX_TRAIT_TEXT);
      // Over the text budget, a customised trait keeps its pick and falls back
      // to the library's wording rather than vanishing.
      if (text && total + text.length <= MAX_TRAIT_TEXT_TOTAL) {
        total += text.length;
        picks.push({ id: pick.id, text });
      } else {
        picks.push({ id: pick.id });
      }
    }
    if (picks.length) out[key] = picks;
  }
  return out;
}

/**
 * Sanitize the persona profile fields of an imported bundle (migration 018).
 * Tolerant and forward-compatible, like sections: unknown keys survive a
 * round-trip while malformed values are skipped and total size is bounded.
 *
 * @param {unknown} raw
 * @returns {Object} field id -> text
 */
function sanitizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let total = 0;
  for (const key of Object.keys(raw)) {
    if (Object.keys(out).length >= MAX_PROFILE_KEYS) break;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof key !== 'string' || key.length > MAX_PROFILE_KEY) continue;
    if (typeof raw[key] !== 'string') continue;
    const value = str(raw[key], MAX_PROFILE_VALUE);
    if (!value) continue;
    if (total + value.length > MAX_PROFILE_TOTAL) break;
    total += value.length;
    out[key] = value;
  }
  return out;
}

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw AppError.validation(`Not a valid ${config.brand} bundle`)
      .withI18n('errors.server.bundleInvalid', { brand: config.brand });
  }
  if (bundle.format !== BUNDLE_FORMAT) {
    throw AppError.validation(`Not a ${config.brand} bundle file`)
      .withI18n('errors.server.bundleWrongFormat', { brand: config.brand });
  }
  if (bundle.kind !== BUNDLE_KIND_PERSONA) {
    throw AppError.validation(`This bundle contains "${bundle.kind}", not a persona`)
      .withI18n('errors.server.bundleWrongKind', { kind: String(bundle.kind) });
  }
  // Forward-compat: refuse newer formats rather than guessing at them.
  if (typeof bundle.version !== 'number' || bundle.version > BUNDLE_VERSION) {
    throw AppError.validation(`This bundle was made by a newer version of ${config.brand}`)
      .withI18n('errors.server.bundleNewerVersion', { brand: config.brand });
  }

  const src = bundle.persona;
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw AppError.validation('Bundle is missing its persona')
      .withI18n('errors.server.bundleMissingPersona');
  }

  const name = str(src.name, MAX_NAME) || 'Imported Persona';
  const avatar = decodeImage(src.avatar, 'avatar');

  // Expression names are interpolated into the system prompt, so character
  // moods go through the same sanitizer the live chat path uses. The UI's
  // reserved `working` slot (and legacy `generating` slot, upgraded to
  // `working`) is also accepted here so exported custom "working" art
  // round-trips cleanly while remaining excluded from LLM prompt lists.
  const rawExpressions = (src.expressions && typeof src.expressions === 'object' && !Array.isArray(src.expressions))
    ? src.expressions
    : {};
  const acceptedNames = sanitizeExpressionNames(Object.keys(rawExpressions)).slice(0, MAX_EXPRESSIONS);

  const expressions = {};
  const expressionImages = [];
  for (const exprName of acceptedNames) {
    const entry = rawExpressions[exprName];
    if (!entry || typeof entry !== 'object') continue;
    const key = exprName.toLowerCase();
    const image = decodeImage(entry.image, `expression "${key}"`);
    expressions[key] = {
      emoji: str(entry.emoji, MAX_EMOJI) || '🙂',
      // Set below only if the image is actually written to disk.
      imageKey: '',
    };
    if (image) expressionImages.push({ name: key, ...image });
  }

  // Preserve custom `working` slot (or upgrade legacy `generating` -> `working`).
  const rawKeys = Object.keys(rawExpressions);
  const workingRawKey = rawKeys.find((k) => k.trim().toLowerCase() === 'working')
    || rawKeys.find((k) => k.trim().toLowerCase() === 'generating');
  if (workingRawKey) {
    const entry = rawExpressions[workingRawKey];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const image = decodeImage(entry.image, 'expression "working"');
      expressions.working = {
        emoji: str(entry.emoji, MAX_EMOJI) || '💭',
        imageKey: '',
      };
      if (image) expressionImages.push({ name: 'working', ...image });
    }
  }

  const rawId = typeof src.id === 'string' ? src.id.trim() : '';
  const preservedId = BUNDLE_UUID_PATTERN.test(rawId) ? rawId.toLowerCase() : null;

  return {
    persona: {
      id: preservedId,
      name,
      tagline: str(src.tagline, MAX_TAGLINE),
      roleLabel: str(src.roleLabel, MAX_ROLE_LABEL),
      localizedMeta: normalizeLocalizedMeta(src.localizedMeta),
      systemPrompt: str(src.systemPrompt, MAX_SYSTEM_PROMPT),
      sections: sanitizeSections(src.sections),
      traits: sanitizeTraits(src.traits),
      profile: sanitizeProfile(src.profile),
      callingCard: str(src.callingCard, MAX_CALLING_CARD),
      expressions,
    },
    avatar,
    expressionImages,
  };
}

module.exports = {
  validateBundle,
  decodeImage,
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  BUNDLE_KIND_PERSONA,
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  MAX_TRAIT_PICKS,
  TRAIT_ID_PATTERN,
  MAX_TRAIT_TEXT,
  MAX_TRAIT_TEXT_TOTAL,
  MAX_PROFILE_KEYS,
  MAX_PROFILE_KEY,
  MAX_PROFILE_VALUE,
  MAX_PROFILE_TOTAL,
  MAX_CALLING_CARD,
};
