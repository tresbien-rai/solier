/**
 * Client-side internationalization (i18n) runtime (I18N-02).
 *
 * Pure leaf ES module (imports nothing else; safe to import in Node tests where
 * `document`, `localStorage`, and `navigator` may be absent). Manages:
 * - Supported locale registry & browser language auto-detection (D1/D2)
 * - Static JSON catalog loading (`locales/<lang>.json`) with English fallback
 * - `t(key, params)` interpolation & `tp(keyBase, count, params)` Intl.PluralRules
 * - Declarative `[data-i18n*]` DOM updates & language selector rendering
 * - Dynamic `<html lang>` + lazy CJK webfont `<link>` loading (D5)
 * - Locale-aware `Intl` formatters for numbers, dates, times, and relative time
 */

export const SUPPORTED_LOCALES = Object.freeze([
    { code: 'en', autonym: 'English' },
    { code: 'ko', autonym: '한국어' },
    { code: 'ja', autonym: '日本語' },
    { code: 'zh-Hans', autonym: '简体中文' },
    { code: 'zh-Hant', autonym: '繁體中文' },
    { code: 'es', autonym: 'Español' },
    { code: 'fr', autonym: 'Français' },
    { code: 'de', autonym: 'Deutsch' },
    { code: 'pt-BR', autonym: 'Português (Brasil)' },
    { code: 'it', autonym: 'Italiano' },
]);

export const SUPPORTED_LOCALE_CODES = Object.freeze(SUPPORTED_LOCALES.map((l) => l.code));

export const LANGUAGE_STORAGE_KEY = 'solier_ui_language';
export const LOGIN_LANGUAGE_CHOSEN_KEY = 'solier_login_lang_chosen';

/**
 * Locales that currently ship a static `/locales/<code>.json` file.
 * Populated incrementally in I18N-04 (ko/ja) and I18N-05 (Wave 2) so
 * switching to a not-yet-translated locale never fires a 404 fetch.
 */
export const BUNDLED_LOCALE_FILES = new Set(['en', 'ko', 'ja']);

export const CJK_FONT_STYLESHEETS = Object.freeze({
    ko: 'https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;600;700&family=Noto+Serif+KR:wght@400;500;600&display=swap',
    ja: 'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;600;700&family=Noto+Serif+JP:wght@400;500;600&display=swap',
    'zh-Hans': 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500;600;700&family=Noto+Serif+SC:wght@400;500;600&display=swap',
    'zh-Hant': 'https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;500;600;700&family=Noto+Serif+TC:wght@400;500;600&display=swap',
});

const CJK_LINK_ID = 'solierCjkFont';

const BUILTIN_FALLBACKS = Object.freeze({
    'language.auto': 'Auto (browser)',
    'language.autoWithDetected': 'Auto ({language})',
    'login.languageLabel': 'Language',
    'settings.language.heading': 'Language',
    'settings.language.scopeSynced': 'Synced',
    'settings.language.label': 'Interface language',
    'settings.language.desc': 'Choose the display language for menus, labels, and tooltips. AI replies follow whatever language you write in.',
    'settings.language.saved': 'Language updated',
    'time.justNow': 'Just now',
    'time.sentIn': 'sent in {timeZone}',
    'common.turn.one': '{count} turn',
    'common.turn.other': '{count} turns',
});

const LOCALE_BY_LOWER = new Map(SUPPORTED_LOCALE_CODES.map((c) => [c.toLowerCase(), c]));
const catalogs = new Map();
const pendingLoads = new Map();
const listeners = new Set();

let currentPref = 'auto';
let currentLocale = 'en';

/**
 * Normalize a saved or requested preference value into `'auto'`, a supported
 * canonical BCP-47 tag, or `null` if invalid.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizeLocalePref(raw) {
    if (raw === null || raw === undefined || raw === '' || raw === 'auto') {
        return 'auto';
    }
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/_/g, '-').toLowerCase();
    if (!cleaned || cleaned === 'auto') return 'auto';
    return LOCALE_BY_LOWER.get(cleaned) || null;
}

/**
 * Match the browser's preferred language list to one of the 10 supported
 * locales, falling back to `'en'`.
 * @param {readonly string[]|null} [languages]
 * @returns {string}
 */
export function detectBrowserLocale(languages) {
    let candidates = languages;
    if (candidates === undefined && typeof navigator !== 'undefined') {
        candidates = (Array.isArray(navigator.languages) && navigator.languages.length > 0)
            ? navigator.languages
            : (navigator.language ? [navigator.language] : []);
    }
    if (!Array.isArray(candidates)) return 'en';

    for (const raw of candidates) {
        if (typeof raw !== 'string') continue;
        const tag = raw.trim().replace(/_/g, '-').toLowerCase();
        if (!tag) continue;

        const exact = LOCALE_BY_LOWER.get(tag);
        if (exact) return exact;

        if (tag === 'zh' || tag.startsWith('zh-')) {
            if (tag.includes('-hans')) return 'zh-Hans';
            if (tag.includes('-hant') || tag.includes('-tw') || tag.includes('-hk') || tag.includes('-mo')) {
                return 'zh-Hant';
            }
            return 'zh-Hans';
        }

        const base = tag.split('-')[0];
        if (base === 'pt') return 'pt-BR';
        const baseMatch = LOCALE_BY_LOWER.get(base);
        if (baseMatch) return baseMatch;
    }

    return 'en';
}

/**
 * Resolve a preference (`'auto'`, `null`, or supported code) into a concrete
 * supported locale tag.
 * @param {unknown} pref
 * @param {readonly string[]} [browserLanguages]
 * @returns {string}
 */
export function resolveLocale(pref, browserLanguages) {
    const normalized = normalizeLocalePref(pref);
    if (normalized && normalized !== 'auto') return normalized;
    return detectBrowserLocale(browserLanguages);
}

/**
 * Human-readable native autonym for a locale code (e.g. `ko` -> `'한국어'`).
 * @param {string} code
 * @returns {string}
 */
export function getLocaleName(code) {
    const found = SUPPORTED_LOCALES.find((l) => l.code === code);
    return found ? found.autonym : String(code || 'English');
}

/** Read fast-boot language preference from localStorage safely. */
export function readCachedLanguagePref() {
    if (typeof localStorage === 'undefined') return 'auto';
    try {
        const raw = localStorage.getItem(LANGUAGE_STORAGE_KEY);
        return normalizeLocalePref(raw) || 'auto';
    } catch {
        return 'auto';
    }
}

/** Persist fast-boot language preference to localStorage safely. */
export function writeCachedLanguagePref(pref) {
    if (typeof localStorage === 'undefined') return;
    const normalized = normalizeLocalePref(pref) || 'auto';
    try {
        if (normalized === 'auto') {
            localStorage.removeItem(LANGUAGE_STORAGE_KEY);
        } else {
            localStorage.setItem(LANGUAGE_STORAGE_KEY, normalized);
        }
    } catch {
        // Storage blocked in private browsing or extension sandbox.
    }
}

/** Register an in-memory translation dictionary (used by tests & loader). */
export function registerCatalog(code, dict) {
    if (!code || !dict || typeof dict !== 'object') return;
    catalogs.set(code, { ...dict });
}

/** Clear registered catalogs (intended for test isolation). */
export function clearCatalogs() {
    catalogs.clear();
    pendingLoads.clear();
}

/**
 * Load and cache `/locales/<code>.json` if bundled and running in a browser
 * with `fetch`. Returns `{}` cleanly when unavailable.
 * @param {string} code
 * @returns {Promise<Record<string, string>>}
 */
export async function loadLocaleCatalog(code) {
    if (!code) return {};
    if (catalogs.has(code)) return catalogs.get(code);
    if (!BUNDLED_LOCALE_FILES.has(code) || typeof fetch !== 'function') {
        const empty = {};
        catalogs.set(code, empty);
        return empty;
    }
    if (pendingLoads.has(code)) return pendingLoads.get(code);

    const promise = (async () => {
        try {
            const res = await fetch(`/locales/${encodeURIComponent(code)}.json`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const ct = res.headers?.get?.('content-type') || '';
            if (ct && !ct.toLowerCase().includes('json')) {
                throw new Error(`Unexpected content-type: ${ct}`);
            }
            const parsed = await res.json();
            const dict = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
            catalogs.set(code, dict);
            return dict;
        } catch (err) {
            if (typeof console !== 'undefined' && console.warn) {
                console.warn(`Could not load locale catalog "${code}":`, err);
            }
            const empty = {};
            catalogs.set(code, empty);
            return empty;
        } finally {
            pendingLoads.delete(code);
        }
    })();

    pendingLoads.set(code, promise);
    return promise;
}

/**
 * Sync `<html lang>`, `data-locale`, and the lazy CJK webfont `<link>` when a
 * DOM is present. Safe to run synchronously at boot before async fetches finish.
 * @param {string} locale
 */
export function syncDocumentLocale(locale) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const resolved = normalizeLocalePref(locale);
    const active = (resolved && resolved !== 'auto') ? resolved : 'en';
    document.documentElement.lang = active;
    document.documentElement.dataset.locale = active;

    if (!document.head) return;
    const href = CJK_FONT_STYLESHEETS[active] || null;
    const existing = document.getElementById(CJK_LINK_ID);
    if (href) {
        if (existing) {
            if (existing.getAttribute('href') !== href) existing.setAttribute('href', href);
        } else {
            const link = document.createElement('link');
            link.id = CJK_LINK_ID;
            link.rel = 'stylesheet';
            link.href = href;
            document.head.appendChild(link);
        }
    } else if (existing) {
        existing.remove();
    }
}

export function getLocale() {
    return currentLocale;
}

export function getLanguagePref() {
    return currentPref;
}

/**
 * Subscribe to locale changes (`fn({ pref, locale })`).
 * @param {(info: { pref: string, locale: string }) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onLocaleChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/**
 * Initialize i18n at boot: apply `<html lang>` + lazy CJK webfont synchronously
 * from the cached preference, then load `en` + active locale catalog and apply
 * static `[data-i18n*]` attributes.
 * @param {{ pref?: string, browserLanguages?: readonly string[] }} [opts]
 */
export async function initI18n({ pref, browserLanguages } = {}) {
    const initialPref = normalizeLocalePref(pref) || readCachedLanguagePref();
    currentPref = initialPref;
    currentLocale = resolveLocale(initialPref, browserLanguages);
    syncDocumentLocale(currentLocale);

    await Promise.all([
        loadLocaleCatalog('en'),
        currentLocale !== 'en' ? loadLocaleCatalog(currentLocale) : Promise.resolve(),
    ]);

    applyTranslations();
    return { pref: currentPref, locale: currentLocale };
}

/**
 * Switch the active UI language preference (`'auto'` or a supported BCP-47 code).
 * Persists to the fast-boot `localStorage` cache (unless `cache: false`), loads
 * catalogs if needed, updates `<html lang>` + CJK webfonts + static DOM, and
 * notifies subscribers when `notify` is true and state changed.
 */
export async function setLocale(pref, { cache = true, notify = true, browserLanguages } = {}) {
    const prevPref = currentPref;
    const prevLocale = currentLocale;
    const nextPref = normalizeLocalePref(pref) || 'auto';
    const nextLocale = resolveLocale(nextPref, browserLanguages);

    currentPref = nextPref;
    currentLocale = nextLocale;
    if (cache) writeCachedLanguagePref(nextPref);
    syncDocumentLocale(nextLocale);

    await Promise.all([
        loadLocaleCatalog('en'),
        nextLocale !== 'en' ? loadLocaleCatalog(nextLocale) : Promise.resolve(),
    ]);

    applyTranslations();

    if (notify && (nextPref !== prevPref || nextLocale !== prevLocale)) {
        const snapshot = { pref: currentPref, locale: currentLocale };
        for (const fn of [...listeners]) {
            try {
                fn(snapshot);
            } catch (err) {
                if (typeof console !== 'undefined' && console.error) {
                    console.error('Locale change listener failed:', err);
                }
            }
        }
    }

    return { pref: currentPref, locale: currentLocale };
}

function interpolate(template, params) {
    if (!params || typeof params !== 'object') return template;
    return String(template).replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null
            ? String(params[name])
            : match
    ));
}

function lookupRaw(key, locale = currentLocale) {
    const activeDict = catalogs.get(locale);
    if (activeDict && typeof activeDict[key] === 'string' && activeDict[key] !== '') {
        return activeDict[key];
    }
    const enDict = catalogs.get('en');
    if (enDict && typeof enDict[key] === 'string' && enDict[key] !== '') {
        return enDict[key];
    }
    if (typeof BUILTIN_FALLBACKS[key] === 'string') {
        return BUILTIN_FALLBACKS[key];
    }
    return null;
}

/**
 * Translate `key` with optional `{var}` interpolation.
 * Always returns a string (falls back through target locale -> `en` -> built-in
 * fallbacks -> explicit `fallback` -> `key`).
 */
export function t(key, params = {}, fallback = undefined, locale = currentLocale) {
    if (!key || typeof key !== 'string') return '';
    const targetLocale = locale === currentLocale
        ? currentLocale
        : (normalizeLocalePref(locale) || detectBrowserLocale([locale]));
    const resolvedLocale = targetLocale === 'auto' ? currentLocale : targetLocale;
    const template = lookupRaw(key, resolvedLocale);
    const chosen = template !== null ? template : (fallback !== undefined ? String(fallback) : key);
    return interpolate(chosen, params);
}

/**
 * Translate a count-sensitive key (`<keyBase>.zero|.one|.two|.few|.many|.other`)
 * using `Intl.PluralRules` for the active locale. Optional `fallbacks`
 * (`{ zero?, one?, other }` or string) supplies inline English defaults when
 * no catalog is loaded (e.g. headless Node unit tests).
 */
export function tp(keyBase, count, params = {}, fallbacks = null) {
    const n = Number(count);
    let rule = 'other';
    try {
        rule = new Intl.PluralRules(currentLocale).select(Number.isFinite(n) ? n : 0);
    } catch {
        rule = n === 1 ? 'one' : 'other';
    }

    const candidates = n === 0
        ? [`${keyBase}.zero`, `${keyBase}.${rule}`, `${keyBase}.other`]
        : [`${keyBase}.${rule}`, `${keyBase}.other`];

    let template = null;
    const activeDict = catalogs.get(currentLocale);
    for (const k of candidates) {
        if (activeDict && typeof activeDict[k] === 'string' && activeDict[k] !== '') {
            template = activeDict[k];
            break;
        }
    }
    if (template === null) {
        for (const k of candidates) {
            const raw = lookupRaw(k, 'en');
            if (raw !== null) {
                template = raw;
                break;
            }
        }
    }
    if (template === null && fallbacks != null) {
        if (typeof fallbacks === 'string') {
            template = fallbacks;
        } else if (typeof fallbacks === 'object') {
            if (n === 0 && typeof fallbacks.zero === 'string' && fallbacks.zero !== '') {
                template = fallbacks.zero;
            } else if (typeof fallbacks[rule] === 'string' && fallbacks[rule] !== '') {
                template = fallbacks[rule];
            } else if (typeof fallbacks.other === 'string' && fallbacks.other !== '') {
                template = fallbacks.other;
            }
        }
    }

    const merged = { count: formatLocaleNumber(Number.isFinite(n) ? n : count), ...params };
    return interpolate(template !== null ? template : keyBase, merged);
}

/**
 * Safely render a localized template containing `{token}` placeholders into `el`
 * without `innerHTML`, invoking `tokenBuilders[token]()` (or using a Node/text
 * value directly) for each inline token so translators can reorder clauses.
 */
export function renderInlineTemplate(el, template, tokenBuilders = {}) {
    if (!el) return;
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    el.textContent = '';
    const parts = String(template ?? '').split(/(\{\w+\})/g);
    for (const part of parts) {
        if (!part) continue;
        const match = /^\{(\w+)\}$/.exec(part);
        if (match && tokenBuilders && Object.prototype.hasOwnProperty.call(tokenBuilders, match[1])) {
            const val = tokenBuilders[match[1]];
            const built = typeof val === 'function' ? val() : val;
            if (built !== null && built !== undefined) {
                if (typeof built === 'object') {
                    el.appendChild(built);
                } else if (doc && typeof doc.createTextNode === 'function') {
                    el.appendChild(doc.createTextNode(String(built)));
                } else if (typeof el.append === 'function') {
                    el.append(String(built));
                } else {
                    el.textContent += String(built);
                }
                continue;
            }
        }
        if (doc && typeof doc.createTextNode === 'function') {
            el.appendChild(doc.createTextNode(part));
        } else if (typeof el.append === 'function') {
            el.append(part);
        } else {
            el.textContent += part;
        }
    }
}

function parseTagPairs(spec) {
    if (!spec || typeof spec !== 'string') return [];
    const pairs = [];
    for (const item of spec.split(',')) {
        const idx = item.indexOf(':');
        if (idx <= 0) continue;
        const name = item.slice(0, idx).trim();
        const val = item.slice(idx + 1).trim();
        if (name) pairs.push([name, val]);
    }
    return pairs;
}

/**
 * Apply declarative translations to `root`:
 * - `[data-i18n]` -> `textContent` (or `renderInlineTemplate` with safe inline
 *   tags via `data-i18n-code`, `data-i18n-strong-key`, `data-i18n-em`)
 * - `[data-i18n-placeholder]` -> `placeholder` attribute
 * - `[data-i18n-title]` -> `title` attribute
 * - `[data-i18n-aria-label]` -> `aria-label` attribute
 * - `[data-i18n-alt]` -> `alt` attribute
 */
export function applyTranslations(root) {
    const target = root || (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.querySelectorAll !== 'function') return;

    const makeInlineTag = (el, tagName, text) => {
        const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
        if (!doc || typeof doc.createElement !== 'function') return text;
        const node = doc.createElement(tagName);
        node.textContent = text;
        return node;
    };

    target.querySelectorAll('[data-i18n]').forEach((el) => {
        const key = el.getAttribute('data-i18n');
        const raw = lookupRaw(key);
        if (raw === null) return;
        const codeSpec = el.getAttribute('data-i18n-code');
        const strongSpec = el.getAttribute('data-i18n-strong-key');
        const emSpec = el.getAttribute('data-i18n-em');
        if (codeSpec || strongSpec || emSpec) {
            const builders = {};
            for (const [name, literal] of parseTagPairs(codeSpec)) {
                builders[name] = () => makeInlineTag(el, 'code', literal);
            }
            for (const [name, targetKey] of parseTagPairs(strongSpec)) {
                builders[name] = () => makeInlineTag(el, 'strong', t(targetKey, {}, targetKey));
            }
            for (const [name, literal] of parseTagPairs(emSpec)) {
                builders[name] = () => makeInlineTag(el, 'em', literal);
            }
            renderInlineTemplate(el, raw, builders);
        } else {
            el.textContent = raw;
        }
    });
    target.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
        const key = el.getAttribute('data-i18n-placeholder');
        const raw = lookupRaw(key);
        if (raw !== null) el.setAttribute('placeholder', raw);
    });
    target.querySelectorAll('[data-i18n-title]').forEach((el) => {
        const key = el.getAttribute('data-i18n-title');
        const raw = lookupRaw(key);
        if (raw !== null) el.setAttribute('title', raw);
    });
    target.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
        const key = el.getAttribute('data-i18n-aria-label');
        const raw = lookupRaw(key);
        if (raw !== null) el.setAttribute('aria-label', raw);
    });
    target.querySelectorAll('[data-i18n-alt]').forEach((el) => {
        const key = el.getAttribute('data-i18n-alt');
        const raw = lookupRaw(key);
        if (raw !== null) el.setAttribute('alt', raw);
    });
}

/**
 * Populate a `<select>` element with `'auto'` (`Auto (<detected>)`) followed by
 * all 10 supported languages in their native autonyms.
 * @param {HTMLSelectElement|null} selectEl
 * @param {string} [selectedPref]
 */
export function populateLanguageSelect(selectEl, selectedPref = currentPref) {
    if (!selectEl || typeof document === 'undefined') return;
    const pref = normalizeLocalePref(selectedPref) || 'auto';
    const detected = detectBrowserLocale();
    const detectedName = getLocaleName(detected);

    selectEl.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = t('language.autoWithDetected', { language: detectedName }, 'Auto ({language})');
    selectEl.appendChild(autoOpt);

    for (const loc of SUPPORTED_LOCALES) {
        const opt = document.createElement('option');
        opt.value = loc.code;
        opt.textContent = loc.autonym;
        selectEl.appendChild(opt);
    }

    selectEl.value = pref;
}

// ===== Locale-aware Intl formatters =====

export function formatLocaleNumber(value, options = {}, locale = currentLocale) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value ?? '');
    try {
        return new Intl.NumberFormat(locale, options).format(n);
    } catch {
        return String(n);
    }
}

export function formatCompactNumber(value, locale = currentLocale) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    if (Math.abs(n) < 1000) return formatLocaleNumber(n, {}, locale);
    try {
        return new Intl.NumberFormat(locale, {
            notation: 'compact',
            maximumFractionDigits: 1,
        }).format(n);
    } catch {
        return `${(n / 1000).toFixed(1)}k`;
    }
}

export function formatDate(value, options = { dateStyle: 'medium' }, locale = currentLocale) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    try {
        return new Intl.DateTimeFormat(locale, options).format(d);
    } catch {
        return d.toLocaleDateString();
    }
}

export function formatTime(value, options = { hour: 'numeric', minute: '2-digit' }, locale = currentLocale) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    try {
        return new Intl.DateTimeFormat(locale, options).format(d);
    } catch {
        return d.toLocaleTimeString();
    }
}

export function formatDateTime(value, options = { dateStyle: 'medium', timeStyle: 'short' }, locale = currentLocale) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    try {
        return new Intl.DateTimeFormat(locale, options).format(d);
    } catch {
        return d.toLocaleString();
    }
}

/**
 * Format a past epoch timestamp as localized compact relative time (`Just now`,
 * `5m ago` / `5분 전` / `5 分前`, or localized short date past 7 days).
 * @param {number|null|undefined} timestampMs
 * @param {{ nowMs?: number, locale?: string }} [opts]
 * @returns {string}
 */
export function formatRelativeTime(timestampMs, { nowMs = Date.now(), locale = currentLocale } = {}) {
    if (!timestampMs) return '';
    const ts = Number(timestampMs);
    if (!Number.isFinite(ts) || ts <= 0) return '';

    const diffMs = Math.max(0, Number(nowMs) - ts);
    const minutes = Math.floor(diffMs / 60000);
    const hours = Math.floor(diffMs / 3600000);
    const days = Math.floor(diffMs / 86400000);

    const activeDict = catalogs.get(locale);
    const hasCustomJustNow = locale === 'en' || (activeDict && typeof activeDict['time.justNow'] === 'string' && activeDict['time.justNow'] !== '');

    if (minutes < 1) {
        if (hasCustomJustNow) return lookupRaw('time.justNow', locale) || 'Just now';
        try {
            return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }).format(0, 'second');
        } catch {
            return lookupRaw('time.justNow', locale) || 'Just now';
        }
    }

    try {
        const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
        if (minutes < 60) return rtf.format(-minutes, 'minute');
        if (hours < 24) return rtf.format(-hours, 'hour');
        if (days < 7) return rtf.format(-days, 'day');
    } catch {
        if (minutes < 60) return `${minutes}m ago`;
        if (hours < 24) return `${hours}h ago`;
        if (days < 7) return `${days}d ago`;
    }

    return formatDate(ts, undefined, locale);
}
