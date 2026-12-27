/**
 * The settings store (R-04b, moved verbatim from main.js).
 *
 * Everything that persists user state to the server: settings, personas, the
 * model catalog, and the encrypted provider API keys — plus the debounced
 * auto-save that most of the UI mutates through.
 *
 * It repaints after a save (a settings change redraws the settings surface; a
 * key change redraws the models catalog and the add-model modal), but it does
 * that through the shell seam rather than by importing the views. That is what
 * lets this file and js/views/models.js be separate modules at all — before the
 * seam they were one mutually recursive cluster.
 *
 * `autoSaveTimeout` stays module-private: it is the debounce handle, and
 * nothing outside has any business touching it.
 */

import { state } from './state.js';
import { elements } from './dom.js';
import { API } from './api-client.js';
import { getActiveModelConfig, mirrorLayerToModelProfile, PROVIDERS } from './model-layer.js';
import { personaModelMode, updateSendButtonState } from './model-layer.js';
import { CONFIG } from './config.js';
import { getActivePersona } from './state.js';
import { confirmDialog } from './components/dialogs.js';
import { updateSettingsUI, renderModelsCatalog, refreshAddModelModal } from './shell.js';
import { displayError } from './components/errors.js';
import { trackSave } from './components/save-indicator.js';
import { t } from './i18n.js';
// The pure vocabulary leaf. Deliberately NOT views/personas.js, which owns the
// rendering side: that module already imports this one, and importing it back
// would be the dependency cycle docs/design/REFACTOR_PLAN.md rule 3 forbids.
import { AUTHORED_SECTION_IDS, PERSONA_PROFILE_FIELD_IDS } from './persona-sections.js';

/**
 * Keep the active fixed persona's pin pointing at the layer's current model.
 * A model/provider switch made while a fixed persona is active re-pins it
 * (last-used auto-save, same spirit as pre-profiles WR-12). State-only;
 * persistSettings()'s savePersonas ride-along persists it.
 */
export function updateFixedPersonaPin() {
    const persona = getActivePersona();
    if (!persona || personaModelMode(persona) !== 'fixed') return;
    const layer = getActiveModelConfig();
    if (!layer.provider || !layer.model) return;
    const cfg = persona.modelConfig || {};
    // `modelParams` present = legacy full snapshot → rewrite to a slim pin while
    // preserving sibling capability/preset keys on `modelConfig`.
    if (cfg.provider === layer.provider && cfg.model === layer.model && !cfg.modelParams) return;
    const { modelParams: _legacy, ...rest } = cfg;
    persona.modelConfig = { ...rest, mode: 'fixed', provider: layer.provider, model: layer.model };
    persona.updatedAt = Date.now();
}

/**
 * Persist all personas to the server.
 * Fire-and-forget by design: most callers are UI handlers that don't need to
 * block on the round-trip; failures are logged but don't surface in P0-15
 * (toast UX comes in P0-17). Runs the updates in parallel.
 */
export function savePersonas() {
    const personas = Object.values(state.personas);
    if (personas.length === 0) return;
    trackSave(
        Promise.all(personas.map(p => {
            const payload = {
                name: p.name,
                tagline: p.tagline || '',
                roleLabel: p.roleLabel || '',
                localizedMeta: p.localizedMeta || {},
                systemPrompt: p.systemPrompt,
                sections: p.sections || {},
                traits: p.traits || {},
                profile: p.profile || {},
                prefill: p.prefill,
                // avatarFilename is INTENTIONALLY omitted. It's owned by the avatar
                // endpoints (POST/DELETE /api/personas/:id/avatar) — including it
                // here would let the client's in-memory '1' sentinel from
                // handleAvatarUpload clobber the server's real filename, breaking
                // the avatar permanently on the next GET.
                expressions: p.expressions,
                modelConfig: p.modelConfig,
            };
            // Omit `callingCard` while an Aux generation (`POST /api/personas/:id/calling-card`)
            // is in flight so a concurrent autosave PUT can never clobber the server write.
            if (!state.ui.generatingCallingCardIds?.has(p.id)) {
                payload.callingCard = typeof p.callingCard === 'string' ? p.callingCard : '';
            }
            return API.personas.update(p.id, payload).catch(err => {
                console.error(`Failed to persist persona ${p.id}:`, err);
                throw err;
            });
        }))
    ).catch(() => {});
}

export function hydrateApiKeyStatus(apiKeyStatus) {
    // Server returns [{ provider, hasKey, updatedAt }]. Map to per-provider.
    for (const entry of (apiKeyStatus || [])) {
        if (state.apiKeyStatus[entry.provider]) {
            state.apiKeyStatus[entry.provider] = {
                hasKey: !!entry.hasKey,
                updatedAt: entry.updatedAt || null,
            };
        }
    }
}

// ===== Real-Time Auto-Save =====
// Debounces the settings PUT so a slider drag or a fast typist doesn't churn
// /api/settings. API keys have their own explicit save path now (saveProviderKey
// from the provider key popover), not this settings tick.
let autoSaveTimeout = null;

/**
 * Debounced auto-save function
 * Saves settings after 1000ms of no changes to avoid excessive writes
 */
export function autoSaveSettings(delayMs = 1000) {
    const ms = typeof delayMs === 'number' && Number.isFinite(delayMs) ? delayMs : 1000;
    if (autoSaveTimeout) {
        clearTimeout(autoSaveTimeout);
    }
    autoSaveTimeout = setTimeout(() => {
        autoSaveTimeout = null;
        saveAllSettingsFromUI();
        persistSettings();
    }, ms);
}

/** Flush any pending debounced settings/persona save immediately. */
export function flushSettingsSave() {
    if (!autoSaveTimeout) return;
    clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
    saveAllSettingsFromUI();
    persistSettings();
}

/**
 * Set the Models catalog "daily drivers" provider filter and persist it
 * (debounced). `providers` is an array of provider ids, or null/[] for "All" —
 * an empty selection normalises to null so the catalog never renders blank
 * (docs/design/MODELS_TAB_REDESIGN.md). Plumbing only in this slice; the provider
 * chips are the caller in a later slice.
 * @param {string[] | null} providers
 */
export function saveCatalogProviders(providers) {
    state.settings.catalogProviders =
        Array.isArray(providers) && providers.length ? providers : null;
    autoSaveSettings();
}

/**
 * Collect all current UI values into state
 */
export function saveAllSettingsFromUI() {
    const persona = getActivePersona();

    // The active model/provider are no longer read from UI selects (removed in
    // Slice 4) — they're maintained directly in the layer by selectModel /
    // applyModelToLayer (catalog cards). The API key is provider-owned and saved
    // straight from its popover (saveProviderKey), not via this settings tick.

    // Avatar mode/size/position are maintained in state directly by their own
    // controls (mode buttons, presets, size slider, scroll sync, and drag); keep
    // legacy showAvatar mirrored in state so old callers never go stale.
    state.settings.showAvatar = state.settings.avatarMode !== 'off';
    if (elements.avatarScrollSync) {
        state.settings.avatarScrollSync = elements.avatarScrollSync.checked;
    }

    // Model params are edited in the per-model detail view (Slice 5), which
    // writes them straight into the profile. This tick still mirrors the active
    // layer to its profile (so a detail-view edit to the active model persists)
    // and re-pins a fixed persona to the current model.
    mirrorLayerToModelProfile();
    updateFixedPersonaPin();

    // Persona settings (canonical name, tagline, roleLabel, and profile.fullName
    // are maintained directly in state by the 10-language switcher handlers so
    // viewing an empty locale never clobbers the derived canonical fallback).
    if (persona) {
        if (!persona.name) persona.name = CONFIG.defaults.assistantName;
        if (elements.systemPrompt) persona.systemPrompt = elements.systemPrompt.value;
        persona.sections = readPersonaSectionFields();
        persona.profile = readPersonaProfileFields(persona.profile);
        const callingCardEl = document.getElementById('personaCallingCard');
        if (
            callingCardEl
            && callingCardEl.dataset.generating !== 'true'
            && !state.ui.generatingCallingCardIds?.has(persona.id)
        ) {
            persona.callingCard = callingCardEl.value.trim();
        }
        persona.updatedAt = Date.now();
    }
}

/**
 * Read the persona editor's Profile fields into a profile object.
 * Empty fields are omitted so untouched personas stay `{}`.
 * `fullName` is localized and derived in state via `setPersonaLocalizedField`,
 * so `existing.fullName` is preserved rather than overwritten by a single-locale input.
 * If the editor fields haven't been built yet, returns `existing` untouched.
 * @param {Object} [existing]
 * @returns {Object} field id -> text
 */
function readPersonaProfileFields(existing) {
    if (!document.getElementById(`personaProfile_${PERSONA_PROFILE_FIELD_IDS[0]}`)) {
        return existing || {};
    }
    const out = {};
    if (existing && typeof existing.fullName === 'string' && existing.fullName.trim()) {
        out.fullName = existing.fullName.trim();
    }
    for (const id of PERSONA_PROFILE_FIELD_IDS) {
        if (id === 'fullName') continue;
        const field = document.getElementById(`personaProfile_${id}`);
        if (!field) continue;
        const value = field.value.trim();
        if (value) out[id] = value;
    }
    return out;
}

/**
 * Read the persona editor's section fields into a sections object (PS-02).
 *
 * Empty fields are omitted rather than stored as '' — an untouched persona keeps
 * an empty `{}` instead of accumulating five blank keys, so the stored row stays
 * honest about what was actually written.
 *
 * Reads the DOM directly, by the id convention the editor builds them under.
 * The alternative — importing the reader from views/personas.js, which renders
 * them — would close an import cycle with this module.
 *
 * @returns {Object} section id -> text
 */
function readPersonaSectionFields() {
    const out = {};
    for (const id of AUTHORED_SECTION_IDS) {
        const field = document.getElementById(`personaSection_${id}`);
        if (!field) continue;
        const value = field.value.trim();
        if (value) out[id] = value;
    }
    return out;
}

/**
 * Save a provider's API key to the server (explicit, from the provider key
 * popover). Optimistically flips apiKeyStatus.hasKey so the catalog badge / send
 * button unlock immediately; on failure, resyncs from the server and toasts.
 * The key value never lives in `state` — it goes straight to the API.
 * @param {string} provider
 * @param {string} value - the plaintext key (non-empty)
 */
export async function saveProviderKey(provider, value) {
    if (!provider || !value) return;
    // Optimistic: reflect a saved key in the catalog + chips right away.
    const previous = state.apiKeyStatus[provider];
    state.apiKeyStatus[provider] = { ...previous, hasKey: true };
    renderModelsCatalog();
    updateSendButtonState();
    const providerLabel = PROVIDERS[provider]?.label || provider;
    try {
        const result = await trackSave(
            API.apiKeys.set(provider, value),
            { savedLabel: t('models.apiKeySavedToast', { provider: providerLabel }, `${providerLabel} API key saved`) }
        );
        state.apiKeyStatus[provider] = {
            hasKey: true,
            updatedAt: (result && result.updatedAt) || Date.now(),
        };
    } catch (err) {
        console.error(`Failed to persist API key for ${provider}:`, err);
        // Undo the optimistic hasKey first, then resync from the server. The
        // resync alone isn't enough: when the server is unreachable it fails
        // too, and the badge kept saying "API key saved" for a key that wasn't.
        if (previous) state.apiKeyStatus[provider] = previous;
        else delete state.apiKeyStatus[provider];
        try {
            hydrateApiKeyStatus(await API.apiKeys.list());
        } catch (refetchErr) {
            console.error('Failed to refetch apiKeyStatus:', refetchErr);
        }
        displayError(err, { action: t('errors.actions.saveProviderApiKey', { provider: providerLabel }, `save your ${providerLabel} API key`) });
    }
    renderModelsCatalog();
    refreshAddModelModal(); // the key popover can be opened from inside the modal
    updateSendButtonState();
}

/**
 * Explicit user-initiated delete of a provider's stored API key (from the
 * provider key popover). Confirms first because it's destructive.
 * @param {string} provider
 */
export async function clearStoredApiKey(provider) {
    if (!provider || !state.apiKeyStatus[provider]?.hasKey) return;

    const providerLabel = PROVIDERS[provider]?.label || provider;
    const ok = await confirmDialog({
        title: t('models.clearKeyConfirmTitle', {}, 'Clear stored API key?'),
        body: t(
            'models.clearKeyConfirmBody',
            { provider: providerLabel },
            `Your saved ${providerLabel} key will be removed from the server. You'll need to re-enter it to use ${providerLabel} models again.`,
        ),
        confirmLabel: t('models.clearKeyConfirmBtn', {}, 'Clear key'),
        danger: true,
    });
    if (!ok) return;

    try {
        await trackSave(
            API.apiKeys.delete(provider),
            { savedLabel: t('models.apiKeyClearedToast', { provider: providerLabel }, `${providerLabel} API key cleared`) }
        );
    } catch (err) {
        console.error(`Failed to delete API key for ${provider}:`, err);
        displayError(err, { action: t('errors.actions.clearSavedKey', {}, 'clear saved key') });
        return;
    }

    state.apiKeyStatus[provider] = { hasKey: false, updatedAt: Date.now() };
    renderModelsCatalog(); // refresh the group-header badge + chip dot
    refreshAddModelModal();
    updateSendButtonState();
}

/**
 * Persist non-API-key settings (avatar prefs, customModels) AND the active
 * persona. Fire-and-forget; the auto-save debounce coalesces frequent edits.
 */
export function persistSettings() {
    const settingsPayload = {
        avatarSize: state.settings.avatarSize,
        avatarPosition: state.settings.avatarPosition,
        showAvatar: state.settings.avatarMode !== 'off',
        avatarMode: state.settings.avatarMode,
        inlineAvatarSize: state.settings.inlineAvatarSize,
        stageAvatarSize: state.settings.stageAvatarSize,
        avatarScrollSync: Boolean(state.settings.avatarScrollSync),
        activeFileTurns: state.settings.activeFileTurns,
        activeMediaTurns: state.settings.activeMediaTurns,
        customModels: state.settings.customModels,
        currentModelConfig: state.currentModelConfig, // the active layer (WR-12)
        catalogProviders: state.settings.catalogProviders, // Models catalog filter
        auxModel: state.settings.auxModel,                 // the cheap delegate (AX-01)
        imageModel: state.settings.imageModel,             // dedicated image generator (MM-05)
        autoTitle: state.settings.autoTitle,               // auto-name new chats (AX-02)
        auxExpressions: Boolean(state.settings.auxExpressions), // aux-picked avatar pose
        uiLanguage: state.settings.uiLanguage ?? null,     // display language (I18N-02)
        modelPricing: state.settings.modelPricing || {},   // sparse per-model rate overrides (U-07)
        memoryWriteMode: state.settings.memoryWriteMode || 'hybrid', // 3-mode memory writer (MEM-04)
        memoryAutoTidy: Boolean(state.settings.memoryAutoTidy),      // background auto-tidy (MEM-04)
    };
    trackSave(
        API.settings.update(settingsPayload).catch(err => {
            console.error('Failed to persist settings:', err);
            throw err;
        })
    ).catch(() => {});
    // Persona edits ride along on the same auto-save tick.
    if (getActivePersona()) {
        savePersonas();
    }
    updateSettingsUI();
}
