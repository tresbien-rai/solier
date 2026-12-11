/**
 * Gemini Native Web Search & Automatic Search Bridge Test
 * (WS-03, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Covers:
 *   1. `buildRequestBody`: sends `{ google_search: {} }` when standalone,
 *      keeps `functionDeclarations` (never mixing `google_search`) when custom
 *      tools are advertised (`gemini_bridge`).
 *   2. `streamRaw` via `runToolLoop`: latches split CRLF `groundingMetadata`
 *      (`webSearchQueries`, `groundingChunks`, `searchEntryPoint.renderedContent`),
 *      extracts sanitized web sources + server tool events + `webSearchRequests`.
 *   3. `resolveLoopTools` + `executeWebSearchBridge` + `runToolLoop` (`gemini_bridge`):
 *      outer Gemini calls `web_search({ query })` alongside file/scratchpad tools,
 *      inner Gemini call runs with `{ google_search: {} }`, and grounded sources +
 *      `display.resultCount` bubble cleanly onto the turn result.
 *
 * Run with: node src/providers/test-gemini-websearch.js
 */

const assert = require('node:assert/strict');
const gemini = require('./gemini');
const { runToolLoop, resolveLoopTools } = require('../routes/chat');
const { TOOL_DEFINITIONS, WEB_SEARCH_TOOL_DEFINITION } = require('../tools/definitions');
const { executeWebSearchBridge } = require('../tools/webSearchBridge');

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
  console.log('Gemini Web Search & Search Bridge Test (WS-03)');
  console.log('='.repeat(60));

  console.log('\n1. buildRequestBody & resolveLoopTools...');

  await check('sends { google_search: {} } when webSearch is true and custom tools are empty', () => {
    const body = gemini.buildRequestBody({
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'Latest Node.js LTS?' }],
      tools: [],
      webSearch: true,
    });
    assert.deepEqual(body.tools, [{ google_search: {} }]);
  });

  await check('omits tools when webSearch is false and custom tools are empty', () => {
    const body = gemini.buildRequestBody({
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [],
      webSearch: false,
    });
    assert.equal(body.tools, undefined);
  });

  await check('legacy Gemini keeps functionDeclarations separate; current-gen combines google_search + tools', () => {
    const loopTools = resolveLoopTools(TOOL_DEFINITIONS.slice(0, 2), 'gemini_bridge');
    assert.equal(loopTools.length, 3);
    assert.equal(loopTools[2].name, WEB_SEARCH_TOOL_DEFINITION.name);

    const legacyBody = gemini.buildRequestBody({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'Search and save' }],
      tools: loopTools,
      webSearch: true, // legacy Gemini rejects mixing google_search + functionDeclarations
    });
    assert.equal(legacyBody.tools.length, 1);
    assert.ok(Array.isArray(legacyBody.tools[0].functionDeclarations));
    assert.equal(legacyBody.tools[0].google_search, undefined);
    assert.equal(legacyBody.tools[0].functionDeclarations[2].name, 'web_search');
    assert.equal(legacyBody.toolConfig, undefined);

    const customTools = TOOL_DEFINITIONS.slice(0, 2);
    const currentBody = gemini.buildRequestBody({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'Search and save' }],
      tools: customTools,
      webSearch: true,
    });
    assert.equal(currentBody.tools.length, 2);
    assert.deepEqual(currentBody.tools[0], { google_search: {} });
    assert.ok(Array.isArray(currentBody.tools[1].functionDeclarations));
    assert.deepEqual(currentBody.toolConfig, { includeServerSideToolInvocations: true });
  });

  await check('Gemini 4 combined native google_search + tools streams live GOOGLE_SEARCH_WEB progress cleanly', async () => {
    const sseBody = [
      `data: ${JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              thoughtSignature: 'sig_call',
              toolCall: { toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['latest Node.js LTS version'] }, id: 'call_ws_live_1' },
            }],
          },
        }],
      })}\r\n\r\n`,
      `data: ${JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              thoughtSignature: 'sig_resp',
              toolResponse: { toolType: 'GOOGLE_SEARCH_WEB', id: 'call_ws_live_1' },
            }],
          },
        }],
      })}\r\n\r\n`,
      `data: ${JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Node 26 LTS.' }] },
          finishReason: 'STOP',
          groundingMetadata: {
            webSearchQueries: ['latest Node.js LTS version'],
            groundingChunks: [{ web: { uri: 'https://nodejs.org/en', title: 'Node.js' } }],
          },
        }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 10 },
      })}\r\n\r\n`,
    ].join('');

    const origFetch = global.fetch;
    global.fetch = async () => {
      const encoder = new TextEncoder();
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(c) { c.enqueue(encoder.encode(sseBody)); c.close(); },
        }),
      };
    };

    try {
      const starts = [];
      const events = [];
      const out = await runToolLoop({
        providerModule: gemini,
        provider: 'google',
        apiKey: 'fake-key',
        params: {
          model: 'gemini-4-neon',
          messages: [{ role: 'user', content: 'Latest Node LTS?' }],
          tools: TOOL_DEFINITIONS.slice(0, 1),
          webSearch: true,
        },
        toolContext: { userId: 'u1' },
        onToolStart: (ev) => starts.push(ev),
        onEvent: (ev) => events.push(ev),
        onDelta: () => {},
      });

      assert.equal(starts.length, 1);
      assert.equal(starts[0].callId, 'call_ws_live_1');
      assert.equal(starts[0].query, 'latest Node.js LTS version');
      assert.equal(out.toolEvents.length, 1);
      assert.equal(out.toolEvents[0].callId, 'call_ws_live_1');
      assert.equal(out.toolEvents[0].resultCount, 1);
      assert.equal(out.sources.sources.length, 1);
      assert.ok(events.length >= 1);
    } finally {
      global.fetch = origFetch;
    }
  });

  console.log('\n2. Native google_search streamRaw + extractWebSources + extractUsage...');

  await check('latches CRLF groundingMetadata across chunks, extracts sources/events/usage', async () => {
    const sseBody = [
      `data: ${JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Node 22 is ' }] },
          groundingMetadata: {
            webSearchQueries: ['Node.js active LTS release'],
          },
        }],
      })}\r\n\r\n`,
      `data: ${JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Active LTS.' }] },
          finishReason: 'STOP',
          groundingMetadata: {
            webSearchQueries: ['Node.js active LTS release', 'Node 22 end of life'],
            groundingChunks: [
              { web: { uri: 'https://nodejs.org/en/about/previous-releases', title: 'Node.js Releases' } },
              { web: { uri: 'javascript:alert(1)', title: 'Bad Scheme' } },
              { web: { uri: 'https://github.com/nodejs/release', title: 'nodejs/release' } },
            ],
            searchEntryPoint: {
              renderedContent: '<div class="container"><a href="https://www.google.com/search?q=nodejs">Google Search</a></div>',
            },
          },
        }],
        usageMetadata: {
          promptTokenCount: 140,
          candidatesTokenCount: 35,
          thoughtsTokenCount: 10,
        },
      })}\r\n\r\n`,
    ].join('');

    const origFetch = global.fetch;
    let recordedReqBody = null;
    global.fetch = async (url, opts) => {
      recordedReqBody = JSON.parse(opts.body);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseBody));
          controller.close();
        },
      });
      return { ok: true, status: 200, body: stream };
    };

    try {
      const events = [];
      const deltas = [];
      const out = await runToolLoop({
        providerModule: gemini,
        provider: 'google',
        apiKey: 'fake-google-key',
        params: {
          model: 'gemini-3.8-flash',
          messages: [{ role: 'user', content: 'What is Node.js active LTS?' }],
          tools: [],
          webSearch: true,
        },
        toolContext: { userId: 'u1', workspace: null, project: null, conversationId: null },
        onEvent: (ev) => events.push(ev),
        onDelta: (d) => deltas.push(d),
      });

      assert.deepEqual(recordedReqBody.tools, [{ google_search: {} }]);
      assert.equal(out.streamed, true);
      assert.equal(deltas.length, 2);
      assert.equal(events.length, 2);
      assert.equal(events[0].tool, 'web_search');
      assert.equal(events[0].query, 'Node.js active LTS release');
      assert.equal(events[1].query, 'Node 22 end of life');
      assert.equal(events[1].resultCount, 2);

      assert.ok(out.sources);
      assert.deepEqual(out.sources.queries, ['Node.js active LTS release', 'Node 22 end of life']);
      assert.equal(out.sources.sources.length, 2);
      assert.equal(out.sources.sources[0].url, 'https://nodejs.org/en/about/previous-releases');
      assert.equal(out.sources.sources[0].title, 'Node.js Releases');
      assert.equal(out.sources.sources[1].url, 'https://github.com/nodejs/release');
      assert.ok(out.sources.searchEntryPointHtml.includes('Google Search'));
    } finally {
      global.fetch = origFetch;
    }
  });

  await check('extractUsage counts webSearchRequests from groundingMetadata', () => {
    const usage = gemini.extractUsage({
      candidates: [{
        groundingMetadata: {
          webSearchQueries: ['q1', 'q2'],
          groundingChunks: [{ web: { uri: 'https://example.com', title: 'Example' } }],
        },
      }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
    });
    assert.equal(usage.webSearchRequests, 2);
    assert.equal(usage.inputTokens, 100);
    assert.equal(usage.outputTokens, 25);

    const noSearchUsage = gemini.extractUsage({
      candidates: [{}],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    });
    assert.equal(noSearchUsage.webSearchRequests, undefined);
  });

  console.log('\n3. Gemini Search Bridge (gemini_bridge with custom tools)...');

  await check('executeWebSearchBridge rejects empty query gracefully', async () => {
    const res = await executeWebSearchBridge({ query: '   ' }, { apiKey: 'k' });
    assert.equal(res.isError, true);
  });

  await check('runToolLoop routes custom web_search call through Search Bridge and merges sources', async () => {
    const calls = [];
    const origFetch = global.fetch;

    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, body });

      // Call 1 (outer Gemini, streaming): calls custom `web_search` function
      if (calls.length === 1) {
        const sse = `data: ${JSON.stringify({
          candidates: [{
            content: {
              role: 'model',
              parts: [{
                functionCall: { name: 'web_search', args: { query: 'SQLite WAL mode docs' } },
                thoughtSignature: 'sig_abc',
              }],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15 },
        })}\r\n\r\n`;
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
          }),
        };
      }

      // Call 2 (inner Search Bridge, non-streaming chatRaw with google_search)
      if (calls.length === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: { role: 'model', parts: [{ text: 'WAL mode allows concurrent readers and one writer.' }] },
              finishReason: 'STOP',
              groundingMetadata: {
                webSearchQueries: ['SQLite WAL mode official documentation'],
                groundingChunks: [
                  { web: { uri: 'https://www.sqlite.org/wal.html', title: 'Write-Ahead Logging' } },
                ],
                searchEntryPoint: {
                  renderedContent: '<div class="chip">Google</div>',
                },
              },
            }],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 25 },
          }),
        };
      }

      // Call 3 (outer Gemini, streaming): final grounded reply
      const sse = `data: ${JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [{ text: 'SQLite WAL mode lets readers run alongside a writer.' }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20 },
      })}\r\n\r\n`;
      const encoder = new TextEncoder();
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
        }),
      };
    };

    try {
      const starts = [];
      const events = [];
      const loopTools = resolveLoopTools(TOOL_DEFINITIONS.slice(0, 1), 'gemini_bridge');
      const out = await runToolLoop({
        providerModule: gemini,
        provider: 'google',
        apiKey: 'fake-google-key',
        params: {
          model: 'gemini-3.8-flash',
          messages: [{ role: 'user', content: 'Look up SQLite WAL mode' }],
          tools: loopTools,
          webSearch: false,
        },
        toolContext: {
          userId: 'u1',
          workspace: null,
          project: null,
          conversationId: null,
          apiKey: 'fake-google-key',
          bridgeModel: 'gemini-3.8-flash',
        },
        onToolStart: (ev) => starts.push(ev),
        onEvent: (ev) => events.push(ev),
        onDelta: () => {},
      });

      assert.equal(calls.length, 3);
      // Outer call 1 had functionDeclarations (including web_search), no google_search
      assert.ok(Array.isArray(calls[0].body.tools[0].functionDeclarations));
      assert.equal(calls[0].body.tools[0].google_search, undefined);
      // Inner bridge call 2 had { google_search: {} } only
      assert.deepEqual(calls[1].body.tools, [{ google_search: {} }]);
      assert.ok(calls[1].url.endsWith('/gemini-3.8-flash:generateContent'));

      assert.equal(starts.length, 1);
      assert.equal(starts[0].tool, 'web_search');
      assert.equal(starts[0].query, 'SQLite WAL mode docs');

      assert.equal(events.length, 1);
      assert.equal(events[0].tool, 'web_search');
      assert.equal(events[0].ok, true);
      assert.equal(events[0].resultCount, 1);

      assert.ok(out.sources);
      assert.equal(out.sources.sources.length, 1);
      assert.equal(out.sources.sources[0].url, 'https://www.sqlite.org/wal.html');
      assert.ok(out.sources.searchEntryPointHtml.includes('Google'));
    } finally {
      global.fetch = origFetch;
    }
  });

  await check('executeWebSearchBridge allocates 4096 maxOutputTokens and low thinkingLevel for current-gen models', async () => {
    const captured = [];
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      captured.push(JSON.parse(opts.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: { role: 'model', parts: [{ text: 'Grounded summary.' }] },
            finishReason: 'STOP',
            groundingMetadata: {
              webSearchQueries: ['lax to cts'],
              groundingChunks: [{ web: { uri: 'https://example.com/lax-cts', title: 'Example' } }],
            },
          }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
        }),
      };
    };

    try {
      await executeWebSearchBridge({ query: 'lax to cts' }, { apiKey: 'k', bridgeModel: 'gemini-4-neon' });
      assert.equal(captured[0].generationConfig.maxOutputTokens, 4096);
      assert.deepEqual(captured[0].generationConfig.thinkingConfig, { thinkingLevel: 'low' });

      await executeWebSearchBridge({ query: 'lax to cts' }, { apiKey: 'k', bridgeModel: 'gemini-2.5-flash' });
      assert.equal(captured[1].generationConfig.maxOutputTokens, 4096);
      assert.equal(captured[1].generationConfig.thinkingConfig, undefined);
    } finally {
      global.fetch = origFetch;
    }
  });

  await check('runToolLoop disambiguates repeated synthetic Gemini callIds across rounds', async () => {
    let callNum = 0;
    const origFetch = global.fetch;
    global.fetch = async () => {
      callNum++;
      const encoder = new TextEncoder();
      const makeSse = (payload) => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(c) { c.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\r\n\r\n`)); c.close(); },
        }),
      });

      // Round 0 outer call -> web_search (part 0 => synthetic callId web_search_0)
      if (callNum === 1) {
        return makeSse({
          candidates: [{
            content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'q1' } } }] },
            finishReason: 'STOP',
          }],
        });
      }
      // Round 0 inner bridge call
      if (callNum === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: { role: 'model', parts: [{ text: 'First search answer.' }] },
              finishReason: 'STOP',
              groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/1', title: 'One' } }] },
            }],
          }),
        };
      }
      // Round 1 outer call -> second web_search at part 0 (would collide as web_search_0 without dedupe)
      if (callNum === 3) {
        return makeSse({
          candidates: [{
            content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'q2' } } }] },
            finishReason: 'STOP',
          }],
        });
      }
      // Round 1 inner bridge call
      if (callNum === 4) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: { role: 'model', parts: [{ text: 'Second search answer.' }] },
              finishReason: 'STOP',
              groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/2', title: 'Two' } }] },
            }],
          }),
        };
      }
      // Final outer response
      return makeSse({
        candidates: [{
          content: { role: 'model', parts: [{ text: 'Done.' }] },
          finishReason: 'STOP',
        }],
      });
    };

    try {
      const starts = [];
      const events = [];
      const loopTools = resolveLoopTools(TOOL_DEFINITIONS.slice(0, 1), 'gemini_bridge');
      const out = await runToolLoop({
        providerModule: gemini,
        provider: 'google',
        apiKey: 'fake-google-key',
        params: {
          model: 'gemini-4-neon',
          messages: [{ role: 'user', content: 'Multi-search test' }],
          tools: loopTools,
          webSearch: false,
        },
        toolContext: { userId: 'u1', apiKey: 'fake-google-key', bridgeModel: 'gemini-4-neon' },
        onToolStart: (ev) => starts.push(ev),
        onEvent: (ev) => events.push(ev),
        onDelta: () => {},
      });

      assert.equal(starts.length, 2);
      assert.equal(events.length, 2);
      assert.equal(out.toolEvents.length, 2);
      assert.equal(starts[0].callId, 'web_search_0');
      assert.equal(events[0].callId, 'web_search_0');
      assert.equal(starts[1].callId, 'web_search_0_r1');
      assert.equal(events[1].callId, 'web_search_0_r1');
      assert.notEqual(starts[0].callId, starts[1].callId);
    } finally {
      global.fetch = origFetch;
    }
  });

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.log(`FAILED: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('ALL CHECKS PASSED');
})();
