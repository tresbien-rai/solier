/**
 * Legal routes tests (/privacy, /terms).
 *
 * Verifies HTML rendering, BRAND & SUPPORT_EMAIL interpolation, XSS escaping,
 * and route responses (200 for /privacy & /terms, 301 for .html aliases).
 *
 * Run with: node src/routes/test-legal.js
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const legalRoutes = require('./legal');

const { renderPrivacyPage, renderTermsPage } = legalRoutes;

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`   ✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${name}: ${err.message}`);
  }
}

function request(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

(async () => {
  console.log('='.repeat(60));
  console.log('Legal pages tests');
  console.log('='.repeat(60));

  console.log('\n1. rendering...');
  await check('privacy page includes Google Limited Use policy, drive.file scope, and fallback contact', () => {
    const html = renderPrivacyPage({ brand: 'Solier', supportEmail: '' });
    assert.ok(html.includes('<title>Privacy Policy — Solier</title>'));
    assert.ok(html.includes('href="/assets/favicon.svg"'));
    assert.ok(html.includes('https://www.googleapis.com/auth/drive.file'));
    assert.ok(html.includes('Google API Services User Data Policy'));
    assert.ok(html.includes('Limited Use'));
    assert.ok(html.includes('Google sign-in consent screen'));
    assert.ok(!html.includes('mailto:'));
  });

  await check('privacy and terms pages render mailto link when SUPPORT_EMAIL is provided', () => {
    const privacyHtml = renderPrivacyPage({ brand: 'Solier', supportEmail: 'help@solier.app' });
    const termsHtml = renderTermsPage({ brand: 'Solier', supportEmail: 'help@solier.app' });
    assert.ok(privacyHtml.includes('href="mailto:help@solier.app"'));
    assert.ok(privacyHtml.includes('>help@solier.app</a>'));
    assert.ok(termsHtml.includes('href="mailto:help@solier.app"'));
    assert.ok(termsHtml.includes('>help@solier.app</a>'));
  });

  await check('escapes HTML special characters in brand and supportEmail', () => {
    const html = renderPrivacyPage({
      brand: 'Solier <script>alert(1)</script>',
      supportEmail: 'a"b<c>@example.com',
    });
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('Solier &lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('a"b<c>'));
  });

  console.log('\n2. routes...');
  const app = express();
  app.use(legalRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();

  try {
    await check('GET /privacy returns 200 HTML', async () => {
      const res = await request(port, '/privacy');
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.ok(res.body.includes('<h1 class="legal-title">Privacy Policy</h1>'));
      assert.ok(res.body.includes('aria-current="page">Privacy Policy</a>'));
    });

    await check('GET /terms returns 200 HTML', async () => {
      const res = await request(port, '/terms');
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.ok(res.body.includes('<h1 class="legal-title">Terms of Service</h1>'));
      assert.ok(res.body.includes('aria-current="page">Terms of Service</a>'));
    });

    await check('GET /privacy.html and /terms.html redirect 301 to canonical paths', async () => {
      const r1 = await request(port, '/privacy.html');
      const r2 = await request(port, '/terms.html');
      assert.equal(r1.status, 301);
      assert.equal(r1.headers.location, '/privacy');
      assert.equal(r2.status, 301);
      assert.equal(r2.headers.location, '/terms');
    });
  } finally {
    server.close();
  }

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.log(`${failures} legal page test(s) FAILED`);
    console.log('='.repeat(60));
    process.exit(1);
  }
  console.log('All legal page tests passed!');
  console.log('='.repeat(60));
})();
