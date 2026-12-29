/**
 * Tiered Memory Library & Container Notes UI (MEM-02, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D3)
 *
 * Shared Compact Ledger + Focused Topic Inspector Modal powering:
 *   - Persona Editor -> `Memories` tab (`kind: 'persona'`)
 *   - Workspace -> `Notes` tab (`kind: 'workspace'`)
 *   - Project -> `Notes` tab (`kind: 'project'`)
 *
 * Scope-column overflow prevention:
 *   - The `Scope` column pill uses ONLY short fixed-vocabulary tokens
 *     (`General` / `Workspace` / `Project` on Persona Memories; `Shared` / `Personal`
 *     on Workspace & Project Notes).
 *   - Long Workspace, Project, or Persona names never appear inside the narrow
 *     `Scope` column pill — instead they render as a truncated context crumb
 *     beside the title in the flexible main column and in full inside the
 *     inspector modal.
 */

import { state, getActivePersonas } from '../state.js';
import { API } from '../api-client.js';
import { navigate } from '../shell.js';
import { escapeHtml, formatTimeAgo } from '../util/format.js';
import { renderMarkdown } from '../util/markdown.js';
import { buildRichDiff } from '../util/diff.js';
import { personaDisplayName } from '../persona-helpers.js';
import { t, tp, formatLocaleNumber, getLocale } from '../i18n.js';
import { displayError } from '../components/errors.js';
import { confirmDialog, activateModalFocus, deactivateModalFocus } from '../components/dialogs.js';
import { showToast } from '../components/toast.js';
import { trackSave } from '../components/save-indicator.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';

const SEARCH_SVG = '<svg class="mem-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>';
const FOLDER_MINI_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>';
const SPARKLE_TIDY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>';

const ALLOWED_MD_TAGS = new Set([
    'P', 'BR', 'STRONG', 'B', 'EM', 'I', 'DEL', 'CODE', 'PRE',
    'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'SPAN', 'DIV',
]);
const STRIPPED_MD_TAGS = new Set([
    'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'IMG',
    'BUTTON', 'FORM', 'INPUT', 'SELECT', 'TEXTAREA', 'AUDIO', 'VIDEO',
]);
const ALLOWED_MD_ATTRS = new Set(['class', 'href', 'title', 'target', 'rel']);

/**
 * Safely render Markdown into `targetEl` without permitting raw HTML script/event-handler XSS,
 * external image tracking pixels, or unwired code-block copy buttons.
 * Parses into an inert `DOMParser` document, enforces an explicit element/attribute allowlist,
 * hardens `http(s)` / `mailto` links, and transfers nodes via `replaceChildren()` (no `innerHTML` re-parse).
 * @param {HTMLElement} targetEl
 * @param {string} markdownText
 */
function renderSafeMarkdownInto(targetEl, markdownText) {
    if (!targetEl) return;
    const raw = String(markdownText || '').trim();
    if (!raw) {
        targetEl.textContent = '';
        return;
    }

    const html = renderMarkdown(raw);
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    const sanitizeNode = (node) => {
        const children = [...node.childNodes];
        for (const child of children) {
            if (child.nodeType === Node.TEXT_NODE) continue;
            if (child.nodeType !== Node.ELEMENT_NODE) {
                child.remove();
                continue;
            }
            const tag = child.tagName.toUpperCase();
            if (STRIPPED_MD_TAGS.has(tag)) {
                child.remove();
                continue;
            }
            if (!ALLOWED_MD_TAGS.has(tag)) {
                sanitizeNode(child);
                child.replaceWith(...child.childNodes);
                continue;
            }
            for (const attr of [...child.attributes]) {
                const name = attr.name.toLowerCase();
                if (!ALLOWED_MD_ATTRS.has(name)) {
                    child.removeAttribute(attr.name);
                    continue;
                }
                if (name === 'href') {
                    const val = attr.value.trim();
                    const safeHref = /^https?:\/\//i.test(val) || /^mailto:/i.test(val);
                    if (!safeHref) {
                        child.removeAttribute('href');
                    } else {
                        child.setAttribute('target', '_blank');
                        child.setAttribute('rel', 'noopener noreferrer');
                    }
                }
            }
            sanitizeNode(child);
        }
    };

    sanitizeNode(doc.body);
    targetEl.replaceChildren(...doc.body.childNodes);
}

/**
 * Derive a client-side slug preview matching `memoryDal.deriveMemorySlug`.
 * @param {string} raw
 * @returns {string}
 */
export function previewMemorySlug(raw) {
    const normalized = String(raw || '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
    const clipped = [...normalized].slice(0, 48).join('').replace(/-+$/g, '');
    return clipped || 'auto';
}

function resolvePersonaName(personaId, fallbackName = null) {
    if (personaId && state.personas[personaId]) {
        return personaDisplayName(state.personas[personaId]);
    }
    if (fallbackName && String(fallbackName).trim()) {
        return String(fallbackName).trim();
    }
    return null;
}

function resolveTopicAuthorLabels(topic) {
    if (topic.updatedByType === 'user') {
        return {
            shortLabel: t('memories.authorShortYou', {}, 'You'),
            fullLabel: t('memories.addedByYou', {}, 'Added by you'),
            isUser: true,
        };
    }
    const pName = resolvePersonaName(topic.updatedByPersonaId, topic.updatedByPersonaName);
    if (pName) {
        return {
            shortLabel: pName,
            fullLabel: t('memories.addedByPersona', { name: pName }, `Added by ${pName}`),
            isUser: false,
        };
    }
    return {
        shortLabel: t('memories.formerPersonaShort', {}, 'Former'),
        fullLabel: t('memories.addedByFormer', {}, 'Added by a former persona'),
        isUser: false,
    };
}

function resolveContainerLabel(topic) {
    if (topic.projectId) {
        const projName = state.projects[topic.projectId]?.name || topic.projectName || t('rail.untitledProject', {}, 'Untitled project');
        const wsId = state.projects[topic.projectId]?.workspaceId || topic.parentWorkspaceId;
        const wsName = (wsId && state.workspaces[wsId]?.name) || topic.parentWorkspaceName || '';
        return {
            kind: 'project',
            id: topic.projectId,
            shortName: projName,
            fullPath: wsName ? `${wsName} / ${projName}` : projName,
        };
    }
    if (topic.workspaceId) {
        const wsName = state.workspaces[topic.workspaceId]?.name || topic.workspaceName || t('rail.untitledWorkspace', {}, 'Untitled workspace');
        return {
            kind: 'workspace',
            id: topic.workspaceId,
            shortName: wsName,
            fullPath: wsName,
        };
    }
    return null;
}

// =============================================================================
// ACTIVE INSTANCE REGISTRY & SHARED TOPIC INSPECTOR MODAL
// =============================================================================

/** Currently mounted library controller (so the modal and locale switcher can refresh it). */
let activeInstance = null;
/** Optional callback notifying `memory-bg.js` when a background notice is undone or dismissed from the library banner. */
let bgNoticeMutatedHook = null;

const dialogState = {
    el: null, // `#memoryTopicModal` `.modal-overlay`
    instance: null,
    mode: 'read', // 'read' | 'create' | 'edit' | 'history'
    topic: null,
    revisions: [],
    dirtyBaseline: null,
    confirmPending: false,
};

function isTopicModalOpen() {
    return Boolean(dialogState.el && dialogState.el.classList.contains('visible'));
}

function isFormDirty() {
    if (!dialogState.el || (dialogState.mode !== 'create' && dialogState.mode !== 'edit')) return false;
    if (!dialogState.dirtyBaseline) return false;
    const snap = readDialogFormSnapshot();
    return JSON.stringify(snap) !== dialogState.dirtyBaseline;
}

function readDialogFormSnapshot() {
    if (!dialogState.el) return {};
    return {
        visibility: dialogState.el.querySelector('#memDialogVisibility')?.value || '',
        title: dialogState.el.querySelector('#memDialogTitleInput')?.value || '',
        summary: dialogState.el.querySelector('#memDialogSummaryInput')?.value || '',
        content: dialogState.el.querySelector('#memDialogContentInput')?.value || '',
    };
}

function closeTopicModalImmediate() {
    const overlay = dialogState.el;
    if (!overlay || !overlay.classList.contains('visible')) return;
    dialogState.dirtyBaseline = null;
    overlay.classList.remove('visible');
    deactivateModalFocus(overlay);
}

async function requestCloseTopicDialog() {
    const overlay = dialogState.el;
    if (!overlay || !overlay.classList.contains('visible')) return true;
    if (dialogState.confirmPending) return false;
    if (isFormDirty()) {
        dialogState.confirmPending = true;
        let discard = false;
        try {
            discard = await confirmDialog({
                title: t('memories.discardChangesTitle', {}, 'Discard unsaved changes?'),
                body: t('memories.discardChangesBody', {}, 'Your unsaved edits to this topic will be lost.'),
                confirmLabel: t('memories.discardBtn', {}, 'Discard'),
                danger: true,
            });
        } finally {
            dialogState.confirmPending = false;
        }
        if (!discard) return false;
    }
    closeTopicModalImmediate();
    return true;
}

function ensureTopicDialog() {
    if (dialogState.el && dialogState.el.isConnected) return dialogState.el;

    // Standard Solier `.modal-overlay` (`z-index: 250`) rather than native `<dialog>.showModal()`
    // so `#confirmModal` (`z-index: 300`) and `#feedbackStack` (`z-index: 3000`) stack and receive
    // focus/clicks cleanly above it instead of being trapped underneath browser `#top-layer` inertness.
    const overlay = document.createElement('div');
    overlay.id = 'memoryTopicModal';
    overlay.className = 'modal-overlay memory-topic-modal';
    overlay.innerHTML = `
        <div class="modal-content memory-topic-dialog" role="dialog" aria-modal="true" aria-labelledby="memoryDialogHeading">
            <div class="mem-dialog-head">
                <h2 id="memoryDialogHeading" class="mem-dialog-title"></h2>
                <button type="button" class="modal-close mem-dialog-close" id="memoryDialogCloseBtn" aria-label="${escapeHtml(t('common.close', {}, 'Close'))}">×</button>
            </div>
            <div class="mem-dialog-body" id="memoryDialogBody"></div>
        </div>
    `;
    document.body.appendChild(overlay);
    dialogState.el = overlay;

    overlay.querySelector('#memoryDialogCloseBtn')?.addEventListener('click', () => {
        requestCloseTopicDialog();
    });

    // Backdrop click dismissal: light-dismiss in read/history mode; dirty-guarded in create/edit mode.
    let pressedOnOverlay = false;
    overlay.addEventListener('pointerdown', (e) => {
        pressedOnOverlay = e.target === overlay;
    });
    overlay.addEventListener('pointerup', (e) => {
        if (pressedOnOverlay && e.target === overlay) {
            requestCloseTopicDialog();
        }
        pressedOnOverlay = false;
    });

    return overlay;
}

function revisionOpLabel(op) {
    if (op === 'create') return t('memories.revOpCreate', {}, 'Created');
    if (op === 'restore') return t('memories.revOpRestore', {}, 'Restored');
    if (op === 'delete') return t('memories.revOpDelete', {}, 'Deleted');
    if (op === 'tidy') return t('memories.revOpTidy', {}, 'Tidied');
    return t('memories.revOpUpdate', {}, 'Updated');
}

function revisionAuthorLabel(rev) {
    if (rev.authorType === 'user') return t('memories.authorShortYou', {}, 'You');
    return resolvePersonaName(rev.authorPersonaId, rev.authorPersonaName)
        || t('memories.formerPersonaShort', {}, 'Former');
}

function renderTopicDialog() {
    const dialog = ensureTopicDialog();
    const heading = dialog.querySelector('#memoryDialogHeading');
    const closeBtn = dialog.querySelector('#memoryDialogCloseBtn');
    const body = dialog.querySelector('#memoryDialogBody');
    if (!heading || !body) return;

    if (closeBtn) closeBtn.setAttribute('aria-label', t('common.close', {}, 'Close'));

    const inst = dialogState.instance;
    const isContainer = inst && (inst.context.kind === 'workspace' || inst.context.kind === 'project');
    const topic = dialogState.topic;

    if (dialogState.mode === 'create' || dialogState.mode === 'edit') {
        const isNew = dialogState.mode === 'create';
        heading.textContent = isNew
            ? (isContainer
                ? t('memories.newNoteTitle', {}, 'New note')
                : t('memories.newMemoryTitle', {}, 'New memory'))
            : (isContainer
                ? t('memories.editNoteTitle', {}, 'Edit note')
                : t('memories.editMemoryTitle', {}, 'Edit memory'));

        const activeSet = getActivePersonas();
        const personas = [...activeSet];
        if (topic?.personaId && state.personas[topic.personaId] && !personas.some((p) => p.id === topic.personaId)) {
            personas.push(state.personas[topic.personaId]);
        }
        personas.sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));

        let visibilityRowHTML = '';
        if (isContainer) {
            const currentVal = topic
                ? (topic.personaId ? `persona:${topic.personaId}` : 'shared')
                : 'shared';
            const sharedOptLabel = inst.context.kind === 'project'
                ? t('memories.visibilitySharedProject', {}, 'Shared note — visible to every persona in this project')
                : t('memories.visibilitySharedWorkspace', {}, 'Shared note — visible to every persona in this workspace');
            visibilityRowHTML = `
                <div class="mem-form-field">
                    <div class="mem-form-label-row">
                        <label class="mem-form-label" for="memDialogVisibility">${escapeHtml(t('memories.visibilityLabel', {}, 'Visibility'))}</label>
                    </div>
                    <select id="memDialogVisibility" class="mem-form-select">
                        <option value="shared" ${currentVal === 'shared' ? 'selected' : ''}>${escapeHtml(sharedOptLabel)}</option>
                        ${personas.map((p) => {
                            const val = `persona:${p.id}`;
                            const pName = personaDisplayName(p);
                            const optText = t('memories.visibilityPersonalFor', { name: pName }, `Personal note for ${pName}`);
                            return `<option value="${escapeHtml(val)}" ${currentVal === val ? 'selected' : ''}>${escapeHtml(optText)}</option>`;
                        }).join('')}
                    </select>
                </div>`;
        } else if (!isNew && topic && topic.tier === 'personal') {
            const cInfo = resolveContainerLabel(topic);
            if (cInfo) {
                visibilityRowHTML = `
                    <div class="mem-dialog-scope-note">
                        ${FOLDER_MINI_SVG}
                        <span>${escapeHtml(t('memories.personalNoteInContainer', { container: cInfo.fullPath }, `Personal note in ${cInfo.fullPath}`))}</span>
                    </div>`;
            }
        }

        const titleVal = topic ? topic.title : '';
        const sumVal = topic ? topic.summary : '';
        const contentVal = topic ? topic.content : '';
        const slugPreview = topic ? topic.slug : previewMemorySlug(titleVal);
        const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));

        body.innerHTML = `
            <form class="mem-dialog-form" id="memDialogForm">
                ${visibilityRowHTML}
                <div class="mem-form-field">
                    <div class="mem-form-label-row">
                        <label class="mem-form-label" for="memDialogTitleInput">${escapeHtml(t('memories.fieldTitleLabel', {}, 'Topic title'))}</label>
                        <span class="mem-form-hint">${escapeHtml(t('memories.fieldSlugHint', {}, 'Key:'))} <code id="memDialogSlugPreview">${escapeHtml(slugPreview)}</code></span>
                    </div>
                    <input type="text" id="memDialogTitleInput" class="mem-form-input" maxlength="120" required
                           placeholder="${escapeHtml(t('memories.fieldTitlePlaceholder', {}, 'e.g., Morning coffee & work rhythm'))}"
                           value="${escapeHtml(titleVal)}">
                </div>
                <div class="mem-form-field">
                    <div class="mem-form-label-row">
                        <label class="mem-form-label" for="memDialogSummaryInput">${escapeHtml(t('memories.fieldSummaryLabel', {}, '1-line index summary'))}</label>
                        <span class="mem-form-hint">${escapeHtml(t('memories.fieldSummaryHint', {}, 'Shown in table of contents at chat start'))}</span>
                    </div>
                    <input type="text" id="memDialogSummaryInput" class="mem-form-input" maxlength="240"
                           placeholder="${escapeHtml(t('memories.fieldSummaryPlaceholder', {}, 'Short cue so the persona knows when to open this topic (optional)'))}"
                           value="${escapeHtml(sumVal)}">
                </div>
                <div class="mem-form-field">
                    <div class="mem-form-label-row">
                        <label class="mem-form-label" for="memDialogContentInput">${escapeHtml(t('memories.fieldContentLabel', {}, 'Details (Markdown)'))}</label>
                        <span class="mem-form-hint">${escapeHtml(t('memories.fieldContentHint', {}, 'Opened on demand'))}</span>
                    </div>
                    <div class="textarea-resizable">
                        <textarea id="memDialogContentInput" class="mem-form-textarea" rows="6" maxlength="8000"
                                  placeholder="${escapeHtml(t('memories.fieldContentPlaceholder', {}, 'Write enduring facts, preferences, or shared conventions…'))}">${escapeHtml(contentVal)}</textarea>
                        <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
                    </div>
                </div>
                <div class="mem-dialog-footer">
                    <button type="button" class="modal-btn secondary" id="memDialogCancelBtn">${escapeHtml(t('common.cancel', {}, 'Cancel'))}</button>
                    <button type="submit" class="modal-btn primary" id="memDialogSaveBtn">${escapeHtml(isNew
                        ? (isContainer ? t('memories.createNoteSubmit', {}, 'Create note') : t('memories.createMemorySubmit', {}, 'Create memory'))
                        : t('common.saveChanges', {}, 'Save changes'))}</button>
                </div>
            </form>
        `;

        setupTextareaResizers();
        dialogState.dirtyBaseline = JSON.stringify(readDialogFormSnapshot());

        const titleInp = body.querySelector('#memDialogTitleInput');
        const slugEl = body.querySelector('#memDialogSlugPreview');
        titleInp?.addEventListener('input', () => {
            if (slugEl) slugEl.textContent = previewMemorySlug(titleInp.value);
        });
        // IME-safe Enter guard on single-line inputs inside the dialog form.
        for (const inp of body.querySelectorAll('input.mem-form-input')) {
            inp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.isComposing || e.keyCode === 229)) {
                    e.preventDefault();
                }
            });
        }
        body.querySelector('#memDialogCancelBtn')?.addEventListener('click', () => {
            if (dialogState.mode === 'edit' && dialogState.topic) {
                if (isFormDirty()) {
                    requestCloseTopicDialog();
                    return;
                }
                dialogState.mode = 'read';
                renderTopicDialog();
                dialog.querySelector('#memDetailEditBtn')?.focus();
            } else {
                requestCloseTopicDialog();
            }
        });
        body.querySelector('#memDialogForm')?.addEventListener('submit', (e) => {
            e.preventDefault();
            submitTopicDialogForm();
        });
        return;
    }

    if (!topic) return;
    heading.textContent = topic.title;

    if (dialogState.mode === 'history') {
        const revs = dialogState.revisions || [];
        body.innerHTML = `
            <div class="mem-history-top">
                <span class="mem-history-heading">${escapeHtml(tp('memories.revisionCountHeading', revs.length, { count: formatLocaleNumber(revs.length) }, {
                    one: '{count} revision',
                    other: '{count} revisions',
                }))}</span>
                <button type="button" class="btn btn-secondary btn-pill btn-sm" id="memHistoryBackBtn">${escapeHtml(t('memories.backToDetailsBtn', {}, '‹ Back to details'))}</button>
            </div>
            <div class="mem-history-list" id="memHistoryList"></div>
        `;
        body.querySelector('#memHistoryBackBtn')?.addEventListener('click', () => {
            dialogState.mode = 'read';
            renderTopicDialog();
            dialog.querySelector('#memDetailHistoryBtn')?.focus();
        });

        const listEl = body.querySelector('#memHistoryList');
        if (revs.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'empty-state small';
            empty.textContent = t('memories.noRevisionsYet', {}, 'No revision history recorded yet.');
            listEl.appendChild(empty);
        } else {
            revs.forEach((rev, idx) => {
                const card = document.createElement('div');
                card.className = 'mem-rev-card';
                const isLatest = idx === 0;
                const canUndoLatest = isLatest && rev.prevTitle !== null;
                const canRestoreSnapshot = !isLatest && rev.nextTitle !== null;

                let actionHTML = '';
                if (canUndoLatest) {
                    actionHTML = `
                        <span class="mem-rev-current-pill">${escapeHtml(t('memories.currentVersionBadge', {}, 'Current'))}</span>
                        <button type="button" class="btn btn-secondary btn-pill btn-sm" data-restore-rev="${escapeHtml(rev.id)}" data-restore-target="before">${escapeHtml(t('memories.undoChangeBtn', {}, 'Undo change'))}</button>
                    `;
                } else if (isLatest) {
                    actionHTML = `<span class="mem-rev-current-pill">${escapeHtml(t('memories.currentVersionBadge', {}, 'Current'))}</span>`;
                } else if (canRestoreSnapshot) {
                    actionHTML = `<button type="button" class="btn btn-secondary btn-pill btn-sm" data-restore-rev="${escapeHtml(rev.id)}" data-restore-target="snapshot">${escapeHtml(t('memories.restoreVersionBtn', {}, 'Restore version'))}</button>`;
                }

                card.innerHTML = `
                    <div class="mem-rev-head">
                        <div class="mem-rev-meta">
                            <span class="mem-rev-op">${escapeHtml(revisionOpLabel(rev.op))}</span>
                            <span class="mem-rev-by">${escapeHtml(t('memories.revByAuthor', { author: revisionAuthorLabel(rev) }, `by ${revisionAuthorLabel(rev)}`))}</span>
                            <span class="mem-rev-time">· ${escapeHtml(formatTimeAgo(rev.createdAt))}</span>
                        </div>
                        <div class="mem-rev-actions">${actionHTML}</div>
                    </div>
                `;
                card.appendChild(buildRichDiff(rev.diff));
                listEl.appendChild(card);
            });

            listEl.querySelectorAll('[data-restore-rev]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    handleRestoreRevision(topic.id, btn.dataset.restoreRev, btn.dataset.restoreTarget);
                });
            });
        }
        return;
    }

    // Default: `read` mode
    const authorInfo = resolveTopicAuthorLabels(topic);
    const cInfo = resolveContainerLabel(topic);
    const revCount = dialogState.revisions.length || topic.revisionCount || 0;

    let scopeBadgeHTML = '';
    if (topic.tier === 'general') {
        scopeBadgeHTML = `<span class="mem-badge mem-badge-general">${escapeHtml(t('memories.scopeGeneral', {}, 'General'))}</span>`;
    } else if (topic.tier === 'shared') {
        scopeBadgeHTML = `<span class="mem-badge mem-badge-shared">${escapeHtml(t('memories.scopeShared', {}, 'Shared'))}</span>`;
    } else {
        const ownerName = resolvePersonaName(topic.personaId, topic.personaName);
        const personalText = ownerName
            ? t('memories.scopePersonalWithOwner', { name: ownerName }, `Personal · ${ownerName}`)
            : t('memories.scopePersonal', {}, 'Personal');
        scopeBadgeHTML = `<span class="mem-badge mem-badge-personal">${escapeHtml(personalText)}</span>`;
    }

    const containerJumpHTML = (!isContainer && cInfo)
        ? `<button type="button" class="mem-container-jump-btn" id="memJumpContainerBtn" title="${escapeHtml(cInfo.fullPath)}">${FOLDER_MINI_SVG}<span>${escapeHtml(cInfo.fullPath)} →</span></button>`
        : '';

    const historyLabel = revCount > 0
        ? t('memories.historyBtnWithCount', { count: formatLocaleNumber(revCount) }, `History (${formatLocaleNumber(revCount)})`)
        : t('memories.historyBtn', {}, 'History');

    body.innerHTML = `
        <div class="mem-detail-toolbar">
            <div class="mem-detail-badges">
                <code class="mem-slug-pill">[${escapeHtml(topic.slug)}]</code>
                ${scopeBadgeHTML}
                ${containerJumpHTML}
                <span class="mem-badge ${authorInfo.isUser ? 'mem-badge-author-user' : 'mem-badge-author-persona'}">${escapeHtml(authorInfo.fullLabel)}</span>
                <span class="mem-detail-time">${escapeHtml(formatTimeAgo(topic.updatedAt))}</span>
            </div>
            <div class="mem-detail-actions">
                <button type="button" class="btn btn-secondary btn-pill btn-sm" id="memDetailHistoryBtn">${escapeHtml(historyLabel)}</button>
                <button type="button" class="btn btn-secondary btn-pill btn-sm" id="memDetailEditBtn">${escapeHtml(t('common.edit', {}, 'Edit'))}</button>
                <button type="button" class="btn btn-danger-quiet btn-pill btn-sm" id="memDetailDeleteBtn">${escapeHtml(t('common.delete', {}, 'Delete'))}</button>
            </div>
        </div>
        <div class="mem-index-callout">
            <span class="mem-index-callout-label">${escapeHtml(t('memories.indexSummaryCallout', {}, 'Index summary:'))}</span>
            <span class="mem-index-callout-text">${escapeHtml(topic.summary || topic.title)}</span>
        </div>
        <div class="mem-detail-prose message-content" id="memDetailProse"></div>
    `;

    const proseEl = body.querySelector('#memDetailProse');
    if (topic.content && topic.content.trim()) {
        renderSafeMarkdownInto(proseEl, topic.content);
    } else if (proseEl) {
        const emptyP = document.createElement('p');
        emptyP.className = 'mem-detail-empty-prose';
        emptyP.textContent = t('memories.noExtraDetails', {}, 'No additional details beyond the 1-line index summary.');
        proseEl.appendChild(emptyP);
    }

    body.querySelector('#memJumpContainerBtn')?.addEventListener('click', () => {
        if (!cInfo) return;
        closeTopicModalImmediate();
        navigate({ type: cInfo.kind, id: cInfo.id });
    });
    body.querySelector('#memDetailEditBtn')?.addEventListener('click', () => {
        dialogState.mode = 'edit';
        renderTopicDialog();
        dialog.querySelector('#memDialogTitleInput')?.focus();
    });
    body.querySelector('#memDetailHistoryBtn')?.addEventListener('click', async () => {
        const targetId = topic.id;
        await loadRevisionsForDialog(targetId);
        if (!isTopicModalOpen() || dialogState.topic?.id !== targetId || dialogState.mode !== 'read') return;
        dialogState.mode = 'history';
        renderTopicDialog();
        dialog.querySelector('#memHistoryBackBtn')?.focus();
    });
    body.querySelector('#memDetailDeleteBtn')?.addEventListener('click', () => {
        handleDeleteTopic(topic);
    });
}

async function loadRevisionsForDialog(topicId) {
    try {
        const res = await API.memories.revisions(topicId);
        if (dialogState.topic?.id === topicId) {
            dialogState.revisions = Array.isArray(res?.revisions) ? res.revisions : [];
        }
    } catch (err) {
        console.error('Failed to load memory revisions:', err);
        displayError(err, { action: t('errors.actions.loadRevisions', {}, 'load revision history') });
    }
}

async function openTopicInspector(instance, topic, initialMode = 'read') {
    dialogState.instance = instance;
    dialogState.topic = topic || null;
    dialogState.revisions = [];
    dialogState.mode = initialMode;
    dialogState.dirtyBaseline = null;

    const overlay = ensureTopicDialog();
    renderTopicDialog();
    overlay.classList.add('visible');
    const initialFocus = (initialMode === 'create' || initialMode === 'edit')
        ? overlay.querySelector('#memDialogTitleInput')
        : overlay.querySelector('#memoryDialogCloseBtn');
    activateModalFocus(overlay, {
        onClose: () => { requestCloseTopicDialog(); },
        initialFocus,
    });

    if (topic && initialMode !== 'create') {
        const targetId = topic.id;
        try {
            const res = await API.memories.get(targetId);
            if (isTopicModalOpen() && dialogState.topic?.id === targetId && res?.topic) {
                dialogState.topic = res.topic;
                dialogState.revisions = Array.isArray(res.revisions) ? res.revisions : [];
                if (dialogState.mode === 'read' || dialogState.mode === 'history') {
                    renderTopicDialog();
                }
            }
        } catch (err) {
            console.error('Failed to fetch memory topic detail:', err);
        }
    }
}

async function submitTopicDialogForm() {
    const dialog = dialogState.el;
    const inst = dialogState.instance;
    if (!dialog || !inst) return;

    const title = (dialog.querySelector('#memDialogTitleInput')?.value || '').trim();
    const summary = (dialog.querySelector('#memDialogSummaryInput')?.value || '').trim();
    const content = (dialog.querySelector('#memDialogContentInput')?.value || '').trim();
    const vis = dialog.querySelector('#memDialogVisibility')?.value || '';
    if (!title) return;

    const saveBtn = dialog.querySelector('#memDialogSaveBtn');
    if (saveBtn) saveBtn.disabled = true;

    const isContainer = inst.context.kind === 'workspace' || inst.context.kind === 'project';
    const selectedPersonaId = (isContainer && vis.startsWith('persona:'))
        ? vis.slice('persona:'.length)
        : null;

    try {
        if (dialogState.mode === 'create') {
            const payload = {
                title,
                summary,
                content,
            };
            if (inst.context.kind === 'persona') {
                payload.personaId = inst.context.personaId;
            } else if (inst.context.kind === 'workspace') {
                payload.workspaceId = inst.context.workspaceId;
                if (selectedPersonaId) payload.personaId = selectedPersonaId;
            } else if (inst.context.kind === 'project') {
                payload.projectId = inst.context.projectId;
                if (selectedPersonaId) payload.personaId = selectedPersonaId;
            }

            const savedLabel = isContainer
                ? t('memories.noteCreatedToast', {}, 'Note created')
                : t('memories.memoryCreatedToast', {}, 'Memory created');
            await trackSave(API.memories.create(payload), { savedLabel });
            closeTopicModalImmediate();
            await inst.reload();
        } else if (dialogState.topic) {
            const topicId = dialogState.topic.id;
            const payload = {
                title,
                summary,
                content,
            };
            if (isContainer) {
                payload.personaId = selectedPersonaId;
            }
            const res = await trackSave(
                API.memories.update(topicId, payload),
                { savedLabel: t('memories.topicSavedToast', {}, 'Changes saved') }
            );
            dialogState.dirtyBaseline = null;
            dialogState.topic = res?.topic || dialogState.topic;
            await loadRevisionsForDialog(topicId);
            dialogState.mode = 'read';
            renderTopicDialog();
            await inst.reload();
        }
    } catch (err) {
        console.error('Failed to save memory topic:', err);
        displayError(err, { action: t('errors.actions.saveMemory', {}, 'save memory') });
    } finally {
        if (saveBtn && saveBtn.isConnected) saveBtn.disabled = false;
    }
}

async function handleRestoreRevision(topicId, revisionId, target = 'snapshot') {
    const inst = dialogState.instance;
    try {
        const res = await trackSave(
            API.memories.restore(topicId, revisionId, target),
            { savedLabel: t('memories.versionRestoredToast', {}, 'Version restored') }
        );
        if (res?.topic) {
            dialogState.topic = res.topic;
            dialogState.revisions = Array.isArray(res.revisions) ? res.revisions : dialogState.revisions;
            dialogState.mode = 'read';
            renderTopicDialog();
        }
        if (inst) await inst.reload();
    } catch (err) {
        console.error('Failed to restore memory revision:', err);
        displayError(err, { action: t('errors.actions.restoreRevision', {}, 'restore version') });
    }
}

async function handleDeleteTopic(topic) {
    const inst = dialogState.instance;
    const isContainer = inst && (inst.context.kind === 'workspace' || inst.context.kind === 'project');
    const ok = await confirmDialog({
        title: isContainer
            ? t('memories.deleteNoteTitle', {}, 'Delete note?')
            : t('memories.deleteMemoryTitle', {}, 'Delete memory?'),
        body: t(
            'memories.deleteTopicBody',
            { title: topic.title },
            `"${topic.title}" will be removed from this library.`
        ),
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    try {
        await trackSave(
            API.memories.delete(topic.id),
            {
                savedLabel: isContainer
                    ? t('memories.noteDeletedToast', {}, 'Note deleted')
                    : t('memories.memoryDeletedToast', {}, 'Memory deleted'),
            }
        );
        if (isTopicModalOpen()) {
            closeTopicModalImmediate();
        }
        if (inst) await inst.reload();
    } catch (err) {
        console.error('Failed to delete memory topic:', err);
        displayError(err, { action: t('errors.actions.deleteMemory', {}, 'delete memory') });
    }
}

// =============================================================================
// COMPACT LEDGER MOUNTING
// =============================================================================

/**
 * Mount (or re-mount) a Memory Library / Container Notes Compact Ledger inside `hostEl`.
 * Preserves the search input DOM node across filter/query refreshes so CJK IME composition
 * is never interrupted while typing.
 *
 * @param {HTMLElement} hostEl
 * @param {{
 *   kind: 'persona' | 'workspace' | 'project',
 *   personaId?: string,
 *   workspaceId?: string,
 *   projectId?: string,
 *   onCountChange?: (counts: { all: number, general: number, shared: number, personal: number }) => void
 * }} context
 */
export function mountMemoryLibrary(hostEl, context) {
    if (!hostEl || !context) return null;

    const contextKey = `${context.kind}:${context.personaId || context.workspaceId || context.projectId || ''}`;
    if (activeInstance && activeInstance.hostEl === hostEl && activeInstance.contextKey === contextKey && hostEl.querySelector('.mem-library-shell')) {
        activeInstance.context = context;
        activeInstance.reload();
        return activeInstance;
    }

    if (activeInstance) {
        clearTimeout(activeInstance.searchTimer);
        activeInstance.searchTimer = null;
        activeInstance.fetchSeq++;
    }

    const controller = {
        hostEl,
        context,
        contextKey,
        filters: {
            q: '',
            tier: 'all',
            author: 'all',
            sort: 'recent',
        },
        topics: [],
        counts: { all: 0, general: 0, shared: 0, personal: 0 },
        indexTokensEstimate: 0,
        hasFormerPersonaTopics: false,
        loading: false,
        tidying: false,
        localTidyBanner: null, // { summaryText, revisionIds, undone, dismissed }
        fetchSeq: 0,
        searchTimer: null,
        buildShell,
        reload,
        renderResults,
        renderStatusBanner,
    };

    activeInstance = controller;

    function isContainer() {
        return controller.context.kind === 'workspace' || controller.context.kind === 'project';
    }

    function authorOptionsHTML() {
        const current = controller.filters.author;
        const opts = [
            { value: 'all', label: t('memories.authorFilterAll', {}, 'Author: Anyone') },
            { value: 'user', label: t('memories.addedByYou', {}, 'Added by you') },
        ];

        if (!isContainer() && controller.context.personaId) {
            const p = state.personas[controller.context.personaId];
            const pName = personaDisplayName(p);
            opts.push({
                value: `persona:${controller.context.personaId}`,
                label: t('memories.addedByPersona', { name: pName }, `Added by ${pName}`),
            });
        } else {
            const personas = Object.values(state.personas)
                .sort((a, b) => personaDisplayName(a, '').localeCompare(personaDisplayName(b, ''), getLocale()));
            for (const p of personas) {
                const pName = personaDisplayName(p);
                opts.push({
                    value: `persona:${p.id}`,
                    label: t('memories.addedByPersona', { name: pName }, `Added by ${pName}`),
                });
            }
            if (controller.hasFormerPersonaTopics || current === 'former') {
                opts.push({
                    value: 'former',
                    label: t('memories.addedByFormer', {}, 'Added by a former persona'),
                });
            }
        }

        return opts.map((o) => `<option value="${escapeHtml(o.value)}" ${current === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
    }

    function sortOptionsHTML() {
        const hasSearch = Boolean(controller.filters.q.trim());
        const current = controller.filters.sort;
        const opts = [];
        if (hasSearch) {
            opts.push({ value: 'relevance', label: t('memories.sortRelevance', {}, 'Sort: Best match') });
        }
        opts.push(
            { value: 'recent', label: t('memories.sortRecent', {}, 'Sort: Recently updated') },
            { value: 'title', label: t('memories.sortTitle', {}, 'Sort: Title') },
            { value: 'author', label: t('memories.sortAuthor', {}, 'Sort: Author') },
        );
        return opts.map((o) => `<option value="${escapeHtml(o.value)}" ${current === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
    }

    function buildShell() {
        const containerMode = isContainer();
        const headingText = controller.context.kind === 'project'
            ? t('memories.projectHeading', {}, 'Project notes')
            : (controller.context.kind === 'workspace'
                ? t('memories.workspaceHeading', {}, 'Workspace notes')
                : t('memories.personaHeading', {}, 'Memory library'));
        const introDesc = containerMode
            ? t(
                'memories.containerIntro',
                {},
                'Shared notes keep every persona working here aligned; personal notes hold role-specific reminders for a single persona.'
            )
            : t(
                'memories.personaIntro',
                {},
                'Only compact titles and 1-line summaries load at chat start; full topic cards open on demand so prompts stay lean and cache-friendly.'
            );
        const newBtnLabel = containerMode
            ? t('memories.newNoteBtn', {}, '+ New note')
            : t('memories.newMemoryBtn', {}, '+ New memory');
        const tidyBtnLabel = controller.tidying
            ? t('memories.tidyingBtn', {}, 'Tidying…')
            : (containerMode
                ? t('memories.tidyNotesBtn', {}, 'Tidy notes')
                : t('memories.tidyBtn', {}, 'Tidy memory'));
        const tidyableCount = containerMode ? (controller.counts.all || 0) : (controller.counts.general || 0);
        const searchPlaceholder = containerMode
            ? t('memories.searchNotesPlaceholder', {}, 'Search notes…')
            : t('memories.searchMemoriesPlaceholder', {}, 'Search memories…');

        hostEl.innerHTML = `
            <div class="mem-library-shell${controller.tidying ? ' is-tidying' : ''}">
                <div class="mem-intro-card">
                    <div class="mem-intro-copy">
                        <div class="mem-intro-title-row">
                            <span class="mem-intro-title">${escapeHtml(headingText)}</span>
                            <span class="mem-footprint-pill" data-mem-footprint title="${escapeHtml(t('memories.footprintTooltip', {}, 'Estimated table-of-contents tokens loaded at chat start'))}"></span>
                        </div>
                        <p class="mem-intro-desc">${escapeHtml(introDesc)}</p>
                    </div>
                    <div class="mem-intro-actions">
                        <button type="button" class="btn btn-secondary btn-pill btn-sm mem-tidy-btn" data-mem-tidy-btn
                                title="${escapeHtml(t('memories.tidyTooltip', {}, 'Consolidate duplicate topics, retire superseded notes, and sharpen 1-line summaries'))}"
                                ${controller.tidying || tidyableCount === 0 ? 'disabled' : ''}>
                            ${SPARKLE_TIDY_SVG}
                            <span class="ui-btn-label" data-mem-tidy-label>${escapeHtml(tidyBtnLabel)}</span>
                        </button>
                        <button type="button" class="btn btn-primary btn-pill btn-sm" data-mem-new-btn>
                            <span class="ui-btn-label">${escapeHtml(newBtnLabel)}</span>
                        </button>
                    </div>
                </div>

                <div class="mem-status-banner" data-mem-status-banner role="status" aria-live="polite" hidden></div>

                <div class="mem-toolbar">
                    <div class="mem-toolbar-top">
                        <div class="mem-search-wrap">
                            ${SEARCH_SVG}
                            <input type="search" class="mem-search-input" data-mem-search
                                   placeholder="${escapeHtml(searchPlaceholder)}"
                                   aria-label="${escapeHtml(searchPlaceholder)}"
                                   value="${escapeHtml(controller.filters.q)}">
                        </div>
                        <select class="mem-toolbar-select" data-mem-author aria-label="${escapeHtml(t('memories.authorFilterAria', {}, 'Filter by author'))}">
                            ${authorOptionsHTML()}
                        </select>
                        <select class="mem-toolbar-select" data-mem-sort aria-label="${escapeHtml(t('memories.sortAria', {}, 'Sort order'))}">
                            ${sortOptionsHTML()}
                        </select>
                    </div>
                    <div class="mem-filter-bar" data-mem-pills></div>
                </div>

                <div class="mem-results-host" data-mem-results></div>
            </div>
        `;

        const searchEl = hostEl.querySelector('[data-mem-search]');
        const authorEl = hostEl.querySelector('[data-mem-author]');
        const sortEl = hostEl.querySelector('[data-mem-sort]');

        let composing = false;
        searchEl?.addEventListener('compositionstart', () => { composing = true; });
        searchEl?.addEventListener('compositionend', () => {
            composing = false;
            triggerSearchChanged(searchEl.value);
        });
        searchEl?.addEventListener('input', () => {
            if (composing) return;
            triggerSearchChanged(searchEl.value);
        });

        function triggerSearchChanged(val) {
            const hadQuery = Boolean(controller.filters.q.trim());
            const hasQuery = Boolean(val.trim());
            controller.filters.q = val;
            if (!hadQuery && hasQuery && controller.filters.sort === 'recent') {
                controller.filters.sort = 'relevance';
            } else if (hadQuery && !hasQuery && controller.filters.sort === 'relevance') {
                controller.filters.sort = 'recent';
            }
            if (sortEl) sortEl.innerHTML = sortOptionsHTML();
            clearTimeout(controller.searchTimer);
            controller.searchTimer = setTimeout(() => {
                controller.reload();
            }, 160);
        }

        authorEl?.addEventListener('change', () => {
            controller.filters.author = authorEl.value;
            controller.reload();
        });

        sortEl?.addEventListener('change', () => {
            controller.filters.sort = sortEl.value;
            controller.reload();
        });

        hostEl.querySelector('[data-mem-new-btn]')?.addEventListener('click', () => {
            openTopicInspector(controller, null, 'create');
        });

        hostEl.querySelector('[data-mem-tidy-btn]')?.addEventListener('click', () => {
            handleTidyClick();
        });
    }

    function syncTidyButtonState() {
        const btn = hostEl.querySelector('[data-mem-tidy-btn]');
        const lbl = hostEl.querySelector('[data-mem-tidy-label]');
        const shell = hostEl.querySelector('.mem-library-shell');
        if (shell) shell.classList.toggle('is-tidying', Boolean(controller.tidying));
        if (lbl) {
            lbl.textContent = controller.tidying
                ? t('memories.tidyingBtn', {}, 'Tidying…')
                : (isContainer()
                    ? t('memories.tidyNotesBtn', {}, 'Tidy notes')
                    : t('memories.tidyBtn', {}, 'Tidy memory'));
        }
        if (btn) {
            const tidyableCount = isContainer() ? (controller.counts.all || 0) : (controller.counts.general || 0);
            btn.disabled = Boolean(controller.tidying || tidyableCount === 0);
        }
    }

    function matchingBgChangesForContext(bg) {
        if (!bg || bg.dismissed || bg.undone || !Array.isArray(bg.changes) || bg.changes.length === 0) return [];
        if (controller.context.kind === 'persona') {
            if (bg.personaId !== controller.context.personaId) return [];
            return bg.changes.filter((c) => c && (c.scope === 'persona' || c.scope === 'workspace_personal' || c.scope === 'project_personal'));
        }
        if (controller.context.kind === 'workspace') {
            if (bg.workspaceId !== controller.context.workspaceId) return [];
            return bg.changes.filter((c) => c && (c.scope === 'workspace' || c.scope === 'workspace_personal'));
        }
        if (controller.context.kind === 'project') {
            if (bg.projectId !== controller.context.projectId) return [];
            return bg.changes.filter((c) => c && (c.scope === 'project' || c.scope === 'project_personal'));
        }
        return [];
    }

    function renderStatusBanner() {
        const bannerEl = hostEl.querySelector('[data-mem-status-banner]');
        if (!bannerEl) return;

        let activeNotice = null;
        if (controller.localTidyBanner && !controller.localTidyBanner.dismissed && !controller.localTidyBanner.undone) {
            activeNotice = { source: 'local', data: controller.localTidyBanner };
        } else {
            const bg = state.ui.lastBackgroundMemoryUpdate;
            const matchedChanges = matchingBgChangesForContext(bg);
            if (matchedChanges.length > 0) {
                const summaryText = matchedChanges.length === 1
                    ? t('memories.bgSavedGenericOne', { title: matchedChanges[0].title || '' }, `Updated in the background: ${matchedChanges[0].title || ''}`)
                    : t('memories.bgSavedGenericMany', { count: formatLocaleNumber(matchedChanges.length) }, `Updated ${formatLocaleNumber(matchedChanges.length)} notes in the background`);
                activeNotice = { source: 'bg', data: bg, summaryText };
            }
        }

        if (!activeNotice) {
            bannerEl.hidden = true;
            bannerEl.replaceChildren();
            return;
        }

        bannerEl.hidden = false;
        const inner = document.createElement('div');
        inner.className = 'mem-status-banner-inner';

        const textSpan = document.createElement('span');
        textSpan.className = 'mem-status-banner-text';
        textSpan.textContent = activeNotice.source === 'local'
            ? activeNotice.data.summaryText
            : activeNotice.summaryText;

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'mem-status-banner-actions';

        const revIds = Array.isArray(activeNotice.data.revisionIds) ? activeNotice.data.revisionIds.filter(Boolean) : [];
        if (revIds.length > 0) {
            const undoBtn = document.createElement('button');
            undoBtn.type = 'button';
            undoBtn.className = 'btn btn-secondary btn-pill btn-sm';
            undoBtn.textContent = t('memory.toast.undoBtn', {}, 'Undo');
            undoBtn.addEventListener('click', async () => {
                undoBtn.disabled = true;
                try {
                    for (const revId of [...revIds].reverse()) {
                        await API.memories.undoRevision(revId);
                    }
                    activeNotice.data.undone = true;
                    renderStatusBanner();
                    if (activeNotice.source === 'bg' && typeof bgNoticeMutatedHook === 'function') {
                        await bgNoticeMutatedHook(activeNotice.data, 'undo');
                    }
                    await controller.reload();
                    showToast(t('memory.toast.undone', {}, 'Change undone'));
                } catch (err) {
                    undoBtn.disabled = false;
                    displayError(err, { action: t('errors.actions.undoMemory', {}, 'undo memory change') });
                }
            });
            actionsDiv.appendChild(undoBtn);
        }

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'mem-status-banner-close';
        dismissBtn.setAttribute('aria-label', t('memories.bgDismissAria', {}, 'Dismiss memory update notice'));
        dismissBtn.textContent = '×';
        dismissBtn.addEventListener('click', () => {
            activeNotice.data.dismissed = true;
            renderStatusBanner();
            if (activeNotice.source === 'bg' && typeof bgNoticeMutatedHook === 'function') {
                bgNoticeMutatedHook(activeNotice.data, 'dismiss');
            }
        });
        actionsDiv.appendChild(dismissBtn);

        inner.append(textSpan, actionsDiv);
        bannerEl.replaceChildren(inner);
    }

    async function handleTidyClick() {
        if (controller.tidying) return;
        controller.tidying = true;
        syncTidyButtonState();

        const payload = { kind: controller.context.kind };
        if (controller.context.kind === 'persona') payload.personaId = controller.context.personaId;
        else if (controller.context.kind === 'workspace') payload.workspaceId = controller.context.workspaceId;
        else if (controller.context.kind === 'project') payload.projectId = controller.context.projectId;

        try {
            const res = await API.memories.tidy(payload);
            controller.tidying = false;
            syncTidyButtonState();

            if (!res || res.status === 'noop' || !Array.isArray(res.changes) || res.changes.length === 0) {
                showToast(t('memories.tidyAlreadyCleanToast', {}, 'Already tidy — no duplicate or stale topics needed changes.'));
                return;
            }

            controller.localTidyBanner = {
                summaryText: t(
                    'memories.tidyResultSummary',
                    {
                        updated: formatLocaleNumber(res.updatedCount || 0),
                        deleted: formatLocaleNumber(res.deletedCount || 0),
                    },
                    `Tidied: ${formatLocaleNumber(res.updatedCount || 0)} updated, ${formatLocaleNumber(res.deletedCount || 0)} retired`
                ),
                revisionIds: Array.isArray(res.revisionIds) ? res.revisionIds : [],
                undone: false,
                dismissed: false,
            };
            await controller.reload();
        } catch (err) {
            controller.tidying = false;
            syncTidyButtonState();
            displayError(err, { action: t('errors.actions.tidyMemories', {}, 'tidy memories') });
        }
    }

    function renderFilterPills() {
        const pillsHost = hostEl.querySelector('[data-mem-pills]');
        const footprintEl = hostEl.querySelector('[data-mem-footprint]');
        const authorEl = hostEl.querySelector('[data-mem-author]');
        if (footprintEl) {
            footprintEl.textContent = t(
                'memories.footprintPill',
                { tokens: formatLocaleNumber(controller.indexTokensEstimate || 0) },
                `~${formatLocaleNumber(controller.indexTokensEstimate || 0)} tok in index`
            );
        }
        if (authorEl) {
            authorEl.innerHTML = authorOptionsHTML();
        }
        if (!pillsHost) return;

        const c = controller.counts;
        const activeTier = controller.filters.tier;
        const pills = isContainer()
            ? [
                { id: 'all', label: t('memories.filterAll', { count: formatLocaleNumber(c.all) }, `All (${formatLocaleNumber(c.all)})`) },
                { id: 'shared', label: t('memories.filterShared', { count: formatLocaleNumber(c.shared) }, `Shared (${formatLocaleNumber(c.shared)})`) },
                { id: 'personal', label: t('memories.filterPersonal', { count: formatLocaleNumber(c.personal) }, `Personal (${formatLocaleNumber(c.personal)})`) },
            ]
            : [
                { id: 'all', label: t('memories.filterAll', { count: formatLocaleNumber(c.all) }, `All (${formatLocaleNumber(c.all)})`) },
                { id: 'general', label: t('memories.filterGeneral', { count: formatLocaleNumber(c.general) }, `General (${formatLocaleNumber(c.general)})`) },
                { id: 'personal', label: t('memories.filterContainerPersonal', { count: formatLocaleNumber(c.personal) }, `In workspaces & projects (${formatLocaleNumber(c.personal)})`) },
            ];

        const shownCount = controller.topics.length;
        const countSummary = tp('memories.topicCountSummary', shownCount, { count: formatLocaleNumber(shownCount) }, {
            one: '{count} topic',
            other: '{count} topics',
        });

        pillsHost.innerHTML = `
            <div class="mem-pill-group">
                ${pills.map((p) => `
                    <button type="button" class="mem-filter-pill${activeTier === p.id ? ' active' : ''}" data-tier-pill="${escapeHtml(p.id)}" aria-pressed="${activeTier === p.id ? 'true' : 'false'}">
                        ${escapeHtml(p.label)}
                    </button>`).join('')}
            </div>
            <span class="mem-count-label">${escapeHtml(countSummary)}</span>
        `;

        pillsHost.querySelectorAll('[data-tier-pill]').forEach((btn) => {
            btn.addEventListener('click', () => {
                controller.filters.tier = btn.dataset.tierPill;
                controller.reload();
            });
        });
    }

    function renderResults() {
        renderFilterPills();
        syncTidyButtonState();
        renderStatusBanner();
        const resultsHost = hostEl.querySelector('[data-mem-results]');
        if (!resultsHost) return;

        if (controller.loading && controller.topics.length === 0) {
            resultsHost.innerHTML = `<p class="empty-state small">${escapeHtml(t('common.loading', {}, 'Loading…'))}</p>`;
            return;
        }

        const hasFilters = Boolean(
            controller.filters.q.trim()
            || controller.filters.tier !== 'all'
            || controller.filters.author !== 'all'
        );

        if (controller.topics.length === 0) {
            const emptyMsg = hasFilters
                ? t('memories.emptyFiltered', {}, 'No matching topics found.')
                : (isContainer()
                    ? t('memories.emptyContainerNotes', {}, 'No notes yet. Add shared conventions or personal reminders for personas working here.')
                    : t('memories.emptyPersonaMemories', {}, 'No memories yet. Add enduring facts or preferences for this persona to remember across chats.'));
            resultsHost.innerHTML = `<div class="mem-empty-card"><p class="empty-state small">${escapeHtml(emptyMsg)}</p></div>`;
            return;
        }

        const containerMode = isContainer();
        const rowsHTML = controller.topics.map((topic) => {
            const authorInfo = resolveTopicAuthorLabels(topic);

            // SHORT fixed-vocabulary Scope pill ONLY — never includes arbitrary Workspace/Project/Persona names!
            let scopeBadgeHTML = '';
            let inlineCrumbHTML = '';

            if (!containerMode) {
                if (topic.tier === 'personal') {
                    const cInfo = resolveContainerLabel(topic);
                    const shortKind = cInfo?.kind === 'project'
                        ? t('memories.scopeProject', {}, 'Project')
                        : t('memories.scopeWorkspace', {}, 'Workspace');
                    const fullPath = cInfo ? cInfo.fullPath : shortKind;
                    scopeBadgeHTML = `<span class="mem-badge mem-badge-personal" title="${escapeHtml(fullPath)}">${escapeHtml(shortKind)}</span>`;
                    if (cInfo) {
                        inlineCrumbHTML = `<span class="mem-ledger-crumb" title="${escapeHtml(fullPath)}">${FOLDER_MINI_SVG}<span class="mem-crumb-text">${escapeHtml(cInfo.shortName)}</span></span>`;
                    }
                } else {
                    scopeBadgeHTML = `<span class="mem-badge mem-badge-general">${escapeHtml(t('memories.scopeGeneral', {}, 'General'))}</span>`;
                }
            } else if (topic.tier === 'shared') {
                scopeBadgeHTML = `<span class="mem-badge mem-badge-shared">${escapeHtml(t('memories.scopeShared', {}, 'Shared'))}</span>`;
            } else {
                const ownerName = resolvePersonaName(topic.personaId, topic.personaName);
                const fullPersonalTitle = ownerName
                    ? t('memories.visibilityPersonalFor', { name: ownerName }, `Personal note for ${ownerName}`)
                    : t('memories.scopePersonal', {}, 'Personal');
                scopeBadgeHTML = `<span class="mem-badge mem-badge-personal" title="${escapeHtml(fullPersonalTitle)}">${escapeHtml(t('memories.scopePersonal', {}, 'Personal'))}</span>`;
                if (ownerName) {
                    const forText = t('memories.forPersonaCrumb', { name: ownerName }, `For ${ownerName}`);
                    inlineCrumbHTML = `<span class="mem-ledger-crumb" title="${escapeHtml(fullPersonalTitle)}"><span class="mem-crumb-text">${escapeHtml(forText)}</span></span>`;
                }
            }

            const authorBadgeHTML = `<span class="mem-badge ${authorInfo.isUser ? 'mem-badge-author-user' : 'mem-badge-author-persona'}" title="${escapeHtml(authorInfo.fullLabel)}">${escapeHtml(authorInfo.shortLabel)}</span>`;
            const summaryLine = topic.summary || topic.title;

            return `
                <button type="button" class="mem-ledger-row" data-open-topic="${escapeHtml(topic.id)}">
                    <div class="mem-col-main">
                        <div class="mem-ledger-title-row">
                            <span class="mem-ledger-title">${escapeHtml(topic.title)}</span>
                            ${inlineCrumbHTML}
                        </div>
                        <div class="mem-ledger-summary">${escapeHtml(summaryLine)}</div>
                    </div>
                    <div class="mem-col-scope">${scopeBadgeHTML}</div>
                    <div class="mem-col-author">${authorBadgeHTML}</div>
                    <div class="mem-col-updated">${escapeHtml(formatTimeAgo(topic.updatedAt))}</div>
                </button>
            `;
        }).join('');

        resultsHost.innerHTML = `
            <div class="mem-ledger-card">
                <div class="mem-ledger-head" aria-hidden="true">
                    <span>${escapeHtml(t('memories.colTopic', {}, 'Topic & index summary'))}</span>
                    <span>${escapeHtml(t('memories.colScope', {}, 'Scope'))}</span>
                    <span>${escapeHtml(t('memories.colAuthor', {}, 'Author'))}</span>
                    <span class="mem-col-updated-head">${escapeHtml(t('memories.colUpdated', {}, 'Updated'))}</span>
                </div>
                <div class="mem-ledger-body">${rowsHTML}</div>
            </div>
        `;

        resultsHost.querySelectorAll('[data-open-topic]').forEach((rowBtn) => {
            rowBtn.addEventListener('click', () => {
                const found = controller.topics.find((item) => item.id === rowBtn.dataset.openTopic);
                if (found) openTopicInspector(controller, found, 'read');
            });
        });
    }

    async function reload() {
        const seq = ++controller.fetchSeq;
        controller.loading = true;
        if (controller.topics.length === 0) {
            renderResults();
        }

        const params = {
            tier: controller.filters.tier,
            author: controller.filters.author,
            sort: controller.filters.sort,
        };
        if (controller.filters.q.trim()) {
            params.q = controller.filters.q.trim();
        }
        if (controller.context.kind === 'persona') {
            params.personaId = controller.context.personaId;
        } else if (controller.context.kind === 'workspace') {
            params.workspaceId = controller.context.workspaceId;
        } else if (controller.context.kind === 'project') {
            params.projectId = controller.context.projectId;
        }

        try {
            const res = await API.memories.list(params);
            if (activeInstance !== controller || seq !== controller.fetchSeq || !hostEl.isConnected) return;
            controller.topics = Array.isArray(res?.topics) ? res.topics : [];
            if (res?.meta?.counts) {
                controller.counts = { ...controller.counts, ...res.meta.counts };
            } else {
                controller.counts.all = controller.topics.length;
            }
            controller.indexTokensEstimate = Number(res?.meta?.indexTokensEstimate || 0);
            if (controller.topics.some((item) => item.updatedByType === 'persona' && !item.updatedByPersonaId)) {
                controller.hasFormerPersonaTopics = true;
            }
            controller.loading = false;
            renderResults();
            if (typeof controller.context.onCountChange === 'function') {
                controller.context.onCountChange(controller.counts);
            }
        } catch (err) {
            if (activeInstance !== controller || seq !== controller.fetchSeq) return;
            controller.loading = false;
            console.error('Failed to load memory topics:', err);
            displayError(err, { action: t('errors.actions.loadMemories', {}, 'load memories') });
            renderResults();
        }
    }

    buildShell();
    reload();
    return controller;
}

/** Re-translate any mounted Memory Library shell and open Topic Inspector modal after a live locale switch. */
export function refreshMemoryLibraryLocale() {
    if (activeInstance && activeInstance.hostEl && activeInstance.hostEl.isConnected) {
        activeInstance.buildShell();
        activeInstance.renderResults();
    }
    if (isTopicModalOpen()) {
        renderTopicDialog();
    }
}

/** Notify any currently mounted Memory Library to refresh after background Aux extraction / undo (`MEM-04`). */
export function notifyMemoryLibraryBackgroundUpdate() {
    if (activeInstance && activeInstance.hostEl && activeInstance.hostEl.isConnected) {
        activeInstance.reload();
    }
}

/** Register a hook invoked when a background notice is undone or dismissed inside the Memory Library. */
export function setMemoryLibraryBgNoticeHook(fn) {
    bgNoticeMutatedHook = typeof fn === 'function' ? fn : null;
}
