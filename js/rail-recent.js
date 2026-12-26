/**
 * Recent & Pinned chats list inside the section rail (UIP-03 / QoL Pass 2).
 *
 * Shows any pinned chats first under a `Pinned` header, followed by the 8 most
 * recently active unpinned conversations across every home (Unfiled, Workspaces,
 * Projects) while keeping the active conversation visible if older than top 8.
 * Each row offers both a hover/focus `⋯` menu button and right-click context
 * menu (Pin / Unpin, Rename, Clear messages, Delete).
 */

import { state } from './state.js';
import { elements } from './dom.js';
import { UiPrefs } from './ui-prefs.js';
import { closeSidebar } from './sidebar.js';
import { personaAvatarHTML } from './persona-helpers.js';
import { escapeHtml } from './util/format.js';
import { t } from './i18n.js';
import { switchConversation, conversationActivityAt, showConversationMenu } from './views/chats.js';

const RECENT_LIMIT = 8;

const GROUP_FOLDER_SVG = '<svg class="rail-recent-group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V6.15C4 5.84 4.07 5.53 4.21 5.25L5.05 3.6H11.2L12.4 6H21C21.5523 6 22 6.44772 22 7V9V18C22 19.1046 21.1046 20 20 20H18"></path><path d="M17.2362 9H2.30925C1.64988 9 1.17099 9.62698 1.34449 10.2631L3.59806 18.5262C3.83537 19.3964 4.62569 20 5.52759 20H19.6908C20.3501 20 20.829 19.373 20.6555 18.7369L18.201 9.73688C18.0823 9.30182 17.6872 9 17.2362 9Z"></path></svg>';
const GROUP_CHATS_SVG = '<svg class="rail-recent-group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 14a2 2 0 0 1-2 2H8l-4 3.5V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"></path></svg>';
const PIN_SVG = '<svg class="rail-recent-group-icon rail-pin-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>';
const PRIVATE_SVG = '<svg class="rail-private-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';
const LOCK_SVG = '<svg class="rail-lock-svg" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';

function resolveContainer(convo) {
    const project = convo.projectId ? state.projects[convo.projectId] : null;
    const wsId = convo.workspaceId || project?.workspaceId || null;
    const workspace = wsId ? state.workspaces[wsId] : null;
    return { workspace, project };
}

function conversationHomeLabel(convo) {
    const { workspace, project } = resolveContainer(convo);
    if (workspace) {
        const wsName = workspace.name || t('rail.untitledWorkspace', {}, 'Untitled workspace');
        return project
            ? `${wsName} › ${project.name || t('rail.untitledProject', {}, 'Untitled project')}`
            : wsName;
    }
    return project
        ? (project.name || t('rail.untitledProject', {}, 'Untitled project'))
        : t('rail.unfiled', {}, 'Unfiled');
}

function compareByActivityDesc(a, b) {
    const diff = conversationActivityAt(b) - conversationActivityAt(a);
    if (diff !== 0) return diff;
    return (b.createdAt || 0) - (a.createdAt || 0);
}

function comparePinnedDesc(a, b) {
    const pinDiff = (b.pinnedAt || 0) - (a.pinnedAt || 0);
    if (pinDiff !== 0) return pinDiff;
    return compareByActivityDesc(a, b);
}

function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;');
}

function recentRowHTML(convo, { inPinnedGroup = false } = {}) {
    const title = (convo.title && convo.title !== 'New Chat')
        ? convo.title
        : t('chat.defaultTitle', {}, 'New Chat');
    const home = conversationHomeLabel(convo);
    const open = convo.id === state.activeConversationId;
    const v = state.ui.mainView || {};
    const viewingThis = open && v.type === 'chat' && v.id === convo.id;
    const ariaCurrent = open ? ` aria-current="${viewingThis ? 'page' : 'true'}"` : '';
    const persona = state.personas[convo.personaId];
    const pinnedClass = convo.pinnedAt ? ' is-pinned' : '';
    const flatPinClass = inPinnedGroup ? ' in-pinned-group' : '';
    const chatOptionsLabel = escapeAttr(t('rail.chatOptions', {}, 'Chat options'));
    const privateBadge = convo.isPrivate
        ? `<span class="chat-private-indicator" title="${escapeAttr(t('chats.privateBadgeTitle', {}, 'Private chat — excluded from memory extraction and chat reference'))}" aria-label="${escapeAttr(t('chats.privateAria', {}, 'Private chat'))}">${PRIVATE_SVG}</span>`
        : '';
    return `
        <div class="rail-chat-row${open ? ' open' : ''}${pinnedClass}${flatPinClass}" data-conversation-id="${escapeAttr(convo.id)}">
            <button
                class="rail-chat-main"
                type="button"
                data-conversation-id="${escapeAttr(convo.id)}"${ariaCurrent}
                title="${escapeAttr(`${title} · ${home}`)}">
                <span class="rail-chat-ava" aria-hidden="true">${personaAvatarHTML(persona)}</span>
                <span class="rail-chat-body">
                    <span class="rail-chat-title">${privateBadge}${escapeHtml(title)}</span>
                    <span class="rail-chat-ctx">${escapeHtml(home)}</span>
                </span>
            </button>
            <button
                class="rail-chat-menu-btn"
                type="button"
                data-rail-chat-menu="${escapeAttr(convo.id)}"
                title="${chatOptionsLabel}"
                aria-label="${chatOptionsLabel}">⋯</button>
        </div>`;
}

function wireListClick(listEl) {
    if (listEl.dataset.railRecentWired) return;
    listEl.dataset.railRecentWired = '1';
    listEl.addEventListener('click', (e) => {
        const menuBtn = e.target.closest('.rail-chat-menu-btn[data-rail-chat-menu]');
        if (menuBtn) {
            e.stopPropagation();
            showConversationMenu(menuBtn, menuBtn.dataset.railChatMenu);
            return;
        }
        const mainBtn = e.target.closest('.rail-chat-main[data-conversation-id]');
        if (!mainBtn) return;
        closeSidebar();
        switchConversation(mainBtn.dataset.conversationId);
    });
    listEl.addEventListener('contextmenu', (e) => {
        const row = e.target.closest('.rail-chat-row[data-conversation-id]');
        if (!row) return;
        e.preventDefault();
        showConversationMenu(row, row.dataset.conversationId, {
            point: { x: e.clientX, y: e.clientY },
        });
    });
}

/**
 * Render the rail's Pinned + Recent chats block from current state.
 */
export function renderRailRecent() {
    const wrap = elements.railRecent;
    const list = elements.railRecentList;
    if (!wrap || !list) return;

    wireListClick(list);

    const all = Object.values(state.conversations);
    if (all.length === 0) {
        wrap.hidden = true;
        list.innerHTML = '';
        return;
    }

    wrap.hidden = false;
    const pinned = all.filter(c => c.pinnedAt).sort(comparePinnedDesc);
    const unpinned = all.filter(c => !c.pinnedAt).sort(compareByActivityDesc);

    let pool = unpinned.slice(0, RECENT_LIMIT);

    // Always keep the currently open conversation visible in Recent if unpinned
    // and older than the 8 most recently active unpinned chats.
    const activeConvo = state.activeConversationId ? state.conversations[state.activeConversationId] : null;
    if (activeConvo && !activeConvo.pinnedAt && !pool.some(c => c.id === activeConvo.id)) {
        pool = [...unpinned.slice(0, RECENT_LIMIT - 1), activeConvo];
    }

    let html = '';
    const hasPinned = pinned.length > 0;
    if (elements.railRecentTitle) {
        elements.railRecentTitle.hidden = hasPinned;
    }
    list.setAttribute('aria-label', hasPinned
        ? t('rail.pinnedAndRecentAria', {}, 'Pinned and recent chats')
        : t('rail.recentAria', {}, 'Recent chats'));

    if (hasPinned) {
        html += `<div class="rail-recent-section-title rail-recent-pinned-title">${PIN_SVG}<span>${escapeHtml(t('rail.pinned', {}, 'Pinned'))}</span></div>`;
        html += pinned.map(c => recentRowHTML(c, { inPinnedGroup: true })).join('');
        if (pool.length > 0) {
            html += `<div class="rail-recent-section-title rail-recent-unpinned-title">${escapeHtml(t('rail.recent', {}, 'Recent'))}</div>`;
        }
    }

    if (pool.length === 0) {
        list.innerHTML = html;
        return;
    }

    const style = UiPrefs.get('recentStyle') === 'flat' ? 'flat' : 'grouped';
    if (style === 'flat') {
        html += pool.map(c => recentRowHTML(c)).join('');
        list.innerHTML = html;
        return;
    }

    // Group unpinned recent chats by Workspace (direct chats first, then each
    // Project as a subheader) plus an Unfiled group for chats without a workspace.
    const groups = new Map();
    for (const convo of pool) {
        const { workspace, project } = resolveContainer(convo);
        const key = workspace ? `ws:${workspace.id}` : '__unfiled__';
        if (!groups.has(key)) {
            groups.set(key, {
                name: workspace
                    ? (workspace.name || t('rail.untitledWorkspace', {}, 'Untitled workspace'))
                    : t('rail.unfiled', {}, 'Unfiled'),
                unfiled: !workspace,
                isLocked: Boolean(workspace?.isLocked),
                direct: [],
                projects: new Map(),
                latest: 0,
            });
        }
        const g = groups.get(key);
        const ts = conversationActivityAt(convo);
        if (ts > g.latest) g.latest = ts;

        if (project) {
            const pKey = project.id;
            if (!g.projects.has(pKey)) {
                g.projects.set(pKey, {
                    name: project.name || t('rail.untitledProject', {}, 'Untitled project'),
                    isLocked: Boolean(project.isLocked || workspace?.isLocked),
                    items: [],
                    latest: 0,
                });
            }
            const pg = g.projects.get(pKey);
            pg.items.push(convo);
            if (ts > pg.latest) pg.latest = ts;
        } else {
            g.direct.push(convo);
        }
    }

    const orderedGroups = [...groups.values()].sort((a, b) => b.latest - a.latest);
    for (const g of orderedGroups) {
        const icon = g.unfiled ? GROUP_CHATS_SVG : GROUP_FOLDER_SVG;
        const lockHtml = g.isLocked ? `<span class="container-lock-indicator">${LOCK_SVG}</span>` : '';
        html += `<div class="rail-recent-group-head">${icon}<span>${escapeHtml(g.name)}</span>${lockHtml}</div>`;
        if (g.direct.length > 0) {
            html += g.direct.slice().sort(compareByActivityDesc).map(c => recentRowHTML(c)).join('');
        }
        const orderedProjects = [...g.projects.values()].sort((a, b) => b.latest - a.latest);
        for (const p of orderedProjects) {
            const pLockHtml = p.isLocked ? ` <span class="container-lock-indicator">${LOCK_SVG}</span>` : '';
            html += `<div class="rail-recent-project-sub">› ${escapeHtml(p.name)}${pLockHtml}</div>`;
            html += p.items.slice().sort(compareByActivityDesc).map(c => recentRowHTML(c)).join('');
        }
    }
    list.innerHTML = html;
}
