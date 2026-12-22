/**
 * Per-chat Usage Modal Formatting & HTML Rendering (U-04 / U-09).
 *
 * Pure, DOM-free ES module powering `js/views/usage-panel.js` and tested directly
 * in Node by `tests/usage-panel.test.js`.
 *
 * Upholds three rules (`USAGE_MEASUREMENT_DESIGN.md` & `USAGE_DASHBOARD_DESIGN.md` D3):
 *   1. Token counts stay strictly grouped per `(provider, model)` — never summed
 *      into a cross-model token bucket.
 *   2. Estimated dollar spend (`~$X.XX`) is computed dynamically from the user's
 *      effective rate cards (`model-pricing.js`), omitted cleanly (never fake `$0.00`)
 *      when a model has no rates set, and annotated with `*` when an unpriced model
 *      or unpriced tool dimension participates.
 *   3. Interrupted rounds (`outputPartial`) propagate a `≥` floor prefix to both
 *      output token counts and estimated spend, never colliding with `<` (`≥~$0.0000`
 *      rather than contradictory `≥<$0.0001`).
 */

import { escapeHtml } from './format.js';
import {
    resolveEffectiveRateCard,
    calculateUsageCost,
} from './model-pricing.js';
import {
    t,
    tp,
    formatCompactNumber,
    formatLocaleNumber,
} from '../i18n.js';

/**
 * Format a per-chat or per-turn USD spend figure with sub-cent readability.
 * Single turns and Aux passes frequently cost `$0.0002`–`$0.0080`, so values in
 * `[$0.0001, $0.01)` render to 4 decimal places while `$0.01+` renders to 2.
 *
 * @param {number|null|undefined} amount
 * @param {{ partial?: boolean }} [opts]
 * @returns {string|null} Formatted string (e.g., `"~$0.04"`, `"~$0.0018"`, `"<$0.0001"`), or `null` if unpriced.
 */
export function formatChatUsageUsd(amount, { partial = false } = {}) {
    if (amount == null || !Number.isFinite(amount)) return null;
    const clamped = Math.max(0, amount);
    const floorMark = partial ? '≥' : '';
    if (clamped === 0) {
        return `${floorMark}~$0.00`;
    }
    if (clamped < 0.0001) {
        return partial ? '≥~$0.0000' : '<$0.0001';
    }
    if (clamped < 0.01) {
        return `${floorMark}~$${clamped.toFixed(4)}`;
    }
    return `${floorMark}~$${clamped.toFixed(2)}`;
}

/**
 * Check whether an otherwise-priced model row includes activity on a billing
 * dimension whose rate is `null` (e.g., web search requests with `searchPer1K == null`,
 * output tokens when `outputPer1M == null`, or cache tokens with `cacheReadPer1M == null`).
 */
export function hasUnpricedRowDimension(m, rates) {
    if (!m || !rates) return false;
    const inputTokens = Math.max(0, Number(m.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(m.outputTokens) || 0);
    const cacheRead = Math.max(0, Number(m.cacheRead) || 0);
    const cacheWrite = Math.max(0, Number(m.cacheWrite) || 0);
    const webSearchRequests = Math.max(0, Number(m.webSearchRequests) || 0);
    const imageInputTokens = Math.max(0, Number(m.imageInputTokens) || 0);
    const imageOutputTokens = Math.max(0, Number(m.imageOutputTokens) || 0);
    const imagesGenerated = Math.max(0, Number(m.imagesGenerated) || 0);

    const hasSeparateImageIn = typeof rates.imageInputPer1M === 'number' && Number.isFinite(rates.imageInputPer1M);
    const hasSeparateImageOut = typeof rates.imageOutputPer1M === 'number' && Number.isFinite(rates.imageOutputPer1M);
    const hasFlatPerImage = typeof rates.perImage === 'number' && Number.isFinite(rates.perImage);

    const textInputTokens = hasSeparateImageIn ? Math.max(0, inputTokens - imageInputTokens) : inputTokens;
    const textOutputTokens = ((hasSeparateImageOut || (hasFlatPerImage && imagesGenerated > 0)) && imageOutputTokens > 0)
        ? Math.max(0, outputTokens - imageOutputTokens)
        : outputTokens;

    if (webSearchRequests > 0 && rates.searchPer1K == null) return true;
    if (imagesGenerated > 0 && outputTokens === 0 && imageOutputTokens === 0 && !hasFlatPerImage) return true;
    if (textInputTokens > 0 && rates.inputPer1M == null && !hasFlatPerImage) return true;
    if (textOutputTokens > 0 && rates.outputPer1M == null && !hasFlatPerImage) return true;
    if (cacheRead > 0 && rates.cacheReadPer1M == null) return true;
    if (cacheWrite > 0 && rates.cacheWritePer1M == null) return true;
    return false;
}

/**
 * Price a list of `byModel` rows for a conversation or turn.
 *
 * @param {Array<Object>} byModel
 * @param {Object|null} modelPricing
 * @returns {{ totalUsd: number|null, anyPriced: boolean, hasUnpriced: boolean }}
 */
export function priceChatModelRows(byModel, modelPricing = null) {
    const list = Array.isArray(byModel) ? byModel : [];
    let sum = 0;
    let anyPriced = false;
    let hasUnpriced = false;

    for (const m of list) {
        const resolved = resolveEffectiveRateCard(m.provider, m.model, modelPricing);
        const cost = calculateUsageCost(m, resolved.rates);
        if (cost.priced) {
            anyPriced = true;
            sum += cost.totalUsd;
            if (hasUnpricedRowDimension(m, resolved.rates)) {
                hasUnpriced = true;
            }
        } else {
            hasUnpriced = true;
        }
    }

    return {
        totalUsd: anyPriced ? sum : null,
        anyPriced,
        hasUnpriced,
    };
}

/** `1,234` / `≥1,234` when a partial round is folded in. */
function count(n, partial) {
    return `${partial ? '≥' : ''}${formatCompactNumber(n || 0)}`;
}

/**
 * Resolve a localized display label for a `turns[i]` entry, giving chat-attached
 * background calls (`turn == null`) friendly names rather than `"Turn —"`.
 * Uses explicit literal keys so `tests/i18n.test.js` statically verifies every key.
 */
export function formatTurnEntryHeading(turnEntry) {
    if (turnEntry && turnEntry.turn != null) {
        const turnDisplay = formatLocaleNumber(turnEntry.turn);
        return {
            label: t('usage.turnLabel', { turn: turnDisplay }, `Turn ${turnDisplay}`),
            isBackground: false,
        };
    }

    const kind = turnEntry?.kind || 'background';
    switch (kind) {
        case 'title':
            return { label: t('usage.auxTitleLabel', {}, 'Auto-title'), isBackground: true };
        case 'expression':
            return { label: t('usage.auxExpressionLabel', {}, 'Expression pick'), isBackground: true };
        case 'memory_extract':
            return { label: t('usage.auxMemoryExtractLabel', {}, 'Memory extraction'), isBackground: true };
        case 'memory_tidy':
            return { label: t('usage.auxMemoryTidyLabel', {}, 'Memory tidy'), isBackground: true };
        case 'persona_card':
            return { label: t('usage.auxPersonaCardLabel', {}, 'Calling card'), isBackground: true };
        case 'subagent':
            return { label: t('usage.auxSubagentLabel', {}, 'Sub-agent consult'), isBackground: true };
        default:
            return { label: t('usage.auxBackgroundLabel', {}, 'Background task'), isBackground: true };
    }
}

/**
 * Render one `(provider, model)` usage card.
 */
export function renderUsageModelRowHtml(m, modelPricing = null) {
    const resolved = resolveEffectiveRateCard(m.provider, m.model, modelPricing);
    const cost = calculateUsageCost(m, resolved.rates);
    const rowHasUnpricedDim = cost.priced && hasUnpricedRowDimension(m, resolved.rates);
    const formattedUsd = cost.priced
        ? formatChatUsageUsd(cost.totalUsd, { partial: Boolean(m.outputPartial) })
        : null;
    const costHtml = formattedUsd
        ? `<span class="usage-model-cost">${escapeHtml(formattedUsd)}${rowHasUnpricedDim ? '*' : ''}</span>`
        : '';

    const cache = (m.cacheRead || m.cacheWrite)
        ? `<span class="usage-cache">${escapeHtml(t(
            'usage.cacheStats',
            { read: formatCompactNumber(m.cacheRead), written: formatCompactNumber(m.cacheWrite) },
            `cache ${formatCompactNumber(m.cacheRead)} read / ${formatCompactNumber(m.cacheWrite)} written`
        ))}</span>`
        : '';
    const thinking = m.thinkingTokens != null
        ? `<span class="usage-thinking">${escapeHtml(t(
            'usage.thinkingTokens',
            { count: formatCompactNumber(m.thinkingTokens) },
            `${formatCompactNumber(m.thinkingTokens)} thinking`
        ))}</span>`
        : '';
    const searchCount = Number(m.webSearchRequests) || 0;
    const searches = searchCount > 0
        ? `<span class="usage-searches">${escapeHtml(tp(
            'usage.webSearch',
            searchCount,
            { count: formatCompactNumber(searchCount) },
            { one: '{count} web search', other: '{count} web searches' }
        ))}</span>`
        : '';
    const imageCount = Number(m.imagesGenerated) || 0;
    const images = imageCount > 0
        ? `<span class="usage-images">${escapeHtml(tp(
            'usage.generatedImages',
            imageCount,
            { count: formatCompactNumber(imageCount) },
            { one: '{count} image', other: '{count} images' }
        ))}</span>`
        : '';

    // Pure flat-rate image models (e.g., Imagen 4, DALL-E 3) report 0 tokens and
    // `imagesGenerated > 0`; suppress meaningless `0 in / 0 out` noise there while
    // keeping token counts on token-billed image models (Nano Banana, GPT Image)
    // and all standard chat turns.
    const showTokenFigures = (
        (Number(m.inputTokens) || 0) > 0
        || (Number(m.outputTokens) || 0) > 0
        || Boolean(m.outputPartial)
        || Boolean(m.cacheRead || m.cacheWrite)
        || m.thinkingTokens != null
        || (imageCount === 0 && searchCount === 0)
    );
    const tokenSpans = showTokenFigures
        ? `<span>${escapeHtml(t('usage.tokensIn', { count: count(m.inputTokens) }, `${count(m.inputTokens)} in`))}</span>
                <span>${escapeHtml(t('usage.tokensOut', { count: count(m.outputTokens, m.outputPartial) }, `${count(m.outputTokens, m.outputPartial)} out`))}</span>`
        : '';

    // Escaped because the model id is free text from the add-model modal, not
    // a validated identifier.
    return `
        <div class="usage-model">
            <div class="usage-model-head">
                <div class="usage-model-name">${escapeHtml(m.provider)} · ${escapeHtml(m.model)}</div>
                ${costHtml}
            </div>
            <div class="usage-model-figures">
                ${tokenSpans}
                ${thinking}
                ${cache}
                ${searches}
                ${images}
            </div>
        </div>`;
}

function renderTurnRowHtml(turnEntry, modelPricing) {
    const roundCount = turnEntry.rounds || 0;
    const effectiveRounds = roundCount > 1 ? roundCount : 1;
    const roundsLabel = tp('usage.roundCount', effectiveRounds, {}, {
        one: '{count} round',
        other: '{count} rounds',
    });
    const flags = [
        escapeHtml(roundsLabel),
        turnEntry.aborted ? `<span class="usage-flag">${escapeHtml(t('usage.stoppedFlag', {}, 'stopped'))}</span>` : '',
    ].filter(Boolean).join(' · ');
    const heading = formatTurnEntryHeading(turnEntry);
    const turnClass = heading.isBackground ? 'usage-turn-n is-background' : 'usage-turn-n';
    const turnModels = Array.isArray(turnEntry.byModel) ? turnEntry.byModel : [];
    return `
        <li class="usage-turn">
            <div class="usage-turn-head">
                <span class="${turnClass}">${escapeHtml(heading.label)}</span>
                <span class="usage-turn-meta">${flags}</span>
            </div>
            ${turnModels.map((m) => renderUsageModelRowHtml(m, modelPricing)).join('')}
        </li>`;
}

/**
 * Render the inner `.modal-body` HTML for the per-chat Token usage modal.
 *
 * @param {Object|null} usage - `state.usage` payload from `GET /api/conversations/:id/usage`
 * @param {Object|null} modelPricing - `state.settings?.modelPricing` user rate overrides
 * @returns {string}
 */
export function renderUsageModalBodyHtml(usage, modelPricing = null) {
    const hasRounds = Boolean(usage && Array.isArray(usage.rounds) && usage.rounds.length > 0);
    const turns = hasRounds && Array.isArray(usage.turns) ? usage.turns : [];
    const numberedTurns = turns.filter((entry) => entry && entry.turn != null).length;
    const totalTurns = hasRounds
        ? (turns.length > 0 ? numberedTurns : (usage.total?.turns || 0))
        : 0;
    const totalRounds = hasRounds ? (usage.total?.rounds || 0) : 0;
    const byModel = hasRounds && Array.isArray(usage.total?.byModel) ? usage.total.byModel : [];

    const zeroFormatted = formatCompactNumber(0);
    const emptyTotalHTML = `
        <div class="usage-model">
            <div class="usage-model-figures">
                <span>${escapeHtml(t('usage.tokensIn', { count: zeroFormatted }, `${zeroFormatted} in`))}</span>
                <span>${escapeHtml(t('usage.tokensOut', { count: zeroFormatted }, `${zeroFormatted} out`))}</span>
            </div>
        </div>`;

    const turnsText = tp('common.turn', totalTurns, {}, { one: '{count} turn', other: '{count} turns' });
    const callsText = tp('usage.providerCallCount', totalRounds, {}, {
        one: '{count} provider call',
        other: '{count} provider calls',
    });
    const chatHeadingText = t(
        'usage.thisChatHeading',
        { turns: turnsText, calls: callsText },
        `This chat — ${turnsText}, ${callsText}`
    );

    const chatSpend = priceChatModelRows(byModel, modelPricing);
    const totalUsdText = byModel.length > 0 && chatSpend.anyPriced
        ? formatChatUsageUsd(chatSpend.totalUsd, { partial: Boolean(usage?.total?.outputPartial) })
        : null;
    const totalCostHtml = totalUsdText
        ? `<span class="usage-total-cost">${escapeHtml(totalUsdText)}${chatSpend.hasUnpriced ? '*' : ''}</span>`
        : '';

    return `
                <p class="usage-note">
                    <span>${escapeHtml(t(
                        'usage.pricingNote',
                        {},
                        'Figures stay grouped by model because rates differ. Estimated spend uses your saved model rates.'
                    ))}</span> <button class="usage-open-dashboard-link" type="button" data-action="open-usage-dashboard">${escapeHtml(t('usage.openDashboardLink', {}, 'Open Usage →'))}</button>
                </p>
                <section class="usage-total">
                    <div class="usage-section-head">
                        <h3>${escapeHtml(chatHeadingText)}</h3>
                        ${totalCostHtml}
                    </div>
                    ${byModel.length > 0 ? byModel.map((m) => renderUsageModelRowHtml(m, modelPricing)).join('') : emptyTotalHTML}
                    ${hasRounds && usage.total?.outputPartial
                        ? `<p class="usage-floor">${escapeHtml(t('usage.floorNote', {}, '≥ means a turn was stopped before the provider reported its final count.'))}</p>`
                        : ''}
                    ${totalUsdText && chatSpend.hasUnpriced
                        ? `<p class="usage-floor usage-unpriced-note">${escapeHtml(t('usage.unpricedFootnote', {}, '* Excludes models or tool calls without pricing rates set.'))}</p>`
                        : ''}
                </section>
                ${turns.length > 0 ? `
                <section class="usage-turns">
                    <h3>${escapeHtml(t('usage.byTurnHeading', {}, 'By turn'))}</h3>
                    <ul class="usage-turn-list">${turns.map((entry) => renderTurnRowHtml(entry, modelPricing)).join('')}</ul>
                </section>` : ''}`;
}
