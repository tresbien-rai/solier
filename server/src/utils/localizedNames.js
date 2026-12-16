/**
 * Multilingual display metadata & name aliases for personas and user profiles.
 *
 * Personas support sparse per-locale overrides `{ [locale]: { name?, roleLabel?, tagline? } }`
 * and user profiles support sparse per-locale name overrides `{ [locale]: string }`.
 * Canonical fields remain the default/fallback, while distinct localized names
 * are appended inline to prompt headings (`Name (Alias1, Alias2)`) so models
 * recognize their own and the user's name in any conversation language.
 */

const AppError = require('./AppError');

const SUPPORTED_LOCALE_CODES = [
  'en',
  'ko',
  'ja',
  'zh-Hans',
  'zh-Hant',
  'es',
  'fr',
  'de',
  'pt-BR',
  'it',
];

const SUPPORTED_LOCALE_SET = new Set(SUPPORTED_LOCALE_CODES);

const MAX_LOCALIZED_NAME_CHARS = 60;
const MAX_LOCALIZED_FULL_NAME_CHARS = 80;
const MAX_LOCALIZED_TAGLINE_CHARS = 80;
const MAX_LOCALIZED_ROLE_CHARS = 24;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Coerce stored/untrusted persona localizedMeta into a clean sparse map.
 * TOLERANT — never throws; drops unknown locales, non-strings, and empty values.
 * @param {unknown} raw
 * @returns {Record<string, {name?: string, roleLabel?: string, tagline?: string}>}
 */
function normalizeLocalizedMeta(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  if (typeof raw._base === 'string' && SUPPORTED_LOCALE_SET.has(raw._base)) {
    out._base = raw._base;
  }
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const entry = raw[locale];
    if (!isPlainObject(entry)) continue;
    const clean = {};
    if (typeof entry.name === 'string') {
      const v = entry.name.trim().slice(0, MAX_LOCALIZED_NAME_CHARS);
      if (v) clean.name = v;
    }
    if (typeof entry.fullName === 'string') {
      const v = entry.fullName.trim().slice(0, MAX_LOCALIZED_FULL_NAME_CHARS);
      if (v) clean.fullName = v;
    }
    if (typeof entry.roleLabel === 'string') {
      const v = entry.roleLabel.trim().slice(0, MAX_LOCALIZED_ROLE_CHARS);
      if (v) clean.roleLabel = v;
    }
    if (typeof entry.tagline === 'string') {
      const v = entry.tagline.trim().slice(0, MAX_LOCALIZED_TAGLINE_CHARS);
      if (v) clean.tagline = v;
    }
    if (Object.keys(clean).length > 0) out[locale] = clean;
  }
  return out;
}

/**
 * Strictly validate incoming persona localizedMeta on the write path.
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
function validateLocalizedMeta(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw AppError.validation('localizedMeta must be an object');
  }

  const out = {};
  for (const [locale, entry] of Object.entries(raw)) {
    if (locale === '_base') {
      if (entry === undefined || entry === null || entry === '') continue;
      if (typeof entry !== 'string' || !SUPPORTED_LOCALE_SET.has(entry)) {
        throw AppError.validation(`Unsupported _base locale "${entry}" in localizedMeta`);
      }
      out._base = entry;
      continue;
    }
    if (!SUPPORTED_LOCALE_SET.has(locale)) {
      throw AppError.validation(`Unsupported locale "${locale}" in localizedMeta`);
    }
    if (entry === undefined || entry === null) continue;
    if (!isPlainObject(entry)) {
      throw AppError.validation(`localizedMeta.${locale} must be an object`);
    }

    const clean = {};
    const fields = [
      ['name', MAX_LOCALIZED_NAME_CHARS],
      ['fullName', MAX_LOCALIZED_FULL_NAME_CHARS],
      ['roleLabel', MAX_LOCALIZED_ROLE_CHARS],
      ['tagline', MAX_LOCALIZED_TAGLINE_CHARS],
    ];
    for (const [key, max] of fields) {
      if (entry[key] === undefined || entry[key] === null) continue;
      if (typeof entry[key] !== 'string') {
        throw AppError.validation(`localizedMeta.${locale}.${key} must be a string`);
      }
      const trimmed = entry[key].trim();
      if (trimmed.length > max) {
        throw AppError.validation(
          `localizedMeta.${locale}.${key} must be ${max} characters or fewer`
        );
      }
      if (trimmed) clean[key] = trimmed;
    }
    if (Object.keys(clean).length > 0) out[locale] = clean;
  }
  return out;
}

/**
 * Coerce stored/untrusted user localizedNames (or localizedFullNames) into a clean sparse map.
 * TOLERANT — never throws; drops unknown locales, non-strings, and empty values.
 * @param {unknown} raw
 * @param {number} [maxChars=MAX_LOCALIZED_NAME_CHARS]
 * @returns {Record<string, string>}
 */
function normalizeLocalizedNames(raw, maxChars = MAX_LOCALIZED_NAME_CHARS) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  if (typeof raw._base === 'string' && SUPPORTED_LOCALE_SET.has(raw._base)) {
    out._base = raw._base;
  }
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const val = raw[locale];
    if (typeof val !== 'string') continue;
    const clean = val.trim().slice(0, maxChars);
    if (clean) out[locale] = clean;
  }
  return out;
}

/**
 * Strictly validate incoming user localizedNames (or localizedFullNames) on the write path.
 * @param {unknown} raw
 * @param {{ maxChars?: number, fieldName?: string }} [opts]
 * @returns {Record<string, string>}
 */
function validateLocalizedNames(raw, { maxChars = MAX_LOCALIZED_NAME_CHARS, fieldName = 'localizedNames' } = {}) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw AppError.validation(`${fieldName} must be an object`);
  }

  const out = {};
  for (const [locale, val] of Object.entries(raw)) {
    if (locale === '_base') {
      if (val === undefined || val === null || val === '') continue;
      if (typeof val !== 'string' || !SUPPORTED_LOCALE_SET.has(val)) {
        throw AppError.validation(`Unsupported _base locale "${val}" in ${fieldName}`);
      }
      out._base = val;
      continue;
    }
    if (!SUPPORTED_LOCALE_SET.has(locale)) {
      throw AppError.validation(`Unsupported locale "${locale}" in ${fieldName}`);
    }
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string') {
      throw AppError.validation(`${fieldName}.${locale} must be a string`);
    }
    const trimmed = val.trim();
    if (trimmed.length > maxChars) {
      throw AppError.validation(
        `${fieldName}.${locale} must be ${maxChars} characters or fewer`
      );
    }
    if (trimmed) out[locale] = trimmed;
  }
  return out;
}

/**
 * Format a canonical name with distinct localized aliases for prompt context.
 * Deterministic across locales: `Soli (솔리, ソリ, 索莉)`.
 *
 * @param {string} canonicalName
 * @param {Record<string, string|{name?: string, fullName?: string}>|null|undefined} localizedNamesOrMeta
 * @param {string} [fieldKey='name']
 * @returns {string}
 */
function formatNameWithAliases(canonicalName, localizedNamesOrMeta, fieldKey = 'name') {
  const canonical = String(canonicalName || '').trim();
  if (!isPlainObject(localizedNamesOrMeta)) return canonical;

  const seen = new Set();
  if (canonical) seen.add(canonical.toLowerCase());

  const aliases = [];
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const entry = localizedNamesOrMeta[locale];
    const raw = typeof entry === 'string' ? entry : entry?.[fieldKey];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push(trimmed);
  }

  if (aliases.length === 0) return canonical;
  if (!canonical) return aliases.join(', ');
  return `${canonical} (${aliases.join(', ')})`;
}

module.exports = {
  SUPPORTED_LOCALE_CODES,
  SUPPORTED_LOCALE_SET,
  MAX_LOCALIZED_NAME_CHARS,
  MAX_LOCALIZED_FULL_NAME_CHARS,
  MAX_LOCALIZED_TAGLINE_CHARS,
  MAX_LOCALIZED_ROLE_CHARS,
  normalizeLocalizedMeta,
  validateLocalizedMeta,
  normalizeLocalizedNames,
  validateLocalizedNames,
  formatNameWithAliases,
};
