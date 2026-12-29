/**
 * The main-area router (R-04b, moved verbatim from main.js).
 *
 * Owns the navigation shell: which view the main area shows, the rail
 * highlight, the contextual top bar, the breadcrumb, and the chrome that only
 * belongs in a chat (composer, floating avatar, file panel). `renderMainView`
 * is the one place that decides which view owns the main region — rule 2 of
 * docs/design/REFACTOR_PLAN.md, now enforced by the module graph rather than
 * convention.
 *
 * It imports every view, and NOTHING imports it except js/main.js, the entry
 * point, which imports everything by definition. Views reach navigation through
 * js/shell.js instead, which is what keeps that arrow pointing one way. The
 * shell implementations registered at the foot of this file used to live in
 * main.js.
 *
 * That rule used to hold only with an asterisk: js/chat/thread.js and
 * js/chat/send.js imported `getActiveConversation` from here, because it landed
 * in this file when R-04b moved the block of main.js it happened to sit in. It
 * is a pure state read with nothing to do with routing, and it now lives beside
 * its twin getActivePersona() in state.js — see the note there for why that edge
 * was the one thing standing between this codebase and a real import cycle.
 *
 * Passenger still to re-home: the file-tools toggle helpers
 * (`personaToolsBase` … `syncToolsToggle`) are composer concerns that arrived
 * here because `syncChatChrome` refreshes the toggle.
 */

import { state, getActivePersona, getActiveConversation, getConversationPersona, getConversationArchiveState, isArchivedConversation } from './state.js';
import { elements } from './dom.js';
import { currentSection, navigate, renderChatThread, restoreRetiredPersona, registerShell } from './shell.js';
import { renderChatsListMain } from './views/chats.js';
import { renderWorkspacesListMain, renderBreadcrumb, renderContainerPage, flushContainerSave } from './views/workspaces.js';
import { renderPersonasListMain, syncPersonaEditorPreview, closePersonaFixedModelMenu } from './views/personas.js';
import { renderModelsView } from './views/models.js';
import { renderUsageView, closeUsageDashboardOverlays } from './views/usage-dashboard.js';
import { renderProfileView, flushProfileSave } from './views/profile.js';
import { flushSettingsSave } from './settings-store.js';
import { FilePanel } from './file-panel/index.js';
// The composer is chrome this module shows and hides, so it also owns the
// resize that only becomes measurable at the moment it is shown.
import { autoResizeTextarea } from './chat/composer.js';
import { renderRailRecent } from './rail-recent.js';
import { CONFIG } from './config.js';
import { UiPrefs } from './ui-prefs.js';
import { personaAvatarHTML, personaDisplayName, applyPersonaModelSettings } from './persona-helpers.js';
import { personaModelMode, setModelIndicator, getModelDisplayName, getActiveModelConfig, updateSendButtonState } from './model-layer.js';
import { getSessionLocationState } from './location-store.js';
import { syncAvatarDisplayState } from './avatar.js';
import { t } from './i18n.js';

/**
 * The persona's base file-tools setting (its default for new chats). Stored in
 * the persona's model_config JSON; absent = off.
 * @param {Object} persona
 * @returns {boolean}
 */
export function personaToolsBase(persona) {
    return persona?.modelConfig?.toolsEnabled === true;
}

/**
 * Whether this persona enables the shared Scratchpad by default (DF-07 / SS-03).
 * On unless explicitly set to `false`, mirroring server `resolveScratchpadEnabled`.
 */
export function personaScratchpadBase(persona) {
    return persona?.modelConfig?.scratchpadEnabled !== false;
}

/**
 * Whether this persona enables the Memory Library by default (MEM-03).
 * On unless explicitly set to `false`, mirroring server `resolveMemoryEnabled`.
 */
export function personaMemoryBase(persona) {
    return persona?.modelConfig?.memoryEnabled !== false;
}

/** Active chat's per-conversation memory override (`true`/`false`, or `null`/`undefined` to inherit). */
export function getMemoryOverride() {
    const convo = getActiveConversation();
    return convo ? convo.memoryEnabled : state.pendingMemoryOverride;
}

/** Effective memory state for the active chat (MEM-03, mirroring server `resolveMemoryEnabled`). */
export function effectiveMemoryEnabled() {
    const convo = getActiveConversation();
    const override = convo ? convo.memoryEnabled : state.pendingMemoryOverride;
    if (override === true) return true;
    if (override === false) return false;
    if (convo) {
        if (convo.personaId && state.personas[convo.personaId]) {
            return personaMemoryBase(state.personas[convo.personaId]);
        }
        if (!convo.personaId) {
            return Boolean(convo.workspaceId || convo.projectId);
        }
    }
    return personaMemoryBase(getActivePersona());
}

/** Effective 3-mode memory write setting for `convo` (`'hybrid' | 'main_only' | 'readonly'`, MEM-04). */
export function effectiveMemoryWriteMode(convo = getActiveConversation()) {
    const valid = ['hybrid', 'main_only', 'readonly'];
    const persona = convo
        ? (convo.personaId ? state.personas[convo.personaId] : null)
        : getActivePersona();
    const pMode = persona?.modelConfig?.memoryWriteMode;
    if (typeof pMode === 'string' && valid.includes(pMode)) return pMode;
    const sMode = state.settings?.memoryWriteMode;
    return (typeof sMode === 'string' && valid.includes(sMode)) ? sMode : 'hybrid';
}

/** Whether the effective memory state comes from a per-chat override vs persona base. */
export function memoryOverrideActive() {
    const override = getMemoryOverride();
    return override === true || override === false;
}

/** Reflect effective memory state on the composer sibling pill (MEM-03 / MEM-04). */
export function syncMemoryToggle() {
    const btn = elements.memoryToggleBtn;
    if (!btn) return;
    const on = effectiveMemoryEnabled();
    const overridden = memoryOverrideActive();
    const writeMode = effectiveMemoryWriteMode();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    if (!on) {
        btn.title = t('composer.memoryTitleOff', { source }, `Memory off (${source}) — click to turn on`);
    } else if (writeMode === 'readonly') {
        btn.title = t('composer.memoryTitleReadOnly', { source }, `Memory read-only (${source}) — click to turn off`);
    } else {
        btn.title = t('composer.memoryTitleOn', { source }, `Memory on (${source}) — click to turn off`);
    }
}

/**
 * Whether this persona enables Chat Reference (`recent_chats`, `search_chats`, `read_chat`)
 * by default (MEM-05, `MEMORY_SYSTEM_DESIGN.md` D4). Off unless explicitly `true` (`chat -> persona -> off`).
 */
export function personaChatRefBase(persona) {
    return persona?.modelConfig?.chatReferenceEnabled === true;
}

/** Active chat's per-conversation Chat Reference override (`true`/`false`, or `null`/`undefined` to inherit). */
export function getChatRefOverride() {
    const convo = getActiveConversation();
    return convo ? convo.chatReferenceEnabled : state.pendingChatRefOverride;
}

/** Effective Chat Reference state for the active chat (MEM-05, mirroring server `resolveChatReferenceEnabled`). */
export function effectiveChatRefEnabled() {
    const convo = getActiveConversation();
    const override = convo ? convo.chatReferenceEnabled : state.pendingChatRefOverride;
    if (override === true) return true;
    if (override === false) return false;
    if (convo) {
        const hostPersona = convo.personaId ? state.personas[convo.personaId] : null;
        return personaChatRefBase(hostPersona);
    }
    return personaChatRefBase(getActivePersona());
}

/** Whether the effective Chat Reference state comes from a per-chat override vs persona base. */
export function chatRefOverrideActive() {
    const override = getChatRefOverride();
    return override === true || override === false;
}

/** Reflect effective Chat Reference state on the composer sibling pill (MEM-05). */
export function syncChatRefToggle() {
    const btn = elements.chatRefToggleBtn;
    if (!btn) return;
    const on = effectiveChatRefEnabled();
    const overridden = chatRefOverrideActive();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    btn.title = on
        ? t('composer.chatRefTitleOn', { source }, `Chat reference on (${source}) — click to turn off`)
        : t('composer.chatRefTitleOff', { source }, `Chat reference off (${source}) — click to turn on`);
}

/**
 * Whether this persona enables Study Browsing (`browse_solier`) by default (MEM-06, D6).
 * Off unless explicitly `true` (`chat -> persona -> off`).
 */
export function personaBrowseSolierBase(persona) {
    return persona?.modelConfig?.browseSolierEnabled === true;
}

/** Active chat's per-conversation Study Browsing override (`true`/`false`, or `null`/`undefined` to inherit). */
export function getBrowseSolierOverride() {
    const convo = getActiveConversation();
    return convo ? convo.browseSolierEnabled : state.pendingBrowseSolierOverride;
}

/** Effective Study Browsing state for the active chat (MEM-06, mirroring server `resolveBrowseSolierEnabled`). */
export function effectiveBrowseSolierEnabled() {
    const convo = getActiveConversation();
    const override = convo ? convo.browseSolierEnabled : state.pendingBrowseSolierOverride;
    if (override === true) return true;
    if (override === false) return false;
    if (convo) {
        const hostPersona = convo.personaId ? state.personas[convo.personaId] : null;
        return personaBrowseSolierBase(hostPersona);
    }
    return personaBrowseSolierBase(getActivePersona());
}

/** Whether the effective Study Browsing state comes from a per-chat override vs persona base. */
export function browseSolierOverrideActive() {
    const override = getBrowseSolierOverride();
    return override === true || override === false;
}

/** Reflect effective Study Browsing state on the composer sibling pill (MEM-06). */
export function syncBrowseSolierToggle() {
    const btn = elements.browseSolierToggleBtn;
    if (!btn) return;
    const on = effectiveBrowseSolierEnabled();
    const overridden = browseSolierOverrideActive();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    btn.title = on
        ? t('composer.studyTitleOn', { source }, `Study browsing on (${source}) — click to turn off`)
        : t('composer.studyTitleOff', { source }, `Study browsing off (${source}) — click to turn on`);
}

/**
 * The active chat's per-conversation file-tools override: the saved
 * conversation value, or the pending choice for a fresh unsaved chat.
 * true/false = forced, null/undefined = inherit the persona base.
 */
export function getToolsOverride() {
    const convo = getActiveConversation();
    return convo ? convo.toolsEnabled : state.pendingToolsOverride;
}

/**
 * The EFFECTIVE file-tools state for the active chat: the per-conversation
 * override wins, else the active persona's base. Mirrors the server's
 * resolveToolsEnabled precedence so the UI matches what a send will do.
 * @returns {boolean}
 */
export function effectiveToolsEnabled() {
    const override = getToolsOverride();
    if (override === true) return true;
    if (override === false) return false;
    return personaToolsBase(getConversationPersona());
}

/** Whether the effective state comes from a per-chat override vs the persona base. */
export function toolsOverrideActive() {
    const override = getToolsOverride();
    return override === true || override === false;
}

/**
 * Reflect the effective file-tools state on the composer toggle: filled when
 * on, muted when off, with a tooltip naming the source (persona default vs
 * this-chat override).
 */
export function syncToolsToggle() {
    const btn = elements.toolsToggleBtn;
    if (!btn) return;
    const on = effectiveToolsEnabled();
    const overridden = toolsOverrideActive();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    btn.title = on
        ? t('composer.toolsTitleOn', { source }, `File tools on (${source}) — click to turn off`)
        : t('composer.toolsTitleOff', { source }, `File tools off (${source}) — click to turn on`);
}

/**
 * The persona's base web-search setting (its default for new chats). Stored in
 * the persona's model_config JSON; absent = off (WS-04).
 * @param {Object} persona
 * @returns {boolean}
 */
export function personaWebSearchBase(persona) {
    return persona?.modelConfig?.webSearchEnabled === true;
}

/**
 * The active chat's per-conversation web-search override: the saved
 * conversation value, or the pending choice for a fresh unsaved chat.
 */
export function getWebSearchOverride() {
    const convo = getActiveConversation();
    return convo ? convo.webSearchEnabled : state.pendingWebSearchOverride;
}

/**
 * The EFFECTIVE web-search state for the active chat: conversation override
 * wins, else persona base, else off. Mirrors server resolveWebSearchEnabled.
 * @returns {boolean}
 */
export function effectiveWebSearchEnabled() {
    const override = getWebSearchOverride();
    if (override === true) return true;
    if (override === false) return false;
    return personaWebSearchBase(getConversationPersona());
}

/** Whether the effective web-search state comes from a per-chat override. */
export function webSearchOverrideActive() {
    const override = getWebSearchOverride();
    return override === true || override === false;
}

/**
 * Reflect the effective web-search state on the composer sibling pill (WS-04).
 */
export function syncWebSearchToggle() {
    const btn = elements.webSearchToggleBtn;
    if (!btn) return;
    const on = effectiveWebSearchEnabled();
    const overridden = webSearchOverrideActive();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    btn.title = on
        ? t('composer.webSearchTitleOn', { source }, `Web search on (${source}) — click to turn off`)
        : t('composer.webSearchTitleOff', { source }, `Web search off (${source}) — click to turn on`);
}

/** Persona's base image-generation setting (MM-05). Absent = off. */
export function personaImageGenBase(persona) {
    return persona?.modelConfig?.imageGenEnabled === true;
}

/** Active chat's per-conversation image-generation override. */
export function getImageGenOverride() {
    const convo = getActiveConversation();
    return convo ? convo.imageGenEnabled : state.pendingImageGenOverride;
}

/** Effective image-generation state for the active chat (MM-05). */
export function effectiveImageGenEnabled() {
    const override = getImageGenOverride();
    if (override === true) return true;
    if (override === false) return false;
    return personaImageGenBase(getConversationPersona());
}

export function imageGenOverrideActive() {
    const override = getImageGenOverride();
    return override === true || override === false;
}

/** True when a Dedicated Image Model is configured and has a saved API key. */
export function hasConfiguredImageModel() {
    const img = state.settings.imageModel;
    return Boolean(img && img.provider && img.model && state.apiKeyStatus[img.provider]?.hasKey);
}

/** Reflect effective image-generation state on the composer sibling pill (MM-05). */
export function syncImageGenToggle() {
    const btn = elements.imageGenToggleBtn;
    if (!btn) return;
    const ready = hasConfiguredImageModel();
    btn.hidden = !ready;
    if (!ready) return;
    const on = effectiveImageGenEnabled();
    const overridden = imageGenOverrideActive();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    const source = overridden
        ? t('composer.sourceThisChat', {}, 'this chat')
        : t('composer.sourcePersonaDefault', {}, 'persona default');
    btn.title = on
        ? t('composer.imageGenTitleOn', { source }, `Image generation on (${source}) — click to turn off`)
        : t('composer.imageGenTitleOff', { source }, `Image generation off (${source}) — click to turn on`);
}

/**
 * Whether this persona is opted into Location Awareness (TL-03). Off by
 * default; mirrors server `resolveLocationAwarenessEnabled`.
 * @param {Object|null} persona
 * @returns {boolean}
 */
export function personaLocationAwarenessEnabled(persona) {
    return persona?.modelConfig?.locationAwarenessEnabled === true;
}

/**
 * Keep the contextual top-bar location trigger + popover in sync with the
 * active view, active persona's capability toggle, and transient session
 * location state. Hidden completely outside chats or when the persona has
 * Location Awareness off.
 */
export function syncLocationIndicator() {
    const btn = elements.locationToggleBtn;
    if (!btn) return;
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const enabled = inChat && !isArchivedConversation() && personaLocationAwarenessEnabled(getConversationPersona());
    btn.hidden = !enabled;

    if (!enabled) {
        if (elements.locationPopover && elements.locationPopover.matches(':popover-open')) {
            try { elements.locationPopover.hidePopover(); } catch { /* ignore */ }
        }
        return;
    }

    const loc = getSessionLocationState();
    const active = loc.mode !== 'off' && Boolean(loc.label);
    btn.classList.toggle('active', active);
    if (elements.locationActiveDot) elements.locationActiveDot.hidden = !active;

    if (active) {
        btn.title = loc.source === 'device'
            ? t('location.tooltipActiveApprox', { label: loc.label }, `Sharing location: ${loc.label} (approximate) — click to change`)
            : t('location.tooltipActiveManual', { label: loc.label }, `Sharing location: ${loc.label} (manual) — click to change`);
    } else {
        btn.title = t('location.tooltipInactive', {}, 'Location awareness enabled (off for this session) — click to share');
    }

    if (elements.locationStatusBadge) {
        elements.locationStatusBadge.textContent = !active
            ? t('location.badgeOff', {}, 'Off')
            : (loc.source === 'device'
                ? t('location.badgeApprox', {}, 'Approximate')
                : t('location.badgeManual', {}, 'Manual'));
        elements.locationStatusBadge.classList.toggle('active', active);
    }
    if (elements.locationCurrentReadout) {
        elements.locationCurrentReadout.textContent = active
            ? t('location.sharing', { label: loc.label }, `Sharing: ${loc.label}`)
            : t('location.notShared', {}, 'Not shared in this session.');
    }
    if (elements.locationUseDeviceBtn) {
        const lbl = elements.locationUseDeviceBtn.querySelector('.ui-btn-label');
        if (lbl) {
            lbl.textContent = loc.mode === 'device'
                ? t('location.refreshDevice', {}, 'Refresh device location')
                : t('location.useDevice', {}, 'Use device location');
        }
    }
    if (elements.locationPauseBtn) {
        elements.locationPauseBtn.hidden = !active;
    }
}

/** Keep the persona editor's page title in sync with the active persona's name. */
export function syncPersonaEditTitle() {
    const title = document.getElementById('personaEditTitle');
    if (!title) return;
    const persona = getActivePersona();
    title.textContent = persona
        ? personaDisplayName(persona, t('common.untitled', {}, 'Untitled'))
        : t('persona.defaultLabel', {}, 'Persona');
}

/** Repaint the navigation shell: rail highlight + contextual top bar + chrome. */
export function renderShell() {
    renderRail();
    renderTopBar();
    renderBreadcrumb();
    syncChatChrome();
}

/**
 * Show the message composer + floating avatar only in a chat view — they're
 * irrelevant (and visually noisy) on the lists / settings / container pages.
 */
export function syncChatChrome() {
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const archived = inChat && isArchivedConversation();
    if (inChat && !archived) {
        const hostPersona = getConversationPersona();
        if (personaModelMode(hostPersona) === 'fixed') {
            applyPersonaModelSettings(hostPersona);
        }
    }
    if (elements.inputContainer) {
        const wasHidden = elements.inputContainer.hidden;
        elements.inputContainer.hidden = !inChat;
        const composerField = elements.inputContainer.querySelector('.composer-field');
        const archivedBanner = document.getElementById('chatArchivedBanner');
        if (composerField) composerField.hidden = archived;
        if (archivedBanner) {
            archivedBanner.hidden = !archived;
            if (archived) {
                const archiveState = getConversationArchiveState();
                const hostPersona = getConversationPersona();
                const textSpan = archivedBanner.querySelector('span');
                let restoreBtn = archivedBanner.querySelector('.chat-archived-restore-btn');
                if (archiveState === 'retired' && hostPersona) {
                    const hostName = personaDisplayName(hostPersona);
                    if (textSpan) {
                        textSpan.removeAttribute('data-i18n');
                        textSpan.textContent = t(
                            'chat.retiredReadOnlyNotice',
                            { name: hostName },
                            `This chat is read-only while ${hostName} is retired.`
                        );
                    }
                    if (!restoreBtn) {
                        restoreBtn = document.createElement('button');
                        restoreBtn.type = 'button';
                        restoreBtn.className = 'btn btn-sm btn-pill btn-soft-accent chat-archived-restore-btn';
                        restoreBtn.addEventListener('click', () => {
                            const p = getConversationPersona();
                            if (p && p.id) restoreRetiredPersona(p.id);
                        });
                        archivedBanner.appendChild(restoreBtn);
                    }
                    restoreBtn.textContent = t('persona.retired.restoreBtn', {}, 'Restore');
                    restoreBtn.hidden = false;
                } else {
                    if (textSpan) {
                        textSpan.setAttribute('data-i18n', 'chat.archivedReadOnlyNotice');
                        textSpan.textContent = t(
                            'chat.archivedReadOnlyNotice',
                            {},
                            'This chat is read-only because its persona was deleted.'
                        );
                    }
                    if (restoreBtn) restoreBtn.hidden = true;
                }
            }
        }
        if (elements.composerKeyHint) elements.composerKeyHint.hidden = archived;
        // Showing the composer is the first moment its height can actually be
        // measured: the draft restored on the way in (setActiveConversation)
        // ran while it was still display:none, where every measurement is 0.
        if ((wasHidden || !archived) && inChat && !archived && elements.messageInput) {
            autoResizeTextarea(elements.messageInput);
        }
    }
    syncAvatarDisplayState();
    // Reflect this chat's effective capability toggles & model lock on the composer pills.
    if (inChat) {
        setModelIndicator(getModelDisplayName(getActiveModelConfig().model));
        updateSendButtonState();
        if (!archived) {
            syncToolsToggle();
            syncMemoryToggle();
            syncChatRefToggle();
            syncBrowseSolierToggle();
            syncWebSearchToggle();
            syncImageGenToggle();
        }
    }
    // Contextual top-bar location trigger (shown only in chats whose persona enabled it).
    syncLocationIndicator();
    // The files explorer needs a saved conversation to list files for; a fresh
    // unsaved chat has no id yet (CF-01b).
    if (elements.filesExplorerBtn) {
        elements.filesExplorerBtn.disabled = !state.activeConversationId;
    }
    // File panel + explorer button follow the active chat (hidden while browsing).
    FilePanel.syncUi();
    // The not-loaded count badge tracks the active chat even with the panel
    // closed (CT-06). Fire-and-forget: it self-guards staleness.
    FilePanel.syncContextBadge();
}

/**
 * Render the active main-area view. Guards against views whose entity was
 * deleted by falling back to the owning list.
 */
export function renderMainView() {
    const v = state.ui.mainView || { type: 'chats' };

    // Toggle the two persistent main-area panels: the messages/lists surface vs
    // the settings form (which lives in #settingsView so its inputs + listeners
    // survive — it is shown, not re-rendered).
    const isSettings = v.type === 'settings';
    const isPersonaEdit = v.type === 'persona-edit';
    const isModels = v.type === 'models';
    const isUsage = v.type === 'usage';
    const isProfile = v.type === 'profile';
    if (elements.settingsView) elements.settingsView.hidden = !isSettings;
    if (elements.personaEditView) elements.personaEditView.hidden = !isPersonaEdit;
    if (elements.modelsView) elements.modelsView.hidden = !isModels;
    if (elements.usageView) elements.usageView.hidden = !isUsage;
    if (elements.profileView) elements.profileView.hidden = !isProfile;
    const hideStage = isSettings || isPersonaEdit || isModels || isUsage || isProfile;
    if (elements.messagesContainer) {
        elements.messagesContainer.hidden = hideStage;
    }
    if (elements.chatStageShell) {
        elements.chatStageShell.hidden = hideStage;
    }
    if (!isUsage) closeUsageDashboardOverlays();
    // Leaving the Profile, Persona/Settings, or Workspace/Project view commits
    // whatever is still sitting in its save debounce so a quick navigation never loses edits.
    if (!isProfile) flushProfileSave();
    if (!isPersonaEdit && !isSettings) flushSettingsSave();
    flushContainerSave();
    if (!isPersonaEdit) closePersonaFixedModelMenu();
    if (isProfile) {
        renderProfileView();
        return;
    }
    if (isUsage) {
        renderUsageView();
        return;
    }
    if (isModels) {
        renderModelsView();
        return;
    }
    if (isPersonaEdit) {
        // The editor's inputs always edit the *active* persona (editPersona
        // activates before navigating); the title & live card just need to match it.
        if (!getActivePersona()) return navigate({ type: 'personas' });
        syncPersonaEditTitle();
        syncPersonaEditorPreview();
        return;
    }
    if (isSettings) return;

    if (v.type === 'workspace') {
        if (!state.workspaces[v.id]) return navigate({ type: 'workspaces' });
        elements.messagesContainer.innerHTML = '';
        renderContainerPage('workspace', v.id);
        return;
    }
    if (v.type === 'project') {
        if (!state.projects[v.id]) return navigate({ type: 'workspaces' });
        elements.messagesContainer.innerHTML = '';
        renderContainerPage('project', v.id);
        return;
    }
    if (v.type === 'workspaces') {
        renderWorkspacesListMain();
        return;
    }
    if (v.type === 'personas') {
        renderPersonasListMain();
        return;
    }
    if (v.type === 'chat') {
        if (!state.conversations[v.id]) return navigate({ type: 'chats' });
        renderChatThread();
        return;
    }
    // 'chats' (default)
    renderChatsListMain();
}

/** Highlight the rail item for the section the current view belongs to, and refresh Recent chats. */
export function renderRail() {
    const section = currentSection();
    document.querySelectorAll('.rail-item[data-section]').forEach(b =>
        b.classList.toggle('active', b.dataset.section === section));
    renderRailRecent();
}

/**
 * Contextual top bar (UIP-04): shown ONLY while viewing a chat. Left side renders
 * the Stacked Title + Meta header (persona avatar, chat title, persona name, and
 * workspace/project breadcrumb); right side keeps only chat-scoped tools
 * (`View request` when devMode is on, Avatar PIP, and Files).
 *
 * Non-chat sections render clean headers directly (no redundant top bar on
 * desktop, and an inline drawer button next to each page heading on mobile).
 */
export function renderTopBar() {
    const v = state.ui.mainView || {};
    const inChat = v.type === 'chat';
    if (elements.statusBar) elements.statusBar.hidden = !inChat;
    if (elements.workspaceBreadcrumb) elements.workspaceBreadcrumb.hidden = !inChat;
    // Files explorer (CF-01b): per-conversation, so only in a chat.
    if (elements.filesExplorerBtn) elements.filesExplorerBtn.hidden = !inChat;
    if (elements.chatPrivateBtn) elements.chatPrivateBtn.hidden = !inChat;
    // View request (developer): only relevant inside a chat when devMode is on.
    if (elements.viewRequestBtn) elements.viewRequestBtn.hidden = !inChat || !UiPrefs.get('devMode');

    if (!inChat) {
        if (elements.chatPrivateBadge) elements.chatPrivateBadge.hidden = true;
        return;
    }

    const convo = state.conversations[v.id];
    const isPrivate = convo ? Boolean(convo.isPrivate) : Boolean(state.pendingPrivateOverride);
    if (elements.chatPrivateBadge) {
        elements.chatPrivateBadge.hidden = !isPrivate;
        elements.chatPrivateBadge.title = t(
            'chats.privateBadgeTitle',
            {},
            'Private chat — excluded from memory extraction and chat reference'
        );
    }
    if (elements.chatPrivateBtn) {
        elements.chatPrivateBtn.classList.toggle('active', isPrivate);
        elements.chatPrivateBtn.setAttribute('aria-pressed', String(isPrivate));
        elements.chatPrivateBtn.title = isPrivate
            ? t('chats.privateToggleOnTitle', {}, 'Private chat (off-the-record) — click to unmark private')
            : t('chats.privateToggleOffTitle', {}, 'Mark chat as private (excludes from memory and chat reference)');
    }
    const title = (convo && convo.title && convo.title !== 'New Chat')
        ? convo.title
        : t('chat.defaultTitle', {}, 'New Chat');
    if (elements.chatTitleDisplay) elements.chatTitleDisplay.textContent = title;
    if (elements.chatTitleBtn) elements.chatTitleBtn.title = t('chat.renameChatWithTitle', { title }, `${title} — click to rename`);

    const archiveState = getConversationArchiveState(convo);
    const archived = archiveState !== 'none';
    const persona = getConversationPersona(convo);
    const hostLabel = persona
        ? personaDisplayName(persona)
        : t('chat.formerPersona', {}, 'Former persona');
    const personaTitle = archiveState === 'deleted'
        ? t('chat.archivedPersonaTooltip', {}, "Read-only archive — this chat's persona was deleted")
        : (archiveState === 'retired'
            ? t('chat.retiredPersonaTooltip', { name: hostLabel }, `Read-only — ${hostLabel} is retired`)
            : t('chat.personaOptions', {}, 'Persona options'));
    if (elements.headerAssistantName) {
        elements.headerAssistantName.textContent = hostLabel;
    }
    if (elements.chatPersonaBtn) {
        elements.chatPersonaBtn.disabled = archived;
        elements.chatPersonaBtn.title = personaTitle;
        elements.chatPersonaBtn.setAttribute('aria-label', personaTitle);
    }
    const titleRow = elements.chatTitleBtn?.parentElement || elements.chatPersonaBtn?.parentElement;
    if (titleRow) {
        let badge = titleRow.querySelector('.chat-archived-pill');
        if (archived) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'chat-archived-pill';
                const anchor = elements.chatPrivateBadge || elements.chatTitleBtn;
                if (anchor && anchor.parentElement === titleRow) {
                    anchor.insertAdjacentElement('afterend', badge);
                } else {
                    titleRow.appendChild(badge);
                }
            }
            badge.textContent = archiveState === 'retired'
                ? t('persona.retiredBadge', {}, 'Retired')
                : t('chat.archivedReadOnlyBadge', {}, 'Read-only');
            badge.title = personaTitle;
            badge.hidden = false;
        } else if (badge) {
            badge.hidden = true;
        }
    }
    if (elements.chatPersonaAvatarBtn) {
        elements.chatPersonaAvatarBtn.innerHTML = personaAvatarHTML(persona);
        elements.chatPersonaAvatarBtn.disabled = archived;
        elements.chatPersonaAvatarBtn.title = personaTitle;
        elements.chatPersonaAvatarBtn.setAttribute('aria-label', personaTitle);
    }
}

// `setModelIndicator` used to live here — another passenger like
// getActiveConversation was, and moved for the same reason: js/views/models.js
// needs it, and the router must not be imported by a view. It writes the model
// name into two chips and is now in js/model-layer.js, which already holds
// `elements` and everything else about the active model.

// The shell implementations this module owns. main.js registered these while
// they lived there; they belong with the router now.
registerShell({ renderShell, renderMainView, renderRail });
