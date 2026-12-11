/**
 * Web Search Sources unit test (WS-04)
 *
 * Covers `js/chat/sources.js` pure helpers: URL scheme sanitization, hostname
 * extraction, deduplication, and defense-in-depth `srcdoc` building for
 * Google's `searchEntryPointHtml`.
 *
 * Run with: node tests/sources.test.js
 */

import assert from 'node:assert/strict';
import {
    sanitizeSourceUrl,
    sourceHostname,
    normalizeWebSources,
    buildGoogleEntryPointSrcdoc,
} from '../js/chat/sources.js';

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

console.log('Web Search Sources (WS-04)');

check('sanitizeSourceUrl allows only http and https', () => {
    assert.equal(sanitizeSourceUrl('https://nodejs.org/en'), 'https://nodejs.org/en');
    assert.equal(sanitizeSourceUrl('http://example.com/a?b=1'), 'http://example.com/a?b=1');
    assert.equal(sanitizeSourceUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeSourceUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(sanitizeSourceUrl('not a url'), null);
    assert.equal(sanitizeSourceUrl(''), null);
});

check('sourceHostname strips www. cleanly', () => {
    assert.equal(sourceHostname('https://www.sqlite.org/wal.html'), 'sqlite.org');
    assert.equal(sourceHostname('https://docs.anthropic.com/en/docs'), 'docs.anthropic.com');
    assert.equal(sourceHostname('invalid'), '');
});

check('normalizeWebSources deduplicates URLs, drops bad schemes, and falls back to host', () => {
    const out = normalizeWebSources({
        queries: ['sqlite wal'],
        sources: [
            { title: 'SQLite WAL', url: 'https://www.sqlite.org/wal.html' },
            { title: 'Duplicate', url: 'https://www.sqlite.org/wal.html' },
            { title: 'XSS', url: 'javascript:alert(1)' },
            { title: '', url: 'https://developer.mozilla.org/en-US/' },
        ],
    });
    assert.equal(out.sources.length, 2);
    assert.equal(out.sources[0].title, 'SQLite WAL');
    assert.equal(out.sources[0].host, 'sqlite.org');
    assert.equal(out.sources[1].title, 'developer.mozilla.org');
    assert.equal(out.searchEntryPointHtml, null);
});

check('normalizeWebSources returns null when empty', () => {
    assert.equal(normalizeWebSources(null), null);
    assert.equal(normalizeWebSources({ queries: ['q'], sources: [{ title: 'Bad', url: 'javascript:void(0)' }] }), null);
});

check('buildGoogleEntryPointSrcdoc strips active script/iframe tags and event handlers', () => {
    const doc = buildGoogleEntryPointSrcdoc(
        '<div onclick="alert(1)"><a href="https://www.google.com/search?q=test">Google</a><script>evil()</script></div>'
    );
    assert.ok(doc.includes('<base target="_blank" rel="noopener noreferrer">'));
    assert.ok(doc.includes('Google'));
    assert.ok(!doc.includes('<script'));
    assert.ok(!doc.includes('evil()'));
    assert.ok(!doc.includes('onclick='));
});

check('buildGoogleEntryPointSrcdoc syncs Google light/dark @media blocks to Solier active theme', () => {
    const sample = '<style>@media (prefers-color-scheme: light) { .container { background-color: #fafafa; } } @media (prefers-color-scheme: dark) { .container { background-color: #1f1f1f; } }</style><div class="container"></div>';

    const lightDoc = buildGoogleEntryPointSrcdoc(sample, 'light');
    assert.ok(lightDoc.includes('<meta name="color-scheme" content="light">'));
    assert.ok(lightDoc.includes('color-scheme: light;'));
    assert.ok(lightDoc.includes('@media all { .container { background-color: #fafafa; } }'));
    assert.ok(lightDoc.includes('@media not all { .container { background-color: #1f1f1f; } }'));

    const darkDoc = buildGoogleEntryPointSrcdoc(sample, 'dark');
    assert.ok(darkDoc.includes('<meta name="color-scheme" content="dark">'));
    assert.ok(darkDoc.includes('color-scheme: dark;'));
    assert.ok(darkDoc.includes('@media not all { .container { background-color: #fafafa; } }'));
    assert.ok(darkDoc.includes('@media all { .container { background-color: #1f1f1f; } }'));
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll web search sources tests passed!');
