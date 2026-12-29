/**
 * Model Pricing Catalog, Overrides & Cost Engine Test (U-07)
 *
 * Covers:
 *   1. 100% parity between `server/src/providers/pricingCatalog.js` and
 *      `js/util/model-pricing.js` across rate rules, override resolution, and math.
 *   2. Snapshot prefix matching & strict boundary rules (`claude-opus-4` vs
 *      `claude-opus-4-6`, `gpt-5` vs `gpt-5.4` / `gpt-5-mini`, `gemini-2.5-flash`
 *      vs `gemini-2.5-flash-lite` / `gemini-2.5-flash-image`, unknown -> null).
 *   3. End-to-end `extractUsage()` -> `calculateUsageCost()` across Anthropic,
 *      Google Gemini (proving `cacheRead` is neither double-charged nor
 *      double-subtracted, and standard vision input tokens aren't dropped),
 *      Gemini Nano Banana (`imageOutputPer1M`), OpenAI Responses API, OpenAI
 *      `gpt-image-*` (`extractOpenAIImageUsage`), flat `perImage` (`imagen-4`),
 *      and `searchPer1K` (including `$0` free-quota overrides).
 *   4. Sparse override helpers (`setModelRateOverrideField`, `clearModelRateOverrides`)
 *      and `PUT /api/settings` validation & persistence.
 *
 * Run with: node src/providers/test-pricing.js
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const cookieParser = require('cookie-parser');
const http = require('node:http');

const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const serverPricing = require('./pricingCatalog');
const anthropic = require('./anthropic');
const gemini = require('./gemini');
const openai = require('./openai');
const { extractOpenAIImageUsage } = require('./imageGen');
const settingsRoutes = require('../routes/settings');
const { errorHandler } = require('../middleware/errorHandler');
const { generateToken } = require('../middleware/authenticate');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.error(`   ✗ ${label}\n     ${err.message}`);
    failures++;
  }
}

function approxEqual(actual, expected, eps = 1e-9) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    `expected ${actual} ≈ ${expected}`
  );
}

(async () => {
  console.log('='.repeat(60));
  console.log('Model Pricing Catalog & Cost Calculator Test (U-07)');
  console.log('='.repeat(60));

  const clientUrl = pathToFileURL(path.resolve(__dirname, '../../../js/util/model-pricing.js')).href;
  const clientPricing = await import(clientUrl);

  console.log('\n1. Server <-> Client pricing module parity...');

  await check('RATE_CARD_FIELDS and BUILTIN_PRICING_RULES are byte-for-byte equivalent', () => {
    assert.deepEqual(clientPricing.RATE_CARD_FIELDS, serverPricing.RATE_CARD_FIELDS);
    assert.deepEqual(clientPricing.BUILTIN_PRICING_RULES, serverPricing.BUILTIN_PRICING_RULES);
  });

  await check('resolveEffectiveRateCard & calculateUsageCost agree across sample models and overrides', () => {
    const sampleModels = [
      ['anthropic', 'claude-sonnet-4-6-20260514'],
      ['anthropic', 'claude-opus-4-7'],
      ['google', 'gemini-3.1-pro-preview'],
      ['google', 'gemini-3.1-flash-image-preview'],
      ['google', 'imagen-4.0-generate-001'],
      ['openai', 'gpt-5.4-mini'],
      ['openai', 'gpt-image-1.5'],
      ['openai', 'gpt-6.2-sol'],
    ];
    const overrides = {
      google: { 'gemini-3.1-pro-preview': { searchPer1K: 0 } },
      openai: { 'gpt-6.2-sol': { inputPer1M: 4, outputPer1M: 16 } },
    };
    const sampleUsage = {
      inputTokens: 250_000,
      outputTokens: 80_000,
      cacheRead: 500_000,
      cacheWrite: 50_000,
      webSearchRequests: 3,
      imageInputTokens: 20_000,
      imageOutputTokens: 40_000,
      imagesGenerated: 2,
    };

    for (const [prov, mod] of sampleModels) {
      const sRes = serverPricing.resolveEffectiveRateCard(prov, mod, overrides);
      const cRes = clientPricing.resolveEffectiveRateCard(prov, mod, overrides);
      assert.deepEqual(cRes, sRes, `mismatch on ${prov}/${mod}`);

      const sCost = serverPricing.calculateUsageCost(sampleUsage, sRes.rates);
      const cCost = clientPricing.calculateUsageCost(sampleUsage, cRes.rates);
      assert.deepEqual(cCost, sCost, `cost mismatch on ${prov}/${mod}`);
    }
  });

  console.log('\n2. Snapshot matching & strict prefix boundaries...');

  await check('dated snapshots inherit family rates while specific sub-variants never collide', () => {
    const opus46 = serverPricing.getBuiltinRateCard('anthropic', 'claude-opus-4-6-20260201');
    const opus40 = serverPricing.getBuiltinRateCard('anthropic', 'claude-opus-4-20250514');
    assert.equal(opus46.inputPer1M, 5.00);
    assert.equal(opus40.inputPer1M, 15.00);

    const gpt54 = serverPricing.getBuiltinRateCard('openai', 'gpt-5.4-2026-03-01');
    const gpt54Mini = serverPricing.getBuiltinRateCard('openai', 'gpt-5.4-mini-2026-03-01');
    const gpt5 = serverPricing.getBuiltinRateCard('openai', 'gpt-5-2025-08-07');
    assert.equal(gpt54.inputPer1M, 2.50);
    assert.equal(gpt54Mini.inputPer1M, 0.75);
    assert.equal(gpt5.inputPer1M, 1.25);

    const gemFlash = serverPricing.getBuiltinRateCard('google', 'models/gemini-2.5-flash-preview-05-20');
    const gemLite = serverPricing.getBuiltinRateCard('google', 'gemini-2.5-flash-lite-preview-06-17');
    const gemImg = serverPricing.getBuiltinRateCard('google', 'gemini-2.5-flash-image-preview');
    assert.equal(gemFlash.outputPer1M, 2.50);
    assert.equal(gemFlash.imageOutputPer1M, null);
    assert.equal(gemLite.outputPer1M, 0.40);
    assert.equal(gemImg.imageOutputPer1M, 30.00);
  });

  await check('unrecognized or future models return null ("No rate set"), never fake $0.00', () => {
    const unknown = serverPricing.resolveEffectiveRateCard('openai', 'gpt-99-unknown', {});
    assert.equal(unknown.rates, null);
    assert.equal(unknown.source, 'unset');
    assert.equal(unknown.isPriced, false);

    const cost = serverPricing.calculateUsageCost({ inputTokens: 100_000, outputTokens: 20_000 }, unknown.rates);
    assert.equal(cost.priced, false);
    assert.equal(cost.totalUsd, null);
  });

  console.log('\n3. End-to-end extractUsage() -> calculateUsageCost() math...');

  await check('Anthropic, Gemini, and OpenAI cached prompts never double-charge or double-subtract cache_read', () => {
    // Anthropic: input_tokens (500k) is ALREADY uncached; cache_read = 2M; cache_write = 100k; output = 100k
    // claude-sonnet-4-6: $3/M in, $15/M out, $0.30/M cache read, $3.75/M cache write, $10/1k search
    const aUsage = anthropic.extractUsage({
      usage: {
        input_tokens: 500_000,
        output_tokens: 100_000,
        cache_read_input_tokens: 2_000_000,
        cache_creation_input_tokens: 100_000,
        server_tool_use: { web_search_requests: 2 },
      },
    });
    const aRates = serverPricing.getBuiltinRateCard('anthropic', 'claude-sonnet-4-6');
    const aCost = serverPricing.calculateUsageCost(aUsage, aRates);
    // 0.5*3 ($1.50) + 0.1*15 ($1.50) + 2.0*0.30 ($0.60) + 0.1*3.75 ($0.375) + 0.002*10 ($0.02) = $3.995
    approxEqual(aCost.totalUsd, 3.995);

    // Gemini: promptTokenCount (2.5M) INCLUDES cachedContentTokenCount (2M) -> extractUsage yields inputTokens=500k!
    // gemini-3.1-pro-preview: $2/M in, $12/M out, $0.20/M cache read
    const gUsage = gemini.extractUsage({
      usageMetadata: {
        promptTokenCount: 2_500_000,
        cachedContentTokenCount: 2_000_000,
        candidatesTokenCount: 60_000,
        thoughtsTokenCount: 40_000,
      },
    });
    assert.equal(gUsage.inputTokens, 500_000);
    const gRates = serverPricing.getBuiltinRateCard('google', 'gemini-3.1-pro-preview');
    const gCost = serverPricing.calculateUsageCost(gUsage, gRates);
    // 0.5*2 ($1.00) + 2.0*0.20 ($0.40) + 0.1*12 ($1.20) = $2.60
    approxEqual(gCost.totalUsd, 2.60);

    // OpenAI: input_tokens (2.5M) INCLUDES cached_tokens (2M) -> extractUsage yields inputTokens=500k!
    // gpt-5.4: $2.50/M in, $15/M out, $0.25/M cache read
    const oUsage = openai.extractUsage({
      usage: {
        input_tokens: 2_500_000,
        output_tokens: 100_000,
        input_tokens_details: { cached_tokens: 2_000_000 },
        output_tokens_details: { reasoning_tokens: 40_000 },
      },
    });
    assert.equal(oUsage.inputTokens, 500_000);
    const oRates = serverPricing.getBuiltinRateCard('openai', 'gpt-5.4');
    const oCost = serverPricing.calculateUsageCost(oUsage, oRates);
    // 0.5*2.50 ($1.25) + 2.0*0.25 ($0.50) + 0.1*15 ($1.50) = $3.25
    approxEqual(oCost.totalUsd, 3.25);
  });

  await check('standard multimodal vision chat bills image input tokens at inputPer1M when imageInputPer1M is null', () => {
    // gemini-2.5-flash has inputPer1M: 0.30 and imageInputPer1M: null (same rate for text & image input)
    const gVision = gemini.extractUsage({
      usageMetadata: {
        promptTokenCount: 1_000_000,
        candidatesTokenCount: 100_000,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 400_000 },
          { modality: 'IMAGE', tokenCount: 600_000 },
        ],
      },
    });
    assert.equal(gVision.inputTokens, 1_000_000);
    assert.equal(gVision.imageInputTokens, 600_000);
    const rates = serverPricing.getBuiltinRateCard('google', 'gemini-2.5-flash');
    assert.equal(rates.imageInputPer1M, null);
    const cost = serverPricing.calculateUsageCost(gVision, rates);
    // Full 1M input @ $0.30 ($0.30) + 0.1M output @ $2.50 ($0.25) = $0.55
    approxEqual(cost.totalUsd, 0.55);
  });

  await check('Nano Banana, OpenAI gpt-image-1, and flat Imagen 4 price image tokens and per-image counts accurately', () => {
    // Nano Banana 2 (gemini-3.1-flash-image-preview): $0.50/M in, $3/M text+think out, $60/M image out
    const nanoUsage = gemini.extractUsage({
      usageMetadata: {
        promptTokenCount: 100_000,
        candidatesTokenCount: 1_050_000,
        thoughtsTokenCount: 50_000,
        candidatesTokensDetails: [
          { modality: 'TEXT', tokenCount: 50_000 },
          { modality: 'IMAGE', tokenCount: 1_000_000 },
        ],
      },
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }] } }],
    });
    const nanoRates = serverPricing.getBuiltinRateCard('google', 'gemini-3.1-flash-image-preview');
    const nanoCost = serverPricing.calculateUsageCost(nanoUsage, nanoRates);
    // 0.1M in @ $0.50 ($0.05) + 0.1M text+thoughts (1.1M - 1.0M) @ $3.00 ($0.30) + 1.0M image out @ $60.00 ($60.00) = $60.35
    approxEqual(nanoCost.totalUsd, 60.35);

    // OpenAI gpt-image-1: $5/M text in, $10/M image in, $40/M image out
    const gptImgUsage = extractOpenAIImageUsage({
      usage: {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        input_tokens_details: { text_tokens: 200_000, image_tokens: 800_000, cached_tokens: 0 },
      },
    });
    const gptImgRates = serverPricing.getBuiltinRateCard('openai', 'gpt-image-1');
    const gptImgCost = serverPricing.calculateUsageCost(gptImgUsage, gptImgRates);
    // 0.2M text in @ $5 ($1.00) + 0.8M image in @ $10 ($8.00) + 1.0M image out @ $40 ($40.00) = $49.00
    approxEqual(gptImgCost.totalUsd, 49.00);

    // Imagen 4 Standard: flat $0.04 / image
    const imagenRates = serverPricing.getBuiltinRateCard('google', 'imagen-4.0-generate-001');
    const imagenCost = serverPricing.calculateUsageCost({ imagesGenerated: 3 }, imagenRates);
    approxEqual(imagenCost.totalUsd, 0.12);
  });

  console.log('\n4. Sparse overrides & PUT /api/settings validation...');

  await check('setModelRateOverrideField stores only genuine diffs ("Overrides, not copies") and cleans up on match/clear', () => {
    const map = {};
    // Matching built-in default ($3.00 on claude-sonnet-4-6) stores nothing
    clientPricing.setModelRateOverrideField(map, 'anthropic', 'claude-sonnet-4-6', 'inputPer1M', 3.00);
    assert.deepEqual(map, {});

    // Custom rate stores sparse override
    clientPricing.setModelRateOverrideField(map, 'anthropic', 'claude-sonnet-4-6', 'inputPer1M', 2.75);
    assert.deepEqual(map, { anthropic: { 'claude-sonnet-4-6': { inputPer1M: 2.75 } } });

    const resolved = clientPricing.resolveEffectiveRateCard('anthropic', 'claude-sonnet-4-6', map);
    assert.equal(resolved.source, 'custom');
    assert.equal(resolved.hasOverride, true);
    assert.equal(resolved.rates.inputPer1M, 2.75);
    assert.equal(resolved.rates.outputPer1M, 15.00, 'untouched fields keep tracking built-in');

    // Setting back to built-in 3.00 prunes the empty model & provider objects automatically
    clientPricing.setModelRateOverrideField(map, 'anthropic', 'claude-sonnet-4-6', 'inputPer1M', 3.00);
    assert.deepEqual(map, {});

    // Clearing an overridden field (nextValue === undefined) deletes the override and reverts to built-in default
    clientPricing.setModelRateOverrideField(map, 'anthropic', 'claude-sonnet-4-6', 'inputPer1M', 4.25);
    assert.equal(clientPricing.resolveEffectiveRateCard('anthropic', 'claude-sonnet-4-6', map).rates.inputPer1M, 4.25);
    clientPricing.setModelRateOverrideField(map, 'anthropic', 'claude-sonnet-4-6', 'inputPer1M', undefined);
    assert.deepEqual(map, {});
    const reverted = clientPricing.resolveEffectiveRateCard('anthropic', 'claude-sonnet-4-6', map);
    assert.equal(reverted.source, 'default');
    assert.equal(reverted.rates.inputPer1M, 3.00);

    // Explicit null clear on a built-in field records null override; clearModelRateOverrides removes it
    clientPricing.setModelRateOverrideField(map, 'google', 'gemini-3.1-pro-preview', 'searchPer1K', 0);
    clientPricing.setModelRateOverrideField(map, 'google', 'gemini-3.1-pro-preview', 'cacheReadPer1M', null);
    const cleared = clientPricing.clearModelRateOverrides(map, 'google', 'gemini-3.1-pro-preview');
    assert.equal(cleared, true);
    assert.deepEqual(map, {});

    // Prototype pollution & inherited property guards on lookup and mutators
    clientPricing.setModelRateOverrideField(map, '__proto__', 'polluted', 'inputPer1M', 9);
    clientPricing.setModelRateOverrideField(map, 'openai', 'constructor', 'inputPer1M', 9);
    clientPricing.setModelRateOverrideField(map, 'openai', 'gpt-5.4', 'toString', 9);
    assert.deepEqual(map, {});
    assert.equal(serverPricing.getModelRateOverride('__proto__', 'toString', {}), null);
    assert.equal(clientPricing.getModelRateOverride('openai', 'toString', { openai: {} }), null);
  });

  await check('overriding perImage on a token-billed image model (or imageOutputPer1M on flat Imagen) switches billing mode cleanly', () => {
    // gemini-2.5-flash-image has builtin imageOutputPer1M: 30, perImage: null
    const overrides = { google: { 'gemini-2.5-flash-image': { perImage: 0.05 } } };
    const sResolved = serverPricing.resolveEffectiveRateCard('google', 'gemini-2.5-flash-image', overrides);
    const cResolved = clientPricing.resolveEffectiveRateCard('google', 'gemini-2.5-flash-image', overrides);
    assert.deepEqual(sResolved, cResolved);
    assert.equal(sResolved.rates.perImage, 0.05);
    assert.equal(sResolved.rates.imageOutputPer1M, null, 'builtin imageOutputPer1M cleared when user overrides perImage');

    const cost = serverPricing.calculateUsageCost(
      { inputTokens: 0, outputTokens: 1_290, imageOutputTokens: 1_290, imagesGenerated: 2 },
      sResolved.rates
    );
    approxEqual(cost.totalUsd, 0.10);

    // Conversely, overriding imageOutputPer1M on flat Imagen 4 clears builtin perImage
    const imgOverrides = { google: { 'imagen-4.0-generate-001': { imageOutputPer1M: 40 } } };
    const imgResolved = serverPricing.resolveEffectiveRateCard('google', 'imagen-4.0-generate-001', imgOverrides);
    assert.equal(imgResolved.rates.perImage, null);
    assert.equal(imgResolved.rates.imageOutputPer1M, 40);
  });

  await check('PUT /api/settings persists valid modelPricing overrides and rejects invalid shapes with 400', async () => {
    const db = getDb();
    const user = dal.createUser({ googleId: `pricing-u07-${Date.now()}`, email: 'u07@test.local' });
    const token = generateToken({ userId: user.id, email: user.email, displayName: 'U07' });

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/settings', settingsRoutes);
    app.use(errorHandler);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const reqJson = (method, body) => new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : '';
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/settings',
        method,
        headers: {
          Cookie: `token=${token}`,
          ...(body !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(payload);
      req.end();
    });

    try {
      const okPut = await reqJson('PUT', {
        modelPricing: {
          google: { 'gemini-3.1-pro-preview': { searchPer1K: 0 } },
          openai: { 'gpt-6.2-sol': { inputPer1M: 4.5, outputPer1M: 18 }, 'empty-model': {} },
        },
      });
      assert.equal(okPut.status, 200);
      assert.deepEqual(okPut.body.modelPricing, {
        google: { 'gemini-3.1-pro-preview': { searchPer1K: 0 } },
        openai: { 'gpt-6.2-sol': { inputPer1M: 4.5, outputPer1M: 18 } },
      });

      const okGet = await reqJson('GET');
      assert.equal(okGet.status, 200);
      assert.equal(okGet.body.modelPricing.openai['gpt-6.2-sol'].inputPer1M, 4.5);

      // Negative rate -> 400
      const negPut = await reqJson('PUT', {
        modelPricing: { openai: { 'gpt-5.4': { inputPer1M: -1 } } },
      });
      assert.equal(negPut.status, 400);

      // Unknown rate field -> 400
      const badFieldPut = await reqJson('PUT', {
        modelPricing: { openai: { 'gpt-5.4': { mysteryFee: 5 } } },
      });
      assert.equal(badFieldPut.status, 400);

      // String instead of number -> 400
      const strPut = await reqJson('PUT', {
        modelPricing: { openai: { 'gpt-5.4': { inputPer1M: '2.50' } } },
      });
      assert.equal(strPut.status, 400);

      // Duplicate provider key after trimming -> 400
      const dupProvPut = await reqJson('PUT', {
        modelPricing: {
          openai: { 'gpt-5.4': { inputPer1M: 2 } },
          ' openai ': { 'gpt-5.4-mini': { inputPer1M: 0.5 } },
        },
      });
      assert.equal(dupProvPut.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
      closeDb();
    }
  });

  console.log('\n5. U-10 current-gen coverage & CLI pricing audit...');

  await check('current-gen Anthropic, Google, and OpenAI models resolve with client/server parity', () => {
    const cases = [
      // Anthropic 4.8 / 5.x / Fable
      ['anthropic', 'claude-opus-4-8', { inputPer1M: 5.00, outputPer1M: 25.00 }],
      ['anthropic', 'claude-opus-5-6', { inputPer1M: 4.00, outputPer1M: 20.00 }],
      ['anthropic', 'claude-sonnet-5-6', { inputPer1M: 2.00, outputPer1M: 10.00 }],
      ['anthropic', 'claude-haiku-5-5', { inputPer1M: 0.10, outputPer1M: 0.50 }],
      ['anthropic', 'claude-fable-5-2', { inputPer1M: 8.00, outputPer1M: 40.00 }],
      // Google 3.5-3.8 / 4 / Nano Banana 3 / Omni
      ['google', 'gemini-3.5-flash-lite', { inputPer1M: 0.30, outputPer1M: 2.50 }],
      ['google', 'gemini-3.8-flash', { inputPer1M: 1.50, outputPer1M: 7.50 }],
      ['google', 'gemini-4-argon', { inputPer1M: 4.00, outputPer1M: 20.00 }],
      ['google', 'gemini-4-neon', { inputPer1M: 3.00, outputPer1M: 15.00 }],
      ['google', 'gemini-4-hydrogen', { inputPer1M: 1.50, outputPer1M: 7.50 }],
      ['google', 'gemini-nano-banana-3', { inputPer1M: 0.50, imageOutputPer1M: 30.00 }],
      ['google', 'gemini-omni-1.2-flash', { inputPer1M: 1.50, outputPer1M: 9.00 }],
      // OpenAI 5.5 / 5.6 / 6.x / GPT-Image 2.x
      ['openai', 'gpt-5.5', { inputPer1M: 5.00, outputPer1M: 30.00 }],
      ['openai', 'gpt-5.6-sol', { inputPer1M: 5.00, outputPer1M: 30.00 }],
      ['openai', 'gpt-6-luna', { inputPer1M: 0.10, outputPer1M: 0.50 }],
      ['openai', 'gpt-6.1-terra-healthcare', { inputPer1M: 1.00, outputPer1M: 5.00 }],
      ['openai', 'gpt-6.2-sol', { inputPer1M: 2.00, outputPer1M: 10.00 }],
      ['openai', 'gpt-6.3-astra', { inputPer1M: 8.00, outputPer1M: 40.00 }],
      ['openai', 'gpt-image-2.6-sunburst', { inputPer1M: 5.00, imageOutputPer1M: 30.00 }],
    ];

    for (const [prov, id, expected] of cases) {
      const s = serverPricing.getBuiltinRateCard(prov, id);
      const c = clientPricing.getBuiltinRateCard(prov, id);
      assert.ok(s, `expected server rate card for ${prov}/${id}`);
      assert.deepEqual(s, c, `client/server parity for ${prov}/${id}`);
      for (const [field, val] of Object.entries(expected)) {
        assert.equal(s[field], val, `${prov}/${id}.${field}`);
      }
    }
  });

  await check('auditProviderModels flags unpriced models and reports matched prefixes cleanly', () => {
    const { auditProviderModels } = require('../scripts/audit-pricing');
    const report = auditProviderModels('openai', [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', role: 'chat' },
      { id: 'gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', role: 'image' },
      { id: 'gpt-future-99', name: 'GPT Future 99', role: 'chat' },
    ], { pricingCatalog: serverPricing, providerModule: openai });

    assert.equal(report.total, 3);
    assert.equal(report.pricedCount, 2);
    assert.equal(report.unpricedCount, 1);
    assert.equal(report.priced[0].matchedPrefix, 'gpt-6.2-sol');
    assert.equal(report.priced[1].matchedPrefix, 'gpt-image-2.6');
    assert.equal(report.unpriced[0].id, 'gpt-future-99');
  });

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.error(`FAILED: ${failures} pricing check(s) failed`);
    process.exit(1);
  }
  console.log('All U-07 / U-10 model pricing tests passed!');
  console.log('='.repeat(60));
})();
