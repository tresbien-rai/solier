/**
 * OpenAI Native Web Search Test (WS-02b, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Covers:
 *   1. `buildRequestBody`: adds `{ type: 'web_search' }` + `include: ['web_search_call.action.sources']`
 *      both standalone and mixed with custom function tools (preserving `reasoning.encrypted_content`).
 *   2. `streamRaw` via `runToolLoop`: parses `response.output_item.added`,
 *      `response.web_search_call.searching`, `response.output_item.done` (`web_search_call`),
 *      `response.output_text.delta`, and `response.completed` (`url_citation` annotations).
 *   3. `extractWebSources`, `extractServerToolEvents`, `extractUsage` (`webSearchRequests`),
 *      and `extractToolCalls` ignoring `web_search_call`.
 *
 * Run with: node src/providers/test-openai-websearch.js
 */

const assert = require('node:assert/strict');
const openai = require('./openai');
const { runToolLoop } = require('../routes/chat');
const { TOOL_DEFINITIONS } = require('../tools/definitions');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.log(`   ✗ ${label}`);
    console.log(`      ${err.message}`);
    failures++;
  }
}

(async () => {
  console.log('='.repeat(60));
  console.log('OpenAI Native Web Search Test (WS-02b)');
  console.log('='.repeat(60));

  console.log('\n1. buildRequestBody...');

  await check('includes native web_search and action.sources standalone', () => {
    const body = openai.buildRequestBody({
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Latest news?' }],
      tools: [],
      webSearch: true,
    });
    assert.deepEqual(body.tools, [{ type: 'web_search' }]);
    assert.deepEqual(body.include, ['web_search_call.action.sources']);
  });

  await check('mixes custom function tools + web_search and keeps encrypted_content include', () => {
    const body = openai.buildRequestBody({
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Search and save' }],
      tools: TOOL_DEFINITIONS.slice(0, 2),
      webSearch: true,
    });
    assert.equal(body.tools.length, 3);
    assert.equal(body.tools[0].type, 'function');
    assert.equal(body.tools[2].type, 'web_search');
    assert.deepEqual(body.include, ['reasoning.encrypted_content', 'web_search_call.action.sources']);
  });

  console.log('\n2. streamRaw SSE parsing + runToolLoop...');

  await check('streams live web_search_call start/end, merges action.sources + url_citation, and counts webSearchRequests', async () => {
    const finalResp = {
      id: 'resp_ws_1',
      model: 'gpt-6.2-sol',
      status: 'completed',
      output: [
        {
          id: 'ws_1',
          type: 'web_search_call',
          status: 'completed',
          action: {
            type: 'search',
            query: 'kyoto autumn foliage 2026',
            sources: [
              { url: 'https://www.japan-guide.com/e/e2014.html', title: 'Japan Guide Foliage' },
              { url: 'javascript:alert(1)', title: 'Bad' },
            ],
          },
        },
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: 'Peak foliage is late November.',
              annotations: [
                { type: 'url_citation', url: 'https://kyoto.travel/en/', title: 'Kyoto Official Travel Guide' },
              ],
            },
          ],
        },
      ],
      usage: {
        input_tokens: 200,
        output_tokens: 40,
        input_tokens_details: { cached_tokens: 50 },
        output_tokens_details: { reasoning_tokens: 10 },
      },
    };

    const sseEvents = [
      { type: 'response.created', response: { id: 'resp_ws_1', model: 'gpt-6.2-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' } },
      { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' },
      { type: 'response.output_item.done', output_index: 0, item: finalResp.output[0] },
      { type: 'response.output_text.delta', delta: 'Peak foliage is ' },
      { type: 'response.output_text.delta', delta: 'late November.' },
      { type: 'response.output_item.done', output_index: 1, item: finalResp.output[1] },
      { type: 'response.completed', response: finalResp },
    ];

    const wire = sseEvents.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const bytes = Buffer.from(wire, 'utf8');
    const chunks = [bytes.subarray(0, 220), bytes.subarray(220, 700), bytes.subarray(700)];

    const realFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      body: {
        getReader() {
          let i = 0;
          return { read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }) };
        },
      },
    });

    try {
      const starts = [];
      const ends = [];
      const deltas = [];
      const out = await runToolLoop({
        providerModule: openai,
        provider: 'openai',
        apiKey: 'k',
        params: {
          model: 'gpt-6.2-sol',
          messages: [{ role: 'user', content: 'When is Kyoto foliage?' }],
          tools: [],
          webSearch: true,
        },
        toolContext: { userId: 'u1', workspace: null, project: null, conversationId: null },
        onToolStart: (ev) => starts.push(ev),
        onEvent: (ev) => ends.push(ev),
        onDelta: (p) => deltas.push(p),
      });

      assert.equal(out.streamed, true);
      assert.equal(deltas.map((d) => d.delta).join(''), 'Peak foliage is late November.');
      assert.equal(starts.length, 1);
      assert.equal(starts[0].callId, 'ws_1');
      assert.equal(starts[0].tool, 'web_search');
      assert.equal(ends.length, 1);
      assert.equal(ends[0].callId, 'ws_1');
      assert.equal(ends[0].query, 'kyoto autumn foliage 2026');
      assert.equal(ends[0].ok, true);
      assert.equal(ends[0].resultCount, 2);

      assert.ok(out.sources);
      assert.deepEqual(out.sources.queries, ['kyoto autumn foliage 2026']);
      assert.equal(out.sources.sources.length, 2);
      assert.ok(!out.sources.sources.some((s) => s.url.startsWith('javascript:')));

      const usage = openai.extractUsage(finalResp);
      assert.equal(usage.webSearchRequests, 1);
      assert.equal(usage.inputTokens, 150);
      assert.equal(usage.cacheRead, 50);
      assert.equal(openai.extractToolCalls(finalResp), null);
    } finally {
      global.fetch = realFetch;
    }
  });

  console.log('\n' + '='.repeat(60));
  console.log(failures === 0 ? 'All OpenAI web search tests passed!' : `${failures} assertion(s) FAILED`);
  console.log('='.repeat(60) + '\n');
  process.exit(failures === 0 ? 0 : 1);
})();
