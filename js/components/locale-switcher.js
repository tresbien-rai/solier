/**
 * Shared 10-Language Switcher helpers & markup (Slice 2).
 *
 * Implements the 10-language localization model across Persona (`Display name`,
 * `Full name`, card `Role badge`, card `Tagline`) and User Profile
 * (`Preferred name`, `Full name`):
 * - Every field edits one of the 10 real supported languages (no abstract
 *   11th "Default (fallback)" slot).
 * - Canonical fallback values (`persona.name`, `persona.profile.fullName`,
 *   `persona.roleLabel`, `persona.tagline`, `profile.preferredName`,
 *   `profile.details.fullName`) are derived deterministically from
 *   `baseLocale -> en -> firstFilledLocale`.
 */

import { SUPPORTED_LOCALES, SUPPORTED_LOCALE_CODES, t } from '../i18n.js';
import { escapeHtml } from '../util/format.js';

export const LOCALE_SHORT_CODES = Object.freeze({
    en: 'EN',
    ko: 'KO',
    ja: 'JA',
    'zh-Hans': 'ZH-S',
    'zh-Hant': 'ZH-T',
    es: 'ES',
    fr: 'FR',
    de: 'DE',
    'pt-BR': 'PT',
    it: 'IT',
});

const CHEVRON_SVG = '<svg class="loc-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function localeShortCode(code) {
    return LOCALE_SHORT_CODES[code] || String(code || 'EN').toUpperCase();
}

export function localeInfo(code) {
    return SUPPORTED_LOCALES.find((l) => l.code === code) || SUPPORTED_LOCALES[0];
}

/**
 * Format `Canonical (Alias1, Alias2)` matching `server/src/utils/localizedNames.js`.
 * @param {string} canonicalName
 * @param {Record<string, any>|null|undefined} localizedNamesOrMeta
 * @param {string} [fieldKey='name']
 * @returns {string}
 */
export function formatClientAliases(canonicalName, localizedNamesOrMeta, fieldKey = 'name') {
    const canonical = String(canonicalName || '').trim();
    if (!isPlainObject(localizedNamesOrMeta)) return canonical;

    const seen = new Set();
    if (canonical) seen.add(canonical.toLowerCase());

    const aliases = [];
    for (const code of SUPPORTED_LOCALE_CODES) {
        const entry = localizedNamesOrMeta[code];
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

// ---------------------------------------------------------------------------
// Persona 10-language accessors (`name`, `fullName`, `roleLabel`, `tagline`)
// ---------------------------------------------------------------------------

export function getPersonaBaseLocale(persona) {
    const base = persona?.localizedMeta?._base;
    return typeof base === 'string' && SUPPORTED_LOCALE_CODES.includes(base) ? base : 'en';
}

export function getPersonaCanonicalField(persona, field) {
    if (!persona) return '';
    if (field === 'fullName') return typeof persona.profile?.fullName === 'string' ? persona.profile.fullName : '';
    return typeof persona[field] === 'string' ? persona[field] : '';
}

export function getPersonaLocalizedField(persona, field, locale) {
    if (!persona || !locale) return '';
    const direct = persona.localizedMeta?.[locale]?.[field];
    if (typeof direct === 'string' && direct.length > 0) return direct;
    const base = getPersonaBaseLocale(persona);
    if (locale === base && (!persona.localizedMeta?.[locale] || persona.localizedMeta[locale][field] === undefined)) {
        return getPersonaCanonicalField(persona, field);
    }
    return '';
}

export function getPersonaFilledLocales(persona, field) {
    return SUPPORTED_LOCALES.filter((l) => getPersonaLocalizedField(persona, field, l.code).trim().length > 0);
}

export function setPersonaLocalizedField(persona, field, locale, rawValue, { fallbackName = 'Untitled' } = {}) {
    if (!persona || !SUPPORTED_LOCALE_CODES.includes(locale)) return;
    if (!isPlainObject(persona.localizedMeta)) persona.localizedMeta = {};
    if (!isPlainObject(persona.profile)) persona.profile = {};

    const meta = persona.localizedMeta;
    const base = getPersonaBaseLocale(persona);
    const prevCanonical = getPersonaCanonicalField(persona, field).trim();

    // Materialize legacy/starter canonical value into `meta[base][field]` before
    // mutating so all 10 language slots behave uniformly.
    if (prevCanonical && (!isPlainObject(meta[base]) || meta[base][field] === undefined)) {
        if (!isPlainObject(meta[base])) meta[base] = {};
        meta[base][field] = prevCanonical;
    }

    const hadAnyAcrossFields = SUPPORTED_LOCALE_CODES.some((code) => {
        const e = meta[code];
        return isPlainObject(e) && Boolean(
            (e.name && e.name.trim()) ||
            (e.fullName && e.fullName.trim()) ||
            (e.roleLabel && e.roleLabel.trim()) ||
            (e.tagline && e.tagline.trim())
        );
    });

    const trimmed = String(rawValue || '').trim();
    if (trimmed) {
        if (!hadAnyAcrossFields) meta._base = locale;
        if (!isPlainObject(meta[locale])) meta[locale] = {};
        meta[locale][field] = trimmed;
    } else if (isPlainObject(meta[locale])) {
        delete meta[locale][field];
        if (Object.keys(meta[locale]).length === 0) delete meta[locale];
    }

    const effectiveBase = getPersonaBaseLocale(persona);
    let derived = (meta[effectiveBase]?.[field] || '').trim()
        || (meta.en?.[field] || '').trim();
    if (!derived) {
        for (const code of SUPPORTED_LOCALE_CODES) {
            const candidate = (meta[code]?.[field] || '').trim();
            if (candidate) {
                derived = candidate;
                break;
            }
        }
    }

    if (field === 'fullName') {
        if (derived) persona.profile.fullName = derived;
        else delete persona.profile.fullName;
    } else if (field === 'name') {
        persona.name = derived || fallbackName;
    } else {
        persona[field] = derived;
    }
}

// ---------------------------------------------------------------------------
// User Profile 10-language accessors (`preferredName`, `fullName`)
// ---------------------------------------------------------------------------

function ensureUserMap(profile, field) {
    if (field === 'fullName') {
        if (!isPlainObject(profile.localizedFullNames)) profile.localizedFullNames = {};
        return profile.localizedFullNames;
    }
    if (!isPlainObject(profile.localizedNames)) profile.localizedNames = {};
    return profile.localizedNames;
}

export function getUserBaseLocale(profile, field = 'preferredName') {
    const map = field === 'fullName' ? profile?.localizedFullNames : profile?.localizedNames;
    const base = map?._base;
    return typeof base === 'string' && SUPPORTED_LOCALE_CODES.includes(base) ? base : 'en';
}

export function getUserCanonicalField(profile, field) {
    if (!profile) return '';
    if (field === 'fullName') return typeof profile.details?.fullName === 'string' ? profile.details.fullName : '';
    return typeof profile.preferredName === 'string' ? profile.preferredName : '';
}

export function getUserLocalizedField(profile, field, locale) {
    if (!profile || !locale) return '';
    const map = field === 'fullName' ? profile.localizedFullNames : profile.localizedNames;
    const direct = map?.[locale];
    if (typeof direct === 'string' && direct.length > 0) return direct;
    const base = getUserBaseLocale(profile, field);
    if (locale === base && (!isPlainObject(map) || map[locale] === undefined)) {
        return getUserCanonicalField(profile, field);
    }
    return '';
}

export function getUserFilledLocales(profile, field) {
    return SUPPORTED_LOCALES.filter((l) => getUserLocalizedField(profile, field, l.code).trim().length > 0);
}

export function setUserLocalizedField(profile, field, locale, rawValue) {
    if (!profile || !SUPPORTED_LOCALE_CODES.includes(locale)) return;
    if (!isPlainObject(profile.details)) profile.details = {};
    const map = ensureUserMap(profile, field);
    const base = getUserBaseLocale(profile, field);
    const prevCanonical = getUserCanonicalField(profile, field).trim();

    if (prevCanonical && map[base] === undefined) {
        map[base] = prevCanonical;
    }

    const hadAny = SUPPORTED_LOCALE_CODES.some((code) => typeof map[code] === 'string' && map[code].trim().length > 0);
    const trimmed = String(rawValue || '').trim();
    if (trimmed) {
        if (!hadAny) map._base = locale;
        map[locale] = trimmed;
    } else {
        delete map[locale];
    }

    const effectiveBase = getUserBaseLocale(profile, field);
    let derived = (typeof map[effectiveBase] === 'string' && map[effectiveBase].trim())
        || (typeof map.en === 'string' && map.en.trim())
        || '';
    if (!derived) {
        for (const code of SUPPORTED_LOCALE_CODES) {
            const candidate = typeof map[code] === 'string' ? map[code].trim() : '';
            if (candidate) {
                derived = candidate;
                break;
            }
        }
    }

    if (field === 'fullName') {
        if (derived) profile.details.fullName = derived;
        else delete profile.details.fullName;
    } else {
        profile.preferredName = derived;
    }
}

// ---------------------------------------------------------------------------
// Shared Inside-Input Pill & Popover Markup
// ---------------------------------------------------------------------------

/**
 * Fixed-dimension inside-input language pill (`min-width: 54px; height: 26px`).
 * Uses native `popovertarget` without `aria-haspopup` or `role="menu"` (compliant
 * with `viewport-aware-dropdowns`).
 */
export function localePillHTML({ activeLocale, filledLocales = [], popoverId, triggerKey }) {
    const info = localeInfo(activeLocale);
    const short = localeShortCode(activeLocale);
    const otherCount = filledLocales.filter((l) => l.code !== activeLocale).length;
    const badge = otherCount > 0 ? `<span class="loc-count">+${otherCount}</span>` : '';
    const isMulti = filledLocales.length > 1 || (filledLocales.length === 1 && filledLocales[0].code === activeLocale && activeLocale !== 'en');
    const title = t(
        'localeSwitcher.switchBtnTitle',
        { language: info.autonym },
        `${info.autonym} — click to switch language`,
    );
    return `<button type="button" class="loc-btn${isMulti ? ' is-multi' : ''}" popovertarget="${escapeHtml(popoverId)}" data-loc-trigger="${escapeHtml(triggerKey)}" data-pop-id="${escapeHtml(popoverId)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"><span>${escapeHtml(short)}</span>${badge}${CHEVRON_SVG}</button>`;
}

/**
 * Build the 10-language popover option list (`Language` heading + 10 locales).
 */
export function localePopoverHTML({ activeLocale, filledLocales = [], baseLocale = 'en', getPreview }) {
    const heading = escapeHtml(t('persona.identity.localizedLocaleLabel', {}, 'Language'));
    const primaryLabel = escapeHtml(t('localeSwitcher.primaryBadge', {}, 'Primary'));
    const showPrimaryBadge = filledLocales.length > 1;

    const rows = SUPPORTED_LOCALES.map((loc) => {
        const preview = String(getPreview ? (getPreview(loc.code) || '') : '').trim();
        const isActive = loc.code === activeLocale;
        const isPrimary = showPrimaryBadge && loc.code === baseLocale && Boolean(preview);
        const cls = `loc-opt${isActive ? ' active' : ''}${preview ? ' filled' : ''}`;
        return `
            <button type="button" class="${cls}" data-pick-loc="${escapeHtml(loc.code)}">
                <span class="loc-opt-left">
                    <span class="loc-opt-dot" aria-hidden="true"></span>
                    <span>${escapeHtml(loc.autonym)}</span>
                </span>
                <span class="loc-opt-right">
                    ${isPrimary ? `<span class="loc-primary-tag">${primaryLabel}</span>` : ''}
                    ${preview ? `<span class="loc-opt-preview">${escapeHtml(preview)}</span>` : ''}
                </span>
            </button>`;
    }).join('');

    return `<div class="loc-pop-head"><span>${heading}</span></div>${rows}`;
}
