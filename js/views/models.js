/**
 * The Models view (R-04b, moved verbatim from main.js).
 *
 * The provider chips, the model catalog, the per-model detail view with its
 * param controls, the add-model modal, and the provider key popover.
 *
 * It registers `renderModelsCatalog` and `refreshAddModelModal` with the shell
 * seam (see the foot of this file) so the settings store can repaint the
 * catalog after an API-key change without importing this module. Reads and
 * writes model state through js/model-layer.js; persists through
 * js/settings-store.js.
 */

import { state, getConversationPersona } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { getDefaultModelConfig } from '../config.js';
import {
    PROVIDERS, providerIconHtml, getActiveModelConfig, hasActiveModel, hasAnyConfiguredChatModel,
    getPersonaPinStatus, getCatalogEntry, applyModelToLayer,
    getModelParamsForEdit, getParamByPath, setParamByPath,
    paramVisible, descByPath, fmtParamValue, modelParamRules,
    getModelDisplayName, setModelIndicator, ensureActiveModelValid,
    updateSendButtonState, getParamLabel, getParamHelp, getParamUnit, getParamOptionLabel,
    loadModelProfileIntoLayer,
} from '../model-layer.js';
import { t, tp, formatLocaleNumber, getLocale, renderInlineTemplate } from '../i18n.js';
import {
    persistSettings, autoSaveSettings, saveCatalogProviders, saveProviderKey,
    clearStoredApiKey,
} from '../settings-store.js';
import { navigate, editPersona, updateUI, updateSettingsUI, mobileMenuButtonHTML, registerShell } from '../shell.js';
import { escapeHtml } from '../util/format.js';
import { getModelCapabilities, isPureImageModel, isNativeImageChatModel, isImageCapableModel } from '../util/model-rules.js';
import {
    MAX_RATE_USD,
    resolveEffectiveRateCard,
    setModelRateOverrideField,
    clearModelRateOverrides,
    formatRateInputValue,
} from '../util/model-pricing.js';
import { buildUpfrontRateSummary } from '../util/usage-dashboard-math.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { activateModalFocus, deactivateModalFocus } from '../components/dialogs.js';
import { positionPopover, attachPopoverOutsideClose } from '../components/menus.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';
import { wireHintTooltips } from '../components/tooltips.js';

const INFO_ICON_SVG = '<svg class="model-info-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7v4M8 4.8v.4" stroke-linecap="round"/></svg>';
const DISCLOSURE_CHEV_SVG = '<svg class="model-disclosure-chev" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

/** Render one param control as a UIP-11 Setting Card row. */
export function renderParamControl(d, params) {
    const raw = getParamByPath(params, d.path);
    const v = raw === undefined ? d.default : raw;
    const enabled = d.enableKey ? (getParamByPath(params, d.enableKey) !== false) : true;
    const p = escapeHtml(d.path);
    const label = getParamLabel(d);
    const unit = getParamUnit(d);
    const help = getParamHelp(d);
    const title = escapeHtml(label) + (unit ? ` <span class="param-unit">(${escapeHtml(unit)})</span>` : '');
    const desc = help ? `<div class="setting-desc">${escapeHtml(help)}</div>` : '';
    const copy = `<div class="setting-copy"><div class="setting-label">${title}</div>${desc}</div>`;
    const enableSwitch = d.enableKey
        ? `<input type="checkbox" role="switch" class="setting-switch param-enable" data-enable="${escapeHtml(d.enableKey)}" ${enabled ? 'checked' : ''} aria-label="${escapeHtml(t('models.enableParamAria', { label }, `Enable ${label}`))}">`
        : '';
    const dis = enabled ? '' : 'disabled';

    switch (d.control) {
        case 'range':
            return `<div class="model-slider-row">
                <div class="model-slider-top">
                    ${copy}
                    <div class="setting-control">
                        <span class="value-pill param-val" data-valfor="${p}">${enabled ? fmtParamValue(v, d) : escapeHtml(t('common.off', {}, 'Off'))}</span>
                        ${enableSwitch}
                    </div>
                </div>
                <div class="model-slider-track${enabled ? '' : ' dimmed'}">
                    <input type="range" data-path="${p}" min="${d.min}" max="${d.max}" step="${d.step || 1}" value="${v}" ${dis}>
                </div>
            </div>`;

        case 'tokens': {
            const step = d.step || 1024;
            const presets = Array.isArray(d.presets) && d.presets.length > 0
                ? `<div class="token-presets">${d.presets.map(([pv, pl]) =>
                    `<button type="button" class="token-preset-chip${Number(v) === pv ? ' active' : ''}" data-preset-path="${p}" data-preset-val="${pv}">${escapeHtml(pl)}</button>`
                ).join('')}</div>`
                : '';
            return `<div class="setting-row">
                ${copy}
                <div class="setting-control token-stepper-col">
                    <div class="stepper token-stepper">
                        <button type="button" class="stepper-btn" data-step-path="${p}" data-step-delta="${-step}" aria-label="${escapeHtml(t('models.decreaseParamAria', { label }, `Decrease ${label}`))}">−</button>
                        <input type="number" data-path="${p}" ${d.min !== undefined ? `min="${d.min}"` : ''} ${d.max !== undefined ? `max="${d.max}"` : ''} value="${v}">
                        <button type="button" class="stepper-btn" data-step-path="${p}" data-step-delta="${step}" aria-label="${escapeHtml(t('models.increaseParamAria', { label }, `Increase ${label}`))}">+</button>
                    </div>
                    ${presets}
                </div>
            </div>`;
        }

        case 'number':
            return `<div class="setting-row">
                ${copy}
                <div class="setting-control">
                    <input type="number" class="model-num-input" data-path="${p}" ${d.min !== undefined ? `min="${d.min}"` : ''} ${d.max !== undefined ? `max="${d.max}"` : ''} value="${v}" ${dis}>
                    ${enableSwitch}
                </div>
            </div>`;

        case 'toggle':
            return `<div class="setting-row row-inline-mobile">
                ${copy}
                <div class="setting-control">
                    <input type="checkbox" role="switch" class="setting-switch" data-path="${p}" ${v ? 'checked' : ''} aria-label="${escapeHtml(label)}">
                </div>
            </div>`;

        case 'segmented': {
            const btns = (d.options || []).map(o => {
                const ov = typeof o === 'string' ? o : o.value;
                const ol = getParamOptionLabel(o);
                return `<button type="button" class="${ov === v ? 'active' : ''}" data-seg-path="${p}" data-seg-val="${escapeHtml(ov)}" aria-pressed="${ov === v}">${escapeHtml(ol)}</button>`;
            }).join('');
            return `<div class="setting-row">
                ${copy}
                <div class="setting-control">
                    <div class="segmented" role="group" aria-label="${escapeHtml(label)}">${btns}</div>
                </div>
            </div>`;
        }

        case 'select': {
            const opts = (d.options || []).map(o => {
                const ov = typeof o === 'string' ? o : o.value;
                const ol = getParamOptionLabel(o);
                return `<option value="${escapeHtml(ov)}" ${ov === v ? 'selected' : ''}>${escapeHtml(ol)}</option>`;
            }).join('');
            return `<div class="setting-row">
                ${copy}
                <div class="setting-control">
                    <select class="model-select" name="${p}" data-path="${p}" aria-label="${escapeHtml(label)}">${opts}</select>
                </div>
            </div>`;
        }

        case 'textarea':
            // Same resizable wrapper as the persona prompt and container
            // instructions, so every multi-line field in the app is one box
            // with one drag-bar. The id is what lets the dragged height persist.
            return `<div class="setting-row stacked">
                ${copy}
                <div class="textarea-resizable">
                    <textarea id="paramText_${p}" data-path="${p}" rows="3" placeholder="${escapeHtml(t('models.prefillPlaceholder', {}, 'Text to start the reply with…'))}">${escapeHtml(v || '')}</textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${escapeHtml(t('common.dragToResize', {}, 'Drag to resize'))}"></div>
                </div>
            </div>`;

        case 'tags': {
            const tags = (Array.isArray(v) ? v : []).map((tag, i) =>
                `<span class="param-tag" data-tagindex="${i}">${escapeHtml(tag)}<span class="param-tag-x">×</span></span>`).join('');
            return `<div class="setting-row stacked">
                ${copy}
                <div class="model-tags-box">
                    ${tags ? `<div class="param-tags" data-tagsfor="${p}">${tags}</div>` : ''}
                    <input type="text" class="param-tag-input" data-tagsinput="${p}" placeholder="${escapeHtml(t('models.stopSeqPlaceholder', {}, 'Type a sequence and press Enter…'))}">
                </div>
            </div>`;
        }
    }
    return '';
}

/** Render compact capability pills for a model (detail view + catalog cards, MM-01). */
function renderCapabilitiesStrip(provider, modelId, { compact = false } = {}) {
    const caps = getModelCapabilities(provider, modelId);
    const pills = [];
    if (caps.role === 'image') {
        pills.push({ label: t('models.capImageGen', {}, 'Image generation'), active: true });
        if (caps.referenceImage) pills.push({ label: t('models.capRefEdit', {}, 'Reference editing'), active: true });
    } else {
        if (caps.vision) pills.push({ label: t('models.capVision', {}, 'Vision'), active: true });
        if (caps.pdf) pills.push({ label: t('models.capPdf', {}, 'Native PDF'), active: true });
        if (caps.video) pills.push({ label: t('models.capVideoYt', {}, 'Video & YouTube'), active: true });
        if (caps.audio) pills.push({ label: t('models.capAudio', {}, 'Audio'), active: true });
        if (caps.imageGen) pills.push({ label: t('models.capImageOutput', {}, 'Image output'), active: true });
    }
    if (pills.length === 0) return '';
    return `<div class="model-caps-strip${compact ? ' is-compact' : ''}" aria-label="${escapeHtml(t('models.capabilitiesAria', {}, 'Model capabilities'))}">${pills.map(p =>
        `<span class="model-cap-pill">${escapeHtml(p.label)}</span>`
    ).join('')}</div>`;
}

/**
 * Determine which pricing rate descriptors apply to `(provider, modelId)` on
 * its Model detail view (U-07).
 */
function getPricingDescriptorsForModel(provider, modelId, resolvedPricing) {
    const pureImage = isPureImageModel(provider, modelId);
    const canBeImage = isImageCapableModel(provider, modelId);
    const unitPer1M = t('models.pricing.unitPer1M', {}, '$ / 1M tokens');
    const unitPerImage = t('models.pricing.unitPerImage', {}, '$ / image');
    const unitPer1KSearch = t('models.pricing.unitPer1KSearch', {}, '$ / 1,000 searches');

    if (pureImage) {
        return [
            {
                field: 'perImage',
                label: t('models.pricing.perImageLabel', {}, 'Per image'),
                unit: unitPerImage,
                desc: t('models.pricing.perImageDesc', {}, 'Flat rate per generated image (e.g., Imagen or DALL-E).'),
            },
            {
                field: 'inputPer1M',
                label: t('models.pricing.textInputLabel', {}, 'Text input'),
                unit: unitPer1M,
                desc: t('models.pricing.textInputDesc', {}, 'Prompt text tokens on token-billed image models.'),
            },
            {
                field: 'imageInputPer1M',
                label: t('models.pricing.imageInputLabel', {}, 'Image input'),
                unit: unitPer1M,
                desc: t('models.pricing.imageInputDesc', {}, 'Image input tokens when priced separately from text input.'),
            },
            {
                field: 'imageOutputPer1M',
                label: t('models.pricing.imageOutputLabel', {}, 'Image output'),
                unit: unitPer1M,
                desc: t('models.pricing.imageOutputDesc', {}, 'Generated image output tokens.'),
            },
        ];
    }

    const rows = [
        {
            field: 'inputPer1M',
            label: t('models.pricing.inputLabel', {}, 'Input'),
            unit: unitPer1M,
            desc: t('models.pricing.inputDesc', {}, 'Uncached prompt tokens.'),
        },
        {
            field: 'outputPer1M',
            label: t('models.pricing.outputLabel', {}, 'Output'),
            unit: unitPer1M,
            desc: t('models.pricing.outputDesc', {}, 'Reply and thinking tokens.'),
        },
        {
            field: 'cacheReadPer1M',
            label: t('models.pricing.cacheReadLabel', {}, 'Cache read'),
            unit: unitPer1M,
            desc: t('models.pricing.cacheReadDesc', {}, 'Cached prompt tokens.'),
        },
        {
            field: 'cacheWritePer1M',
            label: t('models.pricing.cacheWriteLabel', {}, 'Cache write'),
            unit: unitPer1M,
            desc: t('models.pricing.cacheWriteDesc', {}, 'Cache creation tokens (when billed by the provider).'),
        },
        {
            field: 'searchPer1K',
            label: t('models.pricing.searchLabel', {}, 'Web search'),
            unit: unitPer1KSearch,
            desc: t('models.pricing.searchDesc', {}, 'Tool fee per 1,000 web searches (set to 0 if covered by a free quota).'),
        },
    ];

    const b = resolvedPricing?.builtin || {};
    const o = resolvedPricing?.override || {};
    const hasImageRate =
        canBeImage
        || b.imageInputPer1M != null || b.imageOutputPer1M != null || b.perImage != null
        || o.imageInputPer1M != null || o.imageOutputPer1M != null || o.perImage != null;

    if (hasImageRate) {
        rows.push(
            {
                field: 'imageInputPer1M',
                label: t('models.pricing.imageInputLabel', {}, 'Image input'),
                unit: unitPer1M,
                desc: t('models.pricing.imageInputDesc', {}, 'Image input tokens when priced separately from text input.'),
            },
            {
                field: 'imageOutputPer1M',
                label: t('models.pricing.imageOutputLabel', {}, 'Image output'),
                unit: unitPer1M,
                desc: t('models.pricing.imageOutputDesc', {}, 'Generated image output tokens.'),
            },
            {
                field: 'perImage',
                label: t('models.pricing.perImageLabel', {}, 'Per image'),
                unit: unitPerImage,
                desc: t('models.pricing.perImageDesc', {}, 'Flat rate per generated image (e.g., Imagen or DALL-E).'),
            },
        );
    }

    return rows;
}

function getPricingSourceBadgeMeta(resolved) {
    if (resolved.source === 'custom') {
        return {
            cls: 'is-custom',
            text: t('models.pricing.badgeCustom', {}, 'Custom'),
        };
    }
    if (resolved.source === 'default') {
        return {
            cls: 'is-default',
            text: t('models.pricing.badgeDefault', {}, 'Default'),
        };
    }
    return {
        cls: 'is-unset',
        text: t('models.pricing.badgeUnset', {}, 'No rates set'),
    };
}

/**
 * Render a quiet, compact rate tag for Models catalog cards and Add-model rows (U-10).
 * Reuses `buildUpfrontRateSummary()` so formatting matches the Usage ledger 1:1.
 */
function renderModelRateTagHTML(provider, modelId) {
    const resolved = resolveEffectiveRateCard(provider, modelId, state.settings.modelPricing);
    const rs = buildUpfrontRateSummary(resolved);
    if (rs.isUnset) {
        return `<span class="model-rate-tag is-unset">${escapeHtml(t('models.pricing.badgeUnset', {}, 'No rates set'))}</span>`;
    }
    let unitStr = '';
    if (rs.unitType === 'perImage') unitStr = t('usageDashboard.unitShortPerImg', {}, '/img');
    else if (rs.unitType === 'per1MImage') unitStr = t('usageDashboard.unitShortPer1MImg', {}, '/M img');
    else unitStr = t('usageDashboard.unitShortPer1M', {}, '/M');

    const sourceLabel = rs.isCustom
        ? t('models.pricing.badgeCustom', {}, 'Custom')
        : t('models.pricing.badgeDefault', {}, 'Default');
    const title = `${sourceLabel}: ${rs.text.replace(/^●\s*/, '')} ${unitStr}`;
    return `<span class="model-rate-tag${rs.isCustom ? ' is-custom' : ''}" title="${escapeHtml(title)}">`
        + `<span>${escapeHtml(rs.text)}</span>`
        + `<span class="model-rate-unit">${escapeHtml(unitStr)}</span>`
        + `</span>`;
}

/**
 * Render the editable `Pricing rates` Setting Card on the Model detail view (U-07).
 */
export function renderPricingRatesSection(provider, modelId) {
    const resolved = resolveEffectiveRateCard(provider, modelId, state.settings.modelPricing);
    const effective = resolved.rates || resolved.builtin || {};
    const descriptors = getPricingDescriptorsForModel(provider, modelId, resolved);
    const badge = getPricingSourceBadgeMeta(resolved);

    const rowsHtml = descriptors.map((d) => {
        const val = Object.prototype.hasOwnProperty.call(resolved.override || {}, d.field)
            ? resolved.override[d.field]
            : (effective[d.field] ?? null);
        const formatted = formatRateInputValue(val);
        const builtinVal = resolved.builtin ? resolved.builtin[d.field] : null;
        const placeholder = builtinVal != null ? formatRateInputValue(builtinVal) : '—';
        const isFieldOverridden = Boolean(
            resolved.override && Object.prototype.hasOwnProperty.call(resolved.override, d.field)
        );
        return `<div class="setting-row pricing-rate-row${isFieldOverridden ? ' is-overridden' : ''}" data-rate-row="${escapeHtml(d.field)}">
            <div class="setting-copy">
                <div class="setting-label">${escapeHtml(d.label)} <span class="param-unit">(${escapeHtml(d.unit)})</span></div>
                <div class="setting-desc">${escapeHtml(d.desc)}</div>
            </div>
            <div class="setting-control">
                <div class="pricing-input-wrap">
                    <span class="pricing-currency" aria-hidden="true">$</span>
                    <input
                        type="number"
                        class="model-num-input pricing-num-input"
                        data-rate-field="${escapeHtml(d.field)}"
                        min="0"
                        max="${MAX_RATE_USD}"
                        step="any"
                        inputmode="decimal"
                        placeholder="${escapeHtml(placeholder)}"
                        value="${escapeHtml(formatted)}"
                        aria-label="${escapeHtml(`${d.label} (${d.unit})`)}"
                    >
                </div>
            </div>
        </div>`;
    }).join('');

    return `
        <div class="param-group-head">
            <div class="param-group-title">${escapeHtml(t('models.pricing.groupTitle', {}, 'Pricing rates'))}</div>
            <div class="param-group-actions">
                <span class="pricing-source-badge ${badge.cls}" id="modelPricingBadge">${escapeHtml(badge.text)}</span>
                <button
                    class="btn btn-secondary btn-pill btn-sm pricing-reset-btn"
                    id="modelPricingResetBtn"
                    type="button"
                    ${resolved.hasOverride ? '' : 'hidden'}
                ><span class="ui-btn-label">${escapeHtml(t('models.pricing.resetBtn', {}, 'Reset rates'))}</span></button>
            </div>
        </div>
        <div class="setting-card model-setting-card model-pricing-card">
            <div class="model-info-row">${INFO_ICON_SVG}<span>${escapeHtml(t('models.pricing.infoNote', {}, 'Used to estimate spend in Usage (USD). Pre-filled from published standard API rates where known — edit any rate to match your billing tier.'))}</span></div>
            ${rowsHtml}
        </div>`;
}

/**
 * Wire in-place mutation handlers for the `Pricing rates` inputs and `Reset rates`
 * button without re-rendering on keystrokes (preserving input focus and caret).
 */
function wirePricingControls(panel, provider, modelId) {
    const syncChromeInPlace = () => {
        const resolved = resolveEffectiveRateCard(provider, modelId, state.settings.modelPricing);
        const badgeMeta = getPricingSourceBadgeMeta(resolved);
        const badgeEl = panel.querySelector('#modelPricingBadge');
        if (badgeEl) {
            badgeEl.className = `pricing-source-badge ${badgeMeta.cls}`;
            badgeEl.textContent = badgeMeta.text;
        }
        const resetBtn = panel.querySelector('#modelPricingResetBtn');
        if (resetBtn) {
            resetBtn.hidden = !resolved.hasOverride;
        }
        panel.querySelectorAll('[data-rate-row]').forEach((row) => {
            const field = row.dataset.rateRow;
            const overridden = Boolean(
                resolved.override && Object.prototype.hasOwnProperty.call(resolved.override, field)
            );
            row.classList.toggle('is-overridden', overridden);
        });
    };

    panel.querySelectorAll('input.pricing-num-input[data-rate-field]').forEach((inp) => {
        inp.addEventListener('input', () => {
            // Skip mid-keystroke incomplete decimals where browser reports badInput.
            if (inp.validity?.badInput) return;
            const field = inp.dataset.rateField;
            if (!state.settings.modelPricing || typeof state.settings.modelPricing !== 'object') {
                state.settings.modelPricing = {};
            }
            const raw = inp.value.trim();
            if (raw === '') {
                // Clearing an input deletes any custom override so the field
                // falls back to the built-in catalog rate (or unset on custom models).
                setModelRateOverrideField(state.settings.modelPricing, provider, modelId, field, undefined);
                syncChromeInPlace();
                autoSaveSettings();
                return;
            }
            const num = Number(raw);
            if (!Number.isFinite(num) || num < 0 || num > MAX_RATE_USD) return;
            setModelRateOverrideField(state.settings.modelPricing, provider, modelId, field, num);
            syncChromeInPlace();
            autoSaveSettings();
        });

        inp.addEventListener('blur', () => {
            if (inp.value.trim() !== '') return;
            const resolved = resolveEffectiveRateCard(provider, modelId, state.settings.modelPricing);
            const fallback = resolved.rates ? resolved.rates[inp.dataset.rateField] : null;
            if (typeof fallback === 'number' && Number.isFinite(fallback)) {
                inp.value = formatRateInputValue(fallback);
            }
        });
    });

    const resetBtn = panel.querySelector('#modelPricingResetBtn');
    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            if (!clearModelRateOverrides(state.settings.modelPricing, provider, modelId)) return;
            autoSaveSettings();
            renderModelDetail(provider, modelId);
            showToast(t('models.pricing.resetToast', {}, 'Pricing rates reset to defaults'), { type: 'info' });
        });
    }
}

/**
 * Render the per-model detail view into #modelDetailPanel (UIP-11 Option A):
 * header (back, Reset defaults, name, badges, Use button, id · provider), then
 * structured Setting Cards (Reasoning & Output, Sampling, API & Infrastructure,
 * and Pricing rates).
 */
export function renderModelDetail(provider, modelId) {
    const panel = document.getElementById('modelDetailPanel');
    if (!panel) return;
    const meta = PROVIDERS[provider];
    const entry = getCatalogEntry(provider, modelId);
    if (!meta || !entry) { navigate({ type: 'models' }); return; }
    const pureImage = isPureImageModel(provider, modelId);
    const layer = getActiveModelConfig();
    const isActive = !pureImage && layer.provider === provider && layer.model === modelId;
    const params = getModelParamsForEdit(provider, modelId);

    if (pureImage) {
        const isImgRole = isImageModel(provider, modelId);
        const backLabel = escapeHtml(t('models.backToModels', {}, '‹ Models'));
        const imageBtnLabel = isImgRole
            ? t('models.stopUsingAsImage', {}, 'Stop using as image model')
            : t('models.useAsImage', {}, 'Use as image model');
        panel.innerHTML = `
            <div class="model-detail-head">
                <div class="model-detail-crumb-row">
                    <div class="settings-view-crumb">${mobileMenuButtonHTML()}<button class="back-link" id="modelDetailBack" type="button">${backLabel}</button></div>
                </div>
                <div class="model-detail-title">
                    <span class="model-detail-name">${escapeHtml(entry.name)}</span>
                    ${roleBadgesHTML(false, false, { interactive: true, idPrefix: 'modelDetailRoleTip', isImage: isImgRole })}
                    <span class="role-badge image-only">${escapeHtml(t('models.imageOnlyBadge', {}, 'Image only'))}</span>
                    <button class="btn ${isImgRole ? 'btn-secondary' : 'btn-primary'} btn-pill btn-sm" id="modelDetailUseImage" type="button"><span class="ui-btn-label">${escapeHtml(imageBtnLabel)}</span></button>
                </div>
                <p class="model-detail-sub"><span class="model-detail-id">${escapeHtml(entry.id)}</span><span>·</span><span>${escapeHtml(meta.label)}</span></p>
                ${renderCapabilitiesStrip(provider, modelId)}
            </div>
            <div class="param-group-title">${escapeHtml(t('models.roleSection', {}, 'Role'))}</div>
            <div class="setting-card model-setting-card">
                <div class="model-info-row">${INFO_ICON_SVG}<span>${escapeHtml(t('models.imageOnlyDesc', {}, 'This is a dedicated image-generation model rather than a chat model. Set it as your Image model above so personas can generate images with it.'))}</span></div>
            </div>
            ${renderPricingRatesSection(provider, modelId)}`;
        document.getElementById('modelDetailBack').addEventListener('click', () => navigate({ type: 'models' }));
        document.getElementById('modelDetailUseImage').addEventListener('click', () => {
            setImageModel(isImgRole ? null : { provider, model: modelId });
            renderModelDetail(provider, modelId);
        });
        wirePricingControls(panel, provider, modelId);
        wireHintTooltips(panel);
        return;
    }

    // Adapt the provider's params to this model (modelParamRules): what it
    // doesn't take is hidden — with a note in its place when one of those
    // params would otherwise be on screen — and help/options follow the model.
    const rules = modelParamRules(provider, modelId, params);
    const shown = meta.params.filter(d => paramVisible(d, params));
    const unavailable = rules.notes.filter(u => shown.some(d => u.paths.includes(d.path)));
    const hidden = new Set([...rules.hidden, ...unavailable.flatMap(u => u.paths)]);
    const visible = shown.filter(d => !hidden.has(d.path))
        .map(d => rules.overrides[d.path] ? { ...d, ...rules.overrides[d.path] } : d);

    const isImgRole = isImageModel(provider, modelId);
    const canBeImageModel = isImageCapableModel(provider, modelId);
    const backLabel = escapeHtml(t('models.backToModels', {}, '‹ Models'));
    const imageBtnLabel = isImgRole
        ? t('models.stopUsingAsImage', {}, 'Stop using as image model')
        : t('models.useAsImage', {}, 'Use as image model');

    let html = `
        <div class="model-detail-head">
            <div class="model-detail-crumb-row">
                <div class="settings-view-crumb">${mobileMenuButtonHTML()}<button class="back-link" id="modelDetailBack" type="button">${backLabel}</button></div>
                <button class="btn btn-secondary btn-pill btn-sm" id="modelDetailReset" type="button"><span class="ui-btn-label">${escapeHtml(t('models.resetDefaultsBtn', {}, 'Reset defaults'))}</span></button>
            </div>
            <div class="model-detail-title">
                <span class="model-detail-name">${escapeHtml(entry.name)}</span>
                ${roleBadgesHTML(isActive, isAuxModel(provider, modelId), { interactive: true, idPrefix: 'modelDetailRoleTip', isImage: isImgRole })}
                ${isActive ? '' : `<button class="btn btn-primary btn-pill btn-sm" id="modelDetailUse" type="button"><span class="ui-btn-label">${escapeHtml(t('models.useThisModelBtn', {}, 'Use this model'))}</span></button>`}
                ${canBeImageModel ? `<button class="btn btn-secondary btn-pill btn-sm" id="modelDetailUseImage" type="button"><span class="ui-btn-label">${escapeHtml(imageBtnLabel)}</span></button>` : ''}
            </div>
            <p class="model-detail-sub"><span class="model-detail-id">${escapeHtml(entry.id)}</span><span>·</span><span>${escapeHtml(meta.label)}</span></p>
            ${renderCapabilitiesStrip(provider, modelId)}
        </div>`;

    const groups = [
        ['core', t('models.groupCore', {}, 'Reasoning & output')],
        ['sampling', t('models.groupSampling', {}, 'Sampling')],
        ['api', t('models.groupApi', {}, 'API & infrastructure')],
    ];

    for (const [group, gLabel] of groups) {
        const descs = visible.filter(d => d.group === group);
        const notes = unavailable.filter(u => u.group === group);
        if (descs.length === 0 && notes.length === 0) continue;

        html += `<div class="param-group-title">${escapeHtml(gLabel)}</div><div class="setting-card model-setting-card">`;
        notes.forEach(u => {
            const noteText = u.noteKey ? t(u.noteKey, {}, u.note || '') : (u.note || '');
            html += `<div class="model-info-row">${INFO_ICON_SVG}<span>${escapeHtml(noteText)}</span></div>`;
        });
        descs.filter(d => !d.subgroup).forEach(d => html += renderParamControl(d, params));
        const subs = [...new Set(descs.filter(d => d.subgroup).map(d => d.subgroup))];
        subs.forEach(sub => {
            const subLabel = sub === 'safety' ? t('models.subgroupSafety', {}, 'Safety filters') : (sub.charAt(0).toUpperCase() + sub.slice(1));
            html += `<details class="model-subgroup"><summary><span>${escapeHtml(subLabel)}</span>${DISCLOSURE_CHEV_SVG}</summary><div class="model-subgroup-body">`;
            descs.filter(d => d.subgroup === sub).forEach(d => html += renderParamControl(d, params));
            html += `</div></details>`;
        });
        html += `</div>`;
    }
    html += renderPricingRatesSection(provider, modelId);
    panel.innerHTML = html;

    document.getElementById('modelDetailBack').addEventListener('click', () => navigate({ type: 'models' }));
    const useBtn = document.getElementById('modelDetailUse');
    if (useBtn) useBtn.addEventListener('click', () => { selectModel(modelId, provider); renderModelsView(); });
    const useImgBtn = document.getElementById('modelDetailUseImage');
    if (useImgBtn) {
        useImgBtn.addEventListener('click', () => {
            setImageModel(isImgRole ? null : { provider, model: modelId });
            renderModelDetail(provider, modelId);
        });
    }
    const resetBtn = document.getElementById('modelDetailReset');
    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            const fresh = getDefaultModelConfig().modelParams;
            Object.keys(params).forEach(k => delete params[k]);
            Object.assign(params, JSON.parse(JSON.stringify(fresh)));
            autoSaveSettings();
            renderModelDetail(provider, modelId);
            showToast(t('models.resetDefaultsToast', {}, 'Model settings reset to defaults'), { type: 'info' });
        });
    }
    wireParamControls(panel, provider, modelId, params, isActive);
    wirePricingControls(panel, provider, modelId);
    wireHintTooltips(panel);
    setupTextareaResizers(); // the prefill field's handle is freshly rendered
}

/**
 * Attach change handlers to a detail view's controls. Every edit writes through
 * the descriptor path into the params bag, then persists (debounced via
 * autoSaveSettings, which mirrors the active layer to its profile). Controls
 * that can change what's visible/enabled (selects, segmented pills, toggles,
 * enable switches, tags, token presets) re-render the view; value-only controls
 * (range/number/textarea) update live.
 */
export function wireParamControls(panel, provider, modelId, params, isActive) {
    const commit = () => autoSaveSettings();
    const rerender = () => renderModelDetail(provider, modelId);

    panel.querySelectorAll('input[type=range][data-path]').forEach(inp =>
        inp.addEventListener('input', () => {
            setParamByPath(params, inp.dataset.path, parseFloat(inp.value));
            const disp = panel.querySelector(`.param-val[data-valfor="${inp.dataset.path}"]`);
            if (disp) disp.textContent = fmtParamValue(parseFloat(inp.value), descByPath(provider, inp.dataset.path));
            commit();
        }));
    panel.querySelectorAll('input[type=number][data-path]').forEach(inp =>
        inp.addEventListener('input', () => {
            const n = parseFloat(inp.value);
            if (!Number.isFinite(n)) return;
            setParamByPath(params, inp.dataset.path, n);
            // Keep quick-preset chip active states in sync if present
            panel.querySelectorAll(`[data-preset-path="${inp.dataset.path}"]`).forEach(chip => {
                chip.classList.toggle('active', Number(chip.dataset.presetVal) === n);
            });
            commit();
        }));
    panel.querySelectorAll('[data-step-path]').forEach(btn =>
        btn.addEventListener('click', () => {
            const path = btn.dataset.stepPath;
            const delta = Number(btn.dataset.stepDelta);
            const desc = descByPath(provider, path) || {};
            const cur = Number(getParamByPath(params, path) ?? desc.default ?? 0);
            let next = cur + delta;
            if (desc.min !== undefined) next = Math.max(desc.min, next);
            if (desc.max !== undefined) next = Math.min(desc.max, next);
            setParamByPath(params, path, next);
            commit(); rerender();
        }));
    panel.querySelectorAll('[data-preset-path]').forEach(chip =>
        chip.addEventListener('click', () => {
            setParamByPath(params, chip.dataset.presetPath, Number(chip.dataset.presetVal));
            commit(); rerender();
        }));
    panel.querySelectorAll('[data-seg-path]').forEach(btn =>
        btn.addEventListener('click', () => {
            setParamByPath(params, btn.dataset.segPath, btn.dataset.segVal);
            commit(); rerender();
        }));
    panel.querySelectorAll('input[type=checkbox][data-path]').forEach(inp =>
        inp.addEventListener('change', () => {
            setParamByPath(params, inp.dataset.path, inp.checked);
            commit(); rerender();
        }));
    panel.querySelectorAll('.param-enable[data-enable]').forEach(inp =>
        inp.addEventListener('change', () => {
            setParamByPath(params, inp.dataset.enable, inp.checked);
            commit(); rerender();
        }));
    panel.querySelectorAll('select[data-path]').forEach(sel =>
        sel.addEventListener('change', () => {
            setParamByPath(params, sel.dataset.path, sel.value);
            commit(); rerender();
        }));
    panel.querySelectorAll('textarea[data-path]').forEach(ta =>
        ta.addEventListener('input', () => {
            setParamByPath(params, ta.dataset.path, ta.value);
            commit();
        }));
    panel.querySelectorAll('.param-tag-input[data-tagsinput]').forEach(inp =>
        inp.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || !inp.value.trim()) return;
            e.preventDefault();
            const path = inp.dataset.tagsinput;
            const arr = [...(getParamByPath(params, path) || [])];
            if (!arr.includes(inp.value.trim())) arr.push(inp.value.trim());
            setParamByPath(params, path, arr);
            commit(); rerender();
        }));
    panel.querySelectorAll('.param-tags .param-tag').forEach(tag =>
        tag.addEventListener('click', () => {
            const path = tag.closest('[data-tagsfor]').dataset.tagsfor;
            const arr = [...(getParamByPath(params, path) || [])];
            arr.splice(parseInt(tag.dataset.tagindex, 10), 1);
            setParamByPath(params, path, arr);
            commit(); rerender();
        }));
}

/**
 * Models view dispatcher: the catalog (chips + cards) or a single model's detail
 * view, chosen by state.ui.mainView.detail.
 */
export function renderModelsView() {
    const catPanel = document.getElementById('modelsCatalogPanel');
    const detPanel = document.getElementById('modelDetailPanel');
    if (!catPanel || !detPanel) return;
    const detail = (state.ui.mainView || {}).detail;
    if (detail) {
        catPanel.hidden = true;
        detPanel.hidden = false;
        renderModelDetail(detail.provider, detail.model);
    } else {
        detPanel.hidden = true;
        catPanel.hidden = false;
        renderModelsCatalog();
    }
}

/**
 * Remove a custom model from its provider's catalog.
 * @param {string} id - The model ID to remove
 * @param {string} provider - The provider that owns it (the catalog card knows it)
 */
export function removeCustomModel(id, provider) {
    const modelConfig = getActiveModelConfig();
    const providerModels = state.settings.customModels[provider];
    if (!providerModels) return;
    const index = providerModels.findIndex(m => m.id === id);
    if (index === -1) return;

    providerModels.splice(index, 1);

    // Clear the Dedicated Image Model role if the removed model held it (MM-05).
    if (isImageModel(provider, id)) {
        state.settings.imageModel = null;
    }

    // Clear stale fixed-persona pins pointing at the deleted model while
    // preserving sibling capability/preset keys on `modelConfig` (DF-01).
    let clearedPin = false;
    for (const p of Object.values(state.personas || {})) {
        if (p?.modelConfig?.mode === 'fixed' && p.modelConfig.provider === provider && p.modelConfig.model === id) {
            p.modelConfig = { ...p.modelConfig, mode: 'fixed', provider: null, model: null };
            p.updatedAt = Date.now();
            clearedPin = true;
        }
    }

    // If the removed model was the layer's selected one, fall back to another
    // chat-capable model in the same provider, else another provider's first chat
    // model, else unset (DF-01, MM-01). Never fall back to a pure image model.
    if (modelConfig.provider === provider && modelConfig.model === id) {
        const remainingChat = providerModels.filter(m => !isPureImageModel(provider, m.id));
        if (remainingChat.length > 0) {
            modelConfig.model = remainingChat[0].id;
        } else {
            let fallbackProvider = null;
            let fallbackModel = null;
            for (const [p, list] of Object.entries(state.settings.customModels)) {
                const firstChat = Array.isArray(list) ? list.find(m => !isPureImageModel(p, m.id)) : null;
                if (firstChat) {
                    fallbackProvider = p;
                    fallbackModel = firstChat.id;
                    break;
                }
            }
            modelConfig.provider = fallbackProvider;
            modelConfig.model = fallbackModel;
        }
        loadModelProfileIntoLayer();
        persistSettings();
        setModelIndicator(getModelDisplayName(modelConfig.model));
        updateSendButtonState();
    } else if (clearedPin) {
        persistSettings();
    } else {
        saveCustomModels();
    }
}

/**
 * Save custom models to storage
 */
/**
 * Persist customModels via /api/settings (it lives under settings server-side).
 * Fire-and-forget.
 */
export function saveCustomModels() {
    API.settings.update({ customModels: state.settings.customModels }).catch(err => {
        console.error('Failed to persist custom models:', err);
    });
}

/**
 * The provider the add-model modal is currently working on. Set from the modal's
 * chip row; every operation in the modal (fetch, manual add) is scoped to it.
 * Before Slice 7 the modal silently used the *active model's* provider, which
 * made adding a model for any other provider unreachable.
 */
export let modelModalProvider = null;
let modelModalTab = 'browse';
let modelModalQuery = '';
let modelModalHideSnapshots = true;
const fetchedModelsCache = Object.create(null);

/** Switch between 'browse' (API list) and 'manual' (custom ID) tabs in #modelModal. */
function setModelModalTab(tab) {
    modelModalTab = tab === 'manual' ? 'manual' : 'browse';
    const isBrowse = modelModalTab === 'browse';
    if (elements.modelModalTabBrowse) {
        elements.modelModalTabBrowse.classList.toggle('active', isBrowse);
        elements.modelModalTabBrowse.setAttribute('aria-selected', String(isBrowse));
    }
    if (elements.modelModalTabManual) {
        elements.modelModalTabManual.classList.toggle('active', !isBrowse);
        elements.modelModalTabManual.setAttribute('aria-selected', String(!isBrowse));
    }
    if (elements.modelModalBrowsePane) elements.modelModalBrowsePane.hidden = !isBrowse;
    if (elements.modelModalManualPane) elements.modelModalManualPane.hidden = isBrowse;
    renderFetchSection();
}

/**
 * Provider chips inside the add-model modal — single-select, unlike the
 * catalog's multi-select filter chips (hence `.single` + role=radio).
 * `status: 'soon'` providers are shown but not selectable.
 */
export function renderModelModalProviders() {
    const row = elements.modelModalProviders;
    if (!row) return;

    let html = '';
    for (const [id, meta] of Object.entries(PROVIDERS)) {
        const soon = meta.status === 'soon';
        const hasKey = !!state.apiKeyStatus[id]?.hasKey;
        const active = id === modelModalProvider;
        const keyTitle = escapeHtml(hasKey ? t('models.apiKeySavedTitle', {}, 'API key saved') : t('models.noApiKeyTitle', {}, 'No API key'));
        const trailing = soon
            ? `<span class="chip-soon">${escapeHtml(t('models.soonBadge', {}, 'soon'))}</span>`
            : `<span class="chip-dot${hasKey ? ' has-key' : ''}" title="${keyTitle}"></span>`;
        html += `<button class="provider-chip${active ? ' active' : ''}${soon ? ' soon' : ''}" data-modal-provider="${id}"
                type="button" role="radio" aria-checked="${active}"${soon ? ' disabled' : ''}>
                ${providerIconHtml(id)}<span class="chip-label">${escapeHtml(meta.label)}</span>${trailing}
            </button>`;
    }
    row.innerHTML = html;

    row.querySelectorAll('[data-modal-provider]').forEach(btn =>
        btn.addEventListener('click', () => selectModalProvider(btn.dataset.modalProvider)));

    renderFetchSection();
}

/** Clear the visible browse list/toolbar (e.g. while switching providers or without a key). */
function clearAvailableModelsUI() {
    if (elements.availableModelsToolbar) elements.availableModelsToolbar.hidden = true;
    if (elements.availableModelsMeta) elements.availableModelsMeta.hidden = true;
    if (elements.availableModelsGrid) {
        elements.availableModelsGrid.style.display = 'none';
        elements.availableModelsGrid.innerHTML = '';
    }
}

/**
 * Switch the modal to another provider: reset search, show cached list if
 * present or auto-fetch when the provider has a saved API key.
 * @param {string} provider
 */
export function selectModalProvider(provider) {
    if (!PROVIDERS[provider] || provider === modelModalProvider) return;
    modelModalProvider = provider;
    modelModalQuery = '';
    if (elements.availableModelsSearch) elements.availableModelsSearch.value = '';
    clearAvailableModelsUI();
    renderModelModalProviders();
    loadOrFetchModalProvider(provider);
}

/** Render cached models for `provider` or kick off a fetch when keyed. */
function loadOrFetchModalProvider(provider) {
    if (!state.apiKeyStatus[provider]?.hasKey) {
        clearAvailableModelsUI();
        return;
    }
    if (Array.isArray(fetchedModelsCache[provider])) {
        renderAvailableModelsGrid(fetchedModelsCache[provider], provider);
    } else {
        handleFetchModels();
    }
}

/**
 * Update the top-right action slot (Refresh vs Add key) and quiet help note.
 */
export function renderFetchSection() {
    const provider = modelModalProvider;
    const meta = PROVIDERS[provider];
    if (!meta) return;
    const hasKey = !!state.apiKeyStatus[provider]?.hasKey;
    const isBrowse = modelModalTab === 'browse';
    const hasCached = Array.isArray(fetchedModelsCache[provider]);

    elements.fetchModelsBtn.hidden = !hasKey || !isBrowse;
    elements.fetchModelsBtn.disabled = !hasKey;
    const fetchLabel = elements.fetchModelsBtn.querySelector('.ui-btn-label');
    if (fetchLabel) fetchLabel.textContent = hasCached ? t('models.refresh', {}, '↻ Refresh') : t('models.fetchModelsBtn', {}, 'Fetch models');

    elements.modalKeyBtn.hidden = hasKey;
    const addKeyLabel = t('models.providerAddKeyLabel', { provider: meta.label }, `Add ${meta.label} API key`);
    const keyLabel = elements.modalKeyBtn.querySelector('.ui-btn-label');
    if (keyLabel) keyLabel.textContent = addKeyLabel;
    else elements.modalKeyBtn.textContent = addKeyLabel;

    if (!hasKey) {
        renderInlineTemplate(
            elements.fetchModelsHelp,
            t(
                'models.providerKeyPrompt',
                { provider: meta.label },
                `No ${meta.label} API key saved. Add a key above to browse ${meta.label}'s models — or switch to {manualTab}.`,
            ),
            {
                manualTab: () => {
                    const s = document.createElement('strong');
                    s.textContent = t('models.tabManual', {}, 'Add manually');
                    return s;
                },
            },
        );
    } else if (hasCached) {
        elements.fetchModelsHelp.textContent = '';
    } else {
        elements.fetchModelsHelp.textContent = t('models.loadingProviderModels', { provider: meta.label }, `Loading ${meta.label} models…`);
    }
}

/**
 * Re-render the add-model modal after an API key changed elsewhere (the key
 * popover writes through saveProviderKey/clearStoredApiKey). No-op when closed.
 */
export function refreshAddModelModal() {
    // Drop cached lists whenever a key changes so a newly saved or swapped key fetches fresh.
    for (const k of Object.keys(fetchedModelsCache)) delete fetchedModelsCache[k];
    if (!elements.modelModal?.classList.contains('visible')) return;
    renderModelModalProviders();
    loadOrFetchModalProvider(modelModalProvider);
}

/**
 * Open the add-model modal.
 * @param {string} [provider] - Preselect this provider (a catalog group's
 *   "+ Add"); defaults to the active model's provider.
 */
export function openModelModal(provider) {
    const preferred = PROVIDERS[provider] && PROVIDERS[provider].status !== 'soon'
        ? provider
        : getActiveModelConfig().provider;
    modelModalProvider = PROVIDERS[preferred] ? preferred : Object.keys(PROVIDERS)[0];
    modelModalQuery = '';
    modelModalHideSnapshots = true;
    if (elements.availableModelsSearch) elements.availableModelsSearch.value = '';
    elements.newModelId.value = '';
    elements.newModelName.value = '';

    clearAvailableModelsUI();
    setModelModalTab('browse');
    renderModelModalProviders();
    elements.modelModal.classList.add('visible');
    activateModalFocus(elements.modelModal, {
        onClose: closeModelModal,
        initialFocus: elements.closeModelModal,
    });
    loadOrFetchModalProvider(modelModalProvider);
}

export function selectModel(modelId, provider) {
    const layer = getActiveModelConfig();
    const resolvedProvider = provider || layer.provider;
    if (!resolvedProvider || !modelId) return;
    if (!applyModelToLayer(resolvedProvider, modelId)) return;
    persistSettings();
    updateUI();
}

/**
 * Provider chips above the Models catalog (Layout B, Models tab redesign): an
 * "All" chip plus one per provider. The chips are the writer for the "daily
 * drivers" filter (state.settings.catalogProviders) — multi-select, "All" =
 * show every provider. A status dot shows API-key presence; 'soon' providers
 * render disabled. See docs/design/MODELS_TAB_REDESIGN.md.
 */
export function renderProviderChips() {
    const row = document.getElementById('providerChips');
    if (!row) return;
    const selected = state.settings.catalogProviders;
    const isAll = !Array.isArray(selected) || selected.length === 0;

    let html = `<button class="provider-chip${isAll ? ' active' : ''}" data-chip="all" type="button">${escapeHtml(t('models.filterAll', {}, 'All'))}</button>`;
    for (const [id, meta] of Object.entries(PROVIDERS)) {
        const soon = meta.status === 'soon';
        const hasKey = !!state.apiKeyStatus[id]?.hasKey;
        const active = !isAll && selected.includes(id);
        const keyTitle = escapeHtml(hasKey ? t('models.apiKeySavedTitle', {}, 'API key saved') : t('models.noApiKeyTitle', {}, 'No API key'));
        const trailing = soon
            ? `<span class="chip-soon">${escapeHtml(t('models.soonBadge', {}, 'soon'))}</span>`
            : `<span class="chip-dot${hasKey ? ' has-key' : ''}" title="${keyTitle}"></span>`;
        html += `<button class="provider-chip${active ? ' active' : ''}${soon ? ' soon' : ''}" data-chip="${id}" type="button"${soon ? ' disabled' : ''}>
                ${providerIconHtml(id)}<span class="chip-label">${escapeHtml(meta.label)}</span>${trailing}
            </button>`;
    }
    row.innerHTML = html;

    row.querySelectorAll('[data-chip]').forEach(btn =>
        btn.addEventListener('click', () => toggleProviderChip(btn.dataset.chip)));
}

/**
 * Toggle a provider chip, persist, and re-render. "All" clears the filter to
 * null (show every provider). From "All", picking a provider narrows to just
 * it; within a subset, a provider is added or removed. Emptying the subset
 * falls back to "All" (saveCatalogProviders normalises []→null).
 * @param {string} chip - a provider id, or 'all'
 */
export function toggleProviderChip(chip) {
    const current = Array.isArray(state.settings.catalogProviders)
        ? [...state.settings.catalogProviders]
        : null;
    let next;
    if (chip === 'all') {
        next = null;
    } else if (current === null) {
        next = [chip];
    } else if (current.includes(chip)) {
        next = current.filter(p => p !== chip);
    } else {
        next = [...current, chip];
    }
    saveCatalogProviders(next); // updates state + debounced persist ([]→null)
    renderModelsCatalog();      // re-renders chips (below) + the filtered catalog
}

/**
 * Models & Providers catalog (WR-13): every added model, grouped by provider,
 * with the provider's API-key status in the group header. Clicking a card
 * makes that model the active layer's (provider switches along); the ⋯ menu
 * removes the model from the catalog. Filtered by the provider chips
 * (state.settings.catalogProviders); null/empty = show all.
 */
/**
 * The two roles a model can hold, named ONCE.
 *
 * This app called the same thing three different names — "Active" on a catalog
 * card, "Primary" in the switcher and the roles panel, "primary" in code — so
 * the two roles did not read as a pair. They are MAIN and AUX now: same length,
 * same shape, obviously two of a kind. "Main" over "Primary" because it is
 * shorter and plainer, and over "Active" because "active" describes a state
 * while its partner names a job.
 *
 * Anything that labels a role reads from here.
 */
export const ROLES = {
    main: {
        labelKey: 'models.roleMainLabel',
        hintKey: 'models.roleMainHint',
        get label() { return t('models.roleMainLabel', {}, 'Main'); },
        get hint() { return t('models.roleMainHint', {}, 'The model that answers you in chat.'); },
    },
    aux: {
        labelKey: 'models.roleAuxLabel',
        hintKey: 'models.roleAuxHint',
        get label() { return t('models.roleAuxLabel', {}, 'Aux'); },
        get hint() {
            return t(
                'models.roleAuxHint',
                {},
                'A second, usually cheaper model for small background jobs like naming new chats or picking avatar expressions. '
                    + 'Its usage is billed to your key and shown in that chat\'s token breakdown.',
            );
        },
    },
    image: {
        labelKey: 'models.roleImageLabel',
        hintKey: 'models.roleImageHint',
        get label() { return t('models.roleImageLabel', {}, 'Image'); },
        get hint() { return t('models.roleImageHint', {}, 'The dedicated model used whenever a persona generates an image.'); },
    },
};

function roleBadgeToggletipHTML(role, idPrefix) {
    const tipId = `${idPrefix}-${role}`;
    const label = ROLES[role].label;
    const aria = escapeHtml(t('models.aboutRoleAria', { role: label }, `About ${label} model`));
    return `<button type="button" class="role-badge ${role}" interestfor="${tipId}" popovertarget="${tipId}" popovertargetaction="show" aria-label="${aria}">${escapeHtml(label)}</button>`
        + `<div class="hint-tooltip" id="${tipId}" popover="hint">${escapeHtml(ROLES[role].hint)}</div>`;
}

/**
 * The role markers for a catalog entry: none, one, or multiple (Main/Aux/Image).
 * One helper so every place that shows them stays in sync.
 * @param {boolean} isMain
 * @param {boolean} isAux
 * @param {{ interactive?: boolean, idPrefix?: string, isImage?: boolean }} [opts]
 */
export function roleBadgesHTML(isMain, isAux, opts = {}) {
    const badge = (role) => opts.interactive
        ? roleBadgeToggletipHTML(role, opts.idPrefix || 'roleTip')
        : `<span class="role-badge ${role}">${escapeHtml(ROLES[role].label)}</span>`;
    return (isMain ? badge('main') : '') + (isAux ? badge('aux') : '') + (opts.isImage ? badge('image') : '');
}

function renderModelRoles() {
    const host = document.getElementById('modelRoles');
    if (!host) return;

    const layer = getActiveModelConfig();
    const nameOf = (provider, id) => {
        if (!id) return null;
        const found = (state.settings.customModels[provider] || []).find(m => m.id === id);
        return found ? found.name : id;   // a model removed from the catalog still shows its id
    };

    const aux = state.settings.auxModel;
    const img = state.settings.imageModel;
    const rows = [
        { role: 'main', value: nameOf(layer.provider, layer.model) },
        { role: 'aux', value: aux ? nameOf(aux.provider, aux.model) : null },
        { role: 'image', value: img ? nameOf(img.provider, img.model) : null },
    ];

    const noneLabel = escapeHtml(t('models.roleNone', {}, 'None'));

    // The panel's markers ARE the card badges — same component, same colours —
    // so the thing you read here and the thing you see on a card are visibly
    // the same label rather than two greys that happen to share a word.
    host.innerHTML = rows.map(r => `
        <div class="model-role">
            ${roleBadgeToggletipHTML(r.role, 'modelRoleTip')}
            <span class="model-role-value${r.value ? '' : ' none'}">${r.value ? escapeHtml(r.value) : noneLabel}</span>
        </div>`).join('')
        + `<p class="model-role-how">${escapeHtml(t('models.roleHelpNote', {}, "Set any role from a model's ⋯ menu — here or in the model switcher."))}</p>`;
    wireHintTooltips(host);
}

export function renderModelsCatalog() {
    const c = document.getElementById('modelsCatalog');
    if (!c) return;
    const activeCard = c.contains(document.activeElement)
        ? document.activeElement.closest('[data-model-select]')
        : null;
    const prevSelected = activeCard
        ? { id: activeCard.dataset.modelSelect, provider: activeCard.dataset.provider }
        : null;
    renderProviderChips(); // chips + catalog always render together, stay in sync
    renderModelRoles();    // and so does the roles panel — both read the same state
    const layer = getActiveModelConfig();
    const selected = state.settings.catalogProviders;
    const showAll = !Array.isArray(selected) || selected.length === 0;

    const addShortLabel = escapeHtml(t('models.addShortBtn', {}, '+ Add'));
    const imageOnlyBadge = escapeHtml(t('models.imageOnlyBadge', {}, 'Image only'));
    const imageOutputBadge = escapeHtml(t('models.capImageOutput', {}, 'Image output'));
    const optionsTitle = escapeHtml(t('models.modelOptionsTitle', {}, 'Model options'));

    let html = '';
    for (const [provider, { label }] of Object.entries(PROVIDERS)) {
        if (!showAll && !selected.includes(provider)) continue;
        const models = state.settings.customModels[provider] || [];
        const hasKey = !!state.apiKeyStatus[provider]?.hasKey;
        const soon = PROVIDERS[provider].status === 'soon';
        const keyBtnLabel = escapeHtml(hasKey ? t('models.manageKeyBtn', {}, 'Manage key') : t('models.addKeyBtn', {}, 'Add key'));
        const keyBadgeLabel = escapeHtml(hasKey ? t('models.apiKeySavedTitle', {}, 'API key saved') : t('models.noApiKeyTitle', {}, 'No API key'));
        const keyBtn = soon ? '' :
            `<button class="group-key-btn" data-key-provider="${provider}" type="button">${keyBtnLabel}</button>`;
        // Per-group add (Slice 7): opens the modal already pointed at this
        // provider, so "how do I add a Google model?" is answered in place.
        const addBtn = soon ? '' :
            `<button class="group-key-btn" data-add-provider="${provider}" type="button">${addShortLabel}</button>`;
        html += `
            <div class="model-group-head">
                <span class="model-group-name">${providerIconHtml(provider)}${label}</span>
                <span class="model-group-right">
                    <span class="model-key-badge${hasKey ? ' has-key' : ''}">${keyBadgeLabel}</span>
                    ${keyBtn}
                    ${addBtn}
                </span>
            </div>`;
        if (models.length === 0) {
            html += `<p class="empty-state small">${escapeHtml(t('models.noProviderModelsAdded', { provider: label }, `No ${label} models added.`))}</p>`;
            continue;
        }
        models.forEach(m => {
            const pureImage = isPureImageModel(provider, m.id);
            const active = !pureImage && provider === layer.provider && m.id === layer.model;
            // A model can hold Main, Aux, and/or Image roles simultaneously.
            const aux = !pureImage && isAuxModel(provider, m.id);
            const imgRole = isImageModel(provider, m.id);
            const kindBadge = pureImage
                ? `<span class="role-badge image-only">${imageOnlyBadge}</span>`
                : (isNativeImageChatModel(provider, m.id) ? `<span class="role-badge image-output">${imageOutputBadge}</span>` : '');
            const badges = roleBadgesHTML(active, aux, { isImage: imgRole }) + kindBadge;
            html += `
                <div class="model-card${active ? ' active' : ''}">
                    <div class="model-card-open" data-model-select="${escapeHtml(m.id)}" data-provider="${provider}" data-pure-image="${pureImage ? '1' : ''}" role="button" tabindex="0">
                        <div class="model-card-info">
                            <span class="model-card-name">${escapeHtml(m.name)}${badges}</span>
                            <span class="model-card-sub">${escapeHtml(m.id)}</span>
                            ${renderCapabilitiesStrip(provider, m.id, { compact: true })}
                        </div>
                    </div>
                    ${renderModelRateTagHTML(provider, m.id)}
                    <button type="button" class="project-menu-btn model-card-menu" data-model-menu="${escapeHtml(m.id)}" data-provider="${provider}" title="${optionsTitle}" aria-label="${optionsTitle}">⋯</button>
                </div>`;
        });
    }
    c.innerHTML = html;

    c.querySelectorAll('[data-model-select]').forEach(el => {
        const activate = () => {
            if (el.dataset.pureImage === '1') {
                navigate({ type: 'models', detail: { provider: el.dataset.provider, model: el.dataset.modelSelect } });
                return;
            }
            selectModel(el.dataset.modelSelect, el.dataset.provider);
            renderModelsCatalog(); // refresh the Active badge
        };
        el.addEventListener('click', activate);
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activate();
            }
        });
    });
    c.querySelectorAll('[data-model-menu]').forEach(btn =>
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showModelCardMenu(btn, btn.dataset.modelMenu, btn.dataset.provider);
        }));
    c.querySelectorAll('[data-key-provider]').forEach(btn =>
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showProviderKeyPopover(btn, btn.dataset.keyProvider);
        }));
    c.querySelectorAll('[data-add-provider]').forEach(btn =>
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openModelModal(btn.dataset.addProvider);
        }));

    if (prevSelected) {
        const nextCard = [...c.querySelectorAll('[data-model-select]')].find(
            el => el.dataset.modelSelect === prevSelected.id && el.dataset.provider === prevSelected.provider
        );
        if (nextCard) nextCard.focus({ preventScroll: true });
    }
}

/**
 * Provider API-key editor popover (Models tab redesign, Slice 4). Anchored to a
 * provider's "Manage key"/"Add key" button on its catalog group header. The key
 * is provider-owned — one per provider, shared by all its models. The stored key
 * is never echoed back: the field starts empty (placeholder notes a saved key),
 * Save PUTs a new value, Clear deletes.
 * @param {HTMLElement} anchorEl
 * @param {string} provider
 */
export function showProviderKeyPopover(anchorEl, provider) {
    const existing = document.querySelector('.context-menu, .key-popover');
    if (existing) existing.remove();
    const meta = PROVIDERS[provider];
    if (!meta) return;
    const hasKey = !!state.apiKeyStatus[provider]?.hasKey;

    const pop = document.createElement('div');
    pop.className = 'key-popover';
    const placeholder = hasKey
        ? t('models.keySavedPlaceholder', {}, 'Key saved — paste to replace')
        : (meta.keyPlaceholder || t('models.keyDefaultPlaceholder', {}, 'API key'));
    pop.innerHTML = `
        <div class="key-popover-title">${escapeHtml(t('models.providerKeyTitle', { provider: meta.label }, `${meta.label} API key`))}</div>
        <div class="key-popover-field">
            <input type="password" class="key-popover-input" autocomplete="off" spellcheck="false"
                placeholder="${escapeHtml(placeholder)}">
            <button class="key-popover-eye" type="button">${escapeHtml(t('models.showSecretBtn', {}, 'Show'))}</button>
        </div>
        <p class="key-popover-help">${escapeHtml(t('models.keyStoredNote', { provider: meta.label }, `Stored encrypted on the server. Shared by all ${meta.label} models.`))}</p>
        <div class="key-popover-actions">
            ${hasKey ? `<button class="key-popover-clear" type="button">${escapeHtml(t('models.clearBtn', {}, 'Clear'))}</button>` : ''}
            <button class="key-popover-save" type="button">${escapeHtml(t('common.save', {}, 'Save'))}</button>
        </div>`;
    positionPopover(pop, anchorEl, 'right');

    const input = pop.querySelector('.key-popover-input');
    const save = () => {
        const value = input.value.trim();
        pop.remove();
        if (value) saveProviderKey(provider, value);
    };
    pop.querySelector('.key-popover-eye').addEventListener('click', (e) => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        e.target.textContent = showing ? t('models.showSecretBtn', {}, 'Show') : t('models.hideSecretBtn', {}, 'Hide');
        input.focus();
    });
    pop.querySelector('.key-popover-save').addEventListener('click', save);
    const clearBtn = pop.querySelector('.key-popover-clear');
    if (clearBtn) clearBtn.addEventListener('click', () => { pop.remove(); clearStoredApiKey(provider); });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
    });

    attachPopoverOutsideClose(pop, anchorEl);
    input.focus();
}

/** Per-card ⋯ menu on the Models section: Remove from catalog. */
/**
 * Is this catalog entry the account's aux model? (AX-01)
 * @param {string} provider
 * @param {string} modelId
 */
export function isAuxModel(provider, modelId) {
    const aux = state.settings.auxModel;
    return !!aux && aux.provider === provider && aux.model === modelId;
}

/**
 * Designate (or clear) the aux model — the cheap delegate the app uses for
 * background work like naming a chat.
 *
 * It is deliberately a SEPARATE slot from the active model rather than a
 * "cheap mode" of it: the whole point is to let the two differ, so a user can
 * run Opus in the chat and Haiku for the small stuff — or, if they want, pay
 * Opus prices for chat titles. Clearing it is a first-class choice, not a
 * broken state: every consumer must work without one.
 *
 * @param {{provider: string, model: string}|null} aux
 */
export function setAuxModel(aux) {
    state.settings.auxModel = aux;
    API.settings.update({ auxModel: aux }).catch(err => {
        console.error('Failed to persist the aux model:', err);
    });
    // Settings states which naming path is in use; that answer just changed.
    updateSettingsUI();
}

/** Is this catalog entry the account's Dedicated Image Model? (MM-05) */
export function isImageModel(provider, modelId) {
    const img = state.settings.imageModel;
    return !!img && img.provider === provider && img.model === modelId;
}

/**
 * Designate (or clear) the Dedicated Image Model used by `generate_image` (MM-05).
 * @param {{provider: string, model: string}|null} img
 */
export function setImageModel(img) {
    state.settings.imageModel = img;
    API.settings.update({ imageModel: img }).catch(err => {
        console.error('Failed to persist the image model:', err);
    });
    updateUI();
}

export function showModelCardMenu(anchorEl, modelId, provider) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const pureImage = isPureImageModel(provider, modelId);
    const canGenerateImage = isImageCapableModel(provider, modelId);
    const isAux = !pureImage && isAuxModel(provider, modelId);
    const isImg = canGenerateImage && isImageModel(provider, modelId);
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    const editLabel = pureImage ? t('models.viewDetails', {}, 'View details') : t('models.editSettings', {}, 'Edit settings');
    const auxLabel = isAux ? t('models.stopUsingAsAux', {}, 'Stop using as aux model') : t('models.useAsAux', {}, 'Use as aux model');
    const imgLabel = isImg ? t('models.stopUsingAsImage', {}, 'Stop using as image model') : t('models.useAsImage', {}, 'Use as image model');
    menu.innerHTML = `
        <button class="context-menu-item" data-action="edit">${escapeHtml(editLabel)}</button>
        ${pureImage ? '' : `<button class="context-menu-item" data-action="aux">${escapeHtml(auxLabel)}</button>`}
        ${canGenerateImage ? `<button class="context-menu-item" data-action="image">${escapeHtml(imgLabel)}</button>` : ''}
        <button class="context-menu-item danger" data-action="remove">${escapeHtml(t('models.removeBtn', {}, 'Remove'))}</button>`;
    positionPopover(menu, anchorEl, 'right');

    menu.querySelector('[data-action="edit"]').addEventListener('click', () => {
        menu.remove();
        navigate({ type: 'models', detail: { provider, model: modelId } });
    });
    const auxBtn = menu.querySelector('[data-action="aux"]');
    if (auxBtn) {
        auxBtn.addEventListener('click', () => {
            menu.remove();
            setAuxModel(isAux ? null : { provider, model: modelId });
            renderModelsCatalog();
        });
    }
    const imgBtn = menu.querySelector('[data-action="image"]');
    if (imgBtn) {
        imgBtn.addEventListener('click', () => {
            menu.remove();
            setImageModel(isImg ? null : { provider, model: modelId });
            renderModelsCatalog();
        });
    }
    menu.querySelector('[data-action="remove"]').addEventListener('click', () => {
        menu.remove();
        removeCustomModel(modelId, provider);
        renderModelsCatalog();
    });
    attachPopoverOutsideClose(menu, anchorEl);
}

// ===== The add-model modal's other half =====
//
// This modal was owned by TWO files. `openModelModal`, `renderModelModalProviders`,
// `selectModalProvider`, `renderFetchSection` and `refreshAddModelModal` were here;
// `fetchAvailableModels`, `renderAvailableModelsGrid`, `handleFetchModels`,
// `handleAddModelManually`, `addCustomModel`, `closeModelModal` and
// `refreshAfterModelChange` were in main.js, along with all of the modal's event
// listeners. Two files, one modal, and two similarly-named refresh functions
// (`refreshAddModelModal` here vs `refreshAfterModelChange` there) that a reader
// had to hold apart.
//
// Split ownership is how halves drift: the post-refactor review found that
// main.js's `renderAvailableModelsGrid` interpolated provider text into HTML with
// no escaping, while its sibling renderers in this file escape consistently. The
// bug lived exactly on the seam between the two halves.

/**
 * Fetch the available models from a provider's API. Not every provider offers a
 * list endpoint — the server throws VALIDATION_ERROR for one whose module has no
 * listModels(), which surfaces as a normal error toast.
 * @param {string} provider
 * @returns {Promise<Array>} Array of { id, display_name } objects
 */
export async function fetchAvailableModels(provider) {
    if (!state.apiKeyStatus[provider]?.hasKey) {
        throw new Error(t('models.keyRequiredToFetchError', {}, 'API key required to fetch models'));
    }

    // Server proxies the request using the user's stored key and returns the
    // provider's raw model list. Different providers have slightly different
    // shapes (Anthropic: { id, display_name }; Gemini: { id, name, ... }) —
    // normalize for the existing renderer.
    const list = await API.models.list(provider);
    return list.map(m => ({
        id: m.id,
        display_name: m.display_name || m.displayName || m.name || m.id,
    }));
}

/**
 * Add a custom model to a provider's catalog.
 * @param {string} id - The model ID
 * @param {string} name - The display name
 * @param {string} provider - The provider that owns the model
 * @returns {boolean} True if added, false if already exists
 */
export function addCustomModel(id, name, provider) {
    if (!id || !name || !provider) return false;

    const providerModels = state.settings.customModels[provider];
    if (!providerModels) return false;

    // Check if already exists
    const exists = providerModels.some(m => m.id === id);
    if (exists) return false;

    providerModels.push({ id, name });
    // DF-01: when no model is set yet, auto-activate the first chat model the user
    // adds so setup takes one step instead of two. Never auto-activate a pure image model (MM-01).
    if (!hasActiveModel() && !isPureImageModel(provider, id)) {
        applyModelToLayer(provider, id);
        persistSettings();
    } else {
        saveCustomModels();
    }
    return true;
}

/**
 * Refresh UI after the model catalog changes from the modal (add/remove): keep
 * the active model valid, then refresh the Models catalog, the model indicator,
 * and the send button. Replaces the old populateModelDropdown() refresh now that
 * the dropdown is gone (Slice 4).
 */
export function refreshAfterModelChange() {
    ensureActiveModelValid();
    renderModelsCatalog();
    setModelIndicator(getModelDisplayName(getActiveModelConfig().model));
    updateSendButtonState();
}

/** Whether a model id looks like a dated/versioned snapshot (e.g. -2025-08-07, -20251001, -preview-05-20, -001). */
function isDatedSnapshot(id) {
    const s = String(id || '');
    return /(?:-\d{4}-\d{2}-\d{2}|-\d{8}|-(?:preview|exp)-\d{2}-\d{2}|-\d{3})$/i.test(s);
}

/** Derive a clean family heading for sticky group headers in the Add Model modal (UIP-12, MM-01). */
function getModelFamily(id, provider) {
    const s = String(id || '').toLowerCase();
    if (provider === 'openai') {
        if (/^(?:gpt-image|dall-e)(?:-|$)/.test(s)) return { id: 'image_gen', label: t('models.familyImageGen', {}, 'Image generation') };
        const gpt = /^(?:chatgpt-)?gpt-(\d+)/.exec(s);
        if (gpt) return { id: `gpt:${gpt[1]}`, label: `GPT-${gpt[1]}` };
        if (/^o[134](?:-|$)/.test(s)) return { id: 'o-series', label: 'o-Series' };
        return { id: 'other', label: t('models.familyOther', {}, 'Other') };
    }
    if (provider === 'anthropic') {
        const m = /^claude-[a-z]+-(\d+)/.exec(s) || /^claude-(\d+)/.exec(s);
        if (m) return { id: `claude:${m[1]}`, label: `Claude ${m[1]}` };
        return { id: 'other', label: t('models.familyOther', {}, 'Other') };
    }
    if (provider === 'google') {
        if (/^imagen(?:-|$)/.test(s)) return { id: 'imagen', label: 'Imagen' };
        const m = /^gemini-(\d+(?:\.\d+)?)/.exec(s);
        if (m) {
            const major = m[1].split('.')[0];
            const label = Number(major) >= 3 ? `Gemini ${major}` : `Gemini ${m[1]}`;
            return { id: `gemini:${Number(major) >= 3 ? major : m[1]}`, label };
        }
        return { id: 'other', label: t('models.familyOther', {}, 'Other') };
    }
    return { id: 'models', label: t('models.familyModels', {}, 'Models') };
}

/** Sort family headings newest-generation first, image families next, 'Other' last. */
function familySortKey(familyId) {
    if (familyId === 'other' || familyId === 'models') return [99, 0, familyId];
    if (familyId === 'imagen' || familyId === 'image_gen') return [40, 0, familyId];
    if (familyId === 'o-series') return [2, 0, familyId];
    const ver = /(\d+(?:\.\d+)?)/.exec(familyId);
    if (ver) return [1, -parseFloat(ver[1]), familyId];
    return [50, 0, familyId];
}

function compareFamilies(aId, bId) {
    const ka = familySortKey(aId);
    const kb = familySortKey(bId);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2].localeCompare(kb[2], getLocale());
}

/**
 * Render available models in the Family-Grouped List after fetching from API (UIP-12).
 * @param {Array} models - Array of { id, display_name } from API
 * @param {string} provider - The provider they were fetched from
 */
export function renderAvailableModelsGrid(models, provider) {
    const grid = elements.availableModelsGrid;
    const providerModels = state.settings.customModels[provider] || [];
    grid.innerHTML = '';
    grid.style.display = 'block';

    const list = Array.isArray(models) ? models : [];
    const snapCount = list.filter(m => isDatedSnapshot(m.id)).length;
    const q = modelModalQuery.trim().toLowerCase();

    if (elements.availableModelsToolbar) {
        elements.availableModelsToolbar.hidden = list.length === 0;
    }
    if (elements.availableModelsSnapToggle) {
        elements.availableModelsSnapToggle.hidden = snapCount === 0;
        elements.availableModelsSnapToggle.classList.toggle('on', modelModalHideSnapshots);
        elements.availableModelsSnapToggle.setAttribute('aria-pressed', String(modelModalHideSnapshots));
        if (elements.availableModelsSnapLabel) {
            elements.availableModelsSnapLabel.textContent = modelModalHideSnapshots
                ? t('models.snapshotsHiddenCount', { count: formatLocaleNumber(snapCount) }, `Snapshots hidden (${snapCount})`)
                : t('models.showingSnapshots', {}, 'Showing snapshots');
        }
    }

    if (list.length === 0) {
        if (elements.availableModelsMeta) elements.availableModelsMeta.hidden = true;
        grid.innerHTML = `<div class="available-models-empty">${escapeHtml(t('models.noReturnedModels', {}, 'No models returned by this provider. Use the Add manually tab to enter a model ID.'))}</div>`;
        return;
    }

    const filtered = list.filter(m => {
        // Searching always searches across snapshots too so typing a date finds it.
        if (modelModalHideSnapshots && isDatedSnapshot(m.id) && !q) return false;
        if (!q) return true;
        return m.display_name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q);
    });

    if (elements.availableModelsMeta) {
        elements.availableModelsMeta.hidden = false;
        const shownText = tp(
            'models.showingOfModels',
            list.length,
            { shown: formatLocaleNumber(filtered.length), total: formatLocaleNumber(list.length) },
            { one: 'Showing {shown} of {total} model', other: 'Showing {shown} of {total} models' },
        );
        elements.availableModelsMeta.innerHTML = `<span>${escapeHtml(shownText)}</span><span>${escapeHtml(PROVIDERS[provider]?.label || provider)}</span>`;
    }

    if (filtered.length === 0) {
        grid.innerHTML = `<div class="available-models-empty">${escapeHtml(t('models.noSearchMatch', { query: modelModalQuery }, `No models match "${modelModalQuery}". Try clearing the filter or switch to Add manually.`))}</div>`;
        return;
    }

    // Group by family, sorted newest generation first with Other last
    const groups = new Map();
    for (const model of filtered) {
        const family = getModelFamily(model.id, provider);
        if (!groups.has(family.id)) groups.set(family.id, { id: family.id, label: family.label, items: [] });
        groups.get(family.id).items.push(model);
    }
    const sortedFamilies = [...groups.values()].sort((a, b) => compareFamilies(a.id, b.id));

    const imageOnlyBadge = escapeHtml(t('models.imageOnlyBadge', {}, 'Image only'));
    const imageOutputBadge = escapeHtml(t('models.capImageOutput', {}, 'Image output'));
    const addedCheckText = t('models.addedCheckBtn', {}, '✓ Added');
    const addShortText = t('models.addShortBtn', {}, '+ Add');

    const frag = document.createDocumentFragment();
    for (const family of sortedFamilies) {
        const items = family.items;
        const hdr = document.createElement('div');
        hdr.className = 'available-model-group-head';
        hdr.textContent = family.label;
        frag.appendChild(hdr);

        for (const model of items) {
            const alreadyAdded = providerModels.some(m => m.id === model.id);
            const pureImg = isPureImageModel(provider, model.id);
            const nativeImg = !pureImg && isNativeImageChatModel(provider, model.id);
            const kindTag = pureImg
                ? `<span class="role-badge image-only">${imageOnlyBadge}</span>`
                : (nativeImg ? `<span class="role-badge image-output">${imageOutputBadge}</span>` : '');
            const row = document.createElement('div');
            row.className = `available-model-row${alreadyAdded ? ' already-added' : ''}`;
            row.innerHTML = `
                <div class="available-model-copy">
                    <span class="available-model-name">${escapeHtml(model.display_name)}${kindTag}</span>
                    <span class="available-model-id">${escapeHtml(model.id)}</span>
                </div>
                <div class="available-model-actions">
                    ${renderModelRateTagHTML(provider, model.id)}
                    <button type="button" class="add-available-model-btn" data-model-id="${escapeHtml(model.id)}" data-model-name="${escapeHtml(model.display_name)}" ${alreadyAdded ? 'disabled' : ''}>
                        <span class="ui-btn-label">${escapeHtml(alreadyAdded ? addedCheckText : addShortText)}</span>
                    </button>
                </div>
            `;
            frag.appendChild(row);
        }
    }
    grid.appendChild(frag);

    grid.querySelectorAll('.add-available-model-btn:not([disabled])').forEach(btn => {
        btn.addEventListener('click', () => {
            const modelId = btn.dataset.modelId;
            const modelName = btn.dataset.modelName;
            if (addCustomModel(modelId, modelName, provider)) {
                refreshAfterModelChange();
                const lbl = btn.querySelector('.ui-btn-label');
                if (lbl) lbl.textContent = addedCheckText;
                else btn.textContent = addedCheckText;
                btn.disabled = true;
                btn.closest('.available-model-row')?.classList.add('already-added');
            }
        });
    });
}

/**
 * Close the model management modal
 */
export function closeModelModal() {
    elements.modelModal.classList.remove('visible');
    deactivateModalFocus(elements.modelModal);
}

/**
 * Handle fetch / refresh models button click
 */
export async function handleFetchModels() {
    const btn = elements.fetchModelsBtn;
    const lbl = btn?.querySelector('.ui-btn-label');
    const provider = modelModalProvider;
    const providerLabel = PROVIDERS[provider]?.label || provider;

    try {
        btn.disabled = true;
        if (lbl) lbl.textContent = t('models.fetchingBtn', {}, 'Fetching…');
        if (elements.fetchModelsHelp) {
            elements.fetchModelsHelp.textContent = t('models.loadingProviderModels', { provider: providerLabel }, `Loading ${providerLabel} models…`);
        }

        const models = await fetchAvailableModels(provider);
        fetchedModelsCache[provider] = models;
        if (provider !== modelModalProvider) return; // switched away mid-flight
        renderFetchSection();
        renderAvailableModelsGrid(models, provider);
    } catch (error) {
        console.error('Failed to fetch models:', error);
        if (provider === modelModalProvider && elements.fetchModelsHelp) {
            elements.fetchModelsHelp.textContent = t('models.couldntLoadModels', { provider: providerLabel }, `Couldn't load ${providerLabel} models. Check your key or use Add manually.`);
        }
        displayError(error, { action: t('errors.actions.fetchModels', { provider: providerLabel }, `fetch ${providerLabel} models`) });
    } finally {
        renderFetchSection();
    }
}

/**
 * Handle manual add model button click
 */
export function handleAddModelManually() {
    const id = elements.newModelId.value.trim();
    const name = elements.newModelName.value.trim();

    if (!id) {
        showToast(t('models.enterModelIdToast', {}, 'Enter a model ID.'), { type: 'warning' });
        return;
    }

    if (!name) {
        showToast(t('models.enterDisplayNameToast', {}, 'Enter a display name.'), { type: 'warning' });
        return;
    }

    const provider = modelModalProvider;
    const providerLabel = PROVIDERS[provider]?.label || provider;
    if (addCustomModel(id, name, provider)) {
        refreshAfterModelChange();
        elements.newModelId.value = '';
        elements.newModelName.value = '';
        showToast(t('models.addedToProviderToast', { name, provider: providerLabel }, `${name} added to ${providerLabel}`));

        // Refresh the Browse list in place if this provider was already fetched
        if (Array.isArray(fetchedModelsCache[provider])) {
            renderAvailableModelsGrid(fetchedModelsCache[provider], provider);
        }
    } else {
        showToast(t('models.alreadyInCatalogToast', {}, 'That model is already in your catalog.'), { type: 'warning' });
    }
}

/**
 * Top-bar model button popover (WR-11): configured models grouped by provider,
 * with the provider's brand mark and a "no key" badge where no API key is
 * stored (models stay pickable — sending surfaces the missing-key error).
 * Picking a model sets provider+model together while retaining the persona.
 *
 * Slice 8 scopes the list by the saved "daily drivers" subset
 * (state.settings.catalogProviders) so quick-switch offers the same short list
 * the catalog defaults to. Two guardrails keep a *view* preference from
 * becoming a restriction: the active model's provider is always listed even
 * when the subset excludes it, and "Show all providers" reopens the menu
 * unfiltered for that viewing only — it never writes catalogProviders.
 *
 * Moved here with the modal: its "Manage models…" item navigates to this view
 * and picking a model calls selectModel(), which is right here.
 *
 * @param {HTMLElement} anchorEl
 * @param {Object} [options]
 * @param {boolean} [options.showAll] - Ignore the subset for this opening only.
 */
/**
 * The per-row role menu inside the quick switcher: make this model the main
 * one, or set/clear it as the aux.
 *
 * Nested inside another popover, which needs two deliberate touches:
 *
 * - it does NOT clear existing `.context-menu` elements the way the top-level
 *   menus do, because the menu it is opening from is one of them;
 * - its clicks stopPropagation, so the parent's outside-click handler does not
 *   see them and close the switcher out from under it.
 *
 * Both menus close once an action is taken. Setting the aux gets a toast
 * because, unlike the main model, nothing in the chrome shows it afterwards.
 */
function showRoleMenu(anchorEl, provider, modelId, parentMenu, parentAnchor) {
    document.querySelectorAll('.role-submenu').forEach(el => el.remove());

    const layer = getActiveModelConfig();
    const isMain = provider === layer.provider && modelId === layer.model;
    const isAux = isAuxModel(provider, modelId);
    const name = (state.settings.customModels[provider] || []).find(m => m.id === modelId)?.name || modelId;

    const sub = document.createElement('div');
    sub.className = 'context-menu role-submenu';
    const mainLabel = isMain ? t('models.alreadyMainRole', {}, 'Already the main model') : t('models.useAsMainRole', {}, 'Use as main model');
    const auxLabel = isAux ? t('models.stopUsingAsAux', {}, 'Stop using as aux model') : t('models.useAsAux', {}, 'Use as aux model');
    sub.innerHTML = `
        <div class="context-menu-label">${escapeHtml(name)}</div>
        <button class="context-menu-item" data-action="main"${isMain ? ' disabled' : ''}>${escapeHtml(mainLabel)}</button>
        <button class="context-menu-item" data-action="aux">${escapeHtml(auxLabel)}</button>`;
    sub.addEventListener('click', (e) => e.stopPropagation());

    positionPopover(sub, anchorEl, 'right');

    const closeBoth = () => { sub.remove(); if (parentMenu) parentMenu.remove(); };

    sub.querySelector('[data-action="main"]').addEventListener('click', () => {
        if (isMain) return;
        closeBoth();
        selectModel(modelId, provider);
    });
    sub.querySelector('[data-action="aux"]').addEventListener('click', () => {
        closeBoth();
        setAuxModel(isAux ? null : { provider, model: modelId });
        renderModelsCatalog();   // no-ops unless the catalog is the open view
        showToast(isAux
            ? t('models.clearedAuxToast', { name }, `${name} is no longer your aux model.`)
            : t('models.setAuxToast', { name }, `${name} is now your aux model.`));
    });

    attachPopoverOutsideClose(sub, anchorEl);
    // Reopening the switcher from its own anchor would leave this orphaned.
    if (parentAnchor) parentAnchor.addEventListener('click', () => sub.remove(), { once: true });
}

export function showModelMenu(anchorEl, { showAll = false } = {}) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const modelConfig = getActiveModelConfig();
    const selected = state.settings.catalogProviders;
    const noFilter = showAll || !Array.isArray(selected) || selected.length === 0;

    // Providers worth listing at all: need at least one chat-capable model (MM-01).
    const stocked = Object.keys(PROVIDERS)
        .filter(p => (state.settings.customModels[p] || []).some(m => !isPureImageModel(p, m.id)));
    // Never hide the provider you're currently using.
    const visible = stocked.filter(p =>
        noFilter || selected.includes(p) || p === modelConfig.provider);
    const hiddenCount = stocked.length - visible.length;

    const menu = document.createElement('div');
    menu.className = 'context-menu context-menu-wide model-menu';
    const noKeyBadge = `<span class="model-menu-nokey">${escapeHtml(t('models.noKeyBadge', {}, 'no key'))}</span>`;
    const roleBtnTitle = escapeHtml(t('models.setRoleTitle', {}, "Set this model's role"));

    let groups = '';
    for (const provider of visible) {
        const { label } = PROVIDERS[provider];
        const hasKey = !!state.apiKeyStatus[provider]?.hasKey;
        const chatModels = (state.settings.customModels[provider] || [])
            .filter(m => !isPureImageModel(provider, m.id));
        if (chatModels.length === 0) continue;
        groups += `<div class="context-menu-label">
            ${providerIconHtml(provider)}<span class="model-menu-provider">${escapeHtml(label)}</span>
            ${hasKey ? '' : noKeyBadge}
        </div>`;
        for (const m of chatModels) {
            const active = provider === modelConfig.provider && m.id === modelConfig.model;
            const aux = isAuxModel(provider, m.id);
            // Role markers, and a ⋯ to change either without leaving the
            // switcher. The ⋯ is a SIBLING of the row button, never inside it —
            // a button nested in a button is invalid and the browser drops the
            // inner one.
            const marks = roleBadgesHTML(active, aux);
            groups += `<div class="model-menu-row">
                <button class="context-menu-item${active ? ' active' : ''}" data-model-id="${escapeHtml(m.id)}" data-provider="${provider}">
                    <span class="model-menu-name">${escapeHtml(m.name)}</span>${marks}
                </button>
                <button class="model-menu-rowmenu" data-role-menu="${escapeHtml(m.id)}" data-provider="${provider}" type="button" title="${roleBtnTitle}" aria-label="${roleBtnTitle}">⋯</button>
            </div>`;
        }
    }

    // The groups scroll; the footer stays put. .context-menu has no max-height of
    // its own, so without this the menu runs off-screen as providers accumulate.
    let html = visible.length > 0
        ? `<div class="model-menu-scroll">${groups}</div>`
        : `<div class="context-menu-empty">${escapeHtml(t('models.noModelsConfigured', {}, 'No models configured'))}</div>`;
    html += `<div class="context-menu-separator"></div>`;
    if (hiddenCount > 0) {
        html += `<button class="context-menu-item model-menu-more" data-action="showall">${escapeHtml(t('models.showMoreProviders', { count: formatLocaleNumber(hiddenCount) }, `Show all providers (${hiddenCount} more)`))}</button>`;
    }
    html += `<button class="context-menu-item" data-action="manage">${escapeHtml(t('models.manageModelsItem', {}, 'Manage models…'))}</button>`;
    menu.innerHTML = html;

    positionPopover(menu, anchorEl, 'right');

    menu.querySelectorAll('[data-role-menu]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();   // the row underneath must not also switch model
            showRoleMenu(btn, btn.dataset.provider, btn.dataset.roleMenu, menu, anchorEl);
        });
    });

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            if (item.dataset.action === 'showall') {
                showModelMenu(anchorEl, { showAll: true }); // this opening only
                return;
            }
            if (item.dataset.action === 'manage') {
                navigate({ type: 'models' }); // the Models section (WR-13) is the catalog's home
                return;
            }
            if (item.dataset.modelId) {
                selectModel(item.dataset.modelId, item.dataset.provider);
            }
        });
    });

    attachPopoverOutsideClose(menu, anchorEl);
}

/**
 * Wire the add-model modal and the quick-switch model menu.
 *
 * The listeners live with the modal now rather than in setupEventListeners, so
 * the feature is one unit. Called once from main.js at startup.
 */
export function setupModelsEvents() {
    // Add-model modal ("+ Add model" in the Models view header, or a catalog
    // group's "+ Add", are the entries; the provider is picked inside).
    elements.closeModelModal.addEventListener('click', closeModelModal);
    elements.fetchModelsBtn.addEventListener('click', handleFetchModels);
    elements.addModelBtn.addEventListener('click', handleAddModelManually);
    elements.modalKeyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showProviderKeyPopover(elements.modalKeyBtn, modelModalProvider);
    });
    if (elements.modelModalTabBrowse) {
        elements.modelModalTabBrowse.addEventListener('click', () => setModelModalTab('browse'));
    }
    if (elements.modelModalTabManual) {
        elements.modelModalTabManual.addEventListener('click', () => setModelModalTab('manual'));
    }
    if (elements.availableModelsSearch) {
        elements.availableModelsSearch.addEventListener('input', (e) => {
            modelModalQuery = e.target.value;
            if (Array.isArray(fetchedModelsCache[modelModalProvider])) {
                renderAvailableModelsGrid(fetchedModelsCache[modelModalProvider], modelModalProvider);
            }
        });
    }
    if (elements.availableModelsSnapToggle) {
        elements.availableModelsSnapToggle.addEventListener('click', () => {
            modelModalHideSnapshots = !modelModalHideSnapshots;
            if (Array.isArray(fetchedModelsCache[modelModalProvider])) {
                renderAvailableModelsGrid(fetchedModelsCache[modelModalProvider], modelModalProvider);
            }
        });
    }

    // Close model modal on overlay click
    elements.modelModal.addEventListener('click', (e) => {
        if (e.target === elements.modelModal) {
            closeModelModal();
        }
    });

    // The model menu opens from the composer chip (in chat) or the Chats page
    // next-chat strip; wire the persistent composer chip here once.
    // - Valid fixed-persona pin: locked pill (no model switching).
    // - Missing/unavailable fixed-persona pin: jump straight to fixing it.
    // - Shared persona with no model set yet: jump straight to Models (DF-01).
    if (elements.composerModelButton) {
        elements.composerModelButton.addEventListener('click', (e) => {
            e.stopPropagation();
            const chatPersona = getConversationPersona();
            const pin = getPersonaPinStatus(chatPersona);
            if (pin.isFixed) {
                if (pin.isValid) return; // locked to the persona's pinned model
                if (chatPersona && hasAnyConfiguredChatModel()) {
                    editPersona(chatPersona.id, 'defaults');
                } else {
                    navigate({ type: 'models' });
                }
                return;
            }
            if (!hasActiveModel()) {
                navigate({ type: 'models' });
                return;
            }
            showModelMenu(elements.composerModelButton);
        });
    }
}

// Register the two region repaints the settings store reaches through the seam,
// plus showModelMenu for the Chats page's next-chat selector pill.
// Runs at import time, before main.js's own body — Object.assign merges, so this
// and main.js's registration coexist.
registerShell({ renderModelsCatalog, refreshAddModelModal, showModelMenu });
