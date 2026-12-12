/**
 * Message metadata helpers tests
 *
 * Run with: node tests/message-meta.test.js
 */

import assert from 'node:assert/strict';
import {
    summarizeThinkingSetting,
    extractStreamUsageDelta,
    formatMessageMetaRows,
} from '../js/util/message-meta.js';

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

console.log('Message metadata helpers');

check('summarizeThinkingSetting handles Anthropic, Google, and OpenAI params', () => {
    assert.equal(summarizeThinkingSetting('anthropic', { anthropic: { thinkingEnabled: true, effort: 'high' } }), 'Adaptive (high)');
    assert.equal(summarizeThinkingSetting('anthropic', { anthropic: { thinkingEnabled: false, effort: 'medium' } }), 'Effort: medium');
    assert.equal(summarizeThinkingSetting('anthropic', { anthropic: { thinkingEnabled: false, effort: 'default' } }), null);

    assert.equal(summarizeThinkingSetting('google', { google: { thinkingApi: 'level', thinkingLevel: 'medium' } }), 'Medium');
    assert.equal(summarizeThinkingSetting('google', { google: { thinkingApi: 'budget', thinkingBudget: 4096 } }), 'Budget 4,096');
    assert.equal(summarizeThinkingSetting('google', { google: { thinkingApi: 'off', thinkingLevel: 'off' } }), null);

    assert.equal(summarizeThinkingSetting('openai', { openai: { reasoningEffort: 'high' } }), 'High');
    assert.equal(summarizeThinkingSetting('openai', { openai: { reasoningEffort: 'default' } }), null);
});

check('extractStreamUsageDelta normalizes Anthropic, Gemini, and OpenAI SSE frames', () => {
    const ant = {};
    extractStreamUsageDelta('anthropic', {
        type: 'message_start',
        message: { usage: { input_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 200 } },
    }, ant);
    extractStreamUsageDelta('anthropic', {
        type: 'message_delta',
        usage: { output_tokens: 95 },
    }, ant);
    assert.deepEqual(ant, {
        inputTokens: 120,
        outputTokens: 95,
        cacheReadTokens: 800,
        cacheCreateTokens: 200,
    });

    const gem = {};
    extractStreamUsageDelta('google', {
        usageMetadata: { promptTokenCount: 1500, cachedContentTokenCount: 500, candidatesTokenCount: 200, thoughtsTokenCount: 50 },
    }, gem);
    assert.deepEqual(gem, {
        inputTokens: 1000,
        outputTokens: 250,
        cacheReadTokens: 500,
        thinkingTokens: 50,
    });

    const oai = {};
    extractStreamUsageDelta('openai', {
        type: 'response.completed',
        response: {
            usage: {
                input_tokens: 900,
                output_tokens: 300,
                input_tokens_details: { cached_tokens: 400 },
                output_tokens_details: { reasoning_tokens: 60 },
            },
        },
    }, oai);
    assert.deepEqual(oai, {
        inputTokens: 500,
        outputTokens: 300,
        cacheReadTokens: 400,
        thinkingTokens: 60,
    });
});

check('formatMessageMetaRows formats full metadata and degrades cleanly for legacy messages', () => {
    const full = formatMessageMetaRows({
        model: 'gemini-4-neon',
        attachments: [{ type: 'tool_event', tool: 'web_search', ok: true }],
        meta: {
            provider: 'google',
            model: 'gemini-4-neon',
            latencyMs: 2450,
            thinking: 'Medium',
            toolCount: 2,
            usage: {
                inputTokens: 400,
                cacheReadTokens: 1600,
                cacheCreateTokens: 0,
                outputTokens: 320,
                thinkingTokens: 80,
                webSearchRequests: 1,
            },
        },
    }, { modelDisplayName: 'Gemini 4 Neon', timeDisplay: 'Dec 11, 2026 at 4:00 PM' });

    assert.equal(full.isLegacyEmpty, false);
    assert.deepEqual(full.rows, [
        { label: 'Model', value: 'Gemini 4 Neon', detail: 'gemini-4-neon' },
        { label: 'Provider', value: 'Google' },
        { label: 'Thinking', value: 'Medium' },
        { label: 'Tokens', value: '2,000 in · 320 out (80 thinking)' },
        { label: 'Cached', value: '1,600 read' },
        { label: 'Tools', value: '2 tool calls · 1 search' },
        { label: 'Response time', value: '2.45 s' },
        { label: 'Sent', value: 'Dec 11, 2026 at 4:00 PM' },
    ]);

    const legacy = formatMessageMetaRows({ role: 'assistant', model: null, attachments: [] });
    assert.equal(legacy.isLegacyEmpty, true);
    assert.deepEqual(legacy.rows, []);
});

console.log(`\nAll ${passed} message metadata tests passed!\n`);
