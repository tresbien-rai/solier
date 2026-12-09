/**
 * Anthropic Native Web Search Test (WS-02, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Covers:
 *   1. `buildRequestBody`: adds `{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }`
 *      both standalone (custom tools off) and alongside custom function tools (coexistence).
 *   2. `streamRaw`: parses `server_tool_use` + `input_json_delta` + `web_search_tool_result`
 *      + `citations_delta` + `usage.server_tool_use.web_search_requests`, firing `onToolStart`
 *      and `onServerToolEvent` in real time.
 *   3. `extractWebSources`, `extractServerToolEvents`, `extractUsage`: handles valid URLs,
 *      sanitises bad URLs, counts `web_search_requests`, and ignores `server_tool_use` in
 *      `extractToolCalls` so the client tool loop never tries to execute server tools.
 *   4. `runToolLoop` end-to-end with Anthropic streaming web search returns merged `sources`
 *      and `toolEvents`.
 *
 * Run with: node src/providers/test-anthropic-websearch.js
 */

const assert = require('node:assert/strict');
const anthropic = require('./anthropic');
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
  console.log('Anthropic Native Web Search Test (WS-02)');
  console.log('='.repeat(60));

  console.log('\n1. buildRequestBody...');

  await check('includes web_search_20250305 standalone when custom tools are off', () => {
    const body = anthropic.buildRequestBody({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'Latest news?' }],
      systemPrompt: 'SYS',
      tools: [],
      webSearch: true,
    });
    assert.ok(Array.isArray(body.tools));
    assert.equal(body.tools.length, 1);
    assert.deepEqual(body.tools[0], { type: 'web_search_20250305', name: 'web_search', max_uses: 5 });
    assert.ok(body.system[0].cache_control, 'system cache_control preserved');
  });

  await check('mixes custom tools and native web_search cleanly in one tools array', () => {
    const body = anthropic.buildRequestBody({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'Check docs and save notes' }],
      tools: TOOL_DEFINITIONS.slice(0, 2),
      webSearch: true,
    });
    assert.equal(body.tools.length, 3);
    assert.equal(body.tools[0].name, TOOL_DEFINITIONS[0].name);
    assert.equal(body.tools[2].type, 'web_search_20250305');
  });

  console.log('\n2. streamRaw SSE parsing (server_tool_use + web_search_tool_result + citations + usage)...');

  await check('streams live search start/end events, extracts sources, and captures web_search_requests', async () => {
    const sseEvents = [
      { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 120, cache_read_input_tokens: 40 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"solier ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'medieval room"}' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [
            { type: 'web_search_result', url: 'https://en.wikipedia.org/wiki/Solar_(room)', title: 'Solar (room) - Wikipedia' },
            { type: 'web_search_result', url: 'https://www.britannica.com/topic/solar', title: 'Solar | architecture' },
            { type: 'web_search_result', url: 'javascript:alert(1)', title: 'Bad link' },
          ],
        },
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'A solar was a sunlit upper room.' } },
      {
        type: 'content_block_delta',
        index: 2,
        delta: {
          type: 'citations_delta',
          citation: { type: 'web_search_result_location', url: 'https://cnrtl.fr/definition/solier', title: 'CNRTL Solier' },
        },
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 45, server_tool_use: { web_search_requests: 1 } },
      },
      { type: 'message_stop' },
    ];

    const wire = sseEvents.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const bytes = Buffer.from(wire, 'utf8');
    const chunks = [bytes.subarray(0, 180), bytes.subarray(180, 620), bytes.subarray(620)];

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
        providerModule: anthropic,
        provider: 'anthropic',
        apiKey: 'k',
        params: {
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'What is a solier?' }],
          tools: [],
          webSearch: true,
        },
        toolContext: { userId: 'u1', workspace: null, project: null, conversationId: null },
        onToolStart: (ev) => starts.push(ev),
        onEvent: (ev) => ends.push(ev),
        onDelta: (p) => deltas.push(p),
      });

      assert.equal(out.streamed, true);
      assert.equal(deltas.map((d) => d.delta.text).join(''), 'A solar was a sunlit upper room.');
      assert.ok(starts.length >= 2, 'emits initial start and query-enriched start');
      assert.equal(starts[starts.length - 1].query, 'solier medieval room');
      assert.equal(ends.length, 1);
      assert.equal(ends[0].tool, 'web_search');
      assert.equal(ends[0].callId, 'srvtoolu_1');
      assert.equal(ends[0].query, 'solier medieval room');
      assert.equal(ends[0].ok, true);
      assert.equal(ends[0].resultCount, 3);

      assert.ok(out.sources, 'merged sources returned');
      assert.deepEqual(out.sources.queries, ['solier medieval room']);
      // 2 valid web_search_result URLs + 1 citation URL; javascript: stripped!
      assert.equal(out.sources.sources.length, 3);
      assert.ok(!out.sources.sources.some((s) => s.url.startsWith('javascript:')));
    } finally {
      global.fetch = realFetch;
    }
  });

  await check('extractUsage reports webSearchRequests and extractToolCalls ignores server_tool_use', () => {
    const raw = {
      content: [
        { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'test' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
        { type: 'text', text: 'Done.' },
      ],
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 2 } },
    };
    assert.equal(anthropic.extractToolCalls(raw), null);
    const usage = anthropic.extractUsage(raw);
    assert.equal(usage.webSearchRequests, 2);
    const serverEvents = anthropic.extractServerToolEvents(raw);
    assert.equal(serverEvents.length, 1);
    assert.equal(serverEvents[0].ok, false);
  });

  console.log('\n' + '='.repeat(60));
  console.log(failures === 0 ? 'All Anthropic web search tests passed!' : `${failures} assertion(s) FAILED`);
  console.log('='.repeat(60) + '\n');
  process.exit(failures === 0 ? 0 : 1);
})();
