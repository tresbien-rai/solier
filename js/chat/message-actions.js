/**
 * Message actions: copy, edit in place, delete, re-run.
 *
 * The per-message controls rendered by `messageActionsHTML` in js/util/markdown.js
 * and dispatched from one delegated listener on `#messagesContainer` — the buttons
 * are injected as message HTML, so they cannot be bound individually.
 *
 * WHY IT ARRIVES LATE. js/chat/thread.js's header explains that these stayed in
 * main.js "until js/chat/send.js lands", because a re-run re-enters the send path
 * and extracting them earlier would have meant importing back into main.js — the
 * cycle rule 3 of docs/design/REFACTOR_PLAN.md forbids. send.js landed in R-05 (#139)
 * and nobody came back for these, so they sat in the entry point as a parked
 * slice rather than a decision. This is that slice.
 *
 * The layering is the same as before, just enforced by the module graph now:
 * these sit ABOVE the send path (they call into it), which is why they are their
 * own module rather than part of thread.js — thread.js sits below send.js.
 *
 * `setupMessageActions()` owns the delegated listener, so the behaviour and its
 * wiring live together; main.js calls it once from setupEventListeners.
 */

import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { getActiveConversation, isArchivedConversation } from '../state.js';
import { ImageStore } from '../util/image-store.js';
import { confirmDialog } from '../components/dialogs.js';
import { displayError } from '../components/errors.js';
import { showToast } from '../components/toast.js';
import { ICON_SVG } from '../util/markdown.js';
import { saveConversations, renderConversation } from '../views/chats.js';
import { modelTagLabel } from './thread.js';
import { rerunFromMessage } from './send.js';
import { extractYouTubeUrls } from '../util/youtube.js';
import { extractWebUrls } from '../util/urls.js';
import { getActiveModelCapabilities } from '../model-layer.js';
import { formatMessageMetaRows } from '../util/message-meta.js';
import { formatMessageTimeDisplay } from '../util/time.js';
import { t } from '../i18n.js';

function closeAllMetaPopovers(restoreFocus = false) {
    const container = elements.messagesContainer;
    if (!container) return;
    let focusTarget = null;
    container.querySelectorAll('.message-meta-popover').forEach(pop => {
        const msgEl = pop.closest('.message');
        if (restoreFocus && !focusTarget && msgEl) {
            focusTarget = msgEl.querySelector('.message-action-btn[data-action="info"], .message-model-tag[data-action="info"]');
        }
        pop.remove();
    });
    container.querySelectorAll('.message.has-meta-open').forEach(msgEl => {
        msgEl.classList.remove('has-meta-open');
        msgEl.querySelectorAll('[data-action="info"]').forEach(t => t.setAttribute('aria-expanded', 'false'));
    });
    if (restoreFocus && focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus();
    }
}

function toggleMessageMetaPopover(messageDiv, msgIndex, triggerEl) {
    const existing = messageDiv.querySelector('.message-meta-popover');
    if (existing) {
        const wasSameTrigger = existing.dataset.trigger === (triggerEl?.classList.contains('message-model-tag') ? 'tag' : 'action');
        closeAllMetaPopovers(false);
        if (wasSameTrigger) return;
    } else {
        closeAllMetaPopovers(false);
    }

    const activeConvo = getActiveConversation();
    const msg = activeConvo?.messages?.[msgIndex];
    if (!msg) return;

    const modelId = msg.meta?.model || msg.model || null;
    const modelDisplayName = modelId ? modelTagLabel(modelId) : null;
    const timeFmt = Number.isFinite(msg.createdAt)
        ? formatMessageTimeDisplay(msg.createdAt, { messageTimeZone: msg.timezone || null })
        : null;
    const { rows, isLegacyEmpty } = formatMessageMetaRows(msg, {
        modelDisplayName,
        timeDisplay: timeFmt ? timeFmt.full : null,
    });

    const isTopTrigger = Boolean(triggerEl?.classList.contains('message-model-tag'));
    const popover = document.createElement('div');
    popover.className = `message-meta-popover ${isTopTrigger ? 'is-top' : 'is-bottom'}`;
    popover.dataset.trigger = isTopTrigger ? 'tag' : 'action';
    popover.setAttribute('role', 'dialog');
    const detailsTitle = t('meta.title', {}, 'Message details');
    popover.setAttribute('aria-label', detailsTitle);

    const header = document.createElement('div');
    header.className = 'message-meta-header';
    const title = document.createElement('span');
    title.className = 'message-meta-title';
    title.textContent = detailsTitle;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'message-meta-close';
    closeBtn.textContent = '×';
    closeBtn.title = t('common.close', {}, 'Close');
    closeBtn.setAttribute('aria-label', t('meta.closeDetails', {}, 'Close details'));
    closeBtn.addEventListener('click', () => closeAllMetaPopovers(true));
    header.replaceChildren(title, closeBtn);
    popover.appendChild(header);

    if (isLegacyEmpty) {
        const empty = document.createElement('p');
        empty.className = 'message-meta-empty';
        empty.textContent = t('meta.empty', {}, 'No model or usage details were recorded for this message.');
        popover.appendChild(empty);
    } else {
        const list = document.createElement('dl');
        list.className = 'message-meta-list';
        for (const row of rows) {
            const dt = document.createElement('dt');
            dt.textContent = row.label;
            const dd = document.createElement('dd');
            const valSpan = document.createElement('span');
            valSpan.className = 'message-meta-val';
            valSpan.textContent = row.value;
            dd.appendChild(valSpan);
            if (row.detail) {
                const code = document.createElement('code');
                code.className = 'message-meta-sub';
                code.textContent = row.detail;
                dd.appendChild(code);
            }
            list.appendChild(dt);
            list.appendChild(dd);
        }
        popover.appendChild(list);
    }

    messageDiv.classList.add('has-meta-open');
    messageDiv.querySelectorAll('[data-action="info"]').forEach(t => {
        t.setAttribute('aria-expanded', 'true');
    });

    if (isTopTrigger) {
        const labelEl = messageDiv.querySelector(':scope > .message-label');
        if (labelEl) labelEl.insertAdjacentElement('afterend', popover);
        else messageDiv.prepend(popover);
    } else {
        const actionsEl = messageDiv.querySelector(':scope > .message-actions');
        if (actionsEl) messageDiv.insertBefore(popover, actionsEl);
        else messageDiv.appendChild(popover);
    }
}

/** Bind the delegated click handler for every message's action buttons. */
export function setupMessageActions() {
    elements.messagesContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.message-action-btn, .message-model-tag');
        if (!btn) return;
        const messageDiv = btn.closest('.message');
        if (!messageDiv) return;
        const action = btn.dataset.action;
        const msgIndex = parseInt(messageDiv.dataset.msgIndex, 10);
        if (isNaN(msgIndex)) return;
        handleMessageAction(messageDiv, action, msgIndex, btn);
    });

    document.addEventListener('click', (e) => {
        if (e.target.closest('.message-meta-popover, [data-action="info"]')) return;
        closeAllMetaPopovers(false);
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && elements.messagesContainer?.querySelector('.message-meta-popover')) {
            closeAllMetaPopovers(true);
        }
    });
}

export function handleMessageAction(messageDiv, action, msgIndex, triggerEl = null) {
    switch (action) {
        case 'copy':
            copyMessageText(msgIndex, triggerEl);
            break;
        case 'edit':
            closeAllMetaPopovers(false);
            editMessageInPlace(messageDiv, msgIndex);
            break;
        case 'delete':
            closeAllMetaPopovers(false);
            deleteMessage(msgIndex);
            break;
        case 'rerun':
            closeAllMetaPopovers(false);
            rerunFromMessage(msgIndex);
            break;
        case 'info':
            toggleMessageMetaPopover(messageDiv, msgIndex, triggerEl);
            break;
    }
}

export function copyMessageText(msgIndex, triggerEl = null) {
    const activeConvo = getActiveConversation();
    if (!activeConvo || !activeConvo.messages[msgIndex]) return;

    const text = activeConvo.messages[msgIndex].content;
    navigator.clipboard.writeText(text).then(() => {
        if (triggerEl) {
            triggerEl.classList.add('copied');
            triggerEl.innerHTML = ICON_SVG.check;
            const copiedLabel = t('common.copied', {}, 'Copied');
            triggerEl.title = copiedLabel;
            triggerEl.setAttribute('aria-label', copiedLabel);
            clearTimeout(triggerEl._copyResetTimer);
            triggerEl._copyResetTimer = setTimeout(() => {
                triggerEl.classList.remove('copied');
                triggerEl.innerHTML = ICON_SVG.copy;
                const copyLabel = t('common.copy', {}, 'Copy');
                triggerEl.title = copyLabel;
                triggerEl.setAttribute('aria-label', copyLabel);
            }, 1500);
        } else {
            showToast(t('chat.copiedToast', {}, 'Copied to clipboard'), { type: 'success' });
        }
    }).catch(err => {
        console.error('Failed to copy:', err);
        showToast(t('chat.copyFailedToast', {}, 'Copy failed'), { type: 'error' });
    });
}

export async function deleteMessage(msgIndex) {
    const activeConvo = getActiveConversation();
    if (!activeConvo || !activeConvo.messages[msgIndex] || isArchivedConversation(activeConvo)) return;

    const ok = await confirmDialog({
        title: t('chat.deleteMessageTitle', {}, 'Delete message?'),
        body: t('chat.deleteMessageBody', {}, "This message will be removed from the conversation. This can't be undone."),
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    // Confirming is async now — re-check that the message is still there and
    // that we're still looking at the same conversation.
    if (getActiveConversation() !== activeConvo || !activeConvo.messages[msgIndex]) return;

    const msg = activeConvo.messages[msgIndex];

    // Server-side delete first so failure can short-circuit before the local
    // mutation. If the message has no id yet, its persistMessage POST never
    // completed (e.g., still in flight / failed). In that case it doesn't
    // exist server-side and a local-only delete is correct.
    if (msg.id) {
        try {
            await API.messages.delete(activeConvo.id, msg.id);
        } catch (err) {
            console.error('Failed to delete message:', err);
            displayError(err, { action: t('errors.actions.deleteMessage', {}, 'delete message') });
            return;
        }
    }

    // Clean up any attachments from IndexedDB
    if (msg.attachments && msg.attachments.length > 0) {
        msg.attachments.forEach(att => {
            if (att.imageStoreKey) {
                ImageStore.delete(att.imageStoreKey);
            }
        });
    }

    activeConvo.messages.splice(msgIndex, 1);
    activeConvo.updatedAt = Date.now();
    saveConversations();
    renderConversation();
}

const MAX_EDIT_WEB_LINKS = 3;
const GLOBE_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>';
const VIDEO_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';

function stripUrlFromEditText(text, rawUrl) {
    if (!text || !rawUrl) return text;
    return text
        .replace(rawUrl, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^\s*\n/gm, (m, offset, str) => (offset === 0 || str.slice(0, offset).trim() === '' ? '' : m))
        .trim();
}

function makeEditButton(label, cls, onClick, attrs = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cls;
    btn.textContent = label;
    for (const [k, v] of Object.entries(attrs)) btn.setAttribute(k, v);
    btn.addEventListener('click', onClick);
    return btn;
}

export function editMessageInPlace(messageDiv, msgIndex) {
    const activeConvo = getActiveConversation();
    if (!activeConvo || !activeConvo.messages[msgIndex] || isArchivedConversation(activeConvo)) return;

    const msg = activeConvo.messages[msgIndex];
    const isUser = msg.role === 'user';
    // A reply that ran tools is split into several .message-content segments
    // with tool cards between them, so the body is every segment AND every
    // card — not just the first content div. Editing has to take over the whole
    // body, or the textarea (which holds the FULL text) would sit above the
    // leftover trailing segments and duplicate them on save.
    const bodyNodes = Array.from(messageDiv.querySelectorAll('.message-content, .message-attachments'));
    const contentDiv = bodyNodes[0] || messageDiv.querySelector('.message-content');
    const actionsDiv = messageDiv.querySelector('.message-actions');
    if (!contentDiv) return;

    // Hide actions while editing
    if (actionsDiv) actionsDiv.style.display = 'none';

    // Store original content for cancel
    const originalContent = msg.content;
    // Everything after the first node is hidden for the duration; save and
    // cancel both repaint from state, which restores the real structure.
    bodyNodes.slice(1).forEach(n => { n.style.display = 'none'; });

    // Replace content with textarea
    const editContainer = document.createElement('div');
    editContainer.className = 'message-edit-container';

    const textarea = document.createElement('textarea');
    textarea.className = 'message-edit-textarea';
    textarea.value = originalContent;

    const buttonsDiv = document.createElement('div');
    buttonsDiv.className = 'message-edit-actions';
    const cancelBtn = makeEditButton(t('common.cancel', {}, 'Cancel'), 'message-edit-cancel', () => renderConversation());
    const saveBtn = makeEditButton(t('common.save', {}, 'Save'), 'message-edit-save', () => {});
    buttonsDiv.replaceChildren(cancelBtn, saveBtn);

    editContainer.appendChild(textarea);

    // User-message inline link editing state (assistant messages stay text-only).
    const editAttachments = isUser ? (msg.attachments || []).map(a => ({ ...a })) : null;
    const dismissedEditUrls = new Set();
    const dismissedEditYtIds = new Set();
    let lastEditAutoLink = null;
    let lastEditAutoYt = null;
    let linksDiv = null;
    let detectBar = null;

    const resizeTextarea = () => {
        textarea.style.height = 'auto';
        textarea.style.height = textarea.scrollHeight + 'px';
    };

    const addYouTubeAttachment = (yt) => {
        const id = crypto.randomUUID();
        editAttachments.push({
            id,
            type: 'youtube',
            mediaKind: 'video',
            url: yt.url,
            videoId: yt.videoId,
            thumbnailUrl: yt.thumbnailUrl,
            fileName: `YouTube · ${yt.videoId}`,
            mimeType: 'video/mp4',
            source: 'user',
        });
        textarea.value = stripUrlFromEditText(textarea.value, yt.raw);
        resizeTextarea();
        return id;
    };

    const addWebLinkAttachment = (link) => {
        const id = crypto.randomUUID();
        editAttachments.push({
            id,
            type: 'web_link',
            mediaKind: 'web_link',
            url: link.url,
            host: link.host,
            label: link.label,
            fileName: link.label,
            source: 'user',
        });
        textarea.value = stripUrlFromEditText(textarea.value, link.raw);
        resizeTextarea();
        return id;
    };

    const renderEditLinks = () => {
        if (!linksDiv) return;
        const linkAtts = editAttachments.filter(a => a && (a.type === 'web_link' || a.type === 'youtube'));
        if (linkAtts.length === 0) {
            linksDiv.hidden = true;
            linksDiv.replaceChildren();
            return;
        }
        linksDiv.hidden = false;
        const chips = linkAtts.map((att) => {
            const chip = document.createElement('div');
            chip.className = 'message-edit-link-chip';

            const icon = document.createElement('span');
            icon.className = 'message-edit-link-icon';
            icon.innerHTML = att.type === 'youtube' ? VIDEO_ICON_SVG : GLOBE_ICON_SVG;

            const label = document.createElement('span');
            label.className = 'message-edit-link-label';
            label.textContent = att.label || att.fileName || att.host || att.url;
            if (att.url) label.title = att.url;

            const removeLinkLabel = t('composer.removeLink', {}, 'Remove link');
            const rm = makeEditButton('×', 'message-edit-link-remove', () => {
                const idx = att.id
                    ? editAttachments.findIndex(a => a && a.id === att.id)
                    : editAttachments.indexOf(att);
                if (idx !== -1) editAttachments.splice(idx, 1);
                if (att.type === 'youtube' && att.videoId) dismissedEditYtIds.add(att.videoId);
                if (att.type === 'web_link' && att.url) dismissedEditUrls.add(att.url);
                renderEditLinks();
                syncEditDetectBar();
                textarea.focus();
            }, { 'aria-label': removeLinkLabel, title: removeLinkLabel });

            chip.replaceChildren(icon, label, rm);
            return chip;
        });
        linksDiv.replaceChildren(...chips);
    };

    const syncEditDetectBar = () => {
        if (!detectBar) return;
        const caps = getActiveModelCapabilities();
        if (lastEditAutoYt && (!caps?.video || !editAttachments.some(a => a && a.id === lastEditAutoYt.id))) {
            lastEditAutoYt = null;
        }
        if (lastEditAutoLink && !editAttachments.some(a => a && a.id === lastEditAutoLink.id)) {
            lastEditAutoLink = null;
        }

        if (caps?.video && lastEditAutoYt) {
            const info = lastEditAutoYt;
            const lbl = document.createElement('span');
            lbl.className = 'youtube-detect-label';
            lbl.textContent = t('composer.ytAttached', { videoId: info.videoId }, `Attached YouTube video (${info.videoId})`);
            const undo = makeEditButton(t('composer.keepAsText', {}, 'Keep as text'), 'youtube-detect-btn', () => {
                dismissedEditYtIds.add(info.videoId);
                lastEditAutoYt = null;
                const idx = editAttachments.findIndex(a => a && a.id === info.id);
                if (idx !== -1) editAttachments.splice(idx, 1);
                textarea.value = textarea.value ? `${textarea.value} ${info.raw}` : info.raw;
                resizeTextarea();
                renderEditLinks();
                syncEditDetectBar();
            });
            const close = makeEditButton('×', 'youtube-detect-btn', () => {
                lastEditAutoYt = null;
                syncEditDetectBar();
            }, { title: t('common.dismiss', {}, 'Dismiss'), 'aria-label': t('composer.dismissNotice', {}, 'Dismiss notice') });
            detectBar.hidden = false;
            detectBar.replaceChildren(lbl, undo, close);
            return;
        }

        if (lastEditAutoLink) {
            const info = lastEditAutoLink;
            const lbl = document.createElement('span');
            lbl.className = 'youtube-detect-label';
            lbl.textContent = t('composer.linkAttached', { host: info.host }, `Attached link (${info.host})`);
            const undo = makeEditButton(t('composer.keepAsText', {}, 'Keep as text'), 'youtube-detect-btn', () => {
                dismissedEditUrls.add(info.url);
                lastEditAutoLink = null;
                const idx = editAttachments.findIndex(a => a && a.id === info.id);
                if (idx !== -1) editAttachments.splice(idx, 1);
                textarea.value = textarea.value ? `${textarea.value} ${info.raw}` : info.raw;
                resizeTextarea();
                renderEditLinks();
                syncEditDetectBar();
            });
            const close = makeEditButton('×', 'youtube-detect-btn', () => {
                lastEditAutoLink = null;
                syncEditDetectBar();
            }, { title: t('common.dismiss', {}, 'Dismiss'), 'aria-label': t('composer.dismissNotice', {}, 'Dismiss notice') });
            detectBar.hidden = false;
            detectBar.replaceChildren(lbl, undo, close);
            return;
        }

        const attachedUrls = new Set(editAttachments.filter(a => a && a.type === 'web_link' && a.url).map(a => a.url));
        const detected = textarea.value && attachedUrls.size < MAX_EDIT_WEB_LINKS
            ? extractWebUrls(textarea.value, { excludeYouTube: Boolean(caps?.video) }).find(
                u => !attachedUrls.has(u.url) && !dismissedEditUrls.has(u.url)
            )
            : null;

        if (detected) {
            const lbl = document.createElement('span');
            lbl.className = 'youtube-detect-label';
            lbl.textContent = t('composer.linkDetected', { host: detected.host }, `Link detected (${detected.host})`);
            const attach = makeEditButton(t('composer.attachLink', {}, 'Attach link'), 'youtube-detect-btn primary', () => {
                addWebLinkAttachment(detected);
                renderEditLinks();
                syncEditDetectBar();
            });
            const keep = makeEditButton(t('composer.keepAsText', {}, 'Keep as text'), 'youtube-detect-btn', () => {
                dismissedEditUrls.add(detected.url);
                syncEditDetectBar();
            });
            detectBar.hidden = false;
            detectBar.replaceChildren(lbl, attach, keep);
            return;
        }

        detectBar.hidden = true;
        detectBar.replaceChildren();
    };

    if (isUser) {
        linksDiv = document.createElement('div');
        linksDiv.className = 'message-edit-links';
        linksDiv.hidden = true;
        detectBar = document.createElement('div');
        detectBar.className = 'message-edit-detect-bar';
        detectBar.hidden = true;
        editContainer.appendChild(linksDiv);
        editContainer.appendChild(detectBar);
        renderEditLinks();

        textarea.addEventListener('paste', () => {
            setTimeout(() => {
                const caps = getActiveModelCapabilities();
                let changed = false;

                if (caps?.video && textarea.value) {
                    const ytIds = new Set(editAttachments.filter(a => a && a.type === 'youtube' && a.videoId).map(a => a.videoId));
                    const ytCands = extractYouTubeUrls(textarea.value).filter(yt => !ytIds.has(yt.videoId) && !dismissedEditYtIds.has(yt.videoId));
                    if (ytCands.length > 0) {
                        for (const yt of ytCands) {
                            const id = addYouTubeAttachment(yt);
                            lastEditAutoYt = { id, videoId: yt.videoId, raw: yt.raw || yt.url };
                        }
                        changed = true;
                    }
                }

                if (textarea.value) {
                    const attachedUrls = new Set(editAttachments.filter(a => a && a.type === 'web_link' && a.url).map(a => a.url));
                    const slots = Math.max(0, MAX_EDIT_WEB_LINKS - attachedUrls.size);
                    if (slots > 0) {
                        const cands = extractWebUrls(textarea.value, { excludeYouTube: Boolean(caps?.video) })
                            .filter(u => !attachedUrls.has(u.url) && !dismissedEditUrls.has(u.url))
                            .slice(0, slots);
                        if (cands.length > 0) {
                            for (const link of cands) {
                                const id = addWebLinkAttachment(link);
                                lastEditAutoLink = { id, url: link.url, raw: link.raw || link.url, host: link.host, label: link.label };
                            }
                            changed = true;
                        }
                    }
                }

                if (changed) renderEditLinks();
                syncEditDetectBar();
            }, 0);
        });

        textarea.addEventListener('input', () => {
            resizeTextarea();
            syncEditDetectBar();
        });
    } else {
        textarea.addEventListener('input', resizeTextarea);
    }

    editContainer.appendChild(buttonsDiv);
    contentDiv.replaceWith(editContainer);

    resizeTextarea();
    textarea.focus();

    // Save handler
    saveBtn.addEventListener('click', async () => {
        const trimmed = textarea.value.trim();
        const atts = isUser ? editAttachments : null;
        if (!trimmed && (!atts || atts.length === 0)) return;
        const newContent = trimmed || (atts.every(a => a.type === 'web_link') ? '(attached link)' : '(attached files)');

        // Persist to server first. If the message hasn't been POSTed yet
        // (no id), there's nothing to update — the in-memory edit is enough
        // and the eventual persistMessage in appendMessage hasn't completed.
        if (msg.id) {
            try {
                const payload = isUser ? { content: newContent, attachments: atts } : { content: newContent };
                await API.messages.update(activeConvo.id, msg.id, payload);
            } catch (err) {
                console.error('Failed to update message:', err);
                displayError(err, { action: t('errors.actions.saveEdit', {}, 'save edit') });
                return;
            }
        }

        // Update conversation data
        msg.content = newContent;
        if (isUser) msg.attachments = atts;
        activeConvo.updatedAt = Date.now();
        saveConversations();

        // Repaint from state rather than patching this one node back: the
        // message may be several segments with tool cards between them, and
        // only a full render reproduces that structure at the right offsets.
        renderConversation();
    });
}
