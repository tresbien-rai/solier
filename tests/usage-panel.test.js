/**
 * Per-chat Usage Panel Spend & Activity Rendering Tests (U-09)
 *
 * Covers `js/util/usage-panel-render.js`:
 *   1. `formatChatUsageUsd`: `null` on unpriced, zero, `<$0.0001` vs partial
 *      `≥~$0.0000` (no `≥<` collision), 4-decimal sub-cent (`~$0.0039`), and
 *      2-decimal standard (`~$0.12`, `≥~$0.12`).
 *   2. `priceChatModelRows` & `hasUnpricedRowDimension`: user overrides layered
 *      over built-in rates, unpriced custom models omitted rather than faked as
 *      `$0.00`, and unpriced web search fees flagged with `*`.
 *   3. `renderUsageModalBodyHtml`:
 *      - End-to-end multi-model chat combining Chat + Web Search + Nano Banana
 *        Image Generation + flat-rate Imagen + Aux `title` & `expression` (`turn: null`).
 *      - `numberedTurns` counting so Aux rows don't inflate the chat turn count.
 *      - Friendly localized background turn headings (`Auto-title`, `Expression pick`,
 *        `Background task`) instead of `"Turn —"`.
 *      - Generated image badges, suppressed `0 in / 0 out` noise on flat-rate
 *        pure-image rows, `Open Usage →` jump button, and XSS escaping on free-text
 *        model IDs.
 *
 * Run with: node tests/usage-panel.test.js
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    clearCatalogs,
    registerCatalog,
    setLocale,
} from '../js/i18n.js';
import {
    formatChatUsageUsd,
    hasUnpricedRowDimension,
    priceChatModelRows,
    formatTurnEntryHeading,
    renderUsageModelRowHtml,
    renderUsageModalBodyHtml,
} from '../js/util/usage-panel-render.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(__dirname, '../locales');

clearCatalogs();
registerCatalog('en', JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8')));
registerCatalog('ko', JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'ko.json'), 'utf8')));
await setLocale('en', { cache: false, notify: false });

let failures = 0;
async function check(label, fn) {
    try {
        await fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.error(`   ✗ ${label}\n     ${err.stack || err.message}`);
    }
}

console.log('============================================================');
console.log('U-09 Per-Chat Usage Panel Spend & Activity Rendering Tests');
console.log('============================================================\n');

await check('formatChatUsageUsd formats sub-cent, standard, zero, unpriced, and partial floor cleanly', () => {
    assert.equal(formatChatUsageUsd(null), null);
    assert.equal(formatChatUsageUsd(undefined), null);
    assert.equal(formatChatUsageUsd(NaN), null);

    assert.equal(formatChatUsageUsd(0), '~$0.00');
    assert.equal(formatChatUsageUsd(0, { partial: true }), '≥~$0.00');

    // Tiny Aux passes (< 0.01 cent): never collide `≥` and `<`
    assert.equal(formatChatUsageUsd(0.000045), '<$0.0001');
    assert.equal(formatChatUsageUsd(0.000045, { partial: true }), '≥~$0.0000');

    // Single-turn fast chat models ($0.0001 <= usd < $0.01): 4 decimals
    assert.equal(formatChatUsageUsd(0.0039), '~$0.0039');
    assert.equal(formatChatUsageUsd(0.0039, { partial: true }), '≥~$0.0039');

    // $0.01 and above: 2 decimals
    assert.equal(formatChatUsageUsd(0.04835), '~$0.05');
    assert.equal(formatChatUsageUsd(1.234, { partial: true }), '≥~$1.23');
});

await check('renderUsageModalBodyHtml prices chat, web search, Nano Banana image gen, and Aux rows accurately', () => {
    const sampleUsage = {
        rounds: [{}, {}, {}, {}],
        total: {
            turns: 4, // backend total.turns includes null-turn entries; UI counts numberedTurns (2)
            rounds: 4,
            aborted: false,
            outputPartial: false,
            byModel: [
                {
                    provider: 'anthropic',
                    model: 'claude-sonnet-4-6',
                    rounds: 1,
                    inputTokens: 4000,
                    outputTokens: 800,
                    cacheRead: 2000,
                    cacheWrite: 1000,
                    thinkingTokens: null,
                    webSearchRequests: 2,
                    imagesGenerated: 0,
                    aborted: false,
                    outputPartial: false,
                },
                {
                    provider: 'google',
                    model: 'gemini-3.1-flash-image-preview',
                    rounds: 1,
                    inputTokens: 120,
                    outputTokens: 1290,
                    cacheRead: 0,
                    cacheWrite: 0,
                    thinkingTokens: 50,
                    webSearchRequests: 0,
                    imageInputTokens: 0,
                    imageOutputTokens: 1120,
                    imagesGenerated: 1,
                    aborted: false,
                    outputPartial: false,
                },
                {
                    provider: 'google',
                    model: 'gemini-2.5-flash-lite',
                    rounds: 2,
                    inputTokens: 750,
                    outputTokens: 24,
                    cacheRead: 0,
                    cacheWrite: 0,
                    thinkingTokens: null,
                    webSearchRequests: 0,
                    imagesGenerated: 0,
                    aborted: false,
                    outputPartial: false,
                },
            ],
        },
        turns: [
            {
                turn: 1,
                kind: 'chat',
                rounds: 1,
                aborted: false,
                outputPartial: false,
                byModel: [
                    {
                        provider: 'anthropic',
                        model: 'claude-sonnet-4-6',
                        rounds: 1,
                        inputTokens: 4000,
                        outputTokens: 800,
                        cacheRead: 2000,
                        cacheWrite: 1000,
                        thinkingTokens: null,
                        webSearchRequests: 2,
                        imagesGenerated: 0,
                    },
                ],
            },
            {
                turn: null,
                kind: 'title',
                rounds: 1,
                aborted: false,
                outputPartial: false,
                byModel: [
                    {
                        provider: 'google',
                        model: 'gemini-2.5-flash-lite',
                        rounds: 1,
                        inputTokens: 380,
                        outputTokens: 12,
                        cacheRead: 0,
                        cacheWrite: 0,
                        thinkingTokens: null,
                    },
                ],
            },
            {
                turn: null,
                kind: 'expression',
                rounds: 1,
                aborted: false,
                outputPartial: false,
                byModel: [
                    {
                        provider: 'google',
                        model: 'gemini-2.5-flash-lite',
                        rounds: 1,
                        inputTokens: 370,
                        outputTokens: 12,
                        cacheRead: 0,
                        cacheWrite: 0,
                        thinkingTokens: null,
                    },
                ],
            },
            {
                turn: 2,
                kind: 'chat',
                rounds: 1,
                aborted: false,
                outputPartial: false,
                byModel: [
                    {
                        provider: 'google',
                        model: 'gemini-3.1-flash-image-preview',
                        rounds: 1,
                        inputTokens: 120,
                        outputTokens: 1290,
                        cacheRead: 0,
                        cacheWrite: 0,
                        thinkingTokens: 50,
                        imageOutputTokens: 1120,
                        imagesGenerated: 1,
                    },
                ],
            },
        ],
    };

    const html = renderUsageModalBodyHtml(sampleUsage, null);

    // Numbered turns = 2 (Turn 1 and Turn 2), NOT 4 inflated by Aux title & expression!
    assert.match(html, /This chat — 2 turns, 4 provider calls/);
    // Total spend: 0.04835 (Sonnet + 2 searches) + 0.06777 (Nano Banana) + 0.0000846 (Aux) = 0.1162 -> ~$0.12
    assert.match(html, /class="usage-total-cost">~\$0\.12<\/span>/);
    // Per-model spend badges
    assert.match(html, /class="usage-model-cost">~\$0\.05<\/span>/);
    assert.match(html, /class="usage-model-cost">~\$0\.07<\/span>/);
    assert.match(html, /class="usage-model-cost">&lt;\$0\.0001<\/span>/);
    // Web searches + generated image badges
    assert.match(html, /2 web searches/);
    assert.match(html, /1 image/);
    // Friendly Aux labels instead of "Turn —"
    assert.doesNotMatch(html, /Turn —/);
    assert.match(html, /class="usage-turn-n is-background">Auto-title<\/span>/);
    assert.match(html, /class="usage-turn-n is-background">Expression pick<\/span>/);
    // Open Usage jump button
    assert.match(html, /data-action="open-usage-dashboard">Open Usage →<\/button>/);
    // All models priced -> no `*` footnote
    assert.doesNotMatch(html, /usage-unpriced-note/);
});

await check('unpriced custom models omit fake $0.00 and mark mixed chat totals with * footnote', () => {
    const mixedUsage = {
        rounds: [{}, {}],
        total: {
            turns: 1,
            rounds: 2,
            outputPartial: false,
            byModel: [
                {
                    provider: 'anthropic',
                    model: 'claude-haiku-4-5',
                    rounds: 1,
                    inputTokens: 2400,
                    outputTokens: 300,
                    cacheRead: 0,
                    cacheWrite: 0,
                },
                {
                    provider: 'openai',
                    model: 'custom-unpriced-preview',
                    rounds: 1,
                    inputTokens: 5000,
                    outputTokens: 1000,
                    cacheRead: 0,
                    cacheWrite: 0,
                },
            ],
        },
        turns: [],
    };

    const unpricedCardHtml = renderUsageModelRowHtml(mixedUsage.total.byModel[1], null);
    assert.doesNotMatch(unpricedCardHtml, /usage-model-cost/, 'unpriced model must never show a $0.00 badge');

    const bodyHtml = renderUsageModalBodyHtml(mixedUsage, null);
    // Haiku: 2400*1/1e6 + 300*5/1e6 = $0.0039 -> ~$0.0039* on total
    assert.match(bodyHtml, /class="usage-total-cost">~\$0\.0039\*<\/span>/);
    assert.match(bodyHtml, /class="usage-floor usage-unpriced-note">\*/);

    // When user sets a custom rate override for `custom-unpriced-preview`, it prices immediately without `*`!
    const customPricing = {
        openai: {
            'custom-unpriced-preview': { inputPer1M: 2.00, outputPer1M: 8.00 },
        },
    };
    const pricedBodyHtml = renderUsageModalBodyHtml(mixedUsage, customPricing);
    // 0.0039 + (5000*2 + 1000*8)/1e6 (0.018) = 0.0219 -> ~$0.02
    assert.match(pricedBodyHtml, /class="usage-total-cost">~\$0\.02<\/span>/);
    assert.doesNotMatch(pricedBodyHtml, /usage-unpriced-note/);
});

await check('unpriced dimensions (web search, output tokens, cache tokens) flag * while gpt-image-1 image-only output stays exact', () => {
    // claude-3-haiku has token rates but searchPer1K: null
    const row = {
        provider: 'anthropic',
        model: 'claude-3-haiku-20240307',
        inputTokens: 2000,
        outputTokens: 400,
        webSearchRequests: 3,
    };
    const spend = priceChatModelRows([row], null);
    assert.equal(spend.anyPriced, true);
    assert.equal(spend.hasUnpriced, true);
    const cardHtml = renderUsageModelRowHtml(row, null);
    assert.match(cardHtml, /class="usage-model-cost">~\$0\.0010\*<\/span>/);

    // Partial custom rate card with only inputPer1M set (outputPer1M: null) flags * when outputTokens > 0
    const partialCustomPricing = {
        openai: { 'partial-model': { inputPer1M: 2.00 } },
    };
    const partialSpend = priceChatModelRows([{
        provider: 'openai',
        model: 'partial-model',
        inputTokens: 1000,
        outputTokens: 500,
    }], partialCustomPricing);
    assert.equal(partialSpend.anyPriced, true);
    assert.equal(partialSpend.hasUnpriced, true);

    // gpt-image-1 has outputPer1M: null & imageOutputPer1M: 40.00; when outputTokens === imageOutputTokens, no false *
    const gptImgSpend = priceChatModelRows([{
        provider: 'openai',
        model: 'gpt-image-1',
        inputTokens: 100,
        outputTokens: 1056,
        imageOutputTokens: 1056,
        imagesGenerated: 1,
    }], null);
    assert.equal(gptImgSpend.anyPriced, true);
    assert.equal(gptImgSpend.hasUnpriced, false);

    // Explicit 0 rate (free quota) is priced, NOT flagged as unpriced
    const freeSearchPricing = {
        anthropic: { 'claude-3-haiku-20240307': { searchPer1K: 0 } },
    };
    const freeSearchSpend = priceChatModelRows([row], freeSearchPricing);
    assert.equal(freeSearchSpend.hasUnpriced, false);
});

await check('flat-rate pure image rows suppress bogus 0 in / 0 out while empty 0-state chats keep 0 in / 0 out', () => {
    const imagenHtml = renderUsageModelRowHtml({
        provider: 'google',
        model: 'imagen-4.0-generate-001',
        inputTokens: 0,
        outputTokens: 0,
        imagesGenerated: 2,
    }, null);
    assert.match(imagenHtml, /2 images/);
    assert.match(imagenHtml, /~\$0\.08/);
    assert.doesNotMatch(imagenHtml, /0 in/);
    assert.doesNotMatch(imagenHtml, /0 out/);

    const emptyChatHtml = renderUsageModalBodyHtml(null, null);
    assert.match(emptyChatHtml, /0 in/);
    assert.match(emptyChatHtml, /0 out/);
    assert.doesNotMatch(emptyChatHtml, /usage-total-cost/);
});

await check('free-text model IDs are HTML-escaped and Korean locale translates U-09 strings cleanly', async () => {
    const xssHtml = renderUsageModelRowHtml({
        provider: 'openai',
        model: '<img src=x onerror="alert(1)">',
        inputTokens: 10,
        outputTokens: 5,
    }, null);
    assert.doesNotMatch(xssHtml, /<img /);
    assert.match(xssHtml, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);

    await setLocale('ko', { cache: false, notify: false });
    assert.equal(formatTurnEntryHeading({ turn: null, kind: 'title' }).label, '자동 제목');
    assert.equal(formatTurnEntryHeading({ turn: null, kind: 'expression' }).label, '표정 선택');
    assert.equal(formatTurnEntryHeading({ turn: null, kind: 'background' }).label, '백그라운드 작업');
    await setLocale('en', { cache: false, notify: false });
});

console.log('\n------------------------------------------------------------');
if (failures > 0) {
    console.error(`FAILED: ${failures} check(s) failed.`);
    process.exit(1);
} else {
    console.log('ALL U-09 PER-CHAT USAGE PANEL CHECKS PASSED.');
}
