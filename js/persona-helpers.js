/**
 * Persona helpers (R-04b, moved verbatim from main.js).
 *
 * The small, shared persona operations that both the chats view and the
 * personas view need: creating one, hydrating the set from the server, the
 * avatar markup, and applying a persona's model settings to the active layer.
 * A leaf apart from state and the model layer — extracted ahead of the view
 * clusters so neither has to reach into the other for them.
 */

import { state } from './state.js';
import { CONFIG } from './config.js';
import { API } from './api-client.js';
import {
    personaModelMode, getPersonaPinStatus, applyModelToLayer, getCatalogEntry,
} from './model-layer.js';
import { persistSettings } from './settings-store.js';
import { escapeHtml } from './util/format.js';
import { getLocale } from './i18n.js';

/**
 * Resolve a persona's display name for the active UI locale, falling back to
 * its canonical name (or `fallback` when empty/missing).
 * @param {Object|null} persona
 * @param {string} [fallback]
 * @returns {string}
 */
export function personaDisplayName(persona, fallback = CONFIG.defaults.assistantName) {
    if (!persona) return fallback;
    const loc = getLocale();
    const localized = persona.localizedMeta?.[loc]?.name?.trim();
    if (localized) return localized;
    const canonical = (persona.name || '').trim();
    return canonical || fallback;
}

/**
 * Resolve a persona's role label for the active UI locale.
 * @param {Object|null} persona
 * @returns {string}
 */
export function personaDisplayRole(persona) {
    if (!persona) return '';
    const loc = getLocale();
    const localized = persona.localizedMeta?.[loc]?.roleLabel?.trim();
    if (localized) return localized;
    return (persona.roleLabel || '').trim();
}

/**
 * Resolve a persona's tagline for the active UI locale.
 * @param {Object|null} persona
 * @returns {string}
 */
export function personaDisplayTagline(persona) {
    if (!persona) return '';
    const loc = getLocale();
    const localized = persona.localizedMeta?.[loc]?.tagline?.trim();
    if (localized) return localized;
    return (persona.tagline || '').trim();
}

/**
 * Create a new persona server-side and set it as active.
 * Server generates the id — callers must await this.
 * @param {string} [name] - Optional name, defaults to "Assistant"
 * @returns {Promise<string>} The server-generated persona ID
 */
export async function createPersona(name = CONFIG.defaults.assistantName) {
    // New personas are pure skin: shared model mode, no pin. Engine settings
    // (params, prefill) live on model profiles, not here.
    const modelConfig = {};
    const expressions = { ...CONFIG.defaultExpressions };
    const uiLoc = getLocale();
    const localizedMeta = {
        _base: uiLoc,
        [uiLoc]: { name },
    };

    const created = await API.personas.create({
        name,
        localizedMeta,
        systemPrompt: CONFIG.defaults.systemPrompt,
        prefill: '',
        expressions,
        modelConfig,
    });

    state.personas[created.id] = normalizePersonaRecord(created, expressions, modelConfig);
    state.activePersonaId = created.id;
    return created.id;
}

/**
 * Normalize a server-returned persona record into client state shape,
 * ensuring default expressions + `working` slot exist cleanly.
 * @param {Object} p
 * @param {Object} [fallbackExpressions]
 * @param {Object} [fallbackModelConfig]
 * @returns {Object}
 */
export function normalizePersonaRecord(p, fallbackExpressions = null, fallbackModelConfig = null) {
    const hasExpressions = p.expressions
        && typeof p.expressions === 'object'
        && Object.keys(p.expressions).length > 0;
    const expressions = hasExpressions
        ? { ...p.expressions }
        : { ...(fallbackExpressions || CONFIG.defaultExpressions) };
    // Migrate legacy `generating` slot to `working` if encountered before a reload.
    if (Object.prototype.hasOwnProperty.call(expressions, 'generating')) {
        if (!expressions[CONFIG.generatingExpression]) {
            expressions[CONFIG.generatingExpression] = expressions.generating;
        }
        delete expressions.generating;
    }
    // The working slot must always exist — otherwise setExpression()
    // silently no-ops while the model works and the slot never appears in
    // the expression editor. Personas predating it get it backfilled.
    if (!expressions[CONFIG.generatingExpression]) {
        expressions[CONFIG.generatingExpression] = {
            ...(CONFIG.defaultExpressions[CONFIG.generatingExpression] || { emoji: '💭', imageKey: '' }),
        };
    }
    return {
        id: p.id,
        name: p.name,
        tagline: p.tagline || '',
        roleLabel: p.roleLabel || '',
        localizedMeta: (p.localizedMeta && typeof p.localizedMeta === 'object') ? p.localizedMeta : {},
        systemPrompt: p.systemPrompt || '',
        // PS-01: the authored persona parts. `systemPrompt` remains the
        // general-guidance section, which is why nothing migrates.
        sections: (p.sections && typeof p.sections === 'object') ? p.sections : {},
        // PT-04: the ready-made traits picked per section, assembled
        // ahead of each section's own text (js/persona-traits.js).
        traits: (p.traits && typeof p.traits === 'object') ? p.traits : {},
        profile: (p.profile && typeof p.profile === 'object') ? p.profile : {},
        callingCard: typeof p.callingCard === 'string' ? p.callingCard : '',
        prefill: p.prefill || '',
        avatarFilename: p.avatarFilename || '',
        avatarVersion: p.avatarFilename ? String(p.updatedAt || p.avatarFilename) : '',
        expressions,
        // Model profiles: a persona's modelConfig is a slim pin
        // ({ mode:'fixed', provider, model }) or {} for shared. Kept raw —
        // legacy full snapshots keep their modelParams so
        // applyPersonaModelSettings can seed the pinned model's profile
        // once, then slims them down.
        modelConfig: (p.modelConfig && typeof p.modelConfig === 'object') ? p.modelConfig : (fallbackModelConfig || {}),
        isStarter: Boolean(p.isStarter),
        retiredAt: p.retiredAt ? Number(p.retiredAt) : null,
        memoryCount: Number(p.memoryCount || 0),
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
    };
}

/**
 * Apply a persona's model-settings mode on activation: 'fixed' selects its
 * pinned model (loading that model's profile) when valid in the catalog;
 * 'shared' leaves the layer untouched.
 */
export function applyPersonaModelSettings(persona) {
    if (!persona || personaModelMode(persona) !== 'fixed') return;
    const pin = persona.modelConfig || {};
    if (!pin.provider || !pin.model) return;
    let mutatedPersona = false;
    // One-time legacy migration: pre-profiles fixed personas snapshotted full
    // params. Seed the pinned model's profile from them (unless it already
    // has one), fold in the persona's old prefill, then slim to a pure pin.
    if (pin.modelParams) {
        const entry = getCatalogEntry(pin.provider, pin.model);
        if (entry && !entry.params) {
            entry.params = JSON.parse(JSON.stringify(pin.modelParams));
            if (persona.prefill && entry.params.prefill === undefined) {
                entry.params.prefill = persona.prefill;
            }
        }
        const { modelParams: _mp, ...rest } = pin;
        persona.modelConfig = { ...rest, mode: 'fixed', provider: pin.provider, model: pin.model };
        persona.updatedAt = Date.now();
        mutatedPersona = true;
    }
    const status = getPersonaPinStatus(persona);
    if (!status.isValid) {
        if (mutatedPersona) persistSettings();
        return;
    }
    const changed = applyModelToLayer(status.provider, status.model);
    if (changed || mutatedPersona) {
        persistSettings();
    }
}

export function hydratePersonas(personas) {
    state.personas = {};
    for (const p of (personas || [])) {
        // Server returns `expressions` as a parsed object. Backfill defaults
        // when it is missing OR an empty object. Server-created default
        // personas (e.g. the one made during the OAuth callback) have no
        // expressions, which the DAL JSON-parses to `{}`. An empty object is
        // truthy, so without the key-count check the persona would run with no
        // expressions and the UI would crash reading e.g. expressions.neutral.emoji.
        state.personas[p.id] = normalizePersonaRecord(p);
    }
}

/**
 * Inner avatar markup (img or emoji) for a persona. Shared by the persona-
 * grouped chat list and the workspace chat rows.
 * @param {Object} persona
 * @returns {string}
 */
export function personaAvatarHTML(persona) {
    if (!persona) return `<span class="avatar-emoji">🤖</span>`;
    if (persona.avatarFilename) {
        // Cache-bust by avatarVersion so text edits never re-fetch the portrait.
        const version = persona.avatarVersion || persona.avatarFilename;
        const cacheBust = version ? `?v=${encodeURIComponent(version)}` : '';
        const imageUrl = `${API.avatars.getUrl(persona.id)}${cacheBust}`;
        return `<img src="${imageUrl}" alt="${escapeHtml(personaDisplayName(persona, ''))}">`;
    }
    const firstExpr = Object.values(persona.expressions || {})[0];
    const avatarEmoji = firstExpr?.emoji || '🤖';
    return `<span class="avatar-emoji">${avatarEmoji}</span>`;
}
