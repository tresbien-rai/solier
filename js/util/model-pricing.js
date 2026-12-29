/**
 * Client Model Pricing Catalog & Cost Calculator (U-07, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Dependency-free ES module mirror of `server/src/providers/pricingCatalog.js`.
 * `server/src/providers/test-pricing.js` loads THIS module directly and enforces
 * 100% parity on rate rules, override layering, and cost calculation.
 */

export const RATE_CARD_FIELDS = [
    'inputPer1M',
    'outputPer1M',
    'cacheReadPer1M',
    'cacheWritePer1M',
    'imageInputPer1M',
    'imageOutputPer1M',
    'perImage',
    'searchPer1K',
];

export const MAX_RATE_USD = 1_000_000;
const RATE_FIELD_SET = new Set(RATE_CARD_FIELDS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RAW_BUILTIN_PRICING_RULES = {
    anthropic: [
        // Claude 5.x & Fable generation (U-10)
        { prefix: 'claude-fable-5-2', rates: { inputPer1M: 8.00, outputPer1M: 40.00, cacheReadPer1M: 0.20, cacheWritePer1M: 10.00, searchPer1K: 10.00 } },
        { prefix: 'claude-fable-5-1', rates: { inputPer1M: 10.00, outputPer1M: 50.00, cacheReadPer1M: 0.25, cacheWritePer1M: 12.50, searchPer1K: 10.00 } },
        { prefix: 'claude-fable-5', rates: { inputPer1M: 10.00, outputPer1M: 50.00, cacheReadPer1M: 0.25, cacheWritePer1M: 12.50, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-5-6', rates: { inputPer1M: 4.00, outputPer1M: 20.00, cacheReadPer1M: 0.20, cacheWritePer1M: 5.00, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-5-5', rates: { inputPer1M: 4.00, outputPer1M: 20.00, cacheReadPer1M: 0.20, cacheWritePer1M: 5.00, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-5', rates: { inputPer1M: 5.00, outputPer1M: 25.00, cacheReadPer1M: 0.25, cacheWritePer1M: 6.25, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-5-6', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.10, cacheWritePer1M: 2.50, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-5-5', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.10, cacheWritePer1M: 2.50, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-5', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.20, cacheWritePer1M: 2.50, searchPer1K: 10.00 } },
        { prefix: 'claude-haiku-5-5', rates: { inputPer1M: 0.10, outputPer1M: 0.50, cacheReadPer1M: 0.01, cacheWritePer1M: 0.125, searchPer1K: 10.00 } },
        // Claude 4.5 / 4.6 / 4.7 / 4.8 generation
        { prefix: 'claude-opus-4-8', rates: { inputPer1M: 5.00, outputPer1M: 25.00, cacheReadPer1M: 0.50, cacheWritePer1M: 6.25, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-4-7', rates: { inputPer1M: 5.00, outputPer1M: 25.00, cacheReadPer1M: 0.50, cacheWritePer1M: 6.25, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-4-6', rates: { inputPer1M: 5.00, outputPer1M: 25.00, cacheReadPer1M: 0.50, cacheWritePer1M: 6.25, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-4-5', rates: { inputPer1M: 5.00, outputPer1M: 25.00, cacheReadPer1M: 0.50, cacheWritePer1M: 6.25, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-4-1', rates: { inputPer1M: 15.00, outputPer1M: 75.00, cacheReadPer1M: 1.50, cacheWritePer1M: 18.75, searchPer1K: 10.00 } },
        { prefix: 'claude-opus-4', rates: { inputPer1M: 15.00, outputPer1M: 75.00, cacheReadPer1M: 1.50, cacheWritePer1M: 18.75, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-4-6', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, cacheWritePer1M: 3.75, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-4-5', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, cacheWritePer1M: 3.75, searchPer1K: 10.00 } },
        { prefix: 'claude-sonnet-4', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, cacheWritePer1M: 3.75, searchPer1K: 10.00 } },
        { prefix: 'claude-haiku-4-5', rates: { inputPer1M: 1.00, outputPer1M: 5.00, cacheReadPer1M: 0.10, cacheWritePer1M: 1.25, searchPer1K: 10.00 } },
        // Claude 3.x generation
        { prefix: 'claude-3-7-sonnet', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, cacheWritePer1M: 3.75, searchPer1K: 10.00 } },
        { prefix: 'claude-3-5-sonnet', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, cacheWritePer1M: 3.75, searchPer1K: 10.00 } },
        { prefix: 'claude-3-5-haiku', rates: { inputPer1M: 0.80, outputPer1M: 4.00, cacheReadPer1M: 0.08, cacheWritePer1M: 1.00, searchPer1K: 10.00 } },
        { prefix: 'claude-3-haiku', rates: { inputPer1M: 0.25, outputPer1M: 1.25, cacheReadPer1M: 0.03, cacheWritePer1M: 0.30 } },
    ],
    google: [
        // Gemini 4 series (U-10)
        { prefix: 'gemini-4-carbon', rates: { inputPer1M: 4.00, outputPer1M: 20.00, cacheReadPer1M: 0.40, searchPer1K: 14.00 } },
        { prefix: 'gemini-4-argon', rates: { inputPer1M: 4.00, outputPer1M: 20.00, cacheReadPer1M: 0.40, searchPer1K: 14.00 } },
        { prefix: 'gemini-4-neon', rates: { inputPer1M: 3.00, outputPer1M: 15.00, cacheReadPer1M: 0.30, searchPer1K: 14.00 } },
        { prefix: 'gemini-4-hydrogen', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        { prefix: 'gemini-4-helium', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        { prefix: 'gemini-helium', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        // Gemini 3.5 / 3.6 / 3.7 / 3.8 series (U-10, Standard paid tier)
        { prefix: 'gemini-3.8-flash', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.7-flash', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.6-flash', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.5-flash-lite', rates: { inputPer1M: 0.30, outputPer1M: 2.50, cacheReadPer1M: 0.03, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.5-flash', rates: { inputPer1M: 1.50, outputPer1M: 7.50, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        // Nano Banana & Gemini Omni (U-10)
        { prefix: 'gemini-nano-banana-3', rates: { inputPer1M: 0.50, outputPer1M: 3.00, imageInputPer1M: 0.50, imageOutputPer1M: 30.00, searchPer1K: 14.00 } },
        { prefix: 'gemini-nano-banana-2.1', rates: { inputPer1M: 0.50, outputPer1M: 3.00, imageInputPer1M: 0.50, imageOutputPer1M: 30.00, searchPer1K: 14.00 } },
        { prefix: 'nano-banana-pro', rates: { inputPer1M: 2.00, outputPer1M: 12.00, imageInputPer1M: 2.00, imageOutputPer1M: 120.00, searchPer1K: 14.00 } },
        { prefix: 'gemini-omni', rates: { inputPer1M: 1.50, outputPer1M: 9.00, cacheReadPer1M: 0.15, searchPer1K: 14.00 } },
        // Gemini 3.1 / 3 series (paid tier, <=200k prompt tier; Search grounding $14/1k queries)
        { prefix: 'gemini-3.1-pro', rates: { inputPer1M: 2.00, outputPer1M: 12.00, cacheReadPer1M: 0.20, searchPer1K: 14.00 } },
        { prefix: 'gemini-3-pro-image', rates: { inputPer1M: 2.00, outputPer1M: 12.00, imageInputPer1M: 2.00, imageOutputPer1M: 120.00, searchPer1K: 14.00 } },
        { prefix: 'gemini-3-pro', rates: { inputPer1M: 2.00, outputPer1M: 12.00, cacheReadPer1M: 0.20, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.1-flash-lite-image', rates: { inputPer1M: 0.25, outputPer1M: 1.50, imageInputPer1M: 0.25, imageOutputPer1M: 30.00, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.1-flash-lite', rates: { inputPer1M: 0.25, outputPer1M: 1.50, cacheReadPer1M: 0.025, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.1-flash-image', rates: { inputPer1M: 0.50, outputPer1M: 3.00, imageInputPer1M: 0.50, imageOutputPer1M: 60.00, searchPer1K: 14.00 } },
        { prefix: 'gemini-3.1-flash-tts', rates: { inputPer1M: 0.50, outputPer1M: 3.00, cacheReadPer1M: 0.05 } },
        { prefix: 'gemini-3-flash', rates: { inputPer1M: 0.50, outputPer1M: 3.00, cacheReadPer1M: 0.05, searchPer1K: 14.00 } },
        // Rolling aliases
        { prefix: 'gemini-flash-lite-latest', rates: { inputPer1M: 0.25, outputPer1M: 1.50, cacheReadPer1M: 0.025, searchPer1K: 14.00 } },
        { prefix: 'gemini-flash-latest', rates: { inputPer1M: 0.50, outputPer1M: 3.00, cacheReadPer1M: 0.05, searchPer1K: 14.00 } },
        { prefix: 'gemini-pro-latest', rates: { inputPer1M: 2.00, outputPer1M: 12.00, cacheReadPer1M: 0.20, searchPer1K: 14.00 } },
        // Gemini 2.5 series
        { prefix: 'gemini-2.5-pro', rates: { inputPer1M: 1.25, outputPer1M: 10.00, cacheReadPer1M: 0.125, searchPer1K: 35.00 } },
        { prefix: 'gemini-2.5-flash-lite', rates: { inputPer1M: 0.10, outputPer1M: 0.40, cacheReadPer1M: 0.01, searchPer1K: 35.00 } },
        { prefix: 'gemini-2.5-flash-image', rates: { inputPer1M: 0.30, outputPer1M: 2.50, imageInputPer1M: 0.30, imageOutputPer1M: 30.00 } },
        { prefix: 'gemini-2.5-flash', rates: { inputPer1M: 0.30, outputPer1M: 2.50, cacheReadPer1M: 0.03, searchPer1K: 35.00 } },
        // Gemini 2.0 series
        { prefix: 'gemini-2.0-flash-lite', rates: { inputPer1M: 0.075, outputPer1M: 0.30, cacheReadPer1M: 0.01875 } },
        { prefix: 'gemini-2.0-flash', rates: { inputPer1M: 0.15, outputPer1M: 0.60, cacheReadPer1M: 0.0375, searchPer1K: 35.00 } },
        // Imagen flat per-image models
        { prefix: 'imagen-4.0-fast', rates: { perImage: 0.02 } },
        { prefix: 'imagen-4.0-ultra', rates: { perImage: 0.06 } },
        { prefix: 'imagen-4.0-generate', rates: { perImage: 0.04 } },
        { prefix: 'imagen-3.0-generate', rates: { perImage: 0.04 } },
    ],
    openai: [
        // GPT-6 family (U-10, includes -healthcare variants via prefix)
        { prefix: 'gpt-6.3-astra', rates: { inputPer1M: 8.00, outputPer1M: 40.00, cacheReadPer1M: 0.40, searchPer1K: 10.00 } },
        { prefix: 'gpt-6.2-astra', rates: { inputPer1M: 8.00, outputPer1M: 40.00, cacheReadPer1M: 0.40, searchPer1K: 10.00 } },
        { prefix: 'gpt-6-astra', rates: { inputPer1M: 8.00, outputPer1M: 40.00, cacheReadPer1M: 0.40, searchPer1K: 10.00 } },
        { prefix: 'gpt-6.2-sol', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.10, searchPer1K: 10.00 } },
        { prefix: 'gpt-6.1-sol', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.10, searchPer1K: 10.00 } },
        { prefix: 'gpt-6-sol', rates: { inputPer1M: 2.00, outputPer1M: 10.00, cacheReadPer1M: 0.10, searchPer1K: 10.00 } },
        { prefix: 'gpt-6.1-terra', rates: { inputPer1M: 1.00, outputPer1M: 5.00, cacheReadPer1M: 0.05, searchPer1K: 10.00 } },
        { prefix: 'gpt-6-luna', rates: { inputPer1M: 0.10, outputPer1M: 0.50, cacheReadPer1M: 0.01, searchPer1K: 10.00 } },
        // GPT-5.6 & 5.5 family (U-10)
        { prefix: 'gpt-5.6-sol', rates: { inputPer1M: 5.00, outputPer1M: 30.00, cacheReadPer1M: 0.50, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.6-terra', rates: { inputPer1M: 2.50, outputPer1M: 15.00, cacheReadPer1M: 0.25, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.6-luna', rates: { inputPer1M: 1.00, outputPer1M: 6.00, cacheReadPer1M: 0.10, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.5-pro', rates: { inputPer1M: 30.00, outputPer1M: 180.00, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.5', rates: { inputPer1M: 5.00, outputPer1M: 30.00, cacheReadPer1M: 0.50, searchPer1K: 10.00 } },
        // GPT-5.4 family
        { prefix: 'gpt-5.4-pro', rates: { inputPer1M: 30.00, outputPer1M: 180.00, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.4-mini', rates: { inputPer1M: 0.75, outputPer1M: 4.50, cacheReadPer1M: 0.075, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.4-nano', rates: { inputPer1M: 0.20, outputPer1M: 1.25, cacheReadPer1M: 0.02, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.4', rates: { inputPer1M: 2.50, outputPer1M: 15.00, cacheReadPer1M: 0.25, searchPer1K: 10.00 } },
        // GPT-5.3 / 5.2 / 5.1 / 5 family
        { prefix: 'gpt-5.3', rates: { inputPer1M: 1.75, outputPer1M: 14.00, cacheReadPer1M: 0.175, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.2-pro', rates: { inputPer1M: 21.00, outputPer1M: 168.00, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.2', rates: { inputPer1M: 1.75, outputPer1M: 14.00, cacheReadPer1M: 0.175, searchPer1K: 10.00 } },
        { prefix: 'gpt-5.1', rates: { inputPer1M: 1.25, outputPer1M: 10.00, cacheReadPer1M: 0.125, searchPer1K: 10.00 } },
        { prefix: 'gpt-5-pro', rates: { inputPer1M: 15.00, outputPer1M: 120.00, searchPer1K: 10.00 } },
        { prefix: 'gpt-5-mini', rates: { inputPer1M: 0.25, outputPer1M: 2.00, cacheReadPer1M: 0.025, searchPer1K: 10.00 } },
        { prefix: 'gpt-5-nano', rates: { inputPer1M: 0.05, outputPer1M: 0.40, cacheReadPer1M: 0.005, searchPer1K: 10.00 } },
        { prefix: 'gpt-5', rates: { inputPer1M: 1.25, outputPer1M: 10.00, cacheReadPer1M: 0.125, searchPer1K: 10.00 } },
        // GPT-4.1 & GPT-4o family
        { prefix: 'gpt-4.1-mini', rates: { inputPer1M: 0.40, outputPer1M: 1.60, cacheReadPer1M: 0.10, searchPer1K: 25.00 } },
        { prefix: 'gpt-4.1-nano', rates: { inputPer1M: 0.10, outputPer1M: 0.40, cacheReadPer1M: 0.03, searchPer1K: 25.00 } },
        { prefix: 'gpt-4.1', rates: { inputPer1M: 2.00, outputPer1M: 8.00, cacheReadPer1M: 0.50, searchPer1K: 25.00 } },
        { prefix: 'gpt-4o-mini', rates: { inputPer1M: 0.15, outputPer1M: 0.60, cacheReadPer1M: 0.075, searchPer1K: 25.00 } },
        { prefix: 'gpt-4o', rates: { inputPer1M: 2.50, outputPer1M: 10.00, cacheReadPer1M: 1.25, searchPer1K: 25.00 } },
        // Reasoning o-series
        { prefix: 'o4-mini', rates: { inputPer1M: 1.10, outputPer1M: 4.40, cacheReadPer1M: 0.275, searchPer1K: 10.00 } },
        { prefix: 'o3-pro', rates: { inputPer1M: 20.00, outputPer1M: 80.00, searchPer1K: 10.00 } },
        { prefix: 'o3-mini', rates: { inputPer1M: 1.10, outputPer1M: 4.40, cacheReadPer1M: 0.55, searchPer1K: 10.00 } },
        { prefix: 'o3', rates: { inputPer1M: 2.00, outputPer1M: 8.00, cacheReadPer1M: 0.50, searchPer1K: 10.00 } },
        { prefix: 'o1-mini', rates: { inputPer1M: 1.10, outputPer1M: 4.40, cacheReadPer1M: 0.55 } },
        { prefix: 'o1', rates: { inputPer1M: 15.00, outputPer1M: 60.00, cacheReadPer1M: 7.50 } },
        // Image generation models
        { prefix: 'gpt-image-2.6', rates: { inputPer1M: 5.00, cacheReadPer1M: 1.25, imageInputPer1M: 8.00, imageOutputPer1M: 30.00 } },
        { prefix: 'gpt-image-2.5', rates: { inputPer1M: 5.00, cacheReadPer1M: 1.25, imageInputPer1M: 8.00, imageOutputPer1M: 30.00 } },
        { prefix: 'gpt-image-2', rates: { inputPer1M: 5.00, cacheReadPer1M: 1.25, imageInputPer1M: 8.00, imageOutputPer1M: 30.00 } },
        { prefix: 'gpt-image-1.5', rates: { inputPer1M: 5.00, outputPer1M: 10.00, cacheReadPer1M: 1.25, imageInputPer1M: 8.00, imageOutputPer1M: 32.00 } },
        { prefix: 'gpt-image-1-mini', rates: { inputPer1M: 2.00, cacheReadPer1M: 0.20, imageInputPer1M: 2.50, imageOutputPer1M: 8.00 } },
        { prefix: 'gpt-image-1', rates: { inputPer1M: 5.00, cacheReadPer1M: 1.25, imageInputPer1M: 10.00, imageOutputPer1M: 40.00 } },
        { prefix: 'dall-e-3', rates: { perImage: 0.04 } },
        { prefix: 'dall-e-2', rates: { perImage: 0.02 } },
    ],
};

export const BUILTIN_PRICING_RULES = Object.fromEntries(
    Object.entries(RAW_BUILTIN_PRICING_RULES).map(([prov, rules]) => [
        prov,
        [...rules].sort((a, b) => b.prefix.length - a.prefix.length),
    ])
);

export function blankRateCard() {
    return {
        inputPer1M: null,
        outputPer1M: null,
        cacheReadPer1M: null,
        cacheWritePer1M: null,
        imageInputPer1M: null,
        imageOutputPer1M: null,
        perImage: null,
        searchPer1K: null,
    };
}

function hasAnyFiniteRate(card) {
    if (!card || typeof card !== 'object') return false;
    for (const field of RATE_CARD_FIELDS) {
        const v = card[field];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return true;
    }
    return false;
}

function normalizeModelIdForMatch(provider, modelId) {
    let id = String(modelId || '').trim().toLowerCase();
    if (!id) return '';
    if (provider === 'google' && id.startsWith('models/')) {
        id = id.slice('models/'.length);
    }
    return id;
}

export function getBuiltinRateCard(provider, modelId) {
    const prov = String(provider || '').trim().toLowerCase();
    const rules = BUILTIN_PRICING_RULES[prov];
    if (!rules) return null;
    const id = normalizeModelIdForMatch(prov, modelId);
    if (!id) return null;

    for (const rule of rules) {
        if (id === rule.prefix || id.startsWith(`${rule.prefix}-`)) {
            return { ...blankRateCard(), ...rule.rates };
        }
    }
    return null;
}

export function getModelRateOverride(provider, modelId, modelPricing) {
    if (!provider || !modelId || FORBIDDEN_KEYS.has(provider) || FORBIDDEN_KEYS.has(modelId)) return null;
    if (!modelPricing || typeof modelPricing !== 'object' || Array.isArray(modelPricing)) return null;
    if (!Object.prototype.hasOwnProperty.call(modelPricing, provider)) return null;
    const provMap = modelPricing[provider];
    if (!provMap || typeof provMap !== 'object' || Array.isArray(provMap)) return null;
    if (!Object.prototype.hasOwnProperty.call(provMap, modelId)) return null;
    const raw = provMap[modelId];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const clean = {};
    let hasKey = false;
    for (const field of RATE_CARD_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
        const v = raw[field];
        if (v === null) {
            clean[field] = null;
            hasKey = true;
        } else if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_RATE_USD) {
            clean[field] = v;
            hasKey = true;
        }
    }
    return hasKey ? clean : null;
}

export function resolveEffectiveRateCard(provider, modelId, modelPricing = null) {
    const builtin = getBuiltinRateCard(provider, modelId);
    const override = getModelRateOverride(provider, modelId, modelPricing);
    const hasBuiltin = Boolean(builtin);
    const hasOverride = Boolean(override);

    if (!hasBuiltin && !hasOverride) {
        return {
            rates: null,
            builtin: null,
            override: null,
            source: 'unset',
            hasBuiltin: false,
            hasOverride: false,
            isPriced: false,
        };
    }

    const merged = { ...(builtin || blankRateCard()), ...(override || {}) };
    if (builtin && override) {
        const overrideHasImgOut = Object.prototype.hasOwnProperty.call(override, 'imageOutputPer1M');
        const overrideHasPerImg = Object.prototype.hasOwnProperty.call(override, 'perImage');
        if (
            builtin.imageOutputPer1M != null && builtin.perImage == null
            && overrideHasPerImg && typeof override.perImage === 'number' && !overrideHasImgOut
        ) {
            merged.imageOutputPer1M = null;
        } else if (
            builtin.perImage != null && builtin.imageOutputPer1M == null
            && overrideHasImgOut && typeof override.imageOutputPer1M === 'number' && !overrideHasPerImg
        ) {
            merged.perImage = null;
        }
    }
    const isPriced = hasAnyFiniteRate(merged);
    const source = hasOverride ? (isPriced ? 'custom' : 'unset') : (isPriced ? 'default' : 'unset');

    return {
        rates: isPriced ? merged : null,
        builtin,
        override,
        source,
        hasBuiltin,
        hasOverride,
        isPriced,
    };
}

export function calculateUsageCost(usage, rateCard) {
    if (!hasAnyFiniteRate(rateCard)) {
        return { priced: false, totalUsd: null, breakdown: null };
    }

    const u = usage || {};
    const inputTokens = Math.max(0, Number(u.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(u.outputTokens) || 0);
    const cacheRead = Math.max(0, Number(u.cacheRead) || 0);
    const cacheWrite = Math.max(0, Number(u.cacheWrite) || 0);
    const webSearchRequests = Math.max(0, Number(u.webSearchRequests) || 0);
    const imageInputTokens = Math.max(0, Number(u.imageInputTokens) || 0);
    const imageOutputTokens = Math.max(0, Number(u.imageOutputTokens) || 0);
    const imagesGenerated = Math.max(0, Number(u.imagesGenerated) || 0);

    const hasSeparateImageIn = typeof rateCard.imageInputPer1M === 'number' && Number.isFinite(rateCard.imageInputPer1M);
    const textInputTokens = hasSeparateImageIn ? Math.max(0, inputTokens - imageInputTokens) : inputTokens;
    const inputUsd = (textInputTokens / 1_000_000) * (rateCard.inputPer1M || 0);
    const imageInputUsd = hasSeparateImageIn ? (imageInputTokens / 1_000_000) * rateCard.imageInputPer1M : 0;

    const hasSeparateImageOut = typeof rateCard.imageOutputPer1M === 'number' && Number.isFinite(rateCard.imageOutputPer1M);
    const hasFlatPerImage = typeof rateCard.perImage === 'number' && Number.isFinite(rateCard.perImage);

    let textOutputTokens = outputTokens;
    let imageOutputUsd = 0;
    let perImageUsd = 0;

    if ((hasSeparateImageOut || (hasFlatPerImage && imagesGenerated > 0)) && imageOutputTokens > 0) {
        textOutputTokens = Math.max(0, outputTokens - imageOutputTokens);
    }
    if (hasSeparateImageOut && imageOutputTokens > 0) {
        imageOutputUsd = (imageOutputTokens / 1_000_000) * rateCard.imageOutputPer1M;
    }
    if (hasFlatPerImage && imagesGenerated > 0) {
        perImageUsd = imagesGenerated * rateCard.perImage;
    }

    const outputUsd = (textOutputTokens / 1_000_000) * (rateCard.outputPer1M || 0);
    const cacheReadUsd = (cacheRead / 1_000_000) * (rateCard.cacheReadPer1M || 0);
    const cacheWriteUsd = (cacheWrite / 1_000_000) * (rateCard.cacheWritePer1M || 0);
    const searchUsd = (webSearchRequests / 1_000) * (rateCard.searchPer1K || 0);

    const totalUsd =
        inputUsd
        + outputUsd
        + cacheReadUsd
        + cacheWriteUsd
        + imageInputUsd
        + imageOutputUsd
        + perImageUsd
        + searchUsd;

    return {
        priced: true,
        totalUsd,
        breakdown: {
            inputUsd,
            outputUsd,
            cacheReadUsd,
            cacheWriteUsd,
            imageInputUsd,
            imageOutputUsd,
            perImageUsd,
            searchUsd,
        },
    };
}

export function summarizeModelsCost(byModel, modelPricing = null) {
    const list = Array.isArray(byModel) ? byModel : [];
    if (list.length === 0) {
        return { totalUsd: 0, allPriced: true, anyPriced: false, unpricedModels: [] };
    }

    let sum = 0;
    let anyPriced = false;
    const unpricedModels = [];

    for (const row of list) {
        const resolved = resolveEffectiveRateCard(row.provider, row.model, modelPricing);
        const cost = calculateUsageCost(row, resolved.rates);
        if (cost.priced) {
            anyPriced = true;
            sum += cost.totalUsd;
        } else {
            unpricedModels.push({ provider: row.provider, model: row.model });
        }
    }

    return {
        totalUsd: anyPriced ? sum : null,
        allPriced: unpricedModels.length === 0,
        anyPriced,
        unpricedModels,
    };
}

/**
 * Mutate a sparse `modelPricing` map in place for one field of `(provider, modelId)`.
 * Keeps only values that actually differ from the built-in default ("Overrides, not copies"):
 *   - `nextValue === undefined`: deletes the field override (falls back to built-in).
 *   - `nextValue === builtinVal` (including both `null`): deletes the field override so
 *     untouched/matching values never freeze stale copies in settings.
 *   - Otherwise writes `nextValue` (`number` or `null`), cleaning up empty model/provider maps.
 */
export function setModelRateOverrideField(modelPricing, provider, modelId, field, nextValue) {
    if (!modelPricing || typeof modelPricing !== 'object' || Array.isArray(modelPricing)) return;
    if (!provider || !modelId || FORBIDDEN_KEYS.has(provider) || FORBIDDEN_KEYS.has(modelId)) return;
    if (!RATE_FIELD_SET.has(field)) return;
    const builtin = getBuiltinRateCard(provider, modelId);
    const builtinVal = builtin ? builtin[field] : null;

    if (nextValue === undefined || nextValue === builtinVal) {
        if (
            Object.prototype.hasOwnProperty.call(modelPricing, provider)
            && modelPricing[provider]
            && Object.prototype.hasOwnProperty.call(modelPricing[provider], modelId)
            && modelPricing[provider][modelId]
        ) {
            delete modelPricing[provider][modelId][field];
            if (Object.keys(modelPricing[provider][modelId]).length === 0) {
                delete modelPricing[provider][modelId];
            }
            if (Object.keys(modelPricing[provider]).length === 0) {
                delete modelPricing[provider];
            }
        }
        return;
    }

    if (!Object.prototype.hasOwnProperty.call(modelPricing, provider) || !modelPricing[provider] || typeof modelPricing[provider] !== 'object') {
        modelPricing[provider] = {};
    }
    if (!Object.prototype.hasOwnProperty.call(modelPricing[provider], modelId) || !modelPricing[provider][modelId] || typeof modelPricing[provider][modelId] !== 'object') {
        modelPricing[provider][modelId] = {};
    }
    modelPricing[provider][modelId][field] = nextValue;
}

/** Clear all custom rate overrides for `(provider, modelId)`, reverting to built-in defaults. */
export function clearModelRateOverrides(modelPricing, provider, modelId) {
    if (!modelPricing || typeof modelPricing !== 'object' || Array.isArray(modelPricing)) return false;
    if (!provider || !modelId || FORBIDDEN_KEYS.has(provider) || FORBIDDEN_KEYS.has(modelId)) return false;
    if (!Object.prototype.hasOwnProperty.call(modelPricing, provider) || !modelPricing[provider]) return false;
    if (!Object.prototype.hasOwnProperty.call(modelPricing[provider], modelId) || !modelPricing[provider][modelId]) return false;
    delete modelPricing[provider][modelId];
    if (Object.keys(modelPricing[provider]).length === 0) {
        delete modelPricing[provider];
    }
    return true;
}

/** Format a rate number cleanly for `<input type="number">` without scientific notation or trailing float noise. */
export function formatRateInputValue(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '';
    return String(Number(val.toPrecision(8)));
}
