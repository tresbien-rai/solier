/**
 * Usage Dashboard Time-Range & Rollup Math Engine (U-08, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Pure, DOM-free ES module powering `js/views/usage-dashboard.js` and tested in
 * Node by `tests/usage-dashboard.test.js`.
 *
 * Key invariants:
 *   1. All calendar day/week/month boundaries are evaluated in the user's local
 *      IANA timezone (DST-safe), matching the `tz` sent to `GET /api/usage`.
 *   2. Provider hero cards always reflect unfiltered window totals so all saved
 *      APIs can be compared side-by-side while `providerFilter` filters the
 *      Daily pulse, By activity, Models ledger, and Daily log instantaneously.
 *   3. Native `web_search` fees (`breakdown.searchUsd`) recorded on `chat` /
 *      `subagent` / `background` turns are attributed to `Tools & media`
 *      (`native_web_search` sub-kind) while token spend stays on the host
 *      activity, so `chatsUsd + toolsUsd + backgroundUsd === viewTotalUsd`.
 */

import {
    resolveEffectiveRateCard,
    calculateUsageCost,
} from './model-pricing.js';

export const CORE_PROVIDERS = ['anthropic', 'google', 'openai'];

export const ACTIVITY_ORDER = ['chats', 'tools', 'background'];

/**
 * Safely resolve a valid IANA timezone identifier, falling back to `'UTC'`.
 * @param {string|null|undefined} preferredTz
 * @returns {string}
 */
export function resolveValidTimeZone(preferredTz) {
    const candidate = typeof preferredTz === 'string' && preferredTz.trim()
        ? preferredTz.trim()
        : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate });
        return candidate;
    } catch {
        return 'UTC';
    }
}

const zonedFormatterCache = new Map();

function getZonedFormatter(timeZone) {
    if (!zonedFormatterCache.has(timeZone)) {
        zonedFormatterCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        }));
    }
    return zonedFormatterCache.get(timeZone);
}

function getZonedParts(timestampMs, timeZone) {
    const parts = getZonedFormatter(timeZone).formatToParts(new Date(timestampMs));
    const map = {};
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return {
        year: map.year || 1970,
        month: map.month || 1,
        day: map.day || 1,
        hour: map.hour === 24 ? 0 : (map.hour || 0),
        minute: map.minute || 0,
        second: map.second || 0,
    };
}

/**
 * Convert a Unix-ms timestamp to a `YYYY-MM-DD` string in `timeZone`.
 * @param {number} timestampMs
 * @param {string} timeZone
 * @returns {string}
 */
export function formatZonedDateIso(timestampMs, timeZone) {
    const { year, month, day } = getZonedParts(timestampMs, timeZone);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parse a `YYYY-MM-DD` string into `{ year, month, day }` (1-based), or `null`.
 * @param {string} isoDate
 * @returns {{ year: number, month: number, day: number } | null}
 */
export function parseIsoDateParts(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
        probe.getUTCFullYear() !== year
        || probe.getUTCMonth() + 1 !== month
        || probe.getUTCDate() !== day
    ) {
        return null;
    }
    return { year, month, day };
}

/**
 * Shift a `{ year, month, day }` calendar tuple by `deltaDays` using proleptic
 * Gregorian calendar arithmetic.
 */
export function addCalendarDays({ year, month, day }, deltaDays) {
    const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
    return {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
    };
}

export function tupleToIsoDate({ year, month, day }) {
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Compute exact Unix-ms for local midnight `00:00:00.000` on `(year, month, day)`
 * in `timeZone` (2-pass offset resolution handles DST transitions cleanly).
 */
export function zonedMidnightMs(year, month, day, timeZone) {
    const norm = new Date(Date.UTC(year, month - 1, day));
    const ny = norm.getUTCFullYear();
    const nm = norm.getUTCMonth() + 1;
    const nd = norm.getUTCDate();

    const utcGuess = Date.UTC(ny, nm - 1, nd, 0, 0, 0, 0);
    const offsetAt = (ms) => {
        const p = getZonedParts(ms, timeZone);
        const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
        return asUtc - ms;
    };
    const off1 = offsetAt(utcGuess);
    const candidate = utcGuess - off1;
    const off2 = offsetAt(candidate);
    const res = utcGuess - off2;
    const targetIso = tupleToIsoDate({ year: ny, month: nm, day: nd });
    if (res < candidate && formatZonedDateIso(res, timeZone) < targetIso) {
        return candidate;
    }
    return res;
}

/**
 * Enumerate inclusive `YYYY-MM-DD` strings from `startIso` through `endIso`.
 * Capped at `maxDays` as a safety guard against malformed dates.
 */
export function enumerateDateRangeIso(startIso, endIso, maxDays = 400) {
    const start = parseIsoDateParts(startIso);
    const end = parseIsoDateParts(endIso);
    if (!start || !end) return [];
    const out = [];
    let cur = start;
    const endStr = tupleToIsoDate(end);
    while (out.length < maxDays) {
        const curStr = tupleToIsoDate(cur);
        if (curStr > endStr) break;
        out.push(curStr);
        if (curStr === endStr) break;
        cur = addCalendarDays(cur, 1);
    }
    return out;
}

/**
 * Step a calendar anchor date (`YYYY-MM-DD`) backward or forward (`dir` = `-1` or `+1`)
 * by one `calUnit` (`'day' | 'week' | 'month'`), clamped so it doesn't step past `todayIso`.
 */
export function stepCalendarAnchor(anchorIso, calUnit, dir, todayIso) {
    const parsed = parseIsoDateParts(anchorIso) || parseIsoDateParts(todayIso);
    if (!parsed) return todayIso;
    const step = dir < 0 ? -1 : 1;
    let next;
    if (calUnit === 'day') {
        next = addCalendarDays(parsed, step);
    } else if (calUnit === 'week') {
        next = addCalendarDays(parsed, step * 7);
    } else {
        // Month step: clamp day to target month's length
        const totalMonths = parsed.year * 12 + (parsed.month - 1) + step;
        const ny = Math.floor(totalMonths / 12);
        const nm = (totalMonths % 12) + 1;
        const daysInTarget = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
        next = { year: ny, month: nm, day: Math.min(parsed.day, daysInTarget) };
    }
    const nextIso = tupleToIsoDate(next);
    if (todayIso && nextIso > todayIso) return todayIso;
    return nextIso;
}

/**
 * Compute `[fromMs, toMs)` query bounds, expected calendar day keys, and picker
 * metadata for the active time control state (D4).
 *
 * @param {{
 *   timeMode: 'relative'|'calendar',
 *   relWindow?: '24h'|'7d'|'30d'|'all',
 *   calUnit?: 'day'|'week'|'month',
 *   anchorDate?: string|null,
 *   timeZone?: string,
 *   nowMs?: number,
 * }} opts
 */
export function computeUsageTimeRange(opts = {}) {
    const timeZone = resolveValidTimeZone(opts.timeZone);
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const todayIso = formatZonedDateIso(nowMs, timeZone);
    const todayParts = parseIsoDateParts(todayIso);

    const timeMode = opts.timeMode === 'calendar' ? 'calendar' : 'relative';

    if (timeMode === 'relative') {
        const relWindow = ['24h', '7d', '30d', 'all'].includes(opts.relWindow) ? opts.relWindow : '30d';
        if (relWindow === '24h') {
            const fromMs = nowMs - 24 * 60 * 60 * 1000;
            const startIso = formatZonedDateIso(fromMs, timeZone);
            return {
                timeMode,
                relWindow,
                timeZone,
                todayIso,
                fromMs,
                toMs: null,
                startIso,
                endIso: todayIso,
                expectedDates: enumerateDateRangeIso(startIso, todayIso),
                canStepForward: false,
            };
        }
        if (relWindow === '7d' || relWindow === '30d') {
            const span = relWindow === '7d' ? 7 : 30;
            const startTuple = addCalendarDays(todayParts, -(span - 1));
            const startIso = tupleToIsoDate(startTuple);
            const fromMs = zonedMidnightMs(startTuple.year, startTuple.month, startTuple.day, timeZone);
            return {
                timeMode,
                relWindow,
                timeZone,
                todayIso,
                fromMs,
                toMs: null,
                startIso,
                endIso: todayIso,
                expectedDates: enumerateDateRangeIso(startIso, todayIso),
                canStepForward: false,
            };
        }
        // 'all'
        return {
            timeMode,
            relWindow: 'all',
            timeZone,
            todayIso,
            fromMs: null,
            toMs: null,
            startIso: null,
            endIso: todayIso,
            expectedDates: null,
            canStepForward: false,
        };
    }

    // Calendar mode ('day' | 'week' | 'month')
    const calUnit = ['day', 'week', 'month'].includes(opts.calUnit) ? opts.calUnit : 'month';
    let anchorParts = parseIsoDateParts(opts.anchorDate) || todayParts;
    let anchorIso = tupleToIsoDate(anchorParts);
    if (anchorIso > todayIso) {
        anchorParts = todayParts;
        anchorIso = todayIso;
    }

    if (calUnit === 'day') {
        const nextDay = addCalendarDays(anchorParts, 1);
        const fromMs = zonedMidnightMs(anchorParts.year, anchorParts.month, anchorParts.day, timeZone);
        const toMs = zonedMidnightMs(nextDay.year, nextDay.month, nextDay.day, timeZone);
        return {
            timeMode,
            calUnit,
            anchorIso,
            inputValue: anchorIso,
            timeZone,
            todayIso,
            fromMs,
            toMs,
            startIso: anchorIso,
            endIso: anchorIso,
            expectedDates: [anchorIso],
            canStepForward: anchorIso < todayIso,
        };
    }

    if (calUnit === 'week') {
        // ISO Monday-Sunday week containing anchorParts
        const dow = new Date(Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day)).getUTCDay();
        const mondayOffset = dow === 0 ? -6 : 1 - dow;
        const startTuple = addCalendarDays(anchorParts, mondayOffset);
        const endTuple = addCalendarDays(startTuple, 6);
        const afterEnd = addCalendarDays(startTuple, 7);
        const startIso = tupleToIsoDate(startTuple);
        const endIso = tupleToIsoDate(endTuple);
        return {
            timeMode,
            calUnit,
            anchorIso,
            inputValue: anchorIso,
            timeZone,
            todayIso,
            fromMs: zonedMidnightMs(startTuple.year, startTuple.month, startTuple.day, timeZone),
            toMs: zonedMidnightMs(afterEnd.year, afterEnd.month, afterEnd.day, timeZone),
            startIso,
            endIso,
            expectedDates: enumerateDateRangeIso(startIso, endIso),
            canStepForward: endIso < todayIso,
        };
    }

    // 'month' (default calendar billing period)
    const daysInMonth = new Date(Date.UTC(anchorParts.year, anchorParts.month, 0)).getUTCDate();
    const startTuple = { year: anchorParts.year, month: anchorParts.month, day: 1 };
    const endTuple = { year: anchorParts.year, month: anchorParts.month, day: daysInMonth };
    const nextMonthTuple = anchorParts.month === 12
        ? { year: anchorParts.year + 1, month: 1, day: 1 }
        : { year: anchorParts.year, month: anchorParts.month + 1, day: 1 };
    const startIso = tupleToIsoDate(startTuple);
    const endIso = tupleToIsoDate(endTuple);
    const inputValue = `${String(anchorParts.year).padStart(4, '0')}-${String(anchorParts.month).padStart(2, '0')}`;
    const todayMonthPrefix = todayIso.slice(0, 7);

    return {
        timeMode,
        calUnit: 'month',
        anchorIso,
        inputValue,
        timeZone,
        todayIso,
        fromMs: zonedMidnightMs(startTuple.year, startTuple.month, 1, timeZone),
        toMs: zonedMidnightMs(nextMonthTuple.year, nextMonthTuple.month, 1, timeZone),
        startIso,
        endIso,
        expectedDates: enumerateDateRangeIso(startIso, endIso),
        canStepForward: inputValue < todayMonthPrefix,
    };
}

function totalTokensOfRow(m) {
    return (
        (Number(m.inputTokens) || 0)
        + (Number(m.outputTokens) || 0)
        + (Number(m.cacheRead) || 0)
        + (Number(m.cacheWrite) || 0)
    );
}

function formatRateCompactNum(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return Number.isInteger(n) ? `$${n}` : `$${Number(n.toPrecision(4))}`;
}

/**
 * Build the concise up-front rate summary pill metadata for the 4-column Models table.
 */
export function buildUpfrontRateSummary(resolved) {
    if (!resolved || !resolved.isPriced || !resolved.rates) {
        return { isUnset: true, isCustom: false, text: null, unitType: null };
    }
    const r = resolved.rates;
    const isCustom = resolved.source === 'custom';
    const prefix = isCustom ? '● ' : '';

    if (r.perImage != null && r.outputPer1M == null && r.imageOutputPer1M == null) {
        return {
            isUnset: false,
            isCustom,
            text: `${prefix}${formatRateCompactNum(r.perImage)}`,
            unitType: 'perImage',
        };
    }
    if (r.imageOutputPer1M != null) {
        return {
            isUnset: false,
            isCustom,
            text: `${prefix}${formatRateCompactNum(r.inputPer1M)} / ${formatRateCompactNum(r.imageOutputPer1M)}`,
            unitType: 'per1MImage',
        };
    }
    return {
        isUnset: false,
        isCustom,
        text: `${prefix}${formatRateCompactNum(r.inputPer1M)} / ${formatRateCompactNum(r.outputPer1M)}`,
        unitType: 'per1M',
    };
}

/**
 * Price an array of `byModel` rows, returning both totals and whether any row
 * lacked pricing rates, plus separated `searchUsd` so native web search fees on
 * chat turns can be attributed to `Tools & media` without losing total identity.
 */
function priceModelSubset(byModel, modelPricing) {
    let usd = 0;
    let searchUsd = 0;
    let tokenOnlyUsd = 0;
    let anyPriced = false;
    let hasUnpriced = false;
    let tokens = 0;
    let calls = 0;
    let webSearchRequests = 0;
    let pricedSearchRequests = 0;
    let unpricedSearchRequests = 0;
    let imagesGenerated = 0;
    let outputPartial = false;

    for (const m of (byModel || [])) {
        const srch = Number(m.webSearchRequests) || 0;
        calls += Number(m.rounds) || 0;
        tokens += totalTokensOfRow(m);
        webSearchRequests += srch;
        imagesGenerated += Number(m.imagesGenerated) || 0;
        if (m.outputPartial) outputPartial = true;

        const resolved = resolveEffectiveRateCard(m.provider, m.model, modelPricing);
        const cost = calculateUsageCost(m, resolved.rates);
        if (cost.priced) {
            anyPriced = true;
            const sUsd = cost.breakdown?.searchUsd || 0;
            usd += cost.totalUsd;
            searchUsd += sUsd;
            tokenOnlyUsd += (cost.totalUsd - sUsd);
            if (srch > 0) pricedSearchRequests += srch;
        } else {
            hasUnpriced = true;
            if (srch > 0) unpricedSearchRequests += srch;
        }
    }

    return {
        usd,
        searchUsd,
        tokenOnlyUsd,
        anyPriced,
        hasUnpriced,
        tokens,
        calls,
        webSearchRequests,
        pricedSearchRequests,
        unpricedSearchRequests,
        imagesGenerated,
        outputPartial,
    };
}

/**
 * Transform a raw `GET /api/usage` response + `modelPricing` overrides + UI state
 * into a complete, priced view-model for the `Usage` dashboard (U-08).
 *
 * @param {Object|null} apiSummary - Payload from `GET /api/usage`
 * @param {{
 *   modelPricing?: Object|null,
 *   providerFilter?: string,
 *   rangeMeta: ReturnType<typeof computeUsageTimeRange>,
 *   apiKeyStatus?: Object,
 *   resolveModelName?: (provider: string, modelId: string) => string,
 * }} opts
 */
export function buildDashboardViewModel(apiSummary, opts = {}) {
    const summary = apiSummary || { total: { calls: 0, byModel: [] }, byProvider: [], byActivity: [], byKind: [], byDay: [] };
    const modelPricing = opts.modelPricing || {};
    const rangeMeta = opts.rangeMeta || computeUsageTimeRange();
    const apiKeyStatus = opts.apiKeyStatus || {};
    const resolveName = typeof opts.resolveModelName === 'function'
        ? opts.resolveModelName
        : (_p, mid) => mid;

    const allModelRows = Array.isArray(summary.total?.byModel) ? summary.total.byModel : [];

    // 1. Unfiltered Provider Hero Cards (always show Anthropic, Google, OpenAI + any custom provider present)
    const seenProviders = new Set(CORE_PROVIDERS);
    for (const m of allModelRows) {
        if (m.provider) seenProviders.add(m.provider);
    }
    const orderedProviders = [
        ...CORE_PROVIDERS,
        ...[...seenProviders].filter((p) => !CORE_PROVIDERS.includes(p)).sort(),
    ];

    const grandRollup = priceModelSubset(allModelRows, modelPricing);

    const providerCards = orderedProviders.map((pid) => {
        const subset = allModelRows.filter((m) => m.provider === pid);
        const priced = priceModelSubset(subset, modelPricing);
        return {
            id: pid,
            hasKey: Boolean(apiKeyStatus[pid]?.hasKey),
            modelsCount: subset.length,
            calls: priced.calls,
            tokens: priced.tokens,
            usd: priced.usd,
            anyPriced: priced.anyPriced,
            hasUnpriced: priced.hasUnpriced,
            outputPartial: priced.outputPartial,
            spendPct: grandRollup.usd > 0 ? (priced.usd / grandRollup.usd) * 100 : 0,
            tokenPct: grandRollup.tokens > 0 ? (priced.tokens / grandRollup.tokens) * 100 : 0,
        };
    });

    const activeFilter = (opts.providerFilter && opts.providerFilter !== 'all' && seenProviders.has(opts.providerFilter))
        ? opts.providerFilter
        : 'all';
    const matchProvider = (m) => activeFilter === 'all' || m.provider === activeFilter;

    // 2. Filtered Model Ledger Rows
    const filteredRawModels = allModelRows.filter(matchProvider);
    const viewRollup = priceModelSubset(filteredRawModels, modelPricing);

    const modelRows = filteredRawModels.map((m) => {
        const resolved = resolveEffectiveRateCard(m.provider, m.model, modelPricing);
        const cost = calculateUsageCost(m, resolved.rates);
        const tokens = totalTokensOfRow(m);
        return {
            provider: m.provider,
            model: m.model,
            displayName: resolveName(m.provider, m.model),
            calls: Number(m.rounds) || 0,
            inputTokens: Number(m.inputTokens) || 0,
            outputTokens: Number(m.outputTokens) || 0,
            cacheRead: Number(m.cacheRead) || 0,
            cacheWrite: Number(m.cacheWrite) || 0,
            thinkingTokens: m.thinkingTokens ?? null,
            webSearchRequests: Number(m.webSearchRequests) || 0,
            imageInputTokens: Number(m.imageInputTokens) || 0,
            imageOutputTokens: Number(m.imageOutputTokens) || 0,
            imagesGenerated: Number(m.imagesGenerated) || 0,
            outputPartial: Boolean(m.outputPartial),
            tokens,
            priced: cost.priced,
            usd: cost.totalUsd,
            breakdown: cost.breakdown,
            resolvedRates: resolved,
            rateSummary: buildUpfrontRateSummary(resolved),
            spendPct: (cost.priced && viewRollup.usd > 0) ? (cost.totalUsd / viewRollup.usd) * 100 : 0,
            tokenPct: viewRollup.tokens > 0 ? (tokens / viewRollup.tokens) * 100 : 0,
        };
    }).sort((a, b) => {
        if (a.priced !== b.priced) return a.priced ? -1 : 1;
        if ((b.usd || 0) !== (a.usd || 0)) return (b.usd || 0) - (a.usd || 0);
        return b.tokens - a.tokens;
    });

    const unpricedModels = modelRows.filter((r) => !r.priced);

    // 3. Filtered By-Activity & Sub-Kind Breakdown (shifting native web search fees to Tools & media)
    const actAcc = {
        chats: { id: 'chats', usd: 0, tokens: 0, calls: 0, nativeSearches: 0, anyPriced: false, hasUnpriced: false, outputPartial: false, subkinds: [] },
        tools: { id: 'tools', usd: 0, tokens: 0, calls: 0, nativeSearches: 0, anyPriced: false, hasUnpriced: false, outputPartial: false, subkinds: [] },
        background: { id: 'background', usd: 0, tokens: 0, calls: 0, nativeSearches: 0, anyPriced: false, hasUnpriced: false, outputPartial: false, subkinds: [] },
    };

    let shiftedSearchUsd = 0;
    let shiftedSearchCount = 0;
    let shiftedPricedSearchCount = 0;
    let shiftedUnpricedSearchCount = 0;

    for (const kRow of (summary.byKind || [])) {
        const kModels = (kRow.byModel || []).filter(matchProvider);
        if (kModels.length === 0) continue;
        const p = priceModelSubset(kModels, modelPricing);
        const bucketId = ACTIVITY_ORDER.includes(kRow.activity) ? kRow.activity : 'chats';
        const bucket = actAcc[bucketId];

        if (bucketId !== 'tools' && p.webSearchRequests > 0) {
            // Token spend stays on host kind; native search fees move to Tools & media
            bucket.usd += p.tokenOnlyUsd;
            shiftedSearchUsd += p.searchUsd;
            shiftedSearchCount += p.webSearchRequests;
            shiftedPricedSearchCount += p.pricedSearchRequests;
            shiftedUnpricedSearchCount += p.unpricedSearchRequests;
            bucket.subkinds.push({
                kind: kRow.kind,
                calls: p.calls,
                tokens: p.tokens,
                usd: p.anyPriced ? p.tokenOnlyUsd : null,
                outputPartial: p.outputPartial,
                imagesGenerated: p.imagesGenerated,
                webSearchRequests: 0,
            });
        } else {
            bucket.usd += p.usd;
            bucket.subkinds.push({
                kind: kRow.kind,
                calls: p.calls,
                tokens: p.tokens,
                usd: p.anyPriced ? p.usd : null,
                outputPartial: p.outputPartial,
                imagesGenerated: p.imagesGenerated,
                webSearchRequests: p.webSearchRequests,
            });
        }
        bucket.tokens += p.tokens;
        bucket.calls += p.calls;
        if (p.anyPriced) bucket.anyPriced = true;
        if (p.hasUnpriced) bucket.hasUnpriced = true;
        if (p.outputPartial) bucket.outputPartial = true;
    }

    if (shiftedSearchCount > 0) {
        actAcc.tools.usd += shiftedSearchUsd;
        actAcc.tools.nativeSearches += shiftedSearchCount;
        if (shiftedPricedSearchCount > 0) actAcc.tools.anyPriced = true;
        if (shiftedUnpricedSearchCount > 0) actAcc.tools.hasUnpriced = true;
        actAcc.tools.subkinds.push({
            kind: 'native_web_search',
            calls: shiftedSearchCount,
            tokens: 0,
            usd: shiftedPricedSearchCount > 0 ? shiftedSearchUsd : null,
            outputPartial: false,
            imagesGenerated: 0,
            webSearchRequests: shiftedSearchCount,
        });
    }

    const activities = ACTIVITY_ORDER.map((id) => {
        const a = actAcc[id];
        a.subkinds.sort((x, y) => (y.usd || 0) - (x.usd || 0) || y.calls - x.calls);
        return {
            ...a,
            hasActivity: a.calls > 0 || a.nativeSearches > 0 || a.tokens > 0 || a.usd > 0,
            spendPct: viewRollup.usd > 0 ? (a.usd / viewRollup.usd) * 100 : 0,
            tokenPct: viewRollup.tokens > 0 ? (a.tokens / viewRollup.tokens) * 100 : 0,
        };
    });

    // 4. Daily Series (`chartBars` for Daily pulse + `activeDays` newest-first for Daily log)
    const rawByDayMap = new Map();
    for (const d of (summary.byDay || [])) {
        const dayModels = (d.byModel || []).filter(matchProvider);
        if (dayModels.length === 0) continue;
        const dayTotal = priceModelSubset(dayModels, modelPricing);

        const dayActUsd = { chats: 0, tools: 0, background: 0 };
        const dayActTok = { chats: 0, tools: 0, background: 0 };
        const dayActUsed = { chats: false, tools: false, background: false };
        const dayActPriced = { chats: false, tools: false, background: false };
        for (const da of (d.byActivity || [])) {
            const daModels = (da.byModel || []).filter(matchProvider);
            if (daModels.length === 0) continue;
            const p = priceModelSubset(daModels, modelPricing);
            const aid = ACTIVITY_ORDER.includes(da.activity) ? da.activity : 'chats';
            dayActUsed[aid] = true;
            if (p.anyPriced) dayActPriced[aid] = true;
            if (aid !== 'tools' && p.webSearchRequests > 0) {
                dayActUsd[aid] += p.tokenOnlyUsd;
                dayActUsd.tools += p.searchUsd;
                dayActUsed.tools = true;
                if (p.pricedSearchRequests > 0) dayActPriced.tools = true;
            } else {
                dayActUsd[aid] += p.usd;
            }
            dayActTok[aid] += p.tokens;
        }

        const pricedModels = dayModels.map((m) => {
            const resolved = resolveEffectiveRateCard(m.provider, m.model, modelPricing);
            const cost = calculateUsageCost(m, resolved.rates);
            return {
                provider: m.provider,
                model: m.model,
                displayName: resolveName(m.provider, m.model),
                calls: Number(m.rounds) || 0,
                tokens: totalTokensOfRow(m),
                priced: cost.priced,
                usd: cost.totalUsd,
                outputPartial: Boolean(m.outputPartial),
            };
        }).sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.tokens - a.tokens);

        rawByDayMap.set(d.date, {
            date: d.date,
            calls: dayTotal.calls,
            tokens: dayTotal.tokens,
            usd: dayTotal.usd,
            anyPriced: dayTotal.anyPriced,
            hasUnpriced: dayTotal.hasUnpriced,
            outputPartial: dayTotal.outputPartial,
            chatsUsd: dayActUsd.chats,
            toolsUsd: dayActUsd.tools,
            backgroundUsd: dayActUsd.background,
            chatsPriced: dayActPriced.chats || !dayActUsed.chats,
            toolsPriced: dayActPriced.tools || !dayActUsed.tools,
            backgroundPriced: dayActPriced.background || !dayActUsed.background,
            chatsTokens: dayActTok.chats,
            toolsTokens: dayActTok.tools,
            backgroundTokens: dayActTok.background,
            models: pricedModels,
            providers: [...new Set(pricedModels.map((x) => x.provider))],
        });
    }

    const emptyDay = (date) => ({
        date,
        calls: 0,
        tokens: 0,
        usd: 0,
        anyPriced: false,
        hasUnpriced: false,
        outputPartial: false,
        chatsUsd: 0,
        toolsUsd: 0,
        backgroundUsd: 0,
        chatsPriced: true,
        toolsPriced: true,
        backgroundPriced: true,
        chatsTokens: 0,
        toolsTokens: 0,
        backgroundTokens: 0,
        models: [],
        providers: [],
    });

    let timelineDates = rangeMeta.expectedDates;
    if (!timelineDates) {
        // 'all' time mode: span from earliest active date (or 7 days ago if empty/short) through today
        const sortedActiveDates = [...rawByDayMap.keys()].sort();
        const todayParts = parseIsoDateParts(rangeMeta.todayIso);
        const sevenAgoIso = tupleToIsoDate(addCalendarDays(todayParts, -6));
        const earliest = sortedActiveDates.length > 0 && sortedActiveDates[0] < sevenAgoIso
            ? sortedActiveDates[0]
            : sevenAgoIso;
        // Cap continuous daily bars to the last 60 days so bars stay crisp and clickable;
        // Daily log below still lists every active date in full history.
        const sixtyAgoIso = tupleToIsoDate(addCalendarDays(todayParts, -59));
        const chartStart = earliest < sixtyAgoIso ? sixtyAgoIso : earliest;
        timelineDates = enumerateDateRangeIso(chartStart, rangeMeta.todayIso, 62);
    }

    const chartDays = timelineDates.map((date) => rawByDayMap.get(date) || emptyDay(date));
    const activeDaysDesc = [...rawByDayMap.values()].sort((a, b) => b.date.localeCompare(a.date));

    return {
        providerFilter: activeFilter,
        grand: grandRollup,
        view: viewRollup,
        providerCards,
        modelRows,
        unpricedModels,
        activities,
        chartDays,
        activeDaysDesc,
        isEmpty: allModelRows.length === 0,
        isFilteredEmpty: modelRows.length === 0,
    };
}
