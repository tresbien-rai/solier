/**
 * Account Usage & Spend Dashboard View (U-08, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Implements the locked Hybrid v3 layout in `#usageView`:
 *   - Rolling (`24h`, `7d`, `30d`, `All`) + Calendar (`Day`, `Week`, `Month` +
 *     period stepper + native date/month picker) time controls
 *   - `% spend` ↔ `% tokens` percentage basis toggle
 *   - 4 top Provider hero cards (`All providers`, `Anthropic`, `Google`, `OpenAI`)
 *     acting as both glanceable comparison and instant 0ms client filter
 *   - Harmonized middle 2-column split: `Daily pulse` (crisp 1px-corner stacked
 *     bars + fixed single-line footer) | `By activity` (equal-height rows)
 *   - Compact 4-column single-line bottom ledger (`Models` | `Daily log` tabs)
 *     showing up-front rates & split bars, with hover/focus telemetry peek and
 *     click-to-open unified Breakdown & Pricing rates modal.
 */

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { PROVIDERS, providerIconHtml, getCatalogEntry } from '../model-layer.js';
import { navigate, mobileMenuButtonHTML } from '../shell.js';
import { escapeHtml } from '../util/format.js';
import { isPureImageModel, isImageCapableModel } from '../util/model-rules.js';
import {
    MAX_RATE_USD,
    resolveEffectiveRateCard,
    calculateUsageCost,
    setModelRateOverrideField,
    clearModelRateOverrides,
    formatRateInputValue,
} from '../util/model-pricing.js';
import {
    resolveValidTimeZone,
    parseIsoDateParts,
    stepCalendarAnchor,
    computeUsageTimeRange,
    buildDashboardViewModel,
} from '../util/usage-dashboard-math.js';
import { t, tp, getLocale, formatCompactNumber, formatLocaleNumber } from '../i18n.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { activateModalFocus, deactivateModalFocus } from '../components/dialogs.js';

const uiState = {
    timeMode: 'relative',   // 'relative' | 'calendar'
    relWindow: '30d',       // '24h' | '7d' | '30d' | 'all'
    calUnit: 'month',       // 'day' | 'week' | 'month'
    anchorDate: null,       // 'YYYY-MM-DD' in local tz
    providerFilter: 'all',  // 'all' | 'anthropic' | 'google' | 'openai' | ...
    shareMetric: 'spend',   // 'spend' | 'tokens'
    ledgerDim: 'models',    // 'models' | 'daily'
    selectedDate: null,     // 'YYYY-MM-DD' highlighted in Daily pulse
};

let cachedApiSummary = null;
let cachedRangeKey = '';
let fetchSeq = 0;
let isLoadingUsage = false;
let listenersWired = false;
let hoverCardEl = null;
let activeModalOverlay = null;

function providerColorCss(providerId) {
    if (providerId === 'anthropic') return 'var(--ud-prov-anthropic)';
    if (providerId === 'google') return 'var(--ud-prov-google)';
    if (providerId === 'openai') return 'var(--ud-prov-openai)';
    return 'var(--ud-prov-other)';
}

function providerDisplayLabel(providerId) {
    return PROVIDERS[providerId]?.label || providerId;
}

function resolveModelLabel(provider, modelId) {
    const entry = getCatalogEntry(provider, modelId);
    return (entry && entry.name) ? entry.name : modelId;
}

function activitySwatchCss(actId) {
    if (actId === 'tools') return 'var(--ud-act-tools)';
    if (actId === 'background') return 'var(--ud-act-bg)';
    return 'var(--ud-act-chat)';
}

function activityDisplayLabel(actId) {
    if (actId === 'tools') return t('usageDashboard.activityTools', {}, 'Tools & media');
    if (actId === 'background') return t('usageDashboard.activityBackground', {}, 'Background tasks');
    return t('usageDashboard.activityChats', {}, 'Chats');
}

function kindDisplayLabel(kind) {
    const fallbacks = {
        chat: 'Chat turns & tool rounds',
        subagent: 'Persona sub-agent consults',
        title: 'Auto-named chat titles (Aux)',
        expression: 'Avatar expression picks (Aux)',
        persona_card: 'Persona calling card summaries (Aux)',
        memory_extract: 'Memory extraction passes (Aux)',
        memory_tidy: 'Memory tidy passes',
        background: 'Other background tasks',
        image_gen: 'Dedicated image generation',
        web_search_bridge: 'Web search bridge calls',
        native_web_search: 'Native web search tool fees',
    };
    return t(`usageDashboard.kind.${kind}`, {}, fallbacks[kind] || kind);
}

function formatUsd(amount, { approx = false, partial = false, unsetLabel = null } = {}) {
    if (amount == null || !Number.isFinite(amount)) {
        return unsetLabel ?? '—';
    }
    const floorMark = partial ? '≥' : '';
    const tilde = approx ? '~' : '';
    if (amount > 0 && amount < 0.01) {
        return partial ? `≥${tilde}$0.00` : '<$0.01';
    }
    return `${floorMark}${tilde}$${amount.toFixed(2)}`;
}

function formatShortTokens(n) {
    const count = formatCompactNumber(n);
    return t('usageDashboard.tokensShort', { count }, `${count} tok`);
}

function formatPct(pctValue, available = true) {
    if (!available || pctValue == null || !Number.isFinite(pctValue)) return '—';
    if (pctValue > 0 && pctValue < 1) return '<1%';
    return `${Math.round(pctValue)}%`;
}

function formatIsoDateShort(isoDate, withYear = false) {
    const p = parseIsoDateParts(isoDate);
    if (!p) return isoDate || '';
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day, 12, 0, 0));
    try {
        return new Intl.DateTimeFormat(getLocale(), {
            timeZone: 'UTC',
            month: 'short',
            day: 'numeric',
            ...(withYear ? { year: 'numeric' } : {}),
        }).format(d);
    } catch {
        return isoDate;
    }
}

function formatCalendarPeriodLabel(rangeMeta) {
    if (rangeMeta.calUnit === 'day') {
        return formatIsoDateShort(rangeMeta.startIso, true);
    }
    if (rangeMeta.calUnit === 'week') {
        return `${formatIsoDateShort(rangeMeta.startIso, false)} – ${formatIsoDateShort(rangeMeta.endIso, true)}`;
    }
    const p = parseIsoDateParts(rangeMeta.startIso);
    if (!p) return rangeMeta.inputValue || '';
    const d = new Date(Date.UTC(p.year, p.month - 1, 15, 12, 0, 0));
    try {
        return new Intl.DateTimeFormat(getLocale(), {
            timeZone: 'UTC',
            month: 'long',
            year: 'numeric',
        }).format(d);
    } catch {
        return rangeMeta.inputValue;
    }
}

function getRateDescriptorsForModal(provider, modelId, resolvedPricing, usageRow) {
    const pureImage = isPureImageModel(provider, modelId);
    const canBeImage = isImageCapableModel(provider, modelId);
    const unitPer1M = t('models.pricing.unitPer1M', {}, '$ / 1M tokens');
    const unitPerImage = t('models.pricing.unitPerImage', {}, '$ / image');
    const unitPer1KSearch = t('models.pricing.unitPer1KSearch', {}, '$ / 1,000 searches');

    if (pureImage) {
        return [
            { field: 'perImage', label: t('models.pricing.perImageLabel', {}, 'Per image'), unit: unitPerImage },
            { field: 'inputPer1M', label: t('models.pricing.textInputLabel', {}, 'Text input'), unit: unitPer1M },
            { field: 'imageInputPer1M', label: t('models.pricing.imageInputLabel', {}, 'Image input'), unit: unitPer1M },
            { field: 'imageOutputPer1M', label: t('models.pricing.imageOutputLabel', {}, 'Image output'), unit: unitPer1M },
        ];
    }

    const rows = [
        { field: 'inputPer1M', label: t('models.pricing.inputLabel', {}, 'Input'), unit: unitPer1M },
        { field: 'outputPer1M', label: t('models.pricing.outputLabel', {}, 'Output'), unit: unitPer1M },
        { field: 'cacheReadPer1M', label: t('models.pricing.cacheReadLabel', {}, 'Cache read'), unit: unitPer1M },
        { field: 'cacheWritePer1M', label: t('models.pricing.cacheWriteLabel', {}, 'Cache write'), unit: unitPer1M },
        { field: 'searchPer1K', label: t('models.pricing.searchLabel', {}, 'Web search'), unit: unitPer1KSearch },
    ];

    const b = resolvedPricing?.builtin || {};
    const o = resolvedPricing?.override || {};
    const hasImageActivity = Boolean(
        canBeImage
        || (usageRow && (usageRow.imagesGenerated > 0 || usageRow.imageOutputTokens > 0 || usageRow.imageInputTokens > 0))
        || b.imageInputPer1M != null || b.imageOutputPer1M != null || b.perImage != null
        || o.imageInputPer1M != null || o.imageOutputPer1M != null || o.perImage != null
    );

    if (hasImageActivity) {
        rows.push(
            { field: 'imageInputPer1M', label: t('models.pricing.imageInputLabel', {}, 'Image input'), unit: unitPer1M },
            { field: 'imageOutputPer1M', label: t('models.pricing.imageOutputLabel', {}, 'Image output'), unit: unitPer1M },
            { field: 'perImage', label: t('models.pricing.perImageLabel', {}, 'Per image'), unit: unitPerImage },
        );
    }

    return rows;
}

// =============================================================================
// FLOATING HOVER & KEYBOARD-FOCUS TELEMETRY CARD
// =============================================================================

function ensureHoverCard() {
    if (hoverCardEl && hoverCardEl.isConnected) return hoverCardEl;
    hoverCardEl = document.createElement('div');
    hoverCardEl.className = 'ud-hover-card';
    hoverCardEl.id = 'usageHoverCard';
    hoverCardEl.hidden = true;
    document.body.appendChild(hoverCardEl);
    return hoverCardEl;
}

export function hideUsageHoverCard() {
    if (hoverCardEl) hoverCardEl.hidden = true;
}

export function closeUsageDashboardOverlays() {
    hideUsageHoverCard();
    closeInspectModal();
}

function showHoverCardFor(hostEl, clientX = null, clientY = null) {
    const title = hostEl?.dataset?.tipTitle;
    if (!title) {
        hideUsageHoverCard();
        return;
    }
    const card = ensureHoverCard();
    const body = hostEl.dataset.tipBody || '';
    card.innerHTML = `
        <div class="ud-hover-title">${escapeHtml(title)}</div>
        ${body ? `<div class="ud-hover-body">${escapeHtml(body)}</div>` : ''}
    `;
    card.hidden = false;

    const pad = 12;
    const cRect = card.getBoundingClientRect();
    let x;
    let y;
    if (typeof clientX === 'number' && typeof clientY === 'number') {
        x = clientX + 14;
        y = clientY - cRect.height - 12;
        if (y < pad) y = clientY + 16;
    } else {
        const hRect = hostEl.getBoundingClientRect();
        x = hRect.left + Math.min(24, hRect.width / 4);
        y = hRect.top - cRect.height - 8;
        if (y < pad) y = hRect.bottom + 8;
    }
    if (x + cRect.width + pad > window.innerWidth) {
        x = window.innerWidth - cRect.width - pad;
    }
    if (x < pad) x = pad;
    card.style.left = `${Math.round(x)}px`;
    card.style.top = `${Math.round(y)}px`;
}

// =============================================================================
// DATA FETCHING & RENDER PIPELINE
// =============================================================================

function currentRangeMeta() {
    const tz = resolveValidTimeZone();
    return computeUsageTimeRange({
        timeMode: uiState.timeMode,
        relWindow: uiState.relWindow,
        calUnit: uiState.calUnit,
        anchorDate: uiState.anchorDate,
        timeZone: tz,
    });
}

function rangeKeyOf(meta) {
    return `${meta.timeZone}|${meta.fromMs ?? 'null'}|${meta.toMs ?? 'null'}`;
}

async function fetchUsageForRange(rangeMeta, { force = false } = {}) {
    const key = rangeKeyOf(rangeMeta);
    if (!force && cachedApiSummary && cachedRangeKey === key) {
        ++fetchSeq;
        isLoadingUsage = false;
        paintUsageDashboard(rangeMeta);
        return;
    }

    const seq = ++fetchSeq;
    isLoadingUsage = true;
    paintUsageDashboard(rangeMeta);

    try {
        const res = await API.usage.summary({
            from: rangeMeta.fromMs,
            to: rangeMeta.toMs,
            tz: rangeMeta.timeZone,
        });
        if (seq !== fetchSeq) return;
        cachedApiSummary = res;
        cachedRangeKey = key;
        isLoadingUsage = false;
        if ((state.ui.mainView || {}).type === 'usage') {
            paintUsageDashboard(rangeMeta);
        }
    } catch (err) {
        if (seq !== fetchSeq) return;
        isLoadingUsage = false;
        console.error('Failed to load account usage:', err);
        displayError(err, { action: t('errors.actions.loadUsage', {}, 'load usage') });
        if ((state.ui.mainView || {}).type === 'usage') {
            paintUsageDashboard(rangeMeta);
        }
    }
}

/**
 * Entry point called by `js/router.js` whenever `Usage` becomes the active view
 * (and on UI locale changes). Always refreshes from `/api/usage` on entry so new
 * chat turns or background Aux passes completed moments ago appear immediately.
 */
export function renderUsageView() {
    if (!elements.usageView) return;
    ensureDelegatedListeners();
    const rangeMeta = currentRangeMeta();
    if (!uiState.anchorDate) uiState.anchorDate = rangeMeta.todayIso;
    fetchUsageForRange(rangeMeta, { force: true });
}

/** Repaint from already-fetched data when settings/keys/rates change in place. */
export function refreshUsageDashboardView() {
    if (!elements.usageView || (state.ui.mainView || {}).type !== 'usage') return;
    paintUsageDashboard(currentRangeMeta());
}

// =============================================================================
// HTML RENDERERS
// =============================================================================

function renderTimeBarHtml(rangeMeta) {
    const isRel = rangeMeta.timeMode === 'relative';
    const bySpend = uiState.shareMetric === 'spend';
    const calInputType = rangeMeta.calUnit === 'month' ? 'month' : 'date';
    const calLabel = formatCalendarPeriodLabel(rangeMeta);

    return `
    <div class="ud-time-bar" role="toolbar" aria-label="${escapeHtml(t('usageDashboard.controlsAria', {}, 'Usage time range and share controls'))}">
        <div class="ud-time-group">
            <div class="ud-pill-group" role="group" aria-label="${escapeHtml(t('usageDashboard.timeModeAria', {}, 'Time mode'))}">
                <button type="button" class="ud-pill-btn${isRel ? ' active' : ''}" data-ud-action="time-mode" data-val="relative" aria-pressed="${isRel}">${escapeHtml(t('usageDashboard.modeRolling', {}, 'Rolling'))}</button>
                <button type="button" class="ud-pill-btn${!isRel ? ' active' : ''}" data-ud-action="time-mode" data-val="calendar" aria-pressed="${!isRel}">${escapeHtml(t('usageDashboard.modeCalendar', {}, 'Calendar'))}</button>
            </div>
            ${isRel ? `
                <div class="ud-pill-group" role="group" aria-label="${escapeHtml(t('usageDashboard.rollingWindowAria', {}, 'Rolling window'))}">
                    <button type="button" class="ud-pill-btn${rangeMeta.relWindow === '24h' ? ' active' : ''}" data-ud-action="rel-win" data-val="24h" aria-pressed="${rangeMeta.relWindow === '24h'}">${escapeHtml(t('usageDashboard.window24h', {}, '24h'))}</button>
                    <button type="button" class="ud-pill-btn${rangeMeta.relWindow === '7d' ? ' active' : ''}" data-ud-action="rel-win" data-val="7d" aria-pressed="${rangeMeta.relWindow === '7d'}">${escapeHtml(t('usageDashboard.window7d', {}, '7d'))}</button>
                    <button type="button" class="ud-pill-btn${rangeMeta.relWindow === '30d' ? ' active' : ''}" data-ud-action="rel-win" data-val="30d" aria-pressed="${rangeMeta.relWindow === '30d'}">${escapeHtml(t('usageDashboard.window30d', {}, '30d'))}</button>
                    <button type="button" class="ud-pill-btn${rangeMeta.relWindow === 'all' ? ' active' : ''}" data-ud-action="rel-win" data-val="all" aria-pressed="${rangeMeta.relWindow === 'all'}">${escapeHtml(t('usageDashboard.windowAll', {}, 'All'))}</button>
                </div>
            ` : `
                <div class="ud-pill-group" role="group" aria-label="${escapeHtml(t('usageDashboard.calendarUnitAria', {}, 'Calendar period'))}">
                    <button type="button" class="ud-pill-btn${rangeMeta.calUnit === 'day' ? ' active' : ''}" data-ud-action="cal-unit" data-val="day" aria-pressed="${rangeMeta.calUnit === 'day'}">${escapeHtml(t('usageDashboard.unitDay', {}, 'Day'))}</button>
                    <button type="button" class="ud-pill-btn${rangeMeta.calUnit === 'week' ? ' active' : ''}" data-ud-action="cal-unit" data-val="week" aria-pressed="${rangeMeta.calUnit === 'week'}">${escapeHtml(t('usageDashboard.unitWeek', {}, 'Week'))}</button>
                    <button type="button" class="ud-pill-btn${rangeMeta.calUnit === 'month' ? ' active' : ''}" data-ud-action="cal-unit" data-val="month" aria-pressed="${rangeMeta.calUnit === 'month'}">${escapeHtml(t('usageDashboard.unitMonth', {}, 'Month'))}</button>
                </div>
            `}
        </div>

        <div class="ud-time-group">
            ${!isRel ? `
                <div class="ud-cal-stepper">
                    <button type="button" class="ud-cal-step-btn" data-ud-action="cal-step" data-dir="-1" title="${escapeHtml(t('usageDashboard.prevPeriod', {}, 'Previous period'))}" aria-label="${escapeHtml(t('usageDashboard.prevPeriod', {}, 'Previous period'))}">‹</button>
                    <span class="ud-cal-label">${escapeHtml(calLabel)}</span>
                    <button type="button" class="ud-cal-step-btn" data-ud-action="cal-step" data-dir="1" ${rangeMeta.canStepForward ? '' : 'disabled'} title="${escapeHtml(t('usageDashboard.nextPeriod', {}, 'Next period'))}" aria-label="${escapeHtml(t('usageDashboard.nextPeriod', {}, 'Next period'))}">›</button>
                </div>
                <input type="${calInputType}" class="ud-cal-input" id="usageCalInput" value="${escapeHtml(rangeMeta.inputValue || '')}" max="${escapeHtml(rangeMeta.calUnit === 'month' ? rangeMeta.todayIso.slice(0, 7) : rangeMeta.todayIso)}" aria-label="${escapeHtml(t('usageDashboard.pickDateAria', {}, 'Pick calendar date'))}">
            ` : ''}
            <div class="ud-pill-group" role="group" aria-label="${escapeHtml(t('usageDashboard.shareBasisAria', {}, 'Share percentage basis'))}">
                <button type="button" class="ud-pill-btn${bySpend ? ' active' : ''}" data-ud-action="share-metric" data-val="spend" aria-pressed="${bySpend}">${escapeHtml(t('usageDashboard.shareBySpend', {}, '% spend'))}</button>
                <button type="button" class="ud-pill-btn${!bySpend ? ' active' : ''}" data-ud-action="share-metric" data-val="tokens" aria-pressed="${!bySpend}">${escapeHtml(t('usageDashboard.shareByTokens', {}, '% tokens'))}</button>
            </div>
        </div>
    </div>`;
}

function renderUnpricedBannerHtml(vm) {
    if (vm.unpricedModels.length === 0) return '';
    const count = vm.unpricedModels.length;
    const unpricedTok = vm.unpricedModels.reduce((s, r) => s + r.tokens, 0);
    const names = vm.unpricedModels.slice(0, 2).map((r) => r.model).join(', ')
        + (count > 2 ? ` +${count - 2}` : '');
    const first = vm.unpricedModels[0];
    const msg = tp(
        'usageDashboard.unpricedNotice',
        count,
        { count: formatLocaleNumber(count), models: names, tokens: formatCompactNumber(unpricedTok) },
        {
            one: '{count} model has no pricing rates ({models} · {tokens} tok excluded from USD).',
            other: '{count} models have no pricing rates ({models} · {tokens} tok excluded from USD).',
        }
    );
    return `
    <div class="ud-unpriced-banner">
        <span>${escapeHtml(msg)}</span>
        <button type="button" class="btn btn-secondary btn-pill btn-sm" data-ud-open-model="${escapeHtml(first.provider)}:::${escapeHtml(first.model)}">
            <span class="ui-btn-label">${escapeHtml(t('usageDashboard.setRatesBtn', {}, 'Set rates…'))}</span>
        </button>
    </div>`;
}

function renderHeroCardsHtml(vm) {
    const bySpend = uiState.shareMetric === 'spend';
    const grandHasSpend = vm.grand.anyPriced || vm.grand.calls === 0;
    const grandSpendStr = grandHasSpend
        ? formatUsd(vm.grand.usd, { approx: vm.grand.usd > 0, partial: vm.grand.outputPartial })
        : t('usageDashboard.noRateShort', {}, 'No rate');

    const allTipBody = t(
        'usageDashboard.allProvidersHover',
        { tokens: formatCompactNumber(vm.grand.tokens), calls: formatLocaleNumber(vm.grand.calls) },
        `${formatCompactNumber(vm.grand.tokens)} tokens · ${formatLocaleNumber(vm.grand.calls)} API calls`
    );

    const cardsHtml = vm.providerCards.slice(0, 3).map((p) => {
        const label = providerDisplayLabel(p.id);
        const pctVal = bySpend ? p.spendPct : p.tokenPct;
        const hasBasis = bySpend ? vm.grand.usd > 0 : vm.grand.tokens > 0;
        const pctStr = hasBasis ? formatPct(pctVal, true) : '0%';
        const pHasSpend = p.anyPriced || p.calls === 0;
        const pSpendStr = pHasSpend
            ? `${formatUsd(p.usd, { approx: p.usd > 0, partial: p.outputPartial })}${p.hasUnpriced ? '*' : ''}`
            : t('usageDashboard.noRateShort', {}, 'No rate');
        const modelsWord = tp('usageDashboard.modelCount', p.modelsCount, { count: formatLocaleNumber(p.modelsCount) }, {
            one: '{count} model',
            other: '{count} models',
        });
        const tipBody = t(
            'usageDashboard.providerHover',
            { tokens: formatCompactNumber(p.tokens), calls: formatLocaleNumber(p.calls), models: modelsWord },
            `${formatCompactNumber(p.tokens)} tokens · ${formatLocaleNumber(p.calls)} calls · ${modelsWord} · Click to filter`
        );
        const isActive = vm.providerFilter === p.id;
        return `
        <button type="button"
            class="ud-hero-card${isActive ? ' active' : ''}"
            data-ud-prov="${escapeHtml(p.id)}"
            aria-pressed="${isActive}"
            data-tip-title="${escapeHtml(`${label} · ${pctStr}`)}"
            data-tip-body="${escapeHtml(tipBody)}">
            <div class="ud-hero-top">
                <span class="ud-hero-name">${providerIconHtml(p.id)}<span>${escapeHtml(label)}</span></span>
                <span class="ud-hero-badges">
                    ${p.hasKey ? `<span class="ud-key-dot has-key" title="${escapeHtml(t('usageDashboard.keyConfigured', {}, 'API key configured'))}"></span>` : ''}
                    <span class="ud-pct-pill">${escapeHtml(pctStr)}</span>
                </span>
            </div>
            <div class="ud-hero-spend ud-mono">${escapeHtml(pSpendStr)}</div>
            <div class="ud-prop-bar">
                <div class="ud-prop-fill" style="width:${p.calls > 0 ? Math.max(3, pctVal) : 0}%;background:${providerColorCss(p.id)};"></div>
            </div>
        </button>`;
    }).join('');

    const allLabel = t('usageDashboard.allProviders', {}, 'All providers');
    const isAllActive = vm.providerFilter === 'all';

    return `
    <div class="ud-hero-grid" role="group" aria-label="${escapeHtml(t('usageDashboard.providerFilterAria', {}, 'Filter by API provider'))}">
        <button type="button"
            class="ud-hero-card is-total${isAllActive ? ' active' : ''}"
            data-ud-prov="all"
            aria-pressed="${isAllActive}"
            data-tip-title="${escapeHtml(`${allLabel} · 100%`)}"
            data-tip-body="${escapeHtml(allTipBody)}">
            <div class="ud-hero-top">
                <span class="ud-hero-name">${escapeHtml(allLabel)}</span>
                <span class="ud-pct-pill">${vm.grand.calls > 0 ? '100%' : '0%'}</span>
            </div>
            <div class="ud-hero-spend ud-mono">${escapeHtml(grandSpendStr)}</div>
            <div class="ud-prop-bar">
                ${vm.providerCards.map((p) => {
                    const w = bySpend ? p.spendPct : p.tokenPct;
                    return w > 0 ? `<div class="ud-prop-fill" style="width:${w}%;background:${providerColorCss(p.id)};"></div>` : '';
                }).join('')}
            </div>
        </button>
        ${cardsHtml}
    </div>`;
}

function resolveSelectedDay(chartDays) {
    if (!chartDays || chartDays.length === 0) return null;
    if (uiState.selectedDate) {
        const found = chartDays.find((d) => d.date === uiState.selectedDate);
        if (found) return found;
    }
    // Default to the latest active day in the chart, or the last day in the window
    for (let i = chartDays.length - 1; i >= 0; i--) {
        if (chartDays[i].calls > 0) return chartDays[i];
    }
    return chartDays[chartDays.length - 1];
}

function renderDailyPulseHtml(vm) {
    const days = vm.chartDays;
    const bySpend = uiState.shareMetric === 'spend' && vm.view.anyPriced;
    const maxVal = Math.max(
        0.0001,
        ...days.map((d) => (bySpend ? d.usd : d.tokens))
    );
    const sel = resolveSelectedDay(days);

    const barsHtml = days.map((d) => {
        const metricVal = bySpend ? d.usd : d.tokens;
        const heightPct = d.calls > 0 ? Math.max(5, Math.round((metricVal / maxVal) * 96)) : 2;
        const cVal = bySpend ? d.chatsUsd : d.chatsTokens;
        const tVal = bySpend ? d.toolsUsd : d.toolsTokens;
        const bVal = bySpend ? d.backgroundUsd : d.backgroundTokens;
        const sumVal = cVal + tVal + bVal;

        const cH = sumVal > 0 ? (cVal / sumVal) * 100 : (d.calls > 0 ? 100 : 0);
        const tH = sumVal > 0 ? (tVal / sumVal) * 100 : 0;
        const bH = sumVal > 0 ? (bVal / sumVal) * 100 : 0;
        const isSel = sel && d.date === sel.date;

        const dateLabel = formatIsoDateShort(d.date, true);
        const spendLabel = d.anyPriced || d.calls === 0
            ? formatUsd(d.usd, { approx: d.usd > 0, partial: d.outputPartial })
            : t('usageDashboard.noRateShort', {}, 'No rate');
        const callsWord = tp('usageDashboard.callCount', d.calls, { count: formatLocaleNumber(d.calls) }, {
            one: '{count} call',
            other: '{count} calls',
        });
        const noRateStr = t('usageDashboard.noRateShort', {}, 'No rate');
        const tipBody = d.calls > 0
            ? t(
                'usageDashboard.dayHoverSummary',
                {
                    chats: d.chatsPriced ? formatUsd(d.chatsUsd) : noRateStr,
                    tools: d.toolsPriced ? formatUsd(d.toolsUsd) : noRateStr,
                    aux: d.backgroundPriced ? formatUsd(d.backgroundUsd) : noRateStr,
                    calls: callsWord,
                    tokens: formatCompactNumber(d.tokens),
                },
                `Chats ${d.chatsPriced ? formatUsd(d.chatsUsd) : noRateStr} · Tools ${d.toolsPriced ? formatUsd(d.toolsUsd) : noRateStr} · Aux ${d.backgroundPriced ? formatUsd(d.backgroundUsd) : noRateStr} · ${callsWord} (${formatCompactNumber(d.tokens)} tok)`
            )
            : t('usageDashboard.dayFooterQuiet', {}, 'No API calls on this day');

        return `
        <button type="button"
            class="ud-day-col${isSel ? ' selected' : ''}"
            data-ud-day="${escapeHtml(d.date)}"
            data-tip-title="${escapeHtml(`${dateLabel} · ${spendLabel}`)}"
            data-tip-body="${escapeHtml(tipBody)}"
            aria-label="${escapeHtml(`${dateLabel}: ${spendLabel}`)}">
            <div class="ud-day-stack" style="height:${heightPct}%;">
                ${d.calls > 0 ? `
                    <div class="ud-seg-chat" style="height:${cH}%;"></div>
                    <div class="ud-seg-bg" style="height:${bH}%;"></div>
                    <div class="ud-seg-tools" style="height:${tH}%;"></div>
                ` : ''}
            </div>
        </button>`;
    }).join('');

    const firstLabel = days.length > 0 ? formatIsoDateShort(days[0].date, false) : '';
    const midLabel = days.length > 2 ? formatIsoDateShort(days[Math.floor(days.length / 2)].date, false) : '';
    const lastLabel = days.length > 1 ? formatIsoDateShort(days[days.length - 1].date, false) : '';

    const selDateLabel = sel ? formatIsoDateShort(sel.date, false) : '';
    const selSpend = sel
        ? ((sel.anyPriced || sel.calls === 0)
            ? formatUsd(sel.usd, { approx: sel.usd > 0, partial: sel.outputPartial })
            : t('usageDashboard.noRateShort', {}, 'No rate'))
        : '$0.00';

    let footerRightHtml = `<span class="ud-day-footer-split">${escapeHtml(t('usageDashboard.dayFooterQuiet', {}, 'No API calls on this day'))}</span>`;
    if (sel && sel.calls > 0) {
        const denom = sel.usd > 0 ? sel.usd : sel.tokens;
        const cP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.chatsUsd : sel.chatsTokens) / denom) * 100) : '0%';
        const tP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.toolsUsd : sel.toolsTokens) / denom) * 100) : '0%';
        const bP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.backgroundUsd : sel.backgroundTokens) / denom) * 100) : '0%';
        const splitStr = t(
            'usageDashboard.dayFooterSplit',
            { chats: cP, tools: tP, aux: bP },
            `Chats ${cP} · Tools ${tP} · Aux ${bP}`
        );
        footerRightHtml = `
            <span class="ud-day-footer-split">${escapeHtml(splitStr)}</span>
            <button type="button" class="ud-link-btn" data-ud-inspect-day="${escapeHtml(sel.date)}">${escapeHtml(t('usageDashboard.inspectBtn', {}, 'Inspect'))}</button>
        `;
    }

    return `
    <section class="ud-card">
        <div class="ud-card-head">
            <span class="ud-card-title">${escapeHtml(t('usageDashboard.dailyPulseTitle', {}, 'Daily pulse'))}</span>
            <div class="ud-legend">
                <span class="ud-legend-item"><span class="ud-swatch" style="background:var(--ud-act-chat)"></span>${escapeHtml(t('usageDashboard.legendChats', {}, 'Chats'))}</span>
                <span class="ud-legend-item"><span class="ud-swatch" style="background:var(--ud-act-tools)"></span>${escapeHtml(t('usageDashboard.legendTools', {}, 'Tools'))}</span>
                <span class="ud-legend-item"><span class="ud-swatch" style="background:var(--ud-act-bg)"></span>${escapeHtml(t('usageDashboard.legendBackground', {}, 'Background'))}</span>
            </div>
        </div>
        <div class="ud-daily-body">
            <div class="ud-daily-bars">${barsHtml}</div>
            <div class="ud-daily-axis">
                <span>${escapeHtml(firstLabel)}</span>
                <span>${escapeHtml(midLabel)}</span>
                <span>${escapeHtml(lastLabel)}</span>
            </div>
        </div>
        <div class="ud-day-footer">
            <span class="ud-day-footer-left">${escapeHtml(selDateLabel)} · <span class="ud-mono">${escapeHtml(selSpend)}</span></span>
            <span class="ud-day-footer-right">${footerRightHtml}</span>
        </div>
    </section>`;
}

function renderByActivityHtml(vm) {
    const bySpend = uiState.shareMetric === 'spend';
    const hasBasis = bySpend ? vm.view.usd > 0 : vm.view.tokens > 0;
    const headerTotal = (vm.view.anyPriced || vm.view.calls === 0)
        ? formatUsd(vm.view.usd, { approx: vm.view.usd > 0, partial: vm.view.outputPartial })
        : formatShortTokens(vm.view.tokens);

    return `
    <section class="ud-card">
        <div class="ud-card-head">
            <span class="ud-card-title">${escapeHtml(t('usageDashboard.byActivityTitle', {}, 'By activity'))}</span>
            <span class="ud-mono" style="font-size:11px;color:var(--text-muted);">${escapeHtml(headerTotal)}</span>
        </div>
        <div class="ud-act-rows">
            ${vm.activities.map((a) => {
                const label = activityDisplayLabel(a.id);
                const swatch = activitySwatchCss(a.id);
                const pctVal = bySpend ? a.spendPct : a.tokenPct;
                const pctStr = hasBasis ? formatPct(pctVal, true) : '0%';
                const spendStr = (a.anyPriced || !a.hasActivity)
                    ? formatUsd(a.usd, { approx: a.usd > 0, partial: a.outputPartial })
                    : t('usageDashboard.noRateShort', {}, 'No rate');
                const activityUnits = (a.calls === 0 && a.nativeSearches > 0)
                    ? tp('usageDashboard.searchesShort', a.nativeSearches, { count: formatLocaleNumber(a.nativeSearches) }, { one: '{count} search', other: '{count} searches' })
                    : tp('usageDashboard.callCount', a.calls, { count: formatLocaleNumber(a.calls) }, { one: '{count} call', other: '{count} calls' });
                const tipBody = t(
                    'usageDashboard.activityHover',
                    { tokens: formatCompactNumber(a.tokens), calls: activityUnits },
                    `${formatCompactNumber(a.tokens)} tokens · ${activityUnits} · Click for breakdown`
                );

                return `
                <button type="button"
                    class="ud-act-row"
                    data-ud-open-act="${escapeHtml(a.id)}"
                    data-tip-title="${escapeHtml(`${label} · ${pctStr}`)}"
                    data-tip-body="${escapeHtml(tipBody)}">
                    <div class="ud-act-top">
                        <span class="ud-act-label">
                            <span class="ud-swatch" style="background:${swatch}"></span>
                            <span>${escapeHtml(label)}</span>
                        </span>
                        <span class="ud-act-figures">
                            <strong class="ud-mono" style="font-size:var(--text-sm);">${escapeHtml(spendStr)}</strong>
                            <span class="ud-act-pct ud-mono">${escapeHtml(pctStr)}</span>
                        </span>
                    </div>
                    <div class="ud-share-track">
                        <div class="ud-share-fill" style="width:${a.hasActivity ? Math.max(2, pctVal) : 0}%;background:${swatch};"></div>
                    </div>
                </button>`;
            }).join('')}
        </div>
    </section>`;
}

function renderUpfrontRatePillHtml(m) {
    const rs = m.rateSummary;
    const key = `${escapeHtml(m.provider)}:::${escapeHtml(m.model)}`;
    if (rs.isUnset) {
        return `<button type="button" class="ud-rate-pill is-unset" data-ud-edit-rate="${key}">${escapeHtml(t('usageDashboard.setRatesBtn', {}, 'Set rates…'))}</button>`;
    }
    let unitStr = '';
    if (rs.unitType === 'perImage') unitStr = t('usageDashboard.unitShortPerImg', {}, '/img');
    else if (rs.unitType === 'per1MImage') unitStr = t('usageDashboard.unitShortPer1MImg', {}, '/M img');
    else unitStr = t('usageDashboard.unitShortPer1M', {}, '/M');

    return `<button type="button" class="ud-rate-pill${rs.isCustom ? ' is-custom' : ''}" data-ud-edit-rate="${key}">
        <span>${escapeHtml(rs.text)}</span>
        <span class="ud-rate-unit">${escapeHtml(unitStr)}</span>
    </button>`;
}

function renderBottomLedgerHtml(vm) {
    const bySpend = uiState.shareMetric === 'spend';
    const isModels = uiState.ledgerDim === 'models';
    const modelsTabLabel = t('usageDashboard.tabModels', { count: formatLocaleNumber(vm.modelRows.length) }, `Models (${vm.modelRows.length})`);
    const dailyTabLabel = t('usageDashboard.tabDaily', { count: formatLocaleNumber(vm.activeDaysDesc.length) }, `Daily log (${vm.activeDaysDesc.length})`);

    let bodyHtml;
    if (vm.isFilteredEmpty) {
        const emptyMsg = vm.isEmpty
            ? t('usageDashboard.emptyWindow', {}, 'No API usage recorded in this period. Chat turns, background tasks, web searches, and generated images will appear here automatically.')
            : t('usageDashboard.emptyProvider', { provider: providerDisplayLabel(vm.providerFilter) }, `No API usage recorded for ${providerDisplayLabel(vm.providerFilter)} in this period.`);
        bodyHtml = `<div class="ud-empty-state">${escapeHtml(emptyMsg)}</div>`;
    } else if (isModels) {
        const shareColTitle = bySpend
            ? t('usageDashboard.colShareSpend', {}, 'Share ($)')
            : t('usageDashboard.colShareTokens', {}, 'Share (tok)');
        const rowsHtml = vm.modelRows.map((m) => {
            const pctVal = bySpend ? m.spendPct : m.tokenPct;
            const pctAvailable = bySpend ? (m.priced && vm.view.usd > 0) : (vm.view.tokens > 0);
            const pctStr = formatPct(pctVal, pctAvailable);
            const spendStr = m.priced
                ? formatUsd(m.usd, { approx: true, partial: m.outputPartial })
                : t('usageDashboard.noRateShort', {}, 'No rate');

            const tipParts = [
                tp('usageDashboard.callCount', m.calls, { count: formatLocaleNumber(m.calls) }, { one: '{count} call', other: '{count} calls' }),
                t('usageDashboard.tokensInShort', { count: formatCompactNumber(m.inputTokens) }, `${formatCompactNumber(m.inputTokens)} in`),
                t('usageDashboard.tokensOutShort', { count: formatCompactNumber(m.outputTokens) }, `${formatCompactNumber(m.outputTokens)} out`),
            ];
            if (m.cacheRead > 0 || m.cacheWrite > 0) {
                tipParts.push(t('usageDashboard.tokensCacheShort', { count: formatCompactNumber(m.cacheRead + m.cacheWrite) }, `${formatCompactNumber(m.cacheRead + m.cacheWrite)} cache`));
            }
            if (m.imagesGenerated > 0) {
                tipParts.push(tp('usageDashboard.imagesShort', m.imagesGenerated, { count: formatLocaleNumber(m.imagesGenerated) }, { one: '{count} image', other: '{count} images' }));
            }
            if (m.webSearchRequests > 0) {
                tipParts.push(tp('usageDashboard.searchesShort', m.webSearchRequests, { count: formatLocaleNumber(m.webSearchRequests) }, { one: '{count} search', other: '{count} searches' }));
            }

            const key = `${escapeHtml(m.provider)}:::${escapeHtml(m.model)}`;
            const tipTitle = m.displayName === m.model ? m.model : `${m.displayName} (${m.model})`;

            return `
            <tr tabindex="0"
                data-ud-open-model="${key}"
                data-tip-title="${escapeHtml(tipTitle)}"
                data-tip-body="${escapeHtml(tipParts.join(' · '))}">
                <th scope="row" class="ud-col-primary">
                    <div class="ud-primary-cell">
                        ${providerIconHtml(m.provider)}
                        <span class="ud-primary-name">${escapeHtml(m.displayName)}</span>
                    </div>
                </th>
                <td class="ud-col-rates">${renderUpfrontRatePillHtml(m)}</td>
                <td class="ud-col-split">
                    <div class="ud-split-cell">
                        <div class="ud-split-track">
                            <div style="width:${pctAvailable ? pctVal : 0}%;background:${providerColorCss(m.provider)};"></div>
                        </div>
                        <span class="ud-split-pct">${escapeHtml(pctStr)}</span>
                    </div>
                </td>
                <td class="ud-col-spend ud-mono"><strong>${escapeHtml(spendStr)}</strong></td>
            </tr>`;
        }).join('');

        bodyHtml = `
        <div class="ud-table-region" role="region" aria-label="${escapeHtml(t('usageDashboard.ledgerRegionAria', {}, 'Usage ledger'))}">
            <table class="ud-ledger">
                <thead>
                    <tr>
                        <th class="ud-col-primary">${escapeHtml(t('usageDashboard.colModel', {}, 'Model'))}</th>
                        <th class="ud-col-rates">${escapeHtml(t('usageDashboard.colRates', {}, 'Rates (in / out)'))}</th>
                        <th class="ud-col-split">${escapeHtml(shareColTitle)}</th>
                        <th class="ud-col-spend">${escapeHtml(t('usageDashboard.colSpend', {}, 'Spend'))}</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>`;
    } else {
        const rowsHtml = vm.activeDaysDesc.map((d) => {
            const dateStr = formatIsoDateShort(d.date, true);
            const lead = d.models[0]?.displayName || '—';
            const extra = Math.max(0, d.models.length - 1);
            const denom = d.usd > 0 ? d.usd : d.tokens;
            const cVal = d.usd > 0 ? d.chatsUsd : d.chatsTokens;
            const tVal = d.usd > 0 ? d.toolsUsd : d.toolsTokens;
            const bVal = d.usd > 0 ? d.backgroundUsd : d.backgroundTokens;
            const cPct = denom > 0 ? (cVal / denom) * 100 : 0;
            const tPct = denom > 0 ? (tVal / denom) * 100 : 0;
            const bPct = denom > 0 ? (bVal / denom) * 100 : 0;
            const spendStr = d.anyPriced
                ? formatUsd(d.usd, { approx: true, partial: d.outputPartial })
                : t('usageDashboard.noRateShort', {}, 'No rate');

            const callsWord = tp('usageDashboard.callCount', d.calls, { count: formatLocaleNumber(d.calls) }, {
                one: '{count} call',
                other: '{count} calls',
            });
            const tipModels = d.models
                .slice(0, 4)
                .map((m) => `${m.displayName} (${m.priced ? formatUsd(m.usd) : t('usageDashboard.noRateShort', {}, 'No rate')})`)
                .join(' · ');

            return `
            <tr tabindex="0"
                data-ud-inspect-day="${escapeHtml(d.date)}"
                data-tip-title="${escapeHtml(`${dateStr} · ${callsWord} (${formatShortTokens(d.tokens)})`)}"
                data-tip-body="${escapeHtml(tipModels)}">
                <th scope="row" class="ud-col-primary">
                    <div class="ud-primary-cell">
                        <span class="ud-primary-name">${escapeHtml(dateStr)}</span>
                    </div>
                </th>
                <td class="ud-col-rates">
                    <div class="ud-day-models">
                        <span class="ud-day-provs">${d.providers.map((p) => providerIconHtml(p)).join('')}</span>
                        <span class="ud-day-lead">${escapeHtml(lead)}</span>
                        ${extra > 0 ? `<span class="ud-more-pill">+${extra}</span>` : ''}
                    </div>
                </td>
                <td class="ud-col-split">
                    <div class="ud-split-cell">
                        <div class="ud-split-track">
                            <div style="width:${cPct}%;background:var(--ud-act-chat);"></div>
                            <div style="width:${tPct}%;background:var(--ud-act-tools);"></div>
                            <div style="width:${bPct}%;background:var(--ud-act-bg);"></div>
                        </div>
                        <span class="ud-split-pct">${escapeHtml(formatPct(cPct, denom > 0))}</span>
                    </div>
                </td>
                <td class="ud-col-spend ud-mono"><strong>${escapeHtml(spendStr)}</strong></td>
            </tr>`;
        }).join('');

        bodyHtml = `
        <div class="ud-table-region" role="region" aria-label="${escapeHtml(t('usageDashboard.ledgerRegionAria', {}, 'Usage ledger'))}">
            <table class="ud-ledger is-daily">
                <thead>
                    <tr>
                        <th class="ud-col-primary">${escapeHtml(t('usageDashboard.colDate', {}, 'Date'))}</th>
                        <th class="ud-col-rates">${escapeHtml(t('usageDashboard.colModelsUsed', {}, 'Models used'))}</th>
                        <th class="ud-col-split">${escapeHtml(t('usageDashboard.colActivitySplit', {}, 'Activity split'))}</th>
                        <th class="ud-col-spend">${escapeHtml(t('usageDashboard.colSpend', {}, 'Spend'))}</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>`;
    }

    return `
    <section class="ud-card">
        <div class="ud-card-head is-tabs">
            <div class="ud-dim-tabs" role="tablist" aria-label="${escapeHtml(t('usageDashboard.tabListAria', {}, 'Usage ledger dimension'))}">
                <button type="button" role="tab" class="ud-dim-tab" id="udTabModels" data-ud-dim="models" aria-selected="${isModels}">${escapeHtml(modelsTabLabel)}</button>
                <button type="button" role="tab" class="ud-dim-tab" id="udTabDaily" data-ud-dim="daily" aria-selected="${!isModels}">${escapeHtml(dailyTabLabel)}</button>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
                ${vm.providerFilter !== 'all'
                    ? `<button type="button" class="ud-link-btn" data-ud-prov="all">${escapeHtml(t('usageDashboard.showAllProviders', {}, 'Show all providers'))}</button>`
                    : (!vm.isFilteredEmpty ? `<span class="ud-ledger-hint">${escapeHtml(t('usageDashboard.rowInspectHint', {}, 'Click any row for details & rates'))}</span>` : '')}
            </div>
        </div>
        <div role="tabpanel" aria-labelledby="${isModels ? 'udTabModels' : 'udTabDaily'}">
            ${bodyHtml}
        </div>
    </section>`;
}

function paintUsageDashboard(rangeMeta) {
    if (!elements.usageView) return;
    hideUsageHoverCard();

    const vm = buildDashboardViewModel(cachedApiSummary, {
        modelPricing: state.settings.modelPricing,
        providerFilter: uiState.providerFilter,
        rangeMeta,
        apiKeyStatus: state.apiKeyStatus,
        resolveModelName: resolveModelLabel,
    });
    uiState.providerFilter = vm.providerFilter;

    elements.usageView.innerHTML = `
        <div class="ud-wrap">
            <div class="ud-head">
                <div class="ud-head-left">
                    ${mobileMenuButtonHTML()}
                    <div class="ud-title-group">
                        <h1 class="section-title">${escapeHtml(t('nav.usage', {}, 'Usage'))}</h1>
                        <p class="ud-sub">${escapeHtml(t('usageDashboard.subtitle', {}, 'Estimated spend and activity across your saved API keys.'))}</p>
                    </div>
                </div>
                ${isLoadingUsage ? `<span style="font-size:var(--text-xs);color:var(--text-muted);">${escapeHtml(t('common.loading', {}, 'Loading…'))}</span>` : ''}
            </div>
            ${renderTimeBarHtml(rangeMeta)}
            ${renderUnpricedBannerHtml(vm)}
            ${renderHeroCardsHtml(vm)}
            <div class="ud-mid-grid">
                ${renderDailyPulseHtml(vm)}
                ${renderByActivityHtml(vm)}
            </div>
            ${renderBottomLedgerHtml(vm)}
        </div>`;
}

// =============================================================================
// INSPECTOR & INLINE RATE EDITOR MODALS
// =============================================================================

function closeInspectModal() {
    if (!activeModalOverlay) return;
    const el = activeModalOverlay;
    activeModalOverlay = null;
    el.classList.remove('visible');
    deactivateModalFocus(el);
    el.remove();
}

function mountModalShell({ title, subtitle = '', bodyHtml, footerHtml = '', initialFocusSelector = '[data-ud-modal-close]' }) {
    closeInspectModal();
    hideUsageHoverCard();

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay usage-inspect-overlay';
    overlay.innerHTML = `
        <div class="modal-content ud-modal-content" role="dialog" aria-modal="true" aria-labelledby="udInspectTitle">
            <div class="ud-modal-head">
                <div style="min-width:0;">
                    <h2 class="ud-modal-title" id="udInspectTitle">${escapeHtml(title)}</h2>
                    ${subtitle ? `<div class="ud-modal-sub ud-mono">${escapeHtml(subtitle)}</div>` : ''}
                </div>
                <button class="modal-close" type="button" data-ud-modal-close aria-label="${escapeHtml(t('common.close', {}, 'Close'))}">×</button>
            </div>
            <div class="ud-modal-body">${bodyHtml}</div>
            ${footerHtml ? `<div class="ud-modal-foot">${footerHtml}</div>` : ''}
        </div>`;

    overlay.querySelector('[data-ud-modal-close]').addEventListener('click', closeInspectModal);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeInspectModal();
    });

    document.body.appendChild(overlay);
    activeModalOverlay = overlay;
    requestAnimationFrame(() => {
        if (activeModalOverlay !== overlay) return;
        overlay.classList.add('visible');
        const initialFocus = overlay.querySelector(initialFocusSelector) || overlay.querySelector('[data-ud-modal-close]');
        activateModalFocus(overlay, {
            onClose: closeInspectModal,
            initialFocus,
        });
    });
    return overlay;
}

function buildModelBucketsHtml(usageRow, resolvedPricing) {
    const cost = calculateUsageCost(usageRow, resolvedPricing.rates);
    const b = cost.breakdown;
    const r = resolvedPricing.rates || {};
    const hasSepImgIn = typeof r.imageInputPer1M === 'number';
    const hasSepImgOut = typeof r.imageOutputPer1M === 'number';
    const hasFlatImg = typeof r.perImage === 'number';

    const textIn = hasSepImgIn ? Math.max(0, usageRow.inputTokens - usageRow.imageInputTokens) : usageRow.inputTokens;
    const textOut = (hasSepImgOut || (hasFlatImg && usageRow.imagesGenerated > 0)) && usageRow.imageOutputTokens > 0
        ? Math.max(0, usageRow.outputTokens - usageRow.imageOutputTokens)
        : usageRow.outputTokens;

    const tokStr = (n) => t('usageDashboard.modal.tokensCount', { count: formatLocaleNumber(n) }, `${formatLocaleNumber(n)} tokens`);

    const rows = [
        [
            t('usageDashboard.modal.bucketInput', {}, 'Uncached input'),
            tokStr(textIn),
            b ? formatUsd(b.inputUsd) : '—',
        ],
    ];
    if (hasSepImgIn || usageRow.imageInputTokens > 0) {
        rows.push([
            t('usageDashboard.modal.bucketImageInput', {}, 'Image input'),
            tokStr(usageRow.imageInputTokens),
            b ? formatUsd(b.imageInputUsd) : '—',
        ]);
    }
    rows.push([
        t('usageDashboard.modal.bucketOutput', {}, 'Text & thinking output'),
        `${usageRow.outputPartial ? '≥' : ''}${tokStr(textOut)}`,
        b ? formatUsd(b.outputUsd, { partial: usageRow.outputPartial }) : '—',
    ]);
    if (usageRow.cacheRead > 0) {
        rows.push([
            t('usageDashboard.modal.bucketCacheRead', {}, 'Cache read'),
            tokStr(usageRow.cacheRead),
            b ? formatUsd(b.cacheReadUsd) : '—',
        ]);
    }
    if (usageRow.cacheWrite > 0) {
        rows.push([
            t('usageDashboard.modal.bucketCacheWrite', {}, 'Cache write'),
            tokStr(usageRow.cacheWrite),
            b ? formatUsd(b.cacheWriteUsd) : '—',
        ]);
    }
    if (usageRow.imageOutputTokens > 0 && hasSepImgOut) {
        const imgSuffix = usageRow.imagesGenerated > 0
            ? ` (${tp('usageDashboard.imagesShort', usageRow.imagesGenerated, { count: formatLocaleNumber(usageRow.imagesGenerated) }, { one: '{count} image', other: '{count} images' })})`
            : '';
        rows.push([
            t('usageDashboard.modal.bucketImageOutput', {}, 'Generated image tokens'),
            `${tokStr(usageRow.imageOutputTokens)}${imgSuffix}`,
            b ? formatUsd(b.imageOutputUsd) : '—',
        ]);
    } else if (usageRow.imagesGenerated > 0) {
        rows.push([
            t('usageDashboard.modal.bucketPerImage', {}, 'Generated images'),
            tp('usageDashboard.imagesShort', usageRow.imagesGenerated, { count: formatLocaleNumber(usageRow.imagesGenerated) }, { one: '{count} image', other: '{count} images' }),
            (b && hasFlatImg) ? formatUsd(b.perImageUsd) : '—',
        ]);
    }
    if (usageRow.webSearchRequests > 0) {
        rows.push([
            t('usageDashboard.modal.bucketSearch', {}, 'Web searches'),
            tp('usageDashboard.searchesShort', usageRow.webSearchRequests, { count: formatLocaleNumber(usageRow.webSearchRequests) }, { one: '{count} search', other: '{count} searches' }),
            b ? formatUsd(b.searchUsd) : '—',
        ]);
    }

    return rows.map(([label, countLabel, usdStr]) => `
        <div class="ud-kv-row">
            <span>${escapeHtml(label)} <span class="ud-kv-meta">· ${escapeHtml(countLabel)}</span></span>
            <strong class="ud-mono">${escapeHtml(usdStr)}</strong>
        </div>`).join('');
}

function openModelInspectModal(provider, modelId, focusFirstRate = false) {
    const vm = buildDashboardViewModel(cachedApiSummary, {
        modelPricing: state.settings.modelPricing,
        providerFilter: 'all',
        rangeMeta: currentRangeMeta(),
        apiKeyStatus: state.apiKeyStatus,
        resolveModelName: resolveModelLabel,
    });
    const usageRow = vm.modelRows.find((r) => r.provider === provider && r.model === modelId) || {
        provider,
        model: modelId,
        displayName: resolveModelLabel(provider, modelId),
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        webSearchRequests: 0,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 0,
        outputPartial: false,
    };

    // Working clone of modelPricing so Cancel discards unsaved modal edits cleanly
    const draftPricing = JSON.parse(JSON.stringify(state.settings.modelPricing || {}));
    const initialResolved = resolveEffectiveRateCard(provider, modelId, draftPricing);
    const descriptors = getRateDescriptorsForModal(provider, modelId, initialResolved, usageRow);
    const inCatalog = Boolean(getCatalogEntry(provider, modelId));

    const sourceLabelOf = (res) => {
        if (res.source === 'custom') return t('models.pricing.badgeCustom', {}, 'Custom');
        if (res.source === 'default') return t('models.pricing.badgeDefault', {}, 'Default');
        return t('models.pricing.badgeUnset', {}, 'No rates set');
    };

    const callsWord = tp('usageDashboard.callCount', usageRow.calls, { count: formatLocaleNumber(usageRow.calls) }, {
        one: '{count} call',
        other: '{count} calls',
    });

    const rateRowsHtml = descriptors.map((d) => {
        const effective = initialResolved.rates || initialResolved.builtin || {};
        const val = Object.prototype.hasOwnProperty.call(initialResolved.override || {}, d.field)
            ? initialResolved.override[d.field]
            : (effective[d.field] ?? null);
        const formatted = formatRateInputValue(val);
        const builtinVal = initialResolved.builtin ? initialResolved.builtin[d.field] : null;
        const placeholder = builtinVal != null ? formatRateInputValue(builtinVal) : '—';
        return `
        <div class="ud-rate-row">
            <label class="ud-rate-label" for="udRate_${escapeHtml(d.field)}">${escapeHtml(d.label)} <span class="ud-rate-unit-sub">(${escapeHtml(d.unit)})</span></label>
            <div class="ud-rate-input-wrap">
                <span style="color:var(--text-muted);font-size:11px;" aria-hidden="true">$</span>
                <input
                    id="udRate_${escapeHtml(d.field)}"
                    type="number"
                    min="0"
                    max="${MAX_RATE_USD}"
                    step="any"
                    inputmode="decimal"
                    data-ud-rate-field="${escapeHtml(d.field)}"
                    placeholder="${escapeHtml(placeholder)}"
                    value="${escapeHtml(formatted)}"
                >
            </div>
        </div>`;
    }).join('');

    const bodyHtml = `
        <div class="ud-modal-section-label">
            <span>${escapeHtml(t('usageDashboard.modal.windowBreakdown', {}, 'Window token & cost breakdown'))}</span>
            <span class="ud-mono" id="udModalLiveTotal">${escapeHtml(initialResolved.isPriced ? formatUsd(calculateUsageCost(usageRow, initialResolved.rates).totalUsd, { approx: true, partial: usageRow.outputPartial }) : t('usageDashboard.noRateShort', {}, 'No rate'))}</span>
        </div>
        <div class="ud-kv-box" id="udModalBucketsBox">
            ${buildModelBucketsHtml(usageRow, initialResolved)}
        </div>
        ${usageRow.outputPartial ? `<div style="font-size:11px;color:var(--text-muted);">${escapeHtml(t('usageDashboard.modal.partialNote', {}, "≥ includes a stopped turn whose final output token count wasn't reported."))}</div>` : ''}
        <div class="ud-modal-section-label" style="margin-top:4px;">
            <span id="udModalPricingHeading">${escapeHtml(t('usageDashboard.modal.pricingHeading', { source: sourceLabelOf(initialResolved) }, `Pricing rates (${sourceLabelOf(initialResolved)})`))}</span>
            ${inCatalog ? `<button type="button" class="ud-link-btn" id="udOpenInModelsBtn">${escapeHtml(t('usageDashboard.modal.openInModels', {}, 'Open in Models'))}</button>` : ''}
        </div>
        <div class="ud-rate-list">${rateRowsHtml}</div>
    `;

    const footerHtml = `
        <button type="button" class="btn btn-secondary btn-pill btn-sm" id="udModalResetRates" ${initialResolved.hasOverride ? '' : 'hidden'}>
            <span class="ui-btn-label">${escapeHtml(t('models.pricing.resetBtn', {}, 'Reset rates'))}</span>
        </button>
        <div class="ud-modal-foot-right">
            <button type="button" class="btn btn-secondary btn-pill btn-sm" id="udModalCancel">
                <span class="ui-btn-label">${escapeHtml(t('common.cancel', {}, 'Cancel'))}</span>
            </button>
            <button type="button" class="btn btn-primary btn-pill btn-sm" id="udModalSaveRates">
                <span class="ui-btn-label">${escapeHtml(t('usageDashboard.modal.saveRatesBtn', {}, 'Save rates'))}</span>
            </button>
        </div>
    `;

    const overlay = mountModalShell({
        title: usageRow.displayName,
        subtitle: `${provider} · ${modelId} · ${callsWord}`,
        bodyHtml,
        footerHtml,
        initialFocusSelector: focusFirstRate ? 'input[data-ud-rate-field]' : '[data-ud-modal-close]',
    });

    const refreshPreviewInModal = () => {
        const res = resolveEffectiveRateCard(provider, modelId, draftPricing);
        const bucketsEl = overlay.querySelector('#udModalBucketsBox');
        if (bucketsEl) bucketsEl.innerHTML = buildModelBucketsHtml(usageRow, res);
        const totalEl = overlay.querySelector('#udModalLiveTotal');
        if (totalEl) {
            totalEl.textContent = res.isPriced
                ? formatUsd(calculateUsageCost(usageRow, res.rates).totalUsd, { approx: true, partial: usageRow.outputPartial })
                : t('usageDashboard.noRateShort', {}, 'No rate');
        }
        const headingEl = overlay.querySelector('#udModalPricingHeading');
        if (headingEl) {
            const src = sourceLabelOf(res);
            headingEl.textContent = t('usageDashboard.modal.pricingHeading', { source: src }, `Pricing rates (${src})`);
        }
        const resetBtn = overlay.querySelector('#udModalResetRates');
        if (resetBtn) resetBtn.hidden = !res.hasOverride;
    };

    overlay.querySelectorAll('input[data-ud-rate-field]').forEach((inp) => {
        inp.addEventListener('input', () => {
            if (inp.validity?.badInput) return;
            const field = inp.dataset.udRateField;
            const raw = inp.value.trim();
            if (raw === '') {
                setModelRateOverrideField(draftPricing, provider, modelId, field, undefined);
                refreshPreviewInModal();
                return;
            }
            const num = Number(raw);
            if (!Number.isFinite(num) || num < 0 || num > MAX_RATE_USD) return;
            setModelRateOverrideField(draftPricing, provider, modelId, field, num);
            refreshPreviewInModal();
        });
    });

    const openInModelsBtn = overlay.querySelector('#udOpenInModelsBtn');
    if (openInModelsBtn) {
        openInModelsBtn.addEventListener('click', () => {
            closeInspectModal();
            navigate({ type: 'models', detail: { provider, model: modelId } });
        });
    }

    overlay.querySelector('#udModalCancel').addEventListener('click', closeInspectModal);

    overlay.querySelector('#udModalResetRates').addEventListener('click', async () => {
        const prevPricing = JSON.parse(JSON.stringify(state.settings.modelPricing || {}));
        clearModelRateOverrides(draftPricing, provider, modelId);
        state.settings.modelPricing = draftPricing;
        closeInspectModal();
        refreshUsageDashboardView();
        try {
            await trackSave(API.settings.update({ modelPricing: state.settings.modelPricing }));
            showToast(t('models.pricing.resetToast', {}, 'Pricing rates reset to defaults'), { type: 'info' });
        } catch (err) {
            state.settings.modelPricing = prevPricing;
            refreshUsageDashboardView();
            displayError(err, { action: t('errors.actions.savePricingRates', {}, 'save pricing rates') });
        }
    });

    overlay.querySelector('#udModalSaveRates').addEventListener('click', async () => {
        const inputs = [...overlay.querySelectorAll('input[data-ud-rate-field]')];
        for (const inp of inputs) {
            if (!inp.checkValidity()) {
                inp.reportValidity();
                return;
            }
            const raw = inp.value.trim();
            if (raw !== '') {
                const num = Number(raw);
                if (!Number.isFinite(num) || num < 0 || num > MAX_RATE_USD) {
                    inp.focus();
                    return;
                }
                setModelRateOverrideField(draftPricing, provider, modelId, inp.dataset.udRateField, num);
            } else {
                setModelRateOverrideField(draftPricing, provider, modelId, inp.dataset.udRateField, undefined);
            }
        }

        const prevPricing = JSON.parse(JSON.stringify(state.settings.modelPricing || {}));
        state.settings.modelPricing = draftPricing;
        closeInspectModal();
        refreshUsageDashboardView();
        try {
            await trackSave(API.settings.update({ modelPricing: state.settings.modelPricing }));
            showToast(t('usageDashboard.modal.ratesSavedToast', {}, 'Pricing rates saved'), { type: 'success' });
        } catch (err) {
            state.settings.modelPricing = prevPricing;
            refreshUsageDashboardView();
            displayError(err, { action: t('errors.actions.savePricingRates', {}, 'save pricing rates') });
        }
    });
}

function openActivityInspectModal(actId) {
    const vm = buildDashboardViewModel(cachedApiSummary, {
        modelPricing: state.settings.modelPricing,
        providerFilter: uiState.providerFilter,
        rangeMeta: currentRangeMeta(),
        apiKeyStatus: state.apiKeyStatus,
        resolveModelName: resolveModelLabel,
    });
    const act = vm.activities.find((a) => a.id === actId);
    if (!act) return;

    const label = activityDisplayLabel(act.id);
    const callsWord = (act.calls === 0 && act.nativeSearches > 0)
        ? tp('usageDashboard.searchesShort', act.nativeSearches, { count: formatLocaleNumber(act.nativeSearches) }, { one: '{count} search', other: '{count} searches' })
        : tp('usageDashboard.callCount', act.calls, { count: formatLocaleNumber(act.calls) }, { one: '{count} call', other: '{count} calls' });
    const spendStr = (act.anyPriced || !act.hasActivity)
        ? formatUsd(act.usd, { approx: act.usd > 0, partial: act.outputPartial })
        : t('usageDashboard.noRateShort', {}, 'No rate');

    const bodyHtml = act.subkinds.length === 0
        ? `<div class="ud-empty-state" style="padding:14px 8px;">${escapeHtml(t('usageDashboard.modal.noActivityCalls', {}, 'No calls recorded in this category for the selected period.'))}</div>`
        : `<div class="ud-kv-box">
            ${act.subkinds.map((sk) => {
                const unitLabel = sk.kind === 'native_web_search'
                    ? tp('usageDashboard.searchesShort', sk.calls, { count: formatLocaleNumber(sk.calls) }, { one: '{count} search', other: '{count} searches' })
                    : tp('usageDashboard.callCount', sk.calls, { count: formatLocaleNumber(sk.calls) }, { one: '{count} call', other: '{count} calls' });
                return `
                <div class="ud-kv-row">
                    <span>${escapeHtml(kindDisplayLabel(sk.kind))} <span class="ud-kv-meta">· ${escapeHtml(unitLabel)}</span></span>
                    <strong class="ud-mono">${escapeHtml(sk.usd != null ? formatUsd(sk.usd, { partial: sk.outputPartial }) : t('usageDashboard.noRateShort', {}, 'No rate'))}</strong>
                </div>`;
            }).join('')}
        </div>`;

    mountModalShell({
        title: t('usageDashboard.modal.activityTitle', { activity: label }, `${label} breakdown`),
        subtitle: `${callsWord} · ${formatShortTokens(act.tokens)} · ${spendStr}`,
        bodyHtml,
    });
}

function openDayInspectModal(isoDate) {
    const vm = buildDashboardViewModel(cachedApiSummary, {
        modelPricing: state.settings.modelPricing,
        providerFilter: uiState.providerFilter,
        rangeMeta: currentRangeMeta(),
        apiKeyStatus: state.apiKeyStatus,
        resolveModelName: resolveModelLabel,
    });
    const d = vm.chartDays.find((x) => x.date === isoDate)
        || vm.activeDaysDesc.find((x) => x.date === isoDate);
    if (!d) return;

    const dateTitle = formatIsoDateShort(d.date, true);
    const callsWord = tp('usageDashboard.callCount', d.calls, { count: formatLocaleNumber(d.calls) }, {
        one: '{count} call',
        other: '{count} calls',
    });
    const spendStr = (d.anyPriced || d.calls === 0)
        ? formatUsd(d.usd, { approx: d.usd > 0, partial: d.outputPartial })
        : t('usageDashboard.noRateShort', {}, 'No rate');

    const denom = d.usd > 0 ? d.usd : d.tokens;
    const noRateLabel = t('usageDashboard.noRateShort', {}, 'No rate');
    const actRows = [
        [activityDisplayLabel('chats'), d.chatsUsd, d.chatsPriced, denom > 0 ? ((d.usd > 0 ? d.chatsUsd : d.chatsTokens) / denom) * 100 : 0],
        [activityDisplayLabel('tools'), d.toolsUsd, d.toolsPriced, denom > 0 ? ((d.usd > 0 ? d.toolsUsd : d.toolsTokens) / denom) * 100 : 0],
        [activityDisplayLabel('background'), d.backgroundUsd, d.backgroundPriced, denom > 0 ? ((d.usd > 0 ? d.backgroundUsd : d.backgroundTokens) / denom) * 100 : 0],
    ];

    const bodyHtml = `
        <div class="ud-modal-section-label"><span>${escapeHtml(t('usageDashboard.byActivityTitle', {}, 'By activity'))}</span></div>
        <div class="ud-kv-box">
            ${actRows.map(([name, usdVal, isPricedAct, pct]) => `
                <div class="ud-kv-row">
                    <span>${escapeHtml(name)}</span>
                    <strong class="ud-mono">${escapeHtml((d.calls === 0 || isPricedAct) ? `${formatUsd(usdVal)} (${formatPct(pct, denom > 0)})` : `${noRateLabel} (${formatPct(pct, denom > 0)})`)}</strong>
                </div>
            `).join('')}
        </div>
        ${d.models.length > 0 ? `
            <div class="ud-modal-section-label"><span>${escapeHtml(t('usageDashboard.modal.modelsActiveHeading', { count: formatLocaleNumber(d.models.length) }, `Active models (${d.models.length})`))}</span></div>
            <div class="ud-kv-box">
                ${d.models.map((m) => `
                    <div class="ud-kv-row">
                        <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
                            ${providerIconHtml(m.provider)}
                            <span>${escapeHtml(m.displayName)}</span>
                            <span class="ud-kv-meta">· ${escapeHtml(formatShortTokens(m.tokens))}</span>
                        </span>
                        <strong class="ud-mono">${escapeHtml(m.priced ? formatUsd(m.usd, { partial: m.outputPartial }) : noRateLabel)}</strong>
                    </div>
                `).join('')}
            </div>
        ` : `<div class="ud-empty-state" style="padding:12px 8px;">${escapeHtml(t('usageDashboard.dayFooterQuiet', {}, 'No API calls on this day'))}</div>`}
    `;

    mountModalShell({
        title: dateTitle,
        subtitle: `${callsWord} · ${formatShortTokens(d.tokens)} · ${spendStr}`,
        bodyHtml,
    });
}

// =============================================================================
// DELEGATED VIEW LISTENERS
// =============================================================================

function parseModelKey(encoded) {
    const idx = String(encoded || '').indexOf(':::');
    if (idx === -1) return null;
    return {
        provider: encoded.slice(0, idx),
        model: encoded.slice(idx + 3),
    };
}

function syncDayFooterInPlace(isoDate) {
    if (!elements.usageView || uiState.selectedDate === isoDate) return;
    uiState.selectedDate = isoDate;
    const vm = buildDashboardViewModel(cachedApiSummary, {
        modelPricing: state.settings.modelPricing,
        providerFilter: uiState.providerFilter,
        rangeMeta: currentRangeMeta(),
        apiKeyStatus: state.apiKeyStatus,
        resolveModelName: resolveModelLabel,
    });
    const sel = vm.chartDays.find((d) => d.date === isoDate);
    if (!sel) return;

    elements.usageView.querySelectorAll('.ud-day-col[data-ud-day]').forEach((btn) => {
        btn.classList.toggle('selected', btn.dataset.udDay === isoDate);
    });
    const footer = elements.usageView.querySelector('.ud-day-footer');
    if (!footer) return;

    const selDateLabel = formatIsoDateShort(sel.date, false);
    const selSpend = (sel.anyPriced || sel.calls === 0)
        ? formatUsd(sel.usd, { approx: sel.usd > 0, partial: sel.outputPartial })
        : t('usageDashboard.noRateShort', {}, 'No rate');

    let rightHtml = `<span class="ud-day-footer-split">${escapeHtml(t('usageDashboard.dayFooterQuiet', {}, 'No API calls on this day'))}</span>`;
    if (sel.calls > 0) {
        const denom = sel.usd > 0 ? sel.usd : sel.tokens;
        const cP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.chatsUsd : sel.chatsTokens) / denom) * 100) : '0%';
        const tP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.toolsUsd : sel.toolsTokens) / denom) * 100) : '0%';
        const bP = denom > 0 ? formatPct(((sel.usd > 0 ? sel.backgroundUsd : sel.backgroundTokens) / denom) * 100) : '0%';
        const splitStr = t('usageDashboard.dayFooterSplit', { chats: cP, tools: tP, aux: bP }, `Chats ${cP} · Tools ${tP} · Aux ${bP}`);
        rightHtml = `
            <span class="ud-day-footer-split">${escapeHtml(splitStr)}</span>
            <button type="button" class="ud-link-btn" data-ud-inspect-day="${escapeHtml(sel.date)}">${escapeHtml(t('usageDashboard.inspectBtn', {}, 'Inspect'))}</button>
        `;
    }
    footer.innerHTML = `
        <span class="ud-day-footer-left">${escapeHtml(selDateLabel)} · <span class="ud-mono">${escapeHtml(selSpend)}</span></span>
        <span class="ud-day-footer-right">${rightHtml}</span>`;
}

function ensureDelegatedListeners() {
    if (listenersWired || !elements.usageView) return;
    listenersWired = true;
    const root = elements.usageView;

    root.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('[data-ud-action]');
        if (actionBtn) {
            const act = actionBtn.dataset.udAction;
            if (act === 'time-mode') {
                const nextMode = actionBtn.dataset.val === 'calendar' ? 'calendar' : 'relative';
                if (uiState.timeMode !== nextMode) {
                    uiState.timeMode = nextMode;
                    uiState.selectedDate = null;
                    fetchUsageForRange(currentRangeMeta());
                }
                return;
            }
            if (act === 'rel-win') {
                if (uiState.relWindow !== actionBtn.dataset.val) {
                    uiState.relWindow = actionBtn.dataset.val;
                    uiState.selectedDate = null;
                    fetchUsageForRange(currentRangeMeta());
                }
                return;
            }
            if (act === 'cal-unit') {
                if (uiState.calUnit !== actionBtn.dataset.val) {
                    uiState.calUnit = actionBtn.dataset.val;
                    uiState.selectedDate = null;
                    fetchUsageForRange(currentRangeMeta());
                }
                return;
            }
            if (act === 'cal-step') {
                const meta = currentRangeMeta();
                const dir = Number(actionBtn.dataset.dir) < 0 ? -1 : 1;
                uiState.anchorDate = stepCalendarAnchor(meta.anchorIso, meta.calUnit, dir, meta.todayIso);
                uiState.selectedDate = null;
                fetchUsageForRange(currentRangeMeta());
                return;
            }
            if (act === 'share-metric') {
                uiState.shareMetric = actionBtn.dataset.val === 'tokens' ? 'tokens' : 'spend';
                paintUsageDashboard(currentRangeMeta());
                return;
            }
        }

        const provBtn = e.target.closest('[data-ud-prov]');
        if (provBtn) {
            const next = provBtn.dataset.udProv;
            uiState.providerFilter = (uiState.providerFilter === next && next !== 'all') ? 'all' : next;
            paintUsageDashboard(currentRangeMeta());
            return;
        }

        const dimBtn = e.target.closest('[data-ud-dim]');
        if (dimBtn) {
            uiState.ledgerDim = dimBtn.dataset.udDim === 'daily' ? 'daily' : 'models';
            paintUsageDashboard(currentRangeMeta());
            return;
        }

        const ratePill = e.target.closest('[data-ud-edit-rate]');
        if (ratePill) {
            e.stopPropagation();
            const parsed = parseModelKey(ratePill.dataset.udEditRate);
            if (parsed) openModelInspectModal(parsed.provider, parsed.model, true);
            return;
        }

        const modelTrigger = e.target.closest('[data-ud-open-model]');
        if (modelTrigger) {
            const parsed = parseModelKey(modelTrigger.dataset.udOpenModel);
            if (parsed) openModelInspectModal(parsed.provider, parsed.model, false);
            return;
        }

        const actTrigger = e.target.closest('[data-ud-open-act]');
        if (actTrigger) {
            openActivityInspectModal(actTrigger.dataset.udOpenAct);
            return;
        }

        const dayInspect = e.target.closest('[data-ud-inspect-day]');
        if (dayInspect) {
            openDayInspectModal(dayInspect.dataset.udInspectDay);
            return;
        }

        const dayBar = e.target.closest('[data-ud-day]');
        if (dayBar) {
            const iso = dayBar.dataset.udDay;
            uiState.selectedDate = iso;
            openDayInspectModal(iso);
        }
    });

    root.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'usageCalInput') {
            const val = String(e.target.value || '').trim();
            if (!val) return;
            uiState.anchorDate = /^\d{4}-\d{2}$/.test(val) ? `${val}-01` : val;
            uiState.selectedDate = null;
            fetchUsageForRange(currentRangeMeta());
        }
    });

    // Keyboard activation on focusable table rows (`Enter` / `Space`)
    root.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            hideUsageHoverCard();
            return;
        }
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('tr[data-ud-open-model], tr[data-ud-inspect-day]');
        if (!row || e.target !== row) return;
        e.preventDefault();
        if (row.dataset.udOpenModel) {
            const parsed = parseModelKey(row.dataset.udOpenModel);
            if (parsed) openModelInspectModal(parsed.provider, parsed.model, false);
        } else if (row.dataset.udInspectDay) {
            openDayInspectModal(row.dataset.udInspectDay);
        }
    });

    // Pointer hover telemetry + in-place Daily pulse footer update (no full DOM rebuild!)
    root.addEventListener('mousemove', (e) => {
        const tipHost = e.target.closest('[data-tip-title]');
        if (!tipHost) {
            hideUsageHoverCard();
            return;
        }
        showHoverCardFor(tipHost, e.clientX, e.clientY);
        const dayBar = tipHost.closest('[data-ud-day]');
        if (dayBar) {
            syncDayFooterInPlace(dayBar.dataset.udDay);
        }
    });

    root.addEventListener('mouseleave', hideUsageHoverCard);
    root.addEventListener('scroll', hideUsageHoverCard, { passive: true });

    // Keyboard focus telemetry (WCAG 1.4.13)
    root.addEventListener('focusin', (e) => {
        const tipHost = e.target.closest('[data-tip-title]');
        if (tipHost) {
            showHoverCardFor(tipHost);
            const dayBar = tipHost.closest('[data-ud-day]');
            if (dayBar) syncDayFooterInPlace(dayBar.dataset.udDay);
        }
    });

    root.addEventListener('focusout', hideUsageHoverCard);
}
