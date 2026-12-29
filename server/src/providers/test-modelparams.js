/**
 * Model-parameter tests (F-01)
 *
 * Headless assertions over how buildRequestBody translates a model profile's
 * sampling parameters into each provider's native body. Pure unit tests — no
 * network, no DB.
 *
 * The reason this file exists: Anthropic rejects `temperature` and `top_p` in
 * the same request (Claude 4.5+), and the STOCK profile enables both, so every
 * Anthropic send failed with a 400 until the guard landed. See
 * docs/design/REFACTOR_PLAN.md (F-01).
 *
 * Run: node src/providers/test-modelparams.js (part of `npm test`).
 */

const assert = require('node:assert');

const anthropic = require('./anthropic');
const gemini = require('./gemini');
const openai = require('./openai');
const registry = require('./registry');
const capabilities = require('./capabilities');

let failures = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${label}`);
    console.error(`     ${err.message}`);
  }
}

// The defaults a fresh model profile ships with (app.js CONFIG) — the exact
// combination that was failing.
const STOCK = {
  temperature: 1,
  topP: 0.95,
  topK: 40,
  maxTokens: 8192,
  stopSequences: [],
  temperatureEnabled: true,
  topPEnabled: true,
  topKEnabled: true,
};

const base = (modelParams) => ({
  model: 'claude-haiku-4-5-20251001',
  messages: [{ role: 'user', content: 'hi' }],
  modelParams,
});

console.log('='.repeat(60));
console.log('Model-parameter Test (F-01)');
console.log('='.repeat(60));

// ---------------------------------------------------------------------------
console.log('\n1. Anthropic: temperature and top_p are mutually exclusive...');

check('stock profile sends temperature, NOT top_p', () => {
  const body = anthropic.buildRequestBody(base(STOCK));
  assert.strictEqual(body.temperature, 1);
  assert.ok(!('top_p' in body), 'top_p must be absent when temperature is sent');
});

check('temperature disabled → top_p is sent instead', () => {
  const body = anthropic.buildRequestBody(base({ ...STOCK, temperatureEnabled: false }));
  assert.ok(!('temperature' in body));
  assert.strictEqual(body.top_p, 0.95);
});

check('both disabled → neither is sent', () => {
  const body = anthropic.buildRequestBody(
    base({ ...STOCK, temperatureEnabled: false, topPEnabled: false })
  );
  assert.ok(!('temperature' in body));
  assert.ok(!('top_p' in body));
});

check('temperature 0 still counts as set and still suppresses top_p', () => {
  // Guards the falsy trap: 0 is a legitimate temperature, so the check must be
  // `=== undefined`, not truthiness.
  const body = anthropic.buildRequestBody(base({ ...STOCK, temperature: 0 }));
  assert.strictEqual(body.temperature, 0);
  assert.ok(!('top_p' in body), 'temperature 0 must still suppress top_p');
});

check('absent temperature value (toggle on, no number) falls through to top_p', () => {
  const params = { ...STOCK };
  delete params.temperature;
  const body = anthropic.buildRequestBody(base(params));
  assert.ok(!('temperature' in body));
  assert.strictEqual(body.top_p, 0.95);
});

// ---------------------------------------------------------------------------
console.log('\n2. Anthropic: the guard touches nothing else...');

check('top_k rides alongside temperature (not mutually exclusive)', () => {
  const body = anthropic.buildRequestBody(base(STOCK));
  assert.strictEqual(body.top_k, 40);
});

check('top_k respects its own toggle', () => {
  const body = anthropic.buildRequestBody(base({ ...STOCK, topKEnabled: false }));
  assert.ok(!('top_k' in body));
});

check('stop_sequences unaffected', () => {
  const body = anthropic.buildRequestBody(base({ ...STOCK, stopSequences: ['END'] }));
  assert.deepStrictEqual(body.stop_sequences, ['END']);
});

check('max_tokens unaffected', () => {
  const body = anthropic.buildRequestBody(base(STOCK));
  assert.strictEqual(body.max_tokens, 8192);
});

check('streaming body is guarded identically', () => {
  const body = anthropic.buildRequestBody({ ...base(STOCK), stream: true });
  assert.strictEqual(body.stream, true);
  assert.strictEqual(body.temperature, 1);
  assert.ok(!('top_p' in body), 'the stream path must get the same guard');
});

// ---------------------------------------------------------------------------
console.log('\n3. Anthropic: extended thinking constrains sampling...');

// Live-confirmed 2026-07-31: the stock profile plus thinkingEnabled returned a
// hard 400, "`top_k` must be unset when thinking is enabled". Since every model
// ships topK: 40 enabled, ticking extended thinking broke EVERY send.
const THINKING = { ...STOCK, anthropic: { thinkingEnabled: true, thinkingBudget: 4000 } };

check('thinking on → top_k is dropped (this was the 400)', () => {
  const body = anthropic.buildRequestBody(base(THINKING));
  assert.deepStrictEqual(body.thinking, { type: 'enabled', budget_tokens: 4000 });
  assert.ok(!('top_k' in body), 'top_k must be unset when thinking is enabled');
});

check('thinking on → top_p is dropped even when temperature is off', () => {
  const body = anthropic.buildRequestBody(base({ ...THINKING, temperatureEnabled: false }));
  assert.ok(!('top_p' in body), 'top_p must be unset when thinking is enabled');
});

check('thinking on → a non-1 temperature is dropped, not sent', () => {
  const body = anthropic.buildRequestBody(base({ ...THINKING, temperature: 0.3 }));
  assert.ok(!('temperature' in body), 'thinking requires temperature 1; drop rather than 400');
});

check('thinking on → temperature 1 is still allowed through', () => {
  const body = anthropic.buildRequestBody(base(THINKING));
  assert.strictEqual(body.temperature, 1);
});

check('thinking OFF → sampling params are untouched', () => {
  const body = anthropic.buildRequestBody(base(STOCK));
  assert.strictEqual(body.top_k, 40);
  assert.ok(!('thinking' in body));
});

check('thinking guard applies on the streaming path too', () => {
  const body = anthropic.buildRequestBody({ ...base(THINKING), stream: true });
  assert.ok(!('top_k' in body), 'the stream path must get the same guard');
});

// ---------------------------------------------------------------------------
console.log('\n4. Anthropic: current-generation models take no sampling params...');

// Live-confirmed 2026-10-15: claude-haiku-5-5 with the stock profile returned
// a 400, "`top_k` is deprecated for this model". Claude 4.7+ reject
// temperature/top_p/top_k and `budget_tokens` thinking outright.
const current = (modelParams, model = 'claude-haiku-5-5') => ({ ...base(modelParams), model });

check('generation detection: 4.7+ current, 4.6 and older not', () => {
  const yes = ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5',
    'claude-opus-4-7', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-opus-5'];
  const no = ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5-20251001',
    'claude-opus-4-20250514', 'claude-3-5-sonnet-20241022', 'my-custom-model', '', undefined];
  for (const id of yes) assert.ok(anthropic.isCurrentGenerationModel(id), `${id} should be current`);
  for (const id of no) assert.ok(!anthropic.isCurrentGenerationModel(id), `${id} should be older`);
});

check('stock profile on a current model → no temperature, top_p or top_k (this was the 400)', () => {
  const body = anthropic.buildRequestBody(current(STOCK));
  for (const k of ['temperature', 'top_p', 'top_k']) assert.ok(!(k in body), `${k} must be absent`);
  assert.strictEqual(body.max_tokens, 8192);
});

check('thinking on a current model → adaptive, never budget_tokens', () => {
  const body = anthropic.buildRequestBody(current(THINKING, 'claude-opus-5-5'));
  assert.deepStrictEqual(body.thinking, { type: 'adaptive' });
});

check('thinking off on a current model → no thinking field (model default)', () => {
  const body = anthropic.buildRequestBody(current(STOCK));
  assert.ok(!('thinking' in body));
});

check('stop_sequences still sent on a current model', () => {
  const body = anthropic.buildRequestBody(current({ ...STOCK, stopSequences: ['END'] }));
  assert.deepStrictEqual(body.stop_sequences, ['END']);
});

check('streaming body on a current model is guarded identically', () => {
  const body = anthropic.buildRequestBody({ ...current(STOCK), stream: true });
  assert.ok(!('top_k' in body) && !('temperature' in body) && body.stream === true);
});

// ---------------------------------------------------------------------------
console.log('\n5. Gemini: no such restriction — both still sent...');

check('gemini sends temperature AND topP together', () => {
  const body = gemini.buildRequestBody({
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
    modelParams: STOCK,
  });
  assert.strictEqual(body.generationConfig.temperature, 1);
  assert.strictEqual(body.generationConfig.topP, 0.95);
  assert.strictEqual(body.generationConfig.topK, 40);
});

// ---------------------------------------------------------------------------
console.log('\n5b. Gemini 3.5+: no sampling params, prefill or thinking budget...');

// Google (Gemini 3.6 / 4 docs): temperature/top_p/top_k are ignored and will be
// a 400 in future generations; a trailing model turn is a 400 now;
// thinking_budget is deprecated for thinking_level.
const gem = (model, extra = {}) => gemini.buildRequestBody({
  model, messages: [{ role: 'user', content: 'hi' }], modelParams: STOCK, ...extra,
});
const BUDGET = { ...STOCK, google: { thinkingApi: 'budget', thinkingBudget: 2048 } };
const LEVEL = { ...STOCK, google: { thinkingApi: 'level', thinkingLevel: 'high' } };

check('generation detection: 3.5+ current, 3.1 and older not', () => {
  const yes = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-argon'];
  const no = ['gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-2.5-pro', 'gemini-2.5-flash',
    'gemini-flash-latest', 'claude-opus-5-5', '', undefined];
  for (const id of yes) assert.ok(gemini.isCurrentGenerationModel(id), `${id} should be current`);
  for (const id of no) assert.ok(!gemini.isCurrentGenerationModel(id), `${id} should be older`);
});

check('current Gemini: no temperature, topP or topK; stop sequences kept', () => {
  const { generationConfig: gc } = gem('gemini-3.8-flash', { modelParams: { ...STOCK, stopSequences: ['END'] } });
  for (const k of ['temperature', 'topP', 'topK']) assert.ok(!(k in gc), `${k} must be absent`);
  assert.deepStrictEqual(gc.stopSequences, ['END']);
  assert.strictEqual(gc.maxOutputTokens, 8192);
});

check('current Gemini: prefill dropped; older Gemini keeps it', () => {
  const last = (b) => b.contents[b.contents.length - 1].role;
  assert.strictEqual(last(gem('gemini-4-argon', { prefill: 'Sure,' })), 'user');
  assert.strictEqual(last(gem('gemini-2.5-flash', { prefill: 'Sure,' })), 'model');
});

check('current Gemini: a stored budget is dropped, a level is sent', () => {
  assert.ok(!('thinkingConfig' in gem('gemini-3.8-flash', { modelParams: BUDGET }).generationConfig));
  assert.deepStrictEqual(gem('gemini-3.8-flash', { modelParams: LEVEL }).generationConfig.thinkingConfig,
    { thinkingLevel: 'high' });
  assert.deepStrictEqual(gem('gemini-2.5-flash', { modelParams: BUDGET }).generationConfig.thinkingConfig,
    { thinkingBudget: 2048 });
});

// ---------------------------------------------------------------------------
console.log('\n6. Anthropic: prefill is dropped for Claude 4.6+...');

// Claude 4.6 and later return a 400 for a trailing assistant message. The
// model view hides the field for them; this keeps a stored value from failing
// every send anyway.
const withPrefill = (model) => ({ ...base(STOCK), model, prefill: 'Sure,' });
const lastRole = (body) => body.messages[body.messages.length - 1].role;

check('prefill sent on Claude 4.5 and older', () => {
  assert.strictEqual(lastRole(anthropic.buildRequestBody(withPrefill('claude-haiku-4-5-20251001'))), 'assistant');
  assert.strictEqual(lastRole(anthropic.buildRequestBody(withPrefill('claude-3-5-sonnet-20241022'))), 'assistant');
});

check('prefill dropped on Claude 4.6 and current models', () => {
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-haiku-5-5', 'claude-fable-5-1']) {
    assert.strictEqual(lastRole(anthropic.buildRequestBody(withPrefill(id))), 'user', `${id} must get no prefill`);
  }
});

// ---------------------------------------------------------------------------
// 7. The model view's copy of the rule (js/util/model-rules.js) must agree
// with the server's. It's a browser ES module with no imports, so it loads
// here from a data: URL — that works on any Node version, whatever the
// package's module type.
const IDS = ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5',
  'claude-opus-5', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-sonnet-4-6',
  'claude-opus-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-20250514',
  'claude-opus-4-1-20250805', 'claude-3-5-sonnet-20241022', 'claude-3-7-sonnet-latest',
  'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite',
  'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash',
  'gemini-4-argon', 'gemini-flash-latest',
  'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'chatgpt-4o-latest',
  'o1', 'o1-pro', 'o3', 'o3-mini', 'o4-mini',
  'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat-latest', 'gpt-5.1', 'gpt-5.2', 'gpt-6', 'gpt-6.2-sol', 'gpt-6-luna',
  'gemini-2.5-flash-image', 'gemini-3.1-flash-image-preview', 'nano-banana-3',
  'imagen-3.0-generate-002', 'imagen-4.0-generate-001',
  'gpt-image-1', 'gpt-image-1.5', 'gpt-image-1-mini', 'dall-e-3',
  'my-custom-model', '', undefined];

(async () => {
  console.log('\n7. The model view agrees with the server on every id...');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.resolve(__dirname, '../../../js/util/model-rules.js'), 'utf8');
  const client = await import(`data:text/javascript,${encodeURIComponent(src)}`);

  check('Claude current generation: client === server', () => {
    for (const id of IDS) {
      assert.strictEqual(client.isCurrentClaude(id), anthropic.isCurrentGenerationModel(id), String(id));
    }
  });
  check('Claude prefill: client === server', () => {
    for (const id of IDS) {
      assert.strictEqual(client.claudeAcceptsPrefill(id), anthropic.acceptsPrefill(id), String(id));
    }
  });
  check('Claude effort & max effort: client === server', () => {
    for (const id of IDS) {
      assert.strictEqual(client.claudeSupportsEffort(id), anthropic.supportsEffort(id), `effort:${id}`);
      assert.strictEqual(client.claudeSupportsMaxEffort(id), anthropic.supportsMaxEffort(id), `maxEffort:${id}`);
    }
  });
  check('Anthropic output_config.effort, service_tier, and speed', () => {
    const opus = anthropic.buildRequestBody({
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: { anthropic: { effort: 'max', serviceTier: 'standard_only', speed: 'fast' } },
    });
    assert.deepStrictEqual(opus.output_config, { effort: 'max' });
    assert.strictEqual(opus.service_tier, 'standard_only');
    assert.strictEqual(opus.speed, 'fast');

    // Non-Opus drops stale effort: 'max' rather than 400ing
    const sonnet = anthropic.buildRequestBody({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: { anthropic: { effort: 'max', serviceTier: 'auto', speed: 'standard' } },
    });
    assert.strictEqual(sonnet.output_config, undefined);
    assert.strictEqual(sonnet.service_tier, undefined);
    assert.strictEqual(sonnet.speed, undefined);

    // Claude 4.5 omits effort entirely
    const old = anthropic.buildRequestBody({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: { anthropic: { effort: 'high' } },
    });
    assert.strictEqual(old.output_config, undefined);
  });
  check('Gemini mediaResolution, seed, presencePenalty, frequencyPenalty', () => {
    const body = gemini.buildRequestBody({
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: {
        google: {
          mediaResolution: 'MEDIA_RESOLUTION_HIGH',
          seedEnabled: true,
          seed: 42,
          presencePenaltyEnabled: true,
          presencePenalty: 0.4,
          frequencyPenaltyEnabled: true,
          frequencyPenalty: -0.2,
        },
      },
    });
    assert.strictEqual(body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
    assert.strictEqual(body.generationConfig.seed, 42);
    assert.strictEqual(body.generationConfig.presencePenalty, 0.4);
    assert.strictEqual(body.generationConfig.frequencyPenalty, -0.2);

    const offBody = gemini.buildRequestBody({
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: {
        google: {
          mediaResolution: 'default',
          seedEnabled: false,
          seed: 42,
          presencePenaltyEnabled: false,
          presencePenalty: 0.5,
          frequencyPenaltyEnabled: false,
          frequencyPenalty: 0.5,
        },
      },
    });
    assert.strictEqual(offBody.generationConfig.mediaResolution, undefined);
    assert.strictEqual(offBody.generationConfig.seed, undefined);
    assert.strictEqual(offBody.generationConfig.presencePenalty, undefined);
    assert.strictEqual(offBody.generationConfig.frequencyPenalty, undefined);
  });
  check('Gemini current generation: client === server', () => {
    for (const id of IDS) {
      assert.strictEqual(client.isCurrentGemini(id), gemini.isCurrentGenerationModel(id), String(id));
    }
  });
  check('OpenAI model rules: client === server on every id & effort', () => {
    for (const id of IDS) {
      assert.strictEqual(client.isOpenAIReasoningModel(id), openai.isReasoningModel(id), `reasoning:${id}`);
      assert.strictEqual(client.isOpenAIGpt5Plus(id), openai.isGpt5PlusModel(id), `gpt5Plus:${id}`);
      assert.strictEqual(client.isOpenAIGpt6Plus(id), openai.isGpt6PlusModel(id), `gpt6Plus:${id}`);
      assert.strictEqual(client.openaiSupportsNoneEffort(id), openai.supportsNoneEffort(id), `noneEffort:${id}`);
      assert.strictEqual(client.openaiSupportsCacheRetention(id), openai.supportsCacheRetention(id), `cacheRet:${id}`);
      for (const effort of [undefined, 'default', 'none', 'medium', 'high']) {
        assert.strictEqual(
          client.openaiSupportsSampling(id, effort),
          openai.supportsSampling(id, effort),
          `sampling:${id}:${effort}`
        );
      }
    }
  });

  // MM-01: Model capabilities & role parity (client js/util/model-rules.js === server capabilities.js)
  check('Model capabilities & roles: client === server for every provider & id', () => {
    for (const provider of ['anthropic', 'google', 'openai', 'other', '']) {
      for (const id of IDS) {
        assert.deepStrictEqual(
          client.getModelCapabilities(provider, id),
          capabilities.getModelCapabilities(provider, id),
          `caps:${provider}:${id}`
        );
        assert.strictEqual(
          client.isPureImageModel(provider, id),
          capabilities.isPureImageModel(provider, id),
          `pureImg:${provider}:${id}`
        );
        assert.strictEqual(
          client.isNativeImageChatModel(provider, id),
          capabilities.isNativeImageChatModel(provider, id),
          `nativeImg:${provider}:${id}`
        );
        assert.strictEqual(
          client.isImageCapableModel(provider, id),
          capabilities.isImageCapableModel(provider, id),
          `imgCapable:${provider}:${id}`
        );
      }
    }
  });

  check('Model capabilities: expected provider & role classification (MM-01)', () => {
    assert.deepStrictEqual(capabilities.getModelCapabilities('anthropic', 'claude-opus-5-5'), {
      role: 'chat', vision: true, pdf: true, audio: false, video: false, imageGen: false, referenceImage: false,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('google', 'gemini-4-argon'), {
      role: 'chat', vision: true, pdf: true, audio: true, video: true, imageGen: false, referenceImage: false,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('google', 'gemini-3.1-flash-image-preview'), {
      role: 'chat', vision: true, pdf: true, audio: true, video: true, imageGen: true, referenceImage: true,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('google', 'imagen-4.0-generate-001'), {
      role: 'image', vision: false, pdf: false, audio: false, video: false, imageGen: true, referenceImage: false,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('openai', 'gpt-6.2-sol'), {
      role: 'chat', vision: true, pdf: true, audio: false, video: false, imageGen: false, referenceImage: false,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('openai', 'gpt-image-1.5'), {
      role: 'image', vision: false, pdf: false, audio: false, video: false, imageGen: true, referenceImage: true,
    });
    assert.deepStrictEqual(capabilities.getModelCapabilities('openai', 'dall-e-3'), {
      role: 'image', vision: false, pdf: false, audio: false, video: false, imageGen: true, referenceImage: false,
    });
  });

  check('checkAttachmentSupport gates unsupported media clearly (MM-01)', () => {
    const claude = client.getModelCapabilities('anthropic', 'claude-opus-5-5');
    const gem = client.getModelCapabilities('google', 'gemini-4-argon');
    const oai = client.getModelCapabilities('openai', 'gpt-6.2-sol');
    assert.strictEqual(client.checkAttachmentSupport(claude, 'image').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(claude, 'pdf').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(claude, 'video').supported, false);
    assert.strictEqual(client.checkAttachmentSupport(claude, 'audio').supported, false);
    assert.strictEqual(client.checkAttachmentSupport(claude, 'code').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(gem, 'video').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(gem, 'audio').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(oai, 'pdf').supported, true);
    assert.strictEqual(client.checkAttachmentSupport(oai, 'video').supported, false);
  });

  check('Provider discovery includes pure image models with role=image (MM-01)', () => {
    assert.strictEqual(openai.isImageModelId('gpt-image-1'), true);
    assert.strictEqual(openai.isImageModelId('gpt-image-1.5'), true);
    assert.strictEqual(openai.isImageModelId('dall-e-3'), true);
    assert.strictEqual(openai.isImageModelId('gpt-6.2-sol'), false);
    assert.strictEqual(openai.isImageModelId('ft:gpt-image-1:org'), false);
    assert.strictEqual(openai.formatModelDisplayName('gpt-image-1.5'), 'GPT Image 1.5');
    assert.strictEqual(openai.formatModelDisplayName('gpt-image-1-mini'), 'GPT Image 1 Mini');
    assert.strictEqual(openai.formatModelDisplayName('dall-e-3'), 'DALL-E 3');
    assert.strictEqual(gemini.isSelectableModel({ name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] }), true);
    assert.strictEqual(gemini.isSelectableModel({ name: 'models/imagen-4.0-generate-001', supportedGenerationMethods: ['predict'] }), true);
    assert.strictEqual(gemini.isSelectableModel({ name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }), false);
  });

  // ---------------------------------------------------------------------------
  console.log('\n8. Aux model params (AX-02): minimal reasoning + headroom...');

  check('Gemini 2.5 Flash honors explicit thinkingBudget: 0; current-gen drops it', () => {
    const zeroBudget = { ...STOCK, google: { thinkingApi: 'budget', thinkingBudget: 0 } };
    assert.deepStrictEqual(
      gem('gemini-2.5-flash', { modelParams: zeroBudget }).generationConfig.thinkingConfig,
      { thinkingBudget: 0 }
    );
    assert.ok(!('thinkingConfig' in gem('gemini-3.8-flash', { modelParams: zeroBudget }).generationConfig));
  });

  check('OpenAI aux params pick lowest supported reasoning effort per family', () => {
    const nonReasoning = openai.buildRequestBody({
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('openai', 'gpt-4.1'),
    });
    assert.strictEqual(nonReasoning.max_output_tokens, 512);
    assert.strictEqual(nonReasoning.temperature, 0);
    assert.ok(!('reasoning' in nonReasoning));

    const gpt52 = openai.buildRequestBody({
      model: 'gpt-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('openai', 'gpt-5.2'),
    });
    assert.deepStrictEqual(gpt52.reasoning, { effort: 'none' });
    assert.strictEqual(gpt52.temperature, 0);
    assert.strictEqual(gpt52.max_output_tokens, 512);

    const gpt5Mini = openai.buildRequestBody({
      model: 'gpt-5-mini',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('openai', 'gpt-5-mini'),
    });
    assert.deepStrictEqual(gpt5Mini.reasoning, { effort: 'minimal' });
    assert.ok(!('temperature' in gpt5Mini));

    for (const id of ['gpt-6-luna', 'o4-mini']) {
      const body = openai.buildRequestBody({
        model: id,
        messages: [{ role: 'user', content: 'hi' }],
        modelParams: registry.buildAuxModelParams('openai', id),
      });
      assert.deepStrictEqual(body.reasoning, { effort: 'low' }, `${id} should use low effort`);
      assert.ok(!('temperature' in body), `${id} should omit temperature`);
    }
  });

  check('Gemini aux params pick lowest thinking config per generation', () => {
    for (const id of ['gemini-3.8-flash', 'gemini-4-argon']) {
      const body = gemini.buildRequestBody({
        model: id,
        messages: [{ role: 'user', content: 'hi' }],
        modelParams: registry.buildAuxModelParams('google', id),
      });
      assert.deepStrictEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'low' }, id);
      assert.ok(!('temperature' in body.generationConfig), `${id} omits temperature`);
      assert.strictEqual(body.generationConfig.maxOutputTokens, 512);
    }

    const gem3Preview = gemini.buildRequestBody({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-3-flash-preview'),
    });
    assert.deepStrictEqual(gem3Preview.generationConfig.thinkingConfig, { thinkingLevel: 'low' });

    const gem25Flash = gemini.buildRequestBody({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-2.5-flash'),
    });
    assert.deepStrictEqual(gem25Flash.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.strictEqual(gem25Flash.generationConfig.temperature, 0);

    const gem25Pro = gemini.buildRequestBody({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-2.5-pro'),
    });
    assert.deepStrictEqual(gem25Pro.generationConfig.thinkingConfig, { thinkingBudget: 128 });

    const gem20Flash = gemini.buildRequestBody({
      model: 'gemini-2.0-flash',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-2.0-flash'),
    });
    assert.ok(!('thinkingConfig' in gem20Flash.generationConfig));
    assert.strictEqual(gem20Flash.generationConfig.temperature, 0);
  });

  check('Anthropic & fallback providers get safe defaults without thinking', () => {
    const haiku45 = anthropic.buildRequestBody({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('anthropic', 'claude-haiku-4-5-20251001'),
    });
    assert.strictEqual(haiku45.max_tokens, 512);
    assert.strictEqual(haiku45.temperature, 0);
    assert.ok(!('thinking' in haiku45));

    const haiku55 = anthropic.buildRequestBody({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('anthropic', 'claude-haiku-5-5'),
    });
    assert.strictEqual(haiku55.max_tokens, 512);
    assert.ok(!('thinking' in haiku55));

    assert.deepStrictEqual(
      registry.buildAuxModelParams({}, 'openrouter/some-model'),
      { maxTokens: 512, temperature: 0, temperatureEnabled: true }
    );
  });

  check('buildAuxModelParams forwards optional temperature override while respecting model guards (EX-01)', () => {
    const gpt41 = openai.buildRequestBody({
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('openai', 'gpt-4.1', { temperature: 0.35 }),
    });
    assert.strictEqual(gpt41.temperature, 0.35);

    const gpt6 = openai.buildRequestBody({
      model: 'gpt-6-luna',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('openai', 'gpt-6-luna', { temperature: 0.35 }),
    });
    assert.ok(!('temperature' in gpt6), 'GPT-6 reasoning mode still omits temperature');

    const gem25 = gemini.buildRequestBody({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-2.5-flash', { temperature: 0.35 }),
    });
    assert.strictEqual(gem25.generationConfig.temperature, 0.35);

    const gem38 = gemini.buildRequestBody({
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('google', 'gemini-3.8-flash', { temperature: 0.35 }),
    });
    assert.ok(!('temperature' in gem38.generationConfig), 'Gemini 3.8 still omits temperature');

    const haiku45 = anthropic.buildRequestBody({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('anthropic', 'claude-haiku-4-5-20251001', { temperature: 0.35 }),
    });
    assert.strictEqual(haiku45.temperature, 0.35);

    const haiku55 = anthropic.buildRequestBody({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      modelParams: registry.buildAuxModelParams('anthropic', 'claude-haiku-5-5', { temperature: 0.35 }),
    });
    assert.ok(!('temperature' in haiku55), 'Claude 5.5 still omits temperature');

    assert.deepStrictEqual(
      registry.buildAuxModelParams({}, 'openrouter/some-model', { temperature: 0.35 }),
      { maxTokens: 512, temperature: 0.35, temperatureEnabled: true }
    );
  });

  console.log('');
  if (failures > 0) {
    console.error(`${failures} model-parameter test(s) FAILED`);
    process.exit(1);
  }
  console.log('='.repeat(60));
  console.log('All model-parameter tests passed!');
  console.log('='.repeat(60));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
