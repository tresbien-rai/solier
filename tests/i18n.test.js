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
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

import {
    SUPPORTED_LOCALES,
    SUPPORTED_LOCALE_CODES,
    BUNDLED_LOCALE_FILES,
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
    renderInlineTemplate,
    applyTranslations,
    populateLanguageSelect,
    formatLocaleNumber,
    formatCompactNumber,
    formatRelativeTime,
} from '../js/i18n.js';
import { formatTimeAgo } from '../js/util/format.js';
import { formatMessageTimeDisplay } from '../js/util/time.js';
import {
    PERSONA_PROFILE_FIELDS,
    PERSONA_SECTIONS,
    assemblePersonaPrompt,
    getProfileFieldLabel,
    getProfileFieldHint,
    getProfileFieldPlaceholder,
    getPersonaSectionLabel,
    getPersonaSectionHelp,
    getPersonaSectionPlaceholder,
    getTraitGroupName,
    getTraitLabel,
    getTraitHint,
} from '../js/persona-sections.js';
import { TRAIT_LIBRARY } from '../js/persona-traits.js';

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
    const diskCodes = files.map((f) => f.replace(/\.json$/i, '')).sort();
    assert.deepEqual(diskCodes, [...BUNDLED_LOCALE_FILES].sort(), 'Bundled locale set must match locales/*.json on disk');
    assert.deepEqual(diskCodes, [...SUPPORTED_LOCALE_CODES].sort());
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
    registerCatalog('ja', {});
    registerCatalog('es', {});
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

await check('tp() supports inline fallback objects and string fallbacks without loaded catalogs', async () => {
    clearCatalogs();
    registerCatalog('en', {});
    await setLocale('en', { cache: false, notify: false });

    const fb = { zero: 'No files', one: '{count} file', other: '{count} files' };
    assert.equal(tp('unloaded.files', 0, {}, fb), 'No files');
    assert.equal(tp('unloaded.files', 1, {}, fb), '1 file');
    assert.equal(tp('unloaded.files', 4, {}, fb), '4 files');
    assert.equal(tp('unloaded.files', 1200, {}, fb), '1,200 files');
    assert.equal(tp('unloaded.files', 7, {}, '{count} items fallback'), '7 items fallback');
    assert.equal(tp('unloaded.files', 2), 'unloaded.files');
});

await check('renderInlineTemplate() renders pure DOM, supports SOV reordering, and prevents innerHTML XSS', () => {
    const createNodeStub = (kind, extra = {}) => {
        const node = {
            nodeType: kind === 'text' ? 3 : 1,
            tagName: extra.tagName || '',
            childNodes: [],
            ownerDocument: null,
            _text: extra.text || '',
            get textContent() {
                if (this.nodeType === 3) return this._text;
                return this.childNodes.map((c) => c.textContent).join('');
            },
            set textContent(v) {
                if (this.nodeType === 3) {
                    this._text = String(v ?? '');
                    return;
                }
                const str = String(v ?? '');
                this.childNodes = str === '' ? [] : [createNodeStub('text', { text: str })];
            },
            appendChild(child) {
                this.childNodes.push(child);
                return child;
            },
            append(...items) {
                for (const item of items) {
                    if (typeof item === 'string') {
                        this.appendChild(createNodeStub('text', { text: item }));
                    } else if (item) {
                        this.appendChild(item);
                    }
                }
            },
        };
        return node;
    };

    const fakeDoc = {
        createTextNode(text) { return createNodeStub('text', { text: String(text) }); },
        createElement(tag) {
            const n = createNodeStub('el', { tagName: tag.toUpperCase() });
            n.ownerDocument = fakeDoc;
            return n;
        },
    };

    const el = fakeDoc.createElement('p');
    Object.defineProperty(el, 'innerHTML', {
        set() { throw new Error('renderInlineTemplate must never assign innerHTML'); },
    });

    const makeCode = (name) => {
        const code = fakeDoc.createElement('code');
        code.textContent = name;
        return code;
    };

    // SOV clause reordering puts the node first
    renderInlineTemplate(el, '{filename}로 저장됩니다', {
        filename: () => makeCode('notes.md'),
    });
    assert.equal(el.childNodes.length, 2);
    assert.equal(el.childNodes[0].tagName, 'CODE');
    assert.equal(el.childNodes[0].textContent, 'notes.md');
    assert.equal(el.childNodes[1].nodeType, 3);
    assert.equal(el.childNodes[1].textContent, '로 저장됩니다');

    // Missing builder preserves literal {token}; HTML-like template text stays a TextNode
    renderInlineTemplate(el, 'Prefix {unknown} <script>alert(1)</script> {code}', {
        code: () => makeCode('ok.txt'),
    });
    assert.equal(el.childNodes.filter((n) => n.tagName === 'SCRIPT').length, 0);
    assert.equal(el.textContent, 'Prefix {unknown} <script>alert(1)</script> ok.txt');
});

await check('applyTranslations() handles [data-i18n-alt], [data-i18n-code], [data-i18n-strong-key], and [data-i18n-em]', async () => {
    const createRichEl = (attrs = {}) => {
        const attrMap = new Map(Object.entries(attrs));
        const node = {
            tagName: 'DIV',
            childNodes: [],
            ownerDocument: null,
            _text: '',
            get textContent() {
                return this.childNodes.length > 0
                    ? this.childNodes.map((c) => c.textContent).join('')
                    : this._text;
            },
            set textContent(v) {
                this._text = String(v ?? '');
                this.childNodes = [];
            },
            appendChild(child) {
                this.childNodes.push(child);
                return child;
            },
            getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
            setAttribute(k, v) { attrMap.set(k, String(v)); },
        };
        return node;
    };

    const altEl = createRichEl({ 'data-i18n-alt': 'avatarMenu.floatingAlt' });
    const codeEl = createRichEl({
        'data-i18n': 'settings.account.clearChatsDesc',
        'data-i18n-code': 'folder:Chats',
    });
    const strongEl = createRichEl({
        'data-i18n': 'chat.welcomeSetupBoth',
        'data-i18n-strong-key': 'models:nav.models',
    });
    const emEl = createRichEl({
        'data-i18n': 'expression.nameHelp',
        'data-i18n-em': 'a:smug,b:delighted,c:wary',
    });

    const richDoc = {
        documentElement: { lang: 'en', dataset: {} },
        head: null,
        getElementById() { return null; },
        createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
        createElement(tag) {
            const el = createRichEl();
            el.tagName = tag.toUpperCase();
            el.ownerDocument = richDoc;
            return el;
        },
        querySelectorAll(sel) {
            if (sel === '[data-i18n]') return [codeEl, strongEl, emEl];
            if (sel === '[data-i18n-alt]') return [altEl];
            return [];
        },
    };
    for (const el of [altEl, codeEl, strongEl, emEl]) el.ownerDocument = richDoc;

    const prevDocument = globalThis.document;
    globalThis.document = richDoc;
    try {
        clearCatalogs();
        const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
        registerCatalog('en', enCatalog);
        registerCatalog('ko', {
            'avatarMenu.floatingAlt': '아바타',
            'nav.models': '모델',
            'chat.welcomeSetupBoth': '시작하려면 {models}에서 API 키를 추가하고 모델을 선택하세요.',
        });

        await setLocale('ko', { cache: false, notify: false });
        applyTranslations(richDoc);

        assert.equal(altEl.getAttribute('alt'), '아바타');
        assert.ok(codeEl.childNodes.some((c) => c.tagName === 'CODE' && c.textContent === 'Chats'));
        assert.ok(strongEl.childNodes.some((c) => c.tagName === 'STRONG' && c.textContent === '모델'));
        assert.equal(strongEl.textContent, '시작하려면 모델에서 API 키를 추가하고 모델을 선택하세요.');
        assert.deepEqual(
            emEl.childNodes.filter((c) => c.tagName === 'EM').map((c) => c.textContent),
            ['smug', 'delighted', 'wary']
        );
    } finally {
        if (prevDocument === undefined) {
            delete globalThis.document;
        } else {
            globalThis.document = prevDocument;
        }
    }
});

await check('all static data-i18n* attributes, JS i18n references, and server i18n keys exist in locales/en.json', () => {
    const rootDir = path.resolve(__dirname, '..');
    const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    const catalogKeys = new Set(Object.keys(enCatalog));

    const htmlPath = path.join(rootDir, 'index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const missing = [];

    const directAttrRe = /\bdata-i18n(?:-(?:placeholder|title|aria-label|alt))?="([^"]+)"/g;
    let m;
    while ((m = directAttrRe.exec(html)) !== null) {
        if (!catalogKeys.has(m[1])) missing.push(`index.html: ${m[1]}`);
    }

    const strongAttrRe = /\bdata-i18n-strong-key="([^"]+)"/g;
    while ((m = strongAttrRe.exec(html)) !== null) {
        for (const pair of m[1].split(',')) {
            const idx = pair.indexOf(':');
            if (idx <= 0) continue;
            const key = pair.slice(idx + 1).trim();
            if (!catalogKeys.has(key)) missing.push(`index.html[strong-key]: ${key}`);
        }
    }

    const walkJs = (dir) => {
        const files = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules') continue;
                files.push(...walkJs(full));
            } else if (entry.name.endsWith('.js')) {
                files.push(full);
            }
        }
        return files;
    };

    const stripComments = (src) => src
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^[ \t]*\/\/.*$/gm, ' ');

    const jsRoot = path.join(rootDir, 'js');
    const keyPropNames = [
        'labelKey', 'reasonKey', 'helpKey', 'unitKey', 'hintKey', 'noteKey',
        'titleKey', 'descKey', 'condKey', 'roleKey', 'cacheKey', 'placeholderKey',
        'lockedLabelKey', 'lockedTitleKey', 'tabKey', 'badgeKey', 'conditionKey', 'descriptionKey',
    ].join('|');
    const keyPropRe = new RegExp(`\\b(?:${keyPropNames})\\s*:\\s*(['"])([^'"\\\\]+)\\1`, 'g');
    const mappedLocaleRe = /\b(?:America|Europe|Asia|Pacific|Australia|Africa|Atlantic|Indian|Arctic|Antarctica|UTC|Other|char|user|profile|expressions|workspace|project|model|date|time)\s*:\s*(['"])((?:profile\.tzRegion|settings\.presets\.macros)\.[^'"\\]+)\1/g;

    for (const filePath of walkJs(jsRoot)) {
        const rel = path.relative(rootDir, filePath);
        const src = stripComments(fs.readFileSync(filePath, 'utf8'));

        const tCall = /\bt\(\s*(['"])([^'"\\]+)\1/g;
        while ((m = tCall.exec(src)) !== null) {
            if (!catalogKeys.has(m[2])) missing.push(`${rel}: t('${m[2]}')`);
        }

        const tpCall = /\btp\(\s*(['"])([^'"\\]+)\1/g;
        while ((m = tpCall.exec(src)) !== null) {
            if (!catalogKeys.has(`${m[2]}.other`)) missing.push(`${rel}: tp('${m[2]}') -> ${m[2]}.other`);
        }

        keyPropRe.lastIndex = 0;
        while ((m = keyPropRe.exec(src)) !== null) {
            if (!catalogKeys.has(m[2])) missing.push(`${rel}: ${m[2]}`);
        }

        mappedLocaleRe.lastIndex = 0;
        while ((m = mappedLocaleRe.exec(src)) !== null) {
            if (!catalogKeys.has(m[2])) missing.push(`${rel}: ${m[2]}`);
        }
    }

    const serverRoot = path.join(rootDir, 'server', 'src');
    for (const filePath of walkJs(serverRoot)) {
        const rel = path.relative(rootDir, filePath);
        const src = stripComments(fs.readFileSync(filePath, 'utf8'));

        const withI18nRe = /\.withI18n\(\s*(['"])([^'"\\]+)\1/g;
        while ((m = withI18nRe.exec(src)) !== null) {
            if (!catalogKeys.has(m[2])) missing.push(`${rel}: withI18n('${m[2]}')`);
        }

        const serverKeyRe = /\b(?:unavailableI18nKey|i18nKey)\s*:\s*(['"])([^'"\\]+)\1/g;
        while ((m = serverKeyRe.exec(src)) !== null) {
            if (!catalogKeys.has(m[2])) missing.push(`${rel}: i18nKey '${m[2]}'`);
        }
    }

    for (const field of PERSONA_PROFILE_FIELDS) {
        if (!field.labelKey || !catalogKeys.has(field.labelKey)) missing.push(`PERSONA_PROFILE_FIELDS.${field.id}.labelKey: ${field.labelKey}`);
        if (!field.placeholderKey || !catalogKeys.has(field.placeholderKey)) missing.push(`PERSONA_PROFILE_FIELDS.${field.id}.placeholderKey: ${field.placeholderKey}`);
        if (field.hint && (!field.hintKey || !catalogKeys.has(field.hintKey))) missing.push(`PERSONA_PROFILE_FIELDS.${field.id}.hintKey: ${field.hintKey}`);
    }
    for (const sec of PERSONA_SECTIONS) {
        if (!sec.labelKey || !catalogKeys.has(sec.labelKey)) missing.push(`PERSONA_SECTIONS.${sec.id}.labelKey: ${sec.labelKey}`);
        if (sec.help && (!sec.helpKey || !catalogKeys.has(sec.helpKey))) missing.push(`PERSONA_SECTIONS.${sec.id}.helpKey: ${sec.helpKey}`);
        if (sec.placeholder && (!sec.placeholderKey || !catalogKeys.has(sec.placeholderKey))) missing.push(`PERSONA_SECTIONS.${sec.id}.placeholderKey: ${sec.placeholderKey}`);
    }
    for (const [secId, groups] of Object.entries(TRAIT_LIBRARY)) {
        for (const group of groups) {
            const gKey = `traits.groups.${group.id}`;
            if (!group.id || !catalogKeys.has(gKey)) missing.push(`TRAIT_LIBRARY.${secId}: missing ${gKey}`);
            for (const trait of group.traits) {
                const lKey = `traits.items.${trait.id}.label`;
                const hKey = `traits.items.${trait.id}.hint`;
                if (!catalogKeys.has(lKey)) missing.push(`TRAIT_LIBRARY.${secId}.${group.id}: missing ${lKey}`);
                if (!catalogKeys.has(hKey)) missing.push(`TRAIT_LIBRARY.${secId}.${group.id}: missing ${hKey}`);
            }
        }
    }

    assert.deepEqual(missing, [], `Unresolved i18n references:\n${missing.join('\n')}`);
});

await check('Persona UI helpers match en.json and keep assembled prompts invariant across locales', async () => {
    clearCatalogs();
    const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    registerCatalog('en', enCatalog);
    registerCatalog('ko', {
        'persona.profileField.fullNameLabel': '전체 이름',
        'persona.profileField.fullNamePlaceholder': '예: 한지우',
        'persona.profileField.identityHint': '문화·언어적 배경 설명',
        'persona.section.personalityLabel': '성격',
        'persona.section.personalityHelp': '성격 도움말',
        'persona.section.personalityPlaceholder': '성격 직접 입력',
        'traits.groups.energy': '에너지',
        'traits.items.calm.label': '차분함',
        'traits.items.calm.hint': '신중하고 안정적인 어조',
    });

    await setLocale('en', { cache: false, notify: false });
    for (const field of PERSONA_PROFILE_FIELDS) {
        assert.equal(getProfileFieldLabel(field), field.label, `en label mismatch for ${field.id}`);
        assert.equal(getProfileFieldHint(field), field.hint || '', `en hint mismatch for ${field.id}`);
        assert.equal(getProfileFieldPlaceholder(field), field.placeholder || '', `en placeholder mismatch for ${field.id}`);
    }
    for (const sec of PERSONA_SECTIONS) {
        assert.equal(getPersonaSectionLabel(sec), sec.label, `en section label mismatch for ${sec.id}`);
        assert.equal(getPersonaSectionHelp(sec), sec.help || '', `en section help mismatch for ${sec.id}`);
        assert.equal(getPersonaSectionPlaceholder(sec), sec.placeholder || '', `en section placeholder mismatch for ${sec.id}`);
    }
    for (const [secId, groups] of Object.entries(TRAIT_LIBRARY)) {
        for (const group of groups) {
            assert.equal(getTraitGroupName(group), group.name, `en group name mismatch for ${group.id}`);
            for (const trait of group.traits) {
                assert.equal(getTraitLabel(trait, secId), trait.label, `en trait label mismatch for ${trait.id}`);
                assert.equal(getTraitHint(trait), trait.text, `en trait hint mismatch for ${trait.id}`);
            }
        }
    }

    const samplePersona = {
        profile: { fullName: 'Soli Park', identity: 'Korean designer' },
        traits: { personality: [{ id: 'calm' }] },
        sections: { personality: 'Keeps replies concise.' },
        systemPrompt: 'Follow user instructions carefully.',
    };
    const promptEn = assemblePersonaPrompt(samplePersona);

    await setLocale('ko', { cache: false, notify: false });
    assert.equal(getProfileFieldLabel(PERSONA_PROFILE_FIELDS[0]), '전체 이름');
    assert.equal(getProfileFieldPlaceholder(PERSONA_PROFILE_FIELDS[0]), '예: 한지우');
    assert.equal(getProfileFieldHint(PERSONA_PROFILE_FIELDS.find((f) => f.id === 'identity')), '문화·언어적 배경 설명');
    const personalitySec = PERSONA_SECTIONS.find((s) => s.id === 'personality');
    assert.equal(getPersonaSectionLabel(personalitySec), '성격');
    assert.equal(getPersonaSectionHelp(personalitySec), '성격 도움말');
    assert.equal(getPersonaSectionPlaceholder(personalitySec), '성격 직접 입력');
    const energyGroup = TRAIT_LIBRARY.personality.find((g) => g.id === 'energy');
    const calmTrait = energyGroup.traits.find((tr) => tr.id === 'calm');
    assert.equal(getTraitGroupName(energyGroup), '에너지');
    assert.equal(getTraitLabel(calmTrait, 'personality'), '차분함');
    assert.equal(getTraitHint(calmTrait), '신중하고 안정적인 어조');

    // Prompt sent to LLM MUST stay invariant English regardless of active UI locale.
    assert.equal(assemblePersonaPrompt(samplePersona), promptEn);
    assert.match(promptEn, /^## Profile\n- Full name: Soli Park\n- Identity: Korean designer/m);
    assert.match(promptEn, /^## Personality\n- Calm:/m);
    assert.match(promptEn, /^## General guidance\nFollow user instructions carefully\.$/m);

    await setLocale('en', { cache: false, notify: false });
});

await check('AppError.withI18n() attaches optional i18nKey/i18nParams in toJSON() without altering message', () => {
    const AppError = require('../server/src/utils/AppError.js');

    const plain = AppError.validation('Bad input');
    const plainJson = plain.toJSON().error;
    assert.equal(plainJson.message, 'Bad input');
    assert.equal('i18nKey' in plainJson, false);
    assert.equal('i18nParams' in plainJson, false);

    const localized = AppError.validation('Bad input').withI18n('errors.server.presetNameRequired', { max: 80 });
    const localizedJson = localized.toJSON().error;
    assert.equal(localizedJson.message, 'Bad input');
    assert.equal(localizedJson.i18nKey, 'errors.server.presetNameRequired');
    assert.deepEqual(localizedJson.i18nParams, { max: 80 });

    const limited = AppError.rateLimited(15).toJSON().error;
    assert.equal(limited.code, 'RATE_LIMITED');
    assert.equal(limited.message, 'Too many requests. Please wait before trying again.');
    assert.equal(limited.i18nKey, 'errors.server.rateLimited');
    assert.deepEqual(limited.i18nParams, { retryAfter: 15 });
});

await check('resolveErrorMessage() translates i18nKey/i18nParams and falls back cleanly', async () => {
    const prevDocument = globalThis.document;
    globalThis.document = { getElementById: () => null };
    try {
        const { resolveErrorMessage } = await import('../js/components/errors.js');
        clearCatalogs();
        const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
        registerCatalog('en', enCatalog);
        registerCatalog('ko', {
            'errors.server.toolLoopLimit': '모델이 도구 호출 제한({limit}회)을 초과했습니다.',
        });

        await setLocale('ko', { cache: false, notify: false });
        assert.equal(
            resolveErrorMessage({
                message: 'English fallback',
                i18nKey: 'errors.server.toolLoopLimit',
                i18nParams: { limit: 12 },
            }),
            '모델이 도구 호출 제한(12회)을 초과했습니다.'
        );
        assert.equal(resolveErrorMessage({ message: 'Raw provider error' }), 'Raw provider error');
        assert.equal(
            resolveErrorMessage({ message: 'Fallback English', i18nKey: 'errors.missing.key' }),
            'Fallback English'
        );
        assert.equal(resolveErrorMessage({}), enCatalog['errors.unexpected']);
        assert.equal(resolveErrorMessage('Plain string'), 'Plain string');
    } finally {
        if (prevDocument === undefined) {
            delete globalThis.document;
        } else {
            globalThis.document = prevDocument;
        }
    }
});

await check('Wave 1 bundled ko.json and ja.json translate UI cleanly while preserving prompt assembly (I18N-04)', async () => {
    clearCatalogs();
    const enCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    const koCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'ko.json'), 'utf8'));
    const jaCatalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'ja.json'), 'utf8'));
    registerCatalog('en', enCatalog);
    registerCatalog('ko', koCatalog);
    registerCatalog('ja', jaCatalog);

    const samplePersona = {
        profile: { fullName: 'Soli Park', identity: 'Korean designer' },
        traits: { personality: [{ id: 'calm' }] },
        sections: { personality: 'Keeps replies concise.' },
        systemPrompt: 'Follow user instructions carefully.',
    };

    const now = 1765300000000;
    await setLocale('en', { cache: false, notify: false });
    const promptEn = assemblePersonaPrompt(samplePersona);

    await setLocale('ko', { cache: false, notify: false });
    assert.equal(getLocale(), 'ko');
    assert.match(t('nav.chats'), /[가-힣]/);
    assert.match(tp('common.turn', 3, { count: 3 }), /3/);
    assert.match(tp('common.turn', 3, { count: 3 }), /[가-힣]/);
    assert.equal(
        t('errors.actionFailed', { action: t('errors.actions.saveLanguage'), message: 'HTTP 500' }),
        koCatalog['errors.actionFailed']
            .replace('{action}', koCatalog['errors.actions.saveLanguage'])
            .replace('{message}', 'HTTP 500')
    );
    assert.match(t('traits.groups.energy'), /[가-힣]/);
    assert.match(t('traits.items.calm.label'), /[가-힣]/);
    assert.ok(formatCompactNumber(1500).length > 0);
    assert.ok(formatRelativeTime(now - 5 * 60_000, { nowMs: now }).length > 0);
    assert.equal(assemblePersonaPrompt(samplePersona), promptEn);

    await setLocale('ja', { cache: false, notify: false });
    assert.equal(getLocale(), 'ja');
    assert.match(t('nav.chats'), /[ぁ-んァ-ヶ一-龯]/);
    assert.match(tp('common.turn', 3, { count: 3 }), /3/);
    assert.match(tp('common.turn', 3, { count: 3 }), /[ぁ-んァ-ヶ一-龯]/);
    assert.equal(
        t('errors.actionFailed', { action: t('errors.actions.saveLanguage'), message: 'HTTP 500' }),
        jaCatalog['errors.actionFailed']
            .replace('{action}', jaCatalog['errors.actions.saveLanguage'])
            .replace('{message}', 'HTTP 500')
    );
    assert.match(t('traits.groups.energy'), /[ぁ-んァ-ヶ一-龯]/);
    assert.match(t('traits.items.calm.label'), /[ぁ-んァ-ヶ一-龯]/);
    assert.ok(formatCompactNumber(1500).length > 0);
    assert.ok(formatRelativeTime(now - 5 * 60_000, { nowMs: now }).length > 0);
    assert.equal(assemblePersonaPrompt(samplePersona), promptEn);

    await setLocale('en', { cache: false, notify: false });
});

await check('Wave 2 bundled catalogs (zh-Hans, zh-Hant, es, fr, de, pt-BR, it) translate UI cleanly and preserve prompt assembly (I18N-05)', async () => {
    clearCatalogs();
    const wave2Codes = ['zh-Hans', 'zh-Hant', 'es', 'fr', 'de', 'pt-BR', 'it'];
    const loaded = new Map();
    for (const code of ['en', ...wave2Codes]) {
        const catalog = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${code}.json`), 'utf8'));
        loaded.set(code, catalog);
        registerCatalog(code, catalog);
    }

    const samplePersona = {
        profile: { fullName: 'Soli Park', identity: 'Korean designer' },
        traits: { personality: [{ id: 'calm' }] },
        sections: { personality: 'Keeps replies concise.' },
        systemPrompt: 'Follow user instructions carefully.',
    };

    const now = 1765300000000;
    await setLocale('en', { cache: false, notify: false });
    const promptEn = assemblePersonaPrompt(samplePersona);
    const enCatalog = loaded.get('en');

    // Simplified vs Traditional Chinese distinction
    assert.match(loaded.get('zh-Hans')['nav.settings'], /[\u4e00-\u9fff]/);
    assert.match(loaded.get('zh-Hant')['nav.settings'], /[\u4e00-\u9fff]/);
    assert.notEqual(loaded.get('zh-Hans')['nav.settings'], loaded.get('zh-Hant')['nav.settings']);
    assert.notEqual(loaded.get('zh-Hans')['common.save'], loaded.get('zh-Hant')['common.save']);

    for (const code of wave2Codes) {
        const cat = loaded.get(code);
        await setLocale(code, { cache: false, notify: false });
        assert.equal(getLocale(), code);

        assert.notEqual(t('nav.settings'), enCatalog['nav.settings'], `${code}: nav.settings must be translated`);
        assert.notEqual(t('traits.groups.energy'), enCatalog['traits.groups.energy'], `${code}: traits.groups.energy must be translated`);
        assert.notEqual(t('traits.items.calm.label'), enCatalog['traits.items.calm.label'], `${code}: traits.items.calm.label must be translated`);

        for (const n of [0, 1, 3]) {
            const turned = tp('common.turn', n, { count: n });
            assert.ok(turned.includes(String(n)), `${code}: common.turn(${n}) should include count`);
        }

        assert.equal(
            t('errors.actionFailed', { action: t('errors.actions.saveLanguage'), message: 'HTTP 500' }),
            cat['errors.actionFailed']
                .replace('{action}', cat['errors.actions.saveLanguage'])
                .replace('{message}', 'HTTP 500')
        );
        assert.ok(formatCompactNumber(1500).length > 0);
        assert.ok(formatRelativeTime(now - 5 * 60_000, { nowMs: now }).length > 0);
        assert.equal(assemblePersonaPrompt(samplePersona), promptEn, `${code}: assemblePersonaPrompt must remain English`);
    }

    await setLocale('en', { cache: false, notify: false });
});

console.log('');
if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
}
console.log('All i18n checks passed');
