/**
 * Pasted-Link Pre-Fetch Utility Tests (WS-06b, Option A)
 *
 * Run with: node server/src/utils/test-weblinks.js
 */

const assert = require('node:assert/strict');
const { resolveWebLinksInMessages, MAX_PREFETCH_LINKS, PREFETCH_MAX_CHARS } = require('./webLinks');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}\n   `, err.stack || err.message);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('Pasted-link pre-fetch tests (WS-06b)\n');

  await check('returns messages untouched when no web_link blocks exist', async () => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
    let called = 0;
    const res = await resolveWebLinksInMessages(msgs, { _fetchUrl: async () => { called++; } });
    assert.strictEqual(res.messages, msgs);
    assert.equal(called, 0);
    assert.equal(res.fetchedCount, 0);
    assert.deepEqual(res.warnings, []);
  });

  await check('deterministically replaces historical user turns & previewOnly without network calls', async () => {
    const msgs = [
      {
        role: 'user',
        content: [
          { type: 'web_link', url: 'https://example.com/old', label: 'example.com/old' },
          { type: 'text', text: 'Read old link' },
        ],
      },
      { role: 'assistant', content: 'Summary of old link.' },
      {
        role: 'user',
        content: [
          { type: 'web_link', url: 'https://example.com/new', label: 'example.com/new' },
          { type: 'text', text: 'Now read new link' },
        ],
      },
    ];

    let fetchCalls = [];
    const previewRes = await resolveWebLinksInMessages(msgs, {
      previewOnly: true,
      _fetchUrl: async (url) => { fetchCalls.push(url); return { url, title: 'T', text: 'B' }; },
    });
    assert.equal(fetchCalls.length, 0);
    assert.equal(previewRes.fetchedCount, 0);
    assert.deepEqual(previewRes.messages[0].content[0], { type: 'text', text: '[Attached link: https://example.com/old]' });
    assert.deepEqual(previewRes.messages[2].content[0], { type: 'text', text: '[Attached link: https://example.com/new]' });

    fetchCalls = [];
    const liveRes = await resolveWebLinksInMessages(msgs, {
      _fetchUrl: async (url, opts) => {
        fetchCalls.push({ url, maxChars: opts.maxChars });
        return { url, title: 'New Docs', text: 'Fresh documentation body.' };
      },
    });
    assert.deepEqual(fetchCalls, [{ url: 'https://example.com/new', maxChars: PREFETCH_MAX_CHARS }]);
    assert.equal(liveRes.fetchedCount, 1);
    assert.deepEqual(liveRes.messages[0].content[0], { type: 'text', text: '[Attached link: https://example.com/old]' });
    assert.ok(liveRes.messages[2].content[0].text.includes('<attached_url url="https://example.com/new" title="New Docs">'));
    assert.ok(liveRes.messages[2].content[0].text.includes('Fresh documentation body.'));
  });

  await check('enforces MAX_PREFETCH_LINKS cap and degrades gracefully on fetch failure', async () => {
    const urls = [
      'https://example.com/1',
      'https://example.com/2',
      'https://example.com/3',
      'https://example.com/4',
    ];
    const msgs = [{
      role: 'user',
      content: urls.map((url) => ({ type: 'web_link', url })),
    }];

    const seen = [];
    const res = await resolveWebLinksInMessages(msgs, {
      _fetchUrl: async (url) => {
        seen.push(url);
        if (url.endsWith('/2')) throw new Error('HTTP 403 Forbidden');
        return { url, title: `Title ${url}`, text: `Body for ${url}` };
      },
    });

    assert.equal(seen.length, MAX_PREFETCH_LINKS);
    assert.equal(res.fetchedCount, 2);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /403 Forbidden/);
    assert.ok(res.messages[0].content[0].text.includes('<attached_url'));
    assert.match(res.messages[0].content[1].text, /could not be fetched automatically \(HTTP 403 Forbidden\)/);
    assert.ok(res.messages[0].content[2].text.includes('<attached_url'));
    assert.deepEqual(res.messages[0].content[3], { type: 'text', text: '[Attached link: https://example.com/4]' });
  });

  console.log(`\nAll ${passed} webLinks tests passed!\n`);
})();
