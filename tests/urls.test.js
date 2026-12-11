/**
 * Web URL parsing & normalization tests (WS-06b)
 *
 * Run with: node tests/urls.test.js
 */

import assert from 'node:assert/strict';
import { normalizeWebUrl, extractWebUrls } from '../js/util/urls.js';

let passed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log(`   ✓ ${name}`);
    } catch (err) {
        console.error(`   ✗ ${name}\n    `, err.message);
        process.exitCode = 1;
    }
}

console.log('Web URL helpers (WS-06b)');

check('normalizeWebUrl accepts http(s), strips www. for host, and formats compact label', () => {
    const res = normalizeWebUrl('https://www.example.com/docs/getting-started');
    assert.deepEqual(res, {
        url: 'https://www.example.com/docs/getting-started',
        raw: 'https://www.example.com/docs/getting-started',
        host: 'example.com',
        label: 'example.com/docs/getting-started',
    });

    const longUrl = normalizeWebUrl('https://docs.example.com/very/long/documentation/path/that/exceeds/limit');
    assert.ok(longUrl.label.length <= 42);
    assert.ok(longUrl.label.endsWith('…'));
});

check('normalizeWebUrl strips trailing prose punctuation while keeping balanced Wikipedia parens', () => {
    const sentence = normalizeWebUrl('https://example.com/guide).');
    assert.equal(sentence.url, 'https://example.com/guide');

    const wiki = normalizeWebUrl('https://en.wikipedia.org/wiki/Function_(mathematics),');
    assert.equal(wiki.url, 'https://en.wikipedia.org/wiki/Function_(mathematics)');
});

check('normalizeWebUrl rejects non-http(s), credentials, and local/internal hosts', () => {
    assert.equal(normalizeWebUrl('file:///etc/passwd'), null);
    assert.equal(normalizeWebUrl('javascript:alert(1)'), null);
    assert.equal(normalizeWebUrl('https://user:pass@example.com'), null);
    assert.equal(normalizeWebUrl('http://localhost:3457/chat'), null);
    assert.equal(normalizeWebUrl('http://api.internal/health'), null);
    assert.equal(normalizeWebUrl('not a url'), null);
});

check('extractWebUrls deduplicates URLs and honors excludeYouTube', () => {
    const text = [
        'Compare https://example.com/a, https://example.com/a and',
        'https://youtu.be/dQw4w9WgXcQ plus http://docs.test/ref.',
    ].join(' ');

    const all = extractWebUrls(text, { excludeYouTube: false });
    assert.deepEqual(all.map((u) => u.url), [
        'https://example.com/a',
        'https://youtu.be/dQw4w9WgXcQ',
        'http://docs.test/ref',
    ]);

    const nonYt = extractWebUrls(text, { excludeYouTube: true });
    assert.deepEqual(nonYt.map((u) => u.url), [
        'https://example.com/a',
        'http://docs.test/ref',
    ]);
});

console.log(`\nAll ${passed} web URL tests passed!\n`);
