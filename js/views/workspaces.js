/**
 * The Workspaces view (R-04b, moved verbatim from main.js).
 *
 * The workspaces/projects lists, their row menus and create/edit/delete flows,
 * the breadcrumb, and the inline container pages — including each container's
 * file list with uploads, deletes and the per-file context toggle.
 */

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { navigate, renderMainView, renderShell, mobileMenuButtonHTML, registerShell } from '../shell.js';
import {
    escapeHtml, formatFileSize, formatTimeAgo, getFileTypeLabel,
} from '../util/format.js';
import { positionPopover, attachPopoverOutsideClose } from '../components/menus.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { confirmDialog, promptName } from '../components/dialogs.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';
import { sectionHeadHTML, sectionBodyHTML, wireSectionToggles } from '../components/collapsible.js';
import {
    switchConversation, createConversation, showConversationMenu,
    conversationActivityAt,
} from './chats.js';
import { UiPrefs } from '../ui-prefs.js';
import { FilePanel } from '../file-panel/index.js';
import { mountMemoryLibrary } from './memory-library.js';
import { syncVisibleLockedAccessCards } from '../chat/thread.js';
import { t, tp, formatLocaleNumber, renderInlineTemplate } from '../i18n.js';

const byUpdatedDesc = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
// Chats sort on real activity instead — a rename must not move a chat (see
// conversationActivityAt).
const byActivityDesc = (a, b) => conversationActivityAt(b) - conversationActivityAt(a);

/** Debounce + pending payload for inline container Name/Instructions auto-save. */
let containerSaveTimeout = null;
const savingCounts = new Map(); // `${kind}:${id}` -> queued + in-flight save count
const savingQueues = new Map(); // `${kind}:${id}` -> Promise chain serializing writes per container
const rollbackSnapshots = new Map(); // `${kind}:${id}` -> { name, instructions } of last confirmed state
let pendingContainerSave = null; // { kind, id, name, instructions }

function bindRowActivate(el, handler) {
    el.addEventListener('click', handler);
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handler();
        }
    });
}

const LOCK_CLOSED_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';
const LOCK_OPEN_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path></svg>';
const PRIVATE_ROW_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';

function lockBadgeHTML(locked) {
    if (!locked) return '';
    const tip = escapeHtml(t('workspaces.lockedTitle', {}, 'Locked — outside personas must ask your permission to inspect'));
    return `<span class="container-lock-indicator" title="${tip}" aria-label="${escapeHtml(t('workspaces.lockedBadge', {}, 'Locked'))}">${LOCK_CLOSED_SVG}</span>`;
}

/**
 * Toggle `isLocked` on a Workspace or Project (MEM-01, MEMORY_SYSTEM_DESIGN.md D6).
 * Flushes any pending Name/Instructions edit first so debounced text isn't lost.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 */
export async function toggleContainerLock(kind, id) {
    const isWs = kind === 'workspace';
    const store = isWs ? state.workspaces : state.projects;
    const entity = store[id];
    if (!entity) return;

    await flushContainerSave();
    const current = store[id];
    if (!current) return;

    const prevLocked = Boolean(current.isLocked);
    const nextLocked = !prevLocked;
    current.isLocked = nextLocked;

    const syncOpenPageLockBtn = () => {
        const page = elements.messagesContainer?.querySelector('.container-page');
        if (page && page.dataset.kind === kind && page.dataset.id === id) {
            const btn = page.querySelector('#cpLockBtn');
            if (btn) {
                btn.classList.toggle('is-locked', nextLocked);
                btn.setAttribute('aria-pressed', String(nextLocked));
                btn.innerHTML = `${nextLocked ? LOCK_CLOSED_SVG : LOCK_OPEN_SVG}<span>${escapeHtml(nextLocked ? t('workspaces.lockedBadge', {}, 'Locked') : t('workspaces.lockBtn', {}, 'Lock'))}</span>`;
                btn.title = nextLocked
                    ? t('workspaces.unlockBtnTitle', {}, 'Locked — click to unlock for outside personas')
                    : t('workspaces.lockBtnTitle', {}, 'Lock so outside personas must ask permission before inspecting');
            }
            if (isWs) {
                refreshContainerProjects(id);
            }
        } else {
            renderMainView();
        }
        renderShell();
    };

    syncOpenPageLockBtn();

    try {
        const api = isWs ? API.workspaces : API.projects;
        const savedLabel = nextLocked
            ? (isWs ? t('workspaces.workspaceLockedToast', {}, 'Workspace locked') : t('workspaces.projectLockedToast', {}, 'Project locked'))
            : (isWs ? t('workspaces.workspaceUnlockedToast', {}, 'Workspace unlocked') : t('workspaces.projectUnlockedToast', {}, 'Project unlocked'));
        const updated = await trackSave(api.update(id, { isLocked: nextLocked }), { savedLabel });
        if (store[id]) {
            store[id].isLocked = Boolean(updated?.isLocked ?? nextLocked);
        }
        // Mirror server-side grant revocation across all local conversations (`MEM-06` M2).
        for (const c of Object.values(state.conversations || {})) {
            const bucket = isWs ? c?.lockedContainerGrants?.workspaces : c?.lockedContainerGrants?.projects;
            if (bucket && Object.prototype.hasOwnProperty.call(bucket, id)) {
                delete bucket[id];
            }
        }
        syncVisibleLockedAccessCards();
        syncOpenPageLockBtn();
    } catch (err) {
        if (store[id]) {
            store[id].isLocked = prevLocked;
        }
        syncOpenPageLockBtn();
        console.error(`Failed to toggle lock on ${kind} ${id}:`, err);
        displayError(err, { action: t('errors.actions.saveChanges', {}, 'save changes') });
    }
}

function workspaceRowHTML(w) {
    const pc = w.projectCount || 0;
    const fc = w.fileCount || 0;
    const projectsText = tp('workspaces.projectCount', pc, {}, { one: '{count} project', other: '{count} projects' });
    const filesText = tp('workspaces.fileCount', fc, {}, { one: '{count} file', other: '{count} files' });
    const meta = t('workspaces.rowMeta', { projects: projectsText, files: filesText }, `${projectsText} · ${filesText}`);
    const optionsTitle = t('workspaces.workspaceOptions', {}, 'Workspace options');
    return `
        <div class="project-item" data-workspace-id="${w.id}">
            <div class="project-info ws-info" data-workspace-id="${w.id}" role="button" tabindex="0">
                <span class="project-name">${lockBadgeHTML(w.isLocked)}${escapeHtml(w.name || t('rail.untitledWorkspace', {}, 'Untitled workspace'))}</span>
                <span class="project-meta">${escapeHtml(meta)}</span>
            </div>
            <button type="button" class="project-menu-btn ws-menu-btn" data-workspace-id="${w.id}" title="${escapeHtml(optionsTitle)}" aria-label="${escapeHtml(optionsTitle)}">⋯</button>
        </div>
    `;
}

function projectRowHTML(p) {
    const count = p.fileCount || 0;
    const meta = tp('workspaces.fileCount', count, {}, { one: '{count} file', other: '{count} files' });
    const optionsTitle = t('workspaces.projectOptions', {}, 'Project options');
    const wsLocked = Boolean(p.workspaceId && state.workspaces[p.workspaceId]?.isLocked);
    return `
        <div class="project-item" data-project-id="${p.id}">
            <div class="project-info" data-project-id="${p.id}" role="button" tabindex="0">
                <span class="project-name">${lockBadgeHTML(p.isLocked || wsLocked)}${escapeHtml(p.name || t('rail.untitledProject', {}, 'Untitled project'))}</span>
                <span class="project-meta">${escapeHtml(meta)}</span>
            </div>
            <button type="button" class="project-menu-btn" data-project-id="${p.id}" title="${escapeHtml(optionsTitle)}" aria-label="${escapeHtml(optionsTitle)}">⋯</button>
        </div>
    `;
}

/**
 * Show the context menu for a project (Edit / Delete).
 * @param {HTMLElement} anchorEl
 * @param {string} projectId
 */
function showProjectMenu(anchorEl, projectId) {
    const existingMenu = document.querySelector('.context-menu');
    if (existingMenu) existingMenu.remove();

    const proj = state.projects[projectId];
    const isLocked = Boolean(proj?.isLocked);
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = `
        <button class="context-menu-item" data-action="edit">${escapeHtml(t('common.edit', {}, 'Edit'))}</button>
        <button class="context-menu-item" data-action="lock">${escapeHtml(isLocked ? t('workspaces.menuUnlockProject', {}, 'Unlock project') : t('workspaces.menuLockProject', {}, 'Lock project'))}</button>
        <button class="context-menu-item danger" data-action="delete">${escapeHtml(t('common.delete', {}, 'Delete'))}</button>
    `;

    // Same shared placement as every other menu — see showConversationMenu for
    // why the hand-rolled version clipped.
    positionPopover(menu, anchorEl, 'right');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            const action = item.dataset.action;
            menu.remove();
            if (action === 'edit') {
                editProject(projectId);
            } else if (action === 'lock') {
                toggleContainerLock('project', projectId);
            } else if (action === 'delete') {
                deleteProjectPrompt(projectId);
            }
        });
    });

    attachPopoverOutsideClose(menu, anchorEl);
}

/**
 * Create a new project (name-only step) nested under the given workspace, then
 * open its inline page so the user can fill in instructions/files.
 * @param {string} workspaceId - The owning workspace (defaults to the active one)
 */
async function startNewProjectIn(workspaceId) {
    const wsId = workspaceId || state.activeWorkspaceId || null;
    const name = await promptName({
        title: t('workspaces.newProjectTitle', {}, 'New project'),
        label: t('workspaces.projectNameLabel', {}, 'Project name'),
        placeholder: t('workspaces.projectPlaceholder', {}, 'e.g., Autumn Issue'),
    });
    if (!name) return;

    let created;
    try {
        created = await API.projects.create({ name, workspaceId: wsId || undefined });
    } catch (err) {
        console.error('Failed to create project:', err);
        displayError(err, { action: t('errors.actions.createProject', {}, 'create project') });
        return;
    }
    state.projects[created.id] = {
        id: created.id,
        workspaceId: created.workspaceId || null,
        name: created.name,
        instructions: created.instructions || '',
        isLocked: Boolean(created.isLocked),
        fileCount: created.fileCount || 0,
        noteCount: created.noteCount || 0,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
    };
    if (created.workspaceId && state.workspaces[created.workspaceId]) {
        state.workspaces[created.workspaceId].projectCount = (state.workspaces[created.workspaceId].projectCount || 0) + 1;
    }
    openContainerPage('project', created.id);
}

/**
 * Open a project's inline page to edit its name/instructions/files.
 * @param {string} projectId
 */
function editProject(projectId) {
    if (!state.projects[projectId]) return;
    openContainerPage('project', projectId);
}

/**
 * Confirm and delete a project. The backend moves its Drive folder to the trash
 * (recoverable) and removes the DB rows. Conversations that referenced the
 * project keep working — they just stop receiving its context.
 * @param {string} projectId
 */
async function deleteProjectPrompt(projectId) {
    const project = state.projects[projectId];
    if (!project) return;

    const count = project.fileCount || 0;
    const body = count > 0
        ? tp('workspaces.deleteProjectWithFiles', count, { name: project.name }, {
            one: `"${project.name}" will be deleted. Its {count} file will be moved to your Google Drive trash. Chats in this project will keep working, but without its context.`,
            other: `"${project.name}" will be deleted. Its {count} files will be moved to your Google Drive trash. Chats in this project will keep working, but without its context.`,
        })
        : t(
            'workspaces.deleteProjectNoFiles',
            { name: project.name },
            `"${project.name}" will be deleted. Chats in this project will keep working, but without its context.`
        );

    const ok = await confirmDialog({
        title: t('workspaces.deleteProjectTitle', {}, 'Delete project?'),
        body,
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    try {
        await API.projects.delete(projectId);
    } catch (err) {
        console.error('Failed to delete project:', err);
        displayError(err, { action: t('errors.actions.deleteProject', {}, 'delete project') });
        return;
    }

    const parentWsId = project.workspaceId;
    delete state.projects[projectId];
    if (parentWsId && state.workspaces[parentWsId]) {
        state.workspaces[parentWsId].projectCount = Math.max(0, (state.workspaces[parentWsId].projectCount || 1) - 1);
    }
    const key = `project:${projectId}`;
    savingCounts.delete(key);
    savingQueues.delete(key);
    rollbackSnapshots.delete(key);
    if (pendingContainerSave && pendingContainerSave.kind === 'project' && pendingContainerSave.id === projectId) {
        if (containerSaveTimeout) { clearTimeout(containerSaveTimeout); containerSaveTimeout = null; }
        pendingContainerSave = null;
    }

    // If we're viewing the deleted project's page, climb to its workspace.
    const v = state.ui.mainView || {};
    if (v.type === 'project' && v.id === projectId) {
        backToWorkspace();
    } else {
        renderMainView(); // refresh any list/page that showed it
        renderShell();
    }
}

/**
 * Create a new workspace (name-only step), then open its inline page so the user
 * can fill in shared instructions and add reference files.
 */
export async function startNewWorkspace() {
    const name = await promptName({
        title: t('workspaces.newWorkspaceTitle', {}, 'New workspace'),
        label: t('workspaces.workspaceNameLabel', {}, 'Workspace name'),
        placeholder: t('workspaces.workspacePlaceholder', {}, 'e.g., Studio & Clients'),
    });
    if (!name) return;

    let created;
    try {
        created = await API.workspaces.create({ name });
    } catch (err) {
        console.error('Failed to create workspace:', err);
        displayError(err, { action: t('errors.actions.createWorkspace', {}, 'create workspace') });
        return;
    }
    state.workspaces[created.id] = {
        id: created.id,
        name: created.name,
        instructions: created.instructions || '',
        isLocked: Boolean(created.isLocked),
        projectCount: created.projectCount || 0,
        fileCount: created.fileCount || 0,
        noteCount: created.noteCount || 0,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
    };
    openContainerPage('workspace', created.id);
}

/**
 * Open a workspace's inline page to edit its name/instructions/files.
 * @param {string} workspaceId
 */
function editWorkspace(workspaceId) {
    if (!state.workspaces[workspaceId]) return;
    openContainerPage('workspace', workspaceId);
}

/**
 * Confirm and delete a workspace. The backend trashes its Drive folder (and
 * nested projects/files) and reparents its chats to unfiled (kept).
 * @param {string} workspaceId
 */
async function deleteWorkspacePrompt(workspaceId) {
    const ws = state.workspaces[workspaceId];
    if (!ws) return;

    const pc = ws.projectCount || 0;
    const fc = ws.fileCount || 0;
    const projectsStr = pc > 0 ? tp('workspaces.projectCount', pc, {}, { one: '{count} project', other: '{count} projects' }) : '';
    const filesStr = fc > 0 ? tp('workspaces.fileCount', fc, {}, { one: '{count} file', other: '{count} files' }) : '';
    let body;
    if (pc > 0 && fc > 0) {
        body = t(
            'workspaces.deleteWorkspaceBoth',
            { name: ws.name, projects: projectsStr, files: filesStr },
            `"${ws.name}" will be deleted. Its ${projectsStr} and ${filesStr} will be moved to your Google Drive trash. Chats in this workspace become unfiled — kept, but without its context.`
        );
    } else if (pc > 0) {
        body = t(
            'workspaces.deleteWorkspaceProjectsOnly',
            { name: ws.name, projects: projectsStr },
            `"${ws.name}" will be deleted. Its ${projectsStr} will be moved to your Google Drive trash. Chats in this workspace become unfiled — kept, but without its context.`
        );
    } else if (fc > 0) {
        body = t(
            'workspaces.deleteWorkspaceFilesOnly',
            { name: ws.name, files: filesStr },
            `"${ws.name}" will be deleted. Its ${filesStr} will be moved to your Google Drive trash. Chats in this workspace become unfiled — kept, but without its context.`
        );
    } else {
        body = t(
            'workspaces.deleteWorkspaceEmpty',
            { name: ws.name },
            `"${ws.name}" will be deleted. Chats in this workspace become unfiled — kept, but without its context.`
        );
    }

    const ok = await confirmDialog({
        title: t('workspaces.deleteWorkspaceTitle', {}, 'Delete workspace?'),
        body,
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    try {
        await API.workspaces.delete(workspaceId);
    } catch (err) {
        console.error('Failed to delete workspace:', err);
        displayError(err, { action: t('errors.actions.deleteWorkspace', {}, 'delete workspace') });
        return;
    }

    // Mirror the server-side cascade locally: projects gone, chats unfiled.
    delete state.workspaces[workspaceId];
    savingCounts.delete(`workspace:${workspaceId}`);
    savingQueues.delete(`workspace:${workspaceId}`);
    rollbackSnapshots.delete(`workspace:${workspaceId}`);
    for (const pid of Object.keys(state.projects)) {
        if (state.projects[pid].workspaceId === workspaceId) {
            delete state.projects[pid];
            savingCounts.delete(`project:${pid}`);
            savingQueues.delete(`project:${pid}`);
            rollbackSnapshots.delete(`project:${pid}`);
        }
    }
    if (pendingContainerSave && (
        (pendingContainerSave.kind === 'workspace' && pendingContainerSave.id === workspaceId) ||
        (pendingContainerSave.kind === 'project' && !state.projects[pendingContainerSave.id])
    )) {
        if (containerSaveTimeout) { clearTimeout(containerSaveTimeout); containerSaveTimeout = null; }
        pendingContainerSave = null;
    }
    for (const c of Object.values(state.conversations)) {
        if (c.workspaceId === workspaceId) {
            c.workspaceId = null;
            c.projectId = null;
        }
    }

    // If we're viewing this workspace's page (or one of its now-deleted
    // projects' pages), drop back to the workspaces list.
    const v = state.ui.mainView || {};
    const viewingDeleted =
        (v.type === 'workspace' && v.id === workspaceId) ||
        (v.type === 'project' && !state.projects[v.id]);

    if (state.activeWorkspaceId === workspaceId) {
        state.activeWorkspaceId = null;
        state.activeProjectId = null;
        UiPrefs.set('activeWorkspace', null);
        UiPrefs.set('activeProject', null);
    }

    if (viewingDeleted) {
        navigate({ type: 'workspaces' });
    } else {
        renderMainView();
        renderShell();
    }
}

const BREADCRUMB_FOLDER_SVG = '<svg class="breadcrumb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V6.15C4 5.84 4.07 5.53 4.21 5.25L5.05 3.6H11.2L12.4 6H21C21.5523 6 22 6.44772 22 7V9V18C22 19.1046 21.1046 20 20 20H18"></path><path d="M17.2362 9H2.30925C1.64988 9 1.17099 9.62698 1.34449 10.2631L3.59806 18.5262C3.83537 19.3964 4.62569 20 5.52759 20H19.6908C20.3501 20 20.829 19.373 20.6555 18.7369L18.201 9.73688C18.0823 9.30182 17.6872 9 17.2362 9Z"></path></svg>';

/** Shell-only refresh (rail highlight + contextual top bar + breadcrumb). */
export function updateWorkspaceUI() {
    renderShell();
}

/**
 * Render the top-bar breadcrumb for the OPEN CHAT's container: "Chats (unfiled)"
 * / "<Workspace>" / "<Workspace> › <Project>". Shown only while a chat is open
 * (renderTopBar toggles visibility); segments navigate the main-area router.
 */
export function renderBreadcrumb() {
    const el = elements.workspaceBreadcrumb;
    if (!el) return;

    const v = state.ui.mainView || {};
    const convo = v.type === 'chat' ? state.conversations[v.id] : null;
    if (!convo) { el.innerHTML = ''; el.classList.remove('active'); return; }

    const project = convo.projectId ? state.projects[convo.projectId] : null;
    const workspaceId = convo.workspaceId || project?.workspaceId || null;
    const workspace = workspaceId ? state.workspaces[workspaceId] : null;

    let html = '';
    if (!workspace && !project) {
        html = `<button type="button" class="breadcrumb-seg breadcrumb-unfiled" data-nav="chats" title="${escapeHtml(t('workspaces.openChatsTitle', {}, 'Open Chats'))}"><span>${escapeHtml(t('workspaces.chatsUnfiled', {}, 'Chats (unfiled)'))}</span></button>`;
    } else {
        const wsLabel = workspace
            ? (workspace.name || t('rail.untitledWorkspace', {}, 'Untitled workspace'))
            : t('workspaces.workspaceFallback', {}, 'Workspace');
        html = `<button type="button" class="breadcrumb-seg" data-nav="workspace" title="${escapeHtml(t('workspaces.openWorkspaceTitle', {}, 'Open workspace'))}">${BREADCRUMB_FOLDER_SVG}${lockBadgeHTML(workspace?.isLocked)}<span>${escapeHtml(wsLabel)}</span></button>`;
        if (project) {
            html += `<span class="breadcrumb-sep" aria-hidden="true">›</span>`;
            html += `<button type="button" class="breadcrumb-seg" data-nav="project" title="${escapeHtml(t('workspaces.openProjectTitle', {}, 'Open project'))}">${lockBadgeHTML(project.isLocked)}<span>${escapeHtml(project.name || t('rail.untitledProject', {}, 'Untitled project'))}</span></button>`;
        }
    }
    el.innerHTML = html;
    el.classList.toggle('active', !!(workspace || project));

    el.querySelectorAll('[data-nav]').forEach(seg => {
        seg.addEventListener('click', () => {
            const nav = seg.dataset.nav;
            if (nav === 'project' && project) navigate({ type: 'project', id: project.id });
            else if (nav === 'workspace' && workspace) navigate({ type: 'workspace', id: workspace.id });
            else navigate({ type: 'chats' });
        });
    });
}

/** From a project, go up to its workspace page (or the workspaces list). */
export function backToWorkspace() {
    if (state.activeWorkspaceId && state.workspaces[state.activeWorkspaceId]) {
        openContainerPage('workspace', state.activeWorkspaceId);
    } else {
        navigate({ type: 'workspaces' });
    }
}

/**
 * Create a chat in the container of the current view (a workspace or project
 * page → workspace-/project-level; otherwise unfiled), then open it.
 */
async function startNewChatInContainer() {
    const v = state.ui.mainView || {};
    let container = null;
    if (v.type === 'project') container = { projectId: v.id };
    else if (v.type === 'workspace') container = { workspaceId: v.id };

    let createdId;
    try {
        createdId = await createConversation('New Chat', container);
    } catch (err) {
        console.error('Failed to create conversation:', err);
        displayError(err, { action: t('errors.actions.createChat', {}, 'create chat') });
        return;
    }
    if (!createdId) return;
    navigate({ type: 'chat', id: state.activeConversationId });
}

/**
 * Context menu for a workspace row (Edit / Delete).
 * @param {HTMLElement} anchorEl
 * @param {string} workspaceId
 */
export function showWorkspaceContextMenu(anchorEl, workspaceId) {
    const existing = document.querySelector('.context-menu');
    if (existing) existing.remove();

    const ws = state.workspaces[workspaceId];
    const isLocked = Boolean(ws?.isLocked);
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = `
        <button class="context-menu-item" data-action="edit">${escapeHtml(t('common.edit', {}, 'Edit'))}</button>
        <button class="context-menu-item" data-action="lock">${escapeHtml(isLocked ? t('workspaces.menuUnlockWorkspace', {}, 'Unlock workspace') : t('workspaces.menuLockWorkspace', {}, 'Lock workspace'))}</button>
        <button class="context-menu-item danger" data-action="delete">${escapeHtml(t('common.delete', {}, 'Delete'))}</button>
    `;

    positionPopover(menu, anchorEl, 'left');

    menu.querySelectorAll('.context-menu-item').forEach(item => {
        item.addEventListener('click', () => {
            menu.remove();
            if (item.dataset.action === 'edit') {
                editWorkspace(workspaceId);
            } else if (item.dataset.action === 'lock') {
                toggleContainerLock('workspace', workspaceId);
            } else if (item.dataset.action === 'delete') {
                deleteWorkspacePrompt(workspaceId);
            }
        });
    });

    attachPopoverOutsideClose(menu, anchorEl);
}

/** Main-area "Workspaces" section: the list of workspaces + a New-workspace action. */
export function renderWorkspacesListMain() {
    const c = elements.messagesContainer;
    const workspaces = Object.values(state.workspaces).sort(byUpdatedDesc);
    const list = workspaces.length
        ? `<div class="drill-list">${workspaces.map(workspaceRowHTML).join('')}</div>`
        : `<p class="empty-state small">${escapeHtml(t(
            'workspaces.emptyList',
            {},
            'No workspaces yet. Create one to group related projects and share instructions and reference files across every chat inside.'
        ))}</p>`;
    c.innerHTML = `
        <div class="section-view">
            <div class="section-head">
                <div class="section-head-left">
                    ${mobileMenuButtonHTML()}
                    <h1 class="section-title">${escapeHtml(t('nav.workspaces', {}, 'Workspaces'))}</h1>
                </div>
                <button class="section-new-btn" id="wsNewBtn" type="button">${escapeHtml(t('workspaces.newWorkspaceBtn', {}, '+ New workspace'))}</button>
            </div>
            ${list}
        </div>`;
    const nb = c.querySelector('#wsNewBtn');
    if (nb) nb.addEventListener('click', startNewWorkspace);
    c.querySelectorAll('.ws-info[data-workspace-id]').forEach(el =>
        bindRowActivate(el, () => navigate({ type: 'workspace', id: el.dataset.workspaceId })));
    c.querySelectorAll('.ws-menu-btn[data-workspace-id]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); showWorkspaceContextMenu(btn, btn.dataset.workspaceId); }));
}

const CONTAINER_FOLDER_SVG = '<svg class="cp-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>';

const CONTAINER_UPLOAD_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';

export function openContainerPage(kind, id) {
    if (kind === 'workspace') {
        if (!state.workspaces[id]) return;
        state.activeWorkspaceId = id;
        state.activeProjectId = null;
        UiPrefs.set('activeWorkspace', id);
        UiPrefs.set('activeProject', null);
    } else {
        const project = state.projects[id];
        if (!project) return;
        state.activeProjectId = id;
        state.activeWorkspaceId = project.workspaceId || null;
        UiPrefs.set('activeProject', id);
        UiPrefs.set('activeWorkspace', state.activeWorkspaceId);
    }
    navigate({ type: kind, id });
}

/**
 * Render the inline container page (workspace or project) into the main area.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 */
export function renderContainerPage(kind, id) {
    const isWs = kind === 'workspace';
    const entity = isWs ? state.workspaces[id] : state.projects[id];
    if (!entity) return;
    const workspace = isWs ? entity : state.workspaces[entity.workspaceId];

    // Breadcrumb row at the top of the page (climbs out of the page).
    const wsNameForCrumb = workspace
        ? (workspace.name || t('workspaces.workspaceFallback', {}, 'Workspace'))
        : t('workspaces.workspaceFallback', {}, 'Workspace');
    const crumbs = isWs
        ? `<button type="button" class="cp-crumb" data-nav="workspaces">${escapeHtml(t('workspaces.backToWorkspaces', {}, '‹ Workspaces'))}</button>`
        : `<button type="button" class="cp-crumb" data-nav="workspace">${escapeHtml(t('workspaces.backToWorkspace', { name: wsNameForCrumb }, `‹ ${wsNameForCrumb}`))}${workspace?.isLocked ? ` ${lockBadgeHTML(true)}` : ''}</button>`;

    const instrPlaceholder = isWs
        ? t(
            'workspaces.wsInstructionsPlaceholder',
            {},
            'Shared background, goals, or conventions included in every chat in this workspace and its projects (optional).'
        )
        : t(
            'workspaces.projInstructionsPlaceholder',
            {},
            'Background, goals, or conventions for chats in this project — added alongside the workspace instructions (optional).'
        );

    const hasInheritNote = !isWs && workspace;
    const inheritNote = hasInheritNote ? '<p class="cp-inherit-note" id="cpInheritNote"></p>' : '';

    const listsHTML = isWs
        ? containerProjectsListHTML(entity) + containerChatsListHTML(kind, entity)
        : containerChatsListHTML(kind, entity);
    const filesKey = `${kind}:${id}:files`;
    const namePlaceholder = isWs
        ? t('workspaces.workspaceNameLabel', {}, 'Workspace name')
        : t('workspaces.projectNameLabel', {}, 'Project name');

    const isLocked = Boolean(entity.isLocked);
    const parentWsLocked = Boolean(!isWs && workspace?.isLocked);
    const lockBtnTitle = isLocked
        ? t('workspaces.unlockBtnTitle', {}, 'Locked — click to unlock for outside personas')
        : t('workspaces.lockBtnTitle', {}, 'Lock so outside personas must ask permission before inspecting');
    const lockBtnLabel = isLocked
        ? t('workspaces.lockedBadge', {}, 'Locked')
        : t('workspaces.lockBtn', {}, 'Lock');
    const inheritedLockNote = (!isWs && parentWsLocked)
        ? `<p class="cp-inherit-note cp-lock-inherit-note">${LOCK_CLOSED_SVG}<span>${escapeHtml(t('workspaces.inheritedWorkspaceLockNote', {}, 'Protected by the parent workspace lock.'))}</span></p>`
        : '';

    const tabKey = `${kind}:${id}`;
    const activeTab = state.ui.containerTabs.get(tabKey) === 'notes' ? 'notes' : 'overview';
    const noteCount = Number(entity.noteCount || 0);
    const tabsAria = isWs
        ? t('workspaces.workspaceTabsAria', {}, 'Workspace sections')
        : t('workspaces.projectTabsAria', {}, 'Project sections');

    elements.messagesContainer.innerHTML = `
        <div class="container-page" data-kind="${kind}" data-id="${escapeHtml(id)}">
            <div class="cp-breadcrumb">${mobileMenuButtonHTML()}${crumbs}</div>

            <div class="cp-head">
                ${CONTAINER_FOLDER_SVG}
                <input class="cp-name" id="cpName" type="text" maxlength="100" placeholder="${escapeHtml(namePlaceholder)}">
                <button type="button" class="cp-lock-btn${isLocked ? ' is-locked' : ''}" id="cpLockBtn" aria-pressed="${isLocked ? 'true' : 'false'}" title="${escapeHtml(lockBtnTitle)}">
                    ${isLocked ? LOCK_CLOSED_SVG : LOCK_OPEN_SVG}<span>${escapeHtml(lockBtnLabel)}</span>
                </button>
            </div>
            <div class="cp-save-row">
                <span class="cp-save-status warn" id="cpSaveStatus" role="alert" hidden></span>
            </div>
            ${inheritNote}
            ${inheritedLockNote}

            <div class="settings-tabs cp-tabs" id="cpTabs" role="tablist" aria-label="${escapeHtml(tabsAria)}">
                <button type="button" class="settings-tab${activeTab === 'overview' ? ' active' : ''}" id="cpTabOverviewBtn" role="tab" data-cp-tab="overview" aria-selected="${activeTab === 'overview' ? 'true' : 'false'}" tabindex="${activeTab === 'overview' ? '0' : '-1'}">
                    <span class="settings-tab-label">${escapeHtml(t('workspaces.tabOverview', {}, 'Overview'))}</span>
                </button>
                <button type="button" class="settings-tab${activeTab === 'notes' ? ' active' : ''}" id="cpTabNotesBtn" role="tab" data-cp-tab="notes" aria-selected="${activeTab === 'notes' ? 'true' : 'false'}" tabindex="${activeTab === 'notes' ? '0' : '-1'}">
                    <span class="settings-tab-label">${escapeHtml(t('workspaces.tabNotes', {}, 'Notes'))}</span>
                    <span class="settings-tab-count" id="cpNotesTabCount">${escapeHtml(formatLocaleNumber(noteCount))}</span>
                </button>
            </div>

            <div class="cp-tab-panel" id="cpOverviewPanel" role="tabpanel" aria-labelledby="cpTabOverviewBtn"${activeTab !== 'overview' ? ' hidden' : ''}>
                <label class="cp-label" for="cpInstructions">${escapeHtml(t('workspaces.instructionsLabel', {}, 'Instructions'))}</label>
                <div class="textarea-resizable">
                    <textarea class="cp-instructions" id="cpInstructions" rows="8" placeholder="${escapeHtml(instrPlaceholder)}"></textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${escapeHtml(t('common.dragToResize', {}, 'Drag to resize'))}"></div>
                </div>

                <div class="cp-section">
                    ${sectionHeadHTML({
                        key: filesKey,
                        label: t('workspaces.filesSection', {}, 'Files'),
                        // The upload input has to live in the head beside its
                        // button, not in the body: a collapsed body is `hidden`,
                        // and clicking a hidden file input opens nothing.
                        action: `<div class="file-upload-wrapper">
                            <input type="file" id="cpFileInput" class="file-input-hidden" multiple>
                            <button type="button" class="file-upload-btn" id="cpUploadBtn">${CONTAINER_UPLOAD_SVG} ${escapeHtml(t('workspaces.uploadFilesBtn', {}, 'Upload files'))}</button>
                        </div>`,
                    })}
                    ${sectionBodyHTML(filesKey, `
                        <div class="project-file-list" id="cpFileList"></div>
                        <p class="empty-state small" id="cpNoFiles" hidden>${escapeHtml(t('workspaces.noFiles', {}, 'No files yet.'))}</p>
                        <p class="help-text">${escapeHtml(t(
                            'workspaces.uploadHelp',
                            {},
                            'Upload reference material — text, code, Markdown, or PDF up to 10 MB each — to include in chats here.'
                        ))}</p>
                        <p class="help-text" id="cpFilesToggleHint" hidden>${escapeHtml(t(
                            'workspaces.toggleHint',
                            {},
                            "Unchecked files stay here but aren't loaded into chats. The assistant can still open one on request when file tools are on."
                        ))}</p>
                    `)}
                </div>

                ${listsHTML}
            </div>

            <div class="cp-tab-panel" id="cpNotesPanel" role="tabpanel" aria-labelledby="cpTabNotesBtn"${activeTab !== 'notes' ? ' hidden' : ''}></div>
        </div>
    `;

    if (hasInheritNote) {
        const inheritEl = elements.messagesContainer.querySelector('#cpInheritNote');
        if (inheritEl) {
            const strong = document.createElement('strong');
            strong.textContent = workspace.name || t('workspaces.workspaceLowerFallback', {}, 'workspace');
            renderInlineTemplate(
                inheritEl,
                t('workspaces.inheritNote', {}, 'Inherits instructions and files from {workspace}.'),
                { workspace: () => strong }
            );
        }
    }

    wireContainerPage(kind, id);
    setupTextareaResizers(); // the page's Instructions handle is freshly rendered
    loadContainerFiles(kind, id);
}

/** Projects list for a workspace page (each row opens that project's page). */
function containerProjectsListHTML(workspace) {
    const projects = Object.values(state.projects)
        .filter(p => p.workspaceId === workspace.id)
        .sort(byUpdatedDesc);

    const key = `workspace:${workspace.id}:projects`;
    const body = projects.length > 0
        ? `<div class="drill-list">${projects.map(projectRowHTML).join('')}</div>`
        : `<p class="empty-state small">${escapeHtml(t('workspaces.noProjects', {}, 'No projects yet.'))}</p>`;

    return `<div class="cp-section">
        ${sectionHeadHTML({
            key,
            label: t('workspaces.projectsSection', {}, 'Projects'),
            count: projects.length,
            action: `<button class="cp-add-btn" data-action="new-project" type="button">${escapeHtml(t('workspaces.newProjectBtn', {}, '+ New project'))}</button>`,
        })}
        ${sectionBodyHTML(key, body)}
    </div>`;
}

/** Chats list for a container page (workspace-level or project-level chats). */
function containerChatsListHTML(kind, entity) {
    const chats = (kind === 'workspace'
        ? Object.values(state.conversations).filter(c => c.workspaceId === entity.id && !c.projectId)
        : Object.values(state.conversations).filter(c => c.projectId === entity.id)
    ).sort(byActivityDesc);

    const sectionLabel = kind === 'workspace'
        ? t('workspaces.chatsHereSection', {}, 'Chats here')
        : t('nav.chats', {}, 'Chats');
    const addLabel = kind === 'workspace'
        ? t('workspaces.newChatHereBtn', {}, '+ New chat here')
        : t('chats.newChatBtn', {}, '+ New chat');
    const key = `${kind}:${entity.id}:chats`;
    const chatOptions = t('rail.chatOptions', {}, 'Chat options');

    const body = chats.length > 0
        ? `<div class="cp-row-list">` + chats.map(ch => {
            const title = (ch.title && ch.title !== 'New Chat')
                ? ch.title
                : t('chat.defaultTitle', {}, 'New Chat');
            const privateHtml = ch.isPrivate
                ? `<span class="chat-private-indicator" title="${escapeHtml(t('chats.privateBadgeTitle', {}, 'Private chat — excluded from memory extraction and chat reference'))}">${PRIVATE_ROW_SVG}</span>`
                : '';
            // Same rename / clear / delete menu the home chat list has — a chat
            // filed under a workspace or project is not a lesser kind of chat.
            // The ⋯ is a SIBLING of the row button, not inside it: a button
            // nested in a button is invalid HTML and the browser drops it.
            return `<div class="cp-row-wrap">
                <button class="cp-row" data-open-chat="${escapeHtml(ch.id)}" type="button">
                    <span class="cp-row-name">${privateHtml}${escapeHtml(title)}</span>
                    <span class="cp-row-meta">${escapeHtml(formatTimeAgo(conversationActivityAt(ch)))}</span>
                </button>
                <button class="conversation-menu-btn cp-row-menu" data-chat-menu="${escapeHtml(ch.id)}" type="button" title="${escapeHtml(chatOptions)}" aria-label="${escapeHtml(chatOptions)}">⋯</button>
            </div>`;
        }).join('') + `</div>`
        : `<p class="empty-state small">${escapeHtml(t('workspaces.noChats', {}, 'No chats yet.'))}</p>`;

    return `<div class="cp-section">
        ${sectionHeadHTML({
            key,
            label: sectionLabel,
            count: chats.length,
            action: `<button class="cp-add-btn" data-action="new-chat" type="button">${escapeHtml(addLabel)}</button>`,
        })}
        ${sectionBodyHTML(key, body)}
    </div>`;
}

/** Wire the interactive elements of the currently-rendered container page. */
/**
 * Repaint ONLY the chats section of the container page currently on screen.
 *
 * The shell seam calls this after a chat is renamed, cleared or deleted from a
 * container-page ⋯ menu. Scoped to the section rather than re-running
 * openContainerPage because that would rebuild the Instructions textarea and
 * throw away whatever the user had typed into it but not yet saved.
 *
 * Collapse state survives: the section is rebuilt through the same
 * sectionHeadHTML/sectionBodyHTML helpers, which read it from state.
 */
/**
 * Wire the chat rows and collapse toggles inside `root`.
 *
 * Split out of wireContainerPage so a region repaint can re-wire ONLY the
 * section it replaced. wireContainerPage also reloads the name and Instructions
 * fields from the stored entity, which is right when the page is built and
 * wrong afterwards: calling it to refresh a list underneath the Instructions box
 * silently discarded whatever the user had typed there. (Found exactly that way
 * — the draft came back empty after a rename.)
 */
function wireProjectRows(root, workspaceId) {
    root.querySelectorAll('.project-info[data-project-id]').forEach(el =>
        bindRowActivate(el, () => openContainerPage('project', el.dataset.projectId)));
    root.querySelectorAll('.project-menu-btn[data-project-id]').forEach(btn =>
        btn.addEventListener('click', (e) => { e.stopPropagation(); showProjectMenu(btn, btn.dataset.projectId); }));
    root.querySelectorAll('[data-action="new-project"]').forEach(b =>
        b.addEventListener('click', () => startNewProjectIn(workspaceId)));
}

function refreshContainerProjects(workspaceId) {
    const ws = state.workspaces[workspaceId];
    if (!ws) return;
    const page = elements.messagesContainer?.querySelector('.container-page');
    if (!page || page.dataset.kind !== 'workspace' || page.dataset.id !== workspaceId) return;
    const section = page.querySelector(`[data-section-body="workspace:${workspaceId}:projects"]`)?.closest('.cp-section');
    if (!section) return;

    section.insertAdjacentHTML('afterend', containerProjectsListHTML(ws));
    const fresh = section.nextElementSibling;
    section.remove();
    if (fresh) {
        wireProjectRows(fresh, workspaceId);
        wireSectionToggles(fresh);
    }
}

function wireChatRows(root) {
    root.querySelectorAll('[data-open-chat]').forEach(b =>
        b.addEventListener('click', () => switchConversation(b.dataset.openChat)));
    root.querySelectorAll('[data-chat-menu]').forEach(btn =>
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showConversationMenu(btn, btn.dataset.chatMenu);
        }));
}

export function refreshContainerChats() {
    const v = state.ui.mainView || {};
    if (v.type !== 'workspace' && v.type !== 'project') return;
    const entity = v.type === 'workspace' ? state.workspaces[v.id] : state.projects[v.id];
    if (!entity) return;

    const page = elements.messagesContainer.querySelector('.container-page');
    const section = page && page.querySelector(`[data-section-body="${v.type}:${v.id}:chats"]`)?.closest('.cp-section');
    if (!section) return;

    // Replace the section, then re-wire only what was replaced. Anything
    // outside it — the name field, the Instructions box and its unsaved text —
    // is left untouched.
    section.insertAdjacentHTML('afterend', containerChatsListHTML(v.type, entity));
    const fresh = section.nextElementSibling;
    section.remove();
    if (fresh) {
        wireChatRows(fresh);
        // The section's own collapse toggle came back with the new markup, so
        // it needs re-binding — scoped to the section, because the page-wide
        // call in wireContainerPage would bind the OTHER sections a second time
        // and make one click toggle them twice.
        wireSectionToggles(fresh);
    }
}

function syncContainerSaveStatus(kind, id) {
    const page = elements.messagesContainer.querySelector('.container-page');
    if (!page || page.dataset.kind !== kind || page.dataset.id !== id) return;
    const statusEl = page.querySelector('#cpSaveStatus');
    if (!statusEl) return;

    const nameEl = page.querySelector('#cpName');
    const emptyName = !(nameEl?.value || '').trim();
    statusEl.hidden = !emptyName;
    statusEl.textContent = emptyName ? t('workspaces.nameRequiredToSave', {}, 'Name is required to save') : '';
}

function scheduleContainerSave(kind, id, nameEl, instrEl) {
    const name = (nameEl?.value || '').trim();
    if (!name) {
        if (containerSaveTimeout) { clearTimeout(containerSaveTimeout); containerSaveTimeout = null; }
        pendingContainerSave = null;
        syncContainerSaveStatus(kind, id);
        return;
    }

    pendingContainerSave = {
        kind,
        id,
        name,
        instructions: instrEl?.value || '',
    };
    if (containerSaveTimeout) clearTimeout(containerSaveTimeout);
    containerSaveTimeout = setTimeout(() => {
        containerSaveTimeout = null;
        commitContainerSave();
    }, 300);
    syncContainerSaveStatus(kind, id);
}

/**
 * Flush any pending container Name/Instructions save immediately.
 * Called by the router before leaving or re-rendering a container page.
 */
export function flushContainerSave() {
    if (!containerSaveTimeout) return;
    clearTimeout(containerSaveTimeout);
    containerSaveTimeout = null;
    return commitContainerSave();
}

function commitContainerSave() {
    const payload = pendingContainerSave;
    if (!payload) return null;
    pendingContainerSave = null;

    const { kind, id, name, instructions } = payload;
    const store = kind === 'workspace' ? state.workspaces : state.projects;
    const existing = store[id];
    if (!existing) return null;

    const key = `${kind}:${id}`;
    if (!rollbackSnapshots.has(key)) {
        rollbackSnapshots.set(key, { name: existing.name, instructions: existing.instructions });
    }
    // Optimistic local sync so an immediate navigate/repaint doesn't briefly revert the fields.
    store[id] = { ...existing, name, instructions };

    savingCounts.set(key, (savingCounts.get(key) || 0) + 1);
    syncContainerSaveStatus(kind, id);

    const runSave = async () => {
        if (!store[id]) return;

        let failed = false;
        try {
            if (kind === 'workspace') {
                const u = await trackSave(API.workspaces.update(id, { name, instructions }));
                if (store[id]) rollbackSnapshots.set(key, { name: u.name, instructions: u.instructions });
                // Only write back server response if no newer edit is queued or in flight.
                if (state.workspaces[id] && (savingCounts.get(key) || 0) === 1 && !(pendingContainerSave?.kind === kind && pendingContainerSave?.id === id)) {
                    state.workspaces[id] = { ...state.workspaces[id], name: u.name, instructions: u.instructions, updatedAt: u.updatedAt };
                }
            } else {
                const u = await trackSave(API.projects.update(id, { name, instructions }));
                if (store[id]) rollbackSnapshots.set(key, { name: u.name, instructions: u.instructions });
                if (state.projects[id] && (savingCounts.get(key) || 0) === 1 && !(pendingContainerSave?.kind === kind && pendingContainerSave?.id === id)) {
                    state.projects[id] = { ...state.projects[id], name: u.name, instructions: u.instructions, updatedAt: u.updatedAt };
                }
            }
        } catch (err) {
            failed = true;
            console.error('Failed to save container:', err);
            const fallback = rollbackSnapshots.get(key);
            if (fallback && store[id] && (savingCounts.get(key) || 0) === 1
                && store[id].name === name && store[id].instructions === instructions) {
                store[id] = { ...store[id], ...fallback };
            }
            displayError(err, { action: t('errors.actions.saveChanges', {}, 'save changes') });
        } finally {
            const nextCount = Math.max(0, (savingCounts.get(key) || 1) - 1);
            if (nextCount === 0) {
                savingCounts.delete(key);
                rollbackSnapshots.delete(key);
            } else {
                savingCounts.set(key, nextCount);
            }
            syncContainerSaveStatus(kind, id);
        }
        if (!failed) updateWorkspaceUI(); // refresh breadcrumb + sidebar names (leaves the page intact)
    };

    const prev = savingQueues.get(key) || Promise.resolve();
    const next = prev.then(runSave, runSave);
    savingQueues.set(key, next);
    next.finally(() => {
        if (savingQueues.get(key) === next) savingQueues.delete(key);
    });
    return next;
}

export function wireContainerPage(kind, id) {
    const page = elements.messagesContainer.querySelector('.container-page');
    if (!page) return;
    const isWs = kind === 'workspace';
    const entity = isWs ? state.workspaces[id] : state.projects[id];
    if (!entity) return;

    const nameEl = page.querySelector('#cpName');
    const instrEl = page.querySelector('#cpInstructions');

    // Set values via property (avoids HTML-escaping pitfalls in attributes/body).
    if (nameEl) nameEl.value = entity.name || '';
    if (instrEl) instrEl.value = entity.instructions || '';

    const onEdit = () => scheduleContainerSave(kind, id, nameEl, instrEl);
    if (nameEl) {
        nameEl.addEventListener('input', onEdit);
        nameEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                flushContainerSave();
                nameEl.blur();
            }
        });
    }
    if (instrEl) instrEl.addEventListener('input', onEdit);
    const lockBtn = page.querySelector('#cpLockBtn');
    if (lockBtn) {
        lockBtn.addEventListener('click', () => toggleContainerLock(kind, id));
    }
    syncContainerSaveStatus(kind, id);

    // Breadcrumb out of the page (into the main-area router).
    page.querySelectorAll('.cp-crumb[data-nav]').forEach(el => el.addEventListener('click', () => {
        const nav = el.dataset.nav;
        if (nav === 'workspace' && entity.workspaceId) {
            openContainerPage('workspace', entity.workspaceId);
        } else { // 'workspaces' — back to the workspaces list
            navigate({ type: 'workspaces' });
        }
    }));

    // Files.
    const uploadBtn = page.querySelector('#cpUploadBtn');
    const fileInput = page.querySelector('#cpFileInput');
    if (uploadBtn && fileInput) {
        uploadBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => uploadContainerFiles(kind, id, fileInput.files));
    }

    // Project rows (workspace page): open on the info area, ⋯ menu for edit/delete.
    wireProjectRows(page, id);

    // Chat rows + add buttons.
    wireChatRows(page);
    page.querySelectorAll('[data-action="new-chat"]').forEach(b =>
        b.addEventListener('click', startNewChatInContainer));

    // Collapse/expand the Files, Projects and Chats sections. Purely local DOM
    // work — see the note in components/collapsible.js about why this must not
    // re-render the page (the Instructions box holds unsaved text).
    wireSectionToggles(page);

    const mountNotesIfNeeded = () => {
        const notesPanel = page.querySelector('#cpNotesPanel');
        if (!notesPanel) return;
        mountMemoryLibrary(notesPanel, {
            kind,
            ...(kind === 'workspace' ? { workspaceId: id } : { projectId: id }),
            onCountChange: (counts) => {
                const store = kind === 'workspace' ? state.workspaces : state.projects;
                const total = Number(counts?.all || 0);
                if (store[id]) {
                    store[id].noteCount = total;
                }
                const badge = page.querySelector('#cpNotesTabCount');
                if (badge) badge.textContent = formatLocaleNumber(total);
            },
        });
    };

    const switchContainerTab = (nextTab) => {
        const tab = nextTab === 'notes' ? 'notes' : 'overview';
        flushContainerSave();
        state.ui.containerTabs.set(`${kind}:${id}`, tab);
        page.querySelectorAll('#cpTabs .settings-tab').forEach((btn) => {
            const on = btn.dataset.cpTab === tab;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', String(on));
            btn.tabIndex = on ? 0 : -1;
            if (on) btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        });
        const overviewPanel = page.querySelector('#cpOverviewPanel');
        const notesPanel = page.querySelector('#cpNotesPanel');
        if (overviewPanel) overviewPanel.hidden = tab !== 'overview';
        if (notesPanel) notesPanel.hidden = tab !== 'notes';
        if (tab === 'notes') {
            mountNotesIfNeeded();
        }
    };

    const tabsEl = page.querySelector('#cpTabs');
    tabsEl?.addEventListener('click', (e) => {
        const btn = e.target.closest('.settings-tab');
        if (btn && btn.dataset.cpTab) {
            switchContainerTab(btn.dataset.cpTab);
        }
    });
    tabsEl?.addEventListener('keydown', (e) => {
        const tabs = [...tabsEl.querySelectorAll('.settings-tab')];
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
        switchContainerTab(tabs[next].dataset.cpTab);
    });

    if (state.ui.containerTabs.get(`${kind}:${id}`) === 'notes') {
        mountNotesIfNeeded();
    }
}

/** The files API namespace for a container kind. */
function containerFilesApi(kind) {
    return kind === 'workspace' ? API.workspaces.files : API.projects.files;
}

/**
 * Load and render the file list for the open container page, keeping the cached
 * file count (and the sidebar/breadcrumb meta) in sync.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 */
async function loadContainerFiles(kind, id) {
    const listEl = document.getElementById('cpFileList');
    if (!listEl) return;

    let files;
    try {
        files = await containerFilesApi(kind).list(id);
    } catch (err) {
        console.error('Failed to load files:', err);
        displayError(err, { action: t('errors.actions.loadFiles', {}, 'load files') });
        return;
    }

    // Keep the cached count current, then refresh the sidebar/breadcrumb meta.
    if (kind === 'workspace' && state.workspaces[id]) state.workspaces[id].fileCount = files.length;
    if (kind === 'project' && state.projects[id]) state.projects[id].fileCount = files.length;
    updateWorkspaceUI(); // sidebar/breadcrumb only — does not touch the main page

    if (!listEl.isConnected) return; // navigated away during the await
    listEl.innerHTML = '';
    const noEl = document.getElementById('cpNoFiles');
    // The toggle hint only makes sense once there are checkboxes to explain.
    const hintEl = document.getElementById('cpFilesToggleHint');
    if (hintEl) hintEl.hidden = files.length === 0;

    if (files.length === 0) {
        if (noEl) noEl.hidden = false;
        return;
    }
    if (noEl) noEl.hidden = true;

    const toggleTitle = escapeHtml(getContextToggleTitle());
    const downloadTitle = escapeHtml(t('common.download', {}, 'Download'));
    const deleteTitle = escapeHtml(t('common.delete', {}, 'Delete'));

    files.forEach(f => {
        const row = document.createElement('div');
        // enabled is undefined on any response predating CT-03 — treat as on,
        // matching the server's "NULL means loaded" rule.
        const enabled = f.enabled !== false;
        row.className = `project-file-item${enabled ? '' : ' is-context-off'}`;
        const label = getFileTypeLabel(f.filename, f.mimeType);
        const href = containerFilesApi(kind).contentUrl(id, f.id);
        // Text files open for view/edit/history; PDFs & media preview read-only (MM-03).
        const viewable = true;
        const toggleAria = escapeHtml(t('workspaces.loadIntoChatsAria', { filename: f.filename }, `Load ${f.filename} into chats`));
        const downloadAria = escapeHtml(t('workspaces.downloadFileAria', { filename: f.filename }, `Download ${f.filename}`));
        const deleteAria = escapeHtml(t('workspaces.deleteFileAria', { filename: f.filename }, `Delete ${f.filename}`));
        row.innerHTML = `
            <input type="checkbox" class="project-file-toggle" ${enabled ? 'checked' : ''}
                   aria-label="${toggleAria}" title="${toggleTitle}">
            <span class="project-file-badge">${escapeHtml(label)}</span>
            <span class="project-file-name${viewable ? ' clickable' : ''}" title="${escapeHtml(f.filename)}">${escapeHtml(f.filename)}</span>
            <span class="project-file-size">${escapeHtml(formatFileSize(f.sizeBytes))}</span>
            <a class="project-file-download" href="${href}" download title="${downloadTitle}" aria-label="${downloadAria}">⤓</a>
            <button class="project-file-delete" type="button" title="${deleteTitle}" aria-label="${deleteAria}">✕</button>
        `;
        if (viewable) {
            row.querySelector('.project-file-name').addEventListener('click', () => {
                FilePanel.openStandalone({ fileName: f.filename, url: href, mimeType: f.mimeType, sizeBytes: f.sizeBytes });
            });
        }
        row.querySelector('.project-file-toggle')
            .addEventListener('change', (e) => toggleContainerFileContext(kind, id, f, e.target, row));
        row.querySelector('.project-file-delete')
            .addEventListener('click', () => deleteContainerFilePrompt(kind, id, f.id, f.filename));
        listEl.appendChild(row);
    });
}

/** Tooltip shared by every context-toggle checkbox. */
function getContextToggleTitle() {
    return t(
        'workspaces.contextToggleTitle',
        {},
        'Load this file into chats. Unchecking keeps the file but leaves its contents out of the conversation.',
    );
}

/**
 * Flip a container file's context toggle (CT-03). Optimistic: the row updates
 * immediately and reverts if the server refuses, because the action is free to
 * undo and a round trip per click would feel broken.
 * @param {'workspace'|'project'} kind
 * @param {string} id - container id
 * @param {Object} file - the file row from the list
 * @param {HTMLInputElement} checkbox
 * @param {HTMLElement} row
 */
async function toggleContainerFileContext(kind, id, file, checkbox, row) {
    const enabled = checkbox.checked;
    row.classList.toggle('is-context-off', !enabled);
    checkbox.disabled = true;

    try {
        const updated = await containerFilesApi(kind).setEnabled(id, file.id, enabled);
        file.enabled = updated.enabled; // keep the cached row honest for re-renders
    } catch (err) {
        console.error('Failed to set file context toggle:', err);
        checkbox.checked = !enabled;
        row.classList.toggle('is-context-off', enabled);
        displayError(err, { action: t('errors.actions.updateFile', {}, 'update file') });
    } finally {
        checkbox.disabled = false;
    }
}

/**
 * Upload one or more files to the open container, then refresh the list.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 * @param {FileList|File[]} fileList
 */
async function uploadContainerFiles(kind, id, fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const btn = document.getElementById('cpUploadBtn');
    const originalHTML = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.classList.add('is-uploading');
        btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span> ${escapeHtml(t('workspaces.uploading', {}, 'Uploading…'))}`;
    }

    let failures = 0;
    for (const file of files) {
        try {
            await containerFilesApi(kind).upload(id, file);
        } catch (err) {
            failures++;
            console.error('Failed to upload file:', file.name, err);
            displayError(err, { action: t('errors.actions.uploadFile', {}, 'upload file') });
        }
    }

    if (btn && btn.isConnected) {
        btn.classList.remove('is-uploading');
        btn.innerHTML = originalHTML;
        btn.disabled = false;
    }
    const input = document.getElementById('cpFileInput');
    if (input) input.value = ''; // allow re-selecting the same file
    await loadContainerFiles(kind, id);

    const ok = files.length - failures;
    if (ok > 0) showToast(tp('workspaces.uploadedFilesToast', ok, {}, { one: 'Uploaded {count} file', other: 'Uploaded {count} files' }), { type: 'success' });
}

/**
 * Confirm and delete a single container file (from Drive + DB), then refresh.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 * @param {string} fileId
 * @param {string} filename
 */
async function deleteContainerFilePrompt(kind, id, fileId, filename) {
    const ok = await confirmDialog({
        title: t('workspaces.deleteFileTitle', {}, 'Delete file?'),
        body: kind === 'workspace'
            ? t('workspaces.deleteWorkspaceFileBody', { filename }, `"${filename}" will be removed from this workspace and from your Google Drive.`)
            : t('workspaces.deleteProjectFileBody', { filename }, `"${filename}" will be removed from this project and from your Google Drive.`),
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;
    try {
        await containerFilesApi(kind).delete(id, fileId);
    } catch (err) {
        console.error('Failed to delete file:', err);
        displayError(err, { action: t('errors.actions.deleteFile', {}, 'delete file') });
        return;
    }
    await loadContainerFiles(kind, id);
}

// This view owns the container page, so it registers the region repaint the
// seam exposes for it (see js/shell.js -> refreshContainerChats).
registerShell({ refreshContainerChats });
