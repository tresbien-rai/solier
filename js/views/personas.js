/**
 * The Personas view (R-04b, moved verbatim from main.js).
 *
 * The persona tile grid, the card menu, the persona popover, create/edit/delete,
 * and the `.tessera` bundle export/import — including the image normalisation
 * that shrinks avatars and expressions before they go into a bundle.
 *
 * The bundle exporter's blob helpers (`blobToBase64`, `downloadBlob`) moved to
 * util/blob.js once they had a second caller.
 */

import {
    state, getActivePersona, getActivePersonas, getRetiredPersonas, isPersonaRetired,
    getConversationPersona, isArchivedConversation,
} from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { CONFIG } from '../config.js';
import { navigate, updateUI, mobileMenuButtonHTML, registerShell } from '../shell.js';
import {
    PROVIDERS, providerIconHtml, personaModelMode, getPersonaPinStatus, getActiveModelConfig, getCatalogEntry,
} from '../model-layer.js';
import { isPureImageModel } from '../util/model-rules.js';
import {
    personaAvatarHTML, createPersona, applyPersonaModelSettings, hydratePersonas, normalizePersonaRecord,
    personaDisplayName, personaDisplayRole, personaDisplayTagline,
} from '../persona-helpers.js';
import { savePersonas, autoSaveSettings, flushSettingsSave } from '../settings-store.js';
import {
    PERSONA_SECTIONS,
    AUTHORED_SECTION_IDS,
    PERSONA_PROFILE_FIELDS,
    CALLING_CARD_MAX,
    assemblePersonaPrompt,
    buildPersonaCallingCardFallback,
    sectionText,
    sectionBody,
    profileBody,
    profileFieldValue,
    profileFieldCount,
    getProfileFieldLabel,
    getProfileFieldHint,
    getProfileFieldPlaceholder,
    getPersonaSectionLabel,
    getPersonaSectionHelp,
    getPersonaSectionPlaceholder,
} from '../persona-sections.js';
import { t, tp, formatLocaleNumber, getLocale, SUPPORTED_LOCALE_CODES } from '../i18n.js';
import {
    formatClientAliases,
    getPersonaBaseLocale,
    getPersonaCanonicalField,
    getPersonaLocalizedField,
    getPersonaFilledLocales,
    setPersonaLocalizedField,
    localePillHTML,
    localePopoverHTML,
} from '../components/locale-switcher.js';
import { wireTraitEditor, syncTraitEditors } from './persona-traits-editor.js';
import { mountMemoryLibrary, refreshMemoryLibraryLocale } from './memory-library.js';
import { renderConversationList, renderConversation, startNewConversation } from './chats.js';
import { setActiveConversation, forgetConversationDraft } from '../active-conversation.js';
import { UiPrefs } from '../ui-prefs.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';
import { escapeHtml, formatFileSize } from '../util/format.js';
import { blobToBase64, downloadBlob } from '../util/blob.js';
import { positionPopover, attachPopoverOutsideClose } from '../components/menus.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { confirmDialog } from '../components/dialogs.js';
import { trackSave } from '../components/save-indicator.js';
import { wireHintTooltips } from '../components/tooltips.js';

/**
 * Switch the active persona (from the top-bar or Chats persona popover), then
 * land on the home Chats view with that persona active for the next chat.
 * @param {string} personaId
 */
export async function switchPersona(personaId) {
    if (!state.personas[personaId] || isPersonaRetired(state.personas[personaId])) return;

    state.activePersonaId = personaId;
    state.pendingMemoryOverride = undefined;
    state.pendingChatRefOverride = undefined;
    state.pendingBrowseSolierOverride = undefined;
    applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings

    if (state.activeProjectId) {
        state.activeProjectId = null;
        UiPrefs.set('activeProject', null);
    }

    savePersonas();
    state.ui.mainView = { type: 'chats' };
    await updateUI();
}

/**
 * Edit a persona - switch to it and open settings tab
 * @param {string} personaId
 * @param {'identity'|'avatar'|'memories'|'defaults'} [tabId]
 */
export function editPersona(personaId, tabId = 'identity') {
    if (!state.personas[personaId] || isPersonaRetired(state.personas[personaId])) return;

    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings
    savePersonas();
    updateUI();
    navigate({ type: 'persona-edit' });
    showPersonaEditorTab(tabId);
}

/**
 * Top-bar / Chats-strip persona button popover:
 * - Inside a chat: the thread's host persona is locked (no mid-chat persona
 *   switching). Opens a focused quick-jump menu directly into that host
 *   persona's editor tabs (1. Profile & prompt, 2. Memories, 3. Defaults &
 *   capabilities). Disabled on read-only archived threads whose persona was deleted.
 * - On the Chats list (`Next chat starts with`): switches the active persona
 *   for the next chat, or creates/edits/deletes personas.
 * @param {HTMLElement} anchorEl
 */
export function showPersonaPopover(anchorEl) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const v = state.ui.mainView || {};
    const inChat = v.type === 'chat';

    if (inChat) {
        if (isArchivedConversation()) return;
        const hostPersona = getConversationPersona();
        if (!hostPersona) return;

        const menu = document.createElement('div');
        menu.className = 'context-menu context-menu-wide';
        const hostName = personaDisplayName(hostPersona, t('common.untitled', {}, 'Untitled'));
        menu.innerHTML = `
            <div class="context-menu-label">${escapeHtml(hostName)}</div>
            <button type="button" class="context-menu-item" data-edit-tab="identity">${escapeHtml(t('persona.editor.tabIdentity', {}, 'Profile & prompt'))}</button>
            <button type="button" class="context-menu-item" data-edit-tab="memories">${escapeHtml(t('persona.editor.tabMemories', {}, 'Memories'))}</button>
            <button type="button" class="context-menu-item" data-edit-tab="defaults">${escapeHtml(t('persona.editor.tabDefaults', {}, 'Defaults & capabilities'))}</button>
        `;

        positionPopover(menu, anchorEl, 'left');
        menu.querySelectorAll('[data-edit-tab]').forEach(item => {
            item.addEventListener('click', () => {
                menu.remove();
                editPersona(hostPersona.id, item.dataset.editTab);
            });
        });
        attachPopoverOutsideClose(menu, anchorEl);
        return;
    }

    const menu = document.createElement('div');
    menu.className = 'context-menu context-menu-wide';

    const targetPersonaId = state.activePersonaId;
    const activePersona = targetPersonaId ? state.personas[targetPersonaId] : null;

    let html = '';
    if (activePersona) {
        html += `<button class="context-menu-item" data-action="edit">${escapeHtml(t('persona.popover.edit', {}, 'Edit persona'))}</button>`;
    }
    html += `<button class="context-menu-item" data-action="new">${escapeHtml(t('persona.popover.new', {}, '+ New persona'))}</button>`;
    if (activePersona) {
        if (activePersona.isStarter) {
            html += `<button class="context-menu-item danger" data-action="reset">${escapeHtml(t('persona.popover.resetDefaults', {}, 'Reset to defaults…'))}</button>`;
        } else {
            html += `<button class="context-menu-item" data-action="retire">${escapeHtml(t('persona.popover.retire', {}, 'Retire persona'))}</button>`;
        }
    }

    const personas = getActivePersonas()
        .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));
    if (personas.length > 0) {
        html += `<div class="context-menu-separator"></div>`;
        html += `<div class="context-menu-label">${escapeHtml(t('persona.popover.switchHeading', {}, 'Switch persona'))}</div>`;
        personas.forEach(p => {
            const activeCls = p.id === state.activePersonaId ? ' active' : '';
            html += `<button class="context-menu-item${activeCls}" data-persona-id="${escapeHtml(p.id)}"><span>${escapeHtml(personaDisplayName(p, t('common.untitled', {}, 'Untitled')))}</span></button>`;
        });
    }
    menu.innerHTML = html;

    positionPopover(menu, anchorEl, 'left');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            const action = item.dataset.action;
            if (action === 'edit') {
                if (targetPersonaId) editPersona(targetPersonaId);
            } else if (action === 'new') {
                startNewPersona();
            } else if (action === 'reset') {
                if (targetPersonaId) resetStarterPersonaPrompt(targetPersonaId);
            } else if (action === 'retire') {
                if (targetPersonaId) retirePersonaPrompt(targetPersonaId);
            } else if (item.dataset.personaId) {
                switchPersona(item.dataset.personaId);
            }
        });
    });

    attachPopoverOutsideClose(menu, anchorEl);
}

/**
 * Prompt to soft-retire a persona (reversible from the Retired section).
 * @param {string} personaId
 */
async function retirePersonaPrompt(personaId) {
    const persona = state.personas[personaId];
    if (!persona || persona.isStarter || isPersonaRetired(persona)) return;

    const displayName = personaDisplayName(persona);
    const ok = await confirmDialog({
        title: t('persona.retire.title', { name: displayName }, `Retire ${displayName}?`),
        body: t(
            'persona.retire.body',
            { name: displayName },
            `"${displayName}" will move to the Retired section on Personas. Existing chats stay intact as read-only until you restore ${displayName}.`
        ),
        confirmLabel: t('persona.retire.confirmBtn', {}, 'Retire'),
        danger: false,
    });
    if (!ok) return;

    let updated;
    try {
        updated = await trackSave(API.personas.retire(personaId));
    } catch (err) {
        console.error('Failed to retire persona:', err);
        displayError(err, { action: t('errors.actions.retirePersona', {}, 'retire persona') });
        return;
    }

    if (updated && updated.id) {
        state.personas[personaId] = normalizePersonaRecord(updated);
    } else if (state.personas[personaId]) {
        state.personas[personaId].retiredAt = Date.now();
    }

    if (state.activePersonaId === personaId) {
        const remaining = getActivePersonas();
        state.activePersonaId = remaining.length > 0 ? remaining[0].id : null;
        applyPersonaModelSettings(getActivePersona());
    }

    if ((state.ui.mainView || {}).type === 'persona-edit') {
        state.ui.mainView = { type: 'personas' };
    }

    renderConversationList();
    renderConversation();
    await updateUI();
    showToast(t('persona.retire.doneToast', { name: displayName }, `Retired ${displayName}`));
}

/**
 * Restore a soft-retired persona back to active status with its permanent ID.
 * @param {string} personaId
 */
export async function restoreRetiredPersona(personaId) {
    const persona = state.personas[personaId];
    if (!persona || !isPersonaRetired(persona)) return;

    const displayName = personaDisplayName(persona);
    let updated;
    try {
        updated = await trackSave(API.personas.restore(personaId));
    } catch (err) {
        console.error('Failed to restore persona:', err);
        displayError(err, { action: t('errors.actions.restorePersona', {}, 'restore persona') });
        return;
    }

    if (updated && updated.id) {
        state.personas[personaId] = normalizePersonaRecord(updated);
    } else if (state.personas[personaId]) {
        state.personas[personaId].retiredAt = null;
    }

    renderConversationList();
    renderConversation();
    await updateUI();
    showToast(t('persona.retired.restoredToast', { name: displayName }, `Restored ${displayName}`), { type: 'success' });
}

/**
 * Prompt to permanently retire (hard-delete) a persona.
 * @param {string} personaId
 */
async function permanentlyRetirePersonaPrompt(personaId) {
    const persona = state.personas[personaId];
    if (!persona || persona.isStarter) return;

    // Personal unfiled chats delete with the persona; shared Workspace/Project
    // threads survive with `personaId = null` (MEM-01, MEMORY_SYSTEM_DESIGN.md D4).
    const linkedConvos = Object.values(state.conversations).filter(c => c.personaId === personaId);
    const unfiledLinked = linkedConvos.filter(c => !c.workspaceId && !c.projectId);
    const containerLinked = linkedConvos.filter(c => c.workspaceId || c.projectId);

    const displayName = personaDisplayName(persona);
    const body = unfiledLinked.length > 0
        ? tp('persona.permanentRetire.bodyWithChats', unfiledLinked.length, { name: displayName }, {
            one: `"${displayName}", its memories, avatar, and expressions will be permanently removed. This also deletes ${unfiledLinked.length} personal chat (shared workspace chats stay as read-only archives). This can't be undone.`,
            other: `"${displayName}", its memories, avatar, and expressions will be permanently removed. This also deletes ${unfiledLinked.length} personal chats (shared workspace chats stay as read-only archives). This can't be undone.`,
        })
        : t('persona.permanentRetire.body', { name: displayName }, `"${displayName}", its memories, avatar, and expressions will be permanently removed. Shared workspace chats stay as read-only archives. This can't be undone.`);

    const ok = await confirmDialog({
        title: t('persona.permanentRetire.title', { name: displayName }, `Permanently retire ${displayName}?`),
        body,
        confirmLabel: t('persona.permanentRetire.confirmBtn', {}, 'Permanently retire'),
        danger: true,
    });
    if (!ok) return;

    // Server-side delete removes unfiled personal chats while detaching shared
    // Workspace/Project threads (`persona_id = NULL`).
    try {
        await API.personas.delete(personaId);
    } catch (err) {
        console.error('Failed to permanently retire persona:', err);
        displayError(err, { action: t('errors.actions.permanentlyRetirePersona', {}, 'permanently retire persona') });
        return;
    }

    unfiledLinked.forEach(convo => {
        delete state.conversations[convo.id];
        forgetConversationDraft(convo.id);
    });
    containerLinked.forEach(convo => {
        convo.personaId = null;
    });
    delete state.personas[personaId];

    // If we deleted the active persona, switch to another active one.
    if (state.activePersonaId === personaId) {
        const remaining = getActivePersonas();
        state.activePersonaId = remaining.length > 0 ? remaining[0].id : null;
        applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings
    }

    // Clear the active conversation if the cascade took it. 'discard' rather than
    // 'stash': the open chat has just been deleted, so leaving its draft in the
    // composer would let a half-typed message be sent into an unrelated chat —
    // the same defect F-04 fixed for switching, which this path used to miss.
    if (state.activeConversationId && !state.conversations[state.activeConversationId]) {
        setActiveConversation(null, { outgoing: 'discard' });
    }

    // The persona editor always shows the active persona, which just got
    // deleted (or swapped) — fall back to the Personas list instead of
    // silently re-targeting the editor at another persona.
    if ((state.ui.mainView || {}).type === 'persona-edit') {
        state.ui.mainView = { type: 'personas' };
    }

    renderConversationList();
    renderConversation();
    await updateUI();
}

/**
 * Confirm and reset the starter persona (Soli) back to the latest system
 * defaults while keeping existing chats and files intact.
 * @param {string} personaId
 */
async function resetStarterPersonaPrompt(personaId) {
    const persona = state.personas[personaId];
    if (!persona || !persona.isStarter) return;

    const displayName = personaDisplayName(persona);
    const ok = await confirmDialog({
        title: t('persona.reset.title', { name: displayName }, `Reset ${displayName} to defaults?`),
        body: t(
            'persona.reset.body',
            { name: displayName, brand: CONFIG.brand },
            `This restores ${displayName}'s name, avatar, expressions, traits, prompt, and model settings to the latest ${CONFIG.brand} defaults. Your existing chats and files will stay intact.`,
        ),
        confirmLabel: t('persona.reset.confirmBtn', {}, 'Reset to defaults'),
        cancelLabel: t('common.cancel', {}, 'Cancel'),
        danger: true,
    });
    if (!ok) return;

    try {
        const res = await trackSave(API.personas.reset(personaId));
        if (res && res.id) {
            state.personas[personaId] = normalizePersonaRecord(res);
            if (state.activePersonaId === personaId) {
                applyPersonaModelSettings(state.personas[personaId]);
            }
            lastProfilePersonaId = null;
            renderConversationList();
            renderConversation();
            await updateUI();
            syncPersonaEditorPreview();
            if ((state.ui.mainView || {}).type === 'personas') {
                renderPersonasListMain();
            }
            showToast(t('persona.reset.doneToast', { name: personaDisplayName(state.personas[personaId]) }, `${personaDisplayName(state.personas[personaId])} reset to defaults`));
        }
    } catch (err) {
        console.error('Failed to reset starter persona:', err);
        displayError(err, { action: t('errors.actions.resetPersona', {}, 'reset persona') });
    }
}

/**
 * Create a new persona and switch to editing it
 */
async function startNewPersona() {
    let id;
    try {
        id = await createPersona(t('persona.newDefaultName', {}, 'New Persona'));
    } catch (err) {
        console.error('Failed to create persona:', err);
        return;
    }
    editPersona(id);
}

/**
 * Main-area "Personas" section: a character-select grid of portrait tiles —
 * large 1:1 avatar, name, optional role chip, tagline, and visible Chat / Edit
 * actions. Click the card body to make a persona active; the ⋯ menu holds
 * Export and Delete. The top-bar persona popover still handles quick-switch.
 */
export function renderPersonasListMain() {
    const c = elements.messagesContainer;
    const prevOpen = c.contains(document.activeElement)
        ? document.activeElement.closest('[data-persona-open]')?.dataset.personaOpen
        : null;
    const personas = getActivePersonas()
        .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));
    const retiredPersonas = getRetiredPersonas()
        .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));

    const activeBadge = escapeHtml(t('common.active', {}, 'Active'));
    const retiredBadge = escapeHtml(t('persona.retiredBadge', {}, 'Retired'));
    const untitled = t('common.untitled', {}, 'Untitled');
    const addTagline = escapeHtml(t('persona.list.addTagline', {}, 'Add a tagline'));
    const chatLabel = escapeHtml(t('persona.list.chatBtn', {}, 'Chat'));
    const editLabel = escapeHtml(t('common.edit', {}, 'Edit'));
    const restoreLabel = escapeHtml(t('persona.retired.restoreBtn', {}, 'Restore'));
    const permRetireLabel = escapeHtml(t('persona.permanentRetire.shortBtn', {}, 'Permanently retire'));
    const optionsTitle = escapeHtml(t('chat.personaOptions', {}, 'Persona options'));

    const cards = personas.map(p => {
        const active = p.id === state.activePersonaId;
        const tagline = personaDisplayTagline(p);
        const role = personaDisplayRole(p);
        return `
            <div class="persona-tile${active ? ' active' : ''}">
                <div class="persona-tile-open" data-persona-open="${escapeHtml(p.id)}" role="button" tabindex="0">
                    <div class="persona-tile-portrait">
                        ${personaAvatarHTML(p)}
                        ${active ? `<span class="persona-tile-active">${activeBadge}</span>` : ''}
                    </div>
                    <div class="persona-tile-caption">
                        <span class="persona-tile-name">${escapeHtml(personaDisplayName(p, untitled))}</span>
                        ${role ? `<span class="persona-tile-role">${escapeHtml(role)}</span>` : ''}
                        <span class="persona-tile-tagline${tagline ? '' : ' empty'}">${tagline ? escapeHtml(tagline) : addTagline}</span>
                    </div>
                </div>
                <div class="persona-tile-actions">
                    <button type="button" class="btn btn-sm btn-pill btn-soft-accent persona-tile-btn" data-persona-chat="${escapeHtml(p.id)}">${chatLabel}</button>
                    <button type="button" class="btn btn-sm btn-pill btn-secondary persona-tile-btn" data-persona-edit="${escapeHtml(p.id)}">${editLabel}</button>
                </div>
                <button type="button" class="project-menu-btn persona-tile-menu" data-persona-menu="${escapeHtml(p.id)}" title="${optionsTitle}" aria-label="${optionsTitle}">⋯</button>
            </div>`;
    }).join('');

    const retiredCollapsed = Boolean(state.ui.collapsedSections?.has('personas:retired'));
    const retiredCards = retiredPersonas.map(p => {
        const tagline = personaDisplayTagline(p);
        const role = personaDisplayRole(p);
        return `
            <div class="persona-tile is-retired">
                <div class="persona-tile-open is-static">
                    <div class="persona-tile-portrait">
                        ${personaAvatarHTML(p)}
                        <span class="persona-tile-retired">${retiredBadge}</span>
                    </div>
                    <div class="persona-tile-caption">
                        <span class="persona-tile-name">${escapeHtml(personaDisplayName(p, untitled))}</span>
                        ${role ? `<span class="persona-tile-role">${escapeHtml(role)}</span>` : ''}
                        <span class="persona-tile-tagline${tagline ? '' : ' empty'}">${tagline ? escapeHtml(tagline) : addTagline}</span>
                    </div>
                </div>
                <div class="persona-tile-actions persona-tile-actions-retired">
                    <button type="button" class="btn btn-sm btn-pill btn-soft-accent persona-tile-btn" data-persona-restore="${escapeHtml(p.id)}">${restoreLabel}</button>
                    <button type="button" class="btn btn-sm btn-pill btn-secondary persona-tile-btn persona-tile-danger-btn" data-persona-permanent-retire="${escapeHtml(p.id)}">${permRetireLabel}</button>
                </div>
                <button type="button" class="project-menu-btn persona-tile-menu" data-persona-menu="${escapeHtml(p.id)}" title="${optionsTitle}" aria-label="${optionsTitle}">⋯</button>
            </div>`;
    }).join('');

    const retiredSectionHTML = retiredPersonas.length > 0 ? `
        <section class="personas-retired-section" aria-label="${escapeHtml(t('persona.retired.heading', {}, 'Retired'))}">
            <button type="button" class="personas-retired-toggle" id="personasRetiredToggle" aria-expanded="${String(!retiredCollapsed)}">
                <svg class="chevron${retiredCollapsed ? ' is-collapsed' : ''}" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
                <span class="personas-retired-heading">${escapeHtml(t('persona.retired.heading', {}, 'Retired'))}</span>
                <span class="personas-retired-count">${escapeHtml(formatLocaleNumber(retiredPersonas.length))}</span>
            </button>
            <div class="persona-tile-grid personas-retired-grid" id="personasRetiredGrid"${retiredCollapsed ? ' hidden' : ''}>${retiredCards}</div>
        </section>` : '';

    c.innerHTML = `
        <div class="section-view">
            <div class="section-head">
                <div class="section-head-left">
                    ${mobileMenuButtonHTML()}
                    <h1 class="section-title">${escapeHtml(t('nav.personas', {}, 'Personas'))}</h1>
                </div>
                <div class="section-head-actions">
                    <button class="section-secondary-btn" id="personaImportBtn" type="button">${escapeHtml(t('persona.list.importBtn', {}, 'Import…'))}</button>
                    <button class="section-new-btn" id="personaNewBtn" type="button">${escapeHtml(t('persona.list.newBtn', {}, '+ New persona'))}</button>
                </div>
            </div>
            ${personas.length ? `<div class="persona-tile-grid">${cards}</div>` : `<p class="empty-state small">${escapeHtml(t('persona.list.empty', {}, 'No personas yet.'))}</p>`}
            ${retiredSectionHTML}
        </div>`;

    const nb = c.querySelector('#personaNewBtn');
    if (nb) nb.addEventListener('click', startNewPersona);
    const ib = c.querySelector('#personaImportBtn');
    if (ib) ib.addEventListener('click', promptPersonaImport);
    const rt = c.querySelector('#personasRetiredToggle');
    if (rt) {
        rt.addEventListener('click', () => {
            if (!state.ui.collapsedSections) state.ui.collapsedSections = new Set();
            if (state.ui.collapsedSections.has('personas:retired')) {
                state.ui.collapsedSections.delete('personas:retired');
            } else {
                state.ui.collapsedSections.add('personas:retired');
            }
            renderPersonasListMain();
        });
    }
    c.querySelectorAll('[data-persona-open]:not(.is-static)').forEach(el => {
        el.addEventListener('click', () => activatePersona(el.dataset.personaOpen));
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activatePersona(el.dataset.personaOpen);
            }
        });
    });
    c.querySelectorAll('[data-persona-chat]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); chatWithPersona(btn.dataset.personaChat); }));
    c.querySelectorAll('[data-persona-edit]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); editPersona(btn.dataset.personaEdit); }));
    c.querySelectorAll('[data-persona-restore]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); restoreRetiredPersona(btn.dataset.personaRestore); }));
    c.querySelectorAll('[data-persona-permanent-retire]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); permanentlyRetirePersonaPrompt(btn.dataset.personaPermanentRetire); }));
    c.querySelectorAll('[data-persona-menu]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); showPersonaCardMenu(btn, btn.dataset.personaMenu); }));

    if (prevOpen) {
        const nextOpen = [...c.querySelectorAll('[data-persona-open]')].find(el => el.dataset.personaOpen === prevOpen);
        if (nextOpen) nextOpen.focus({ preventScroll: true });
    }
}

/** Make a persona active from the Personas section (stays on the section). */
export function activatePersona(personaId) {
    if (!state.personas[personaId] || isPersonaRetired(state.personas[personaId])) return;
    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings
    savePersonas();
    updateUI(); // refreshes the section (Active badge) + header
}

/** Activate a persona and immediately start a new chat with it (optionally in `container`). */
export async function chatWithPersona(personaId, container = null) {
    if (!state.personas[personaId] || isPersonaRetired(state.personas[personaId])) return;
    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona());
    savePersonas();
    await startNewConversation(container);
}

const BUNDLE_FORMAT = 'solier.bundle';

const BUNDLE_VERSION = 1;

/** Longest edge for normalized art. The UI never renders above 480px. */
const BUNDLE_IMAGE_MAX_EDGE = 512;

const BUNDLE_IMAGE_QUALITY = 0.82;

/**
 * Fetch an image URL and return it as `{ mimeType, data }` with base64 data.
 * Normalizes to WebP within BUNDLE_IMAGE_MAX_EDGE unless `fullQuality`, which
 * ships the original bytes untouched.
 * @param {string} url
 * @param {boolean} fullQuality
 * @returns {Promise<{mimeType: string, data: string}|null>} null if unavailable
 */
async function imageToBundleEntry(url, fullQuality) {
    let blob;
    try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) return null;
        blob = await res.blob();
    } catch {
        return null;
    }
    if (!blob || blob.size === 0) return null;

    if (!fullQuality) {
        try {
            blob = await normalizeImageBlob(blob);
        } catch {
            /* fall through and ship the original */
        }
    }
    const data = await blobToBase64(blob);
    return data ? { mimeType: blob.type || 'image/png', data } : null;
}

/**
 * Downscale a blob to fit BUNDLE_IMAGE_MAX_EDGE and re-encode as WebP.
 * Images already within bounds are still re-encoded — that's usually where
 * most of the size saving comes from.
 * @param {Blob} blob
 * @returns {Promise<Blob>}
 */
async function normalizeImageBlob(blob) {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, BUNDLE_IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const out = await new Promise(r => canvas.toBlob(r, 'image/webp', BUNDLE_IMAGE_QUALITY));
    return out || blob;
}

/**
 * Build and download a `carte.<Name>.solier` bundle for a persona.
 *
 * The model pin and file-tools flag are deliberately left out: neither is the
 * exporter's decision to make about whoever imports this.
 * @param {string} personaId
 * @param {{fullQuality?: boolean}} [opts]
 */
async function exportPersona(personaId, opts = {}) {
    const persona = state.personas[personaId];
    if (!persona) return;
    const fullQuality = !!opts.fullQuality;

    showToast(t('persona.export.preparingToast', { name: personaDisplayName(persona) }, `Preparing ${personaDisplayName(persona)}…`));
    try {
        const cacheBust = persona.updatedAt ? `?v=${persona.updatedAt}` : '';
        const avatar = persona.avatarFilename
            ? await imageToBundleEntry(`${API.avatars.getUrl(persona.id)}${cacheBust}`, fullQuality)
            : null;

        const expressions = {};
        for (const [name, expr] of Object.entries(persona.expressions || {})) {
            expressions[name] = {
                emoji: expr.emoji || '🙂',
                image: expr.imageKey
                    ? await imageToBundleEntry(`${API.avatars.getExpressionUrl(persona.id, name)}${cacheBust}`, fullQuality)
                    : null,
            };
        }

        const bundle = {
            format: BUNDLE_FORMAT,
            version: BUNDLE_VERSION,
            kind: 'persona',
            exportedAt: Date.now(),
            persona: {
                id: persona.id,
                name: persona.name || 'Untitled',
                tagline: persona.tagline || '',
                roleLabel: persona.roleLabel || '',
                localizedMeta: persona.localizedMeta || {},
                systemPrompt: persona.systemPrompt || '',
                sections: persona.sections || {},
                traits: persona.traits || {},
                profile: persona.profile || {},
                callingCard: persona.callingCard || '',
                avatar,
                expressions,
            },
        };

        const json = JSON.stringify(bundle, null, 2);
        const slug = (persona.name || 'persona').trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'persona';
        const filename = `carte.${slug}.solier`;
        downloadBlob(new Blob([json], { type: 'application/json' }), filename);
        showToast(t('persona.export.exportedToast', { filename, size: formatFileSize(json.length) }, `Exported ${filename} (${formatFileSize(json.length)})`), { type: 'success' });
    } catch (err) {
        console.error('Failed to export persona:', err);
        displayError(err, { action: t('errors.actions.exportPersona', {}, 'export persona') });
    }
}

/**
 * Read a `.solier` persona carte file and import it as a new persona. The file
 * is parsed here only to fail fast on malformed JSON — the server does the real
 * validation, since the file is untrusted.
 * @param {File} file
 */
async function importPersonaFromFile(file) {
    if (!file) return;
    let bundle;
    try {
        bundle = JSON.parse(await file.text());
    } catch {
        showToast(t('persona.import.unreadableToast', { brand: CONFIG.brand }, `That file isn't a readable ${CONFIG.brand} bundle`), { type: 'warning' });
        return;
    }

    try {
        const created = await API.personas.import(bundle);
        hydratePersonas(await API.personas.list());
        renderPersonasListMain();
        showToast(t('persona.import.importedToast', { name: created.name }, `Imported "${created.name}"`), { type: 'success' });
    } catch (err) {
        console.error('Failed to import persona:', err);
        displayError(err, { action: t('errors.actions.importPersona', {}, 'import persona') });
    }
}

/** Open a file picker and import the chosen `.solier` persona carte. */
function promptPersonaImport() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.solier,.json,application/json';
    input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        if (file) importPersonaFromFile(file);
    });
    input.click();
}

function showPersonaCardMenu(anchorEl, personaId) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const persona = state.personas[personaId];
    if (!persona) return;
    const retired = isPersonaRetired(persona);
    let lifecycleActions = '';
    if (persona.isStarter) {
        lifecycleActions = `<button class="context-menu-item danger" data-action="reset">${escapeHtml(t('persona.popover.resetDefaults', {}, 'Reset to defaults…'))}</button>`;
    } else if (retired) {
        lifecycleActions = `
            <button class="context-menu-item" data-action="restore">${escapeHtml(t('persona.retired.restoreBtn', {}, 'Restore'))}</button>
            <button class="context-menu-item danger" data-action="permanent-retire">${escapeHtml(t('persona.permanentRetire.shortBtn', {}, 'Permanently retire'))}</button>
        `;
    } else {
        lifecycleActions = `<button class="context-menu-item" data-action="retire">${escapeHtml(t('persona.retire.confirmBtn', {}, 'Retire'))}</button>`;
    }

    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = `
        <button class="context-menu-item" data-action="export">${escapeHtml(t('persona.menu.export', {}, 'Export'))}</button>
        <button class="context-menu-item" data-action="export-full">${escapeHtml(t('persona.menu.exportFullQuality', {}, 'Export (full quality)'))}</button>
        ${lifecycleActions}
    `;
    positionPopover(menu, anchorEl, 'right');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            const action = item.dataset.action;
            if (action === 'export') exportPersona(personaId);
            else if (action === 'export-full') exportPersona(personaId, { fullQuality: true });
            else if (action === 'reset') resetStarterPersonaPrompt(personaId);
            else if (action === 'retire') retirePersonaPrompt(personaId);
            else if (action === 'restore') restoreRetiredPersona(personaId);
            else if (action === 'permanent-retire') permanentlyRetirePersonaPrompt(personaId);
        });
    });
    attachPopoverOutsideClose(menu, anchorEl);
}


// ===== Persona section fields (PS-02) =====
//
// The five named sections get their own textareas in the persona editor. They
// are BUILT from the vocabulary in js/persona-sections.js rather than written
// into index.html, so adding, renaming or reordering a section is a one-line
// change in one file and the editor follows automatically.
//
// `general` is deliberately NOT built here: it is the static `#systemPrompt`
// textarea, which writes the original column. Keeping it static keeps every
// existing DOM cache, listener and save path valid, and PS-01's whole point was
// that nothing about the legacy field had to move.

const CHEV_SVG = '<svg class="profile-details-chev" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

/** True once the fields exist, so a repaint sets values instead of rebuilding. */
let sectionFieldsBuilt = false;
/** Track which persona id last synced the Basic details disclosure open state. */
let lastProfilePersonaId = null;
/** Active synced editing locale across Persona Display name, Full name, and Card fields. */
let personaEditLocale = null;
let lastLocalePersonaId = null;
/** Active bottom-bar drawer: null | 'preview' | 'breakdown'. */
let activePersonaDrawer = null;
/** Active field key for whichever locale popover was most recently opened. */
let activeLocaleTriggerField = 'name';

function ensurePersonaEditLocale(persona) {
    const pid = persona ? persona.id : null;
    if (!personaEditLocale || !SUPPORTED_LOCALE_CODES.includes(personaEditLocale) || pid !== lastLocalePersonaId) {
        lastLocalePersonaId = pid;
        personaEditLocale = getLocale();
    }
    return personaEditLocale;
}

/** The textarea for one section id. */
function sectionField(id) {
    return document.getElementById(`personaSection_${id}`);
}

/** The input/textarea for one profile field id. */
function profileFieldEl(id) {
    return document.getElementById(`personaProfile_${id}`);
}

/** Update the collapsible Basic details header badge count. */
function updatePersonaProfileMeta(count) {
    const meta = document.getElementById('personaProfileMeta');
    if (!meta) return;
    if (count === 0) {
        meta.textContent = t('profile.optionalBadge', {}, 'Optional');
        meta.classList.remove('has-values');
    } else {
        meta.textContent = tp('persona.profile.metaCount', count, { count: formatLocaleNumber(count) }, {
            one: '{count} field',
            other: '{count} fields',
        });
        meta.classList.add('has-values');
    }
}

function countDomProfileFields(persona = getActivePersona()) {
    let n = 0;
    for (const f of PERSONA_PROFILE_FIELDS) {
        if (f.id === 'fullName') {
            const hasFull = persona && (getPersonaCanonicalField(persona, 'fullName').trim() || getPersonaFilledLocales(persona, 'fullName').length > 0);
            const el = profileFieldEl('fullName');
            if (hasFull || (el && el.value.trim())) n++;
            continue;
        }
        const el = profileFieldEl(f.id);
        if (el && el.value.trim()) n++;
    }
    return n;
}

const SPARKLE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"></path></svg>';

function syncCallingCardField(persona = getActivePersona(), { fromDom = false } = {}) {
    const input = document.getElementById('personaCallingCard');
    const wrap = document.getElementById('personaCallingCardWrap');
    const badge = document.getElementById('personaCallingCardBadge');
    const countEl = document.getElementById('personaCallingCardCount');
    const genBtn = document.getElementById('personaCallingCardGenBtn');
    const busyLabel = document.getElementById('personaCallingCardBusyLabel');
    if (!input || !wrap) return;

    const isGenerating = Boolean(persona && state.ui.generatingCallingCardIds.has(persona.id));
    wrap.classList.toggle('is-generating', isGenerating);
    wrap.setAttribute('aria-busy', String(isGenerating));
    input.dataset.generating = String(isGenerating);
    input.readOnly = isGenerating;
    if (genBtn) genBtn.disabled = isGenerating || !persona;
    if (busyLabel) {
        busyLabel.textContent = t('persona.callingCard.generatingStatus', {}, 'Generating with Aux…');
    }

    if (!isGenerating && document.activeElement !== input) {
        input.value = persona ? (persona.callingCard || '') : '';
    }

    const snap = buildPersonaEffectiveSnapshot(persona, { fromDom });
    const fallback = snap ? buildPersonaCallingCardFallback(snap) : '';
    input.placeholder = fallback
        ? t('persona.callingCard.autoPlaceholder', { summary: fallback }, `Auto-derived when blank: ${fallback}`)
        : t(
            'persona.callingCard.emptyPlaceholder',
            {},
            'Write a short summary of who this persona is, or click Generate to distill one with your Aux model.'
        );

    const currentText = input.value.trim();
    if (countEl) {
        countEl.textContent = `${input.value.length}/${CALLING_CARD_MAX}`;
    }
    if (badge) {
        if (currentText) {
            badge.textContent = t('persona.callingCard.badgeCustom', {}, 'Custom');
            badge.classList.add('has-values');
        } else if (fallback) {
            badge.textContent = t('persona.callingCard.badgeFallback', {}, 'Auto fallback');
            badge.classList.remove('has-values');
        } else {
            badge.textContent = t('profile.optionalBadge', {}, 'Optional');
            badge.classList.remove('has-values');
        }
    }
}

async function handleGenerateCallingCard() {
    const persona = getActivePersona();
    if (!persona || state.ui.generatingCallingCardIds.has(persona.id)) return;

    const aux = state.settings?.auxModel;
    if (!aux || !aux.provider || !aux.model) {
        showToast(
            t('persona.callingCard.noAuxToast', {}, 'Pick an Aux model in Models before generating a calling card.'),
            { type: 'warning' }
        );
        return;
    }
    if (!state.apiKeyStatus[aux.provider]?.hasKey) {
        showToast(
            t('persona.callingCard.noAuxKeyToast', {}, 'Add an API key for your Aux model in Models first.'),
            { type: 'warning' }
        );
        return;
    }

    const snap = buildPersonaEffectiveSnapshot(persona, { fromDom: true });
    const assembledPrompt = snap ? assemblePersonaPrompt(snap) : '';
    if (!assembledPrompt && !(snap?.roleLabel || '').trim() && !(snap?.tagline || '').trim()) {
        showToast(
            t('persona.callingCard.emptyPersonaToast', {}, 'Add some character details, traits, or prompt text before generating a calling card.'),
            { type: 'warning' }
        );
        return;
    }

    // Mark in-flight BEFORE flushing pending autosaves so any concurrent
    // `savePersonas()` omits `callingCard` while persisting the rest of the sheet.
    const targetId = persona.id;
    state.ui.generatingCallingCardIds.add(targetId);
    flushSettingsSave();
    syncCallingCardField(getActivePersona(), { fromDom: true });

    try {
        const res = await trackSave(
            API.personas.generateCallingCard(targetId, {
                name: snap?.name || persona.name,
                roleLabel: snap?.roleLabel || persona.roleLabel || '',
                tagline: snap?.tagline || persona.tagline || '',
                assembledPrompt,
            }),
            { savedLabel: t('persona.callingCard.generatedToast', {}, 'Calling card generated') }
        );
        if (state.personas[targetId] && res && typeof res.callingCard === 'string') {
            state.personas[targetId].callingCard = res.callingCard;
            state.personas[targetId].updatedAt = res.persona?.updatedAt || Date.now();
            if (getActivePersona()?.id === targetId) {
                const input = document.getElementById('personaCallingCard');
                if (input) input.value = res.callingCard;
            }
        }
    } catch (err) {
        console.error('Failed to generate persona calling card:', err);
        displayError(err, { action: t('errors.actions.generateCallingCard', {}, 'generate calling card') });
    } finally {
        state.ui.generatingCallingCardIds.delete(targetId);
        syncCallingCardField(getActivePersona(), { fromDom: true });
    }
}

/**
 * Build the nested Basic details disclosure (mounted inside `#personaBasicDetailsMount`),
 * the Calling card section below it (`#personaCallingCardMount`), and the five authored
 * prompt section cards (mounted inside `#personaSectionFields`) once.
 */
function buildPersonaSectionFields() {
    const host = elements.personaSectionFields;
    const detailsMount = document.getElementById('personaBasicDetailsMount');
    const callingCardMount = document.getElementById('personaCallingCardMount');
    if (!host) return;

    const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));
    const profileFieldsMarkup = PERSONA_PROFILE_FIELDS.map((field) => {
        const fid = escapeHtml(field.id);
        const spanClass = field.width === 'full' ? ' full' : '';
        const hint = getProfileFieldHint(field);
        const titleAttr = hint ? ` title="${escapeHtml(hint)}"` : '';
        const placeholder = getProfileFieldPlaceholder(field);
        const label = getProfileFieldLabel(field);
        let control;
        if (field.type === 'textarea') {
            control = `<div class="textarea-resizable">
                    <textarea id="personaProfile_${fid}" class="persona-profile-input"
                              data-profile-field="${fid}" rows="${field.rows || 2}"
                              placeholder="${escapeHtml(placeholder)}"></textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
               </div>`;
        } else if (field.localized) {
            control = `<div class="localized-input-wrap">
                    <input type="text" id="personaProfile_${fid}" class="persona-profile-input"
                           data-profile-field="${fid}" maxlength="80"
                           placeholder="${escapeHtml(placeholder)}"${titleAttr}>
                    <span class="inside-pill-slot" id="personaFullNameLocSlot"></span>
               </div>`;
        } else {
            control = `<input type="text" id="personaProfile_${fid}" class="persona-profile-input"
                      data-profile-field="${fid}" placeholder="${escapeHtml(placeholder)}"${titleAttr}>`;
        }
        return `
            <div class="profile-detail-field${spanClass}" data-profile-field-wrap="${fid}">
                <label for="personaProfile_${fid}"${titleAttr}>${escapeHtml(label)}</label>
                ${control}
            </div>`;
    }).join('');

    const profileBlock = `
        <details class="profile-details-disclosure" id="personaProfileDisclosure">
            <summary class="profile-details-summary">
                <div class="setting-copy">
                    <span class="setting-label persona-profile-title">${escapeHtml(t('persona.profile.title', {}, 'Basic details'))}</span>
                    <span class="setting-desc persona-profile-help">${escapeHtml(t('persona.profile.help', {}, 'Optional character details sent at the top of the prompt — useful for tying the persona to its avatar and cultural lens. Empty fields are left out.'))}</span>
                </div>
                <div class="profile-details-meta-wrap">
                    <span class="profile-details-badge" id="personaProfileMeta">${escapeHtml(t('profile.optionalBadge', {}, 'Optional'))}</span>
                    ${CHEV_SVG}
                </div>
            </summary>
            <div class="profile-details-body">
                <div class="profile-details-grid">${profileFieldsMarkup}</div>
            </div>
        </details>`;

    if (detailsMount) {
        detailsMount.innerHTML = profileBlock;
        detailsMount.addEventListener('input', (e) => {
            const fid = e.target.dataset.profileField;
            if (!fid) return;
            const persona = getActivePersona();
            if (fid === 'fullName' && persona) {
                setPersonaLocalizedField(persona, 'fullName', ensurePersonaEditLocale(persona), e.target.value);
                syncPersonaLocalizedPills(persona);
            }
            updatePersonaProfileMeta(countDomProfileFields(persona));
            syncCallingCardField(persona, { fromDom: true });
            syncPersonaBottomBar(persona, { fromDom: true });
            autoSaveSettings();
        });
    }

    if (callingCardMount) {
        const tipId = 'personaCallingCardHintTip';
        const labelText = escapeHtml(t('persona.callingCard.title', {}, 'Calling card'));
        const aboutAria = escapeHtml(t('persona.callingCard.aboutAria', {}, 'About calling card'));
        const tipText = escapeHtml(t(
            'persona.callingCard.tooltip',
            {},
            "How Solier and other personas internally recognize this persona when browsing the study. Never included in this persona's own prompt. Leave blank to auto-derive from Basic details and Personality at zero token cost."
        ));
        const subDesc = escapeHtml(t(
            'persona.callingCard.help',
            {},
            "Internal colleague summary for study browsing — never sent in this persona's own prompt."
        ));
        const genLabel = escapeHtml(t('persona.callingCard.generateBtn', {}, 'Generate'));

        callingCardMount.innerHTML = `
            <div class="calling-card-block" id="personaCallingCardBlock">
                <div class="calling-card-head">
                    <div class="setting-copy">
                        <div class="calling-card-title-row">
                            <label class="setting-label persona-profile-title" for="personaCallingCard">${labelText}</label>
                            <button type="button" class="calling-card-info-btn" interestfor="${tipId}" popovertarget="${tipId}" popovertargetaction="show" aria-label="${aboutAria}">?</button>
                            <div class="hint-tooltip" id="${tipId}" popover="hint">${tipText}</div>
                        </div>
                        <span class="setting-desc">${subDesc}</span>
                    </div>
                    <div class="calling-card-controls">
                        <span class="profile-details-badge" id="personaCallingCardBadge">${escapeHtml(t('profile.optionalBadge', {}, 'Optional'))}</span>
                        <button type="button" class="btn btn-secondary btn-pill btn-sm calling-card-gen-btn" id="personaCallingCardGenBtn">
                            ${SPARKLE_SVG}<span class="ui-btn-label">${genLabel}</span>
                        </button>
                    </div>
                </div>
                <div class="calling-card-body">
                    <div class="calling-card-field-wrap textarea-resizable" id="personaCallingCardWrap" aria-busy="false">
                        <textarea id="personaCallingCard" class="calling-card-textarea" rows="3" maxlength="${CALLING_CARD_MAX}"></textarea>
                        <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
                        <div class="calling-card-busy-overlay" aria-hidden="true">
                            <span class="calling-card-spinner"></span>
                            <span id="personaCallingCardBusyLabel"></span>
                        </div>
                    </div>
                    <div class="calling-card-foot">
                        <span class="calling-card-count" id="personaCallingCardCount">0/${CALLING_CARD_MAX}</span>
                    </div>
                </div>
            </div>`;

        wireHintTooltips(callingCardMount);
        const ccInput = document.getElementById('personaCallingCard');
        ccInput?.addEventListener('input', () => {
            const p = getActivePersona();
            if (p && ccInput.dataset.generating !== 'true') {
                p.callingCard = ccInput.value.trim();
            }
            syncCallingCardField(p, { fromDom: true });
            autoSaveSettings();
        });
        document.getElementById('personaCallingCardGenBtn')
            ?.addEventListener('click', handleGenerateCallingCard);
    }

    const promptTextLabel = escapeHtml(t('persona.section.promptText', {}, 'Prompt text'));
    const sectionsMarkup = AUTHORED_SECTION_IDS.map((id) => {
        const section = PERSONA_SECTIONS.find((s) => s.id === id);
        const sid = escapeHtml(id);
        return `
            <div class="prompt-card persona-section" data-persona-section-block="${sid}">
                <div class="prompt-card-head">
                    <div class="prompt-card-title-row">
                        <label class="prompt-card-title" for="personaSection_${sid}">${escapeHtml(getPersonaSectionLabel(section))}</label>
                        <span class="prompt-card-tokens" data-sec-tokens="${sid}"></span>
                    </div>
                    <p class="help-text">${escapeHtml(getPersonaSectionHelp(section))}</p>
                </div>
                <div class="prompt-card-body">
                    <div class="trait-tags" data-trait-tags="${sid}"></div>
                    <div class="trait-panel">
                        <div class="trait-panel-cap">${promptTextLabel}</div>
                        <div class="trait-text" data-trait-text="${sid}"></div>
                        <div class="textarea-resizable">
                            <textarea id="personaSection_${sid}" class="persona-section-field"
                                      data-section-id="${sid}" rows="2"
                                      placeholder="${escapeHtml(getPersonaSectionPlaceholder(section))}"></textarea>
                            <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
                        </div>
                    </div>
                </div>
            </div>`;
    }).join('');

    host.innerHTML = sectionsMarkup;

    host.addEventListener('input', (e) => {
        if (e.target.dataset.sectionId) {
            const p = getActivePersona();
            syncCallingCardField(p, { fromDom: true });
            syncPersonaBottomBar(p, { fromDom: true });
            autoSaveSettings();
        }
    });
    wireTraitEditor(host, () => {
        const p = getActivePersona();
        syncCallingCardField(p, { fromDom: true });
        syncPersonaBottomBar(p, { fromDom: true });
    });
    setupTextareaResizers();
    sectionFieldsBuilt = true;
}

/**
 * Reflect a persona's profile, localized fields, and sections into the editor fields.
 * Skips whichever field currently has focus.
 *
 * @param {Object|null} persona
 */
export function syncPersonaSectionFields(persona) {
    if (!elements.personaSectionFields) return;
    if (!sectionFieldsBuilt) buildPersonaSectionFields();

    const loc = ensurePersonaEditLocale(persona);

    for (const f of PERSONA_PROFILE_FIELDS) {
        const el = profileFieldEl(f.id);
        if (!el) continue;
        if (f.id === 'fullName') {
            const fallback = persona ? getPersonaCanonicalField(persona, 'fullName').trim() : '';
            el.placeholder = fallback || getProfileFieldPlaceholder(f);
            if (el !== document.activeElement) {
                el.value = persona ? getPersonaLocalizedField(persona, 'fullName', loc) : '';
            }
            continue;
        }
        if (el !== document.activeElement) {
            el.value = persona ? profileFieldValue(persona, f.id) : '';
        }
    }
    const filledCount = persona ? profileFieldCount(persona) : 0;
    updatePersonaProfileMeta(filledCount);
    const pid = persona ? persona.id : null;
    if (pid !== lastProfilePersonaId) {
        lastProfilePersonaId = pid;
        const disclosure = document.getElementById('personaProfileDisclosure');
        if (disclosure) disclosure.open = filledCount > 0;
    }

    for (const id of AUTHORED_SECTION_IDS) {
        const field = sectionField(id);
        if (!field || field === document.activeElement) continue;
        field.value = persona ? sectionText(persona, id) : '';
    }
    syncTraitEditors(persona);
    syncCallingCardField(persona, { fromDom: false });
    syncPersonaEditorPreview();
    if (activePersonaTab === 'memories') {
        syncPersonaMemoriesTabContent(persona);
    }
}

// ===== Persona editor layout: 4-tab strip, WYSIWYG Stage/Modal Card & centered bottom bar =====

const PERSONA_TABS = [
    { id: 'identity', label: 'Profile & prompt', labelKey: 'persona.editor.tabIdentity' },
    { id: 'avatar', label: 'Expressions', labelKey: 'persona.editor.tabAvatar' },
    { id: 'memories', label: 'Memories', labelKey: 'persona.editor.tabMemories' },
    { id: 'defaults', label: 'Defaults & capabilities', labelKey: 'persona.editor.tabDefaults' },
];

const DEFAULT_PERSONA_TAB = 'identity';
let activePersonaTab = DEFAULT_PERSONA_TAB;
let personaEditorBuilt = false;

function resolveModelDisplayName(provider, modelId) {
    if (!modelId) return '';
    const list = (provider && state.settings.customModels[provider]) || [];
    const entry = list.find((m) => m.id === modelId);
    return entry ? entry.name : modelId;
}

function syncPersonaLocalizedPills(persona) {
    const loc = ensurePersonaEditLocale(persona);
    const nameSlot = document.getElementById('personaDisplayNameLocSlot');
    if (nameSlot) {
        nameSlot.innerHTML = localePillHTML({
            activeLocale: loc,
            filledLocales: persona ? getPersonaFilledLocales(persona, 'name') : [],
            popoverId: 'personaLocalePopover',
            triggerKey: 'name',
        });
    }
    const fullSlot = document.getElementById('personaFullNameLocSlot');
    if (fullSlot) {
        fullSlot.innerHTML = localePillHTML({
            activeLocale: loc,
            filledLocales: persona ? getPersonaFilledLocales(persona, 'fullName') : [],
            popoverId: 'personaLocalePopover',
            triggerKey: 'fullName',
        });
    }
}

function mountWysiwygPersonaCard(hostId, persona, { isModal = false, allowExpandModal = false, popoverId = 'personaLocalePopover' } = {}) {
    const host = document.getElementById(hostId);
    if (!host) return;
    const loc = ensurePersonaEditLocale(persona);
    const roleId = `${hostId}_role`;
    const tagId = `${hostId}_tag`;

    const displayName = (persona && (getPersonaLocalizedField(persona, 'name', loc).trim() || getPersonaCanonicalField(persona, 'name').trim()))
        || CONFIG.defaults.assistantName;
    const roleVal = persona ? getPersonaLocalizedField(persona, 'roleLabel', loc) : '';
    const tagVal = persona ? getPersonaLocalizedField(persona, 'tagline', loc) : '';
    const roleFallback = (persona && getPersonaCanonicalField(persona, 'roleLabel').trim())
        || t('persona.card.addRolePlaceholder', {}, '+ Add role badge');
    const tagFallback = (persona && getPersonaCanonicalField(persona, 'tagline').trim())
        || t('persona.list.addTagline', {}, 'Add a tagline');

    const isActive = !!(persona && persona.id === state.activePersonaId);
    const firstEmoji = Object.values(persona?.expressions || {})[0]?.emoji || '';
    const avatarKey = persona
        ? `${persona.id}|${persona.avatarFilename || ''}|${persona.avatarVersion || ''}|${firstEmoji}|${isActive ? 1 : 0}|${loc}`
        : `none|${loc}`;
    const portraitInner = `${personaAvatarHTML(persona)}${isActive ? `<span class="persona-tile-active">${escapeHtml(t('common.active', {}, 'Active'))}</span>` : ''}`;

    const cardHeading = escapeHtml(t('persona.card.heading', {}, 'Persona card'));
    const cardHint = escapeHtml(t('persona.card.editHint', {}, 'Click badge or tagline to edit'));
    const roleAria = escapeHtml(t('persona.identity.roleLabel', {}, 'Role'));
    const tagAria = escapeHtml(t('persona.identity.taglineLabel', {}, 'Tagline'));
    const cardFilled = persona ? getPersonaFilledLocales(persona, 'name') : [];
    const pillHtml = localePillHTML({
        activeLocale: loc,
        filledLocales: cardFilled,
        popoverId,
        triggerKey: 'name',
    });

    let roleInp = document.getElementById(roleId);
    let tagInp = document.getElementById(tagId);

    if (!roleInp || !tagInp) {
        const titleAttr = isModal ? ' id="personaCardDialogTitle"' : '';
        const expandTitle = escapeHtml(t('persona.card.expandModalTitle', {}, 'Open floating card preview'));
        const closeTitle = escapeHtml(t('common.close', {}, 'Close'));
        const actionBtn = isModal
            ? `<button type="button" class="card-icon-btn" data-close-persona-card-modal="1" title="${closeTitle}" aria-label="${closeTitle}">×</button>`
            : (allowExpandModal
                ? `<button type="button" class="card-icon-btn" data-open-persona-card-modal="1" title="${expandTitle}" aria-label="${expandTitle}">⤢</button>`
                : '');

        host.innerHTML = `
            <div class="persona-live-card-head">
                <span class="persona-card-head-title"${titleAttr}>${cardHeading}</span>
                <div class="persona-live-card-actions">
                    <span class="card-loc-slot">${pillHtml}</span>
                    ${actionBtn}
                </div>
            </div>
            <div class="persona-tile-portrait" data-avatar-key="${escapeHtml(avatarKey)}">${portraitInner}</div>
            <div class="persona-tile-caption">
                <span class="persona-tile-name">${escapeHtml(displayName)}</span>
                <div class="card-wysiwyg-field">
                    <div class="card-role-row">
                        <input type="text" class="card-role-input" id="${roleId}" maxlength="24"
                               placeholder="${escapeHtml(roleFallback)}" value="${escapeHtml(roleVal)}" aria-label="${roleAria}">
                        <span class="card-inline-count" data-count-for="${roleId}">${roleVal.length}/24</span>
                    </div>
                </div>
                <div class="card-wysiwyg-field">
                    <textarea class="card-tagline-input" id="${tagId}" rows="2" maxlength="80"
                              placeholder="${escapeHtml(tagFallback)}" aria-label="${tagAria}">${escapeHtml(tagVal)}</textarea>
                    <span class="card-inline-count card-tagline-count" data-count-for="${tagId}">${tagVal.length}/80</span>
                </div>
            </div>
            <div class="card-wysiwyg-hint"><span>${cardHint}</span></div>`;

        roleInp = document.getElementById(roleId);
        tagInp = document.getElementById(tagId);

        roleInp.addEventListener('input', (e) => {
            const p = getActivePersona();
            if (!p) return;
            setPersonaLocalizedField(p, 'roleLabel', ensurePersonaEditLocale(p), e.target.value);
            syncPersonaEditorPreview();
            autoSaveSettings();
        });
        tagInp.addEventListener('input', (e) => {
            const p = getActivePersona();
            if (!p) return;
            setPersonaLocalizedField(p, 'tagline', ensurePersonaEditLocale(p), e.target.value);
            syncPersonaEditorPreview();
            autoSaveSettings();
        });
    } else {
        const headTitle = host.querySelector('.persona-card-head-title');
        if (headTitle) headTitle.textContent = t('persona.card.heading', {}, 'Persona card');
        const hintEl = host.querySelector('.card-wysiwyg-hint > span');
        if (hintEl) hintEl.textContent = t('persona.card.editHint', {}, 'Click badge or tagline to edit');
        const portraitEl = host.querySelector('.persona-tile-portrait');
        if (portraitEl && portraitEl.dataset.avatarKey !== avatarKey) {
            portraitEl.dataset.avatarKey = avatarKey;
            portraitEl.innerHTML = portraitInner;
        }
        const nameEl = host.querySelector('.persona-tile-name');
        if (nameEl) nameEl.textContent = displayName;
        const locSlot = host.querySelector('.card-loc-slot');
        if (locSlot) locSlot.innerHTML = pillHtml;

        roleInp.placeholder = roleFallback;
        tagInp.placeholder = tagFallback;
        roleInp.setAttribute('aria-label', t('persona.identity.roleLabel', {}, 'Role'));
        tagInp.setAttribute('aria-label', t('persona.identity.taglineLabel', {}, 'Tagline'));
        if (document.activeElement !== roleInp) roleInp.value = roleVal;
        if (document.activeElement !== tagInp) tagInp.value = tagVal;
        const rc = host.querySelector(`[data-count-for="${roleId}"]`);
        const tc = host.querySelector(`[data-count-for="${tagId}"]`);
        if (rc) rc.textContent = `${roleInp.value.length}/24`;
        if (tc) tc.textContent = `${tagInp.value.length}/80`;
    }
}

function buildPersonaEffectiveSnapshot(persona, { fromDom = false } = {}) {
    if (!persona) return null;
    if (!fromDom) return persona;
    const sections = { ...(persona.sections || {}) };
    for (const id of AUTHORED_SECTION_IDS) {
        const el = sectionField(id);
        if (el) sections[id] = el.value;
    }
    const profile = { ...(persona.profile || {}) };
    for (const f of PERSONA_PROFILE_FIELDS) {
        if (f.id === 'fullName') continue;
        const el = profileFieldEl(f.id);
        if (el) profile[f.id] = el.value.trim();
    }
    const systemPrompt = elements.systemPrompt ? elements.systemPrompt.value : (persona.systemPrompt || '');
    return { ...persona, sections, profile, systemPrompt };
}

function syncPersonaBottomBar(persona = getActivePersona(), { fromDom = false } = {}) {
    if (!personaEditorBuilt) return;
    const snap = buildPersonaEffectiveSnapshot(persona, { fromDom });
    const headingName = snap
        ? (formatClientAliases(snap.name || '', snap.localizedMeta, 'name') || CONFIG.defaults.assistantName)
        : CONFIG.defaults.assistantName;
    const headerBlock = `<main_persona>\n# Persona: ${headingName}\nThis is who you are.`;

    const basicBody = snap ? profileBody(snap) : '';
    const basicText = basicBody ? `## Profile\n${basicBody}` : '';

    const breakdown = [
        { id: 'header', label: t('persona.breakdown.headerName', {}, 'Header & name'), text: '' },
        { id: 'profile', label: t('persona.profile.title', {}, 'Basic details'), text: basicText },
    ];

    for (const sec of PERSONA_SECTIONS) {
        const body = snap ? sectionBody(snap, sec.id) : '';
        const text = body ? `## ${sec.heading}\n${body}` : '';
        breakdown.push({
            id: sec.id,
            label: getPersonaSectionLabel(sec),
            text,
        });
        const tokBadge = document.querySelector(`[data-sec-tokens="${sec.id}"]`);
        if (tokBadge) {
            const tok = Math.round(text.length / 4);
            tokBadge.textContent = text
                ? t('persona.breakdown.approxTokens', { tokens: formatLocaleNumber(tok) }, `~${tok.toLocaleString()} tokens`)
                : '';
        }
    }

    const innerParts = breakdown.slice(1).map((b) => b.text).filter(Boolean);
    const hasPromptContent = innerParts.length > 0;
    if (hasPromptContent) {
        breakdown[0].text = headerBlock;
    }

    const fullPrompt = hasPromptContent
        ? `${[headerBlock, ...innerParts].join('\n\n')}\n</main_persona>`
        : '';
    const totalChars = fullPrompt.length;
    const totalTokens = Math.round(totalChars / 4);

    const summaryEl = document.getElementById('personaUsageSummaryText');
    if (summaryEl) {
        summaryEl.textContent = t(
            'profile.charTokensSummary',
            { chars: formatLocaleNumber(totalChars), tokens: formatLocaleNumber(totalTokens) },
            `${totalChars.toLocaleString()} chars (~${totalTokens.toLocaleString()} tokens)`,
        );
    }

    const previewCode = document.getElementById('personaPreviewCode');
    if (previewCode) {
        previewCode.textContent = hasPromptContent
            ? fullPrompt
            : t(
                'persona.emptyPreview',
                {},
                '(Empty — nothing is sent until you add basic details, traits, or prompt text.)',
            );
    }

    const listEl = document.getElementById('personaBreakdownList');
    if (listEl) {
        const maxLen = Math.max(1, ...breakdown.map((b) => b.text.length));
        listEl.innerHTML = breakdown.map((b) => {
            const chars = b.text.length;
            const tok = Math.round(chars / 4);
            const pct = totalChars ? Math.round((chars / totalChars) * 100) : 0;
            const barW = chars ? Math.max(3, Math.round((chars / maxLen) * 100)) : 0;
            const numLabel = chars
                ? t('persona.breakdown.rowFigures', { tokens: formatLocaleNumber(tok), pct: formatLocaleNumber(pct) }, `~${tok.toLocaleString()} tok (${pct}%)`)
                : '—';
            return `
                <div class="usage-row${chars === 0 ? ' empty' : ''}">
                    <span class="usage-row-label">${escapeHtml(b.label)}</span>
                    <div class="usage-bar-track"><div class="usage-bar-fill" style="width:${barW}%"></div></div>
                    <span class="usage-row-num">${escapeHtml(numLabel)}</span>
                </div>`;
        }).join('');
    }

    const wrap = document.getElementById('personaDrawerWrap');
    const prevDrawer = document.getElementById('personaPreviewDrawer');
    const brkDrawer = document.getElementById('personaBreakdownDrawer');
    const prevBtn = document.getElementById('personaPreviewToggleBtn');
    const usgBtn = document.getElementById('personaUsageToggleBtn');
    if (wrap) wrap.hidden = !activePersonaDrawer;
    if (prevDrawer) prevDrawer.hidden = activePersonaDrawer !== 'preview';
    if (brkDrawer) brkDrawer.hidden = activePersonaDrawer !== 'breakdown';
    if (prevBtn) {
        prevBtn.classList.toggle('active', activePersonaDrawer === 'preview');
        const lbl = prevBtn.querySelector('.ui-btn-label');
        if (lbl) {
            lbl.textContent = activePersonaDrawer === 'preview'
                ? t('profile.hidePreviewBtn', {}, 'Hide prompt preview')
                : t('profile.previewAsSentBtn', {}, 'Preview as sent');
        }
    }
    if (usgBtn) usgBtn.classList.toggle('active', activePersonaDrawer === 'breakdown');
}

function populatePersonaLocalePopover(popEl, fieldKey) {
    if (!popEl) return;
    activeLocaleTriggerField = fieldKey || 'name';
    const persona = getActivePersona();
    const loc = ensurePersonaEditLocale(persona);
    const filled = persona ? getPersonaFilledLocales(persona, activeLocaleTriggerField) : [];
    const base = persona ? getPersonaBaseLocale(persona) : 'en';
    popEl.innerHTML = localePopoverHTML({
        activeLocale: loc,
        filledLocales: filled,
        baseLocale: base,
        getPreview: (code) => (persona ? getPersonaLocalizedField(persona, activeLocaleTriggerField, code) : ''),
    });
}

function openPersonaCardModal() {
    const dialog = document.getElementById('personaCardDialog');
    if (!dialog) return;
    activePersonaDrawer = null;
    syncPersonaEditorPreview();
    if (!dialog.open) dialog.showModal();
}

/**
 * Re-parent the persona sections into `#personaEditView` under the unified
 * 3-tab layout (`Profile & prompt` | `Expressions` | `Defaults & capabilities`),
 * with a sticky flanking WYSIWYG Stage Card on wide screens, a light-dismiss
 * Persona Card modal, and a centered sticky bottom bar.
 */
export function setupPersonaEditor() {
    const view = elements.personaEditView;
    if (!view || personaEditorBuilt) return;

    const identitySection = document.getElementById('personaIdentitySection');
    const promptSection = document.getElementById('personaPromptSection');
    const expressionsSection = document.getElementById('personaExpressionsSection');
    const memoriesSection = document.getElementById('personaMemoriesSection');
    const modelSection = document.getElementById('personaModelSection');
    const presetSection = document.getElementById('personaPresetSection');
    const capabilitiesSection = document.getElementById('personaCapabilitiesSection');

    view.classList.add('editor-docked-panel');
    view.innerHTML = `
        <div class="editor-panel-scroll">
            <div class="persona-stage-grid">
                <div class="editor-column">
                    <div class="settings-view-crumb">${mobileMenuButtonHTML()}<button type="button" class="cp-crumb" id="personaEditBack">${escapeHtml(t('persona.editor.backToPersonas', {}, '‹ Personas'))}</button></div>
                    <h1 class="settings-view-title" id="personaEditTitle">${escapeHtml(t('persona.defaultLabel', {}, 'Persona'))}</h1>
                    <div class="settings-tabs" id="personaEditTabs" role="tablist" aria-label="${escapeHtml(t('persona.editor.tabsAria', {}, 'Persona editor sections'))}">
                        ${PERSONA_TABS.map((tab) => `
                            <button type="button" class="settings-tab" role="tab" data-tab="${tab.id}"
                                    aria-selected="false"><span class="settings-tab-label">${escapeHtml(t(tab.labelKey, {}, tab.label))}</span>${tab.id === 'memories' ? '<span class="settings-tab-count" id="personaMemoriesTabCount">0</span>' : ''}</button>`).join('')}
                    </div>
                    <div class="settings-modal-body" id="personaEditorBody"></div>
                </div>
                <aside class="persona-stage-aside" id="personaStageAside">
                    <div class="persona-live-card" id="personaStageCardHost"></div>
                </aside>
            </div>
        </div>

        <div class="editor-bottom-dock" id="personaBottomDock">
            <div class="editor-bottom-drawer-wrap" id="personaDrawerWrap" hidden>
                <div class="editor-bottom-drawer" id="personaPreviewDrawer" hidden>
                    <div class="editor-bottom-drawer-head">
                        <span class="editor-bottom-drawer-title" id="personaPreviewDrawerTitle">${escapeHtml(t('persona.drawer.previewTitle', {}, 'Prompt preview as sent'))}</span>
                    </div>
                    <pre class="profile-preview-box" id="personaPreviewCode"></pre>
                </div>
                <div class="editor-bottom-drawer" id="personaBreakdownDrawer" hidden>
                    <div class="editor-bottom-drawer-head">
                        <span class="editor-bottom-drawer-title" id="personaBreakdownDrawerTitle">${escapeHtml(t('persona.drawer.breakdownTitle', {}, 'Prompt size breakdown'))}</span>
                    </div>
                    <div class="usage-breakdown-list" id="personaBreakdownList"></div>
                </div>
            </div>
            <div class="editor-bottom-bar-inner">
                <div class="bottom-bar-left">
                    <button type="button" class="btn btn-secondary btn-pill btn-sm" id="personaPreviewToggleBtn">
                        <span class="ui-btn-label">${escapeHtml(t('profile.previewAsSentBtn', {}, 'Preview as sent'))}</span>
                    </button>
                    <button type="button" class="btn btn-secondary btn-pill btn-sm" id="personaCardModalBtn">
                        <span class="ui-btn-label" id="personaCardModalBtnLabel">${escapeHtml(t('persona.card.heading', {}, 'Persona card'))}</span>
                    </button>
                </div>
                <button type="button" class="btn btn-secondary btn-pill btn-sm editor-usage-pill" id="personaUsageToggleBtn">
                    <span id="personaUsageSummaryText"></span>
                    <span aria-hidden="true">▾</span>
                </button>
            </div>
        </div>

        <dialog id="personaCardDialog" class="card-modal" closedby="any" aria-labelledby="personaCardDialogTitle">
            <div class="persona-live-card" id="personaModalCardHost"></div>
            <div id="personaDialogLocalePopover" popover="auto" class="loc-popover"></div>
        </dialog>
        <div id="personaLocalePopover" popover="auto" class="loc-popover"></div>`;

    const editorBody = document.getElementById('personaEditorBody');
    if (identitySection) editorBody.appendChild(identitySection);
    if (promptSection) editorBody.appendChild(promptSection);
    if (expressionsSection) editorBody.appendChild(expressionsSection);
    if (memoriesSection) editorBody.appendChild(memoriesSection);
    if (modelSection) editorBody.appendChild(modelSection);
    if (presetSection) editorBody.appendChild(presetSection);
    if (capabilitiesSection) editorBody.appendChild(capabilitiesSection);

    document.getElementById('personaEditBack')
        ?.addEventListener('click', () => navigate({ type: 'personas' }));
    const tabList = document.getElementById('personaEditTabs');
    tabList?.addEventListener('click', (e) => {
        const btn = e.target.closest('.settings-tab');
        if (btn) showPersonaEditorTab(btn.dataset.tab);
    });
    tabList?.addEventListener('keydown', (e) => {
        const tabs = [...tabList.querySelectorAll('.settings-tab')];
        const idx = tabs.indexOf(e.target.closest('.settings-tab'));
        if (idx === -1) return;
        let next = -1;
        if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = tabs.length - 1;
        if (next === -1) return;
        e.preventDefault();
        tabs[next].focus();
        showPersonaEditorTab(tabs[next].dataset.tab);
    });

    if (elements.assistantName) {
        elements.assistantName.addEventListener('input', (e) => {
            const persona = getActivePersona();
            if (!persona) return;
            setPersonaLocalizedField(persona, 'name', ensurePersonaEditLocale(persona), e.target.value, {
                fallbackName: CONFIG.defaults.assistantName,
            });
            syncPersonaEditorPreview();
            autoSaveSettings();
        });
    }
    if (elements.systemPrompt) {
        elements.systemPrompt.addEventListener('input', () => {
            syncPersonaBottomBar(getActivePersona(), { fromDom: true });
        });
    }

    const wireLocalePop = (popEl) => {
        if (!popEl) return;
        popEl.addEventListener('click', (e) => {
            const pick = e.target.closest('[data-pick-loc]');
            if (!pick) return;
            const nextLoc = pick.dataset.pickLoc;
            if (!SUPPORTED_LOCALE_CODES.includes(nextLoc)) return;
            personaEditLocale = nextLoc;
            popEl.hidePopover?.();
            syncPersonaSectionFields(getActivePersona());
        });
    };
    wireLocalePop(document.getElementById('personaLocalePopover'));
    wireLocalePop(document.getElementById('personaDialogLocalePopover'));

    view.addEventListener('click', (e) => {
        const trigger = e.target.closest('[data-loc-trigger]');
        if (trigger) {
            const popEl = document.getElementById(trigger.dataset.popId || 'personaLocalePopover');
            populatePersonaLocalePopover(popEl, trigger.dataset.locTrigger);
            return;
        }
        if (e.target.closest('[data-open-persona-card-modal]')) {
            openPersonaCardModal();
            return;
        }
        if (e.target.closest('[data-close-persona-card-modal]')) {
            document.getElementById('personaCardDialog')?.close();
        }
    });

    document.getElementById('personaPreviewToggleBtn')?.addEventListener('click', () => {
        activePersonaDrawer = activePersonaDrawer === 'preview' ? null : 'preview';
        syncPersonaBottomBar();
    });
    document.getElementById('personaUsageToggleBtn')?.addEventListener('click', () => {
        activePersonaDrawer = activePersonaDrawer === 'breakdown' ? null : 'breakdown';
        syncPersonaBottomBar();
    });
    document.getElementById('personaCardModalBtn')?.addEventListener('click', openPersonaCardModal);

    const cardDialog = document.getElementById('personaCardDialog');
    // Fallback for browsers without declarative <dialog closedby="any"> support (e.g. Safari).
    if (cardDialog && !('closedBy' in HTMLDialogElement.prototype)) {
        cardDialog.addEventListener('click', (event) => {
            if (event.target !== cardDialog) return;
            const rect = cardDialog.getBoundingClientRect();
            const isDialogContent = (
                rect.top <= event.clientY &&
                event.clientY <= rect.top + rect.height &&
                rect.left <= event.clientX &&
                event.clientX <= rect.left + rect.width
            );
            if (!isDialogContent) cardDialog.close();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && activePersonaDrawer && !(cardDialog && cardDialog.open) && !view.hidden) {
            activePersonaDrawer = null;
            syncPersonaBottomBar();
        }
    });

    if (elements.personaFixedModelBtn) {
        elements.personaFixedModelBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showPersonaFixedModelMenu(elements.personaFixedModelBtn);
        });
    }
    if (elements.personaEditModelsLink) {
        elements.personaEditModelsLink.addEventListener('click', () => {
            const persona = getActivePersona();
            const pin = persona?.modelConfig || {};
            const hasEntry = pin.provider && pin.model && getCatalogEntry(pin.provider, pin.model);
            navigate(hasEntry
                ? { type: 'models', detail: { provider: pin.provider, model: pin.model } }
                : { type: 'models' });
        });
    }

    personaEditorBuilt = true;
    showPersonaEditorTab(activePersonaTab);
    syncPersonaEditorPreview();
}

function syncPersonaMemoriesTabBadge(persona = getActivePersona()) {
    const countEl = document.getElementById('personaMemoriesTabCount');
    if (!countEl) return;
    const count = Number(persona?.memoryCount || 0);
    countEl.textContent = formatLocaleNumber(count);
}

function syncPersonaMemoriesTabContent(persona = getActivePersona()) {
    const host = document.getElementById('personaMemoriesSection');
    if (!host || !persona) return;
    mountMemoryLibrary(host, {
        kind: 'persona',
        personaId: persona.id,
        onCountChange: (counts) => {
            if (state.personas[persona.id]) {
                state.personas[persona.id].memoryCount = Number(counts?.all || 0);
            }
            if (getActivePersona()?.id === persona.id) {
                syncPersonaMemoriesTabBadge(getActivePersona());
            }
        },
    });
}

/** Switch the active tab inside `#personaEditView`. */
export function showPersonaEditorTab(tabId) {
    const known = PERSONA_TABS.some((t) => t.id === tabId);
    activePersonaTab = known ? tabId : DEFAULT_PERSONA_TAB;

    document.querySelectorAll('#personaEditTabs .settings-tab').forEach((btn) => {
        const on = btn.dataset.tab === activePersonaTab;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
        if (on) {
            btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
    });

    const body = document.getElementById('personaEditorBody');
    if (body) {
        for (const child of body.children) {
            const tab = child.dataset.personaTab;
            if (tab) child.hidden = tab !== activePersonaTab;
        }
    }

    const stageAside = document.getElementById('personaStageAside');
    if (stageAside) {
        stageAside.hidden = activePersonaTab !== 'identity';
    }
    if (elements.personaEditView) {
        elements.personaEditView.dataset.activePersonaTab = activePersonaTab;
    }

    if (activePersonaTab === 'memories') {
        syncPersonaMemoriesTabContent(getActivePersona());
    }

    closePersonaFixedModelMenu();
}

/**
 * Sync the Persona Editor's Profile portrait row, Display name input + language pill,
 * page title, WYSIWYG Stage & Modal cards, and sticky bottom bar.
 */
export function syncPersonaEditorPreview() {
    if (!personaEditorBuilt) return;
    const persona = getActivePersona();
    const loc = ensurePersonaEditLocale(persona);

    // 1. Portrait thumbnail + Remove button inside Profile card
    const thumb = document.getElementById('personaAvatarPreview');
    if (thumb) {
        const firstEmoji = Object.values(persona?.expressions || {})[0]?.emoji || '';
        const thumbKey = persona
            ? `${persona.id}|${persona.avatarFilename || ''}|${persona.avatarVersion || ''}|${firstEmoji}`
            : 'none';
        if (thumb.dataset.avatarKey !== thumbKey) {
            thumb.dataset.avatarKey = thumbKey;
            thumb.innerHTML = personaAvatarHTML(persona);
        }
    }
    if (elements.avatarClearBtn) {
        elements.avatarClearBtn.hidden = !(persona && persona.avatarFilename);
    }

    // 2. Display name input + counter + fallback placeholder
    if (elements.assistantName) {
        const canonicalName = persona ? getPersonaCanonicalField(persona, 'name').trim() : '';
        elements.assistantName.placeholder = canonicalName || t('persona.identity.namePlaceholder', {}, 'e.g., Soli, Clara, The Editor');
        if (document.activeElement !== elements.assistantName) {
            elements.assistantName.value = persona ? getPersonaLocalizedField(persona, 'name', loc) : '';
        }
        if (elements.assistantNameCount) {
            elements.assistantNameCount.textContent = `${elements.assistantName.value.length}/60`;
        }
    }

    // 3. Full name input inside Basic details
    const fullEl = profileFieldEl('fullName');
    if (fullEl) {
        const fullField = PERSONA_PROFILE_FIELDS.find((f) => f.id === 'fullName');
        const canonicalFull = persona ? getPersonaCanonicalField(persona, 'fullName').trim() : '';
        fullEl.placeholder = canonicalFull || getProfileFieldPlaceholder(fullField);
        if (document.activeElement !== fullEl) {
            fullEl.value = persona ? getPersonaLocalizedField(persona, 'fullName', loc) : '';
        }
    }

    // 4. Language switcher pills
    syncPersonaLocalizedPills(persona);

    // 5. Page title (shows active editing language's display name, falling back to canonical)
    const editTitle = document.getElementById('personaEditTitle');
    if (editTitle) {
        const titleName = persona
            ? (getPersonaLocalizedField(persona, 'name', loc).trim() || getPersonaCanonicalField(persona, 'name').trim() || t('common.untitled', {}, 'Untitled'))
            : t('persona.defaultLabel', {}, 'Persona');
        editTitle.textContent = titleName;
    }

    // 6. WYSIWYG Stage Card & Floating Modal Card
    mountWysiwygPersonaCard('personaStageCardHost', persona, {
        isModal: false,
        allowExpandModal: true,
        popoverId: 'personaLocalePopover',
    });
    mountWysiwygPersonaCard('personaModalCardHost', persona, {
        isModal: true,
        allowExpandModal: false,
        popoverId: 'personaDialogLocalePopover',
    });

    // 7. Calling card status/fallback preview, Memories badge & Bottom bar totals
    syncCallingCardField(persona, { fromDom: true });
    syncPersonaMemoriesTabBadge(persona);
    syncPersonaBottomBar(persona, { fromDom: true });
}

let fixedMenuCleanup = null;

/** Close any open Fixed-model menu popover and detach its global listeners. */
export function closePersonaFixedModelMenu() {
    if (fixedMenuCleanup) {
        const fn = fixedMenuCleanup;
        fixedMenuCleanup = null;
        fn();
    }
    const openMenu = document.querySelector('.context-menu[data-fixed-model-menu]');
    if (openMenu) openMenu.remove();
    if (elements.personaFixedModelBtn) {
        elements.personaFixedModelBtn.setAttribute('aria-expanded', 'false');
    }
}

/** Sync the inline Fixed-model picker inside `Defaults & Capabilities → Model`. */
export function syncPersonaFixedModelPicker() {
    const box = elements.personaFixedModelBox;
    if (!box) return;
    const persona = getActivePersona();
    const mode = personaModelMode(persona);
    box.hidden = mode !== 'fixed';
    if (mode !== 'fixed') {
        closePersonaFixedModelMenu();
        return;
    }

    const pinStatus = getPersonaPinStatus(persona);
    const provider = pinStatus.provider;
    const modelId = pinStatus.model;

    if (elements.personaFixedProviderBadge) {
        elements.personaFixedProviderBadge.textContent = provider
            ? (PROVIDERS[provider]?.label || provider)
            : t('meta.model', {}, 'Model');
    }
    if (elements.personaFixedModelName) {
        if (pinStatus.isValid) {
            elements.personaFixedModelName.textContent = pinStatus.entry.name;
        } else if (modelId) {
            elements.personaFixedModelName.textContent = t('models.pinnedModelUnavailable', { model: modelId }, `${modelId} (unavailable)`);
        } else {
            elements.personaFixedModelName.textContent = t('persona.model.pickModelFallback', {}, 'Pick a model');
        }
    }
    if (elements.personaFixedModelBtn) {
        elements.personaFixedModelBtn.classList.toggle('is-unset', !pinStatus.isValid);
    }
    if (elements.personaFixedModelNoKey) {
        const hasKey = !!(provider && state.apiKeyStatus[provider]?.hasKey);
        elements.personaFixedModelNoKey.hidden = !pinStatus.isValid || hasKey;
    }
}

function setPersonaPinnedModel(provider, modelId) {
    const persona = getActivePersona();
    if (!persona || !provider || !modelId) return;
    persona.modelConfig = {
        ...(persona.modelConfig || {}),
        mode: 'fixed',
        provider,
        model: modelId,
    };
    persona.updatedAt = Date.now();
    // Apply immediately when the active surface uses this persona so the model
    // pill reflects the newly chosen pin right away.
    applyPersonaModelSettings(persona);
    savePersonas();
    updateUI();
}

/**
 * Grouped model picker popover for Fixed mode inside the Persona Editor.
 * Mirrors the header/composer model menu without nesting row action menus.
 */
export function showPersonaFixedModelMenu(anchorEl, { showAll = false, toggle = true } = {}) {
    const existing = document.querySelector('.context-menu');
    const wasOwn = existing && existing.hasAttribute('data-fixed-model-menu');
    closePersonaFixedModelMenu();
    if (existing && !wasOwn) existing.remove();
    if (toggle && wasOwn) {
        return;
    }

    const persona = getActivePersona();
    const pinnedProvider = persona?.modelConfig?.provider || null;
    const pinnedModel = persona?.modelConfig?.model || null;

    const selected = state.settings.catalogProviders;
    const noFilter = showAll || !Array.isArray(selected) || selected.length === 0;
    const stocked = Object.keys(PROVIDERS)
        .filter((p) => (state.settings.customModels[p] || []).some(m => !isPureImageModel(p, m.id)));
    const visible = stocked.filter((p) => noFilter || selected.includes(p) || p === pinnedProvider);
    const hiddenCount = stocked.length - visible.length;

    const menu = document.createElement('div');
    menu.className = 'context-menu context-menu-wide model-menu';
    menu.setAttribute('data-fixed-model-menu', '1');
    menu.setAttribute('role', 'menu');

    let groups = '';
    const noKeyBadge = escapeHtml(t('persona.model.noKeyBadge', {}, 'no key'));
    for (const provider of visible) {
        const { label } = PROVIDERS[provider];
        const hasKey = !!state.apiKeyStatus[provider]?.hasKey;
        const chatModels = (state.settings.customModels[provider] || [])
            .filter(m => !isPureImageModel(provider, m.id));
        if (chatModels.length === 0) continue;
        groups += `<div class="context-menu-label">
            ${providerIconHtml(provider)}<span class="model-menu-provider">${escapeHtml(label)}</span>
            ${hasKey ? '' : `<span class="model-menu-nokey">${noKeyBadge}</span>`}
        </div>`;
        for (const m of chatModels) {
            const active = provider === pinnedProvider && m.id === pinnedModel;
            groups += `<button type="button" class="context-menu-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-model-id="${escapeHtml(m.id)}" data-provider="${escapeHtml(provider)}">
                <span class="model-menu-name">${escapeHtml(m.name)}</span>
            </button>`;
        }
    }

    let html = visible.length > 0
        ? `<div class="model-menu-scroll">${groups}</div>`
        : `<div class="context-menu-empty">${escapeHtml(t('models.noModelsConfigured', {}, 'No models configured'))}</div>`;
    html += `<div class="context-menu-separator"></div>`;
    if (hiddenCount > 0) {
        html += `<button type="button" class="context-menu-item model-menu-more" role="menuitem" data-action="showall">${escapeHtml(t('models.showMoreProviders', { count: formatLocaleNumber(hiddenCount) }, `Show all providers (${hiddenCount} more)`))}</button>`;
    }
    html += `<button type="button" class="context-menu-item" role="menuitem" data-action="manage">${escapeHtml(t('models.manageModelsItem', {}, 'Manage models…'))}</button>`;
    menu.innerHTML = html;

    positionPopover(menu, anchorEl, 'left');
    anchorEl.setAttribute('aria-expanded', 'true');

    const onOutsideClick = (e) => {
        if (!menu.contains(e.target) && !anchorEl.contains(e.target)) {
            closePersonaFixedModelMenu();
        }
    };
    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closePersonaFixedModelMenu();
            anchorEl.focus();
            return;
        }
        const items = [...menu.querySelectorAll('.context-menu-item')];
        if (items.length === 0) return;
        const idx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            items[(idx + 1) % items.length].focus();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            items[(idx <= 0 ? items.length : idx) - 1].focus();
        } else if (e.key === 'Home') {
            e.preventDefault();
            items[0].focus();
        } else if (e.key === 'End') {
            e.preventDefault();
            items[items.length - 1].focus();
        }
    };

    const timerId = setTimeout(() => {
        document.addEventListener('click', onOutsideClick);
    }, 0);
    document.addEventListener('keydown', onKeyDown);
    fixedMenuCleanup = () => {
        clearTimeout(timerId);
        document.removeEventListener('click', onOutsideClick);
        document.removeEventListener('keydown', onKeyDown);
    };

    menu.querySelectorAll('.context-menu-item').forEach((item) => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            closePersonaFixedModelMenu();
            if (item.dataset.action === 'showall') {
                showPersonaFixedModelMenu(anchorEl, { showAll: true, toggle: false });
                return;
            }
            if (item.dataset.action === 'manage') {
                navigate({ type: 'models' });
                return;
            }
            if (item.dataset.modelId && item.dataset.provider) {
                setPersonaPinnedModel(item.dataset.provider, item.dataset.modelId);
                anchorEl.focus();
            }
        });
    });

    const initialFocus = menu.querySelector('.context-menu-item.active') || menu.querySelector('.context-menu-item');
    if (initialFocus) initialFocus.focus({ preventScroll: true });
}

/** Refresh dynamic Persona Editor chrome and field labels after a live locale switch. */
export function refreshPersonaEditorLocale() {
    personaEditLocale = getLocale();

    if (sectionFieldsBuilt) {
        const dragTitle = t('common.dragToResize', {}, 'Drag to resize');
        const profileTitle = document.querySelector('#personaProfileDisclosure .persona-profile-title');
        if (profileTitle) profileTitle.textContent = t('persona.profile.title', {}, 'Basic details');
        updatePersonaProfileMeta(countDomProfileFields());
        const profileHelp = document.querySelector('#personaProfileDisclosure .persona-profile-help');
        if (profileHelp) {
            profileHelp.textContent = t('persona.profile.help', {}, 'Optional character details sent at the top of the prompt — useful for tying the persona to its avatar and cultural lens. Empty fields are left out.');
        }
        const ccLabel = document.querySelector('#personaCallingCardBlock label[for="personaCallingCard"]');
        if (ccLabel) ccLabel.textContent = t('persona.callingCard.title', {}, 'Calling card');
        const ccInfoBtn = document.querySelector('#personaCallingCardBlock .calling-card-info-btn');
        if (ccInfoBtn) ccInfoBtn.setAttribute('aria-label', t('persona.callingCard.aboutAria', {}, 'About calling card'));
        const ccTip = document.getElementById('personaCallingCardHintTip');
        if (ccTip) {
            ccTip.textContent = t(
                'persona.callingCard.tooltip',
                {},
                "How Solier and other personas internally recognize this persona when browsing the study. Never included in this persona's own prompt. Leave blank to auto-derive from Basic details and Personality at zero token cost."
            );
        }
        const ccHelp = document.querySelector('#personaCallingCardBlock .calling-card-head .setting-desc');
        if (ccHelp) {
            ccHelp.textContent = t(
                'persona.callingCard.help',
                {},
                "Internal colleague summary for study browsing — never sent in this persona's own prompt."
            );
        }
        const ccGenLbl = document.querySelector('#personaCallingCardGenBtn .ui-btn-label');
        if (ccGenLbl) ccGenLbl.textContent = t('persona.callingCard.generateBtn', {}, 'Generate');
        const ccResize = document.querySelector('#personaCallingCardWrap .textarea-resize-handle');
        if (ccResize) ccResize.setAttribute('title', dragTitle);
        for (const field of PERSONA_PROFILE_FIELDS) {
            const wrap = document.querySelector(`[data-profile-field-wrap="${field.id}"]`);
            const input = profileFieldEl(field.id);
            const labelEl = document.querySelector(`label[for="personaProfile_${field.id}"]`);
            const hint = getProfileFieldHint(field);
            if (labelEl) {
                labelEl.textContent = getProfileFieldLabel(field);
                if (hint) labelEl.setAttribute('title', hint);
                else labelEl.removeAttribute('title');
            }
            if (input) {
                if (!field.localized) input.placeholder = getProfileFieldPlaceholder(field);
                if (field.type !== 'textarea') {
                    if (hint) input.setAttribute('title', hint);
                    else input.removeAttribute('title');
                }
            }
            const handle = wrap?.querySelector('.textarea-resize-handle');
            if (handle) handle.setAttribute('title', dragTitle);
        }
        const promptTextLabel = t('persona.section.promptText', {}, 'Prompt text');
        for (const id of AUTHORED_SECTION_IDS) {
            const section = PERSONA_SECTIONS.find((s) => s.id === id);
            const block = document.querySelector(`[data-persona-section-block="${id}"]`);
            if (!section || !block) continue;
            const labelEl = block.querySelector(`label[for="personaSection_${id}"]`);
            if (labelEl) labelEl.textContent = getPersonaSectionLabel(section);
            const helpEl = block.querySelector('.help-text');
            if (helpEl) helpEl.textContent = getPersonaSectionHelp(section);
            const capEl = block.querySelector('.trait-panel-cap');
            if (capEl) capEl.textContent = promptTextLabel;
            const fieldEl = sectionField(id);
            if (fieldEl) fieldEl.placeholder = getPersonaSectionPlaceholder(section);
            const handle = block.querySelector('.textarea-resize-handle');
            if (handle) handle.setAttribute('title', dragTitle);
        }
        syncTraitEditors(getActivePersona());
    }

    if (!personaEditorBuilt) return;
    const backBtn = document.getElementById('personaEditBack');
    if (backBtn) backBtn.textContent = t('persona.editor.backToPersonas', {}, '‹ Personas');
    const prevDrawerTitle = document.getElementById('personaPreviewDrawerTitle');
    if (prevDrawerTitle) prevDrawerTitle.textContent = t('persona.drawer.previewTitle', {}, 'Prompt preview as sent');
    const brkDrawerTitle = document.getElementById('personaBreakdownDrawerTitle');
    if (brkDrawerTitle) brkDrawerTitle.textContent = t('persona.drawer.breakdownTitle', {}, 'Prompt size breakdown');
    const cardModalLbl = document.getElementById('personaCardModalBtnLabel');
    if (cardModalLbl) cardModalLbl.textContent = t('persona.card.heading', {}, 'Persona card');
    const tabsStrip = document.getElementById('personaEditTabs');
    if (tabsStrip) {
        tabsStrip.setAttribute('aria-label', t('persona.editor.tabsAria', {}, 'Persona editor sections'));
    }
    for (const tab of PERSONA_TABS) {
        const btn = document.querySelector(`#personaEditTabs .settings-tab[data-tab="${tab.id}"]`);
        const lbl = btn?.querySelector('.settings-tab-label');
        if (lbl) lbl.textContent = t(tab.labelKey, {}, tab.label);
        else if (btn) btn.textContent = t(tab.labelKey, {}, tab.label);
    }
    syncPersonaMemoriesTabBadge();
    refreshMemoryLibraryLocale();
    syncPersonaSectionFields(getActivePersona());
    syncPersonaFixedModelPicker();
}

registerShell({ showPersonaPopover, editPersona, restoreRetiredPersona });
