/**
 * Account Usage Dashboard Math & View-Model Tests (U-08)
 *
 * Covers `js/util/usage-dashboard-math.js`:
 *   1. Local IANA timezone boundaries (`zonedMidnightMs`, Rolling `24h/7d/30d/all`,
 *      Calendar `day/week/month`, and `stepCalendarAnchor` forward clamping).
 *   2. Up-front rate summaries (`$3 / $15 /M`, custom `●` prefix, flat `/img`,
 *      token `/M img`, and unset `Set rates…`).
 *   3. `buildDashboardViewModel`:
 *      - Unfiltered provider hero totals & share percentages alongside instant
 *        client-side `providerFilter` on models, activities, and daily logs.
 *      - Native `web_search` tool fees (`breakdown.searchUsd`) on `chat` turns
 *        attributed to `Tools & media` (`native_web_search`) while preserving
 *        `chatsUsd + toolsUsd + backgroundUsd === view.usd`.
 *      - Continuous daily bar filling across quiet days and 60-day `All time` cap.
 *
 * Run with: node tests/usage-dashboard.test.js
 */

import assert from 'node:assert/strict';
import {
    zonedMidnightMs,
    formatZonedDateIso,
    stepCalendarAnchor,
    computeUsageTimeRange,
    buildUpfrontRateSummary,
    buildDashboardViewModel,
} from '../js/util/usage-dashboard-math.js';
import { resolveEffectiveRateCard } from '../js/util/model-pricing.js';
import { escapeHtml } from '../js/util/format.js';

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

function approxEqual(actual, expected, eps = 1e-6, msg = '') {
    assert.ok(
        typeof actual === 'number' && Math.abs(actual - expected) <= eps,
        `${msg ? `${msg}: ` : ''}expected ${expected}, got ${actual}`
    );
}

console.log('============================================================');
console.log('Usage Dashboard Math & View-Model Test (U-08)');
console.log('============================================================\n');

console.log('1. Zoned calendar & rolling window math...');

await check('zonedMidnightMs resolves exact local midnights across America/Los_Angeles and Asia/Seoul', () => {
    // 2026-12-21 00:00:00 PST (UTC-8) === 2026-12-21T08:00:00.000Z
    const laMid = zonedMidnightMs(2026, 12, 21, 'America/Los_Angeles');
    assert.equal(laMid, Date.UTC(2026, 12 - 1, 21, 8, 0, 0, 0));

    // 2026-12-21 00:00:00 KST (UTC+9) === 2026-12-20T15:00:00.000Z
    const kstMid = zonedMidnightMs(2026, 12, 21, 'Asia/Seoul');
    assert.equal(kstMid, Date.UTC(2026, 12 - 1, 20, 15, 0, 0, 0));

    // Midnight DST spring-forward (00:00 -> 01:00) in America/Havana on 2026-03-08 never slips back into 2026-03-07
    const havanaSpring = zonedMidnightMs(2026, 3, 8, 'America/Havana');
    assert.equal(formatZonedDateIso(havanaSpring, 'America/Havana'), '2026-03-08');
    assert.equal(formatZonedDateIso(havanaSpring - 1, 'America/Havana'), '2026-03-07');
});

await check('computeUsageTimeRange computes 7d, 30d, and Calendar day/week/month bounds accurately', () => {
    // Anchor now: 2026-12-21T18:30:00-08:00 (2026-12-22T02:30:00Z — already Dec 22 in UTC, still Dec 21 in LA!)
    const nowMs = Date.UTC(2026, 11, 22, 2, 30, 0);

    const r7 = computeUsageTimeRange({
        timeMode: 'relative',
        relWindow: '7d',
        timeZone: 'America/Los_Angeles',
        nowMs,
    });
    assert.equal(r7.todayIso, '2026-12-21');
    assert.equal(r7.startIso, '2026-12-15');
    assert.equal(r7.expectedDates.length, 7);
    assert.equal(r7.fromMs, Date.UTC(2026, 11, 15, 8, 0, 0));
    assert.equal(r7.toMs, null);

    const calMonth = computeUsageTimeRange({
        timeMode: 'calendar',
        calUnit: 'month',
        anchorDate: '2026-11-15',
        timeZone: 'America/Los_Angeles',
        nowMs,
    });
    assert.equal(calMonth.inputValue, '2026-11');
    assert.equal(calMonth.expectedDates.length, 30);
    assert.equal(calMonth.expectedDates[0], '2026-11-01');
    assert.equal(calMonth.expectedDates[29], '2026-11-30');
    assert.equal(calMonth.canStepForward, true);

    const curMonth = computeUsageTimeRange({
        timeMode: 'calendar',
        calUnit: 'month',
        anchorDate: '2026-12-21',
        timeZone: 'America/Los_Angeles',
        nowMs,
    });
    assert.equal(curMonth.canStepForward, false);

    // stepCalendarAnchor clamps to todayIso when stepping into the future
    assert.equal(stepCalendarAnchor('2026-12-21', 'day', 1, '2026-12-21'), '2026-12-21');
    assert.equal(stepCalendarAnchor('2026-03-31', 'month', -1, '2026-12-21'), '2026-02-28');
});

console.log('\n2. Up-front rate pill formatting...');

await check('buildUpfrontRateSummary formats chat, custom override, flat per-image, token image, and unset models', () => {
    const sonnet = buildUpfrontRateSummary(resolveEffectiveRateCard('anthropic', 'claude-sonnet-4-6', {}));
    assert.deepEqual(sonnet, { isUnset: false, isCustom: false, text: '$3 / $15', unitType: 'per1M' });

    const custom = buildUpfrontRateSummary(resolveEffectiveRateCard('anthropic', 'claude-sonnet-4-6', {
        anthropic: { 'claude-sonnet-4-6': { inputPer1M: 2.5 } },
    }));
    assert.deepEqual(custom, { isUnset: false, isCustom: true, text: '● $2.5 / $15', unitType: 'per1M' });

    const imagen = buildUpfrontRateSummary(resolveEffectiveRateCard('google', 'imagen-4.0-generate-001', {}));
    assert.deepEqual(imagen, { isUnset: false, isCustom: false, text: '$0.04', unitType: 'perImage' });

    const nano = buildUpfrontRateSummary(resolveEffectiveRateCard('google', 'gemini-3.1-flash-image-preview', {}));
    assert.deepEqual(nano, { isUnset: false, isCustom: false, text: '$0.5 / $60', unitType: 'per1MImage' });

    const unset = buildUpfrontRateSummary(resolveEffectiveRateCard('openai', 'ft:custom-unknown', {}));
    assert.equal(unset.isUnset, true);
});

console.log('\n3. View-model rollups, native search fee routing & provider filtering...');

await check('buildDashboardViewModel routes native web_search fees to Tools & media while preserving exact USD sum', () => {
    // Fixture:
    // - claude-sonnet-4-6 (`chat` kind): 1M input ($3), 100K output ($1.50), 10 web searches ($0.10) => $4.60 total
    // - gemini-2.5-flash-lite (`title` kind -> `background`): 1M input ($0.10), 100K output ($0.04) => $0.14 total
    // - imagen-4.0-generate-001 (`image_gen` kind -> `tools`): 2 images ($0.08) => $0.08 total
    // - ft:custom-unpriced (`chat` kind): 50K input, 10K output => unpriced (null)
    const sonnetRow = {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        rounds: 5,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 10,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 0,
        outputPartial: false,
    };
    const auxRow = {
        provider: 'google',
        model: 'gemini-2.5-flash-lite',
        rounds: 8,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 0,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 0,
        outputPartial: false,
    };
    const imgRow = {
        provider: 'google',
        model: 'imagen-4.0-generate-001',
        rounds: 2,
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 0,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 2,
        outputPartial: false,
    };
    const unpricedRow = {
        provider: 'openai',
        model: 'ft:custom-unpriced',
        rounds: 1,
        inputTokens: 50_000,
        outputTokens: 10_000,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 0,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 0,
        outputPartial: false,
    };

    const apiSummary = {
        total: { calls: 16, byModel: [sonnetRow, auxRow, imgRow, unpricedRow] },
        byKind: [
            { kind: 'chat', activity: 'chats', calls: 6, byModel: [sonnetRow, unpricedRow] },
            { kind: 'title', activity: 'background', calls: 8, byModel: [auxRow] },
            { kind: 'image_gen', activity: 'tools', calls: 2, byModel: [imgRow] },
        ],
        byDay: [
            {
                date: '2026-12-21',
                calls: 16,
                byModel: [sonnetRow, auxRow, imgRow, unpricedRow],
                byActivity: [
                    { activity: 'chats', calls: 6, byModel: [sonnetRow, unpricedRow] },
                    { activity: 'background', calls: 8, byModel: [auxRow] },
                    { activity: 'tools', calls: 2, byModel: [imgRow] },
                ],
            },
        ],
    };

    const rangeMeta = computeUsageTimeRange({
        timeMode: 'relative',
        relWindow: '7d',
        timeZone: 'America/Los_Angeles',
        nowMs: Date.UTC(2026, 11, 21, 20, 0, 0),
    });

    const vm = buildDashboardViewModel(apiSummary, {
        modelPricing: {},
        providerFilter: 'all',
        rangeMeta,
        apiKeyStatus: { anthropic: { hasKey: true }, google: { hasKey: true }, openai: { hasKey: false } },
    });

    // Grand total USD = $4.60 + $0.14 + $0.08 = $4.82
    approxEqual(vm.grand.usd, 4.82);
    assert.equal(vm.unpricedModels.length, 1);
    assert.equal(vm.unpricedModels[0].model, 'ft:custom-unpriced');

    // Activities: Chats = $4.50 (token spend only), Tools = $0.08 (imagen) + $0.10 (native search) = $0.18, Background = $0.14
    const chatsAct = vm.activities.find((a) => a.id === 'chats');
    const toolsAct = vm.activities.find((a) => a.id === 'tools');
    const bgAct = vm.activities.find((a) => a.id === 'background');
    approxEqual(chatsAct.usd, 4.50);
    approxEqual(toolsAct.usd, 0.18);
    approxEqual(bgAct.usd, 0.14);
    approxEqual(chatsAct.usd + toolsAct.usd + bgAct.usd, vm.view.usd);
    assert.ok(toolsAct.subkinds.some((sk) => sk.kind === 'native_web_search' && sk.calls === 10));

    // Continuous 7-day chart filled with 6 quiet $0 days + active 2026-12-21
    assert.equal(vm.chartDays.length, 7);
    assert.equal(vm.activeDaysDesc.length, 1);
    const activeDay = vm.chartDays[6];
    assert.equal(activeDay.date, '2026-12-21');
    approxEqual(activeDay.chatsUsd, 4.50);
    approxEqual(activeDay.toolsUsd, 0.18);
    approxEqual(activeDay.backgroundUsd, 0.14);

    // Provider filtering ('google') filters view/models/activities while keeping all 3 hero providerCards intact
    const googleVm = buildDashboardViewModel(apiSummary, {
        modelPricing: {},
        providerFilter: 'google',
        rangeMeta,
    });
    assert.equal(googleVm.providerCards.length, 3);
    approxEqual(googleVm.grand.usd, 4.82, 1e-6, 'hero grand total stays unfiltered');
    approxEqual(googleVm.view.usd, 0.22, 1e-6, 'filtered view shows Google only ($0.14 + $0.08)');
    assert.equal(googleVm.modelRows.length, 2);
    assert.equal(googleVm.unpricedModels.length, 0);
});

await check('escapeHtml escapes quotes for HTML attribute safety and unpriced native web searches never report fake $0.00', () => {
    assert.equal(
        escapeHtml(`ft:x" onmouseover="alert('1') & <tag>`),
        'ft:x&quot; onmouseover=&quot;alert(&#39;1&#39;) &amp; &lt;tag&gt;'
    );
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');

    const unpricedSearchChat = {
        provider: 'openai',
        model: 'ft:unpriced-searcher',
        rounds: 3,
        inputTokens: 80_000,
        outputTokens: 20_000,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 5,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 0,
        outputPartial: true,
    };
    const rangeMeta = computeUsageTimeRange({
        timeMode: 'relative',
        relWindow: '7d',
        timeZone: 'UTC',
        nowMs: Date.UTC(2026, 11, 21, 12, 0, 0),
    });
    const vm = buildDashboardViewModel({
        total: { calls: 3, byModel: [unpricedSearchChat] },
        byKind: [{ kind: 'chat', activity: 'chats', calls: 3, byModel: [unpricedSearchChat] }],
        byDay: [{
            date: '2026-12-21',
            calls: 3,
            byModel: [unpricedSearchChat],
            byActivity: [{ activity: 'chats', calls: 3, byModel: [unpricedSearchChat] }],
        }],
    }, { rangeMeta });

    const chats = vm.activities.find((a) => a.id === 'chats');
    const tools = vm.activities.find((a) => a.id === 'tools');
    assert.equal(chats.anyPriced, false);
    assert.equal(chats.outputPartial, true, 'outputPartial propagates to activity');
    assert.equal(tools.hasActivity, true, 'native searches mark Tools & media active');
    assert.equal(tools.anyPriced, false, 'unpriced native searches never mark Tools as priced $0.00');
    assert.equal(tools.subkinds[0].usd, null);

    const day = vm.chartDays[6];
    assert.equal(day.chatsPriced, false);
    assert.equal(day.toolsPriced, false);
    assert.equal(day.backgroundPriced, true, 'unused activity stays quiet rather than unpriced');
    assert.equal(day.models[0].outputPartial, true);
});

console.log('\n============================================================');
if (failures > 0) {
    console.error(`FAILED: ${failures} usage-dashboard check(s) failed`);
    process.exit(1);
}
console.log('All U-08 usage dashboard tests passed!');
console.log('============================================================');
