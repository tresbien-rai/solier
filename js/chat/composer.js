/**
 * The composer's attachments (R-05, moved verbatim from main.js).
 *
 * Pending attachments before a send: their previews, removal, the IndexedDB
 * round trip that makes them survive a reload, the content blocks the request
 * body needs, and promoting a dropped text file into a working file. Plus the
 * textarea auto-resize.
 *
 * F-04 gives this module a second job — making the draft and the pending
 * attachments belong to a conversation instead of to the box — which is why it
 * is a module of its own rather than part of send.js.
 */

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { ImageStore } from '../util/image-store.js';
import { getFileIcon, getFileTypeLabel, getAttachmentMediaKind } from '../util/format.js';
import { blobToBase64 } from '../util/blob.js';
import { extractYouTubeUrls } from '../util/youtube.js';
import { extractWebUrls } from '../util/urls.js';
import {
    updateSendButtonState, getActiveModelConfig, getActiveModelCapabilities, getModelDisplayName,
} from '../model-layer.js';
import { checkAttachmentSupport } from '../util/model-rules.js';
import { t } from '../i18n.js';

/**
 * Per-conversation composer drafts (F-04).
 *
 * The draft and the pending attachments used to live only in the DOM and in
 * `state.pendingAttachments` — that is, they belonged to the input BOX rather
 * than to a conversation. Switching chats carried them along, so a half-typed
 * message could be sent to the wrong chat.
 *
 * Now the box is a view of the active conversation's draft: stash on the way
 * out, restore on the way in. Drafts are session-only and deliberately not
 * persisted; an unsent message is not something to resurrect on another device.
 *
 * Keyed by conversation id. The `null` key holds the draft for a chat that has
 * not been created yet (typing before the first send).
 */
const drafts = new Map();

/** Save the composer's current contents against a conversation id. */
export function stashDraft(conversationId) {
    const text = elements.messageInput ? elements.messageInput.value : '';
    const attachments = state.pendingAttachments || [];
    if (!text && attachments.length === 0) {
        drafts.delete(conversationId ?? null);
        return;
    }
    drafts.set(conversationId ?? null, { text, attachments });
}

/** Put a conversation's draft into the composer, or clear it if there is none. */
export function restoreDraft(conversationId) {
    const draft = drafts.get(conversationId ?? null) || { text: '', attachments: [] };
    if (elements.messageInput) {
        elements.messageInput.value = draft.text;
        autoResizeTextarea(elements.messageInput);
    }
    state.pendingAttachments = draft.attachments;
    dismissedYouTubeIds.clear();
    dismissedWebUrls.clear();
    lastAutoAttachedYouTube = null;
    lastAutoAttachedLink = null;
    renderAttachmentPreviews();
    syncYouTubeDetectBar();
    updateSendButtonState();
}

const MAX_WEB_LINKS_PER_MESSAGE = 3;

// YouTube video IDs & general web URLs dismissed in the current draft (MM-04 / WS-06b).
const dismissedYouTubeIds = new Set();
const dismissedWebUrls = new Set();
// Tracks the most recent auto-attached YouTube video or web link so we can offer
// a quiet "Keep as text" undo pill right above the composer.
let lastAutoAttachedYouTube = null;
let lastAutoAttachedLink = null;

/** Strip a matched URL string cleanly from the composer textarea. */
function stripUrlFromComposer(rawUrl) {
    if (!elements.messageInput || !rawUrl) return;
    const cleaned = elements.messageInput.value
        .replace(rawUrl, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^\s*\n/gm, (m, offset, str) => (offset === 0 || str.slice(0, offset).trim() === '' ? '' : m))
        .trim();
    elements.messageInput.value = cleaned;
    autoResizeTextarea(elements.messageInput);
}

/** Attach one normalized YouTube descriptor as a pending video card and strip its raw URL. */
function attachYouTubeDescriptor(yt) {
    const id = crypto.randomUUID();
    state.pendingAttachments.push({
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
    stripUrlFromComposer(yt.raw);
    return id;
}

/** Attach one normalized HTTP(S) link as a pending chip and strip its raw URL (WS-06b). */
function attachWebLinkDescriptor(link) {
    const id = crypto.randomUUID();
    state.pendingAttachments.push({
        id,
        type: 'web_link',
        mediaKind: 'web_link',
        url: link.url,
        host: link.host,
        label: link.label,
        fileName: link.label,
        source: 'user',
    });
    stripUrlFromComposer(link.raw);
    return id;
}

/**
 * When a user pastes a YouTube link into the composer on a video-capable model
 * (Gemini), automatically convert it into a YT attachment card and strip the
 * raw URL from the text field, leaving a quiet "Keep as text" undo chip.
 */
export function autoAttachPastedYouTubeUrls() {
    const caps = getActiveModelCapabilities();
    const text = elements.messageInput ? elements.messageInput.value : '';
    if (!caps?.video || !text) {
        syncYouTubeDetectBar();
        return;
    }

    const attachedIds = new Set(
        (state.pendingAttachments || [])
            .filter(a => a && a.type === 'youtube' && a.videoId)
            .map(a => a.videoId)
    );
    const candidates = extractYouTubeUrls(text).filter(
        yt => !attachedIds.has(yt.videoId) && !dismissedYouTubeIds.has(yt.videoId)
    );
    if (candidates.length === 0) {
        syncYouTubeDetectBar();
        return;
    }

    let last = null;
    for (const yt of candidates) {
        const id = attachYouTubeDescriptor(yt);
        last = { id, videoId: yt.videoId, raw: yt.raw || yt.url };
    }
    lastAutoAttachedYouTube = last;
    renderAttachmentPreviews();
    syncYouTubeDetectBar();
    updateSendButtonState();
}

/**
 * Auto-convert pasted URLs into composer chips: YouTube links take priority on
 * video-capable models (Gemini), while other `http(s)://` links become compact
 * `web_link` chips (up to MAX_WEB_LINKS_PER_MESSAGE per message).
 */
export function autoAttachPastedUrls() {
    const caps = getActiveModelCapabilities();
    let attachedAny = false;

    if (caps?.video) {
        const ytText = elements.messageInput ? elements.messageInput.value : '';
        if (ytText) {
            const attachedIds = new Set(
                (state.pendingAttachments || [])
                    .filter(a => a && a.type === 'youtube' && a.videoId)
                    .map(a => a.videoId)
            );
            const ytCandidates = extractYouTubeUrls(ytText).filter(
                yt => !attachedIds.has(yt.videoId) && !dismissedYouTubeIds.has(yt.videoId)
            );
            if (ytCandidates.length > 0) {
                let lastYt = null;
                for (const yt of ytCandidates) {
                    const id = attachYouTubeDescriptor(yt);
                    lastYt = { id, videoId: yt.videoId, raw: yt.raw || yt.url };
                }
                lastAutoAttachedYouTube = lastYt;
                attachedAny = true;
            }
        }
    }

    const linkText = elements.messageInput ? elements.messageInput.value : '';
    if (linkText) {
        const attachedWebUrls = new Set(
            (state.pendingAttachments || [])
                .filter(a => a && a.type === 'web_link' && a.url)
                .map(a => a.url)
        );
        const remainingSlots = Math.max(0, MAX_WEB_LINKS_PER_MESSAGE - attachedWebUrls.size);
        if (remainingSlots > 0) {
            const linkCandidates = extractWebUrls(linkText, { excludeYouTube: Boolean(caps?.video) })
                .filter(u => !attachedWebUrls.has(u.url) && !dismissedWebUrls.has(u.url))
                .slice(0, remainingSlots);
            if (linkCandidates.length > 0) {
                let lastLink = null;
                for (const link of linkCandidates) {
                    const id = attachWebLinkDescriptor(link);
                    lastLink = { id, url: link.url, raw: link.raw || link.url, host: link.host, label: link.label };
                }
                lastAutoAttachedLink = lastLink;
                attachedAny = true;
            }
        }
    }

    if (attachedAny) {
        renderAttachmentPreviews();
        updateSendButtonState();
    }
    syncYouTubeDetectBar();
}

/**
 * Show a quiet chip aligned directly above the composer whenever:
 * - A pasted YouTube/web link was just auto-converted (offers "Keep as text" undo), OR
 * - A typed YouTube/web URL is detected (offers attach action).
 */
export function syncYouTubeDetectBar() {
    const bar = elements.youtubeDetectBar;
    if (!bar) return;
    const caps = getActiveModelCapabilities();
    const text = elements.messageInput ? elements.messageInput.value : '';

    // Clear stale auto-attach undo state if the attachment was removed/sent.
    if (lastAutoAttachedYouTube) {
        const stillAttached = (state.pendingAttachments || []).some(a => a && a.id === lastAutoAttachedYouTube.id);
        if (!stillAttached || !caps?.video) {
            lastAutoAttachedYouTube = null;
        }
    }
    if (lastAutoAttachedLink) {
        const stillAttached = (state.pendingAttachments || []).some(a => a && a.id === lastAutoAttachedLink.id);
        if (!stillAttached) {
            lastAutoAttachedLink = null;
        }
    }

    if (caps?.video) {
        const attachedIds = new Set(
            (state.pendingAttachments || [])
                .filter(a => a && a.type === 'youtube' && a.videoId)
                .map(a => a.videoId)
        );
        const detected = text
            ? extractYouTubeUrls(text).find(yt => !attachedIds.has(yt.videoId) && !dismissedYouTubeIds.has(yt.videoId))
            : null;

        if (detected) {
            bar.hidden = false;

            const label = document.createElement('span');
            label.className = 'youtube-detect-label';
            label.textContent = t('composer.ytLinkDetected', { videoId: detected.videoId }, `YouTube link detected (${detected.videoId})`);

            const attachBtn = document.createElement('button');
            attachBtn.type = 'button';
            attachBtn.className = 'youtube-detect-btn primary';
            attachBtn.textContent = t('composer.attachAsVideo', {}, 'Attach as video');
            attachBtn.addEventListener('click', () => {
                attachYouTubeDescriptor(detected);
                lastAutoAttachedYouTube = null;
                renderAttachmentPreviews();
                syncYouTubeDetectBar();
                updateSendButtonState();
            });

            const dismissBtn = document.createElement('button');
            dismissBtn.type = 'button';
            dismissBtn.className = 'youtube-detect-btn';
            dismissBtn.textContent = t('composer.keepAsText', {}, 'Keep as text');
            dismissBtn.addEventListener('click', () => {
                dismissedYouTubeIds.add(detected.videoId);
                syncYouTubeDetectBar();
            });

            bar.replaceChildren(label, attachBtn, dismissBtn);
            return;
        }

        if (lastAutoAttachedYouTube) {
            const info = lastAutoAttachedYouTube;
            bar.hidden = false;

            const label = document.createElement('span');
            label.className = 'youtube-detect-label';
            label.textContent = t('composer.ytAttached', { videoId: info.videoId }, `Attached YouTube video (${info.videoId})`);

            const undoBtn = document.createElement('button');
            undoBtn.type = 'button';
            undoBtn.className = 'youtube-detect-btn';
            undoBtn.textContent = t('composer.keepAsText', {}, 'Keep as text');
            undoBtn.addEventListener('click', () => {
                dismissedYouTubeIds.add(info.videoId);
                lastAutoAttachedYouTube = null;
                state.pendingAttachments = state.pendingAttachments.filter(a => a && a.id !== info.id);
                if (elements.messageInput) {
                    const cur = elements.messageInput.value;
                    elements.messageInput.value = cur ? `${cur} ${info.raw}` : info.raw;
                    autoResizeTextarea(elements.messageInput);
                }
                renderAttachmentPreviews();
                syncYouTubeDetectBar();
                updateSendButtonState();
            });

            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'youtube-detect-btn';
            closeBtn.textContent = '×';
            closeBtn.title = t('common.dismiss', {}, 'Dismiss');
            closeBtn.setAttribute('aria-label', t('composer.dismissNotice', {}, 'Dismiss notice'));
            closeBtn.addEventListener('click', () => {
                lastAutoAttachedYouTube = null;
                syncYouTubeDetectBar();
            });

            bar.replaceChildren(label, undoBtn, closeBtn);
            return;
        }
    }

    if (lastAutoAttachedLink) {
        const info = lastAutoAttachedLink;
        bar.hidden = false;

        const label = document.createElement('span');
        label.className = 'youtube-detect-label';
        label.textContent = t('composer.linkAttached', { host: info.host }, `Attached link (${info.host})`);

        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'youtube-detect-btn';
        undoBtn.textContent = t('composer.keepAsText', {}, 'Keep as text');
        undoBtn.addEventListener('click', () => {
            dismissedWebUrls.add(info.url);
            lastAutoAttachedLink = null;
            state.pendingAttachments = state.pendingAttachments.filter(a => a && a.id !== info.id);
            if (elements.messageInput) {
                const cur = elements.messageInput.value;
                elements.messageInput.value = cur ? `${cur} ${info.raw}` : info.raw;
                autoResizeTextarea(elements.messageInput);
            }
            renderAttachmentPreviews();
            syncYouTubeDetectBar();
            updateSendButtonState();
        });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'youtube-detect-btn';
        closeBtn.textContent = '×';
        closeBtn.title = t('common.dismiss', {}, 'Dismiss');
        closeBtn.setAttribute('aria-label', t('composer.dismissNotice', {}, 'Dismiss notice'));
        closeBtn.addEventListener('click', () => {
            lastAutoAttachedLink = null;
            syncYouTubeDetectBar();
        });

        bar.replaceChildren(label, undoBtn, closeBtn);
        return;
    }

    const attachedWebUrls = new Set(
        (state.pendingAttachments || [])
            .filter(a => a && a.type === 'web_link' && a.url)
            .map(a => a.url)
    );
    const detectedLink = text && attachedWebUrls.size < MAX_WEB_LINKS_PER_MESSAGE
        ? extractWebUrls(text, { excludeYouTube: Boolean(caps?.video) }).find(
            u => !attachedWebUrls.has(u.url) && !dismissedWebUrls.has(u.url)
        )
        : null;

    if (detectedLink) {
        bar.hidden = false;

        const label = document.createElement('span');
        label.className = 'youtube-detect-label';
        label.textContent = t('composer.linkDetected', { host: detectedLink.host }, `Link detected (${detectedLink.host})`);

        const attachBtn = document.createElement('button');
        attachBtn.type = 'button';
        attachBtn.className = 'youtube-detect-btn primary';
        attachBtn.textContent = t('composer.attachLink', {}, 'Attach link');
        attachBtn.addEventListener('click', () => {
            attachWebLinkDescriptor(detectedLink);
            lastAutoAttachedLink = null;
            renderAttachmentPreviews();
            syncYouTubeDetectBar();
            updateSendButtonState();
        });

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'youtube-detect-btn';
        dismissBtn.textContent = t('composer.keepAsText', {}, 'Keep as text');
        dismissBtn.addEventListener('click', () => {
            dismissedWebUrls.add(detectedLink.url);
            syncYouTubeDetectBar();
        });

        bar.replaceChildren(label, attachBtn, dismissBtn);
        return;
    }

    bar.hidden = true;
    bar.replaceChildren();
}

/**
 * Drop a conversation's draft — called once its contents have been sent, so a
 * sent message never reappears as a draft.
 */
export function clearDraft(conversationId) {
    drafts.delete(conversationId ?? null);
}

/**
 * Whether a pending attachment should become a chat WORKING FILE (CF-02) rather
 * than a static inline attachment. Text/code/markdown qualify; images, audio,
 * and PDFs do not (images are vision content; PDFs need a binary upload path,
 * deferred). Mirrors the server's text allow-list intent — `getFileCategory`
 * buckets PDF as 'document' alongside text, so PDF is excluded explicitly.
 */
export function isTextWorkingFileUpload(att) {
    if (att.mimeType === 'application/pdf') return false;
    if (/\.pdf$/i.test(att.fileName || '')) return false;
    return att.type === 'code' || att.type === 'document';
}

/**
 * Turn text uploads into conversation working files (CF-02). Each is read as
 * text and POSTed to create a conversation file; on success it becomes a
 * 'created_file'-shaped attachment (same card + panel affordance as a
 * model-created file). On failure (Drive unavailable on dev login, transient
 * error) the upload is returned in `failed` so the caller can fall back to the
 * inline path — a file must never silently vanish.
 * @returns {Promise<{ created: Array, failed: Array }>}
 */
export async function createWorkingFilesFromUploads(conversationId, uploads) {
    const created = [];
    const failed = [];
    for (const att of uploads) {
        try {
            const text = await att.file.text();
            const rec = await API.conversations.files.create(conversationId, {
                filename: att.fileName,
                content: text,
                mimeType: att.mimeType || undefined,
            });
            const url = API.conversations.files.contentUrl(conversationId, rec.id);
            created.push({
                type: 'created_file',
                fileName: rec.filename,
                url,
                mimeType: rec.mimeType || att.mimeType || '',
                sizeBytes: rec.sizeBytes || att.fileSize || 0,
            });
        } catch (err) {
            console.error('Failed to create working file from upload:', err);
            failed.push(att);
        }
    }
    return { created, failed };
}

/**
 * Return the first pending attachment unsupported by the currently active
 * model, or null if every pending attachment is supported (MM-01).
 * @returns {{ att: Object, reason: string } | null}
 */
export function findUnsupportedPendingAttachment() {
    const caps = getActiveModelCapabilities();
    if (!caps) return null;
    const modelCfg = getActiveModelConfig();
    const modelLabel = getModelDisplayName(modelCfg.model) || t('common.currentModel', {}, 'the current model');
    for (const att of state.pendingAttachments || []) {
        const kind = att.mediaKind || getAttachmentMediaKind(att.fileName, att.mimeType);
        const res = checkAttachmentSupport(caps, kind, modelLabel);
        if (!res.supported) {
            const reason = res.reasonKey ? t(res.reasonKey, { model: modelLabel }, res.reason) : res.reason;
            return { att, reason };
        }
    }
    return null;
}

export function renderAttachmentPreviews() {
    const area = elements.attachmentPreviewArea;
    if (!area) return;

    area.innerHTML = '';

    if (state.pendingAttachments.length === 0) {
        area.style.display = 'none';
        return;
    }

    area.style.display = 'flex';
    const caps = getActiveModelCapabilities();
    const modelCfg = getActiveModelConfig();
    const modelLabel = getModelDisplayName(modelCfg.model) || t('common.currentModel', {}, 'the current model');

    state.pendingAttachments.forEach(att => {
        const kind = att.mediaKind || getAttachmentMediaKind(att.fileName, att.mimeType);
        const support = caps ? checkAttachmentSupport(caps, kind, modelLabel) : { supported: true };

        const item = document.createElement('div');
        item.className = `attachment-preview-item${support.supported ? '' : ' is-unsupported'}`;
        if (!support.supported && (support.reasonKey || support.reason)) {
            item.title = support.reasonKey
                ? t(support.reasonKey, { model: modelLabel }, support.reason)
                : support.reason;
        }

        const badge = document.createElement('span');
        badge.className = 'att-badge';
        badge.textContent = support.supported
            ? (att.type === 'youtube' ? 'YT' : att.type === 'web_link' ? 'LINK' : getFileTypeLabel(att.fileName, att.mimeType))
            : '!';
        item.appendChild(badge);

        if (att.type === 'image' && att.previewUrl) {
            const img = document.createElement('img');
            img.src = att.previewUrl;
            img.alt = att.fileName;
            item.appendChild(img);
        } else if (att.type === 'youtube' && att.thumbnailUrl) {
            const img = document.createElement('img');
            img.src = att.thumbnailUrl;
            img.alt = att.fileName || t('chat.youtubeVideo', {}, 'YouTube video');
            item.appendChild(img);
        } else if (att.type === 'web_link') {
            const iconDiv = document.createElement('div');
            iconDiv.className = 'att-icon att-icon--link';
            iconDiv.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>';
            item.appendChild(iconDiv);
        } else {
            const iconDiv = document.createElement('div');
            iconDiv.className = 'att-icon';
            iconDiv.textContent = getFileIcon(att.mimeType);
            item.appendChild(iconDiv);
        }

        const nameDiv = document.createElement('div');
        nameDiv.className = 'att-name';
        nameDiv.textContent = att.fileName;
        nameDiv.title = att.type === 'web_link' && att.url ? att.url : att.fileName;
        item.appendChild(nameDiv);

        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-attachment';
        removeBtn.textContent = '\u00D7';
        const removeTitle = t('composer.removeAttachment', {}, 'Remove attachment');
        removeBtn.title = removeTitle;
        removeBtn.setAttribute('aria-label', removeTitle);
        removeBtn.addEventListener('click', () => removeAttachment(att.id));
        item.appendChild(removeBtn);

        area.appendChild(item);
    });
}

export function removeAttachment(id) {
    const idx = state.pendingAttachments.findIndex(a => a.id === id);
    if (idx === -1) return;

    const att = state.pendingAttachments[idx];
    if (att.previewUrl) {
        URL.revokeObjectURL(att.previewUrl);
    }

    state.pendingAttachments.splice(idx, 1);
    renderAttachmentPreviews();
    syncYouTubeDetectBar();
    updateSendButtonState();
}

/**
 * Upload binary chat media attachments (images, PDFs, video, audio) directly
 * to Google Drive via multipart upload (MM-02). On success each attachment
 * becomes a cross-device Drive-backed media artifact (`fileId` + `url`); on
 * failure (e.g. dev login with no Drive token, transient error) it is returned
 * in `failed` so the caller can fall back to IndexedDB — nothing silently drops.
 * @returns {Promise<{ uploaded: Array, failed: Array }>}
 */
export async function uploadMediaAttachmentsToDrive(conversationId, uploads) {
    const uploaded = [];
    const failed = [];
    for (const att of uploads) {
        try {
            const rec = await API.conversations.files.upload(conversationId, att.file, att.fileName);
            if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
            const url = rec.url || API.conversations.files.contentUrl(conversationId, rec.id);
            const mediaKind = rec.mediaKind || att.mediaKind || getAttachmentMediaKind(rec.filename, rec.mimeType || att.mimeType);
            uploaded.push({
                id: att.id,
                type: att.type,
                mediaKind,
                fileId: rec.id,
                url,
                fileName: rec.filename || att.fileName,
                mimeType: rec.mimeType || att.mimeType || 'application/octet-stream',
                fileSize: rec.sizeBytes || att.fileSize || 0,
                source: 'user',
            });
        } catch (err) {
            console.warn('Drive media upload unavailable; falling back to local storage:', err?.message || err);
            failed.push(att);
        }
    }
    return { uploaded, failed };
}

/**
 * Convert a user message's Drive-backed media attachments into lightweight
 * `{ type: 'drive_media', ... }` content blocks ahead of its text (MM-02).
 * Returns the plain string unchanged when the message has no Drive media.
 */
export function buildDriveMediaMessageContent(textContent, attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return textContent;
    const refs = attachments.filter(
        a => a && ((a.type === 'youtube' && a.url) || (a.fileId && a.type !== 'created_file' && a.type !== 'tool_event'))
    );
    if (refs.length === 0) return textContent;

    const parts = refs.map(att => (
        att.type === 'youtube'
            ? { type: 'youtube_video', url: att.url, videoId: att.videoId }
            : {
                type: 'drive_media',
                fileId: att.fileId,
                filename: att.fileName,
                mimeType: att.mimeType,
                mediaKind: att.mediaKind || getAttachmentMediaKind(att.fileName, att.mimeType),
            }
    ));
    if (textContent) {
        parts.push({ type: 'text', text: textContent });
    }
    return parts;
}

export async function storeAttachmentsToIndexedDB(pendingAttachments) {
    const metadata = [];

    for (const att of pendingAttachments) {
        const storeKey = `attach_${crypto.randomUUID()}`;
        await ImageStore.store(storeKey, att.file);

        // Revoke preview URL
        if (att.previewUrl) {
            URL.revokeObjectURL(att.previewUrl);
        }

        metadata.push({
            id: att.id,
            type: att.type,
            mimeType: att.mimeType,
            fileName: att.fileName,
            fileSize: att.fileSize,
            imageStoreKey: storeKey
        });
    }

    return metadata;
}

/**
 * Build a content-block array (Anthropic-flavored) for a chat message that
 * includes attachments. The backend's Anthropic provider passes this through
 * verbatim; the Gemini provider translates it to Gemini's `parts` shape, so
 * a single client-side build path covers both providers.
 *
 * Note: base64 inflates payload size by ~33%. Express body limit is 10MB
 * server-side — large image batches may hit it. Multipart-upload support is
 * a future task.
 */
/**
 * Build content blocks for the user's message.
 *
 * @param {string} textContent
 * @param {Array} attachments
 * @param {string} [provider] - 'anthropic' | 'google' | 'openai'. Used only
 *   for audio gating today: Anthropic's API rejects audio content blocks,
 *   so we skip them for that provider. The block shape itself is
 *   Anthropic-flavored; the server-side Gemini provider translates it.
 */
export async function buildAttachmentContentBlocks(existingContent, attachments, provider) {
    // Preserve any `drive_media` blocks already placed on `existingContent`
    // (MM-02) while encoding local/IndexedDB fallback attachments as base64.
    const contentParts = [];
    let textContent = '';
    if (Array.isArray(existingContent)) {
        for (const part of existingContent) {
            if (part && part.type === 'text') {
                textContent = textContent ? `${textContent}\n${part.text}` : (part.text || '');
            } else if (part) {
                contentParts.push(part);
            }
        }
    } else if (typeof existingContent === 'string') {
        textContent = existingContent;
    }

    const seenDriveIds = new Set(
        contentParts.filter(p => p && p.type === 'drive_media' && p.fileId).map(p => p.fileId)
    );
    const seenYouTubeUrls = new Set(
        contentParts.filter(p => p && p.type === 'youtube_video' && p.url).map(p => p.url)
    );
    const seenWebLinkUrls = new Set(
        contentParts.filter(p => p && p.type === 'web_link' && p.url).map(p => p.url)
    );

    for (const att of attachments) {
        // YouTube URL video attachment (MM-04): native Gemini fileUri, zero Drive storage.
        if (att.type === 'youtube' && att.url) {
            if (!seenYouTubeUrls.has(att.url)) {
                seenYouTubeUrls.add(att.url);
                contentParts.push({ type: 'youtube_video', url: att.url, videoId: att.videoId });
            }
            continue;
        }
        // Pasted web link attachment (WS-06b): server pre-fetches latest turn only.
        if (att.type === 'web_link' && att.url) {
            if (!seenWebLinkUrls.has(att.url)) {
                seenWebLinkUrls.add(att.url);
                contentParts.push({ type: 'web_link', url: att.url, label: att.label || att.fileName });
            }
            continue;
        }
        // Drive-backed media (MM-02): emit lightweight reference; server loads bytes.
        if (att.fileId && att.type !== 'created_file' && att.type !== 'tool_event') {
            if (!seenDriveIds.has(att.fileId)) {
                seenDriveIds.add(att.fileId);
                contentParts.push({
                    type: 'drive_media',
                    fileId: att.fileId,
                    filename: att.fileName,
                    mimeType: att.mimeType,
                    mediaKind: att.mediaKind || getAttachmentMediaKind(att.fileName, att.mimeType),
                });
            }
            continue;
        }

        if (!att.imageStoreKey) continue;
        const blob = await ImageStore.getBlob(att.imageStoreKey);
        if (!blob) continue;

        if (att.type === 'image') {
            const base64 = await blobToBase64(blob);
            contentParts.push({
                type: 'image',
                source: { type: 'base64', media_type: att.mimeType, data: base64 }
            });
        } else if (att.mimeType === 'application/pdf') {
            const base64 = await blobToBase64(blob);
            contentParts.push({
                type: 'document',
                filename: att.fileName,
                source: { type: 'base64', media_type: att.mimeType, data: base64 }
            });
        } else if (att.type === 'video') {
            if (provider === 'google') {
                const base64 = await blobToBase64(blob);
                contentParts.push({
                    type: 'video',
                    source: { type: 'base64', media_type: att.mimeType, data: base64 }
                });
            }
        } else if (att.type === 'audio') {
            // Anthropic doesn't accept audio content blocks at all — skip.
            // Gemini does, via inline_data; the server-side Gemini provider
            // translates this block.
            if (provider === 'google') {
                const base64 = await blobToBase64(blob);
                contentParts.push({
                    type: 'audio',
                    source: { type: 'base64', media_type: att.mimeType, data: base64 }
                });
            }
        } else if (att.type === 'code' || att.type === 'document') {
            // Read text files as text and include inline
            const text = await blob.text();
            contentParts.push({
                type: 'text',
                text: `[File: ${att.fileName}]\n${text}`
            });
        }
    }

    // Add the user's text message
    if (textContent) {
        contentParts.push({ type: 'text', text: textContent });
    }

    return contentParts;
}

// ===== Utility Functions =====
export function autoResizeTextarea(textarea = elements.messageInput) {
    if (!textarea) return;
    // A textarea with no layout box (any ancestor display:none — the composer is
    // [hidden] on every non-chat view) reports scrollHeight 0. That is a failed
    // measurement, not a height: writing it back pinned the composer to 0px and
    // it stayed there once shown, leaving a padding-only sliver with the top of
    // the text clipped. Skip; syncChatChrome re-runs this when it reappears.
    if (textarea.getClientRects().length === 0) return;
    // Grow to fit content; CSS max-height caps it (then the textarea scrolls).
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
}
