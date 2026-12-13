/**
 * Per-message metadata helpers (pure, Node-safe).
 *
 * Captures SSE token usage deltas, formats active thinking/reasoning params,
 * and derives structured rows for the message info popover.
 */

import { t, tp, formatLocaleNumber } from '../i18n.js';

const PROVIDER_LABELS = {
    anthropic: 'Anthropic',
    google: 'Google',
    openai: 'OpenAI',
};

const EFFORT_KEYS = {
    minimal: 'meta.effortMinimal',
    low: 'meta.effortLow',
    medium: 'meta.effortMedium',
    high: 'meta.effortHigh',
    none: 'meta.effortNone',
    xhigh: 'meta.effortXhigh',
    max: 'meta.effortMax',
};

function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
}

function formatEffortLabel(raw) {
    const lower = String(raw || '').toLowerCase();
    const fallback = capitalize(lower);
    const key = EFFORT_KEYS[lower];
    return key ? t(key, {}, fallback) : fallback;
}

function formatInt(n) {
    return formatLocaleNumber(Number(n || 0));
}

function inferProviderFromModel(modelId) {
    const id = String(modelId || '').toLowerCase();
    if (!id) return null;
    if (id.startsWith('claude-')) return 'Anthropic';
    if (id.startsWith('gemini-')) return 'Google';
    if (/^(gpt-|o[134](?:-|$))/.test(id)) return 'OpenAI';
    return null;
}

/**
 * Summarize the active thinking / reasoning parameter configured for a turn.
 * @param {string} provider
 * @param {Object} modelParams
 * @returns {string | null}
 */
export function summarizeThinkingSetting(provider, modelParams) {
    const p = String(provider || '').toLowerCase();
    if (p === 'anthropic') {
        const a = modelParams?.anthropic || {};
        const hasEffort = Boolean(a.effort && a.effort !== 'default');
        if (a.thinkingEnabled) {
            return hasEffort
                ? t('meta.thinkingAdaptive', { effort: a.effort }, `Adaptive (${a.effort})`)
                : t('meta.thinkingEnabled', {}, 'Enabled');
        }
        return hasEffort ? t('meta.thinkingEffort', { effort: a.effort }, `Effort: ${a.effort}`) : null;
    }

    if (p === 'google') {
        const g = modelParams?.google || {};
        const api = g.thinkingApi || ((g.thinkingLevel && g.thinkingLevel !== 'off') ? 'level' : 'off');
        if (api === 'level' && g.thinkingLevel && g.thinkingLevel !== 'off') {
            return formatEffortLabel(g.thinkingLevel);
        }
        if (api === 'budget' && typeof g.thinkingBudget === 'number') {
            if (g.thinkingBudget > 0) {
                const budget = formatInt(g.thinkingBudget);
                return t('meta.thinkingBudget', { budget }, `Budget ${budget}`);
            }
            if (g.thinkingBudget === -1) return t('meta.thinkingDynamic', {}, 'Dynamic');
        }
        return null;
    }

    if (p === 'openai') {
        const o = modelParams?.openai || {};
        if (o.reasoningEffort && o.reasoningEffort !== 'default') {
            return formatEffortLabel(o.reasoningEffort);
        }
        return null;
    }

    return null;
}

/**
 * Extract usage totals incrementally from raw passthrough SSE payloads.
 * Uses semantic meaning consistent with server/src/providers/*.js (`inputTokens`
 * holds uncached input tokens; `cacheReadTokens` and `cacheCreateTokens` hold
 * cached tokens separately).
 * @param {string} provider
 * @param {Object} payload
 * @param {Object} acc
 */
export function extractStreamUsageDelta(provider, payload, acc) {
    if (!payload || !acc || typeof acc !== 'object') return acc;
    const p = String(provider || '').toLowerCase();

    if (p === 'anthropic') {
        if (payload.type === 'message_start' && payload.message?.usage) {
            const u = payload.message.usage;
            acc.inputTokens = u.input_tokens || 0;
            if (Number.isFinite(u.output_tokens)) acc.outputTokens = u.output_tokens;
            if (u.cache_read_input_tokens) acc.cacheReadTokens = u.cache_read_input_tokens;
            if (u.cache_creation_input_tokens) acc.cacheCreateTokens = u.cache_creation_input_tokens;
        } else if (payload.type === 'message_delta' && payload.usage) {
            const u = payload.usage;
            if (Number.isFinite(u.input_tokens)) acc.inputTokens = u.input_tokens;
            if (Number.isFinite(u.output_tokens)) acc.outputTokens = u.output_tokens;
            if (Number.isFinite(u.cache_read_input_tokens)) acc.cacheReadTokens = u.cache_read_input_tokens;
            if (Number.isFinite(u.cache_creation_input_tokens)) acc.cacheCreateTokens = u.cache_creation_input_tokens;
            if (Number.isInteger(u.server_tool_use?.web_search_requests)) {
                acc.webSearchRequests = u.server_tool_use.web_search_requests;
            }
        }
        return acc;
    }

    if (p === 'google' && payload.usageMetadata) {
        const u = payload.usageMetadata;
        const cached = u.cachedContentTokenCount || 0;
        const thoughts = u.thoughtsTokenCount || 0;
        acc.inputTokens = Math.max(0, (u.promptTokenCount || 0) - cached);
        acc.outputTokens = (u.candidatesTokenCount || 0) + thoughts;
        if (cached > 0) acc.cacheReadTokens = cached;
        if (thoughts > 0) acc.thinkingTokens = thoughts;
        return acc;
    }

    if (p === 'openai' && (payload.type === 'response.completed' || payload.type === 'response.incomplete')) {
        const u = payload.response?.usage;
        if (u) {
            const cached = u.input_tokens_details?.cached_tokens || 0;
            const reasoning = u.output_tokens_details?.reasoning_tokens || 0;
            acc.inputTokens = Math.max(0, (u.input_tokens || 0) - cached);
            acc.outputTokens = u.output_tokens || 0;
            if (cached > 0) acc.cacheReadTokens = cached;
            if (reasoning > 0) acc.thinkingTokens = reasoning;
        }
        return acc;
    }

    return acc;
}

/**
 * Format duration in ms into a concise human string (`420 ms` / `1.85 s`).
 * @param {number} ms
 * @returns {string}
 */
export function formatLatencyMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const secs = (ms / 1000).toFixed(2).replace(/\.?0+$/, '');
    return `${secs} s`;
}

/**
 * Build display rows for a message's details popover.
 * @param {Object} msg
 * @param {{ modelDisplayName?: string | null, timeDisplay?: string | null }} [opts]
 * @returns {{ rows: Array<{ label: string, value: string, detail?: string }>, isLegacyEmpty: boolean }}
 */
export function formatMessageMetaRows(msg, opts = {}) {
    const m = msg || {};
    const meta = (m.meta && typeof m.meta === 'object') ? m.meta : null;
    const rows = [];

    const modelId = meta?.model || m.model || null;
    if (modelId) {
        const displayName = opts.modelDisplayName || modelId;
        rows.push({
            label: t('meta.model', {}, 'Model'),
            value: displayName,
            ...(displayName !== modelId ? { detail: modelId } : {}),
        });
    }

    const providerKey = meta?.provider ? String(meta.provider).toLowerCase() : null;
    const providerLabel = (providerKey && PROVIDER_LABELS[providerKey]) || (meta?.provider ? capitalize(meta.provider) : inferProviderFromModel(modelId));
    if (providerLabel) {
        rows.push({ label: t('meta.provider', {}, 'Provider'), value: providerLabel });
    }

    if (meta?.thinking) {
        rows.push({ label: t('meta.thinking', {}, 'Thinking'), value: meta.thinking });
    }

    const usage = meta?.usage;
    if (usage && (Number.isFinite(usage.inputTokens) || Number.isFinite(usage.outputTokens) || Number.isFinite(usage.cacheReadTokens))) {
        const totalIn = (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheCreateTokens || 0);
        const out = usage.outputTokens || 0;
        const inputStr = formatInt(totalIn);
        const outputStr = formatInt(out);
        const hasThinking = Number.isFinite(usage.thinkingTokens) && usage.thinkingTokens > 0;
        const tokValue = hasThinking
            ? t(
                'meta.tokensSummaryWithThinking',
                { input: inputStr, output: outputStr, thinking: formatInt(usage.thinkingTokens) },
                `${inputStr} in · ${outputStr} out (${formatInt(usage.thinkingTokens)} thinking)`
            )
            : t('meta.tokensSummary', { input: inputStr, output: outputStr }, `${inputStr} in · ${outputStr} out`);
        rows.push({ label: t('meta.tokens', {}, 'Tokens'), value: tokValue });

        const cachedParts = [];
        if (usage.cacheReadTokens > 0) {
            const readCount = formatInt(usage.cacheReadTokens);
            cachedParts.push(t('meta.cachedRead', { count: readCount }, `${readCount} read`));
        }
        if (usage.cacheCreateTokens > 0) {
            const writeCount = formatInt(usage.cacheCreateTokens);
            cachedParts.push(t('meta.cachedWritten', { count: writeCount }, `${writeCount} written`));
        }
        if (cachedParts.length > 0) {
            rows.push({ label: t('meta.cached', {}, 'Cached'), value: cachedParts.join(' · ') });
        }
    }

    const attTools = Array.isArray(m.attachments)
        ? m.attachments.filter(a => a && (a.type === 'tool_event' || a.tool)).length
        : 0;
    const toolCount = Number.isInteger(meta?.toolCount) ? meta.toolCount : attTools;
    const wsRequests = Number.isInteger(usage?.webSearchRequests) ? usage.webSearchRequests : 0;
    if (toolCount > 0 || wsRequests > 0) {
        const parts = [];
        if (toolCount > 0) {
            parts.push(tp('meta.toolCalls', toolCount, {}, { one: '{count} tool call', other: '{count} tool calls' }));
        }
        if (wsRequests > 0) {
            parts.push(tp('meta.searches', wsRequests, {}, { one: '{count} search', other: '{count} searches' }));
        }
        rows.push({ label: t('meta.tools', {}, 'Tools'), value: parts.join(' · ') });
    }

    if (Number.isFinite(meta?.latencyMs)) {
        rows.push({ label: t('meta.responseTime', {}, 'Response time'), value: formatLatencyMs(meta.latencyMs) });
    }

    if (opts.timeDisplay) {
        rows.push({ label: t('meta.sent', {}, 'Sent'), value: opts.timeDisplay });
    }

    return { rows, isLegacyEmpty: rows.length === 0 };
}
