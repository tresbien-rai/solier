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

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { CONFIG } from '../config.js';
import { navigate, updateUI, mobileMenuButtonHTML, registerShell } from '../shell.js';
import { getActivePersona } from '../state.js';
import {
    PROVIDERS, providerIconHtml, personaModelMode, getActiveModelConfig, getCatalogEntry,
} from '../model-layer.js';
import { isPureImageModel } from '../util/model-rules.js';
import {
    personaAvatarHTML, createPersona, applyPersonaModelSettings, hydratePersonas, normalizePersonaRecord,
    personaDisplayName, personaDisplayRole, personaDisplayTagline,
} from '../persona-helpers.js';
import { savePersonas, autoSaveSettings } from '../settings-store.js';
import {
    PERSONA_SECTIONS,
    AUTHORED_SECTION_IDS,
    PERSONA_PROFILE_FIELDS,
    sectionText,
    profileFieldValue,
    profileFieldCount,
    getProfileFieldLabel,
    getProfileFieldHint,
    getProfileFieldPlaceholder,
    getPersonaSectionLabel,
    getPersonaSectionHelp,
    getPersonaSectionPlaceholder,
} from '../persona-sections.js';
import { t, tp, formatLocaleNumber, getLocale } from '../i18n.js';
import { wireTraitEditor, syncTraitEditors } from './persona-traits-editor.js';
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

/**
 * Switch the active persona (from the top-bar or Chats persona popover), then
 * land on the home Chats view with that persona active for the next chat.
 * @param {string} personaId
 */
export async function switchPersona(personaId) {
    if (!state.personas[personaId]) return;

    state.activePersonaId = personaId;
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
 */
export function editPersona(personaId) {
    if (!state.personas[personaId]) return;

    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings
    savePersonas();
    updateUI();
    navigate({ type: 'persona-edit' });
    showPersonaEditorTab('identity');
}

/**
 * Top-bar persona button popover: edit the current persona, create a new one,
 * or jump to another persona's chats. Switching does NOT reassign the current
 * conversation — see docs/design/PHASE2_UX_DESIGN.md.
 * @param {HTMLElement} anchorEl
 */
export function showPersonaPopover(anchorEl) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const menu = document.createElement('div');
    menu.className = 'context-menu context-menu-wide';

    const activePersona = state.activePersonaId ? state.personas[state.activePersonaId] : null;
    let html = '';
    html += `<button class="context-menu-item" data-action="edit">${escapeHtml(t('persona.popover.edit', {}, 'Edit persona'))}</button>`;
    html += `<button class="context-menu-item" data-action="new">${escapeHtml(t('persona.popover.new', {}, '+ New persona'))}</button>`;
    if (state.activePersonaId) {
        if (activePersona?.isStarter) {
            html += `<button class="context-menu-item danger" data-action="reset">${escapeHtml(t('persona.popover.resetDefaults', {}, 'Reset to defaults…'))}</button>`;
        } else {
            html += `<button class="context-menu-item danger" data-action="delete">${escapeHtml(t('persona.popover.delete', {}, 'Delete persona'))}</button>`;
        }
    }

    const personas = Object.values(state.personas)
        .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));
    if (personas.length > 0) {
        html += `<div class="context-menu-separator"></div>`;
        html += `<div class="context-menu-label">${escapeHtml(t('persona.popover.switchHeading', {}, 'Switch persona'))}</div>`;
        personas.forEach(p => {
            const active = p.id === state.activePersonaId ? ' active' : '';
            html += `<button class="context-menu-item${active}" data-persona-id="${escapeHtml(p.id)}">${escapeHtml(personaDisplayName(p, t('common.untitled', {}, 'Untitled')))}</button>`;
        });
    }
    menu.innerHTML = html;

    positionPopover(menu, anchorEl, 'left');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            const action = item.dataset.action;
            if (action === 'edit') {
                if (state.activePersonaId) editPersona(state.activePersonaId);
            } else if (action === 'new') {
                startNewPersona();
            } else if (action === 'reset') {
                if (state.activePersonaId) resetStarterPersonaPrompt(state.activePersonaId);
            } else if (action === 'delete') {
                if (state.activePersonaId) deletePersonaPrompt(state.activePersonaId);
            } else if (item.dataset.personaId) {
                switchPersona(item.dataset.personaId);
            }
        });
    });

    attachPopoverOutsideClose(menu, anchorEl);
}

/**
 * Prompt to delete a persona
 * @param {string} personaId
 */
async function deletePersonaPrompt(personaId) {
    const persona = state.personas[personaId];
    if (!persona || persona.isStarter) return;

    // Count linked conversations
    const linkedConvos = Object.values(state.conversations).filter(c => c.personaId === personaId);

    const displayName = personaDisplayName(persona);
    const body = linkedConvos.length > 0
        ? tp('persona.delete.bodyWithChats', linkedConvos.length, { name: displayName }, {
            one: `"${displayName}", its avatar, and its expressions will be deleted. This also deletes ${linkedConvos.length} linked chat. This can't be undone.`,
            other: `"${displayName}", its avatar, and its expressions will be deleted. This also deletes ${linkedConvos.length} linked chats. This can't be undone.`,
        })
        : t('persona.delete.body', { name: displayName }, `"${displayName}", its avatar, and its expressions will be deleted. This can't be undone.`);

    const ok = await confirmDialog({
        title: t('persona.delete.title', {}, 'Delete persona?'),
        body,
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    // Server-side delete cascades to linked conversations (and messages).
    // Backend refuses to delete the user's last persona — that surfaces as
    // a VALIDATION_ERROR, which we catch and show to the user.
    try {
        await API.personas.delete(personaId);
    } catch (err) {
        console.error('Failed to delete persona:', err);
        displayError(err, { action: t('errors.actions.deletePersona', {}, 'delete persona') });
        return;
    }

    // Local cleanup mirrors the server cascade. Each cascaded chat's draft goes
    // with it — otherwise the draft store keeps an entry (and the File objects
    // and blob URLs it holds) keyed by an id that no longer resolves.
    linkedConvos.forEach(convo => {
        delete state.conversations[convo.id];
        forgetConversationDraft(convo.id);
    });
    delete state.personas[personaId];

    // If we deleted the active persona, switch to another.
    if (state.activePersonaId === personaId) {
        const remaining = Object.values(state.personas);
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
    const personas = Object.values(state.personas)
        .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));

    const activeBadge = escapeHtml(t('common.active', {}, 'Active'));
    const untitled = t('common.untitled', {}, 'Untitled');
    const addTagline = escapeHtml(t('persona.list.addTagline', {}, 'Add a tagline'));
    const chatLabel = escapeHtml(t('persona.list.chatBtn', {}, 'Chat'));
    const editLabel = escapeHtml(t('common.edit', {}, 'Edit'));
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
        </div>`;

    const nb = c.querySelector('#personaNewBtn');
    if (nb) nb.addEventListener('click', startNewPersona);
    const ib = c.querySelector('#personaImportBtn');
    if (ib) ib.addEventListener('click', promptPersonaImport);
    c.querySelectorAll('[data-persona-open]').forEach(el => {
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
    c.querySelectorAll('[data-persona-menu]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); showPersonaCardMenu(btn, btn.dataset.personaMenu); }));

    if (prevOpen) {
        const nextOpen = [...c.querySelectorAll('[data-persona-open]')].find(el => el.dataset.personaOpen === prevOpen);
        if (nextOpen) nextOpen.focus({ preventScroll: true });
    }
}

/** Make a persona active from the Personas section (stays on the section). */
export function activatePersona(personaId) {
    if (!state.personas[personaId]) return;
    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona()); // fixed mode loads its settings
    savePersonas();
    updateUI(); // refreshes the section (Active badge) + header
}

/** Activate a persona and immediately start a new unfiled chat with it. */
export async function chatWithPersona(personaId) {
    if (!state.personas[personaId]) return;
    state.activePersonaId = personaId;
    applyPersonaModelSettings(getActivePersona());
    savePersonas();
    await startNewConversation();
}

const BUNDLE_FORMAT = 'tessera.bundle';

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
 * Build and download a `.tessera` bundle for a persona.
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
            if (name === CONFIG.generatingExpression) continue; // UI state, not character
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
                name: persona.name || 'Untitled',
                tagline: persona.tagline || '',
                roleLabel: persona.roleLabel || '',
                localizedMeta: persona.localizedMeta || {},
                systemPrompt: persona.systemPrompt || '',
                sections: persona.sections || {},
                traits: persona.traits || {},
                profile: persona.profile || {},
                avatar,
                expressions,
            },
        };

        const json = JSON.stringify(bundle, null, 2);
        const filename = `${(persona.name || 'persona').replace(/[^\w-]+/g, '_')}.tessera`;
        downloadBlob(new Blob([json], { type: 'application/json' }), filename);
        showToast(t('persona.export.exportedToast', { filename, size: formatFileSize(json.length) }, `Exported ${filename} (${formatFileSize(json.length)})`), { type: 'success' });
    } catch (err) {
        console.error('Failed to export persona:', err);
        displayError(err, { action: t('errors.actions.exportPersona', {}, 'export persona') });
    }
}

/**
 * Read a `.tessera` file and import it as a new persona. The file is parsed
 * here only to fail fast on malformed JSON — the server does the real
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

/** Open a file picker and import the chosen `.tessera` bundle. */
function promptPersonaImport() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.tessera,application/json';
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
    const dangerAction = persona?.isStarter
        ? `<button class="context-menu-item danger" data-action="reset">${escapeHtml(t('persona.popover.resetDefaults', {}, 'Reset to defaults…'))}</button>`
        : `<button class="context-menu-item danger" data-action="delete">${escapeHtml(t('common.delete', {}, 'Delete'))}</button>`;

    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = `
        <button class="context-menu-item" data-action="export">${escapeHtml(t('persona.menu.export', {}, 'Export'))}</button>
        <button class="context-menu-item" data-action="export-full">${escapeHtml(t('persona.menu.exportFullQuality', {}, 'Export (full quality)'))}</button>
        ${dangerAction}
    `;
    positionPopover(menu, anchorEl, 'right');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            const action = item.dataset.action;
            if (action === 'export') exportPersona(personaId);
            else if (action === 'export-full') exportPersona(personaId, { fullQuality: true });
            else if (action === 'reset') resetStarterPersonaPrompt(personaId);
            else if (action === 'delete') deletePersonaPrompt(personaId);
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

/** True once the fields exist, so a repaint sets values instead of rebuilding. */
let sectionFieldsBuilt = false;
/** Track which persona id last synced the Profile disclosure open state. */
let lastProfilePersonaId = null;

/** The textarea for one section id. */
function sectionField(id) {
    return document.getElementById(`personaSection_${id}`);
}

/** The input/textarea for one profile field id. */
function profileFieldEl(id) {
    return document.getElementById(`personaProfile_${id}`);
}

/** Update the collapsible Profile header summary count from current DOM values. */
function updatePersonaProfileMeta(count) {
    const meta = document.getElementById('personaProfileMeta');
    if (!meta) return;
    if (count === 0) {
        meta.textContent = t('persona.profile.metaEmpty', {}, 'Optional — full name, age, gender, identity, language, appearance');
        meta.classList.remove('has-values');
    } else {
        meta.textContent = tp('persona.profile.metaCount', count, {}, {
            one: '{count} field',
            other: '{count} fields',
        });
        meta.classList.add('has-values');
    }
}

function countDomProfileFields() {
    let n = 0;
    for (const f of PERSONA_PROFILE_FIELDS) {
        const el = profileFieldEl(f.id);
        if (el && el.value.trim()) n++;
    }
    return n;
}

/**
 * Build the collapsible Profile disclosure and the five section textareas once.
 *
 * Rebuilding on every sync would destroy the caret mid-word, the same trap the
 * Profile view avoids — so this runs once and `syncPersonaSectionFields` only
 * ever writes values afterwards.
 */
function buildPersonaSectionFields() {
    const host = elements.personaSectionFields;
    if (!host) return;

    const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));
    const profileFieldsMarkup = PERSONA_PROFILE_FIELDS.map((field) => {
        const fid = escapeHtml(field.id);
        const spanClass = field.width === 'full' ? ' persona-profile-field-full' : '';
        const hint = getProfileFieldHint(field);
        const titleAttr = hint ? ` title="${escapeHtml(hint)}"` : '';
        const placeholder = getProfileFieldPlaceholder(field);
        const label = getProfileFieldLabel(field);
        const control = field.type === 'textarea'
            ? `<div class="textarea-resizable">
                    <textarea id="personaProfile_${fid}" class="persona-profile-input"
                              data-profile-field="${fid}" rows="${field.rows || 2}"
                              placeholder="${escapeHtml(placeholder)}"></textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
               </div>`
            : `<input type="text" id="personaProfile_${fid}" class="persona-profile-input"
                      data-profile-field="${fid}" placeholder="${escapeHtml(placeholder)}"${titleAttr}>`;
        return `
            <div class="persona-profile-field${spanClass}" data-profile-field-wrap="${fid}">
                <label for="personaProfile_${fid}"${titleAttr}>${escapeHtml(label)}</label>
                ${control}
            </div>`;
    }).join('');

    const profileBlock = `
        <details class="persona-profile-disclosure" id="personaProfileDisclosure">
            <summary class="persona-profile-summary">
                <span class="persona-profile-summary-main">
                    <span class="persona-profile-chevron" aria-hidden="true">▸</span>
                    <span class="persona-profile-title">${escapeHtml(t('persona.profile.title', {}, 'Profile'))}</span>
                </span>
                <span class="persona-profile-meta" id="personaProfileMeta">${escapeHtml(t('persona.profile.metaEmpty', {}, 'Optional — full name, age, gender, identity, language, appearance'))}</span>
            </summary>
            <div class="persona-profile-body">
                <p class="help-text">${escapeHtml(t('persona.profile.help', {}, 'Optional character details sent at the top of the prompt — useful for tying the persona to its avatar and cultural lens. Empty fields are left out.'))}</p>
                <div class="persona-profile-grid">${profileFieldsMarkup}</div>
            </div>
        </details>`;

    // Each section (PT-05): its picked traits as tags, then one panel holding
    // the section's Prompt text — the trait lines as assembled — with the
    // section's own textarea underneath as its next paragraph. The tags and
    // lines are rendered by views/persona-traits-editor.js into the two
    // `data-trait-*` containers; the textarea stays here, untouched by it.
    const promptTextLabel = escapeHtml(t('persona.section.promptText', {}, 'Prompt text'));
    const sectionsMarkup = AUTHORED_SECTION_IDS.map((id) => {
        const section = PERSONA_SECTIONS.find((s) => s.id === id);
        const sid = escapeHtml(id);
        return `
            <div class="persona-section" data-persona-section-block="${sid}">
                <label for="personaSection_${sid}">${escapeHtml(getPersonaSectionLabel(section))}</label>
                <p class="help-text">${escapeHtml(getPersonaSectionHelp(section))}</p>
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
            </div>`;
    }).join('');

    host.innerHTML = profileBlock + sectionsMarkup;

    // One delegated listener for both profile fields and section textareas.
    host.addEventListener('input', (e) => {
        if (e.target.dataset.profileField) {
            updatePersonaProfileMeta(countDomProfileFields());
            autoSaveSettings();
        } else if (e.target.dataset.sectionId) {
            autoSaveSettings();
        }
    });
    wireTraitEditor(host);
    // The handles this just rendered are inert until wired. Built once, so
    // wired once; the call is idempotent regardless.
    setupTextareaResizers();
    sectionFieldsBuilt = true;
}

/**
 * Reflect a persona's profile and sections into the editor fields.
 *
 * Skips whichever field currently has focus. Every other field in this editor
 * is written unconditionally on repaint, which is fine because a repaint does
 * not happen while typing — but this one is cheap insurance against that
 * assumption changing, and a persona prompt is a bad place to lose a sentence.
 *
 * @param {Object|null} persona
 */
export function syncPersonaSectionFields(persona) {
    if (!elements.personaSectionFields) return;
    if (!sectionFieldsBuilt) buildPersonaSectionFields();

    for (const f of PERSONA_PROFILE_FIELDS) {
        const el = profileFieldEl(f.id);
        if (!el || el === document.activeElement) continue;
        el.value = persona ? profileFieldValue(persona, f.id) : '';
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
}

// ===== Persona editor layout: 3-tab strip, live WYSIWYG card & fixed-model picker (UIP-05) =====

const PERSONA_TABS = [
    { id: 'identity', label: 'Identity & prompt', labelKey: 'persona.editor.tabIdentity' },
    { id: 'avatar', label: 'Avatar & expressions', labelKey: 'persona.editor.tabAvatar' },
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

function liveCardMarkup({ withAvatarAction = false } = {}) {
    return `
        <div class="persona-live-card">
            <div class="persona-live-card-head">
                <span>${escapeHtml(t('persona.editor.liveCardHeading', {}, 'Live card preview'))}</span>
                <span class="persona-live-art-type">${escapeHtml(t('persona.editor.artTypeEmoji', {}, 'Emoji'))}</span>
            </div>
            <div class="persona-tile-portrait"></div>
            <div class="persona-tile-caption">
                <span class="persona-tile-name"></span>
                <span class="persona-tile-role" hidden></span>
                <span class="persona-tile-tagline"></span>
            </div>
            ${withAvatarAction ? `<button type="button" class="persona-live-card-btn" data-jump-avatar="1">${escapeHtml(t('persona.editor.changePortraitBtn', {}, 'Change portrait →'))}</button>` : ''}
        </div>`;
}

/**
 * Re-parent the persona sections into `#personaEditView` under the UIP-05
 * 3-tab layout (`Identity & Prompt` | `Avatar & Expressions` | `Defaults & Capabilities`),
 * with a separate sibling WYSIWYG card beside Identity & Avatar on desktop and
 * Strip A above the tabs on phone.
 */
export function setupPersonaEditor() {
    const view = elements.personaEditView;
    if (!view || personaEditorBuilt) return;

    const identitySection = document.getElementById('personaIdentitySection');
    const promptSection = document.getElementById('personaPromptSection');
    const avatarSection = document.getElementById('personaAvatarSection');
    const expressionsSection = document.getElementById('personaExpressionsSection');
    const modelSection = document.getElementById('personaModelSection');
    const presetSection = document.getElementById('personaPresetSection');
    const capabilitiesSection = document.getElementById('personaCapabilitiesSection');

    view.innerHTML = `
        <div class="settings-view-crumb">${mobileMenuButtonHTML()}<button type="button" class="cp-crumb" id="personaEditBack">${escapeHtml(t('persona.editor.backToPersonas', {}, '‹ Personas'))}</button></div>
        <h1 class="settings-view-title" id="personaEditTitle">${escapeHtml(t('persona.defaultLabel', {}, 'Persona'))}</h1>
        <div class="persona-strip" id="personaPhoneStrip">
            <div class="persona-strip-port-col">
                <div class="persona-strip-port" id="personaStripPortrait"></div>
                <button type="button" class="persona-strip-edit-btn" id="personaStripActionBtn">${escapeHtml(t('persona.editor.stripEditArtBtn', {}, 'Edit art →'))}</button>
            </div>
            <div class="persona-strip-info-col">
                <div class="persona-strip-eyebrow">
                    <span>${escapeHtml(t('persona.editor.livePreviewHeading', {}, 'Live preview'))}</span>
                    <span id="personaStripArtType">${escapeHtml(t('persona.editor.artTypeEmoji', {}, 'Emoji'))}</span>
                </div>
                <div class="persona-strip-title-row">
                    <span class="persona-strip-name" id="personaStripName"></span>
                    <span class="persona-tile-role" id="personaStripRole" hidden></span>
                </div>
                <span class="persona-tile-tagline" id="personaStripTagline"></span>
                <div class="persona-strip-model-foot" id="personaStripModelFoot">
                    <span class="persona-strip-model-dot"></span>
                    <span id="personaStripModelLabel">${escapeHtml(t('persona.model.sharedModel', {}, 'Shared model'))}</span>
                </div>
            </div>
        </div>
        <div class="settings-tabs" id="personaEditTabs" role="tablist">
            ${PERSONA_TABS.map((tab) => `
                <button type="button" class="settings-tab" role="tab" data-tab="${tab.id}"
                        aria-selected="false">${escapeHtml(t(tab.labelKey, {}, tab.label))}</button>`).join('')}
        </div>`;

    const editorBody = document.createElement('div');
    editorBody.className = 'settings-modal-body';

    // Tab 1 hero: Identity section on left, standalone WYSIWYG Persona Card on right.
    const identityHero = document.createElement('div');
    identityHero.className = 'persona-hero-row';
    identityHero.dataset.personaTab = 'identity';
    if (identitySection) identityHero.appendChild(identitySection);
    const identityAside = document.createElement('aside');
    identityAside.className = 'persona-live-aside';
    identityAside.id = 'personaIdentityAside';
    identityAside.innerHTML = liveCardMarkup({ withAvatarAction: true });
    identityHero.appendChild(identityAside);
    editorBody.appendChild(identityHero);

    if (promptSection) editorBody.appendChild(promptSection);

    // Tab 2 hero: Avatar upload on left, standalone WYSIWYG Persona Card on right.
    const avatarHero = document.createElement('div');
    avatarHero.className = 'persona-hero-row';
    avatarHero.dataset.personaTab = 'avatar';
    if (avatarSection) avatarHero.appendChild(avatarSection);
    const avatarAside = document.createElement('aside');
    avatarAside.className = 'persona-live-aside';
    avatarAside.id = 'personaAvatarAside';
    avatarAside.innerHTML = liveCardMarkup({ withAvatarAction: false });
    avatarHero.appendChild(avatarAside);
    editorBody.appendChild(avatarHero);

    if (expressionsSection) editorBody.appendChild(expressionsSection);
    if (modelSection) editorBody.appendChild(modelSection);
    if (presetSection) editorBody.appendChild(presetSection);
    if (capabilitiesSection) editorBody.appendChild(capabilitiesSection);

    view.appendChild(editorBody);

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
    document.getElementById('personaStripActionBtn')
        ?.addEventListener('click', () => {
            showPersonaEditorTab(activePersonaTab === 'avatar' ? 'identity' : 'avatar');
        });
    identityAside.querySelector('[data-jump-avatar]')
        ?.addEventListener('click', () => showPersonaEditorTab('avatar'));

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

/** Switch the active tab inside `#personaEditView`. */
export function showPersonaEditorTab(tabId) {
    const known = PERSONA_TABS.some((t) => t.id === tabId);
    activePersonaTab = known ? tabId : DEFAULT_PERSONA_TAB;

    document.querySelectorAll('#personaEditTabs .settings-tab').forEach((btn) => {
        const on = btn.dataset.tab === activePersonaTab;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
    });

    const body = elements.personaEditView?.querySelector('.settings-modal-body');
    if (body) {
        for (const child of body.children) {
            const tab = child.dataset.personaTab;
            if (tab) child.hidden = tab !== activePersonaTab;
        }
    }

    const actionBtn = document.getElementById('personaStripActionBtn');
    if (actionBtn) {
        actionBtn.textContent = activePersonaTab === 'avatar'
            ? t('persona.editor.stripIdentityBtn', {}, 'Identity →')
            : t('persona.editor.stripEditArtBtn', {}, 'Edit art →');
    }

    closePersonaFixedModelMenu();
}

/**
 * Sync both desktop sibling WYSIWYG cards and the Phone Strip A banner
 * with the active persona's live identity, portrait, and model-mode state.
 * @param {Object} [opts]
 * @param {boolean} [opts.fromInputs=false] - read live form inputs while typing
 */
export function syncPersonaEditorPreview({ fromInputs = false } = {}) {
    if (!personaEditorBuilt) return;
    const persona = getActivePersona();
    const locale = getLocale();
    const locEntry = persona?.localizedMeta?.[locale];
    const baseName = fromInputs && elements.assistantName
        ? elements.assistantName.value
        : (persona ? persona.name : CONFIG.defaults.assistantName);
    const name = (locEntry?.name || '').trim() || baseName || CONFIG.defaults.assistantName;
    const baseTagline = fromInputs && elements.personaTagline
        ? elements.personaTagline.value
        : (persona?.tagline || '');
    const tagline = ((locEntry?.tagline || '').trim() || baseTagline || '').trim();
    const baseRole = fromInputs && elements.personaRoleLabel
        ? elements.personaRoleLabel.value
        : (persona?.roleLabel || '');
    const role = ((locEntry?.roleLabel || '').trim() || baseRole || '').trim();

    const isActive = !!(persona && persona.id === state.activePersonaId);
    const hasCustom = !!(persona && persona.avatarFilename);
    const artTypeLabel = hasCustom
        ? t('persona.editor.artTypeCustom', {}, 'Custom')
        : t('persona.editor.artTypeEmoji', {}, 'Emoji');
    const firstEmoji = Object.values(persona?.expressions || {})[0]?.emoji || '';
    const avatarKey = persona
        ? `${persona.id}|${persona.avatarFilename || ''}|${persona.updatedAt || 0}|${firstEmoji}|${isActive ? 1 : 0}|${locale}`
        : `none|${locale}`;
    const portraitInner = `${personaAvatarHTML(persona)}${isActive ? `<span class="persona-tile-active">${escapeHtml(t('common.active', {}, 'Active'))}</span>` : ''}`;
    const addTaglineText = t('persona.list.addTagline', {}, 'Add a tagline');

    document.querySelectorAll('#personaEditView .persona-live-card').forEach((card) => {
        const typeEl = card.querySelector('.persona-live-art-type');
        if (typeEl) typeEl.textContent = artTypeLabel;

        const portraitEl = card.querySelector('.persona-tile-portrait');
        if (portraitEl && portraitEl.dataset.avatarKey !== avatarKey) {
            portraitEl.dataset.avatarKey = avatarKey;
            portraitEl.innerHTML = portraitInner;
        }

        const nameEl = card.querySelector('.persona-tile-name');
        if (nameEl) nameEl.textContent = name;

        const roleEl = card.querySelector('.persona-tile-role');
        if (roleEl) {
            roleEl.textContent = role;
            roleEl.hidden = !role;
        }

        const tagEl = card.querySelector('.persona-tile-tagline');
        if (tagEl) {
            tagEl.textContent = tagline || addTaglineText;
            tagEl.classList.toggle('empty', !tagline);
        }
    });

    const stripPort = document.getElementById('personaStripPortrait');
    if (stripPort && stripPort.dataset.avatarKey !== avatarKey) {
        stripPort.dataset.avatarKey = avatarKey;
        stripPort.innerHTML = portraitInner;
    }
    const stripType = document.getElementById('personaStripArtType');
    if (stripType) stripType.textContent = artTypeLabel;
    const stripName = document.getElementById('personaStripName');
    if (stripName) stripName.textContent = name;
    const stripRole = document.getElementById('personaStripRole');
    if (stripRole) {
        stripRole.textContent = role;
        stripRole.hidden = !role;
    }
    const stripTag = document.getElementById('personaStripTagline');
    if (stripTag) {
        stripTag.textContent = tagline || addTaglineText;
        stripTag.classList.toggle('empty', !tagline);
    }

    const mode = personaModelMode(persona);
    const stripModelFoot = document.getElementById('personaStripModelFoot');
    const stripModelLabel = document.getElementById('personaStripModelLabel');
    if (stripModelFoot) stripModelFoot.classList.toggle('is-fixed', mode === 'fixed');
    if (stripModelLabel) {
        if (mode === 'fixed') {
            const pin = persona?.modelConfig || {};
            const label = resolveModelDisplayName(pin.provider || getActiveModelConfig().provider, pin.model);
            stripModelLabel.textContent = label
                ? t('persona.model.fixedWithName', { name: label }, `Fixed · ${label}`)
                : t('persona.model.fixedModel', {}, 'Fixed model');
        } else {
            stripModelLabel.textContent = t('persona.model.sharedModel', {}, 'Shared model');
        }
    }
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

    const fallbackLayer = getActiveModelConfig();
    const provider = persona?.modelConfig?.provider || fallbackLayer.provider;
    const modelId = persona?.modelConfig?.model || fallbackLayer.model;

    if (elements.personaFixedProviderBadge) {
        elements.personaFixedProviderBadge.textContent = PROVIDERS[provider]?.label || provider || t('meta.model', {}, 'Model');
    }
    if (elements.personaFixedModelName) {
        elements.personaFixedModelName.textContent = modelId
            ? resolveModelDisplayName(provider, modelId)
            : t('persona.model.pickModelFallback', {}, 'Pick a model');
    }
    if (elements.personaFixedModelNoKey) {
        const hasKey = !!(provider && state.apiKeyStatus[provider]?.hasKey);
        elements.personaFixedModelNoKey.hidden = !provider || hasKey;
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
    // Apply immediately so the active model layer matches the chosen pin
    // (otherwise updateFixedPersonaPin on the next keystroke would overwrite it).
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
    const fallbackLayer = getActiveModelConfig();
    const pinnedProvider = persona?.modelConfig?.provider || fallbackLayer.provider;
    const pinnedModel = persona?.modelConfig?.model || fallbackLayer.model;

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
    if (sectionFieldsBuilt) {
        const dragTitle = t('common.dragToResize', {}, 'Drag to resize');
        const profileTitle = document.querySelector('#personaProfileDisclosure .persona-profile-title');
        if (profileTitle) profileTitle.textContent = t('persona.profile.title', {}, 'Profile');
        updatePersonaProfileMeta(countDomProfileFields());
        const profileHelp = document.querySelector('#personaProfileDisclosure .persona-profile-body > p.help-text');
        if (profileHelp) {
            profileHelp.textContent = t('persona.profile.help', {}, 'Optional character details sent at the top of the prompt — useful for tying the persona to its avatar and cultural lens. Empty fields are left out.');
        }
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
                input.placeholder = getProfileFieldPlaceholder(field);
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
    const stripHeading = document.querySelector('#personaPhoneStrip .persona-strip-eyebrow > span:first-child');
    if (stripHeading) stripHeading.textContent = t('persona.editor.livePreviewHeading', {}, 'Live preview');
    const actionBtn = document.getElementById('personaStripActionBtn');
    if (actionBtn) {
        actionBtn.textContent = activePersonaTab === 'avatar'
            ? t('persona.editor.stripIdentityBtn', {}, 'Identity →')
            : t('persona.editor.stripEditArtBtn', {}, 'Edit art →');
    }
    document.querySelectorAll('#personaEditView .persona-live-card-head > span:first-child').forEach((el) => {
        el.textContent = t('persona.editor.liveCardHeading', {}, 'Live card preview');
    });
    const jumpBtn = document.querySelector('#personaEditView [data-jump-avatar]');
    if (jumpBtn) jumpBtn.textContent = t('persona.editor.changePortraitBtn', {}, 'Change portrait →');
    for (const tab of PERSONA_TABS) {
        const btn = document.querySelector(`#personaEditTabs .settings-tab[data-tab="${tab.id}"]`);
        if (btn) btn.textContent = t(tab.labelKey, {}, tab.label);
    }
    syncPersonaEditorPreview();
    syncPersonaFixedModelPicker();
}

registerShell({ showPersonaPopover });
