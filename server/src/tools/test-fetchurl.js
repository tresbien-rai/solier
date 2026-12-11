/**
 * fetch_url Tool Tests (WS-06a, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Run with: node server/src/tools/test-fetchurl.js
 */

const assert = require('node:assert/strict');
const {
  isBlockedIp,
  assertSafePublicUrl,
  extractReadableHtml,
  fetchUrlContent,
  executeFetchUrl,
  MAX_FETCHES_PER_TURN,
} = require('./fetchUrl');
const { resolveAdvertisedTools } = require('../routes/chat');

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
  console.log('fetch_url tool tests (WS-06a)\n');

  await check('isBlockedIp blocks loopback, private, link-local, CGNAT, and mapped IPv6', () => {
    const blocked = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`);
    }

    const allowed = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111'];
    for (const ip of allowed) {
      assert.equal(isBlockedIp(ip), false, `Expected ${ip} to be allowed`);
    }
  });

  await check('assertSafePublicUrl rejects non-HTTP(S), credentials, local suffixes, and private DNS', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await assert.rejects(() => assertSafePublicUrl('file:///etc/passwd', { _lookup: publicLookup }), /http:\/\/ and https:\/\//);
    await assert.rejects(() => assertSafePublicUrl('https://user:pass@example.com', { _lookup: publicLookup }), /credentials/);
    await assert.rejects(() => assertSafePublicUrl('http://metadata.internal/latest', { _lookup: publicLookup }), /internal hostnames/);
    await assert.rejects(() => assertSafePublicUrl('http://localhost:3457', { _lookup: publicLookup }), /internal hostnames/);
    await assert.rejects(
      () => assertSafePublicUrl('https://rebind.example.com', { _lookup: async () => [{ address: '10.0.0.5', family: 4 }] }),
      /non-public address/
    );

    const parsed = await assertSafePublicUrl('https://example.com/docs', { _lookup: publicLookup });
    assert.equal(parsed.href, 'https://example.com/docs');
  });

  await check('extractReadableHtml prefers substantial <main>/<article> and strips boilerplate', () => {
    const bodyText = 'Main documentation paragraph with detailed API guidance and examples. '.repeat(5);
    const html = `
      <!doctype html>
      <html>
        <head><title>Docs &amp; Guides</title><script>alert(1)</script></head>
        <body>
          <nav>Home Pricing Login</nav>
          <main>
            <h1>Getting Started</h1>
            <p>${bodyText}</p>
            <ul><li>First step</li><li>Second step</li></ul>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;
    const { title, text } = extractReadableHtml(html);
    assert.equal(title, 'Docs & Guides');
    assert.ok(text.includes('# Getting Started'));
    assert.ok(text.includes('- First step'));
    assert.ok(!text.includes('Home Pricing Login'));
    assert.ok(!text.includes('Copyright 2026'));
    assert.ok(!text.includes('alert(1)'));
  });

  await check('fetchUrlContent blocks redirects to private hosts and rejects binary MIME', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    await assert.rejects(
      () => fetchUrlContent('https://example.com/start', {
        _lookup: publicLookup,
        _fetch: async () => ({
          status: 302,
          headers: new Map([['location', 'http://169.254.169.254/latest/meta-data']]),
        }),
      }),
      /Private or reserved IP/
    );

    await assert.rejects(
      () => fetchUrlContent('https://example.com/file.pdf', {
        _lookup: publicLookup,
        _fetch: async () => ({
          status: 200,
          ok: true,
          headers: new Map([['content-type', 'application/pdf']]),
          text: async () => '%PDF-1.4',
        }),
      }),
      /Unsupported binary content type/
    );
  });

  await check('fetchUrlContent enforces byte & char truncation limits and handles HTTP errors', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    await assert.rejects(
      () => fetchUrlContent('https://example.com/missing', {
        _lookup: publicLookup,
        _fetch: async () => ({ status: 404, ok: false, statusText: 'Not Found', headers: new Map() }),
      }),
      /HTTP 404 Not Found/
    );

    const longBody = 'A'.repeat(200);
    const truncated = await fetchUrlContent('https://example.com/long', {
      maxChars: 50,
      _lookup: publicLookup,
      _fetch: async () => ({
        status: 200,
        ok: true,
        headers: new Map([['content-type', 'text/plain; charset=utf-8']]),
        text: async () => longBody,
      }),
    });
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.text.startsWith('A'.repeat(50)));
    assert.ok(truncated.text.includes('Truncated'));
  });

  await check('executeFetchUrl returns pageUrl (never url), sources, and enforces per-turn cap', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls++;
      return {
        status: 200,
        ok: true,
        headers: new Map([['content-type', 'text/html']]),
        text: async () => '<html><head><title>Example Article</title></head><body><p>Readable body text here.</p></body></html>',
      };
    };

    const emptyRes = await executeFetchUrl({});
    assert.equal(emptyRes.isError, true);

    const ctx = { _lookup: publicLookup, _fetch: mockFetch };
    const first = await executeFetchUrl({ url: 'https://www.example.com/post' }, ctx);
    assert.equal(first.isError, undefined);
    assert.equal(first.display.pageUrl, 'https://www.example.com/post');
    assert.equal(first.display.url, undefined);
    assert.equal(first.display.title, 'Example Article');
    assert.deepEqual(first.sources, {
      queries: [],
      sources: [{ title: 'Example Article', url: 'https://www.example.com/post' }],
    });

    for (let i = 1; i < MAX_FETCHES_PER_TURN; i++) {
      const r = await executeFetchUrl({ url: `https://www.example.com/post-${i}` }, ctx);
      assert.equal(r.isError, undefined);
    }
    assert.equal(fetchCalls, MAX_FETCHES_PER_TURN);

    const overLimit = await executeFetchUrl({ url: 'https://www.example.com/over' }, ctx);
    assert.equal(overLimit.isError, true);
    assert.match(overLimit.content, /per-turn limit of 5/);
    assert.equal(fetchCalls, MAX_FETCHES_PER_TURN);
  });

  await check('resolveAdvertisedTools includes fetch_url only when webSearchEnabled is true', () => {
    const off = resolveAdvertisedTools(false, false, false, false).map((t) => t.name);
    const on = resolveAdvertisedTools(false, false, false, true).map((t) => t.name);
    assert.ok(!off.includes('fetch_url'));
    assert.ok(on.includes('fetch_url'));
  });

  console.log(`\nAll ${passed} fetch_url tests passed!\n`);
})();
