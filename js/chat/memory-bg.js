/**
 * Post-Chat Aux Memory Extraction Scheduler & Quiet Background-Update Banner
 * (`MEM-04`, docs/design/MEMORY_SYSTEM_DESIGN.md D3).
 *
 * Leaf-import discipline: imports only state, dom, api-client, shell, toast,
 * errors, persona-helpers, i18n, and memory-library so `active-conversation.js`,
 * `send.js`, and `main.js` can call it without creating module cycles.
 */

import { state, getActiveConversation, getActivePersona } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { navigate } from '../shell.js';
import { personaDisplayName } from '../persona-helpers.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { t, formatLocaleNumber } from '../i18n.js';
import { notifyMemoryLibraryBackgroundUpdate, setMemoryLibraryBgNoticeHook } from '../views/memory-library.js';
import { loadUsage } from '../views/usage-panel.js';
import { updateStatusBar } from '../status-bar.js';

const IDLE_EXTRACT_DELAY_MS = 35_000;
const VALID_WRITE_MODES = ['hybrid', 'main_only', 'readonly'];

/** Pending idle timer handles keyed by `conversationId`. */
const pendingTimers = new Map();
/** Conversations currently running an extraction request client-side. */
const inFlightClientIds = new Set();

let openPersonaMemoriesHandler = null;
let lifecycleWired = false;

const NOTEBOOK_MINI_SVG = '<svg class="mem-bg-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>';

function isConvoMemoryOn(convo) {
    if (!convo) return false;
    if (convo.memoryEnabled === true) return true;
    if (convo.memoryEnabled === false) return false;
    if (convo.personaId && state.personas[convo.personaId]) {
        return state.personas[convo.personaId]?.modelConfig?.memoryEnabled !== false;
    }
    return Boolean(convo.personaId || convo.workspaceId || convo.projectId);
}

function resolveConvoWriteMode(convo) {
    const persona = convo?.personaId ? state.personas[convo.personaId] : null;
    const pMode = persona?.modelConfig?.memoryWriteMode;
    if (typeof pMode === 'string' && VALID_WRITE_MODES.includes(pMode)) return pMode;
    const sMode = state.settings?.memoryWriteMode;
    return (typeof sMode === 'string' && VALID_WRITE_MODES.includes(sMode)) ? sMode : 'hybrid';
}

function canRunPostChatExtraction(convoId) {
    if (!convoId) return false;
    const convo = state.conversations[convoId];
    if (!convo || convo.isPrivate) return false;
    if (!isConvoMemoryOn(convo)) return false;
    if (resolveConvoWriteMode(convo) !== 'hybrid') return false;
    const aux = state.settings?.auxModel;
    if (!aux || !aux.provider || !aux.model) return false;
    return Boolean(state.apiKeyStatus?.[aux.provider]?.hasKey);
}

async function refreshAffectedOwnerCounts({ personaId, workspaceId, projectId } = {}) {
    try {
        const tasks = [];
        if (personaId && state.personas[personaId]) {
            tasks.push(
                API.personas.get(personaId).then((fresh) => {
                    if (fresh && state.personas[personaId]) {
                        state.personas[personaId].memoryCount = Number(fresh.memoryCount || 0);
                        const tabCount = document.getElementById('personaMemoriesTabCount');
                        const active = getActivePersona();
                        if (tabCount && active && active.id === personaId) {
                            tabCount.textContent = formatLocaleNumber(state.personas[personaId].memoryCount);
                        }
                    }
                }).catch(() => {})
            );
        }
        if (workspaceId) {
            tasks.push(
                API.workspaces.list().then((wsList) => {
                    for (const w of (wsList || [])) {
                        if (state.workspaces[w.id]) state.workspaces[w.id].noteCount = Number(w.noteCount || 0);
                    }
                }).catch(() => {})
            );
        }
        if (projectId) {
            tasks.push(
                API.projects.list().then((pList) => {
                    for (const p of (pList || [])) {
                        if (state.projects[p.id]) state.projects[p.id].noteCount = Number(p.noteCount || 0);
                    }
                }).catch(() => {})
            );
        }
        await Promise.all(tasks);
    } catch {
        // Non-fatal UI count sync
    }
}

/**
 * Build localized 1-line summary text for a background update record.
 */
export function formatBackgroundMemoryNoticeText(update) {
    if (!update) return '';
    const changes = Array.isArray(update.changes) ? update.changes : [];
    const autoTidiedCount = Number(update.autoTidy?.changes?.length || 0);
    const persona = update.personaId ? state.personas[update.personaId] : null;
    const authorName = persona ? personaDisplayName(persona) : '';

    let base = '';
    if (changes.length === 1) {
        const title = changes[0].title || '';
        base = authorName
            ? t('memories.bgSavedOne', { author: authorName, title }, `${authorName} noted in the background: ${title}`)
            : t('memories.bgSavedGenericOne', { title }, `Updated in the background: ${title}`);
    } else {
        const countStr = formatLocaleNumber(changes.length);
        base = authorName
            ? t('memories.bgSavedMany', { author: authorName, count: countStr }, `${authorName} updated ${countStr} memories in the background`)
            : t('memories.bgSavedGenericMany', { count: countStr }, `Updated ${countStr} notes in the background`);
    }

    if (autoTidiedCount > 0) {
        base += t(
            'memories.bgAutoTidiedSuffix',
            { count: formatLocaleNumber(autoTidiedCount) },
            ` (and auto-tidied ${formatLocaleNumber(autoTidiedCount)})`
        );
    }
    return base;
}

/**
 * Undo an array of memory revision IDs in reverse chronological order.
 */
export async function undoMemoryRevisionBatch(revisionIds = []) {
    const ids = (Array.isArray(revisionIds) ? revisionIds : []).filter(Boolean);
    if (ids.length === 0) return false;
    for (const revId of [...ids].reverse()) {
        await API.memories.undoRevision(revId);
    }
    return true;
}

/**
 * Render (or hide) the quiet `#memoryBgBanner` strip above the chat composer.
 */
export function renderComposerMemoryBgBanner() {
    const bar = elements.memoryBgBanner;
    if (!bar) return;

    const update = state.ui.lastBackgroundMemoryUpdate;
    if (!update || update.dismissed || update.undone || !Array.isArray(update.changes) || update.changes.length === 0) {
        bar.hidden = true;
        bar.replaceChildren();
        return;
    }

    bar.hidden = false;
    const wrap = document.createElement('div');
    wrap.className = 'memory-bg-inner';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'memory-bg-icon-wrap';
    iconWrap.innerHTML = NOTEBOOK_MINI_SVG;

    const textEl = document.createElement('span');
    textEl.className = 'memory-bg-text';
    const summary = formatBackgroundMemoryNoticeText(update);
    textEl.textContent = summary;
    textEl.title = summary;

    const actions = document.createElement('div');
    actions.className = 'memory-bg-actions';

    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'memory-save-btn';
    viewBtn.textContent = t('memories.bgViewBtn', {}, 'View');
    viewBtn.addEventListener('click', () => {
        const firstScope = update.changes[0]?.scope || '';
        if ((firstScope === 'project' || firstScope === 'project_personal') && update.projectId && state.projects[update.projectId]) {
            state.ui.containerTabs?.set(`project:${update.projectId}`, 'notes');
            navigate({ type: 'project', id: update.projectId });
        } else if ((firstScope === 'workspace' || firstScope === 'workspace_personal') && update.workspaceId && state.workspaces[update.workspaceId]) {
            state.ui.containerTabs?.set(`workspace:${update.workspaceId}`, 'notes');
            navigate({ type: 'workspace', id: update.workspaceId });
        } else if (update.personaId && state.personas[update.personaId] && typeof openPersonaMemoriesHandler === 'function') {
            openPersonaMemoriesHandler(update.personaId);
        }
    });
    actions.appendChild(viewBtn);

    if (Array.isArray(update.revisionIds) && update.revisionIds.length > 0) {
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'memory-save-btn';
        undoBtn.textContent = t('memory.toast.undoBtn', {}, 'Undo');
        undoBtn.addEventListener('click', async () => {
            undoBtn.disabled = true;
            try {
                await undoMemoryRevisionBatch(update.revisionIds);
                update.undone = true;
                await refreshAffectedOwnerCounts(update);
                renderComposerMemoryBgBanner();
                notifyMemoryLibraryBackgroundUpdate();
                showToast(t('memory.toast.undone', {}, 'Change undone'));
            } catch (err) {
                undoBtn.disabled = false;
                displayError(err, { action: t('errors.actions.undoMemory', {}, 'undo memory change') });
            }
        });
        actions.appendChild(undoBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'memory-bg-close';
    closeBtn.setAttribute('aria-label', t('memories.bgDismissAria', {}, 'Dismiss memory update notice'));
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
        update.dismissed = true;
        renderComposerMemoryBgBanner();
        notifyMemoryLibraryBackgroundUpdate();
    });
    actions.appendChild(closeBtn);

    wrap.append(iconWrap, textEl, actions);
    bar.replaceChildren(wrap);
}

async function executeBackgroundExtraction(convoId) {
    pendingTimers.delete(convoId);
    if (!canRunPostChatExtraction(convoId) || inFlightClientIds.has(convoId)) return;
    // Never extract mid-stream on the same conversation.
    if (state.streamingConversationId === convoId) return;

    inFlightClientIds.add(convoId);
    try {
        const res = await API.conversations.extractMemories(convoId);
        if (!res || res.status !== 'ok') return;
        if (state.activeConversationId === convoId) {
            loadUsage(convoId).then((cur) => {
                if (cur) updateStatusBar();
            }).catch(() => {});
        }
        const changes = Array.isArray(res.changes) ? res.changes : [];
        const tidyChanges = Array.isArray(res.autoTidy?.changes) ? res.autoTidy.changes : [];
        if (changes.length === 0 && tidyChanges.length === 0) return;

        const convo = state.conversations[convoId] || {};
        state.ui.lastBackgroundMemoryUpdate = {
            id: `${convoId}:${Date.now()}`,
            timestamp: Date.now(),
            convoId,
            personaId: convo.personaId || null,
            workspaceId: convo.workspaceId || null,
            projectId: convo.projectId || null,
            changes: changes.length > 0 ? changes : tidyChanges,
            revisionIds: Array.isArray(res.revisionIds) ? res.revisionIds : [],
            autoTidy: res.autoTidy || null,
            undone: false,
            dismissed: false,
        };
        await refreshAffectedOwnerCounts(state.ui.lastBackgroundMemoryUpdate);
        renderComposerMemoryBgBanner();
        notifyMemoryLibraryBackgroundUpdate();
    } catch (err) {
        console.warn('Background memory extraction skipped/failed:', err?.message || err);
    } finally {
        inFlightClientIds.delete(convoId);
    }
}

/**
 * Schedule a debounced post-chat Aux extraction after a finished reply.
 */
export function schedulePostChatMemoryExtraction(convoId) {
    if (!canRunPostChatExtraction(convoId)) return;
    const prev = pendingTimers.get(convoId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
        executeBackgroundExtraction(convoId);
    }, IDLE_EXTRACT_DELAY_MS);
    pendingTimers.set(convoId, timer);
}

/**
 * Reset the idle timer while the user is actively typing a follow-up in `convoId`
 * (or cancel it when a new turn starts streaming).
 */
export function deferOrCancelPostChatExtraction(convoId, { cancelOnly = false } = {}) {
    if (!convoId || !pendingTimers.has(convoId)) return;
    clearTimeout(pendingTimers.get(convoId));
    pendingTimers.delete(convoId);
    if (!cancelOnly) {
        schedulePostChatMemoryExtraction(convoId);
    }
}

/**
 * Immediately flush any pending post-chat extraction (e.g. when leaving a chat or hiding the tab).
 */
export function flushPendingMemoryExtractions({ onlyConvoId = null } = {}) {
    for (const [convoId, timer] of [...pendingTimers.entries()]) {
        if (onlyConvoId && convoId !== onlyConvoId) continue;
        clearTimeout(timer);
        pendingTimers.delete(convoId);
        executeBackgroundExtraction(convoId);
    }
}

/**
 * Wire tab-hide lifecycle and persona-memories opener callback once at boot.
 */
export function initMemoryBackground({ onOpenPersonaMemories } = {}) {
    if (typeof onOpenPersonaMemories === 'function') {
        openPersonaMemoriesHandler = onOpenPersonaMemories;
    }
    setMemoryLibraryBgNoticeHook(async (bgData, action) => {
        if (action === 'undo') {
            await refreshAffectedOwnerCounts(bgData);
        }
        renderComposerMemoryBgBanner();
    });
    if (!lifecycleWired && typeof document !== 'undefined') {
        lifecycleWired = true;
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                flushPendingMemoryExtractions();
            }
        });
    }
    renderComposerMemoryBgBanner();
}
