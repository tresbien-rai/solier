/**
 * Tessera — the frontend entry point.
 *
 * Loaded as the single `<script type="module">` in index.html. It exports
 * NOTHING and nothing imports it: this file is the sink of the module graph,
 * which is why anything that outgrows it can be moved out safely — there are no
 * consumers to update.
 *
 * WHAT BELONGS HERE. The refactor (docs/design/REFACTOR_PLAN.md, complete) gave every
 * feature an owning module, so this file is no longer "the app" — it is the four
 * jobs only an entry point can do:
 *
 *   1. bootstrap()            the auth gate, and deciding login screen vs app
 *   2. init()                 fetch server state, hydrate `state`, wire the UI
 *   3. setupEventListeners()  the startup DOM re-parenting, plus listeners
 *   4. window.__tessera       the deliberate test seam (F-02)
 *
 * plus `updateUI` / `updateSettingsUI`, which are registered with the shell seam
 * (js/shell.js) because a global repaint is genuinely nobody else's job.
 *
 * WHAT DOES NOT. A feature's behaviour belongs with its module, not here. This
 * file has twice drifted into a grab-bag — six unreachable functions accumulated
 * in it unnoticed, and a stretch of stale section banners came to describe code
 * that had long since moved — because nothing owned it. If you are adding
 * something and it is not one of the four jobs above, it goes in the module that
 * owns the feature. Sections still awaiting a home are marked TODO(ownership).
 */

import { API } from './api-client.js';
import { CONFIG } from './config.js';
import { state, getActivePersona, getActivePersonas, isPersonaRetired, getActiveConversation, getConversationPersona, isArchivedConversation } from './state.js';
import { setActiveConversation } from './active-conversation.js';
import { elements } from './dom.js';
import {
    UiPrefs, applyTheme, withThemeTransition, applyChatWidth, applyRecentStyle, applyFont, applyShowModelBadge, syncAppearanceControls,
} from './ui-prefs.js';
import { createSidebarOverlay, openSidebar, closeSidebar, setupSidebarResize } from './sidebar.js';
import {
    setupSettingsTabs, handlePresetListClick, createPreset,
    syncPersonaPresetControl, setPersonaPresetBase,
    renderPromptInspector, promptPresetImport, refreshSettingsLocale,
} from './views/settings.js';
import { ICON_SVG } from './util/markdown.js';
import { ImageStore } from './util/image-store.js';
import { positionPopover, attachPopoverOutsideClose } from './components/menus.js';
import { showToast, hideCriticalBanner } from './components/toast.js';
import {
    confirmDialog, confirmTypedDialog, closeConfirmDialog, closeNameModal, submitNameModal,
    activateModalFocus, deactivateModalFocus,
} from './components/dialogs.js';
import { displayError } from './components/errors.js';
import { trackSave } from './components/save-indicator.js';
import {
    escapeHtml, getFileCategory, getAttachmentMediaKind, } from './util/format.js';
import { checkAttachmentSupport } from './util/model-rules.js';
import {
    EXPRESSION_LIBRARY_COUNT,
    findLibraryExpression,
    filterExpressionLibrary,
} from './expression-library.js';
import { FilePanel } from './file-panel/index.js';
import {
    updateFloatingAvatar, setAvatarSize, setAvatarPosition,
    setAvatarMode, setStageAvatarSize, setInlineAvatarSize, setAvatarScrollSync,
    setupAvatarDrag, setupAvatarScrollSync,
    syncAvatarSizeControls, syncAvatarPositionControls,
    syncAvatarModeControls, syncAvatarDisplayState, syncUserProfileAvatarUI,
    getAvatarMode,
} from './avatar.js';
import { restoreConversationExpression } from './chat/expressions.js';
import { updateStatusBar } from './status-bar.js';
import { loadUsage, showUsagePanel } from './views/usage-panel.js';
import {
    sendMessage, stopGeneration, buildChatRequest, applyDevMode,
} from './chat/send.js';
import {
    initMemoryBackground, renderComposerMemoryBgBanner, deferOrCancelPostChatExtraction,
} from './chat/memory-bg.js';
import { setupMessageActions } from './chat/message-actions.js';
import {
    autoResizeTextarea, renderAttachmentPreviews, syncYouTubeDetectBar, autoAttachPastedYouTubeUrls, autoAttachPastedUrls,
    } from './chat/composer.js';
import {
    effectiveToolsEnabled, syncToolsToggle,
    effectiveMemoryEnabled, syncMemoryToggle,
    effectiveChatRefEnabled, syncChatRefToggle,
    effectiveBrowseSolierEnabled, syncBrowseSolierToggle,
    effectiveWebSearchEnabled, syncWebSearchToggle,
    effectiveImageGenEnabled, syncImageGenToggle,
    personaLocationAwarenessEnabled, syncLocationIndicator,
    syncPersonaEditTitle, personaToolsBase, personaScratchpadBase, personaMemoryBase, personaChatRefBase, personaBrowseSolierBase, personaWebSearchBase, personaImageGenBase,
} from './router.js';
import {
    requestDeviceLocation, setManualLocation, pauseLocation,
} from './location-store.js';
import {
    applyPersonaModelSettings, hydratePersonas, personaDisplayName,
} from './persona-helpers.js';
import {
    restoreConversationModel, loadConversationMessages,
    switchConversation, startNewConversation, renderConversation,
    renderConversationList, conversationActivityAt, renameConversationPrompt,
    toggleActiveChatPrivate, } from './views/chats.js';
import {
    showPersonaPopover, syncPersonaSectionFields,
    setupPersonaEditor, syncPersonaEditorPreview, syncPersonaFixedModelPicker,
    refreshPersonaEditorLocale,
} from './views/personas.js';
import {
    updateWorkspaceUI,
} from './views/workspaces.js';
import { setupTextareaResizers } from './components/textarea-resize.js';
import {
    autoSaveSettings, flushSettingsSave, savePersonas, hydrateApiKeyStatus,
} from './settings-store.js';
import { flushProfileSave } from './views/profile.js';
import { openModelModal, setupModelsEvents } from './views/models.js';
import { refreshUsageDashboardView } from './views/usage-dashboard.js';
import { navigate, registerShell, renderShell, renderRail, renderMainView, renderModelsCatalog, mobileMenuButtonHTML } from './shell.js';
import {
    initI18n, setLocale, getLanguagePref, getLocale, SUPPORTED_LOCALES,
    populateLanguageSelect, onLocaleChange, t, tp, formatLocaleNumber, renderInlineTemplate, LOGIN_LANGUAGE_CHOSEN_KEY,
} from './i18n.js';
import {
    getModelDisplayName, getActiveModelConfig, getActiveModelCapabilities, hasActiveModel, personaModelMode,
    mirrorLayerToModelProfile, mergeModelConfig, updateSendButtonState,
    setModelIndicator, ensureActiveModelValid, syncComposerCapabilities,
} from './model-layer.js';

// Register this file's shell implementations with the seam, before anything can
// call through it. Function declarations hoist, so they are already defined.
// R-04b moves these three into js/router.js and this call goes with them.
// renderModelsCatalog and refreshAddModelModal are registered by
// js/views/models.js, which owns them.
// renderShell and renderMainView are registered by js/router.js, which owns
// them; renderModelsCatalog and refreshAddModelModal by js/views/models.js.
registerShell({ updateUI, updateSettingsUI });

// ===== File-tools toggle (Track A, P2-05b) =====

/**
 * Composer toggle click: flip the EFFECTIVE state and pin it as a per-chat
 * override. Persisted immediately when the chat exists; stashed as pending for
 * a fresh chat (applied on createConversation).
 */
async function toggleChatTools() {
    const next = !effectiveToolsEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.toolsEnabled = next;
        syncToolsToggle();
        FilePanel.onToolsToggled(next); // refresh the tools-off note if the panel is open (CT-06)
        try {
            await API.conversations.update(convo.id, { toolsEnabled: next });
        } catch (err) {
            console.error('Failed to save file-tools override:', err);
        }
    } else {
        state.pendingToolsOverride = next;
        syncToolsToggle();
    }
}

/**
 * Persona editor checkbox: set the active persona's base file-tools default.
 */
function setPersonaToolsBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.toolsEnabled = true;
    else delete persona.modelConfig.toolsEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncToolsToggle();
}

/**
 * Persona editor checkbox: enable/disable the shared Scratchpad by default (DF-07).
 * Scratchpad defaults ON when unset, so only `false` is stored.
 */
function setPersonaScratchpadBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) delete persona.modelConfig.scratchpadEnabled;
    else persona.modelConfig.scratchpadEnabled = false;
    persona.updatedAt = Date.now();
    savePersonas();
    filePanel.syncScratchpadToggle();
    filePanel.syncScratchpadRowToggle();
}

/**
 * Composer Memory pill click (MEM-03): flip effective state and pin as per-chat override.
 */
async function toggleChatMemory() {
    const next = !effectiveMemoryEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.memoryEnabled = next;
        syncMemoryToggle();
        try {
            await API.conversations.update(convo.id, { memoryEnabled: next });
        } catch (err) {
            console.error('Failed to save memory override:', err);
        }
    } else {
        state.pendingMemoryOverride = next;
        syncMemoryToggle();
    }
}

/**
 * Persona editor checkbox: enable/disable Memory by default (MEM-03).
 * Memory defaults ON when unset, so only `false` is stored.
 */
function setPersonaMemoryBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) delete persona.modelConfig.memoryEnabled;
    else persona.modelConfig.memoryEnabled = false;
    persona.updatedAt = Date.now();
    savePersonas();
    syncPersonaMemoryWriteModeControl();
    syncMemoryToggle();
}

function setPersonaMemoryWriteMode(rawMode) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (['hybrid', 'main_only', 'readonly'].includes(rawMode)) {
        persona.modelConfig.memoryWriteMode = rawMode;
    } else {
        delete persona.modelConfig.memoryWriteMode;
    }
    persona.updatedAt = Date.now();
    savePersonas();
    syncPersonaMemoryWriteModeControl();
    syncMemoryToggle();
}

function setAccountMemoryWriteMode(mode) {
    if (!['hybrid', 'main_only', 'readonly'].includes(mode)) return;
    state.settings.memoryWriteMode = mode;
    syncMemoryWriteModeControls();
    syncPersonaMemoryWriteModeControl();
    syncMemoryToggle();
    autoSaveSettings();
}

/**
 * Composer Chat Reference pill click (MEM-05): flip effective state and pin as per-chat override.
 */
async function toggleChatReference() {
    const next = !effectiveChatRefEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.chatReferenceEnabled = next;
        syncChatRefToggle();
        try {
            await API.conversations.update(convo.id, { chatReferenceEnabled: next });
        } catch (err) {
            console.error('Failed to save chat-reference override:', err);
        }
    } else {
        state.pendingChatRefOverride = next;
        syncChatRefToggle();
    }
}

/**
 * Persona editor checkbox: enable/disable Chat Reference by default (MEM-05).
 * Off by default (`chat -> persona -> off`), so only `true` is stored.
 */
function setPersonaChatRefBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.chatReferenceEnabled = true;
    else delete persona.modelConfig.chatReferenceEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncChatRefToggle();
}

/**
 * Composer Study Browsing pill click (MEM-06): flip effective state and pin as per-chat override.
 */
async function toggleChatBrowseSolier() {
    const next = !effectiveBrowseSolierEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.browseSolierEnabled = next;
        syncBrowseSolierToggle();
        try {
            await API.conversations.update(convo.id, { browseSolierEnabled: next });
        } catch (err) {
            console.error('Failed to save study-browsing override:', err);
        }
    } else {
        state.pendingBrowseSolierOverride = next;
        syncBrowseSolierToggle();
    }
}

/**
 * Persona editor checkbox: enable/disable Study Browsing by default (MEM-06).
 * Off by default (`chat -> persona -> off`), so only `true` is stored.
 */
function setPersonaBrowseSolierBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.browseSolierEnabled = true;
    else delete persona.modelConfig.browseSolierEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncBrowseSolierToggle();
}

/** Reflect the active persona's base setting into the editor checkbox. */
function syncPersonaToolsBaseControl() {
    if (elements.personaToolsBase) {
        elements.personaToolsBase.checked = personaToolsBase(getActivePersona());
    }
    if (elements.personaScratchpadBase) {
        elements.personaScratchpadBase.checked = personaScratchpadBase(getActivePersona());
    }
    if (elements.personaMemoryBase) {
        elements.personaMemoryBase.checked = personaMemoryBase(getActivePersona());
    }
    syncPersonaMemoryWriteModeControl();
    if (elements.personaChatRefBase) {
        elements.personaChatRefBase.checked = personaChatRefBase(getActivePersona());
    }
    if (elements.personaBrowseSolierBase) {
        elements.personaBrowseSolierBase.checked = personaBrowseSolierBase(getActivePersona());
    }
    if (elements.personaWebSearchBase) {
        elements.personaWebSearchBase.checked = personaWebSearchBase(getActivePersona());
    }
    if (elements.personaImageGenBase) {
        elements.personaImageGenBase.checked = personaImageGenBase(getActivePersona());
    }
    if (elements.personaTimeAwarenessBase) {
        elements.personaTimeAwarenessBase.checked = personaTimeAwarenessEnabled(getActivePersona());
    }
    if (elements.personaLocationAwarenessBase) {
        elements.personaLocationAwarenessBase.checked = personaLocationAwarenessEnabled(getActivePersona());
    }
    if (elements.personaProfileEnabled) {
        elements.personaProfileEnabled.checked = personaProfileEnabled(getActivePersona());
    }
}

/**
 * Persona editor checkbox: enable/disable Location Awareness for this persona (TL-03).
 * Stores only `true` so untouched personas remain clean.
 */
function setPersonaLocationAwarenessEnabled(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.locationAwarenessEnabled = true;
    else delete persona.modelConfig.locationAwarenessEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncLocationIndicator();
}

/**
 * Whether this persona is opted into Time Awareness (TL-01). Off by default;
 * mirrors server `resolveTimeAwarenessEnabled`.
 */
function personaTimeAwarenessEnabled(persona) {
    return persona?.modelConfig?.timeAwarenessEnabled === true;
}

/**
 * Persona editor checkbox: enable/disable Time Awareness for this persona.
 * Stores only `true` so untouched personas remain clean.
 */
function setPersonaTimeAwarenessEnabled(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.timeAwarenessEnabled = true;
    else delete persona.modelConfig.timeAwarenessEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
}

/**
 * Composer Web Search pill click (WS-04): flip the effective state and pin it
 * as a per-chat override (or stash as pending for an unsaved chat).
 */
async function toggleChatWebSearch() {
    const next = !effectiveWebSearchEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.webSearchEnabled = next;
        syncWebSearchToggle();
        try {
            await API.conversations.update(convo.id, { webSearchEnabled: next });
        } catch (err) {
            console.error('Failed to save web-search override:', err);
        }
    } else {
        state.pendingWebSearchOverride = next;
        syncWebSearchToggle();
    }
}

/**
 * Persona editor checkbox: set the active persona's base web-search default.
 */
function setPersonaWebSearchBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.webSearchEnabled = true;
    else delete persona.modelConfig.webSearchEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncWebSearchToggle();
}

/** Composer Image Generation pill click (MM-05). */
async function toggleChatImageGen() {
    const next = !effectiveImageGenEnabled();
    const convo = getActiveConversation();
    if (convo) {
        convo.imageGenEnabled = next;
        syncImageGenToggle();
        try {
            await API.conversations.update(convo.id, { imageGenEnabled: next });
        } catch (err) {
            console.error('Failed to save image-generation override:', err);
        }
    } else {
        state.pendingImageGenOverride = next;
        syncImageGenToggle();
    }
}

/** Persona editor checkbox: set the active persona's base image-generation default. */
function setPersonaImageGenBase(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) persona.modelConfig.imageGenEnabled = true;
    else delete persona.modelConfig.imageGenEnabled;
    persona.updatedAt = Date.now();
    savePersonas();
    syncImageGenToggle();
}

/**
 * Whether a persona is allowed to see the user profile (UP-03, D6).
 *
 * ON unless explicitly switched off — the inverse of toolsEnabled, which stores
 * only . Mirrors resolveProfileEnabled on the server; if these two ever
 * disagree, the checkbox lies about what the next message will send.
 */
function personaProfileEnabled(persona) {
    return persona?.modelConfig?.profileEnabled !== false;
}

/**
 * Persona editor checkbox: let this persona see the user profile, or not.
 * Stores only the opt-OUT, so an untouched persona carries no key at all and
 * the default can still be changed later without migrating every record.
 */
function setPersonaProfileEnabled(on) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (on) delete persona.modelConfig.profileEnabled;
    else persona.modelConfig.profileEnabled = false;
    persona.updatedAt = Date.now();
    savePersonas();
}

// A generic `updateConversation(id, updates)` used to sit here with no callers.
// Every real call site mutates the conversation object it already holds and then
// flushes with saveConversations(), which is both narrower and clearer.

// ===== Persona model-settings mode (WR-12, reshaped by model profiles) =====
// A persona's modelConfig JSON is now a PIN, not a snapshot:
//   'shared' (default) — modelConfig is {}; the persona never touches the
//                        active layer. Pure skin.
//   'fixed'            — modelConfig is { mode:'fixed', provider, model }:
//                        activating the persona selects that model, which
//                        loads the model's own profile. The params live on
//                        the model, never on the persona.

/**
 * Deep-clone a persona's saved modelConfig into layer shape (no mode flag).
 * Legacy-seed helper: only used by init() to seed the layer on the first load
 * after the WR-12 de-sync upgrade, when personas still held full snapshots.
 */
function layerFromPersona(persona) {
    const cfg = mergeModelConfig(persona?.modelConfig);
    delete cfg.mode;
    return cfg;
}

/** Reflect the active persona's model-settings mode into the editor toggle. */
function syncPersonaModelModeControls() {
    const persona = getActivePersona();
    const mode = personaModelMode(persona);
    document.querySelectorAll('#personaModelModeOptions button').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.modelMode === mode);
    });
    const hint = document.getElementById('personaModelModeHint');
    if (hint) {
        if (mode === 'fixed') {
            const pin = persona?.modelConfig || {};
            const pinnedModel = pin.model || '';
            const pinnedEntry = pinnedModel && pin.provider
                ? (state.settings.customModels[pin.provider] || []).find(m => m.id === pinnedModel)
                : null;
            const label = pinnedEntry
                ? pinnedEntry.name
                : (pinnedModel ? getModelDisplayName(pinnedModel) : t('persona.model.pinnedFallback', {}, 'its pinned model'));
            hint.textContent = t(
                'persona.model.modeFixedDesc',
                { model: label },
                `Fixed: activating this persona always loads ${label} and that model's saved parameters.`,
            );
        } else {
            hint.textContent = t(
                'persona.model.modeSharedDesc',
                {},
                'Shared: this persona uses whatever model (and its saved parameters) is currently active.',
            );
        }
    }
    syncPersonaFixedModelPicker();
    syncPersonaEditorPreview();
}

/**
 * Set the active persona's model-settings mode (from the editor toggle).
 * Flipping to 'fixed' pins the CURRENTLY selected model — the params stay on
 * the model's own profile, never on the persona. Flipping to 'shared' drops
 * the pin.
 */
function setPersonaModelMode(mode) {
    const persona = getActivePersona();
    if (!persona || personaModelMode(persona) === mode) return;
    if (mode === 'fixed') {
        const layer = getActiveModelConfig();
        const validCurrent = hasActiveModel(layer);
        persona.modelConfig = {
            ...(persona.modelConfig || {}),
            mode: 'fixed',
            provider: validCurrent ? layer.provider : null,
            model: validCurrent ? layer.model : null,
        };
    } else {
        const { mode: _m, provider: _p, model: _id, ...rest } = persona.modelConfig || {};
        persona.modelConfig = rest;
    }
    persona.updatedAt = Date.now();
    savePersonas();
    syncPersonaModelModeControls();
    setModelIndicator(getModelDisplayName(getActiveModelConfig().model));
    updateSendButtonState();
}

// Likewise `updatePersona(id, updates)` — no callers. Persona edits go through
// the fields they touch plus savePersonas().

// ===== Initialization =====
// init() is called by bootstrap() in the auth-gate block (P0-14) once the
// user is authenticated. It fetches all server-side state in parallel,
// hydrates the in-memory `state` object, then wires the UI.
async function init() {
    // Parallel fetch — these are independent endpoints.
    const [settings, personas, conversations, apiKeyStatus, workspaces, projects, presets, profile] = await Promise.all([
        API.settings.get(),
        API.personas.list(),
        API.conversations.list(),
        API.apiKeys.list(),
        // Workspaces + projects are non-essential to core chat — degrade to empty
        // on failure rather than blocking the whole app load (the others are
        // essential and intentionally fail-fast).
        API.workspaces.list().catch(err => {
            console.warn('Failed to load workspaces; continuing without them:', err);
            return [];
        }),
        API.projects.list().catch(err => {
            console.warn('Failed to load projects; continuing without them:', err);
            return [];
        }),
        // Prompt presets (AP-04). Loaded at boot rather than lazily like the
        // Advanced tab does, because the composer pill has to know whether the
        // user has any presets at all before the first chat renders.
        API.presets.list().catch(err => {
            console.warn('Failed to load prompt presets; continuing without them:', err);
            return [];
        }),
        // User profile (UP-02). Hydrated at boot so chat speaker labels can
        // show the user's preferred name before visiting the Profile view.
        API.profile.get().catch(err => {
            console.warn('Failed to load user profile; continuing without it:', err);
            return null;
        }),
    ]);

    hydrateSettings(settings);
    if (profile) state.profile = profile;
    // I18N-02: reconcile account language preference with any choice made on the
    // login screen before authentication.
    let loginLanguageChosen = false;
    try {
        loginLanguageChosen = sessionStorage.getItem(LOGIN_LANGUAGE_CHOSEN_KEY) === '1';
        sessionStorage.removeItem(LOGIN_LANGUAGE_CHOSEN_KEY);
    } catch { /* ignore private-browsing storage errors */ }
    if (loginLanguageChosen && state.settings.uiLanguage == null) {
        const chosenPref = getLanguagePref();
        const adopted = chosenPref === 'auto' ? null : chosenPref;
        state.settings.uiLanguage = adopted;
        if (adopted) {
            API.settings.update({ uiLanguage: adopted }).catch(err => {
                console.warn('Failed to persist login language selection:', err);
            });
        }
    } else {
        await setLocale(state.settings.uiLanguage || 'auto', { notify: false });
    }
    hydratePersonas(personas);
    hydrateConversations(conversations);
    hydrateApiKeyStatus(apiKeyStatus);
    hydrateWorkspaces(workspaces);
    hydrateProjects(projects);
    state.presets = {};
    presets.forEach(p => { state.presets[p.id] = p; });

    // Pick the most recently updated persona/conversation as active.
    pickActivePersona();
    pickActiveConversation();

    // Seed the active model layer (WR-12) on first load after the de-sync
    // upgrade: adopt the active persona's saved config so nothing visibly
    // changes. Persisted immediately so the seed is stable across devices.
    if (!state.currentModelConfig) {
        state.currentModelConfig = layerFromPersona(getActivePersona());
        API.settings.update({ currentModelConfig: state.currentModelConfig }).catch(err => {
            console.error('Failed to persist seeded model layer:', err);
        });
    }

    // One-time migration (model profiles): prefill used to live on the
    // persona. When the saved layer predates the move, adopt the active
    // persona's prefill into the layer + the active model's profile so
    // existing setups keep responding the same after the upgrade.
    if (layerNeedsPrefillSeed && getActivePersona()?.prefill) {
        state.currentModelConfig.modelParams.prefill = getActivePersona().prefill;
        mirrorLayerToModelProfile();
        API.settings.update({
            currentModelConfig: state.currentModelConfig,
            customModels: state.settings.customModels,
        }).catch(err => {
            console.error('Failed to persist migrated prefill:', err);
        });
    }

    // Restore the entered container (device-local). A project implies its
    // workspace; otherwise restore a bare workspace. Stale ids are cleared. If
    // the picked conversation isn't in the restored container, drop it so the
    // container's view shows on load instead of an unrelated chat.
    restoreActiveContainer();

    // Fetch messages for the active conversation eagerly so the first
    // render isn't empty. Other conversations are lazy-loaded on switch.
    if (state.activeConversationId) {
        await loadConversationMessages(state.activeConversationId);
    }

    // Reload = reopening the chat: align the persona with the restored
    // conversation (pickActivePersona's most-recently-edited guess above is
    // only a fallback for when no chat is restored) and bring back the chat's
    // model — same behavior as switchConversation, so a reload never swaps
    // the persona or engine mid-conversation.
    const restoredConvo = getActiveConversation();
    if (restoredConvo) {
        const restoredPersona = restoredConvo.personaId ? state.personas[restoredConvo.personaId] : null;
        if (restoredPersona && !isPersonaRetired(restoredPersona)) {
            state.activePersonaId = restoredConvo.personaId;
            applyPersonaModelSettings(getActivePersona()); // fixed pin wins
        }
        restoreConversationModel(restoredConvo);
    }
    restoreConversationExpression(restoredConvo || null);

    // (Appearance/layout prefs are applied early in bootstrap so they cover the
    // login screen too — no need to re-apply here.)

    // Wire UI after state is populated so listeners read coherent state.
    setupEventListeners();
    applyDevMode(); // reflect the device-local developer-mode pref
    initMemoryBackground({ onOpenPersonaMemories: (id) => editPersona(id, 'memories') });
    await updateUI();
    createSidebarOverlay();

    // ImageStore is retained for transient pre-send attachment blobs only.
    // It is NOT required to run the app — avatars and all persisted data come
    // from the server. If IndexedDB is unavailable (private mode, or a privacy/
    // ad-block extension blocking site storage), degrade gracefully: the app
    // loads normally and only image attachments are disabled for the session.
    // Crashing init() here would log the user straight back out.
    try {
        await ImageStore.init();
        window.addEventListener('beforeunload', () => {
            ImageStore.revokeAllURLs();
        });
    } catch (err) {
        console.warn('ImageStore (IndexedDB) unavailable — image attachments disabled this session:', err);
        showToast(
            t(
                'chat.indexedDbBlockedWarning',
                {},
                'Image attachments are unavailable because this browser is blocking local storage (often a privacy extension or private mode). The rest of the app works normally.'
            ),
            { type: 'warning', duration: 9000, key: 'imagestore-unavailable' }
        );
    }

    console.log(`${CONFIG.brand} initialized!`);
}

// ===== Server → state hydration =====

// True when the saved layer predates the prefill move into model params —
// init() then adopts the active persona's legacy prefill once.
let layerNeedsPrefillSeed = false;

function hydrateSettings(settings) {
    if (!settings) return;
    layerNeedsPrefillSeed = settings.currentModelConfig?.modelParams?.prefill === undefined;
    state.settings.avatarSize = settings.avatarSize || CONFIG.defaults.avatarSize;
    state.settings.avatarPosition = settings.avatarPosition || CONFIG.defaults.avatarPosition;
    const validModes = ['stage', 'inline', 'floating', 'off'];
    const rawMode = settings.avatarMode;
    state.settings.avatarMode = validModes.includes(rawMode)
        ? rawMode
        : (settings.showAvatar === false ? 'off' : CONFIG.defaults.avatarMode);
    state.settings.showAvatar = state.settings.avatarMode !== 'off';
    const validCompact = ['small', 'medium', 'large'];
    state.settings.inlineAvatarSize = validCompact.includes(settings.inlineAvatarSize)
        ? settings.inlineAvatarSize
        : CONFIG.defaults.inlineAvatarSize;
    state.settings.stageAvatarSize = validCompact.includes(settings.stageAvatarSize)
        ? settings.stageAvatarSize
        : CONFIG.defaults.stageAvatarSize;
    state.settings.avatarScrollSync = settings.avatarScrollSync !== undefined
        ? Boolean(settings.avatarScrollSync)
        : CONFIG.defaults.avatarScrollSync;
    state.settings.activeFileTurns = settings.activeFileTurns !== undefined ? settings.activeFileTurns : CONFIG.defaults.activeFileTurns;
    state.settings.activeMediaTurns = settings.activeMediaTurns !== undefined ? settings.activeMediaTurns : CONFIG.defaults.activeMediaTurns;
    // customModels arrives as an object keyed by provider (parsed JSON from
    // the server). Default empty arrays per provider if absent.
    const cm = settings.customModels || {};
    state.settings.customModels = {
        anthropic: Array.isArray(cm.anthropic) ? cm.anthropic : [],
        google: Array.isArray(cm.google) ? cm.google : [],
        openai: Array.isArray(cm.openai) ? cm.openai : [],
    };
    // Models catalog "daily drivers" filter. null (server default) = "All".
    state.settings.catalogProviders = Array.isArray(settings.catalogProviders)
        ? settings.catalogProviders
        : null;
    // The account's default prompt preset (AP-02). null = the built-in layer.
    state.settings.defaultPresetId = settings.defaultPresetId || null;
    // The aux model (AX-01). Shape-checked rather than trusted: a half-written
    // value must read as "none" so the features that use it fall back cleanly,
    // instead of dispatching to `undefined` at call time.
    state.settings.auxModel =
        settings.auxModel && settings.auxModel.provider && settings.auxModel.model
            ? { provider: settings.auxModel.provider, model: settings.auxModel.model }
            : null;
    // Dedicated Image model (MM-05): { provider, model } or null.
    state.settings.imageModel =
        settings.imageModel && settings.imageModel.provider && settings.imageModel.model
            ? { provider: settings.imageModel.provider, model: settings.imageModel.model }
            : null;
    // AX-02: on unless the server says otherwise, matching the server default.
    state.settings.autoTitle = settings.autoTitle !== false;
    state.settings.auxExpressions = Boolean(settings.auxExpressions);
    state.settings.uiLanguage = settings.uiLanguage || null;
    state.settings.modelPricing =
        settings.modelPricing && typeof settings.modelPricing === 'object' && !Array.isArray(settings.modelPricing)
            ? settings.modelPricing
            : {};
    state.settings.memoryWriteMode = ['hybrid', 'main_only', 'readonly'].includes(settings.memoryWriteMode)
        ? settings.memoryWriteMode
        : 'hybrid';
    state.settings.memoryAutoTidy = Boolean(settings.memoryAutoTidy);
    // The active model layer (WR-12). NULL sentinel = not yet seeded (first
    // load after the de-sync upgrade) — init() seeds it from the active
    // persona once personas are hydrated.
    state.currentModelConfig = settings.currentModelConfig
        ? (() => { const cfg = mergeModelConfig(settings.currentModelConfig); delete cfg.mode; return cfg; })()
        : null;
}

function hydrateConversations(conversations) {
    state.conversations = {};
    for (const c of (conversations || [])) {
        // List endpoint returns metadata only — messages are loaded lazily
        // via API.conversations.get(id). `messages: undefined` is the sentinel
        // for "not yet loaded"; `messages: []` is "loaded, empty".
        state.conversations[c.id] = {
            id: c.id,
            title: c.title,
            personaId: c.personaId,
            projectId: c.projectId,
            workspaceId: c.workspaceId,
            // Track A per-chat file-tools override: null = inherit persona base,
            // true/false = forced. Preserved so the composer toggle reflects it.
            toolsEnabled: c.toolsEnabled ?? null,
            // Memory per-chat override (MEM-03): null = inherit persona base (on).
            memoryEnabled: c.memoryEnabled ?? null,
            // Chat Reference per-chat override (MEM-05): null = inherit persona base (off).
            chatReferenceEnabled: c.chatReferenceEnabled ?? null,
            // Study Browsing per-chat override (MEM-06): null = inherit persona base (off).
            browseSolierEnabled: c.browseSolierEnabled ?? null,
            // Ephemeral Locked-container grants for this chat (MEM-06 D6).
            lockedContainerGrants: c.lockedContainerGrants || { workspaces: {}, projects: {}, everGranted: false },
            // Web search per-chat override (WS-04): null = inherit persona base.
            webSearchEnabled: c.webSearchEnabled ?? null,
            // Image generation per-chat override (MM-05): null = inherit persona base.
            imageGenEnabled: c.imageGenEnabled ?? null,
            presetId: c.presetId ?? null,
            // Scratchpad per-chat override (SP-03a): null = inherit persona base
            // + auto-arm, true/false = forced. Drives the panel's Active toggle.
            scratchpadEnabled: c.scratchpadEnabled ?? null,
            pinnedAt: c.pinnedAt || null,
            isPrivate: Boolean(c.isPrivate),
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            // When something was last SAID in this chat (server-derived from
            // the messages themselves). Null until the first message. The chat
            // list shows and sorts on this, not on updatedAt — see
            // conversationActivityAt() in views/chats.js.
            lastMessageAt: c.lastMessageAt || null,
            messageCount: c.messageCount || 0,
            messages: undefined,
        };
    }
}

function hydrateProjects(projects) {
    state.projects = {};
    for (const p of (projects || [])) {
        state.projects[p.id] = {
            id: p.id,
            workspaceId: p.workspaceId || null,
            name: p.name,
            instructions: p.instructions || '',
            isLocked: Boolean(p.isLocked),
            fileCount: p.fileCount || 0,
            noteCount: p.noteCount || 0,
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
        };
    }
}

function hydrateWorkspaces(workspaces) {
    state.workspaces = {};
    for (const w of (workspaces || [])) {
        state.workspaces[w.id] = {
            id: w.id,
            name: w.name,
            instructions: w.instructions || '',
            isLocked: Boolean(w.isLocked),
            projectCount: w.projectCount || 0,
            fileCount: w.fileCount || 0,
            noteCount: w.noteCount || 0,
            createdAt: w.createdAt,
            updatedAt: w.updatedAt,
        };
    }
}

/**
 * Restore the device-local "entered container" on load. A saved project implies
 * its workspace; a bare saved workspace restores just that. Stale ids (deleted
 * since) are dropped. If the active conversation doesn't belong to the restored
 * container, it's cleared so the container's view shows instead of a stray chat.
 */
function restoreActiveContainer() {
    const savedProject = UiPrefs.get('activeProject');
    const savedWorkspace = UiPrefs.get('activeWorkspace');

    if (savedProject && state.projects[savedProject]) {
        state.activeProjectId = savedProject;
        state.activeWorkspaceId = state.projects[savedProject].workspaceId || null;
    } else if (savedWorkspace && state.workspaces[savedWorkspace]) {
        state.activeWorkspaceId = savedWorkspace;
        state.activeProjectId = null;
    } else {
        state.activeProjectId = null;
        state.activeWorkspaceId = null;
    }

    // Persist the reconciled state (clears any stale stored ids).
    UiPrefs.set('activeProject', state.activeProjectId);
    UiPrefs.set('activeWorkspace', state.activeWorkspaceId);

    const convo = getActiveConversation();
    if (convo) {
        const inContainer = state.activeProjectId
            ? convo.projectId === state.activeProjectId
            : (state.activeWorkspaceId ? convo.workspaceId === state.activeWorkspaceId : false);
        if (!inContainer && (state.activeProjectId || state.activeWorkspaceId)) {
            // 'none': boot is ESTABLISHING the active conversation, not switching
            // away from one — there is no outgoing draft to preserve.
            setActiveConversation(null, { outgoing: 'none' });
        }
    }

    // Initial main-area view (WR-07): resume the active chat, else the active
    // container page, else the Chats list.
    if (state.activeConversationId) {
        state.ui.mainView = { type: 'chat', id: state.activeConversationId };
    } else if (state.activeProjectId) {
        state.ui.mainView = { type: 'project', id: state.activeProjectId };
    } else if (state.activeWorkspaceId) {
        state.ui.mainView = { type: 'workspace', id: state.activeWorkspaceId };
    } else {
        state.ui.mainView = { type: 'chats' };
    }
}

function pickActivePersona() {
    const personas = getActivePersonas();
    if (personas.length === 0) {
        state.activePersonaId = null;
        return;
    }
    const mostRecent = personas.reduce((a, b) =>
        (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a
    );
    state.activePersonaId = mostRecent.id;
}

function pickActiveConversation() {
    const convos = Object.values(state.conversations);
    // 'none' on both: this runs during init, so there is no conversation being
    // left and no draft to carry — see setActiveConversation.
    if (convos.length === 0) {
        setActiveConversation(null, { outgoing: 'none' });
        return;
    }
    const mostRecent = convos.reduce((a, b) =>
        conversationActivityAt(b) > conversationActivityAt(a) ? b : a
    );
    setActiveConversation(mostRecent.id, { outgoing: 'none' });

    // Boot is the commonest way into the app, and without this the resumed
    // chat reads "~0 — estimated" however much it has actually spent, until
    // the user switches away and back (U-04).
    loadUsage(mostRecent.id).then((current) => { if (current) updateStatusBar(); });
}

// ===== Settings Management =====

/**
 * Update only settings-related UI elements (not conversation)
 * Used by auto-save to avoid re-rendering messages and causing flicker
 */
/**
 * Say which of the two naming paths is actually in use (AX-02).
 *
 * A standing warning would be the wrong shape here: not having an aux model is
 * a legitimate configuration, not a fault, and the feature works without one.
 * But "it silently used the worse path" is exactly how a user ends up thinking
 * the feature is broken — so the setting states what it is doing right now,
 * where they are already looking at it, and names the one action that changes
 * it. Nothing nags, nothing is silent.
 */
function syncAutoTitleSource() {
    const el = elements.autoTitleSource;
    if (!el) return;
    if (state.settings.autoTitle === false) {
        el.textContent = t('settings.automation.autoTitleOff', {}, 'Off');
        return;
    }
    const makeStrong = (text) => {
        const s = document.createElement('strong');
        s.textContent = text;
        return s;
    };
    const aux = state.settings.auxModel;
    if (!aux) {
        renderInlineTemplate(
            el,
            t('settings.automation.autoTitleFirstMsg', {}, 'Using {preview} · pick an aux model in {models}.'),
            {
                preview: () => makeStrong(t('settings.automation.firstMsgPreview', {}, 'first-message preview')),
                models: () => makeStrong(t('nav.models', {}, 'Models')),
            }
        );
        return;
    }
    const known = (state.settings.customModels[aux.provider] || []).find(m => m.id === aux.model);
    const label = known ? known.name : aux.model;
    renderInlineTemplate(
        el,
        t('settings.automation.autoTitleAux', {}, 'Using aux model {model}.'),
        { model: () => makeStrong(label) }
    );
}

/**
 * Say how avatar expressions are currently controlled (main model vs aux model)
 * without leaking internal tag syntax into the setting description.
 */
function syncAuxExpressionsSource() {
    const el = elements.auxExpressionsSource;
    if (!el) return;
    const makeStrong = (text) => {
        const s = document.createElement('strong');
        s.textContent = text;
        return s;
    };
    if (!state.settings.auxExpressions) {
        el.replaceChildren(makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')));
        return;
    }
    const aux = state.settings.auxModel;
    if (!aux) {
        renderInlineTemplate(
            el,
            t('settings.automation.auxExprPickAux', {}, '{main} · pick an aux model in {models} to switch.'),
            {
                main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')),
                models: () => makeStrong(t('nav.models', {}, 'Models')),
            }
        );
        return;
    }
    const known = (state.settings.customModels[aux.provider] || []).find(m => m.id === aux.model);
    const label = known ? known.name : aux.model;
    if (!state.apiKeyStatus[aux.provider]?.hasKey) {
        renderInlineTemplate(
            el,
            t('settings.automation.auxExprAddKey', {}, '{main} · add an API key for {model} to switch.'),
            {
                main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')),
                model: label,
            }
        );
        return;
    }
    renderInlineTemplate(
        el,
        t('settings.automation.auxExprUsingAux', {}, '{aux} ({model})'),
        {
            aux: () => makeStrong(t('settings.automation.usingAuxModel', {}, 'Using aux model')),
            model: label,
        }
    );
}

function memoryWriteModeShortLabel(mode) {
    if (mode === 'main_only') return t('settings.automation.memoryModeMainOnly', {}, 'Main only');
    if (mode === 'readonly') return t('settings.automation.memoryModeReadOnly', {}, 'Read-only');
    return t('settings.automation.memoryModeHybrid', {}, 'Hybrid');
}

function syncMemoryWriteModeControls() {
    const mode = ['hybrid', 'main_only', 'readonly'].includes(state.settings.memoryWriteMode)
        ? state.settings.memoryWriteMode
        : 'hybrid';
    if (elements.memoryWriteModeButtons) {
        elements.memoryWriteModeButtons.querySelectorAll('[data-memory-write-mode]').forEach((btn) => {
            const active = btn.dataset.memoryWriteMode === mode;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
    }
    if (elements.memoryAutoTidyToggle) {
        elements.memoryAutoTidyToggle.checked = Boolean(state.settings.memoryAutoTidy);
    }

    const el = elements.memoryWriteModeSource;
    if (!el) return;
    const makeStrong = (txt) => {
        const s = document.createElement('strong');
        s.textContent = txt;
        return s;
    };

    if (mode === 'readonly') {
        renderInlineTemplate(
            el,
            t('settings.automation.memorySourceReadOnly', {}, '{paused} — existing memories remain searchable and readable.'),
            { paused: () => makeStrong(t('settings.automation.memoryPausedBold', {}, 'Paused')) }
        );
        return;
    }
    if (mode === 'main_only') {
        renderInlineTemplate(
            el,
            t('settings.automation.memorySourceMainOnly', {}, '{main} (background extraction off)'),
            { main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')) }
        );
        return;
    }

    const aux = state.settings.auxModel;
    if (!aux || !aux.provider || !aux.model) {
        renderInlineTemplate(
            el,
            t('settings.automation.memorySourceHybridNoAux', {}, '{main} · pick an aux model in {models} to enable background extraction.'),
            {
                main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')),
                models: () => makeStrong(t('nav.models', {}, 'Models')),
            }
        );
        return;
    }
    const known = (state.settings.customModels[aux.provider] || []).find((m) => m.id === aux.model);
    const label = known ? known.name : aux.model;
    if (!state.apiKeyStatus[aux.provider]?.hasKey) {
        renderInlineTemplate(
            el,
            t('settings.automation.memorySourceHybridNoKey', {}, '{main} · add an API key for {model} to enable background extraction.'),
            {
                main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')),
                model: label,
            }
        );
        return;
    }
    renderInlineTemplate(
        el,
        t('settings.automation.memorySourceHybridAux', {}, '{main} + {aux} ({model})'),
        {
            main: () => makeStrong(t('settings.automation.usingMainModel', {}, 'Using main model')),
            aux: () => makeStrong(t('settings.automation.usingAuxModel', {}, 'Using aux model')),
            model: label,
        }
    );
}

function syncPersonaMemoryWriteModeControl() {
    const sel = elements.personaMemoryWriteMode;
    const descEl = elements.personaMemoryWriteModeDesc;
    const row = elements.personaMemoryWriteModeRow;
    if (!sel) return;

    const persona = getActivePersona();
    const memoryOn = personaMemoryBase(persona);
    const rawOverride = persona?.modelConfig?.memoryWriteMode;
    const selected = ['hybrid', 'main_only', 'readonly'].includes(rawOverride) ? rawOverride : '';
    const accountDefault = ['hybrid', 'main_only', 'readonly'].includes(state.settings.memoryWriteMode)
        ? state.settings.memoryWriteMode
        : 'hybrid';
    const accountLabel = memoryWriteModeShortLabel(accountDefault);

    const opts = [
        {
            value: '',
            label: t('persona.capabilities.memoryModeInheritOption', { mode: accountLabel }, `Inherit (${accountLabel})`),
        },
        {
            value: 'hybrid',
            label: t('persona.capabilities.memoryModeHybridOption', {}, 'Hybrid (main + aux)'),
        },
        {
            value: 'main_only',
            label: t('persona.capabilities.memoryModeMainOnlyOption', {}, 'Main model only'),
        },
        {
            value: 'readonly',
            label: t('persona.capabilities.memoryModeReadOnlyOption', {}, 'Read-only (paused)'),
        },
    ];
    sel.innerHTML = opts.map((o) =>
        `<option value="${escapeHtml(o.value)}"${o.value === selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`
    ).join('');
    sel.disabled = !memoryOn;
    if (row) row.classList.toggle('is-disabled', !memoryOn);

    if (descEl) {
        if (selected === 'hybrid') {
            descEl.textContent = t(
                'persona.capabilities.memoryWriteModeHybridDesc',
                {},
                'Main model saves explicit requests mid-chat; aux model distills enduring facts after chat idle.'
            );
        } else if (selected === 'main_only') {
            descEl.textContent = t(
                'persona.capabilities.memoryWriteModeMainOnlyDesc',
                {},
                "Only this persona's main chat model saves memories; background extraction is off."
            );
        } else if (selected === 'readonly') {
            descEl.textContent = t(
                'persona.capabilities.memoryWriteModeReadOnlyDesc',
                {},
                'Existing memories load and remain searchable, while saving or deleting memories is paused.'
            );
        } else {
            descEl.textContent = t(
                'persona.capabilities.memoryWriteModeInheritDesc',
                { mode: accountLabel },
                `Uses your account default in Settings (${accountLabel}) when set to Inherit.`
            );
        }
    }
}

function syncActiveFileTurnsStepper(raw) {
    const input = elements.activeFileTurns;
    if (!input) return 1;
    let v = parseInt(raw, 10);
    if (!Number.isFinite(v)) v = CONFIG.defaults.activeFileTurns;
    v = Math.max(0, Math.min(20, v));
    input.value = v;
    const dec = document.getElementById('activeFileTurnsDec');
    const inc = document.getElementById('activeFileTurnsInc');
    const unit = document.getElementById('activeFileTurnsUnit');
    if (dec) dec.disabled = v <= 0;
    if (inc) inc.disabled = v >= 20;
    if (unit) {
        unit.textContent = v === 0
            ? t('common.off', {}, 'Off')
            : tp('common.turn', v, {}, { one: '{count} turn', other: '{count} turns' });
    }
    return v;
}

function syncActiveMediaTurnsStepper(raw) {
    const input = elements.activeMediaTurns;
    if (!input) return 2;
    let v = parseInt(raw, 10);
    if (!Number.isFinite(v)) v = CONFIG.defaults.activeMediaTurns;
    v = Math.max(0, Math.min(10, v));
    input.value = v;
    const dec = document.getElementById('activeMediaTurnsDec');
    const inc = document.getElementById('activeMediaTurnsInc');
    const unit = document.getElementById('activeMediaTurnsUnit');
    if (dec) dec.disabled = v <= 0;
    if (inc) inc.disabled = v >= 10;
    if (unit) {
        unit.textContent = v === 0
            ? t('common.off', {}, 'Off')
            : tp('common.turn', v, {}, { one: '{count} turn', other: '{count} turns' });
    }
    return v;
}

function updateSettingsUI() {
    // Which naming path is in use can change from the MODELS view (designating
    // an aux model), which repaints the settings surface rather than the whole
    // UI — so this belongs here as well as in updateUI().
    syncAutoTitleSource();
    syncAuxExpressionsSource();
    syncMemoryWriteModeControls();
    syncPersonaMemoryWriteModeControl();

    const persona = getActivePersona();

    // Update header with assistant name
    const headerName = document.querySelector('.assistant-name');
    if (headerName) {
        headerName.textContent = personaDisplayName(persona);
    }

    // Update model display
    const modelDisplay = document.querySelector('.model-display');
    if (modelDisplay) {
        const modelConfig = getActiveModelConfig();
        modelDisplay.textContent = getModelDisplayName(modelConfig.model);
    }

    // Update status bar
    updateStatusBar();

    // Keep the Models catalog's key badges current while it's open (e.g. a
    // key was just typed — the optimistic hasKey update lands on this path).
    if ((state.ui.mainView || {}).type === 'models') renderModelsCatalog();
    if ((state.ui.mainView || {}).type === 'usage') refreshUsageDashboardView();
}

// ===== UI Updates =====
async function updateUI() {
    const persona = getActivePersona();
    const modelConfig = getActiveModelConfig();

    // The active model/provider live on the layer; the old provider/model
    // <select>s and API-key field are gone (Slice 4). Switching is via catalog
    // cards; the key is provider-owned. Just keep the layer pointing at a valid
    // model (fall back if the active one was removed from its provider).
    ensureActiveModelValid();
    syncComposerCapabilities();
    syncYouTubeDetectBar();
    if (state.pendingAttachments.length > 0) renderAttachmentPreviews();
    elements.systemPrompt.value = persona ? persona.systemPrompt : CONFIG.defaults.systemPrompt;
    // The five named sections (PS-02), basic details, and localized display/card fields.
    syncPersonaSectionFields(persona);
    syncAvatarModeControls();
    if (elements.activeFileTurns) syncActiveFileTurnsStepper(state.settings.activeFileTurns);
    if (elements.activeMediaTurns) syncActiveMediaTurnsStepper(state.settings.activeMediaTurns);
    if (elements.autoTitleToggle) elements.autoTitleToggle.checked = state.settings.autoTitle !== false;
    syncAutoTitleSource();
    if (elements.auxExpressionsToggle) elements.auxExpressionsToggle.checked = Boolean(state.settings.auxExpressions);
    syncAuxExpressionsSource();
    syncMemoryWriteModeControls();
    renderComposerMemoryBgBanner();

    // Model params are shown/edited in the per-model detail view (Slice 5), not
    // a static section here — nothing to load into on a general updateUI.

    // Reflect avatar size (presets + slider) and position (presets) into the UI.
    syncAvatarSizeControls();
    syncAvatarPositionControls();

    // Reflect appearance prefs (theme / accent / chat width) into the controls.
    syncAppearanceControls();
    if (elements.uiLanguageSelect) {
        populateLanguageSelect(elements.uiLanguageSelect, state.settings.uiLanguage || 'auto');
    }

    // Reflect the active persona's model-settings mode (persona editor toggle).
    syncPersonaModelModeControls();
    // Reflect the persona's file-tools base default + the composer toggle
    // (effective state depends on both persona base and per-chat override).
    syncPersonaToolsBaseControl();
    syncToolsToggle();
    syncMemoryToggle();
    syncChatRefToggle();
    syncBrowseSolierToggle();
    syncWebSearchToggle();
    syncImageGenToggle();
    syncLocationIndicator();
    // Reflect the persona's prompt preset choice (inherits account default when unset).
    syncPersonaPresetControl();

    // Keep the Models catalog current (Active badge, key badges) while open.
    if ((state.ui.mainView || {}).type === 'models') renderModelsCatalog();
    if ((state.ui.mainView || {}).type === 'usage') refreshUsageDashboardView();

    // Update header (inside a chat, respect the thread's locked host or archive state)
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const headerPersona = inChat ? getConversationPersona() : persona;
    elements.headerAssistantName.textContent = headerPersona
        ? personaDisplayName(headerPersona)
        : t('chat.formerPersona', {}, 'Former persona');
    setModelIndicator(getModelDisplayName(modelConfig.model));
    syncPersonaEditTitle();

    // Reflect the active workspace in the top-bar chip + sidebar scope.
    updateWorkspaceUI();

    // Update avatar preview in settings (async - loads from IndexedDB)
    await updateAvatarPreview();

    // Update floating/stage avatars and user profile picture surfaces
    syncUserProfileAvatarUI();
    await updateFloatingAvatar();

    // Update status bar
    updateStatusBar();

    // Update expression list (async - loads from IndexedDB)
    await renderExpressionList();

    // Update send button state
    updateSendButtonState();

    // Render conversation
    renderConversation();

    // Update sidebar lists
    renderConversationList();
}

// ===== Persona editor: the avatar card + field counters =====
// Both are pure reflections of the active persona into the editor panel, called
// from updateUI. (The per-model detail view that used to be described here lives
// in js/views/models.js — renderModelDetail.)

function updateAvatarPreview() {
    syncPersonaEditorPreview();
}


// ===== Expression Management =====
/**
 * Render the persona's expression set as a grid of face tiles. Image-first:
 * the art is the point, so each slot shows the actual expression image at a
 * size you can judge, reusing the persona-card portrait language. Slots with
 * no image show their emoji and read as "unfilled" so gaps are obvious.
 */
async function renderExpressionList() {
    const list = elements.expressionList;
    list.innerHTML = '';

    const persona = getActivePersona();
    const expressions = persona ? persona.expressions : CONFIG.defaultExpressions;

    const cacheBust = persona && persona.updatedAt ? `?v=${persona.updatedAt}` : '';
    const avatarUrl = persona && persona.avatarFilename
        ? `${API.avatars.getUrl(persona.id)}${cacheBust}`
        : null;
    for (const [name, expr] of Object.entries(expressions)) {
        const hasImage = !!(persona && expr.imageKey);
        // Three states worth distinguishing visually: has its own art, falls
        // back to the avatar + badge, or is a genuinely empty slot (dashed).
        const fallbackClass = hasImage ? '' : (avatarUrl ? ' fallback-avatar' : ' no-image');
        const item = document.createElement('div');
        item.className = `expression-slot${fallbackClass}`;
        item.setAttribute('role', 'button');
        item.tabIndex = 0;
        item.title = t('expression.editItemTitle', { name }, `Edit "${name}"`);
        item.onclick = () => openExpressionModal(name);
        item.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openExpressionModal(name);
            }
        };

        // Mirrors exactly what the chat will render for this expression:
        // its own art if it has any, otherwise the default avatar wearing the
        // emoji as a mood badge, otherwise the bare emoji.
        let face;
        if (hasImage) {
            face = `<img src="${API.avatars.getExpressionUrl(persona.id, name)}${cacheBust}" alt="${escapeHtml(name)}">`;
        } else if (avatarUrl) {
            face = `<img src="${avatarUrl}" alt="${escapeHtml(name)}">
                    <span class="expression-slot-badge">${expr.emoji || '🙂'}</span>`;
        } else {
            face = `<span class="expression-slot-emoji">${expr.emoji || '🙂'}</span>`;
        }

        item.innerHTML = `
            <div class="expression-slot-face">${face}</div>
            <span class="expression-slot-name">${escapeHtml(name)}</span>
            ${name === CONFIG.generatingExpression ? `<span class="expression-slot-tag">${escapeHtml(t('expression.autoSlotTag', {}, 'auto'))}</span>` : ''}
        `;

        list.appendChild(item);
    }
}

let editingExpression = null;
let activeExpressionModalTab = 'browse';
const MAX_CHARACTER_EXPRESSIONS = 48;

function setExpressionModalTab(tab, { focusTab = false } = {}) {
    activeExpressionModalTab = tab === 'custom' ? 'custom' : 'browse';
    const isBrowse = activeExpressionModalTab === 'browse';

    if (elements.expressionTabBrowse) {
        elements.expressionTabBrowse.setAttribute('aria-selected', String(isBrowse));
        elements.expressionTabBrowse.tabIndex = isBrowse ? 0 : -1;
        elements.expressionTabBrowse.classList.toggle('active', isBrowse);
    }
    if (elements.expressionTabCustom) {
        elements.expressionTabCustom.setAttribute('aria-selected', String(!isBrowse));
        elements.expressionTabCustom.tabIndex = !isBrowse ? 0 : -1;
        elements.expressionTabCustom.classList.toggle('active', !isBrowse);
    }
    if (elements.expressionBrowsePane) elements.expressionBrowsePane.hidden = !isBrowse;
    if (elements.expressionCustomPane) elements.expressionCustomPane.hidden = isBrowse;

    if (elements.expressionLibraryCount) elements.expressionLibraryCount.hidden = !isBrowse;
    if (elements.doneExpressionLibraryBtn) elements.doneExpressionLibraryBtn.hidden = !isBrowse;
    if (elements.saveExpressionBtn) elements.saveExpressionBtn.hidden = isBrowse;
    if (elements.deleteExpressionBtn) {
        const showDelete = !isBrowse && Boolean(editingExpression) && editingExpression !== CONFIG.generatingExpression;
        elements.deleteExpressionBtn.style.display = showDelete ? 'block' : 'none';
    }

    if (isBrowse) {
        renderExpressionLibraryGrid();
    }
    if (focusTab) {
        (isBrowse ? elements.expressionTabBrowse : elements.expressionTabCustom)?.focus();
    }
}

function renderExpressionLibraryGrid() {
    const grid = elements.expressionLibraryGrid;
    if (!grid) return;

    const persona = getActivePersona();
    const expressions = persona ? (persona.expressions || {}) : {};
    const activeCharCount = Object.keys(expressions).filter((k) => k !== CONFIG.generatingExpression).length;

    if (elements.expressionLibraryCount) {
        elements.expressionLibraryCount.textContent = t(
            'expression.activeCount',
            { count: formatLocaleNumber(activeCharCount) },
            `${formatLocaleNumber(activeCharCount)} active`,
        );
    }

    const query = elements.expressionLibrarySearch ? elements.expressionLibrarySearch.value : '';
    const groups = filterExpressionLibrary(query, (g) => t(g.nameKey, {}, g.name));
    if (groups.length === 0) {
        grid.innerHTML = `<p class="expr-library-empty">${escapeHtml(t('expression.emptySearch', {}, 'No matching expressions — switch to Custom to add your own.'))}</p>`;
        return;
    }

    const hasArtTitle = t('expression.hasArtBadgeTitle', {}, 'Has custom portrait art');
    let html = '';
    for (const group of groups) {
        const chips = group.items.map((item) => {
            const isOn = Object.prototype.hasOwnProperty.call(expressions, item.id);
            const hasArt = Boolean(isOn && expressions[item.id]?.imageKey);
            return `<button type="button" class="expr-vocab-chip${isOn ? ' is-on' : ''}${hasArt ? ' has-art' : ''}" aria-pressed="${isOn}" data-expr-vocab-id="${escapeHtml(item.id)}">`
                + `<span class="expr-vocab-emoji" aria-hidden="true">${escapeHtml(item.emoji)}</span>`
                + `<span class="expr-vocab-name">${escapeHtml(item.id)}</span>`
                + (hasArt ? `<span class="expr-vocab-art-dot" title="${escapeHtml(hasArtTitle)}" aria-hidden="true"></span>` : '')
                + `<span class="expr-vocab-check" aria-hidden="true">${isOn ? '✓' : '+'}</span>`
                + `</button>`;
        }).join('');
        html += `<div class="expr-library-group" role="group" aria-label="${escapeHtml(group.label)}">`
            + `<div class="expr-library-group-title">${escapeHtml(group.label)}</div>`
            + `<div class="expr-library-chips">${chips}</div>`
            + `</div>`;
    }
    const prevScroll = grid.scrollTop;
    grid.innerHTML = html;
    grid.scrollTop = prevScroll;
}

async function toggleLibraryExpression(id) {
    const found = findLibraryExpression(id);
    const persona = getActivePersona();
    if (!found || !persona) return;

    const current = persona.expressions || {};
    const isOn = Object.prototype.hasOwnProperty.call(current, id);

    if (!isOn) {
        const charCount = Object.keys(current).filter((k) => k !== CONFIG.generatingExpression).length;
        if (charCount >= MAX_CHARACTER_EXPRESSIONS) {
            showToast(
                t('expression.maxLimitToast', { max: MAX_CHARACTER_EXPRESSIONS }, `A persona can have up to ${MAX_CHARACTER_EXPRESSIONS} expressions.`),
                { type: 'warning' },
            );
            return;
        }
        const newExpressions = {
            ...current,
            [id]: { emoji: found.item.emoji, imageKey: '' },
        };
        persona.expressions = newExpressions;
        persona.updatedAt = Date.now();
        renderExpressionLibraryGrid();
        await renderExpressionList();
        updateSystemPromptExpressions();
        try {
            await trackSave(API.personas.update(persona.id, { expressions: newExpressions }));
        } catch (err) {
            console.error('Failed to add library expression:', err);
            displayError(err, { action: t('errors.actions.saveExpression', {}, 'save expression') });
        }
        return;
    }

    const charCount = Object.keys(current).filter((k) => k !== CONFIG.generatingExpression).length;
    if (charCount <= 1) {
        showToast(t('expression.minOneToast', {}, 'A persona needs at least one expression.'), { type: 'warning' });
        return;
    }

    const existing = current[id];
    const hadImageKey = existing?.imageKey || '';
    if (hadImageKey) {
        const ok = await confirmDialog({
            title: t('expression.deleteTitle', {}, 'Delete expression?'),
            body: t('expression.deleteBodyWithImage', { name: id }, `"${id}" and its uploaded image will be removed from this persona. This can't be undone.`),
            confirmLabel: t('common.delete', {}, 'Delete'),
            danger: true,
        });
        if (!ok) return;
    }

    const newExpressions = { ...persona.expressions };
    delete newExpressions[id];
    persona.expressions = newExpressions;
    persona.updatedAt = Date.now();
    renderExpressionLibraryGrid();
    await renderExpressionList();
    await updateFloatingAvatar();
    updateSystemPromptExpressions();

    try {
        await trackSave(API.personas.update(persona.id, { expressions: newExpressions }));
        if (hadImageKey && !String(hadImageKey).startsWith('builtin:')) {
            try {
                await API.avatars.deleteExpression(persona.id, id);
            } catch { /* already pruned by update — non-fatal */ }
        }
    } catch (err) {
        console.error('Failed to remove library expression:', err);
        displayError(err, { action: t('errors.actions.deleteExpression', {}, 'delete expression') });
    }
}

async function openExpressionModal(name = null) {
    editingExpression = name;

    // Reset temp state
    if (state.tempExpressionPreviewUrl) {
        URL.revokeObjectURL(state.tempExpressionPreviewUrl);
    }
    state.tempExpressionBlob = null;
    state.tempExpressionPreviewUrl = '';
    state.tempExpressionCleared = false;

    const persona = getActivePersona();
    const expressions = persona ? persona.expressions : {};

    if (name && expressions[name]) {
        const expr = expressions[name];
        const isReserved = name === CONFIG.generatingExpression;
        elements.expressionModalDialog?.classList.add('is-editing-slot');
        if (elements.expressionModalTabs) elements.expressionModalTabs.hidden = true;
        elements.expressionModalTitle.textContent = t('expression.editTitle', {}, 'Edit expression');
        elements.expressionName.value = name;
        elements.expressionName.disabled = isReserved;
        elements.expressionEmoji.value = expr.emoji;

        // Server URL for the expression image (cache-busted).
        if (persona && expr.imageKey) {
            const cacheBust = persona.updatedAt ? `?v=${persona.updatedAt}` : '';
            const imageUrl = `${API.avatars.getExpressionUrl(persona.id, name)}${cacheBust}`;
            elements.expressionImagePreview.innerHTML = `<img src="${imageUrl}" alt="${escapeHtml(name)}">`;
        } else {
            elements.expressionImagePreview.innerHTML = `<span class="preview-placeholder">${escapeHtml(t('common.noImage', {}, 'No image'))}</span>`;
        }
        setExpressionModalTab('custom');
    } else {
        elements.expressionModalDialog?.classList.remove('is-editing-slot');
        if (elements.expressionModalTabs) elements.expressionModalTabs.hidden = false;
        elements.expressionModalTitle.textContent = t('expression.addTitlePlural', {}, 'Add expressions');
        elements.expressionName.value = '';
        elements.expressionName.disabled = false;
        elements.expressionEmoji.value = '';
        elements.expressionImagePreview.innerHTML = `<span class="preview-placeholder">${escapeHtml(t('common.noImage', {}, 'No image'))}</span>`;
        if (elements.expressionLibrarySearch) {
            elements.expressionLibrarySearch.value = '';
            elements.expressionLibrarySearch.placeholder = t(
                'expression.searchCountPlaceholder',
                { count: formatLocaleNumber(EXPRESSION_LIBRARY_COUNT) },
                `Search ${formatLocaleNumber(EXPRESSION_LIBRARY_COUNT)} expressions & poses…`,
            );
        }
        setExpressionModalTab('browse');
    }

    elements.expressionModal.classList.add('visible');
    const initialFocus = (name && expressions[name])
        ? (elements.expressionName.disabled ? elements.expressionEmoji : elements.expressionName)
        : (elements.expressionLibrarySearch || elements.expressionTabBrowse);
    activateModalFocus(elements.expressionModal, {
        onClose: closeExpressionModal,
        initialFocus,
    });
}

function closeExpressionModal() {
    elements.expressionModal.classList.remove('visible');
    deactivateModalFocus(elements.expressionModal);
    elements.expressionName.disabled = false;
    editingExpression = null;

    // Clean up temp resources
    if (state.tempExpressionPreviewUrl) {
        URL.revokeObjectURL(state.tempExpressionPreviewUrl);
    }
    state.tempExpressionBlob = null;
    state.tempExpressionPreviewUrl = '';
    state.tempExpressionCleared = false;
}

async function saveExpression() {
    const name = editingExpression === CONFIG.generatingExpression
        ? CONFIG.generatingExpression
        : elements.expressionName.value.trim().toLowerCase();
    const emoji = elements.expressionEmoji.value.trim() || '😊';

    if (!name) {
        showToast(t('expression.enterNameToast', {}, 'Enter an expression name.'), { type: 'warning' });
        return;
    }
    // The name is interpolated into the model's expression protocol AND used as
    // a filename + URL segment by the avatar routes, so all three agree on this
    // charset. No spaces: the image endpoints reject them, which would leave the
    // expression permanently unable to hold art.
    if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(name)) {
        showToast(t('expression.invalidNameToast', {}, 'Use letters, numbers, hyphens, or underscores (no spaces, up to 31 characters).'), { type: 'warning' });
        return;
    }
    if (name === CONFIG.generatingExpression && editingExpression !== CONFIG.generatingExpression) {
        showToast(t('expression.reservedNameToast', { name: CONFIG.generatingExpression }, `"${CONFIG.generatingExpression}" is reserved for the live response state.`), { type: 'warning' });
        return;
    }

    const persona = getActivePersona();
    if (!persona) {
        showToast(t('expression.noActivePersonaToast', {}, 'No active persona'), { type: 'warning' });
        return;
    }

    const oldExpr = editingExpression ? persona.expressions[editingExpression] : null;
    const oldImageKey = oldExpr?.imageKey || '';
    const isRename = editingExpression && editingExpression !== name;

    // Build the new expressions object. imageKey is preserved from the old
    // entry unless the user uploaded a new image, cleared it, or renamed
    // (rename-with-image is not preserved in this iteration — user re-uploads).
    const newExpressions = { ...persona.expressions };
    if (isRename) delete newExpressions[editingExpression];
    const initialImageKey = state.tempExpressionCleared
        ? ''
        : (state.tempExpressionBlob || isRename ? '' : oldImageKey);
    newExpressions[name] = { emoji, imageKey: initialImageKey };

    try {
        // 1. Push the metadata change.
        await API.personas.update(persona.id, { expressions: newExpressions });

        // 2. Image-side operations.
        if (state.tempExpressionBlob) {
            const file = new File([state.tempExpressionBlob], `${name}.png`, {
                type: state.tempExpressionBlob.type || 'image/png',
            });
            await API.avatars.uploadExpression(persona.id, name, file);
        }
        if (isRename && oldImageKey) {
            // Old expression renamed; clean up its image file. (We don't
            // preserve it across rename — would require download + re-upload.)
            try {
                await API.avatars.deleteExpression(persona.id, editingExpression);
            } catch (e) { /* file may already be gone — non-fatal */ }
        } else if (state.tempExpressionCleared && oldImageKey) {
            await API.avatars.deleteExpression(persona.id, name);
        }

        // 3. Refetch persona so local state matches server's authoritative
        // imageKey values for each expression.
        const fresh = await API.personas.get(persona.id);
        state.personas[fresh.id] = {
            ...state.personas[fresh.id],
            ...fresh,
            avatarVersion: String(Date.now()),
            expressions: (fresh.expressions && typeof fresh.expressions === 'object')
                ? fresh.expressions
                : newExpressions,
        };
    } catch (err) {
        console.error('Failed to save expression:', err);
        displayError(err, { action: t('errors.actions.saveExpression', {}, 'save expression') });
        return;
    }

    await renderExpressionList();
    closeExpressionModal();
    await updateFloatingAvatar();
    updateAvatarPreview();
    renderRail();
    updateSystemPromptExpressions();
}

async function deleteExpression() {
    if (!editingExpression) return;

    const persona = getActivePersona();
    if (!persona) return;

    if (Object.keys(persona.expressions).length <= 1) {
        showToast(t('expression.minOneToast', {}, 'A persona needs at least one expression.'), { type: 'warning' });
        return;
    }

    // Pin the name: confirming is async now, so don't trust the module-level
    // `editingExpression` to still point at the same thing afterwards.
    const name = editingExpression;
    const expr = persona.expressions[name];

    const ok = await confirmDialog({
        title: t('expression.deleteTitle', {}, 'Delete expression?'),
        body: expr?.imageKey
            ? t('expression.deleteBodyWithImage', { name }, `"${name}" and its uploaded image will be removed from this persona. This can't be undone.`)
            : t('expression.deleteBody', { name }, `"${name}" will be removed from this persona. This can't be undone.`),
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    // Local optimistic delete.
    const newExpressions = { ...persona.expressions };
    delete newExpressions[name];

    try {
        // 1. Persist expression-set change.
        await API.personas.update(persona.id, { expressions: newExpressions });
        // 2. Drop the server-side image file too (best-effort).
        if (expr?.imageKey) {
            try {
                await API.avatars.deleteExpression(persona.id, name);
            } catch (e) { /* file may already be gone — non-fatal */ }
        }
        // 3. Sync local state with the result.
        persona.expressions = newExpressions;
        persona.updatedAt = Date.now();
        persona.avatarVersion = String(Date.now());
    } catch (err) {
        console.error('Failed to delete expression:', err);
        displayError(err, { action: t('errors.actions.deleteExpression', {}, 'delete expression') });
        return;
    }

    await renderExpressionList();
    closeExpressionModal();
    await updateFloatingAvatar();
    updateAvatarPreview();
    renderRail();
}

function updateSystemPromptExpressions() {
    // This could automatically update the system prompt with available expressions
    // For now, we'll leave it manual since users customize their prompts
}

// The add-model modal's other half (fetch/add/grid/close plus refreshAfterModelChange)
// moved to js/views/models.js, which already owned the rest of it. ensureActiveModelValid
// went to js/model-layer.js — it touches only the layer and the catalog, never the DOM.

// ===== Top-bar popovers (P2-U3a) =====
// The positioning/dismissal primitives these all call live in
// components/menus.js; what stays here is each menu's own content.

/**
 * Top-bar avatar options popover (WR-10): show/hide toggle + size and corner
 * presets, with a link to the full Avatar Display settings. Replaces the old
 * click-to-toggle behavior of the avatar button (and the top-bar gear — the
 * general Settings section lives on the rail now).
 */
function showAvatarMenu(anchorEl) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const menu = document.createElement('div');
    menu.className = 'context-menu avatar-menu';

    const renderMenuContent = () => {
        const mode = getAvatarMode();
        const modes = [
            ['stage', t('settings.avatar.modeStage', {}, 'Stage')],
            ['inline', t('settings.avatar.modeInline', {}, 'Inline')],
            ['floating', t('settings.avatar.modeFloating', {}, 'Floating')],
            ['off', t('settings.avatar.modeOff', {}, 'Off')],
        ];
        const compactSizes = [
            ['small', t('avatarMenu.sizeSmall', {}, 'S')],
            ['medium', t('avatarMenu.sizeMedium', {}, 'M')],
            ['large', t('avatarMenu.sizeLarge', {}, 'L')],
        ];
        const floatingSizes = [
            ...compactSizes,
            ['xlarge', t('avatarMenu.sizeXLarge', {}, 'XL')],
        ];
        const corners = [
            ['top-left', '↖', t('avatarMenu.posTopLeft', {}, 'Position top left')],
            ['top-right', '↗', t('avatarMenu.posTopRight', {}, 'Position top right')],
            ['bottom-left', '↙', t('avatarMenu.posBottomLeft', {}, 'Position bottom left')],
            ['bottom-right', '↘', t('avatarMenu.posBottomRight', {}, 'Position bottom right')],
        ];

        const activeCompactSize = mode === 'inline'
            ? (state.settings.inlineAvatarSize || 'large')
            : (state.settings.stageAvatarSize || 'medium');

        let controlsHtml = '';
        if (mode === 'stage' || mode === 'inline') {
            controlsHtml = `
                <div class="context-menu-separator"></div>
                <div class="context-menu-label">${escapeHtml(t('avatarMenu.size', {}, 'Size'))}</div>
                <div class="avatar-menu-row compact-size-buttons">
                    ${compactSizes.map(([s, label]) =>
                        `<button class="size-preset-btn${activeCompactSize === s ? ' active' : ''}" data-compact-size="${s}" type="button">${escapeHtml(label)}</button>`).join('')}
                </div>
            `;
        } else if (mode === 'floating') {
            controlsHtml = `
                <div class="context-menu-separator"></div>
                <div class="context-menu-label">${escapeHtml(t('avatarMenu.size', {}, 'Size'))}</div>
                <div class="avatar-menu-row size-preset-buttons">
                    ${floatingSizes.map(([s, label]) =>
                        `<button class="size-preset-btn${state.settings.avatarSize === s ? ' active' : ''}" data-size="${s}" type="button">${escapeHtml(label)}</button>`).join('')}
                </div>
                <div class="context-menu-label">${escapeHtml(t('avatarMenu.position', {}, 'Position'))}</div>
                <div class="avatar-menu-row position-preset-buttons">
                    ${corners.map(([pos, glyph, ariaLabel]) =>
                        `<button class="position-preset-btn${state.settings.avatarPosition === pos ? ' active' : ''}" data-position="${pos}" type="button" aria-label="${escapeHtml(ariaLabel).replace(/"/g, '&quot;')}">${glyph}</button>`).join('')}
                </div>
            `;
        }

        const scrollSyncHtml = (mode === 'stage' || mode === 'floating')
            ? `
                <button class="context-menu-item avatar-menu-toggle" data-avatar-scroll-sync type="button">
                    <span>${escapeHtml(t('avatarMenu.scrollSync', {}, 'Sync on scroll'))}</span>
                    <span class="avatar-menu-check${state.settings.avatarScrollSync !== false ? '' : ' off'}">✓</span>
                </button>
            `
            : '';

        menu.innerHTML = `
            <div class="context-menu-label">${escapeHtml(t('avatarMenu.displayMode', {}, 'Avatar display'))}</div>
            <div class="avatar-menu-row avatar-mode-row">
                ${modes.map(([m, label]) =>
                    `<button class="avatar-mode-pill${mode === m ? ' active' : ''}" data-menu-mode="${m}" type="button">${escapeHtml(label)}</button>`).join('')}
            </div>
            ${controlsHtml}
            ${scrollSyncHtml}
            <div class="context-menu-separator"></div>
            <button class="context-menu-item" data-avatar-settings type="button">${escapeHtml(t('avatarMenu.allSettings', {}, 'All avatar settings…'))}</button>
        `;

        menu.querySelectorAll('[data-menu-mode]').forEach(btn => {
            btn.addEventListener('click', async () => {
                await setAvatarMode(btn.dataset.menuMode);
                renderMenuContent();
                positionPopover(menu, anchorEl, 'right');
            });
        });
        menu.querySelectorAll('[data-compact-size]').forEach(btn => {
            btn.addEventListener('click', async () => {
                if (getAvatarMode() === 'inline') await setInlineAvatarSize(btn.dataset.compactSize);
                else await setStageAvatarSize(btn.dataset.compactSize);
                renderMenuContent();
            });
        });
        menu.querySelectorAll('.size-preset-btn[data-size]').forEach(btn => {
            btn.addEventListener('click', async () => {
                await setAvatarSize(btn.dataset.size);
                renderMenuContent();
            });
        });
        menu.querySelectorAll('.position-preset-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                await setAvatarPosition(btn.dataset.position);
                renderMenuContent();
            });
        });
        const syncBtn = menu.querySelector('[data-avatar-scroll-sync]');
        if (syncBtn) {
            syncBtn.addEventListener('click', async () => {
                await setAvatarScrollSync(!(state.settings.avatarScrollSync !== false));
                renderMenuContent();
            });
        }
        menu.querySelector('[data-avatar-settings]').addEventListener('click', () => {
            menu.remove();
            navigate({ type: 'settings' });
        });
    };

    renderMenuContent();
    positionPopover(menu, anchorEl, 'right');
    attachPopoverOutsideClose(menu, anchorEl);
}

// Message actions (copy / edit / delete / re-run) moved to
// js/chat/message-actions.js, which owns its delegated listener too. They were
// parked here until js/chat/send.js existed; it has since R-05.

// ===== Request Inspector (P2-U4, developer mode) =====

/**
 * Build the same request params a send would, plus the current composer draft
 * as a trailing user message (so the preview reflects what the NEXT turn sends).
 * Note: delegates to buildChatRequest(), which sets state.currentPrefill as a
 * side effect — benign, since it's recomputed on every real send.
 */
function buildPreviewParams() {
    const params = buildChatRequest();
    const draft = elements.messageInput?.value.trim();
    if (draft) {
        params.messages = [...params.messages, { role: 'user', content: draft }];
    }
    return params;
}

/**
 * Open the request inspector: ask the server to assemble (but not send) the
 * exact provider request body, then show it as pretty-printed JSON.
 */
async function previewCurrentRequest() {
    if (!hasActiveModel()) {
        showToast(t('requestPreview.pickModelFirst', {}, 'Pick a model in Models before previewing a request.'), { type: 'warning' });
        return;
    }
    let result;
    try {
        result = await API.chat.preview(buildPreviewParams());
    } catch (err) {
        console.error('Failed to preview request:', err);
        displayError(err, { action: t('errors.actions.previewRequest', {}, 'preview request') });
        return;
    }

    if (elements.requestInspectorMeta) {
        const warn = result.contextWarning ? ` · ⚠ ${result.contextWarning}` : '';
        elements.requestInspectorMeta.textContent = t(
            'requestPreview.metaSummary',
            {
                provider: result.provider,
                model: result.model,
                apiKeyLocation: result.apiKeyLocation,
                warning: warn,
            },
            `POST to ${result.provider} · model ${result.model} · key ${result.apiKeyLocation}${warn}`
        );
    }
    if (elements.requestInspectorJson) {
        elements.requestInspectorJson.textContent = JSON.stringify(result.body, null, 2);
    }
    if (elements.requestInspectorModal) {
        elements.requestInspectorModal.classList.add('visible');
        activateModalFocus(elements.requestInspectorModal, {
            onClose: closeRequestInspectorModal,
            initialFocus: elements.closeRequestInspector,
        });
    }
}

function closeRequestInspectorModal() {
    if (elements.requestInspectorModal) {
        elements.requestInspectorModal.classList.remove('visible');
        deactivateModalFocus(elements.requestInspectorModal);
    }
}

// ===== File Attachment Handling =====

function handleFileAttachment(files) {
    const maxFiles = CONFIG.attachments.maxAttachments;
    const caps = getActiveModelCapabilities();
    const modelLabel = getModelDisplayName(getActiveModelConfig().model)
        || t('common.currentModel', {}, 'the current model');

    for (let i = 0; i < files.length; i++) {
        if (state.pendingAttachments.length >= maxFiles) {
            showToast(
                t('chat.attachLimitToast', { count: maxFiles }, `You can attach up to ${maxFiles} files per message.`),
                { type: 'warning' }
            );
            break;
        }

        const file = files[i];
        const category = getFileCategory(file.type);
        const mediaKind = getAttachmentMediaKind(file.name, file.type);

        if (caps) {
            const support = checkAttachmentSupport(caps, mediaKind, modelLabel);
            if (!support.supported) {
                const reason = support.reasonKey
                    ? t(support.reasonKey, { model: modelLabel }, support.reason)
                    : support.reason;
                showToast(
                    reason || t('chat.fileUnsupportedByModel', { fileName: file.name, model: modelLabel }, `"${file.name}" isn't supported by ${modelLabel}.`),
                    { type: 'warning' }
                );
                continue;
            }
        }

        const maxSize = category === 'image' ? CONFIG.attachments.maxImageSize : CONFIG.attachments.maxFileSize;

        if (file.size > maxSize) {
            const maxMb = Math.round(maxSize / 1024 / 1024);
            showToast(
                t('chat.fileTooLargeMb', { fileName: file.name, maxMb }, `"${file.name}" exceeds the ${maxMb} MB limit.`),
                { type: 'warning' }
            );
            continue;
        }

        const id = crypto.randomUUID();
        const previewUrl = category === 'image' ? URL.createObjectURL(file) : null;

        state.pendingAttachments.push({
            id,
            file,
            previewUrl,
            type: category,
            mediaKind,
            mimeType: file.type || 'application/octet-stream',
            fileName: file.name,
            fileSize: file.size
        });
    }

    renderAttachmentPreviews();
    updateSendButtonState();
}

// ===== Event Listeners =====
function setupEventListeners() {
    // Sidebar toggle (top-bar trigger in chats + inline triggers in section headers)
    if (elements.openSidebar) elements.openSidebar.addEventListener('click', openSidebar);
    document.addEventListener('click', (e) => {
        if (e.target.closest('[data-open-sidebar]')) openSidebar();
    });
    elements.closeSidebar.addEventListener('click', closeSidebar);

    // Chat top-bar identity: click title to rename, click persona avatar/name for options
    if (elements.chatTitleBtn) {
        elements.chatTitleBtn.addEventListener('click', () => {
            if (state.activeConversationId) renameConversationPrompt(state.activeConversationId);
        });
    }
    if (elements.chatPersonaAvatarBtn) {
        elements.chatPersonaAvatarBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showPersonaPopover(elements.chatPersonaAvatarBtn);
        });
    }
    if (elements.chatPersonaBtn) {
        elements.chatPersonaBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showPersonaPopover(elements.chatPersonaBtn);
        });
    }
    if (elements.chatPrivateBtn) {
        elements.chatPrivateBtn.addEventListener('click', () => {
            toggleActiveChatPrivate();
        });
    }

    // Usage counter opens the breakdown modal ("Token Usage (This chat)").
    // Refreshed on open so a panel left closed through several turns is never stale.
    if (elements.statusTokensBtn) {
        elements.statusTokensBtn.addEventListener('click', async () => {
            if (state.activeConversationId) await loadUsage(state.activeConversationId);
            updateStatusBar();
            showUsagePanel();
        });
    }

    // Sidebar resize (desktop drag handle)
    setupSidebarResize();

    // File panel resize (its own desktop drag handle, same gesture)
    FilePanel.setupResize();

    // Resizable settings textboxes (themed bottom drag-bar)
    setupTextareaResizers();

    // Critical banner dismiss (P0-17)
    if (elements.criticalBannerDismiss) {
        elements.criticalBannerDismiss.addEventListener('click', hideCriticalBanner);
    }

    // Section rail → main-area router (Chats/Workspaces).
    if (elements.railNewChatBtn) {
        elements.railNewChatBtn.addEventListener('click', startNewConversation);
    }
    document.querySelectorAll('.rail-item[data-section]').forEach(item => {
        item.addEventListener('click', (e) => {
            const section = item.dataset.section;
            if (section === 'chats') navigate({ type: 'chats' });
            else if (section === 'workspaces') navigate({ type: 'workspaces' });
            else if (section === 'profile') navigate({ type: 'profile' });
            else if (section === 'personas') navigate({ type: 'personas' });
            else if (section === 'models') navigate({ type: 'models' });
            else if (section === 'usage') navigate({ type: 'usage' });
            else if (section === 'settings') navigate({ type: 'settings' });
        });
    });

    // Settings section (WR-07b): re-parent the settings form out of #settingsModal
    // into the main-area panel #settingsView. All settings inputs are cached by id
    // and wired below, so moving the subtree keeps every ref + listener valid — the
    // settings form is now a router view, not a modal.
    const settingsBody = document.querySelector('#settingsModal .settings-modal-body');
    if (settingsBody && elements.settingsView) {
        const head = document.createElement('div');
        head.className = 'section-head';
        head.innerHTML = `<div class="section-head-left">${mobileMenuButtonHTML()}<h1 class="section-title" data-i18n="nav.settings">${escapeHtml(t('nav.settings', {}, 'Settings'))}</h1></div>`;
        elements.settingsView.appendChild(head);
        elements.settingsView.appendChild(settingsBody);
        if (elements.settingsModal) elements.settingsModal.remove(); // discard the empty modal shell
    }

    // Persona editor (WR-08, UIP-05): re-parent persona sections into
    // `#personaEditView` under its 3-tab strip, separate desktop card preview,
    // phone Strip A, and inline Fixed-model picker.
    setupPersonaEditor();

    // Settings tabs (AP-02). After BOTH re-parentings above, so the strip is
    // built over the sections that actually stayed in #settingsView.
    setupSettingsTabs();
    if (elements.presetList) elements.presetList.addEventListener('click', handlePresetListClick);
    if (elements.createPresetBtn) elements.createPresetBtn.addEventListener('click', createPreset);
    if (elements.importPresetBtn) elements.importPresetBtn.addEventListener('click', promptPresetImport);
    if (elements.refreshInspectorBtn) {
        elements.refreshInspectorBtn.addEventListener('click', () => {
            renderPromptInspector(elements.promptInspector);
        });
    }
    if (elements.personaPresetSelect) {
        elements.personaPresetSelect.addEventListener('change', () => {
            setPersonaPresetBase(elements.personaPresetSelect.value || null);
        });
    }

    // Models & Providers section (WR-13): a title row + the model catalog
    // (rendered per-visit by renderModelsCatalog) + the active-model/API-key
    // and advanced-params sections re-parented out of the settings form.
    // Same re-parenting trick — every input keeps its id-cached ref + listeners.
    if (elements.modelsView) {
        // Two sibling panels toggled by renderModelsView: the catalog (chips +
        // cards) and the per-model detail view (Slice 5). The static Advanced
        // Settings section is no longer re-parented in — it was retired.
        elements.modelsView.innerHTML = `
            <div class="models-catalog-panel" id="modelsCatalogPanel">
                <div class="models-head">
                    <div class="section-head-left">
                        ${mobileMenuButtonHTML()}
                        <h1 class="section-title" data-i18n="nav.models">${escapeHtml(t('nav.models', {}, 'Models'))}</h1>
                    </div>
                    <button class="section-new-btn" id="modelsAddBtn" type="button" data-i18n="models.addModelBtn">${escapeHtml(t('models.addModelBtn', {}, '+ Add model'))}</button>
                </div>
                <div class="provider-chips" id="providerChips"></div>
                <div class="model-roles" id="modelRoles"></div>
                <div class="models-catalog" id="modelsCatalog"></div>
            </div>
            <div class="model-detail-panel" id="modelDetailPanel" hidden></div>`;
        // No argument: the header button is provider-agnostic, so the modal
        // defaults to the active model's provider (a group's "+ Add" passes one).
        document.getElementById('modelsAddBtn').addEventListener('click', () => openModelModal());
    }
    // Appearance: theme / accent / font / chat width (device-local, applied live)
    document.querySelectorAll('#themeOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('theme', btn.dataset.themeName);
            withThemeTransition(() => applyTheme(btn.dataset.themeName));
            syncAppearanceControls();
        });
    });
    document.querySelectorAll('#fontFamilyOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('fontFamily', btn.dataset.fontFamily);
            applyFont(btn.dataset.fontFamily, UiPrefs.get('fontScope'));
            syncAppearanceControls();
        });
    });
    document.querySelectorAll('#fontScopeOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('fontScope', btn.dataset.fontScope);
            applyFont(UiPrefs.get('fontFamily'), btn.dataset.fontScope);
            syncAppearanceControls();
        });
    });
    document.querySelectorAll('#chatWidthOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('chatWidth', btn.dataset.chatWidth);
            applyChatWidth(btn.dataset.chatWidth);
            syncAppearanceControls();
        });
    });
    document.querySelectorAll('#recentStyleOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('recentStyle', btn.dataset.recentStyle);
            applyRecentStyle(btn.dataset.recentStyle);
            syncAppearanceControls();
            renderRail();
        });
    });
    document.querySelectorAll('#filePanelModeOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('filePanelMode', btn.dataset.filePanelMode);
            syncAppearanceControls();
        });
    });
    document.querySelectorAll('#showModelBadgeOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('showModelBadge', btn.dataset.showModelBadge !== 'hide');
            applyShowModelBadge(btn.dataset.showModelBadge !== 'hide');
            syncAppearanceControls();
        });
    });
    // F-05: Enter behaviour. Stored device-local, read by the composer keydown
    // handler on every keystroke, so there is no state to keep in sync.
    document.querySelectorAll('#enterBehaviourOptions button').forEach(btn => {
        btn.addEventListener('click', () => {
            UiPrefs.set('enterToSend', btn.dataset.enterBehaviour === 'enter');
            syncAppearanceControls();
        });
    });

    // I18N-02: synced UI language preference selector in Settings → Appearance.
    if (elements.uiLanguageSelect) {
        elements.uiLanguageSelect.addEventListener('change', async (e) => {
            const pref = e.target.value;
            const prev = state.settings.uiLanguage;
            const nextPref = pref === 'auto' ? null : pref;
            state.settings.uiLanguage = nextPref;
            await setLocale(pref);
            try {
                await trackSave(
                    API.settings.update({ uiLanguage: nextPref }),
                    { savedLabel: t('settings.language.saved') }
                );
            } catch (err) {
                state.settings.uiLanguage = prev;
                await setLocale(prev || 'auto');
                populateLanguageSelect(elements.uiLanguageSelect, prev || 'auto');
                displayError(err, { action: t('errors.actions.saveLanguage', {}, 'save language') });
            }
        });
    }

    onLocaleChange(() => {
        if (elements.uiLanguageSelect) {
            populateLanguageSelect(elements.uiLanguageSelect, state.settings.uiLanguage || 'auto');
        }
        if (elements.loginLanguageSelect) {
            populateLanguageSelect(elements.loginLanguageSelect, getLanguagePref());
        }
        renderShell();
        updateStatusBar();
        updateAccountInfo();
        syncAppearanceControls();
        syncActiveFileTurnsStepper(state.settings.activeFileTurns);
        syncActiveMediaTurnsStepper(state.settings.activeMediaTurns);
        syncAutoTitleSource();
        syncAuxExpressionsSource();
        syncMemoryWriteModeControls();
        syncPersonaMemoryWriteModeControl();
        renderComposerMemoryBgBanner();
        refreshSettingsLocale();
        refreshPersonaEditorLocale();
        renderExpressionList();
        syncPersonaModelModeControls();
        syncPersonaEditTitle();
        syncUserProfileAvatarUI();
        updateFloatingAvatar();
        const activeView = state.ui.mainView?.type;
        if (activeView && activeView !== 'settings') {
            renderMainView();
        }
        if (FilePanel.isOpen) {
            FilePanel.renderHeader();
            if (FilePanel.browseMode) {
                FilePanel.loadBrowser();
            } else if (FilePanel.historyMode) {
                FilePanel.renderHistory();
            }
        }
    });

    // File panel (viewer): close, raw/rendered toggle, and the edge tab.
    if (elements.filePanelClose) {
        elements.filePanelClose.addEventListener('click', () => FilePanel.close());
    }
    if (elements.filePanelRawToggle) {
        elements.filePanelRawToggle.addEventListener('click', () => FilePanel.toggleRaw());
    }
    if (elements.filePanelHistoryBtn) {
        elements.filePanelHistoryBtn.addEventListener('click', () => FilePanel.toggleHistory());
    }
    // CF-01b: the panel's browse toggle (list ⇄ file) and the top-bar entry point.
    if (elements.filePanelBrowseBtn) {
        elements.filePanelBrowseBtn.addEventListener('click', () => FilePanel.toggleExplorer());
    }
    // CF-03: create a new text file in this chat / save scratchpad as a file.
    if (elements.filePanelNewBtn) {
        elements.filePanelNewBtn.addEventListener('click', () => FilePanel.startNewFile());
    }
    if (elements.filePanelSaveAsFileBtn) {
        elements.filePanelSaveAsFileBtn.addEventListener('click', () => FilePanel.saveScratchpadAsFile());
    }
    // SP-03a: the scratchpad "active" toggle in the panel header.
    if (elements.filePanelScratchpadToggle) {
        elements.filePanelScratchpadToggle.addEventListener('click', () => FilePanel.toggleScratchpadEnabled());
    }
    if (elements.filesExplorerBtn) {
        elements.filesExplorerBtn.addEventListener('click', () => FilePanel.toggleExplorer());
        // Hover/focus reveals the not-loaded popover (CT-06); clicking still
        // opens the panel, so noticing and fixing are one gesture apart.
        elements.filesExplorerBtn.addEventListener('mouseenter', () => FilePanel.showContextPopover());
        elements.filesExplorerBtn.addEventListener('mouseleave', () => FilePanel.hideContextPopover());
        elements.filesExplorerBtn.addEventListener('focus', () => FilePanel.showContextPopover());
        elements.filesExplorerBtn.addEventListener('blur', () => FilePanel.hideContextPopover());
    }
    // File panel (user editing, slice 3): edit / save / cancel.
    if (elements.filePanelEditBtn) {
        elements.filePanelEditBtn.addEventListener('click', () => FilePanel.enterEdit());
    }
    if (elements.filePanelSaveBtn) {
        elements.filePanelSaveBtn.addEventListener('click', () => FilePanel.saveEdit());
    }
    if (elements.filePanelCancelBtn) {
        elements.filePanelCancelBtn.addEventListener('click', () => FilePanel.cancelEdit());
    }

    // Developer mode + request inspector (P2-U4)
    if (elements.devModeToggle) {
        elements.devModeToggle.addEventListener('change', () => {
            UiPrefs.set('devMode', elements.devModeToggle.checked);
            applyDevMode();
        });
    }
    // Files-in-context: how many turns a changed file stays live (FC-03b).
    // Server-backed, so it rides the settings auto-save. Clamp to the same
    // 0–20 the API enforces and reflect the clamped value back in the field.
    if (elements.activeFileTurns) {
        const applyTurns = (next) => {
            const v = syncActiveFileTurnsStepper(next);
            state.settings.activeFileTurns = v;
            autoSaveSettings();
        };
        elements.activeFileTurns.addEventListener('change', () => applyTurns(elements.activeFileTurns.value));
        const dec = document.getElementById('activeFileTurnsDec');
        const inc = document.getElementById('activeFileTurnsInc');
        if (dec) dec.addEventListener('click', () => applyTurns(parseInt(elements.activeFileTurns.value, 10) - 1));
        if (inc) inc.addEventListener('click', () => applyTurns(parseInt(elements.activeFileTurns.value, 10) + 1));
        syncActiveFileTurnsStepper(elements.activeFileTurns.value);
    }

    // Generated images in context: separate turn window from edited text files (MM Pass 1).
    if (elements.activeMediaTurns) {
        const applyMediaTurns = (next) => {
            const v = syncActiveMediaTurnsStepper(next);
            state.settings.activeMediaTurns = v;
            autoSaveSettings();
        };
        elements.activeMediaTurns.addEventListener('change', () => applyMediaTurns(elements.activeMediaTurns.value));
        const dec = document.getElementById('activeMediaTurnsDec');
        const inc = document.getElementById('activeMediaTurnsInc');
        if (dec) dec.addEventListener('click', () => applyMediaTurns(parseInt(elements.activeMediaTurns.value, 10) - 1));
        if (inc) inc.addEventListener('click', () => applyMediaTurns(parseInt(elements.activeMediaTurns.value, 10) + 1));
        syncActiveMediaTurnsStepper(elements.activeMediaTurns.value);
    }

    // AX-02: server-backed, so it rides the settings auto-save like the field
    // above it.
    if (elements.autoTitleToggle) {
        elements.autoTitleToggle.addEventListener('change', () => {
            state.settings.autoTitle = elements.autoTitleToggle.checked;
            syncAutoTitleSource();
            autoSaveSettings();
        });
    }

    if (elements.auxExpressionsToggle) {
        elements.auxExpressionsToggle.addEventListener('change', () => {
            state.settings.auxExpressions = elements.auxExpressionsToggle.checked;
            syncAuxExpressionsSource();
            autoSaveSettings();
        });
    }

    if (elements.memoryWriteModeButtons) {
        elements.memoryWriteModeButtons.querySelectorAll('[data-memory-write-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                setAccountMemoryWriteMode(btn.dataset.memoryWriteMode);
            });
        });
    }

    if (elements.memoryAutoTidyToggle) {
        elements.memoryAutoTidyToggle.addEventListener('change', () => {
            state.settings.memoryAutoTidy = elements.memoryAutoTidyToggle.checked;
            autoSaveSettings();
        });
    }

    if (elements.viewRequestBtn) {
        elements.viewRequestBtn.addEventListener('click', previewCurrentRequest);
    }
    if (elements.closeRequestInspector) {
        elements.closeRequestInspector.addEventListener('click', closeRequestInspectorModal);
    }
    if (elements.requestInspectorModal) {
        elements.requestInspectorModal.addEventListener('click', (e) => {
            if (e.target === elements.requestInspectorModal) closeRequestInspectorModal();
        });
    }
    if (elements.copyRequestBtn) {
        elements.copyRequestBtn.addEventListener('click', () => {
            const text = elements.requestInspectorJson?.textContent || '';
            navigator.clipboard?.writeText(text).then(
                () => showToast(t('requestPreview.copiedToast', {}, 'Request JSON copied'), { type: 'success' }),
                () => showToast(t('chat.copyFailedToast', {}, 'Copy failed'), { type: 'error' })
            );
        });
    }

    // Copy button on rendered code blocks (delegated — blocks are injected as
    // message HTML, so we can't bind them individually). Reads the raw code from
    // the sibling <code> element and briefly swaps the icon to a checkmark.
    document.addEventListener('click', (e) => {
        const btn = e.target.closest('.code-copy-btn');
        if (!btn) return;
        const codeEl = btn.parentElement?.querySelector('pre code');
        const text = codeEl ? codeEl.textContent : '';
        if (!text) return;
        navigator.clipboard?.writeText(text).then(() => {
            btn.classList.add('copied');
            btn.innerHTML = ICON_SVG.check;
            clearTimeout(btn._copyResetTimer);
            btn._copyResetTimer = setTimeout(() => {
                btn.classList.remove('copied');
                btn.innerHTML = ICON_SVG.copy;
            }, 1500);
        }, () => showToast(t('chat.copyFailedToast', {}, 'Copy failed'), { type: 'error' }));
    });

    // (The "+ New chat" button lives in the main-area Chats list, wired per
    // render in renderChatsListMain.)

    // Shared confirm dialog. No close ×: a confirm has exactly two exits.
    elements.confirmModalCancelBtn.addEventListener('click', () => closeConfirmDialog(false));
    elements.confirmModalConfirmBtn.addEventListener('click', () => closeConfirmDialog(true));
    elements.confirmModal.addEventListener('click', (e) => {
        if (e.target === elements.confirmModal) closeConfirmDialog(false);
    });
    // Esc and the Tab trap are bound to the document while the dialog is open —
    // see _confirmKeydown.

    // Name-only create modal (workspace + project creation). The create/edit
    // triggers live in the Workspaces drill-in and the inline container pages,
    // wired per-render. Container instructions/files are edited inline, not here.
    elements.closeNameModal.addEventListener('click', () => closeNameModal(null));
    elements.nameModalSaveBtn.addEventListener('click', submitNameModal);
    elements.nameModal.addEventListener('click', (e) => {
        if (e.target === elements.nameModal) closeNameModal(null);
    });
    elements.nameModalInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submitNameModal(); }
    });
    // The top-bar breadcrumb and inline container pages wire their own controls
    // per render (renderBreadcrumb / wireContainerPage).

    // Close any open context menus when clicking elsewhere
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.context-menu') && !e.target.closest('.conversation-menu-btn') && !e.target.closest('.rail-chat-menu-btn') && !e.target.closest('.persona-tile-menu') && !e.target.closest('.project-menu-btn')) {
            const existingMenu = document.querySelector('.context-menu');
            if (existingMenu) existingMenu.remove();
        }
    });

    // Persona model-settings mode toggle (persona editor, WR-12)
    document.querySelectorAll('#personaModelModeOptions button').forEach(btn => {
        btn.addEventListener('click', () => setPersonaModelMode(btn.dataset.modelMode));
    });

    // File-tools & Web Search: composer per-chat toggles + persona base defaults.
    if (elements.toolsToggleBtn) {
        elements.toolsToggleBtn.addEventListener('click', toggleChatTools);
    }
    if (elements.memoryToggleBtn) {
        elements.memoryToggleBtn.addEventListener('click', toggleChatMemory);
    }
    if (elements.chatRefToggleBtn) {
        elements.chatRefToggleBtn.addEventListener('click', toggleChatReference);
    }
    if (elements.browseSolierToggleBtn) {
        elements.browseSolierToggleBtn.addEventListener('click', toggleChatBrowseSolier);
    }
    if (elements.webSearchToggleBtn) {
        elements.webSearchToggleBtn.addEventListener('click', toggleChatWebSearch);
    }
    if (elements.imageGenToggleBtn) {
        elements.imageGenToggleBtn.addEventListener('click', toggleChatImageGen);
    }
    if (elements.personaToolsBase) {
        elements.personaToolsBase.addEventListener('change', () => setPersonaToolsBase(elements.personaToolsBase.checked));
    }
    if (elements.personaScratchpadBase) {
        elements.personaScratchpadBase.addEventListener('change', () => setPersonaScratchpadBase(elements.personaScratchpadBase.checked));
    }
    if (elements.personaMemoryBase) {
        elements.personaMemoryBase.addEventListener('change', () => setPersonaMemoryBase(elements.personaMemoryBase.checked));
    }
    if (elements.personaMemoryWriteMode) {
        elements.personaMemoryWriteMode.addEventListener('change', () => setPersonaMemoryWriteMode(elements.personaMemoryWriteMode.value));
    }
    if (elements.personaChatRefBase) {
        elements.personaChatRefBase.addEventListener('change', () => setPersonaChatRefBase(elements.personaChatRefBase.checked));
    }
    if (elements.personaBrowseSolierBase) {
        elements.personaBrowseSolierBase.addEventListener('change', () => setPersonaBrowseSolierBase(elements.personaBrowseSolierBase.checked));
    }
    if (elements.personaWebSearchBase) {
        elements.personaWebSearchBase.addEventListener('change', () => setPersonaWebSearchBase(elements.personaWebSearchBase.checked));
    }
    if (elements.personaImageGenBase) {
        elements.personaImageGenBase.addEventListener('change', () => setPersonaImageGenBase(elements.personaImageGenBase.checked));
    }
    if (elements.personaTimeAwarenessBase) {
        elements.personaTimeAwarenessBase.addEventListener('change', () => setPersonaTimeAwarenessEnabled(elements.personaTimeAwarenessBase.checked));
    }
    if (elements.personaLocationAwarenessBase) {
        elements.personaLocationAwarenessBase.addEventListener('change', () => setPersonaLocationAwarenessEnabled(elements.personaLocationAwarenessBase.checked));
    }

    // Contextual session location popover controls (TL-03)
    const setLocationError = (msg) => {
        if (!elements.locationErrorNote) return;
        elements.locationErrorNote.textContent = msg || '';
        elements.locationErrorNote.hidden = !msg;
    };
    if (elements.locationUseDeviceBtn) {
        elements.locationUseDeviceBtn.addEventListener('click', async () => {
            setLocationError('');
            const btn = elements.locationUseDeviceBtn;
            const lbl = btn.querySelector('.ui-btn-label');
            const prevLabel = lbl ? lbl.textContent : '';
            btn.disabled = true;
            if (lbl) lbl.textContent = t('location.locating', {}, 'Locating…');
            try {
                const res = await requestDeviceLocation((lat, lon) => API.location.resolve(lat, lon));
                if (!res.ok) {
                    setLocationError(res.error || t('location.errors.resolveFailed', {}, "Couldn't resolve device location."));
                }
            } finally {
                btn.disabled = false;
                if (lbl && prevLabel) lbl.textContent = prevLabel;
                syncLocationIndicator();
            }
        });
    }
    if (elements.locationPauseBtn) {
        elements.locationPauseBtn.addEventListener('click', () => {
            setLocationError('');
            pauseLocation();
            syncLocationIndicator();
        });
    }
    if (elements.locationManualForm) {
        elements.locationManualForm.addEventListener('submit', (e) => {
            e.preventDefault();
            setLocationError('');
            const raw = elements.locationManualInput ? elements.locationManualInput.value : '';
            const saved = setManualLocation(raw);
            if (!saved) {
                setLocationError(t('location.enterCityFirst', {}, 'Enter a city or neighborhood name first.'));
                return;
            }
            if (elements.locationManualInput) elements.locationManualInput.value = '';
            syncLocationIndicator();
        });
    }
    if (elements.personaProfileEnabled) {
        elements.personaProfileEnabled.addEventListener('change',
            () => setPersonaProfileEnabled(elements.personaProfileEnabled.checked));
    }

    // Provider/model switching and the API-key field moved out of Settings in
    // Slice 4 (catalog cards + provider key popover), so no listeners here.

    // Model parameter controls are wired per-instance by the detail view
    // (wireParamControls in renderModelDetail), not here — the static Advanced
    // Settings section was retired in Slice 5.

    // Persona settings - auto-save (assistantName, card fields, and basic details
    // wire their own localized input handlers in setupPersonaEditor).
    elements.systemPrompt.addEventListener('input', autoSaveSettings);
    // (prefill is a model param now — edited in the per-model detail view.)

    // API-key visibility toggle + clear now live in the provider key popover
    // (showProviderKeyPopover), wired per-instance when the popover opens.

    // Size / position preset buttons in Settings (the popover wires its own).
    document.querySelectorAll('.size-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => setAvatarSize(btn.dataset.size));
    });
    document.querySelectorAll('.position-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => setAvatarPosition(btn.dataset.position));
    });

    // Custom size slider — continuous scale beyond the presets.
    if (elements.avatarSizeSlider) {
        elements.avatarSizeSlider.addEventListener('input', async () => {
            state.settings.avatarSize = String(elements.avatarSizeSlider.value);
            syncAvatarSizeControls();
            await updateFloatingAvatar();
        });
        elements.avatarSizeSlider.addEventListener('change', () => autoSaveSettings());
    }

    // Avatar display mode + Stage/Inline/Floating size + scroll-sync (UIP-14)
    if (elements.avatarModeButtons) {
        elements.avatarModeButtons.querySelectorAll('[data-avatar-mode]').forEach(btn => {
            btn.addEventListener('click', () => setAvatarMode(btn.dataset.avatarMode));
        });
    }
    if (elements.stageAvatarSizeButtons) {
        elements.stageAvatarSizeButtons.querySelectorAll('[data-stage-size]').forEach(btn => {
            btn.addEventListener('click', () => setStageAvatarSize(btn.dataset.stageSize));
        });
    }
    if (elements.inlineAvatarSizeButtons) {
        elements.inlineAvatarSizeButtons.querySelectorAll('[data-inline-size]').forEach(btn => {
            btn.addEventListener('click', () => setInlineAvatarSize(btn.dataset.inlineSize));
        });
    }
    if (elements.avatarScrollSync) {
        elements.avatarScrollSync.addEventListener('change', () => {
            setAvatarScrollSync(elements.avatarScrollSync.checked);
        });
    }

    // Drag the floating avatar to position it freely, and sync scroll expressions.
    setupAvatarDrag();
    setupAvatarScrollSync();

    // Avatar button in the top bar → options popover (WR-10)
    elements.avatarToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showAvatarMenu(elements.avatarToggleBtn);
    });
    
    // Avatar file upload
    elements.avatarUploadBtn.addEventListener('click', () => {
        elements.avatarFileInput.click();
    });
    
    elements.avatarFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            handleAvatarUpload(file);
        }
    });
    
    elements.avatarClearBtn.addEventListener('click', () => {
        clearAvatarImage();
    });
    
    // Expression modal (2-tab Browse library + Custom)
    elements.addExpressionBtn.addEventListener('click', () => openExpressionModal());
    elements.closeExpressionModal.addEventListener('click', closeExpressionModal);
    elements.doneExpressionLibraryBtn?.addEventListener('click', closeExpressionModal);
    elements.saveExpressionBtn.addEventListener('click', saveExpression);
    elements.deleteExpressionBtn.addEventListener('click', deleteExpression);
    elements.expressionTabBrowse?.addEventListener('click', () => setExpressionModalTab('browse'));
    elements.expressionTabCustom?.addEventListener('click', () => setExpressionModalTab('custom'));
    elements.expressionModalTabs?.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        if (e.key === 'Home') setExpressionModalTab('browse', { focusTab: true });
        else if (e.key === 'End') setExpressionModalTab('custom', { focusTab: true });
        else setExpressionModalTab(activeExpressionModalTab === 'browse' ? 'custom' : 'browse', { focusTab: true });
    });
    elements.expressionLibrarySearch?.addEventListener('input', () => renderExpressionLibraryGrid());
    elements.expressionLibraryGrid?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-expr-vocab-id]');
        if (chip) toggleLibraryExpression(chip.dataset.exprVocabId);
    });
    
    // Expression file upload
    elements.expressionUploadBtn.addEventListener('click', () => {
        elements.expressionFileInput.click();
    });
    
    elements.expressionFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            handleExpressionImageUpload(file);
        }
    });
    
    elements.expressionClearBtn.addEventListener('click', () => {
        clearExpressionImage();
    });
    
    // Close modal on overlay click
    elements.expressionModal.addEventListener('click', (e) => {
        if (e.target === elements.expressionModal) {
            closeExpressionModal();
        }
    });

    // Add-model modal + quick-switch model menu — wired by the view that owns them.
    setupModelsEvents();

    // Message action buttons — the module owns its own delegated listener.
    setupMessageActions();

    // Message input
    elements.messageInput.addEventListener('input', () => {
        updateSendButtonState();
        autoResizeTextarea(elements.messageInput);
        syncYouTubeDetectBar();
        if (state.activeConversationId) deferOrCancelPostChatExtraction(state.activeConversationId);
    });

    // Auto-convert pasted YouTube links (on video-capable models) and general
    // HTTP(S) web links into attachment chips right after paste completes.
    elements.messageInput.addEventListener('paste', () => {
        setTimeout(() => {
            autoAttachPastedUrls();
        }, 0);
    });

    elements.messageInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        // F-05. Default: Shift+Enter sends and plain Enter inserts a newline,
        // which guards against firing off a long, multi-paragraph message
        // mid-thought. The Accessibility setting flips it for people who find
        // reaching Shift awkward. Either way the OTHER combination inserts a
        // newline, and a modifier we do not own (ctrl/alt/meta) is left alone.
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const sendsOnPlainEnter = UiPrefs.load().enterToSend === true;
        const shouldSend = sendsOnPlainEnter ? !e.shiftKey : e.shiftKey;
        if (shouldSend) {
            e.preventDefault();
            sendMessage();
        }
    });

    // Send button
    elements.sendButton.addEventListener('click', sendMessage);

    // Stop generation button
    elements.stopButton.addEventListener('click', stopGeneration);

    // File attachments
    elements.attachButton.addEventListener('click', () => {
        elements.fileAttachInput.click();
    });

    elements.fileAttachInput.addEventListener('change', (e) => {
        if (e.target.files.length > 0) {
            handleFileAttachment(e.target.files);
        }
        e.target.value = ''; // Reset so same file can be re-selected
    });

    // Drag and drop files on chat area. Guard on BOTH active chat view AND real
    // OS file drags (`Files` in dataTransfer.types) so dragging internal UI
    // cards (e.g. prompt preset blocks in Settings) never triggers the chat
    // attachment overlay or steals drop events.
    let dragCounter = 0;
    const isChatFileDrag = (e) => {
        if ((state.ui.mainView || {}).type !== 'chat') return false;
        const types = e.dataTransfer?.types;
        return Boolean(types && Array.from(types).includes('Files'));
    };

    elements.chatArea.addEventListener('dragenter', (e) => {
        if (!isChatFileDrag(e)) return;
        e.preventDefault();
        dragCounter++;
        elements.dragOverlay.classList.add('visible');
    });

    elements.chatArea.addEventListener('dragleave', (e) => {
        if (!isChatFileDrag(e)) {
            if (dragCounter > 0) {
                dragCounter = 0;
                elements.dragOverlay.classList.remove('visible');
            }
            return;
        }
        e.preventDefault();
        dragCounter--;
        if (dragCounter <= 0) {
            dragCounter = 0;
            elements.dragOverlay.classList.remove('visible');
        }
    });

    elements.chatArea.addEventListener('dragover', (e) => {
        if (!isChatFileDrag(e)) return;
        e.preventDefault();
    });

    elements.chatArea.addEventListener('drop', (e) => {
        if (!isChatFileDrag(e)) {
            if (dragCounter > 0) {
                dragCounter = 0;
                elements.dragOverlay.classList.remove('visible');
            }
            return;
        }
        e.preventDefault();
        dragCounter = 0;
        elements.dragOverlay.classList.remove('visible');
        if (e.dataTransfer.files.length > 0) {
            handleFileAttachment(e.dataTransfer.files);
        }
    });
}

// ===== File Upload Handlers =====

/**
 * Upload an avatar image to the server. Server stores under
 * data/avatars/{personaId}_avatar.{ext} and updates persona.avatarFilename.
 */
async function handleAvatarUpload(file) {
    if (!file.type.startsWith('image/')) {
        showToast(t('expression.selectImageToast', {}, 'Please select an image file.'), { type: 'warning' });
        return;
    }
    // Backend enforces 20 MB pre-optimization (sharp WebP shrinks static art to ~200 KB).
    const maxSize = 20 * 1024 * 1024;
    if (file.size > maxSize) {
        showToast(t('expression.avatarTooLargeToast', {}, 'Image is too large. Choose an image under 20 MB.'), { type: 'warning' });
        return;
    }

    const persona = getActivePersona();
    if (!persona) {
        showToast(t('expression.noActivePersonaToast', {}, 'No active persona'), { type: 'warning' });
        return;
    }

    try {
        await API.avatars.upload(persona.id, file);
        // Server returns { avatarUrl } but not the filename — use a truthy
        // sentinel and bump avatarVersion so the cache-busted <img src> reloads.
        persona.avatarFilename = '1';
        persona.updatedAt = Date.now();
        persona.avatarVersion = String(persona.updatedAt);

        updateAvatarPreview();
        await updateFloatingAvatar();
        // Expression slots without art of their own render the default avatar
        // plus a mood badge, so they're stale the moment the avatar changes.
        await renderExpressionList();
        renderRail();
        showToast(t('expression.avatarUpdatedToast', {}, 'Avatar updated'), { type: 'success' });
    } catch (error) {
        console.error('Failed to upload avatar:', error);
        displayError(error, { action: t('errors.actions.uploadImage', {}, 'upload image') });
    }
}

/**
 * Remove the avatar image from the server.
 */
async function clearAvatarImage() {
    const persona = getActivePersona();
    if (!persona) return;

    try {
        if (persona.avatarFilename) {
            await API.avatars.delete(persona.id);
        }
        persona.avatarFilename = '';
        persona.updatedAt = Date.now();
        persona.avatarVersion = '';
    } catch (err) {
        console.error('Failed to delete avatar:', err);
        displayError(err, { action: t('errors.actions.removeAvatar', {}, 'remove avatar') });
        return;
    }

    updateAvatarPreview();
    await updateFloatingAvatar();
    // Slots falling back to the avatar revert to a bare emoji — repaint them.
    await renderExpressionList();
    renderRail();
}

/**
 * Handle expression image upload - stores blob temporarily until expression is saved
 */
async function handleExpressionImageUpload(file) {
    // Validate file type
    if (!file.type.startsWith('image/')) {
        showToast(t('expression.selectImageToast', {}, 'Please select an image file.'), { type: 'warning' });
        return;
    }

    // Validate file size (20 MB pre-optimization ceiling; sharp WebP optimizes on upload)
    const maxSize = 20 * 1024 * 1024;
    if (file.size > maxSize) {
        showToast(t('expression.imageTooLargeToast', {}, 'Image is too large. Choose an image under 20 MB.'), { type: 'warning' });
        return;
    }

    try {
        // Revoke old preview URL if exists
        if (state.tempExpressionPreviewUrl) {
            URL.revokeObjectURL(state.tempExpressionPreviewUrl);
        }

        const blob = await ImageStore.fileToBlob(file);
        state.tempExpressionBlob = blob;
        state.tempExpressionPreviewUrl = URL.createObjectURL(blob);

        // Update preview in modal
        elements.expressionImagePreview.innerHTML = `<img src="${state.tempExpressionPreviewUrl}" alt="${escapeHtml(t('expression.previewAlt', {}, 'Expression preview'))}">`;

    } catch (error) {
        console.error('Failed to upload expression image:', error);
        displayError(error, { action: t('errors.actions.uploadImage', {}, 'upload image') });
    }
}

/**
 * Clear the expression image in the modal
 */
function clearExpressionImage() {
    // Revoke preview URL if exists
    if (state.tempExpressionPreviewUrl) {
        URL.revokeObjectURL(state.tempExpressionPreviewUrl);
    }
    state.tempExpressionBlob = null;
    state.tempExpressionPreviewUrl = '';
    // Mark that user explicitly cleared the image (use special marker)
    state.tempExpressionCleared = true;
    elements.expressionImagePreview.innerHTML = `<span class="preview-placeholder">${escapeHtml(t('common.noImage', {}, 'No image'))}</span>`;
}

// `clearConversation()` lived here with no caller. It is now
// clearConversationPrompt() in js/views/chats.js, wired to the per-chat row menu.

// ===== Auth Gate (P0-14) =====
// Decides whether to show the login screen or the main app on page load.
// init() (P0-15) loads all data from the server before rendering — see init.

function getOAuthErrorMessage(code) {
    switch (code) {
        case 'oauth_denied':
            return t('login.errors.oauthDenied', {}, 'Sign-in was canceled. Please try again to continue.');
        case 'invalid_state':
            return t('login.errors.invalidState', {}, 'Sign-in security check failed. Please try again.');
        case 'no_code':
            return t('login.errors.noCode', {}, 'Sign-in did not complete. Please try again.');
        case 'oauth_failed':
            return t('login.errors.oauthFailed', {}, 'Sign-in failed. Please try again in a moment.');
        case 'not_allowed':
            return t('login.errors.notAllowed', {}, "This Google account doesn't have access.");
        case 'session_expired':
            return t('login.errors.sessionExpired', {}, 'Your session expired. Please sign in again.');
        case 'init_failed':
            return t(
                'login.errors.initFailed',
                { brand: CONFIG.brand },
                `Couldn't load ${CONFIG.brand}. Try refreshing the page, or clear this site's data and sign in again.`
            );
        default:
            return t('login.errors.fallback', {}, 'Sign-in failed. Please try again.');
    }
}

function showLoginScreen(errorMessage) {
    const loginScreen = document.getElementById('loginScreen');
    const appContainer = document.getElementById('appContainer');
    const errorEl = document.getElementById('loginError');

    if (errorEl) {
        if (errorMessage) {
            errorEl.textContent = errorMessage;
            errorEl.hidden = false;
        } else {
            errorEl.textContent = '';
            errorEl.hidden = true;
        }
    }

    if (appContainer) appContainer.hidden = true;
    if (loginScreen) loginScreen.hidden = false;
}

function showApp() {
    const loginScreen = document.getElementById('loginScreen');
    const appContainer = document.getElementById('appContainer');
    if (loginScreen) loginScreen.hidden = true;
    if (appContainer) appContainer.hidden = false;
    updateAccountInfo();
}

function updateAccountInfo() {
    const infoEl = document.getElementById('accountInfo');
    const nameEl = document.getElementById('accountName');
    const avatarEl = document.getElementById('accountAvatar');
    if (!infoEl) return;
    if (state.user) {
        const rawName = (state.user.displayName || '').trim();
        const email = (state.user.email || '').trim();
        const displayName = rawName || email || t('settings.account.defaultName', {}, 'Account');
        if (nameEl) nameEl.textContent = displayName;
        if (rawName && email) {
            infoEl.textContent = t('settings.account.emailWithGoogle', { email }, `${email} · Signed in with Google`);
        } else if (email) {
            infoEl.textContent = t('settings.account.signedInWithGoogle', {}, 'Signed in with Google');
        } else {
            infoEl.textContent = t('settings.account.signedIn', {}, 'Signed in');
        }
        if (avatarEl) {
            const parts = displayName.split(/\s+/).filter(Boolean);
            const initials = parts.length >= 2
                ? `${parts[0][0]}${parts[parts.length - 1][0]}`
                : displayName.slice(0, 2);
            avatarEl.textContent = (initials || 'S').toUpperCase();
        }
    } else {
        if (nameEl) nameEl.textContent = t('settings.account.defaultName', {}, 'Account');
        infoEl.textContent = t('settings.account.signedIn', {}, 'Signed in');
        if (avatarEl) avatarEl.textContent = 'S';
    }
}

function handleLoginClick() {
    const btn = document.getElementById('googleSignInBtn');
    if (btn) btn.disabled = true;
    window.location.href = API.auth.getGoogleLoginUrl();
}

/**
 * DEV-ONLY: sign in as a local stub user via the dev-login bypass, then reload
 * so bootstrap picks up the new session. Only reachable when the server has
 * ALLOW_DEV_LOGIN enabled (the button is hidden otherwise).
 */
async function handleDevLoginClick() {
    const btn = document.getElementById('devLoginBtn');
    if (btn) btn.disabled = true;
    try {
        await API.auth.devLogin();
    } catch (err) {
        console.error('Dev login failed:', err);
        if (btn) btn.disabled = false;
        showLoginScreen(t('login.devLoginFailed', {}, 'Dev login failed. Is ALLOW_DEV_LOGIN=true set on the server?'));
        return;
    }
    // Full navigation so bootstrap re-runs against the new session cookie.
    window.location.href = '/?auth=success';
}

async function handleLogoutClick() {
    const btn = document.getElementById('logoutBtn');
    if (btn) btn.disabled = true;
    try {
        await API.auth.logout();
    } catch (err) {
        // Even if the server call fails, complete the logout client-side
        // by reloading. The cookie is httpOnly, so we can't clear it from
        // JS — but the reload at least resets all in-memory state.
        console.warn('Logout request failed:', err);
    }
    // Hard reload to fully tear down session-owned client state:
    // - Aborts any in-flight chat stream (fetch is cancelled on navigation)
    // - Drops in-memory state.personas / state.conversations / etc.
    // - Closes the ImageStore IndexedDB connection (and its blob URLs)
    // The server-side cookie has been cleared (or was already invalid),
    // so the reload lands on the login screen.
    window.location.href = '/';
}

async function handleClearChatsClick() {
    const result = await confirmTypedDialog({
        title: t('settings.account.clearChatsModalTitle', {}, 'Clear all chats?'),
        body: t('settings.account.clearChatsModalBody', {}, 'This permanently deletes every chat, usage history tied to those chats, and uploaded chat attachments (including the Chats folder in Google Drive). Your personas, API keys, workspaces, and projects stay intact.'),
        phrase: 'CLEAR CHATS',
        confirmLabel: t('settings.account.clearChatsModalConfirm', {}, 'Clear all chats'),
    });
    if (!result?.confirmed) return;

    const btn = document.getElementById('clearChatsBtn');
    if (btn) btn.disabled = true;
    try {
        await trackSave(API.account.clearChats('CLEAR CHATS'));
        await ImageStore.clear();
        window.location.href = '/';
    } catch (err) {
        if (btn) btn.disabled = false;
        displayError(err, { action: t('errors.actions.clearChats', {}, 'clear chats') });
    }
}

async function handleFactoryResetClick() {
    const result = await confirmTypedDialog({
        title: t('settings.account.factoryResetModalTitle', {}, 'Factory reset account?'),
        body: t('settings.account.factoryResetModalBody', {}, 'This erases all chats, custom personas, workspaces, projects, preferences, and moves your Solier Google Drive folder to trash, then restores a clean Soli starter setup.'),
        phrase: 'RESET',
        confirmLabel: t('settings.account.factoryResetBtn', {}, 'Factory reset'),
        checkboxLabel: t('settings.account.factoryResetKeepKeys', {}, 'Keep saved provider API keys'),
        checkboxChecked: true,
    });
    if (!result?.confirmed) return;

    const btn = document.getElementById('factoryResetBtn');
    if (btn) btn.disabled = true;
    try {
        await trackSave(API.account.reset('RESET', { keepApiKeys: Boolean(result.checked) }));
        await ImageStore.clear();
        try {
            UiPrefs.set('activeProject', null);
            UiPrefs.set('activeWorkspace', null);
        } catch { /* storage blocked */ }
        window.location.href = '/';
    } catch (err) {
        if (btn) btn.disabled = false;
        displayError(err, { action: t('errors.actions.factoryResetAccount', {}, 'factory reset account') });
    }
}

async function handleDeleteAccountClick() {
    const result = await confirmTypedDialog({
        title: t('settings.account.deleteAccountModalTitle', {}, 'Delete your account permanently?'),
        body: t('settings.account.deleteAccountModalBody', {}, 'This permanently deletes your Solier account, stored API keys, chats, personas, workspaces, and moves your Solier Google Drive folder to trash, then signs you out.'),
        phrase: 'DELETE',
        confirmLabel: t('settings.account.deleteAccountBtn', {}, 'Delete account'),
    });
    if (!result?.confirmed) return;

    const btn = document.getElementById('deleteAccountBtn');
    if (btn) btn.disabled = true;
    try {
        await API.account.delete('DELETE');
        await ImageStore.clear();
        try { localStorage.removeItem(UiPrefs.KEY); } catch { /* storage blocked */ }
        window.location.href = '/';
    } catch (err) {
        if (btn) btn.disabled = false;
        displayError(err, { action: t('errors.actions.deleteAccount', {}, 'delete account') });
    }
}

/**
 * Parse and clear OAuth-related query params from the URL.
 * Returns an error message to display, if any.
 */
function consumeAuthCallbackParams() {
    const params = new URLSearchParams(window.location.search);
    const error = params.get('error');
    const authStatus = params.get('auth');

    if (!error && !authStatus) return null;

    // Strip auth-related params from the URL so refreshes don't re-process them.
    params.delete('auth');
    params.delete('error');
    const remaining = params.toString();
    const cleanUrl = window.location.pathname
        + (remaining ? `?${remaining}` : '')
        + window.location.hash;
    window.history.replaceState({}, document.title, cleanUrl);

    if (error) {
        return getOAuthErrorMessage(error);
    }
    return null;
}

/**
 * Apply the product display name the server reported (BR-01).
 *
 * `CONFIG.brand` is the value every other module reads, so it is set first and
 * the DOM follows. Only the places the name is baked into static HTML need
 * touching here — the tab title, login heading, and rail wordmark; everything
 * else builds its copy from `CONFIG.brand` at render time, which happens after
 * this runs.
 *
 * @param {string} brand - the display name from GET /api/auth/config
 */
function applyBrand(brand) {
    CONFIG.brand = brand;
    document.title = brand;
    const loginTitle = document.querySelector('.login-title');
    if (loginTitle) loginTitle.textContent = brand;
    const railBrand = document.querySelector('.rail-brand');
    if (railBrand) railBrand.textContent = brand;
}

/**
 * Bootstrap entry point. Runs before init().
 * Decides between login screen and main app based on session state.
 */
async function bootstrap() {
    // Apply device-local appearance prefs (theme/accent/chat width/sidebar) as
    // early as possible so the login screen and app render in the chosen theme
    // without a flash of the default.
    UiPrefs.apply();

    // I18N-02: initialize locale engine early so the login screen renders with
    // synced <html lang>, cached locale catalog, and CJK font fallbacks.
    await initI18n();
    if (elements.loginLanguageSelect) {
        populateLanguageSelect(elements.loginLanguageSelect, getLanguagePref());
        elements.loginLanguageSelect.addEventListener('change', async (e) => {
            const pref = e.target.value;
            try {
                sessionStorage.setItem(LOGIN_LANGUAGE_CHOSEN_KEY, '1');
            } catch { /* ignore private-browsing storage errors */ }
            await setLocale(pref);
            if (elements.uiLanguageSelect) {
                populateLanguageSelect(elements.uiLanguageSelect, getLanguagePref());
            }
        });
    }

    // Wire static event listeners that exist regardless of auth state.
    const loginBtn = document.getElementById('googleSignInBtn');
    if (loginBtn) loginBtn.addEventListener('click', handleLoginClick);

    const logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) logoutBtn.addEventListener('click', handleLogoutClick);
    const clearChatsBtn = document.getElementById('clearChatsBtn');
    if (clearChatsBtn) clearChatsBtn.addEventListener('click', handleClearChatsClick);
    const factoryResetBtn = document.getElementById('factoryResetBtn');
    if (factoryResetBtn) factoryResetBtn.addEventListener('click', handleFactoryResetClick);
    const deleteAccountBtn = document.getElementById('deleteAccountBtn');
    if (deleteAccountBtn) deleteAccountBtn.addEventListener('click', handleDeleteAccountClick);

    // One pre-auth probe, two jobs: apply the product name (BR-01), and reveal
    // the dev-login button when the server reports the bypass is enabled
    // (development + ALLOW_DEV_LOGIN). Non-fatal: a failed probe leaves the
    // button hidden and the brand at its built-in fallback, so normal Google
    // sign-in is unaffected.
    try {
        const authConfig = await API.auth.config();
        if (authConfig && authConfig.brand) applyBrand(authConfig.brand);
        if (authConfig && authConfig.devLogin) {
            const devBtn = document.getElementById('devLoginBtn');
            if (devBtn) {
                devBtn.hidden = false;
                devBtn.addEventListener('click', handleDevLoginClick);
            }
        }
    } catch (err) {
        console.warn('Auth config probe failed:', err);
    }

    // If any future API call returns 401 (e.g., JWT expired), kick back to login.
    // We navigate via window.location to fully reset client state — an in-place
    // transition would leave streams, intervals, and IndexedDB state running.
    API.setOn401Handler(() => {
        // Skip if there's no active session — this would otherwise loop while
        // we're already on the login screen (e.g., a stray pre-auth request).
        if (!state.user) return;
        state.user = null;
        window.location.href = '/?error=session_expired';
    });

    // Handle redirect from the OAuth callback. If there was an error, show it.
    const callbackError = consumeAuthCallbackParams();

    // Check session via the non-throwing status endpoint.
    let authenticated = false;
    try {
        const status = await API.auth.status();
        if (status && status.authenticated) {
            state.user = status.user;
            authenticated = true;
        }
    } catch (err) {
        // status() should not normally throw, but if it does (network blip),
        // fall through to the login screen.
        console.warn('Auth status check failed:', err);
    }

    if (authenticated) {
        showApp();
        try {
            await init();
        } catch (err) {
            // Common causes: IndexedDB blocked in private browsing, a failing
            // server fetch in one of the parallel /api/* calls during init.
            // Hide the now-broken app shell and surface a diagnostic prompt on
            // the login screen.
            // Clear the auth cookie so the user isn't stuck in a loop: with the
            // cookie intact, refreshing or signing in again auto-resumes the
            // same broken session because Google OAuth re-grants the existing
            // consent silently. Clearing forces an explicit re-auth and makes
            // a persistent browser-data issue visible rather than cyclic.
            console.error('App initialization failed:', err);
            state.user = null;
            try {
                await API.auth.logout();
            } catch (logoutErr) {
                console.warn('Failed to clear session after init failure:', logoutErr);
            }
            showLoginScreen(getOAuthErrorMessage('init_failed'));
        }
    } else {
        showLoginScreen(callbackError);
    }
}

// ===== Test seam (F-02) =====
// The single, DELIBERATE handle the frontend smoke harness reaches through
// (`tests/frontend-smoke.js`). It exists so the harness never depends on
// incidental globals: today everything in this file happens to be global, but
// after the module refactor (docs/design/REFACTOR_PLAN.md, R-00…R-05) nothing will be.
// Keeping the harness pointed at ONE seam means it survives the extraction
// unchanged — and a slice that forgets to wire something here fails loudly
// instead of silently losing coverage. Nothing secret lives here; the browser
// console already has the same reach.
window.__tessera = {
    get state() { return state; },
    get elements() { return elements; },
    API,
    // Actions the harness drives. Getters, not values, so they keep resolving
    // to the live implementation as these move between modules.
    get sendMessage() { return sendMessage; },
    get switchConversation() { return switchConversation; },
    get navigate() { return navigate; },
    get updateUI() { return updateUI; },
    get getActiveModelConfig() { return getActiveModelConfig; },
    i18n: { getLocale, setLocale, t, tp },
};

// ===== Start the App =====
document.addEventListener('DOMContentLoaded', bootstrap);
window.addEventListener('pagehide', () => {
    flushProfileSave();
    flushSettingsSave();
});
