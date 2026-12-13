/**
 * Client-side i18n Engine, Locale Parity & Formatters Test (I18N-02)
 *
 * Covers `js/i18n.js`, `locales/*.json` parity, `js/util/format.js`,
 * `js/util/time.js`, and `js/model-layer.js#formatNumber`.
 *
 * Run with: node tests/i18n.test.js
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    SUPPORTED_LOCALES,
    SUPPORTED_LOCALE_CODES,
    CJK_FONT_STYLESHEETS,
    normalizeLocalePref,
    detectBrowserLocale,
    resolveLocale,
    registerCatalog,
    clearCatalogs,
    setLocale,
    getLocale,
    getLanguagePref,
    onLocaleChange,
    t,
    tp,
    applyTranslations,
    populateLanguageSelect,
    formatLocaleNumber,
    formatCompactNumber,
    formatRelativeTime,
} from '../js/i18n.js';
import { formatTimeAgo } from '../js/util/format.js';
import { formatMessageTimeDisplay } from '../js/util/time.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(__dirname, '../locales');

let failures = 0;
async function check(label, fn) {
    try {
        await fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

function extractPlaceholders(str) {
    const vars = new Set();
    const re = /\{(\w+)\}/g;
    let m;
    while ((m = re.exec(String(str))) !== null) {
        vars.add(m[1]);
    }
    return [...vars].sort();
}

function validateCatalogParity(baseCatalog, candidateCatalog, localeLabel = 'candidate') {
    if (!candidateCatalog || typeof candidateCatalog !== 'object' || Array.isArray(candidateCatalog)) {
        throw new Error(`${localeLabel}: catalog must be a JSON object`);
    }
    const baseKeys = Object.keys(baseCatalog);
    const candKeys = new Set(Object.keys(candidateCatalog));

    const missing = baseKeys.filter((k) => !candKeys.has(k));
    if (missing.length > 0) {
        throw new Error(`${localeLabel}: missing keys: ${missing.join(', ')}`);
    }

    const baseKeySet = new Set(baseKeys);
    const orphan = [...candKeys].filter((k) => !baseKeySet.has(k));
    if (orphan.length > 0) {
        throw new Error(`${localeLabel}: orphan keys not in en.json: ${orphan.join(', ')}`);
    }

    for (const k of baseKeys) {
        const val = candidateCatalog[k];
        if (typeof val !== 'string' || val.trim() === '') {
            throw new Error(`${localeLabel}: key "${k}" must be a non-empty string`);
        }
        const expectedVars = extractPlaceholders(baseCatalog[k]);
        const actualVars = extractPlaceholders(val);
        if (JSON.stringify(expectedVars) !== JSON.stringify(actualVars)) {
            throw new Error(
                `${localeLabel}: placeholder mismatch for "${k}" (expected [${expectedVars.join(', ')}], got [${actualVars.join(', ')}])`
            );
        }
    }
}

console.log('I18N-02 unit & catalog tests:');

await check('SUPPORTED_LOCALES exposes all 10 initial LTR locales', () => {
    assert.deepEqual(
        SUPPORTED_LOCALE_CODES,
        ['en', 'ko', 'ja', 'zh-Hans', 'zh-Hant', 'es', 'fr', 'de', 'pt-BR', 'it']
    );
    assert.equal(SUPPORTED_LOCALES.length, 10);
});

await check('locales/en.json and all bundled locales/*.json pass schema & parity', () => {
    const enPath = path.join(LOCALES_DIR, 'en.json');
    assert.ok(fs.existsSync(enPath), 'locales/en.json must exist');
    const enCatalog = JSON.parse(fs.readFileSync(enPath, 'utf8'));
    assert.ok(Object.keys(enCatalog).length >= 10, 'en.json must contain starter keys');

    for (const [k, v] of Object.entries(enCatalog)) {
        assert.equal(typeof v, 'string', `en.json "${k}" must be string`);
        assert.notEqual(v.trim(), '', `en.json "${k}" must be non-empty`);
    }

    const files = fs.readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.json'));
    assert.ok(files.includes('en.json'));
    for (const file of files) {
        const code = file.replace(/\.json$/i, '');
        assert.ok(SUPPORTED_LOCALE_CODES.includes(code), `Unexpected locale file: ${file}`);
        const parsed = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8'));
        validateCatalogParity(enCatalog, parsed, file);
    }

    // Also verify parity detector catches missing keys, orphan keys, and placeholder drift
    assert.throws(() => validateCatalogParity(enCatalog, {}, 'empty'), /missing keys/);
    assert.throws(
        () => validateCatalogParity(enCatalog, { ...enCatalog, extraKey: 'x' }, 'extra'),
        /orphan keys/
    );
    assert.throws(
        () => validateCatalogParity(enCatalog, { ...enCatalog, 'time.sentIn': 'sent in {tz}' }, 'vars'),
        /placeholder mismatch/
    );
});

await check('normalizeLocalePref canonicalizes valid codes and rejects unknown tags', () => {
    assert.equal(normalizeLocalePref(null), 'auto');
    assert.equal(normalizeLocalePref(undefined), 'auto');
    assert.equal(normalizeLocalePref(''), 'auto');
    assert.equal(normalizeLocalePref('auto'), 'auto');
    assert.equal(normalizeLocalePref('KO'), 'ko');
    assert.equal(normalizeLocalePref('zh_hans'), 'zh-Hans');
    assert.equal(normalizeLocalePref('ZH-HANT'), 'zh-Hant');
    assert.equal(normalizeLocalePref('pt_br'), 'pt-BR');
    assert.equal(normalizeLocalePref('ar'), null);
    assert.equal(normalizeLocalePref('invalid'), null);
    assert.equal(normalizeLocalePref(42), null);
});

await check('detectBrowserLocale and resolveLocale match regions cleanly', () => {
    assert.equal(detectBrowserLocale(['ko-KR', 'en-US']), 'ko');
    assert.equal(detectBrowserLocale(['ja']), 'ja');
    assert.equal(detectBrowserLocale(['zh-CN']), 'zh-Hans');
    assert.equal(detectBrowserLocale(['zh-SG']), 'zh-Hans');
    assert.equal(detectBrowserLocale(['zh-Hans-TW']), 'zh-Hans');
    assert.equal(detectBrowserLocale(['zh-TW']), 'zh-Hant');
    assert.equal(detectBrowserLocale(['zh-HK']), 'zh-Hant');
    assert.equal(detectBrowserLocale(['zh-Hant']), 'zh-Hant');
    assert.equal(detectBrowserLocale(['pt-PT']), 'pt-BR');
    assert.equal(detectBrowserLocale(['es-419']), 'es');
    assert.equal(detectBrowserLocale(['sv-SE', 'nb']), 'en');
    assert.equal(resolveLocale('auto', ['ja-JP']), 'ja');
    assert.equal(resolveLocale('de', ['ko-KR']), 'de');
});

await check('t() resolves active catalog -> en catalog -> builtin -> explicit fallback -> key', async () => {
    clearCatalogs();
    const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    registerCatalog('en', enCatalog);
    registerCatalog('ko', {
        'settings.language.heading': '언어',
        'time.sentIn': '{timeZone}에서 전송됨',
    });

    await setLocale('ko', { cache: false, notify: false });
    assert.equal(getLocale(), 'ko');
    assert.equal(getLanguagePref(), 'ko');
    assert.equal(t('settings.language.heading'), '언어');
    assert.equal(t('time.sentIn', { timeZone: 'Asia/Seoul' }), 'Asia/Seoul에서 전송됨');
    // Un-translated key falls back cleanly to English catalog
    assert.equal(t('settings.language.scopeSynced'), 'Synced');
    // Missing key falls back to explicit fallback or key
    assert.equal(t('nonexistent.key', {}, 'Fallback text'), 'Fallback text');
    assert.equal(t('nonexistent.key'), 'nonexistent.key');
});

await check('tp() selects Intl.PluralRules form per locale', async () => {
    clearCatalogs();
    registerCatalog('en', {
        'items.one': '{count} item',
        'items.other': '{count} items',
    });
    registerCatalog('fr', {
        'items.one': '{count} élément',
        'items.other': '{count} éléments',
    });
    registerCatalog('ko', {
        'items.one': 'UNUSED',
        'items.other': '{count}개 항목',
    });

    await setLocale('en', { cache: false, notify: false });
    assert.equal(tp('items', 0, { count: 0 }), '0 items');
    assert.equal(tp('items', 1, { count: 1 }), '1 item');
    assert.equal(tp('items', 5, { count: 5 }), '5 items');

    // French treats 0 as 'one'
    await setLocale('fr', { cache: false, notify: false });
    assert.equal(tp('items', 0, { count: 0 }), '0 élément');
    assert.equal(tp('items', 2, { count: 2 }), '2 éléments');

    // Korean only has 'other'
    await setLocale('ko', { cache: false, notify: false });
    assert.equal(tp('items', 1, { count: 1 }), '1개 항목');
});

await check('onLocaleChange notifies on effective change and respects unsub', async () => {
    clearCatalogs();
    registerCatalog('en', {});
    await setLocale('en', { cache: false, notify: false });

    const seen = [];
    const unsub = onLocaleChange((snap) => seen.push(snap));
    await setLocale('ja', { cache: false });
    await setLocale('ja', { cache: false }); // no-op should not emit duplicate
    unsub();
    await setLocale('es', { cache: false });

    assert.deepEqual(seen, [{ pref: 'ja', locale: 'ja' }]);
});

await check('formatters honor active locale and re-exports match', async () => {
    clearCatalogs();
    const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    registerCatalog('en', enCatalog);
    registerCatalog('ko', {
        'time.justNow': '방금',
        'time.sentIn': '{timeZone}에서 보냄',
    });

    const now = 1765300000000;
    await setLocale('en', { cache: false, notify: false });
    assert.equal(formatRelativeTime(now - 10_000, { nowMs: now }), 'Just now');
    assert.equal(formatTimeAgo(now - 10_000, { nowMs: now }), 'Just now');
    assert.ok(formatRelativeTime(now - 5 * 60_000, { nowMs: now }).includes('5'));
    assert.equal(formatCompactNumber(950), formatLocaleNumber(950));
    assert.ok(formatCompactNumber(1500).length > 0);
    // Verify model-layer.js formatNumber re-exports compact localized formatting
    const modelLayerSrc = fs.readFileSync(path.resolve(__dirname, '../js/model-layer.js'), 'utf8');
    assert.ok(
        modelLayerSrc.includes('return formatCompactNumber(num);'),
        'js/model-layer.js formatNumber should delegate to formatCompactNumber'
    );

    await setLocale('ko', { cache: false, notify: false });
    assert.equal(formatRelativeTime(now - 10_000, { nowMs: now }), '방금');
    const koSent = formatMessageTimeDisplay(
        Date.UTC(2026, 11, 9, 17, 38),
        { nowMs: Date.UTC(2026, 11, 10, 12, 0), messageTimeZone: 'Asia/Seoul', viewerTimeZone: 'America/New_York' }
    );
    assert.ok(koSent && koSent.full.includes('Asia/Seoul에서 보냄'), `expected localized sentIn, got "${koSent?.full}"`);

    // Explicit locale option still overrides active UI locale (preserves caller contracts)
    const explicitEn = formatMessageTimeDisplay(
        Date.UTC(2026, 11, 9, 17, 38),
        { nowMs: Date.UTC(2026, 11, 10, 12, 0), messageTimeZone: 'Asia/Tokyo', viewerTimeZone: 'America/New_York', locale: 'en-US' }
    );
    assert.ok(explicitEn && explicitEn.full.includes('sent in Asia/Tokyo'), `expected explicit en-US override, got "${explicitEn?.full}"`);
});

await check('DOM helpers sync <html lang>, CJK font <link>, select options, and [data-i18n*]', async () => {
    const headChildren = [];
    const makeEl = (initialAttrs = {}) => {
        const map = new Map(Object.entries(initialAttrs));
        return {
            textContent: '',
            getAttribute(k) { return map.has(k) ? map.get(k) : null; },
            setAttribute(k, v) { map.set(k, v); },
        };
    };
    const textEl = makeEl({ 'data-i18n': 'login.languageLabel' });
    const attrEl = makeEl({
        'data-i18n-aria-label': 'settings.language.heading',
        'data-i18n-title': 'settings.language.label',
        'data-i18n-placeholder': 'settings.language.scopeSynced',
    });
    const fakeDocument = {
        documentElement: {
            lang: 'en',
            dataset: {},
        },
        head: {
            appendChild(node) { headChildren.push(node); },
        },
        getElementById(id) {
            return headChildren.find((n) => n.id === id) || null;
        },
        createElement(tag) {
            if (tag === 'link') {
                const attrs = new Map();
                return {
                    tag,
                    id: '',
                    rel: '',
                    get href() { return attrs.get('href') || ''; },
                    set href(v) { attrs.set('href', v); },
                    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
                    setAttribute(k, v) { attrs.set(k, v); },
                    remove() {
                        const i = headChildren.indexOf(this);
                        if (i >= 0) headChildren.splice(i, 1);
                    },
                };
            }
            return { tag, value: '', textContent: '' };
        },
        querySelectorAll(selector) {
            if (selector === '[data-i18n]') return [textEl];
            if (selector === '[data-i18n-aria-label]') return [attrEl];
            if (selector === '[data-i18n-title]') return [attrEl];
            if (selector === '[data-i18n-placeholder]') return [attrEl];
            return [];
        },
    };

    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;
    globalThis.document = fakeDocument;
    Object.defineProperty(globalThis, 'navigator', {
        value: { languages: ['ko-KR'], language: 'ko-KR' },
        configurable: true,
    });

    try {
        clearCatalogs();
        const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
        registerCatalog('en', enCatalog);
        registerCatalog('ko', {
            'login.languageLabel': '언어',
            'settings.language.heading': '언어',
            'settings.language.label': '표시 언어',
        });

        await setLocale('ko', { cache: false, notify: false });
        assert.equal(fakeDocument.documentElement.lang, 'ko');
        assert.equal(fakeDocument.documentElement.dataset.locale, 'ko');
        assert.equal(headChildren.length, 1);
        assert.equal(headChildren[0].href, CJK_FONT_STYLESHEETS.ko);
        assert.equal(textEl.textContent, '언어');
        assert.equal(attrEl.getAttribute('aria-label'), '언어');
        assert.equal(attrEl.getAttribute('title'), '표시 언어');
        assert.equal(attrEl.getAttribute('placeholder'), 'Synced');

        const options = [];
        const fakeSelect = {
            value: '',
            innerHTML: '',
            appendChild(opt) { options.push(opt); },
        };
        populateLanguageSelect(fakeSelect, 'auto');
        assert.equal(options.length, 11);
        assert.equal(options[0].value, 'auto');
        assert.equal(options[0].textContent, 'Auto (한국어)');
        assert.equal(fakeSelect.value, 'auto');

        // Switching back to non-CJK locale removes CJK stylesheet link
        await setLocale('en', { cache: false, notify: false });
        assert.equal(fakeDocument.documentElement.lang, 'en');
        assert.equal(fakeDocument.documentElement.dataset.locale, 'en');
        assert.equal(headChildren.length, 0);
        applyTranslations(fakeDocument);
        assert.equal(textEl.textContent, 'Language');
    } finally {
        if (prevDocument === undefined) {
            delete globalThis.document;
        } else {
            globalThis.document = prevDocument;
        }
        if (prevNavigator === undefined) {
            delete globalThis.navigator;
        } else {
            Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true });
        }
    }
});

console.log('');
if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
}
console.log('All i18n checks passed');
