/**
 * OpenAI Provider Unit Tests (OA-01, docs/design/OPENAI_PROVIDER_DESIGN.md)
 *
 * Covers request body building, model classification rules, attachment
 * translation (images + PDFs), usage normalisation, chat result formatting,
 * error mapping, model catalog filtering, and registry wiring.
 *
 * Run with: node src/providers/test-openai.js
 */

const assert = require('node:assert');
const openai = require('./openai');
const { getProviderModule, IMPLEMENTED_PROVIDER_IDS } = require('./registry');

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.log(`   ✗ ${label}`);
    console.log(`      ${err.message}`);
    failures++;
  }
}

console.log('='.repeat(60));
console.log('OpenAI Responses API Provider Test (OA-01)');
console.log('='.repeat(60));

// ---------------------------------------------------------------------------
console.log('\n1. Registry wiring...');

check('openai is registered in providers/registry.js', () => {
  assert.ok(IMPLEMENTED_PROVIDER_IDS.includes('openai'));
  assert.strictEqual(getProviderModule('openai'), openai);
});

// ---------------------------------------------------------------------------
console.log('\n2. Model classification rules...');

check('identifies reasoning models (o-series and GPT-5+, excluding -chat aliases)', () => {
  for (const id of ['o1', 'o1-pro', 'o3', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.1', 'gpt-5.2', 'gpt-6']) {
    assert.strictEqual(openai.isReasoningModel(id), true, `expected reasoning: ${id}`);
  }
  for (const id of ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'chatgpt-4o-latest', 'gpt-5-chat-latest', 'custom-model']) {
    assert.strictEqual(openai.isReasoningModel(id), false, `expected non-reasoning: ${id}`);
  }
});

check('sampling allowed on non-reasoning models and GPT-5.1/5.2 with effort=none only', () => {
  assert.strictEqual(openai.supportsSampling('gpt-4o', undefined), true);
  assert.strictEqual(openai.supportsSampling('gpt-4.1', 'high'), true);
  assert.strictEqual(openai.supportsSampling('gpt-5-chat-latest', undefined), true);

  assert.strictEqual(openai.supportsSampling('o3', 'none'), false);
  assert.strictEqual(openai.supportsSampling('o4-mini', undefined), false);
  assert.strictEqual(openai.supportsSampling('gpt-5', 'none'), false);
  assert.strictEqual(openai.supportsSampling('gpt-5-mini', 'low'), false);

  assert.strictEqual(openai.supportsSampling('gpt-5.1', 'default'), false);
  assert.strictEqual(openai.supportsSampling('gpt-5.1', 'medium'), false);
  assert.strictEqual(openai.supportsSampling('gpt-5.1', 'none'), true);
  assert.strictEqual(openai.supportsSampling('gpt-5.2', 'none'), true);

  // GPT-6+ (e.g. gpt-6.2-sol) rejects effort: 'none' and sampling params
  assert.strictEqual(openai.supportsSampling('gpt-6', 'none'), false);
  assert.strictEqual(openai.supportsSampling('gpt-6.2-sol', 'none'), false);
  assert.strictEqual(openai.supportsSampling('gpt-6-luna', 'low'), false);
});

check('cache retention 24h supported on GPT-4.1 and GPT-5+ only', () => {
  assert.strictEqual(openai.supportsCacheRetention('gpt-4.1'), true);
  assert.strictEqual(openai.supportsCacheRetention('gpt-4.1-mini'), true);
  assert.strictEqual(openai.supportsCacheRetention('gpt-5'), true);
  assert.strictEqual(openai.supportsCacheRetention('gpt-5.2'), true);
  assert.strictEqual(openai.supportsCacheRetention('gpt-4o'), false);
  assert.strictEqual(openai.supportsCacheRetention('o3'), false);
});

// ---------------------------------------------------------------------------
console.log('\n3. buildRequestBody — parameters, statelessness & attachments...');

check('non-reasoning model sends temperature, top_p, max_output_tokens, store=false, instructions', () => {
  const body = openai.buildRequestBody({
    model: 'gpt-4.1',
    systemPrompt: 'You are Soli.',
    messages: [{ role: 'user', content: 'Hello' }],
    prefill: 'Sure:',
    modelParams: {
      temperature: 0.7,
      temperatureEnabled: true,
      topP: 0.9,
      topPEnabled: true,
      topK: 40,
      topKEnabled: true,
      maxTokens: 2048,
      stopSequences: ['END'],
      openai: {
        reasoningEffort: 'high',       // ignored on non-reasoning
        verbosity: 'low',              // ignored on non-GPT-5+
        serviceTier: 'priority',
        truncation: 'auto',
        promptCacheRetention: '24h',
      },
    },
  });

  assert.strictEqual(body.model, 'gpt-4.1');
  assert.strictEqual(body.store, false);
  assert.strictEqual(body.instructions, 'You are Soli.');
  assert.strictEqual(body.max_output_tokens, 2048);
  assert.strictEqual(body.temperature, 0.7);
  assert.strictEqual(body.top_p, 0.9);
  assert.strictEqual(body.service_tier, 'priority');
  assert.strictEqual(body.truncation, 'auto');
  assert.strictEqual(body.prompt_cache_retention, '24h');
  assert.strictEqual(body.reasoning, undefined, 'no reasoning on gpt-4.1');
  assert.strictEqual(body.text, undefined, 'no verbosity on gpt-4.1');
  assert.strictEqual(body.top_k, undefined, 'top_k never sent');
  assert.strictEqual(body.stop, undefined, 'stop never sent');
  assert.strictEqual(body.input.length, 1, 'prefill never appended');
});

check('reasoning model (gpt-5) sends reasoning.effort & text.verbosity and omits sampling', () => {
  const body = openai.buildRequestBody({
    model: 'gpt-5',
    messages: [{ role: 'user', content: 'Think carefully' }],
    modelParams: {
      temperature: 0.8,
      temperatureEnabled: true,
      topP: 0.95,
      topPEnabled: true,
      maxTokens: 8192,
      openai: {
        reasoningEffort: 'high',
        verbosity: 'medium',
        serviceTier: 'auto',
        truncation: 'disabled',
        promptCacheRetention: 'default',
      },
    },
    stream: true,
  });

  assert.deepStrictEqual(body.reasoning, { effort: 'high' });
  assert.deepStrictEqual(body.text, { verbosity: 'medium' });
  assert.strictEqual(body.temperature, undefined, 'sampling omitted on gpt-5');
  assert.strictEqual(body.top_p, undefined, 'top_p omitted on gpt-5');
  assert.strictEqual(body.service_tier, undefined, 'auto omits service_tier');
  assert.strictEqual(body.truncation, undefined, 'disabled omits truncation');
  assert.strictEqual(body.prompt_cache_retention, undefined, 'default omits retention');
  assert.strictEqual(body.stream, true);
});

check('gpt-5.1 with reasoningEffort=none unlocks temperature and top_p', () => {
  const body = openai.buildRequestBody({
    model: 'gpt-5.1',
    messages: [{ role: 'user', content: 'Hi' }],
    modelParams: {
      temperature: 0.6,
      temperatureEnabled: true,
      topP: 0.9,
      topPEnabled: true,
      openai: { reasoningEffort: 'none' },
    },
  });

  assert.deepStrictEqual(body.reasoning, { effort: 'none' });
  assert.strictEqual(body.temperature, 0.6);
  assert.strictEqual(body.top_p, 0.9);
});

check('gpt-6.2-sol drops incompatible effort=none and accepts effort=max', () => {
  const dropped = openai.buildRequestBody({
    model: 'gpt-6.2-sol',
    messages: [{ role: 'user', content: 'Hi' }],
    modelParams: {
      temperature: 0.7,
      temperatureEnabled: true,
      openai: { reasoningEffort: 'none' },
    },
  });
  assert.strictEqual(dropped.reasoning, undefined, 'stale effort=none must be dropped on gpt-6.2-sol');
  assert.strictEqual(dropped.temperature, undefined, 'sampling must not be sent on gpt-6.2-sol');

  const maxBody = openai.buildRequestBody({
    model: 'gpt-6.2-sol',
    messages: [{ role: 'user', content: 'Hi' }],
    modelParams: { openai: { reasoningEffort: 'max' } },
  });
  assert.deepStrictEqual(maxBody.reasoning, { effort: 'max' });
});

check('translates Anthropic-shaped image and PDF blocks into input_image and input_file', () => {
  const body = openai.buildRequestBody({
    model: 'gpt-5',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
        { type: 'text', text: 'Describe both.' },
      ],
    }],
  });

  assert.deepStrictEqual(body.input, [{
    role: 'user',
    content: [
      { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'input_file', filename: 'attachment.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' },
      { type: 'input_text', text: 'Describe both.' },
    ],
  }]);
});

// ---------------------------------------------------------------------------
console.log('\n4. formatChatResult & extractUsage...');

check('joins all output_text parts across message items', () => {
  const result = openai.formatChatResult({
    id: 'resp_123',
    model: 'gpt-5-2026-01-01',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [] },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Hello ' },
          { type: 'output_text', text: 'world!' },
        ],
      },
    ],
    usage: { input_tokens: 100, output_tokens: 20 },
  });

  assert.strictEqual(result.text, 'Hello world!');
  assert.strictEqual(result.model, 'gpt-5-2026-01-01');
  assert.strictEqual(result.stopReason, 'completed');
});

check('formatChatResult throws AppError.provider when no text is present', () => {
  assert.throws(
    () => openai.formatChatResult({ output: [{ type: 'reasoning', summary: [] }] }),
    (err) => err.code === 'PROVIDER_ERROR'
  );
});

check('extractUsage subtracts cached_tokens from input_tokens and records reasoning_tokens', () => {
  const u = openai.extractUsage({
    usage: {
      input_tokens: 2000,
      input_tokens_details: { cached_tokens: 1500 },
      output_tokens: 600,
      output_tokens_details: { reasoning_tokens: 450 },
    },
  });
  assert.strictEqual(u.inputTokens, 500);
  assert.strictEqual(u.outputTokens, 600);
  assert.strictEqual(u.cacheRead, 1500);
  assert.strictEqual(u.cacheWrite, 0);
  assert.strictEqual(u.thinkingTokens, 450);
  assert.strictEqual(openai.extractUsage({}), null);
});

// ---------------------------------------------------------------------------
console.log('\n5. Model catalog filter & error mapping...');

check('isChatModelId keeps chat/reasoning models and drops non-chat clutter', () => {
  for (const keep of ['gpt-5', 'gpt-5-mini', 'gpt-5.2', 'gpt-4.1', 'gpt-4o', 'o3', 'o4-mini', 'chatgpt-4o-latest']) {
    assert.strictEqual(openai.isChatModelId(keep), true, `should keep ${keep}`);
  }
  for (const drop of [
    'text-embedding-3-large', 'whisper-1', 'tts-1-hd', 'dall-e-3', 'gpt-image-1',
    'gpt-4o-realtime-preview', 'gpt-4o-audio-preview', 'gpt-4o-transcribe',
    'gpt-3.5-turbo-instruct', 'omni-moderation-latest', 'sora-2', 'ft:gpt-4o:org:1',
  ]) {
    assert.strictEqual(openai.isChatModelId(drop), false, `should drop ${drop}`);
  }
});

check('formatModelDisplayName turns raw OpenAI ids into human-readable names', () => {
  assert.strictEqual(openai.formatModelDisplayName('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.strictEqual(openai.formatModelDisplayName('gpt-6-luna'), 'GPT-6 Luna');
  assert.strictEqual(openai.formatModelDisplayName('gpt-5.1-mini'), 'GPT-5.1 Mini');
  assert.strictEqual(openai.formatModelDisplayName('gpt-4o-mini'), 'GPT-4o Mini');
  assert.strictEqual(openai.formatModelDisplayName('o4-mini-2025-04-16'), 'o4 Mini (2025-04-16)');
  assert.strictEqual(openai.formatModelDisplayName('chatgpt-4o-latest'), 'ChatGPT-4o Latest');
  assert.strictEqual(openai.formatModelDisplayName('gpt-5-2025-08-07'), 'GPT-5 (2025-08-07)');
});

check('mapApiError maps 401 to PROVIDER_ERROR (never AUTH_ERROR), 400 to VALIDATION_ERROR, 429, and 503', () => {
  const mkRes = (status, retryAfter) => ({
    status,
    statusText: 'Error',
    headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? retryAfter : null) },
  });
  assert.strictEqual(openai.mapApiError(mkRes(401), {}).code, 'PROVIDER_ERROR');
  assert.strictEqual(openai.mapApiError(mkRes(401), {}).statusCode, 502);
  assert.strictEqual(openai.mapApiError(mkRes(429, '15'), { error: { message: 'slow down' } }).code, 'RATE_LIMITED');
  assert.strictEqual(openai.mapApiError(mkRes(400), { error: { message: 'bad param' } }).code, 'VALIDATION_ERROR');
  assert.strictEqual(openai.mapApiError(mkRes(503), {}).code, 'PROVIDER_ERROR');
});

// ---------------------------------------------------------------------------
// 6. streamRaw SSE reassembly (OA-02)
// ---------------------------------------------------------------------------
(async () => {
  console.log('\n6. streamRaw SSE reassembly (OA-02)...');

  const origFetch = global.fetch;
  const makeStreamResponse = (wire) => {
    const encoder = new TextEncoder();
    // Split into small chunks to verify frame reassembly across chunk boundaries.
    const bytes = encoder.encode(wire);
    let offset = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + 17));
        offset += 17;
      },
    });
    return { ok: true, status: 200, body };
  };

  try {
    const wire = [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_s1', model: 'gpt-5' } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Checking ' })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'now.' })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [], encrypted_content: 'enc_s1' } })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_s1', name: 'list_files', arguments: '{}' } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          id: 'resp_s1',
          model: 'gpt-5',
          status: 'completed',
          output: [
            { type: 'reasoning', summary: [], encrypted_content: 'enc_s1' },
            { type: 'function_call', call_id: 'call_s1', name: 'list_files', arguments: '{}' },
          ],
          usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 20 } },
        },
      })}\n\n`,
    ].join('');

    global.fetch = async () => makeStreamResponse(wire);
    const deltas = [];
    const assembled = await openai.streamRaw('sk-test', {
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'list' }],
    }, { onDelta: (d) => deltas.push(d) });

    check('streamRaw forwards response.output_text.delta verbatim', () => {
      assert.strictEqual(deltas.map((d) => d.delta).join(''), 'Checking now.');
    });
    check('streamRaw returns complete output and usage for extractToolCalls + extractUsage', () => {
      const ex = openai.extractToolCalls(assembled);
      assert.ok(ex);
      assert.strictEqual(ex.calls[0].name, 'list_files');
      assert.strictEqual(ex.rawAssistantMessage._openaiItems[0].encrypted_content, 'enc_s1');
      const u = openai.extractUsage(assembled);
      assert.strictEqual(u.inputTokens, 200);
      assert.strictEqual(u.cacheRead, 100);
      assert.strictEqual(u.thinkingTokens, 20);
    });

    const failWire = `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } })}\n\n`;
    global.fetch = async () => makeStreamResponse(failWire);
    let threw = false;
    try {
      await openai.streamRaw('sk-test', { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] });
    } catch (err) {
      threw = err.code === 'PROVIDER_ERROR' && err.message.includes('boom');
    }
    check('streamRaw throws AppError.provider on response.failed', () => {
      assert.strictEqual(threw, true);
    });
  } finally {
    global.fetch = origFetch;
  }

  console.log('');
  if (failures > 0) {
    console.error(`${failures} OpenAI provider test(s) FAILED`);
    process.exitCode = 1;
  } else {
    console.log('='.repeat(60));
    console.log('All OpenAI core provider tests passed!');
    console.log('='.repeat(60));
  }
})();
