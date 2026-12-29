/**
 * The send path (R-05, moved verbatim from main.js).
 *
 * Building a request, calling the provider (streaming and not), rendering the
 * reply as it arrives, live tool activity, re-runs and retries, and stopping a
 * turn.
 *
 * BUG 1 WAS FIXED HERE (F-03). This code used to store a raw DOM node in
 * `state.streamingMessageDiv` and write into it for the whole response — a DOM
 * pointer held across an await, which rule 1 forbids. Navigating away detached
 * that node and the rest of the reply went into an orphan.
 *
 * Now `state.streamingAccumulator` plus `state.streamingConversationId` are the
 * truth, and the bubble is RE-DERIVED on each use via `streamingBubble()`. If
 * the chat is not the view on screen there is simply nothing to paint into: the
 * turn keeps running, state keeps accumulating, and renderChatThread() paints
 * the live bubble when the user returns.
 */

import { state, getActiveConversation, getConversationPersona, isArchivedConversation } from '../state.js';
import { assemblePersonaPrompt } from '../persona-sections.js';
import { elements, getChatScroller, scrollToBottom, scrollToBottomIfPinned, isPinnedToBottom } from '../dom.js';
import { API } from '../api-client.js';
import { CONFIG } from '../config.js';
import { getActiveModelConfig, hasActiveModel, getPersonaPinStatus, updateSendButtonState, paramSupported } from '../model-layer.js';
import { personaDisplayName } from '../persona-helpers.js';
import { createConversation, renderConversation, maybeAutoTitle } from '../views/chats.js';
import { renderRail } from '../shell.js';
import { UiPrefs } from '../ui-prefs.js';
import { renderMarkdown, messageActionsHTML } from '../util/markdown.js';
import { FilePanel } from '../file-panel/index.js';
import { ImageStore } from '../util/image-store.js';
import { withToolTrail } from '../util/tool-trail.js';
import { getClientTimeZone } from '../util/time.js';
import { personaLocationAwarenessEnabled, syncLocationIndicator } from '../router.js';
import { getActiveClientLocation, maybeRefreshStaleDeviceLocation } from '../location-store.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { t, tp } from '../i18n.js';
import {
    appendMessage, persistMessage, showTypingIndicator, hideTypingIndicator,
    toolEventToAttachment, truncateMessagesFrom, createModelTagButton,
    renderMessageAttachments, buildCreatedFileCard, buildMemoryWriteCard,
    isMemoryWriteCardAttachment, isLockedAccessCardAttachment, buildLockedAccessCard,
    sanitizeLockedPrompt, lockedPromptKey, syncVisibleLockedAccessCards,
    refreshMemoryOwnerCounts, displayOffsetFor,
    streamingBubble, paintStreamingBubble,
    renderStreamingContent, threadIsVisible, renderChatThread, streamingDisplayText,
    renderMessageBody,
} from './thread.js';
import { formatMessageTimeDisplay } from '../util/time.js';
import { summarizeThinkingSetting, extractStreamUsageDelta } from '../util/message-meta.js';
import { buildToolRunDisclosure, updateToolRunDisclosure } from './tool-progress.js';
import { buildSourcesDisclosure } from './sources.js';
import {
    detectDeclaredExpression, setExpression, settleGeneratingExpression,
    stripExpressionTag, stripPrefillText, withExpressionPrefix, } from './expressions.js';
import { createInlineAvatarEl } from '../avatar.js';
import {
    buildAttachmentContentBlocks, storeAttachmentsToIndexedDB, renderAttachmentPreviews,
    isTextWorkingFileUpload, createWorkingFilesFromUploads, clearDraft,
    findUnsupportedPendingAttachment, uploadMediaAttachmentsToDrive, buildDriveMediaMessageContent,
    syncYouTubeDetectBar,
} from './composer.js';
import { updateStatusBar } from '../status-bar.js';
import { loadUsage } from '../views/usage-panel.js';
import { schedulePostChatMemoryExtraction, deferOrCancelPostChatExtraction } from './memory-bg.js';

// Monotonic token so a slow aux-model expression response from a previous turn
// can never overwrite `generating` or a newer turn's expression.
let auxExpressionSeq = 0;

function shouldUseAuxExpressions() {
    const aux = state.settings.auxModel;
    return Boolean(state.settings.auxExpressions && aux && aux.provider && aux.model && state.apiKeyStatus[aux.provider]?.hasKey);
}

/**
 * Update an already-rendered assistant message's inline avatar & dataset.expression
 * after an async aux-model expression resolves.
 */
function updateRenderedMessageExpression(convoId, msgIndex, exprName) {
    if (!threadIsVisible(convoId) || !Number.isInteger(msgIndex) || msgIndex < 0) return;
    const msgEl = elements.messagesContainer?.querySelector(`.message.assistant[data-msg-index="${msgIndex}"]`);
    if (!msgEl) return;
    msgEl.dataset.expression = exprName;
    const rowEl = msgEl.closest('.message-row');
    const gutterSlot = rowEl?.querySelector(':scope > .inline-avatar-gutter');
    if (gutterSlot) {
        const el = createInlineAvatarEl('assistant', exprName, { isHeader: false });
        if (el) gutterSlot.replaceChildren(el);
    }
    const headerSlot = msgEl.querySelector(':scope > .message-label > .inline-avatar-header-slot');
    if (headerSlot) {
        const el = createInlineAvatarEl('assistant', exprName, { isHeader: true });
        if (el) headerSlot.replaceChildren(el);
    }
}

/**
 * Resolve the avatar pose for a completed assistant reply. Uses any expression
 * declared inline by the main model first; otherwise delegates to the aux
 * model when opted in, or settles `generating` back to neutral.
 * @param {string} rawText
 * @param {string|null} targetConvoId
 * @param {{ msg?: Object|null, msgIndex?: number }} [opts]
 */
async function applyReplyExpression(rawText, targetConvoId, { msg = null, msgIndex = -1 } = {}) {
    const declared = detectDeclaredExpression(rawText);
    if (declared) {
        if (msg) {
            msg.meta = { ...(msg.meta || {}), expression: declared };
        }
        if (targetConvoId && state.activeConversationId !== targetConvoId) {
            settleGeneratingExpression();
            return;
        }
        await setExpression(declared);
        return;
    }

    if (targetConvoId && shouldUseAuxExpressions()) {
        const convo = state.conversations[targetConvoId] || getActiveConversation();
        const persona = getConversationPersona(convo);
        const expressionNames = Object.keys(persona ? persona.expressions || {} : {})
            .filter(name => name !== CONFIG.generatingExpression);

        if (expressionNames.length === 0) {
            settleGeneratingExpression();
            return;
        }

        const seq = ++auxExpressionSeq;
        const personaPrompt = persona ? assemblePersonaPrompt(persona) : '';
        (async () => {
            let picked = null;
            try {
                const res = await API.conversations.expression(targetConvoId, {
                    personaPrompt,
                    expressionNames,
                    ...(msg?.id ? { messageId: msg.id } : {}),
                });
                picked = res && res.expression ? res.expression : null;
            } catch (err) {
                console.warn('Aux expression request failed:', err);
            }
            if (picked && msg) {
                msg.meta = { ...(msg.meta || {}), expression: picked };
                updateRenderedMessageExpression(targetConvoId, msgIndex, picked);
            }
            if (seq !== auxExpressionSeq) return;
            if (state.activeConversationId !== targetConvoId) {
                settleGeneratingExpression();
                return;
            }
            if (picked) {
                await setExpression(picked);
            }
            settleGeneratingExpression();
            loadUsage(targetConvoId).then((current) => {
                if (!current) return;
                state.estimatedTokens = 0;
                updateStatusBar();
            });
        })();
        return;
    }

    settleGeneratingExpression();
}

function snapshotTurnOnceGrants(convoId) {
    const grants = convoId ? state.conversations[convoId]?.lockedContainerGrants : null;
    if (!grants) return null;
    const workspaces = {};
    const projects = {};
    let hasOnce = false;
    for (const [k, v] of Object.entries(grants.workspaces || {})) {
        if (v === 'once') {
            workspaces[k] = 'once';
            hasOnce = true;
        }
    }
    for (const [k, v] of Object.entries(grants.projects || {})) {
        if (v === 'once') {
            projects[k] = 'once';
            hasOnce = true;
        }
    }
    return hasOnce ? { workspaces, projects } : null;
}

function consumeLocalOnceGrants(convoId, onceSnapshot) {
    if (!convoId || !onceSnapshot) return;
    const convo = state.conversations[convoId];
    const grants = convo?.lockedContainerGrants;
    if (!grants) return;
    let changed = false;
    for (const k of Object.keys(onceSnapshot.workspaces || {})) {
        if (grants.workspaces?.[k] === 'once') {
            delete grants.workspaces[k];
            changed = true;
        }
    }
    for (const k of Object.keys(onceSnapshot.projects || {})) {
        if (grants.projects?.[k] === 'once') {
            delete grants.projects[k];
            changed = true;
        }
    }
    if (changed) {
        syncVisibleLockedAccessCards(convoId);
    }
}

/**
 * Post-reply housekeeping shared by streaming and non-streaming turns:
 * replace the rough token estimate with server-recorded billing (U-04), and
 * auto-name a brand-new chat from its opening exchange (AX-02).
 * @param {string|null} targetConvoId
 */
function runPostReplyHousekeeping(targetConvoId) {
    loadUsage(targetConvoId).then((current) => {
        if (!current) return;
        state.estimatedTokens = 0;   // superseded by the real figure
        updateStatusBar();
    });

    const targetConvo = targetConvoId
        ? state.conversations[targetConvoId]
        : getActiveConversation();
    if (targetConvo && targetConvo.title === 'New Chat' && state.settings.autoTitle !== false) {
        maybeAutoTitle(targetConvo.id);
    }
    if (targetConvo?.id) {
        schedulePostChatMemoryExtraction(targetConvo.id);
    }
}

export async function rerunFromMessage(msgIndex) {
    const activeConvo = getActiveConversation();
    if (!activeConvo || !activeConvo.messages[msgIndex]) return;
    if (state.isLoading || isArchivedConversation(activeConvo)) return;

    const hostPersona = getConversationPersona(activeConvo);
    const pin = getPersonaPinStatus(hostPersona);
    if (pin.isFixed && !pin.isValid) {
        showToast(
            t('composer.fixPinnedModelBeforeSend', { persona: personaDisplayName(hostPersona) }, `Pick a valid pinned model for ${personaDisplayName(hostPersona)} before sending.`),
            { type: 'warning' }
        );
        return;
    }

    const modelConfig = getActiveModelConfig();
    if (!hasActiveModel(modelConfig)) {
        showToast(t('composer.pickModelBeforeRerun', {}, 'Pick a model in Models before re-running this message.'), { type: 'warning' });
        return;
    }
    if (!state.apiKeyStatus[modelConfig.provider]?.hasKey) {
        showToast(t('composer.addKeyBeforeRerun', {}, 'Add an API key in Models before re-running this message.'), { type: 'warning' });
        return;
    }

    const msg = activeConvo.messages[msgIndex];

    // The turn being re-rolled = the user-message count up to (and including) it.
    // Any file the model changed at that turn or later is rolled back first
    // (FC-06a), so the re-run starts from the pre-turn file state rather than the
    // already-edited one.
    const fromTurn = activeConvo.messages.slice(0, msgIndex + 1).filter(m => m.role === 'user').length;
    await revertConversationFilesForRerun(activeConvo.id, fromTurn);

    if (msg.role === 'user') {
        // Truncate everything from this index onward, resend this user message.
        const textToResend = msg.content;
        const attachmentsToResend = msg.attachments || [];
        await truncateMessagesFrom(activeConvo, msgIndex);
        renderConversation();
        sendMessageFromText(textToResend, attachmentsToResend);
    } else if (msg.role === 'assistant') {
        // Find the preceding user message, remove from this assistant onward, resend.
        const precedingUserMsg = activeConvo.messages.slice(0, msgIndex).reverse().find(m => m.role === 'user');
        if (!precedingUserMsg) return;

        await truncateMessagesFrom(activeConvo, msgIndex);
        renderConversation();
        sendMessageFromText(precedingUserMsg.content, precedingUserMsg.attachments || []);
    }
}

/**
 * Roll back model file changes before a re-roll (FC-06a). Best-effort: a failure
 * must not block the re-run, and any files that couldn't be rolled back (e.g.
 * older than the stored snapshots) are surfaced as a warning toast.
 */
export async function revertConversationFilesForRerun(conversationId, fromTurn) {
    try {
        const res = await API.conversations.revertFiles(conversationId, fromTurn);
        if (res && Array.isArray(res.warnings) && res.warnings.length > 0) {
            showToast(res.warnings.join(' '), { type: 'warning' });
        }
        // SP-04: the scratchpad may have been rolled back to its pre-turn state;
        // refresh it if it's open in view mode so the user sees the reverted pad.
        if (res && res.scratchpadReverted) FilePanel.refreshScratchpadFromActivity(conversationId);
    } catch (err) {
        console.error('Failed to roll back files before re-roll:', err);
    }
}

/**
 * Retry the most recent turn after a send failure. Finds the last user
 * message and re-runs generation from it (which truncates any partial reply
 * and resends). Used as the retry handler for inline chat errors (P0-17).
 */
export function retryLastUserMessage() {
    const convo = getActiveConversation();
    if (!convo || state.isLoading) return;
    for (let i = convo.messages.length - 1; i >= 0; i--) {
        if (convo.messages[i].role === 'user') {
            rerunFromMessage(i);
            return;
        }
    }
}

export async function sendMessageFromText(text, attachments = []) {
    if (isArchivedConversation()) return;
    const hostPersona = getConversationPersona();
    const pin = getPersonaPinStatus(hostPersona);
    if (pin.isFixed && !pin.isValid) return;
    const modelConfig = getActiveModelConfig();
    const provider = modelConfig.provider;
    if (!hasActiveModel(modelConfig) || !state.apiKeyStatus[provider]?.hasKey || state.isLoading) return;

    // Commit a dirty scratchpad draft first (Decision 11), same as sendMessage.
    await FilePanel.autoSaveScratchpadOnSend();

    state.isLoading = true;
    updateSendButtonState();

    await appendMessage('user', text, true, null, attachments.length > 0 ? attachments : null);
    showTypingIndicator();
    auxExpressionSeq++;
    setExpression(CONFIG.generatingExpression); // held until the response completes

    try {
        let response;
        if (modelConfig.modelParams.streaming) {
            hideTypingIndicator();
            elements.sendButton.style.display = 'none';
            elements.stopButton.style.display = '';
            startStreamingMessage();
            // Pin the conversation id at send-time so a mid-stream switch
            // doesn't redirect the assistant reply.
            const targetConvoId = state.activeConversationId;
            try {
                // callAPIStreaming returns { text, generatedImages } always —
                // including on abort, since API.chat.stream swallows
                // AbortError and lets us finalize with the accumulator-so-far.
                response = await callAPIStreaming(text, attachments);
                await finalizeStreamingMessage(response.text || '', response.generatedImages || [], targetConvoId, response.sources || null, response.meta || null);
            } catch (error) {
                // Real error (network / 4xx / 5xx) — abort is no longer
                // surfaced here because API.chat.stream returns normally on
                // user-initiated abort.
                const failedBubble = streamingBubble();
                if (failedBubble) (failedBubble.closest('.message-row') || failedBubble).remove();
                state.streamingConversationId = null;
                throw error;
            } finally {
                if (elements.stopButton) elements.stopButton.style.display = 'none';
                if (elements.sendButton) elements.sendButton.style.display = '';
            }
        } else {
            const targetConvoId = state.activeConversationId;
            response = await callAPI(text, attachments);
            hideTypingIndicator();

            let responseText = response.text || '';
            const responseAttachments = response.attachments || [];

            // Strip prefill from response
            if (state.currentPrefill) {
                responseText = stripPrefillText(responseText, state.currentPrefill);
                state.currentPrefill = '';
            }

            const declaredExpr = detectDeclaredExpression(responseText);
            const replyMeta = (response.meta || declaredExpr)
                ? { ...(response.meta || {}), ...(declaredExpr ? { expression: declaredExpr } : {}) }
                : null;
            await appendMessage('assistant', responseText, true, null, responseAttachments.length > 0 ? responseAttachments : null, response.meta?.model || null, response.sources || null, {
                ...(replyMeta ? { meta: replyMeta } : {}),
            });
            const convo = targetConvoId ? state.conversations[targetConvoId] : null;
            const msgIndex = convo && Array.isArray(convo.messages) ? convo.messages.length - 1 : -1;
            const savedMsg = msgIndex >= 0 ? convo.messages[msgIndex] : null;
            await applyReplyExpression(responseText, targetConvoId, { msg: savedMsg, msgIndex });
            runPostReplyHousekeeping(targetConvoId);
        }
    } catch (error) {
        hideTypingIndicator();
        settleGeneratingExpression();
        displayError(error, { surface: 'chat', retryHandler: retryLastUserMessage });
        console.error('API Error:', error);
    } finally {
        state.isLoading = false;
        updateSendButtonState();
    }
}

/**
 * Update (or create once) the live A+C Hybrid tool-run disclosure for the
 * cluster of tool events sharing `rawOffset`, mutating DOM rows in place so
 * streaming progress never flickers or bounces scrollbars (UIP-10).
 */
function syncLiveToolCluster(rawOffset, createdFileAtt = null) {
    const bubble = streamingBubble();
    if (!bubble) return;

    const dispOffset = displayOffsetFor(rawOffset);
    const clusterKey = String(dispOffset);
    const clusterSteps = (state.streamingToolEvents || [])
        .filter(ev => displayOffsetFor(ev.rawOffset || 0) === dispOffset)
        .map(ev => toolEventToAttachment(ev));
    if (clusterSteps.length === 0) return;

    let area = bubble.querySelector(`.message-attachments.inline[data-live-offset="${clusterKey}"]`);
    const allMemoryCards = clusterSteps.every(isMemoryWriteCardAttachment);
    if (area) {
        const details = area.querySelector(':scope > details.tool-run');
        if (allMemoryCards) {
            if (details) details.remove();
        } else if (details) {
            if (clusterSteps.length > 1 && !details.dataset.userToggled && !details.open) {
                details.open = true;
            }
            updateToolRunDisclosure(details, clusterSteps);
        } else {
            area.prepend(buildToolRunDisclosure(clusterSteps, { open: clusterSteps.length > 1 }));
        }
    } else {
        area = document.createElement('div');
        area.className = 'message-attachments inline';
        area.dataset.liveOffset = clusterKey;
        if (!allMemoryCards) {
            area.appendChild(buildToolRunDisclosure(clusterSteps, { open: clusterSteps.length > 1 }));
        }

        const segments = bubble.querySelectorAll('.message-content');
        const lastSeg = segments[segments.length - 1];
        const lastHasText = lastSeg && !lastSeg.querySelector('.typing-indicator') && lastSeg.textContent.trim().length > 0;
        if (lastSeg && !lastHasText) {
            bubble.insertBefore(area, lastSeg);
        } else {
            bubble.appendChild(area);
            const contentDiv = document.createElement('div');
            contentDiv.className = 'message-content';
            bubble.appendChild(contentDiv);
        }
    }

    // Mount any newly completed `save_memory` cards in place without duplicating
    // cards already rendered from an earlier round in the same cluster (MEM-03).
    for (const step of clusterSteps) {
        if (!isMemoryWriteCardAttachment(step)) continue;
        const existingCard = area.querySelector(`:scope > .memory-save-card[data-rev-id="${CSS.escape(step.revisionId)}"]`);
        if (!existingCard) {
            area.appendChild(buildMemoryWriteCard(step));
        }
    }

    // Mount any newly encountered `Locked` container permission cards once per
    // container across the bubble (`MEM-06` D6).
    for (const step of clusterSteps) {
        if (!isLockedAccessCardAttachment(step)) continue;
        const key = lockedPromptKey(sanitizeLockedPrompt(step.lockedPrompt));
        if (!key) continue;
        const existingLockCard = bubble.querySelector(`.locked-access-card[data-lock-key="${CSS.escape(key)}"]`);
        if (!existingLockCard) {
            area.appendChild(buildLockedAccessCard(step, { conversationId: state.streamingConversationId }));
        }
    }

    if (createdFileAtt) {
        if (createdFileAtt.type === 'generated') {
            // Render the freshly generated image card live beneath the disclosure
            // without duplicating the tool-run header (MM-05).
            renderMessageAttachments([{ ...createdFileAtt, tool: undefined }], area);
        } else {
            area.appendChild(buildCreatedFileCard(createdFileAtt));
        }
    }
    renderStreamingContent();
    scrollToBottomIfPinned();
}

/**
 * Record an in-flight tool call (`tool_start`) and paint it live inside the
 * streaming bubble's `.tool-run` disclosure (UIP-10).
 */
export function renderLiveToolStart(payload) {
    syncLiveToolCluster(payload.rawOffset || 0, null);
}

/**
 * Update a live tool-activity entry on completion (or append one when no prior
 * `tool_start` fired), attaching any clickable file card outside the disclosure
 * and notifying the File Panel. `convoId` is pinned to the stream's conversation.
 */
export function renderLiveToolActivity(payload, convoId) {
    const att = toolEventToAttachment(payload);
    const liveCard = (att.type === 'created_file' || (att.type === 'generated' && att.url)) ? att : null;
    syncLiveToolCluster(payload.rawOffset || 0, liveCard);
    FilePanel.notifyActivity(att, convoId);
    // Scratchpad writes carry a `scratchpad` marker (no url → a plain step):
    // refresh the pad if it's open so the user sees the model's edit live.
    if (payload && payload.scratchpad) FilePanel.refreshScratchpadFromActivity(convoId);
    if (payload && payload.tool === 'save_memory' && payload.ok !== false) refreshMemoryOwnerCounts();
}

// ===== API Communication =====
export async function sendMessage() {
    if (isArchivedConversation()) return;
    const hostPersona = getConversationPersona();
    const pin = getPersonaPinStatus(hostPersona);
    if (pin.isFixed && !pin.isValid) {
        showToast(
            t('composer.fixPinnedModelBeforeSend', { persona: personaDisplayName(hostPersona) }, `Pick a valid pinned model for ${personaDisplayName(hostPersona)} before sending.`),
            { type: 'warning' }
        );
        return;
    }
    const userMessage = elements.messageInput.value.trim();
    const modelConfig = getActiveModelConfig();
    const provider = modelConfig.provider;
    const hasModel = hasActiveModel(modelConfig);
    const hasApiKey = hasModel && !!state.apiKeyStatus[provider]?.hasKey;

    const hasAttachments = state.pendingAttachments.length > 0;
    if ((!userMessage && !hasAttachments) || !hasModel || !hasApiKey || state.isLoading) {
        return;
    }

    // MM-01: if the user switched models after attaching a file (e.g. attached
    // video on Gemini then switched to Claude), warn cleanly instead of dropping it.
    const unsupported = findUnsupportedPendingAttachment();
    if (unsupported) {
        showToast(
            unsupported.reason || t('composer.attachmentUnsupported', { fileName: unsupported.att.fileName }, `"${unsupported.att.fileName}" isn't supported by the active model.`),
            { type: 'warning' }
        );
        return;
    }

    // Commit a dirty scratchpad draft first (Decision 11) so the model sees it
    // this turn, not stale content. Awaited before the request is built.
    await FilePanel.autoSaveScratchpadOnSend();

    elements.messageInput.value = '';
    // F-04: the draft has become a message — drop it so it cannot reappear when
    // the user comes back to this chat.
    clearDraft(state.activeConversationId);
    elements.messageInput.style.height = 'auto';
    state.isLoading = true;
    updateSendButtonState();

    // CF-02: text uploads become chat WORKING FILES (created before the user
    // message so their revision is stamped at currentTurn-1 → FC-03b injects
    // them on this very turn). Images/audio/PDF stay on the inline path.
    // `inlineMeta` (blobs in IndexedDB, base64'd into the request) is what
    // callAPI* inlines; working files are injected server-side, not inlined.
    const pending = state.pendingAttachments;
    const youtubeAtts = pending.filter(a => a && a.type === 'youtube');
    const webLinkAtts = pending.filter(a => a && a.type === 'web_link');
    const uploadPending = pending.filter(a => a && a.type !== 'youtube' && a.type !== 'web_link');
    const textUploads = uploadPending.filter(a => isTextWorkingFileUpload(a));
    const inlineUploads = uploadPending.filter(a => !isTextWorkingFileUpload(a));
    state.pendingAttachments = [];
    renderAttachmentPreviews();
    syncYouTubeDetectBar();

    // Immediate visual feedback while uploading files/media to Google Drive so
    // the user never sees a silent pause between clicking Send and the message appearing.
    const totalUploads = textUploads.length + inlineUploads.length;
    let uploadStatusEl = null;
    if (totalUploads > 0 && elements.messagesContainer) {
        uploadStatusEl = document.createElement('div');
        uploadStatusEl.className = 'upload-status-pill';
        uploadStatusEl.setAttribute('role', 'status');
        uploadStatusEl.setAttribute('aria-live', 'polite');
        const spinner = document.createElement('span');
        spinner.className = 'upload-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        const statusSpan = document.createElement('span');
        statusSpan.textContent = tp(
            'composer.uploadingAttachment',
            totalUploads,
            {},
            { one: 'Uploading {count} attachment…', other: 'Uploading {count} attachments…' }
        );
        uploadStatusEl.replaceChildren(spinner, statusSpan);
        elements.messagesContainer.appendChild(uploadStatusEl);
        scrollToBottom();
    }

    let workingFileAtts = [];
    let inlineFallback = [];
    let driveMediaAtts = [];
    let mediaFallback = [];
    let inlineMeta = [];
    try {
        // Working files AND Drive-backed chat media (MM-02) need a saved
        // conversation; create one first if this is the opening message.
        if (totalUploads > 0 && !state.activeConversationId) {
            try {
                await createConversation('New Chat');
            } catch (err) {
                console.error('Could not create conversation for attachments:', err);
            }
        }

        if (textUploads.length > 0 && state.activeConversationId) {
            const result = await createWorkingFilesFromUploads(state.activeConversationId, textUploads);
            workingFileAtts = result.created;
            inlineFallback = result.failed;
        } else {
            inlineFallback = textUploads; // no conversation → fall back to inline
        }

        // MM-02: upload binary media (images, PDF, video, audio) directly to Drive
        // for cross-device persistence. Anything that fails (e.g. dev login without
        // Drive) falls back cleanly to IndexedDB so nothing silently vanishes.
        if (inlineUploads.length > 0 && state.activeConversationId) {
            const result = await uploadMediaAttachmentsToDrive(state.activeConversationId, inlineUploads);
            driveMediaAtts = result.uploaded;
            mediaFallback = result.failed;
        } else {
            mediaFallback = inlineUploads;
        }

        // Local fallback (IndexedDB) for Drive-less sessions or failed uploads.
        const toInline = [...mediaFallback, ...inlineFallback];
        if (toInline.length > 0) {
            inlineMeta = await storeAttachmentsToIndexedDB(toInline);
        }
    } finally {
        if (uploadStatusEl) uploadStatusEl.remove();
    }

    // The message records working files, Drive-backed media, and any local
    // fallbacks. Drive media is referenced via lightweight `drive_media` blocks
    // in buildChatRequest(); only local fallbacks need client-side base64.
    const messageAtts = [...workingFileAtts, ...youtubeAtts, ...webLinkAtts, ...driveMediaAtts, ...inlineMeta];
    const requestAtts = [...youtubeAtts, ...webLinkAtts, ...driveMediaAtts, ...inlineMeta];

    // Surface the newest working file in the panel/explorer, matching how a
    // model-created file behaves (auto-open or edge dot per filePanelMode).
    if (workingFileAtts.length > 0) {
        FilePanel.notifyActivity(workingFileAtts[workingFileAtts.length - 1], state.activeConversationId);
    }

    const emptyFallback = messageAtts.length > 0 && messageAtts.every(a => a.type === 'web_link')
        ? '(attached link)'
        : '(attached files)';
    await appendMessage('user', userMessage || emptyFallback, true, null, messageAtts.length > 0 ? messageAtts : null);

    auxExpressionSeq++;
    if (modelConfig.modelParams.streaming) {
        // Streaming path
        showTypingIndicator();
        elements.sendButton.style.display = 'none';
        elements.stopButton.style.display = '';

        try {
            hideTypingIndicator();
            startStreamingMessage();
            // Hold the generating state for the whole response;
            // finalizeStreamingMessage applies the declared expression at the end.
            setExpression(CONFIG.generatingExpression);
            // Pin the conversation id at send-time so a mid-stream switch
            // doesn't redirect the assistant reply.
            const targetConvoId = state.activeConversationId;

            // callAPIStreaming always returns { text, generatedImages }
            // — including on abort (api-client swallows AbortError and we
            // finalize with the accumulator-so-far).
            const result = await callAPIStreaming(userMessage, requestAtts);
            await finalizeStreamingMessage(result.text || '', result.generatedImages || [], targetConvoId, result.sources || null, result.meta || null);
        } catch (error) {
            // Real error path; abort flows through normally now.
            const abortedBubble = streamingBubble();
            if (abortedBubble) (abortedBubble.closest('.message-row') || abortedBubble).remove();
            state.streamingConversationId = null;
            hideTypingIndicator();
            settleGeneratingExpression();
            displayError(error, { surface: 'chat', retryHandler: retryLastUserMessage });
            console.error('API Error:', error);
        } finally {
            state.isLoading = false;
            elements.sendButton.style.display = '';
            elements.stopButton.style.display = 'none';
            updateSendButtonState();
        }
    } else {
        // Non-streaming path
        showTypingIndicator();
        setExpression(CONFIG.generatingExpression); // restored from the response below

        try {
            const targetConvoId = state.activeConversationId;
            const response = await callAPI(userMessage, requestAtts);

            hideTypingIndicator();

            // callAPI now always returns { text, attachments? } — the
            // dual-shape handling from the old direct-fetch path is gone.
            let responseText = response.text || '';
            const responseAttachments = response.attachments || [];

            // Strip prefill from response
            if (state.currentPrefill) {
                responseText = stripPrefillText(responseText, state.currentPrefill);
                state.currentPrefill = '';
            }

            // Strip expression tag and display (with any generated attachments)
            const declaredExpr = detectDeclaredExpression(responseText);
            const replyMeta = (response.meta || declaredExpr)
                ? { ...(response.meta || {}), ...(declaredExpr ? { expression: declaredExpr } : {}) }
                : null;
            await appendMessage('assistant', responseText, true, null, responseAttachments.length > 0 ? responseAttachments : null, response.meta?.model || null, response.sources || null, {
                ...(replyMeta ? { meta: replyMeta } : {}),
            });
            const convo = targetConvoId ? state.conversations[targetConvoId] : null;
            const msgIndex = convo && Array.isArray(convo.messages) ? convo.messages.length - 1 : -1;
            const savedMsg = msgIndex >= 0 ? convo.messages[msgIndex] : null;
            await applyReplyExpression(responseText, targetConvoId, { msg: savedMsg, msgIndex });
            runPostReplyHousekeeping(targetConvoId);

        } catch (error) {
            hideTypingIndicator();
            settleGeneratingExpression();
            displayError(error, { surface: 'chat', retryHandler: retryLastUserMessage });
            console.error('API Error:', error);
        } finally {
            state.isLoading = false;
            updateSendButtonState();
        }
    }
}

/**
 * Build the body sent to /api/chat[/stream]. Shared by streaming and
 * non-streaming paths. The server uses the user's stored API key — the
 * frontend doesn't include one in the payload. The server-side providers
 * also append the prefill to messages when assembling the upstream request,
 * so the frontend must NOT push prefill into messages itself.
 */
export function buildChatRequest() {
    const modelConfig = getActiveModelConfig();
    const activeConvo = getActiveConversation();
    const persona = getConversationPersona(activeConvo);
    const conversationMessages = activeConvo ? activeConvo.messages : [];
    // PS-01: the persona prompt is ASSEMBLED from its sections rather than read
    // from one field. Every caller that composes a request goes through this
    // helper, so the prompt the inspector previews and the prompt actually sent
    // can never drift apart.
    const systemPrompt = persona ? assemblePersonaPrompt(persona) : CONFIG.defaults.systemPrompt;
    // Prefill is an engine param: it rides on the model profile, not the persona.
    // Claude 4.6+ and Gemini 3.5+ reject it (the server drops it, the model view
    // hides it), so it isn't sent — nor stripped from a reply that happens to
    // start the same.
    const prefillText = paramSupported(modelConfig.provider, modelConfig.model, 'prefill')
        ? (modelConfig.modelParams?.prefill?.trim() || '')
        : '';

    // The model echoes back the prefill — track it so appendStreamChunk and
    // the non-streaming branch can strip it from displayed/persisted output.
    state.currentPrefill = prefillText;

    // Record which model this request uses so the assistant reply can be
    // tagged with it (WR-14) — read the layer NOW, not at append time, in
    // case the user switches models while the response streams.
    state.lastRequestModel = modelConfig.model;
    state.lastRequestMeta = {
        provider: modelConfig.provider,
        model: modelConfig.model,
        thinking: summarizeThinkingSetting(modelConfig.provider, modelConfig.modelParams),
        startedAt: Date.now(),
    };

    // TT-02: a past reply carries a one-line trail of the tools it ran, built
    // from its saved attachments, so the model has a record behind its own
    // "Created… moved…" (docs/design/TOOL_TRAIL_DESIGN.md).
    // EX-01: when Main-model inline tags are active (Aux Expressions off), also
    // replay each past reply's immutable `meta.expression` as a leading
    // `[expression: <name>]` tag so the model sees its own emotional arc while
    // keeping historical turns byte-identical for prompt caching (PC-01).
    // TL-02: pass persisted `id` so the server matches immutable `created_at`
    // and `timezone` rows when Time Awareness is enabled.
    // MM-02: user messages with Drive-backed media attachments carry lightweight
    // `drive_media` references that the server resolves from Drive across devices.
    const includeExpressionHistory = !shouldUseAuxExpressions();
    const messages = conversationMessages.map(msg => ({
        ...(msg.id ? { id: msg.id } : {}),
        role: msg.role,
        content: msg.role === 'assistant'
            ? withToolTrail(
                withExpressionPrefix(msg.content, msg.meta?.expression, {
                    include: includeExpressionHistory,
                    reservedName: CONFIG.generatingExpression,
                }),
                msg.attachments
            )
            : buildDriveMediaMessageContent(msg.content, msg.attachments),
    }));

    const clientTimeZone = getClientTimeZone();
    let clientLocation = null;
    if (personaLocationAwarenessEnabled(persona)) {
        clientLocation = getActiveClientLocation();
        maybeRefreshStaleDeviceLocation(
            (lat, lon) => API.location.resolve(lat, lon),
            () => syncLocationIndicator()
        );
    }

    return {
        provider: modelConfig.provider,
        model: modelConfig.model,
        messages,
        systemPrompt,
        personaName: persona?.name || '',
        // The server's Tessera base layer names these in the expression
        // protocol, so the model is told the persona's REAL expression set
        // rather than a list frozen into the prompt text at creation.
        expressionNames: Object.keys(persona ? persona.expressions || {} : {}),
        modelParams: modelConfig.modelParams,
        ...(clientTimeZone ? { clientTimeZone } : {}),
        ...(clientLocation ? { clientLocation } : {}),
        ...(prefillText ? { prefill: prefillText } : {}),
        // Lets the server resolve this conversation's project and inject its
        // instructions + file context (P1-05). Harmless when there's no project.
        ...(state.activeConversationId ? { conversationId: state.activeConversationId } : {}),
        // When there's no conversation yet, still let the server resolve the
        // active workspace so the preview shows its injected context.
        ...(!state.activeConversationId && state.activeProjectId ? { projectId: state.activeProjectId } : {}),
    };
}

/**
 * Reflect the device-local devMode pref: show/hide the top-bar "view request"
 * button and sync the settings toggle.
 */
export function applyDevMode() {
    const on = !!UiPrefs.get('devMode');
    const inChat = (state.ui.mainView || {}).type === 'chat';
    if (elements.viewRequestBtn) elements.viewRequestBtn.hidden = !inChat || !on;
    if (elements.devModeToggle) elements.devModeToggle.checked = on;
}

/**
 * Non-streaming chat via the backend proxy. Server returns
 * { text, model, usage?, stopReason?, generatedImages? }.
 * Returns { text, attachments? } where attachments are stored generated
 * images (Gemini multimodal output).
 */
export async function callAPI(userMessage, attachments = []) {
    const params = buildChatRequest();
    if (attachments.length > 0 && params.messages.length > 0) {
        const lastMsg = params.messages[params.messages.length - 1];
        if (lastMsg.role === 'user') {
            lastMsg.content = await buildAttachmentContentBlocks(lastMsg.content, attachments, params.provider);
        }
    }

    // Pinned before the await: if the user switches chats while the request
    // is in flight, the file panel must not react in the wrong conversation.
    const convoId = state.activeConversationId;
    if (convoId) deferOrCancelPostChatExtraction(convoId, { cancelOnly: true });
    const turnOnceSnapshot = snapshotTurnOnceGrants(convoId);
    const res = await API.chat.send(params);
    if (res.meta?.lockedContainerGrants && convoId && state.conversations[convoId]) {
        state.conversations[convoId].lockedContainerGrants = res.meta.lockedContainerGrants;
        syncVisibleLockedAccessCards(convoId);
    } else {
        consumeLocalOnceGrants(convoId, turnOnceSnapshot);
    }
    if (res.contextWarning) showProjectContextWarning(res.contextWarning);
    // Track A: a tools-on non-streaming turn returns the tool-event list; turn
    // it into chip/card attachments (same shape as the streaming path).
    const toolAttachments = (res.toolEvents || []).map(toolEventToAttachment);
    // Only the turn's last created file opens/alerts the panel — notifying
    // each one would fetch files that are immediately replaced on screen.
    const lastCreated = [...toolAttachments].reverse().find(a => a.type === 'created_file');
    if (lastCreated) FilePanel.notifyActivity(lastCreated, convoId);
    // If the model wrote to the scratchpad, refresh it if it's open (SP-03a).
    if ((res.toolEvents || []).some(ev => ev && ev.scratchpad)) FilePanel.refreshScratchpadFromActivity(convoId);
    if ((res.toolEvents || []).some(ev => ev && ev.tool === 'save_memory' && ev.ok !== false)) refreshMemoryOwnerCounts();
    const generatedAttachments = res.generatedImages
        ? await storeGeneratedImages(res.generatedImages, convoId)
        : [];
    const reqMeta = state.lastRequestMeta || {};
    const { lockedContainerGrants: _omittedGrants, ...cleanResMeta } = res.meta || {};
    const meta = {
        ...cleanResMeta,
        provider: res.meta?.provider || params.provider,
        model: res.meta?.model || params.model,
        latencyMs: Number.isFinite(res.meta?.latencyMs)
            ? res.meta.latencyMs
            : Math.max(0, Date.now() - (reqMeta.startedAt || Date.now())),
        ...(reqMeta.thinking ? { thinking: reqMeta.thinking } : {}),
    };
    return {
        text: res.text || '',
        attachments: [...toolAttachments, ...generatedAttachments],
        sources: res.sources || null,
        meta,
    };
}

/**
 * Show a soft, deduplicated warning when a project's injected context was
 * truncated or partially unavailable (budget exceeded / Drive issue).
 * @param {string} message
 */
export function showProjectContextWarning(message) {
    showToast(message, { type: 'warning', duration: 8000, key: 'project-context-warning' });
}

// ===== Streaming Support =====
/**
 * Streaming chat via /api/chat/stream. Server forwards the provider's native
 * SSE events; we parse the data JSON and dispatch on shape.
 * On abort (user clicked stop), API.chat.stream resolves normally — the
 * accumulator holds the partial text, which is what callers want.
 */
export async function callAPIStreaming(userMessage, attachments = []) {
    const params = buildChatRequest();
    if (attachments.length > 0 && params.messages.length > 0) {
        const lastMsg = params.messages[params.messages.length - 1];
        if (lastMsg.role === 'user') {
            lastMsg.content = await buildAttachmentContentBlocks(lastMsg.content, attachments, params.provider);
        }
    }

    state.streamingAccumulator = '';
    state.streamingGeneratedImages = [];
    state.streamingToolEvents = [];
    state.streamingSources = null;

    const reqMeta = state.lastRequestMeta || {};
    const streamUsage = {};
    let streamServerMeta = null;

    // Pinned for the file panel: tool events arriving after the user switches
    // chats mid-stream must not open the panel in the wrong conversation.
    const convoId = state.activeConversationId;
    if (convoId) deferOrCancelPostChatExtraction(convoId, { cancelOnly: true });
    const turnOnceSnapshot = snapshotTurnOnceGrants(convoId);

    const streamOutcome = await API.chat.stream(params, (ev) => {
        // Synthetic event from the client (not provider SSE): project-context
        // budget/Drive warning surfaced from the response header.
        if (ev.event === 'project-context-warning') {
            if (ev.warning) showProjectContextWarning(ev.warning);
            return;
        }
        if (!ev.data) return;
        let payload;
        try { payload = JSON.parse(ev.data); } catch { return; }

        // Live tool-start signal (UIP-10): render an active spinning step right
        // before the tool executes so the user sees what is happening in real time.
        if (payload.type === 'tool_start') {
            const rawOffset = (state.streamingAccumulator || '').length;
            const entry = { ...payload, status: 'running', rawOffset };
            const existingIdx = payload.callId
                ? state.streamingToolEvents.findIndex(e => e.callId === payload.callId)
                : -1;
            if (existingIdx !== -1) {
                state.streamingToolEvents[existingIdx] = {
                    ...state.streamingToolEvents[existingIdx],
                    ...entry,
                    rawOffset: state.streamingToolEvents[existingIdx].rawOffset,
                };
                renderLiveToolStart(state.streamingToolEvents[existingIdx]);
            } else {
                state.streamingToolEvents.push(entry);
                renderLiveToolStart(entry);
            }
            return;
        }

        // Track A tool loop completion: update the matching running step in place
        // (preserving its original rawOffset) or append if no tool_start preceded it.
        if (payload.type === 'tool_activity') {
            const matchIdx = payload.callId
                ? state.streamingToolEvents.findIndex(e => e.callId === payload.callId)
                : state.streamingToolEvents.findIndex(e => e.status === 'running' && e.tool === payload.tool);
            let completed;
            if (matchIdx !== -1) {
                completed = {
                    ...state.streamingToolEvents[matchIdx],
                    ...payload,
                    status: 'done',
                    rawOffset: state.streamingToolEvents[matchIdx].rawOffset,
                };
                state.streamingToolEvents[matchIdx] = completed;
            } else {
                completed = {
                    ...payload,
                    status: 'done',
                    rawOffset: (state.streamingAccumulator || '').length,
                };
                state.streamingToolEvents.push(completed);
            }
            renderLiveToolActivity(completed, convoId);
            return;
        }
        if (payload.type === 'sources') {
            state.streamingSources = {
                queries: Array.isArray(payload.queries) ? payload.queries : [],
                sources: Array.isArray(payload.sources) ? payload.sources : [],
                searchEntryPointHtml: payload.searchEntryPointHtml || null,
            };
            return;
        }
        if (payload.type === 'tool_loop_done') {
            if (payload.sources && !state.streamingSources) {
                state.streamingSources = payload.sources;
            }
            if (payload.meta && typeof payload.meta === 'object') {
                streamServerMeta = payload.meta;
            }
            return;
        }

        // C7: providers can emit an error event *mid-stream* (e.g. Anthropic's
        // `{type:'error', error:{type,message}}` for overloaded_error, or a
        // bare `{error:{...}}` from Gemini). The HTTP response was 200, so this
        // is the only place we'd learn the turn failed. Synthesize an
        // ApiError-shaped object and throw — the throw rejects the stream
        // promise, which surfaces in the chat catch (partial bubble removed,
        // inline error + Retry shown).
        if (payload.type === 'error' || payload.type === 'response.failed' || (payload.error && typeof payload.error === 'object')) {
            const provErr = payload.error || payload.response?.error || {};
            const err = new Error(
                provErr.message || payload.message || t('errors.providerMidStreamFallback', {}, 'The provider reported an error mid-response.')
            );
            err.name = 'ApiError';
            err.code = 'PROVIDER_ERROR';
            err.status = 502;
            err.details = provErr.type ? { providerErrorType: provErr.type } : undefined;
            if (typeof provErr.i18nKey === 'string' && provErr.i18nKey) {
                err.i18nKey = provErr.i18nKey;
                if (provErr.i18nParams && typeof provErr.i18nParams === 'object') {
                    err.i18nParams = provErr.i18nParams;
                }
            }
            throw err;
        }

        extractStreamUsageDelta(params.provider, payload, streamUsage);

        if (params.provider === 'anthropic') {
            // Anthropic uses named SSE events; we dispatch on payload.type
            // (which mirrors event name) so we don't depend on the api-client
            // parsing the event line.
            if (payload.type === 'content_block_delta' && payload.delta?.type === 'text_delta') {
                appendStreamChunk(payload.delta.text);
            }
        } else if (params.provider === 'google') {
            // Gemini sends unnamed events; text + inline image data live
            // under candidates[0].content.parts.
            const parts = payload.candidates?.[0]?.content?.parts || [];
            for (const part of parts) {
                if (part.text) {
                    appendStreamChunk(part.text);
                } else {
                    const inline = part.inlineData || part.inline_data;
                    if (inline) {
                        state.streamingGeneratedImages.push({
                            mimeType: inline.mimeType || inline.mime_type,
                            base64Data: inline.data,
                        });
                    }
                }
            }
        } else if (params.provider === 'openai') {
            // OpenAI Responses API emits named SSE events; text chunks arrive
            // as `response.output_text.delta` with a string `delta`.
            if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') {
                appendStreamChunk(payload.delta);
            }
        }
    });

    const hasUsage = Object.keys(streamUsage).length > 0;
    const completedToolCount = Array.isArray(state.streamingToolEvents)
        ? state.streamingToolEvents.filter(e => e && e.status !== 'running').length
        : 0;
    if (streamServerMeta?.lockedContainerGrants && convoId && state.conversations[convoId]) {
        state.conversations[convoId].lockedContainerGrants = streamServerMeta.lockedContainerGrants;
        syncVisibleLockedAccessCards(convoId);
    } else if (!streamOutcome?.aborted || completedToolCount > 0) {
        consumeLocalOnceGrants(convoId, turnOnceSnapshot);
    }
    const meta = {
        provider: streamServerMeta?.provider || params.provider,
        model: streamServerMeta?.model || params.model,
        latencyMs: Number.isFinite(streamServerMeta?.latencyMs)
            ? streamServerMeta.latencyMs
            : Math.max(0, Date.now() - (reqMeta.startedAt || Date.now())),
        ...(reqMeta.thinking ? { thinking: reqMeta.thinking } : {}),
        ...(streamServerMeta?.usage ? { usage: streamServerMeta.usage } : hasUsage ? { usage: streamUsage } : {}),
        ...(Number.isInteger(streamServerMeta?.toolCount)
            ? { toolCount: streamServerMeta.toolCount }
            : completedToolCount > 0 ? { toolCount: completedToolCount } : {}),
    };

    return {
        text: state.streamingAccumulator,
        generatedImages: state.streamingGeneratedImages,
        toolEvents: state.streamingToolEvents,
        sources: state.streamingSources,
        meta,
    };
}

/**
 * Store generated images from API response to IndexedDB
 * @param {Array} generatedImages - Array of { mimeType, base64Data }
 * @returns {Promise<Array>} - Array of attachment metadata
 */
export async function storeGeneratedImages(generatedImages, conversationId = null) {
    const attachments = [];
    const targetConvoId = conversationId || state.activeConversationId;

    for (const img of generatedImages) {
        const mimeType = img.mimeType || 'image/png';
        const extension = mimeType.split('/')[1] || 'png';
        const fileName = `generated_${Date.now()}.${extension}`;

        // Convert base64 to blob
        const byteCharacters = atob(img.base64Data);
        const byteArray = new Uint8Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) {
            byteArray[i] = byteCharacters.charCodeAt(i);
        }
        const blob = new Blob([byteArray], { type: mimeType });

        // MM-05: persist direct multimodal generated images to Google Drive
        // so they sync cross-device just like tool-backed generated images.
        if (targetConvoId) {
            try {
                const rec = await API.conversations.files.upload(targetConvoId, blob, fileName);
                const url = rec.url || API.conversations.files.contentUrl(targetConvoId, rec.id);
                attachments.push({
                    id: crypto.randomUUID(),
                    type: 'generated',
                    mediaKind: 'image',
                    fileId: rec.id,
                    url,
                    mimeType: rec.mimeType || mimeType,
                    fileName: rec.filename || fileName,
                    fileSize: rec.sizeBytes || blob.size,
                    source: 'model',
                });
                continue;
            } catch (err) {
                console.warn('Could not persist direct generated image to Drive; falling back to IndexedDB:', err?.message || err);
            }
        }

        const key = `gen_${crypto.randomUUID()}`;
        await ImageStore.store(key, blob);

        attachments.push({
            id: crypto.randomUUID(),
            type: 'generated',
            mimeType,
            fileName,
            fileSize: blob.size,
            imageStoreKey: key
        });
    }

    return attachments;
}

export function startStreamingMessage() {
    // F-03: record WHICH conversation this turn belongs to, reset the
    // accumulators, then ask the thread to paint. The bubble is created only if
    // that conversation is the view on screen; if not, the turn still runs and
    // renderChatThread() paints it when the user comes back.
    state.streamingConversationId = state.activeConversationId;
    state.streamingAccumulator = '';
    state.streamingGeneratedImages = [];
    state.streamingToolEvents = [];
    state.streamingSources = null;

    paintStreamingBubble();
}

export function appendStreamChunk(text) {
    // Accumulate unconditionally — this is the source of truth for the reply,
    // and it must keep growing whether or not the chat is on screen.
    state.streamingAccumulator += text;
    // Render if the thread is showing. renderStreamingContent() re-derives the
    // bubble each time, so a chat left mid-stream simply has nothing to paint
    // into, instead of writing into a detached node.
    renderStreamingContent();
    // Only follow if the user is still at the bottom - reading back through
    // the log mid-reply must not be interrupted on every token.
    if (streamingBubble()) scrollToBottomIfPinned();
}

/**
 * Finalize the streaming assistant bubble.
 *
 * @param {string} fullText - the raw accumulator from the stream
 * @param {Array} generatedImages - Gemini multimodal images, if any
 * @param {string} [targetConvoId] - the conversation id this stream was
 *   started against. Pinning the convo here is critical: if the user
 *   switches to a different conversation mid-stream, `getActiveConversation()`
 *   would resolve to the NEW conversation at finalize-time, causing the
 *   assistant reply to be written to the wrong conversation server-side.
 *   Falls back to active for callers that don't pass it.
 */
export async function finalizeStreamingMessage(fullText, generatedImages = [], targetConvoId = null, sources = null, meta = null) {
    // F-03: `bubble` may be null because the user navigated away mid-response.
    // That must NOT stop the reply being assembled, persisted and pushed into
    // state — only the DOM work below is skipped, and renderChatThread() paints
    // the finished message when they come back.
    const bubble = streamingBubble();
    if (bubble) bubble.classList.remove('streaming');

    const messageModel = meta?.model || state.lastRequestModel || null;
    const msgCreatedAt = Date.now();
    const msgTimezone = getClientTimeZone();

    // Strip prefill + expression tag from the persisted/displayed text.
    const prefill = state.currentPrefill;
    let cleanText = fullText;
    if (prefill) {
        cleanText = stripPrefillText(cleanText, prefill);
        state.currentPrefill = '';
    }
    cleanText = stripExpressionTag(cleanText);

    // Each tool event's raw offset becomes an offset into the STORED text, by
    // cleaning the prefix the same way the whole text was cleaned and measuring
    // it. `stripExpressionTag` trims, so a boundary lands just past the last
    // non-space character — which is where a card wants to sit anyway.
    const storedOffsetFor = (rawOffset) => {
        let prefix = (fullText || '').slice(0, rawOffset);
        if (prefill) prefix = stripPrefillText(prefix, prefill);
        return Math.min(stripExpressionTag(prefix).length, cleanText.length);
    };

    // Assemble this turn's attachments: Track A tool artifacts (chips +
    // created-file cards) first, then any Gemini-generated images. Tool events
    // become persistable entries so they survive a reload — carrying their
    // position, which is what makes a reload reproduce the live order.
    const toolAttachments = (state.streamingToolEvents || [])
        .filter(ev => ev && ev.status !== 'running')
        .map(ev => toolEventToAttachment({
            ...ev,
            textOffset: Number.isInteger(ev.rawOffset) ? storedOffsetFor(ev.rawOffset) : undefined,
        }));
    const imageAttachments = await storeGeneratedImages(generatedImages, targetConvoId);
    const attachments = [...toolAttachments, ...imageAttachments];
    const msgSources = sources || state.streamingSources || null;

    // Bail-out for empty results (e.g., user clicked Stop before any chunk
    // arrived). Persisting an empty assistant turn would pollute the
    // conversation context on the next send. Remove the empty bubble too.
    if (!cleanText.trim() && attachments.length === 0 && !msgSources) {
        if (bubble) (bubble.closest('.message-row') || bubble).remove();
        state.streamingConversationId = null;
        state.streamingAccumulator = '';
        state.streamingGeneratedImages = [];
        state.streamingToolEvents = [];
        state.streamingSources = null;
        settleGeneratingExpression();
        return;
    }

    // The live bubble was built segment by segment as the reply arrived. Rather
    // than patch it into shape, rebuild it from the authoritative attachment
    // set — the same call renderChatThread makes — so the finished turn is
    // byte-for-byte what a reload produces. (The repaint at the end of this
    // function covers the visible case; this keeps the bubble correct for the
    // moment in between, and when the thread is not on screen there is simply
    // no bubble to touch.)
    if (bubble) {
        const labelDiv = bubble.querySelector(':scope > .message-label');
        if (labelDiv) {
            if (messageModel && !labelDiv.querySelector('.message-model-tag')) {
                const timeEl = labelDiv.querySelector('.message-time');
                const tag = createModelTagButton(messageModel);
                if (timeEl) labelDiv.insertBefore(tag, timeEl);
                else labelDiv.appendChild(tag);
            }
            if (!labelDiv.querySelector('.message-time')) {
                const fmt = formatMessageTimeDisplay(msgCreatedAt, { messageTimeZone: msgTimezone });
                if (fmt) {
                    const timeEl = document.createElement('time');
                    timeEl.className = 'message-time';
                    timeEl.dateTime = fmt.iso;
                    timeEl.title = fmt.full;
                    timeEl.textContent = fmt.label;
                    labelDiv.appendChild(timeEl);
                }
            }
        }
        bubble.querySelectorAll('.message-attachments, .message-content, .message-sources').forEach(el => el.remove());
        if (!cleanText && imageAttachments.length > 0) {
            const contentEl = renderMessageBody(bubble, '', attachments, { conversationId: targetConvoId });
            const em = document.createElement('em');
            em.textContent = tp(
                'chat.generatedImage',
                imageAttachments.length,
                {},
                { one: 'Generated image', other: 'Generated images' }
            );
            contentEl.replaceChildren(em);
        } else {
            renderMessageBody(bubble, cleanText, attachments, { conversationId: targetConvoId });
        }
        if (msgSources) {
            const sourcesEl = buildSourcesDisclosure(msgSources);
            if (sourcesEl) bubble.appendChild(sourcesEl);
        }

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'message-actions';
        actionsDiv.innerHTML = messageActionsHTML(t('chat.regenerate', {}, 'Regenerate'), { showInfo: true });
        bubble.appendChild(actionsDiv);
    }

    // Persist to server + local state. Awaits persistMessage so the server-
    // generated id is set on the local msg before any subsequent edit/delete.
    // Uses the convo this stream was started against (NOT the current active
    // convo) so a mid-stream conversation switch still writes the reply to
    // the original conversation.
    const declaredExpr = detectDeclaredExpression(fullText);
    const persistedMeta = (meta || declaredExpr)
        ? { ...(meta || {}), ...(declaredExpr ? { expression: declaredExpr } : {}) }
        : null;

    const targetConvo = targetConvoId
        ? state.conversations[targetConvoId]
        : getActiveConversation();
    let savedMsg = null;
    let savedMsgIndex = -1;
    if (targetConvo) {
        const msg = {
            role: 'assistant',
            content: cleanText,
            attachments,
            ...(messageModel ? { model: messageModel } : {}),
            ...(msgSources ? { sources: msgSources } : {}),
            ...(msgTimezone ? { timezone: msgTimezone } : {}),
            ...(persistedMeta ? { meta: persistedMeta } : {}),
            createdAt: msgCreatedAt,
        };
        targetConvo.messages.push(msg);
        savedMsg = msg;
        savedMsgIndex = targetConvo.messages.length - 1;
        if (bubble) bubble.dataset.msgIndex = savedMsgIndex;
        targetConvo.updatedAt = Date.now();
        targetConvo.lastMessageAt = Date.now();
        renderRail();
        try {
            const undoneBefore = (msg.attachments || []).filter((a) => a && a.undone).length;
            const grantResBefore = (msg.attachments || []).map((a) => a?.grantResolution || '').join(',');
            const saved = await persistMessage(targetConvo.id, msg);
            if (saved) {
                if (saved.id) msg.id = saved.id;
                if (saved.createdAt) msg.createdAt = saved.createdAt;
                if (saved.timezone !== undefined) msg.timezone = saved.timezone;
            }
            // Sync any `undone` or `grantResolution` flag clicked on a live card while
            // image persistence or `persistMessage` was in flight (`MEM-03` H1, `MEM-06`).
            for (const sev of (state.streamingToolEvents || [])) {
                if (sev && sev.undone && sev.revisionId && Array.isArray(msg.attachments)) {
                    for (const savedAtt of msg.attachments) {
                        if (savedAtt && savedAtt.revisionId === sev.revisionId) {
                            savedAtt.undone = true;
                        }
                    }
                }
                if (sev && sev.grantResolution && Array.isArray(msg.attachments)) {
                    const sevKey = lockedPromptKey(sanitizeLockedPrompt(sev.lockedPrompt));
                    if (sevKey) {
                        for (const savedAtt of msg.attachments) {
                            if (lockedPromptKey(sanitizeLockedPrompt(savedAtt?.lockedPrompt)) === sevKey) {
                                savedAtt.grantResolution = sev.grantResolution;
                            }
                        }
                    }
                }
            }
            const undoneAfter = (msg.attachments || []).filter((a) => a && a.undone).length;
            const grantResAfter = (msg.attachments || []).map((a) => a?.grantResolution || '').join(',');
            if (msg.id && (undoneAfter > undoneBefore || grantResAfter !== grantResBefore)) {
                API.messages.update(targetConvo.id, msg.id, {
                    content: msg.content,
                    attachments: msg.attachments,
                }).catch((err) => {
                    console.warn('Could not flush in-flight attachment state flag:', err);
                });
            }
        } catch (err) {
            console.error('Failed to persist assistant message:', err);
        }
    }

    await applyReplyExpression(fullText, targetConvo ? targetConvo.id : targetConvoId, { msg: savedMsg, msgIndex: savedMsgIndex });

    state.estimatedTokens += Math.ceil(fullText.length / 4);
    updateStatusBar();

    // Replace the estimate with what the provider actually billed (U-04), and
    // auto-name a brand-new chat from its opening exchange (AX-02). Fire-and-
    // forget after the reply is already on screen — a title is a nicety and
    // must never make the user wait for it, or cost them their turn if it fails.
    //
    // The condition in runPostReplyHousekeeping is only a cheap client-side
    // filter to avoid a pointless round trip; the SERVER owns the real rule
    // (auto-naming on? still the default title? aux model set?), so a client
    // that asked anyway could not rename an established chat or spend twice.
    runPostReplyHousekeeping(targetConvo ? targetConvo.id : state.streamingConversationId);

    const finishedIn = state.streamingConversationId;
    state.streamingConversationId = null;
    state.streamingAccumulator = '';
    state.streamingGeneratedImages = [];
    state.streamingToolEvents = [];
    state.streamingSources = null;

    // F-03: if this conversation is on screen, repaint from state so the
    // finished message is rendered exactly as a reload would render it. This is
    // also what makes a reply that completed while the user was elsewhere
    // appear the moment they return.
    //
    // renderChatThread ends at the bottom, which is right when the user is
    // following along and wrong when they have scrolled up to re-read
    // something: the turn ending would snap them away. Capture where they were
    // and put them back. The finished bubble is near-identical in height to the
    // live one it replaces, so restoring the offset is visually stable.
    if (threadIsVisible(finishedIn)) {
        const pinned = isPinnedToBottom();
        const scroller = getChatScroller();
        const prevScroll = scroller ? scroller.scrollTop : 0;
        renderChatThread();
        if (!pinned && scroller) {
            scroller.scrollTop = prevScroll;
        }
    }
}

/**
 * Abort the in-flight chat stream. api-client.js handles the AbortController
 * lifecycle; callAPIStreaming returns the accumulator-so-far so partial text
 * is preserved as a normal completion.
 */
export function stopGeneration() {
    API.chat.abort();
}
