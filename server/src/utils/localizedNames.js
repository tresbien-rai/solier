/**
 * Multilingual display metadata & name aliases for personas and user profiles.
 *
 * Personas support sparse per-locale overrides `{ [locale]: { name?, roleLabel?, tagline? } }`
 * and user profiles support sparse per-locale name overrides `{ [locale]: string }`.
 * Canonical fields remain the default/fallback, while distinct localized names
 * are appended inline to prompt headings (`Name (also known as …)`) so models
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
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const entry = raw[locale];
    if (!isPlainObject(entry)) continue;
    const clean = {};
    if (typeof entry.name === 'string') {
      const v = entry.name.trim().slice(0, MAX_LOCALIZED_NAME_CHARS);
      if (v) clean.name = v;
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
 * @returns {Record<string, {name?: string, roleLabel?: string, tagline?: string}>}
 */
function validateLocalizedMeta(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw AppError.validation('localizedMeta must be an object');
  }

  const out = {};
  for (const [locale, entry] of Object.entries(raw)) {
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
 * Coerce stored/untrusted user localizedNames into a clean sparse map.
 * TOLERANT — never throws; drops unknown locales, non-strings, and empty values.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function normalizeLocalizedNames(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const val = raw[locale];
    if (typeof val !== 'string') continue;
    const clean = val.trim().slice(0, MAX_LOCALIZED_NAME_CHARS);
    if (clean) out[locale] = clean;
  }
  return out;
}

/**
 * Strictly validate incoming user localizedNames on the write path.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function validateLocalizedNames(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw AppError.validation('localizedNames must be an object');
  }

  const out = {};
  for (const [locale, val] of Object.entries(raw)) {
    if (!SUPPORTED_LOCALE_SET.has(locale)) {
      throw AppError.validation(`Unsupported locale "${locale}" in localizedNames`);
    }
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string') {
      throw AppError.validation(`localizedNames.${locale} must be a string`);
    }
    const trimmed = val.trim();
    if (trimmed.length > MAX_LOCALIZED_NAME_CHARS) {
      throw AppError.validation(
        `localizedNames.${locale} must be ${MAX_LOCALIZED_NAME_CHARS} characters or fewer`
      );
    }
    if (trimmed) out[locale] = trimmed;
  }
  return out;
}

/**
 * Format a canonical name with distinct localized aliases for prompt context.
 * Deterministic across locales: `Soli (also known as 솔리 / ソリ / 索莉)`.
 *
 * @param {string} canonicalName
 * @param {Record<string, string|{name?: string}>|null|undefined} localizedNamesOrMeta
 * @returns {string}
 */
function formatNameWithAliases(canonicalName, localizedNamesOrMeta) {
  const canonical = String(canonicalName || '').trim();
  if (!isPlainObject(localizedNamesOrMeta)) return canonical;

  const seen = new Set();
  if (canonical) seen.add(canonical.toLowerCase());

  const aliases = [];
  for (const locale of SUPPORTED_LOCALE_CODES) {
    const entry = localizedNamesOrMeta[locale];
    const raw = typeof entry === 'string' ? entry : entry?.name;
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push(trimmed);
  }

  if (aliases.length === 0) return canonical;
  if (!canonical) return aliases.join(' / ');
  return `${canonical} (also known as ${aliases.join(' / ')})`;
}

module.exports = {
  SUPPORTED_LOCALE_CODES,
  SUPPORTED_LOCALE_SET,
  MAX_LOCALIZED_NAME_CHARS,
  MAX_LOCALIZED_TAGLINE_CHARS,
  MAX_LOCALIZED_ROLE_CHARS,
  normalizeLocalizedMeta,
  validateLocalizedMeta,
  normalizeLocalizedNames,
  validateLocalizedNames,
  formatNameWithAliases,
};
