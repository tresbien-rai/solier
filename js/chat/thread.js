/**
 * The message thread (R-05, moved verbatim from main.js).
 *
 * Everything that paints a conversation: the thread itself, one message bubble,
 * attachment cards, tool chips, created-file cards, the typing indicator, and
 * persisting a message to the server.
 *
 * This layer sits BELOW the send path — the send path calls `appendMessage`,
 * never the reverse. The message ACTIONS (copy / edit / delete / re-run) sit
 * above the send path instead, because a re-run re-enters it, so they stay in
 * main.js until js/chat/send.js lands.
 *
 * `renderChatThread` is registered with the shell seam (foot of this file) so
 * the router can paint a chat view without importing the chat code. That
 * registration is also the hook F-03 needs: once the in-progress reply lives in
 * state, this is what paints it on return.
 */

import { state, getActiveConversation, getConversationPersona, getConversationArchiveState, isArchivedConversation } from '../state.js';
import { elements, scrollToBottom } from '../dom.js';
import { API } from '../api-client.js';
import { CONFIG } from '../config.js';
import { navigate, renderRail, registerShell } from '../shell.js';
import { getActiveModelConfig, hasActiveModel } from '../model-layer.js';
import { saveConversations, createConversation } from '../views/chats.js';
import { updateStatusBar } from '../status-bar.js';
import { renderMarkdown, messageActionsHTML } from '../util/markdown.js';
import { escapeHtml, getFileIcon, getFileTypeLabel } from '../util/format.js';
import { getClientTimeZone, formatMessageTimeDisplay } from '../util/time.js';
import { personaDisplayName } from '../persona-helpers.js';
import { getLocale } from '../i18n.js';
import { openImageLightbox } from '../components/lightbox.js';
import { ImageStore } from '../util/image-store.js';
import { FilePanel } from '../file-panel/index.js';
import { stripExpressionTag, stripPrefillText, splitLeadingExpressionTag } from './expressions.js';
import { createInlineAvatarEl, syncAvatarDisplayState, syncScrollExpression } from '../avatar.js';
import { buildToolRunDisclosure } from './tool-progress.js';
import { buildSourcesDisclosure } from './sources.js';
import { buildRichDiff } from '../util/diff.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { t, renderInlineTemplate } from '../i18n.js';

/**
 * Generate a title from the first user message
 * @param {string} content - The first message content
 * @returns {string} A truncated title
 */
/**
 * REMOVED in AX-02. This truncated the first user message into the chat's name
 * — which is why a chat about Redis eviction was called "Help me design a Redis
 * cache eviction strat...".
 *
 * Naming now happens once, after the first reply, in
 * views/chats.js -> maybeAutoTitle: the aux model writes a real name, and the
 * same truncation survives as the server-side FALLBACK for users with no aux
 * model (prompts/title.js -> fallbackTitle), where it is at least applied to a
 * finished exchange.
 *
 * The visible trade: a new chat reads "New Chat" for the few seconds until the
 * reply lands, instead of showing a truncated echo immediately. Naming is
 * retried after every reply while the title is still the default, so a failed
 * or abandoned first turn just gets named on the next one.
 */

/**
 * Persist a single new message to the server. Returns the server-augmented
 * message (with the server-generated id) so callers can update state.
 * Throws on failure — the caller can decide whether to surface the error.
 */
export async function persistMessage(conversationId, message) {
    const timezone = message.timezone || getClientTimeZone();
    return await API.messages.create(conversationId, {
        role: message.role,
        content: message.content,
        attachments: message.attachments || [],
        ...(message.model ? { model: message.model } : {}),
        ...(message.sources ? { sources: message.sources } : {}),
        ...(timezone ? { timezone } : {}),
        ...(message.meta ? { meta: message.meta } : {}),
    });
}

/**
 * Display name for a per-message model tag (WR-14). Unlike
 * getModelDisplayName it searches EVERY provider's catalog — an old message
 * may have been generated under a different provider than the active one.
 */
export function modelTagLabel(modelId) {
    for (const models of Object.values(state.settings.customModels)) {
        const m = (models || []).find(x => x.id === modelId);
        if (m) return m.name;
    }
    return modelId; // removed from the catalog — show the raw id
}

/** Build the interactive model badge pill beside an assistant speaker name. */
export function createModelTagButton(modelId) {
    const label = modelTagLabel(modelId);
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.className = 'message-model-tag';
    tag.dataset.action = 'info';
    tag.textContent = label;
    tag.title = t('chat.modelTagTitle', { modelId }, `${modelId} — click for details`);
    tag.setAttribute('aria-label', t('chat.modelTagAria', { model: label }, `Model ${label}. Click for message details`));
    tag.setAttribute('aria-expanded', 'false');
    return tag;
}

/** Render the active conversation's message thread into the main area. */
/**
 * Is the message thread for `convoId` the thing currently on screen?
 *
 * F-03. The router owns the main area, so "is my chat showing?" is a question
 * about `state.ui.mainView` — not something the chat code may assume. Every DOM
 * write below is gated on this; the state updates happen regardless.
 */
export function threadIsVisible(convoId = state.activeConversationId) {
    const v = state.ui.mainView || {};
    return v.type === 'chat' && v.id === convoId;
}

/**
 * The live streaming bubble, RE-DERIVED from the DOM rather than remembered.
 *
 * This replaces `state.streamingMessageDiv`, a DOM node the send path used to
 * hold across every await of a response. Navigating away detached that node and
 * the rest of the reply was written into an orphan (bug 1). Looking it up on
 * each use means a detached node simply cannot be found: the writer no-ops on
 * the DOM, state keeps accumulating, and the bubble is repainted from state on
 * return.
 */
export function streamingBubble() {
    if (!state.streamingConversationId) return null;
    if (!threadIsVisible(state.streamingConversationId)) return null;
    return elements.messagesContainer.querySelector('.message.assistant.streaming');
}

/**
 * Render the accumulated stream text into the live bubble, if it is showing.
 * Shared by the first paint and by every subsequent chunk.
 */
export function renderStreamingContent() {
    const bubble = streamingBubble();
    if (!bubble) return;
    // The LAST segment is the live one: renderLiveToolActivity closes the
    // current segment and opens a fresh one each time a tool fires, so text
    // arriving after a tool card lands below it rather than rewriting the
    // whole reply above it.
    const segments = bubble.querySelectorAll('.message-content');
    const contentDiv = segments[segments.length - 1];
    if (!contentDiv) return;

    const { display } = streamingDisplayText();
    const tail = display.slice(streamingCutOffset(display)).trimStart();

    // Dots whenever the LIVE segment is still empty — which is the start of the
    // turn, and equally the wait after each tool card while the model resumes
    // writing (including while a leading or post-tool `[expression:...` tag is
    // buffered). Suppress dots while a tool step is actively running, since its
    // live spinner already shows work in progress (UIP-10).
    if (!tail) {
        const hasRunningTool = (state.streamingToolEvents || []).some(ev => ev && ev.status === 'running');
        if (hasRunningTool) {
            bubble.classList.remove('awaiting-first-token');
            contentDiv.innerHTML = '';
            return;
        }
        bubble.classList.add('awaiting-first-token');
        contentDiv.innerHTML = '<div class="typing-indicator"><span></span><span></span><span></span></div>';
        return;
    }
    bubble.classList.remove('awaiting-first-token');
    contentDiv.innerHTML = renderMarkdown(tail);
}

/**
 * The in-progress reply as it should be DISPLAYED: prefill removed, expression
 * tag held back. `pending` means the opening text might still turn out to be a
 * tag, so nothing should be painted yet.
 *
 * The expression is deliberately not applied here: the avatar holds `generating`
 * for the whole response, and finalizeStreamingMessage re-detects it from the
 * completed text.
 */
export function streamingDisplayText() {
    let raw = state.streamingAccumulator || '';
    if (state.currentPrefill) raw = stripPrefillText(raw, state.currentPrefill);
    return splitLeadingExpressionTag(raw);
}

/**
 * Convert a raw-accumulator offset into DISPLAY coordinates, by cleaning the
 * prefix the same way the live view cleans the whole text and measuring it. Safe
 * because stripping the prefill and any complete expression tags in the prefix
 * yields a prefix of the cleaned text.
 */
export function displayOffsetFor(rawOffset) {
    let prefix = (state.streamingAccumulator || '').slice(0, rawOffset);
    if (state.currentPrefill) prefix = stripPrefillText(prefix, state.currentPrefill);
    return splitLeadingExpressionTag(prefix).display.length;
}

/**
 * Where the live segment starts — the most recent tool event's position, or 0
 * before any tool has run. Clamped, since the accumulator can be shorter than a
 * recorded offset after a reset.
 */
export function streamingCutOffset(display) {
    const events = state.streamingToolEvents || [];
    let cut = 0;
    for (const ev of events) {
        if (!Number.isInteger(ev.rawOffset)) continue;
        const at = displayOffsetFor(ev.rawOffset);
        if (at > cut) cut = at;
    }
    return Math.max(0, Math.min(display.length, cut));
}

/**
 * Paint (or repaint) the in-progress reply from `state.streamingAccumulator`.
 *
 * Called when a stream starts, and again by renderChatThread() when the user
 * comes back to a chat mid-response — which is what makes the live reply
 * survive navigation.
 */
export function paintStreamingBubble() {
    if (!state.streamingConversationId) return null;
    if (!threadIsVisible(state.streamingConversationId)) return null;
    const existing = streamingBubble();
    if (existing) return existing;

    const welcome = elements.messagesContainer.querySelector('.welcome-message');
    if (welcome) welcome.remove();

    const rowDiv = document.createElement('div');
    rowDiv.className = 'message-row assistant';

    const gutterDiv = document.createElement('div');
    gutterDiv.className = 'inline-avatar-gutter';
    const gutterAvatar = createInlineAvatarEl('assistant', CONFIG.generatingExpression, { isHeader: false });
    if (gutterAvatar) gutterDiv.appendChild(gutterAvatar);
    rowDiv.appendChild(gutterDiv);

    const messageDiv = document.createElement('div');
    messageDiv.className = 'message assistant streaming awaiting-first-token';
    messageDiv.dataset.expression = CONFIG.generatingExpression;

    const labelDiv = document.createElement('div');
    labelDiv.className = 'message-label';
    const headerSlot = document.createElement('span');
    headerSlot.className = 'inline-avatar-header-slot';
    const headerAvatar = createInlineAvatarEl('assistant', CONFIG.generatingExpression, { isHeader: true });
    if (headerAvatar) headerSlot.appendChild(headerAvatar);
    labelDiv.appendChild(headerSlot);

    const streamingConvo = state.streamingConversationId ? state.conversations[state.streamingConversationId] : null;
    const persona = getConversationPersona(streamingConvo);
    const nameSpan = document.createElement('span');
    nameSpan.textContent = isArchivedConversation(streamingConvo)
        ? t('chat.formerPersona', {}, 'Former persona')
        : personaDisplayName(persona);
    labelDiv.appendChild(nameSpan);
    messageDiv.appendChild(labelDiv);

    // Rebuild the whole interleaved body from state, not just an empty shell:
    // a reply the user left and came back to may already have tool cards in it,
    // and they have to land back at their point in the text.
    const { display } = streamingDisplayText();
    renderMessageBody(messageDiv, display, (state.streamingToolEvents || []).map(ev => toolEventToAttachment({
        ...ev,
        textOffset: Number.isInteger(ev.rawOffset) ? displayOffsetFor(ev.rawOffset) : undefined,
    })), { isStreaming: true, conversationId: state.streamingConversationId });
    rowDiv.appendChild(messageDiv);
    elements.messagesContainer.appendChild(rowDiv);

    renderStreamingContent();
    scrollToBottom();
    return messageDiv;
}

export function renderChatThread() {
    elements.messagesContainer.innerHTML = '';

    const activeConvo = getActiveConversation();
    const messages = activeConvo ? activeConvo.messages : [];
    const archiveState = getConversationArchiveState(activeConvo);
    const archived = archiveState !== 'none';
    const persona = getConversationPersona(activeConvo);
    const assistantName = persona
        ? personaDisplayName(persona)
        : t('chat.formerPersona', {}, 'Former persona');

    if (messages.length === 0 && !threadIsVisible(state.streamingConversationId)) {
        if (archived) {
            const welcomeDiv = document.createElement('div');
            welcomeDiv.className = 'welcome-message';
            const h1 = document.createElement('h1');
            h1.textContent = assistantName;
            const p = document.createElement('p');
            p.textContent = archiveState === 'retired'
                ? t('chat.retiredReadOnlyNotice', { name: assistantName }, `This chat is read-only while ${assistantName} is retired.`)
                : t('chat.archivedReadOnlyNotice', {}, 'This chat is read-only because its persona was deleted.');
            welcomeDiv.append(h1, p);
            elements.messagesContainer.replaceChildren(welcomeDiv);
            return;
        }
        const modelConfig = getActiveModelConfig();
        const hasModel = hasActiveModel(modelConfig);
        const hasApiKey = hasModel && !!state.apiKeyStatus[modelConfig.provider]?.hasKey;
        const hasAnyKey = Object.values(state.apiKeyStatus || {}).some(s => s && s.hasKey);
        const ready = hasModel && hasApiKey;

        const welcomeDiv = document.createElement('div');
        welcomeDiv.className = 'welcome-message';

        const h1 = document.createElement('h1');
        h1.textContent = ready
            ? assistantName
            : t('chat.welcomeHeading', { brand: CONFIG.brand }, `Welcome to ${CONFIG.brand}`);

        const p = document.createElement('p');
        if (ready) {
            p.textContent = t('chat.welcomeSubtitle', { name: assistantName }, `Start a conversation with ${assistantName}.`);
        } else {
            const setupKey = !hasModel
                ? (hasAnyKey ? 'chat.welcomeSetupModels' : 'chat.welcomeSetupBoth')
                : 'chat.welcomeSetupApiKey';
            const setupFallback = !hasModel
                ? (hasAnyKey
                    ? 'Pick a model in {models} to start.'
                    : 'Add an API key and pick a model in {models} to start.')
                : 'Add an API key in {models} to start.';
            const strongModels = document.createElement('strong');
            strongModels.textContent = t('nav.models', {}, 'Models');
            renderInlineTemplate(p, t(setupKey, {}, setupFallback), { models: () => strongModels });
        }
        welcomeDiv.append(h1, p);

        if (!ready) {
            const modelsBtn = document.createElement('button');
            modelsBtn.type = 'button';
            modelsBtn.className = 'btn btn-primary btn-pill welcome-models-btn';
            modelsBtn.id = 'welcomeModelsBtn';
            modelsBtn.textContent = t('chat.welcomeCta', {}, 'Go to Models');
            modelsBtn.addEventListener('click', () => navigate({ type: 'models' }));
            welcomeDiv.appendChild(modelsBtn);
        }

        elements.messagesContainer.replaceChildren(welcomeDiv);
        return;
    }

    messages.forEach((msg, index) => {
        appendMessage(msg.role, msg.content, false, index, msg.attachments, msg.model || null, msg.sources || null, {
            createdAt: msg.createdAt,
            timezone: msg.timezone || null,
            meta: msg.meta || null,
        });
    });

    // F-03: a reply may be streaming into this conversation right now. It is not
    // in `messages` yet — finalizeStreamingMessage pushes it at the end — so
    // paint it from the accumulator. This is what makes leaving and returning
    // mid-response show a live, still-growing bubble.
    paintStreamingBubble();

    syncAvatarDisplayState();
    syncScrollExpression();
    scrollToBottom();
}

/**
 * Build a message's body: attachments + text, interleaved.
 *
 * A tool attachment carries `textOffset` — the index into the DISPLAY text at
 * which that tool ran, captured live as the reply streamed. Those render inline
 * at their point in the text, so a turn reads the way it happened: narration,
 * the tool card, then the rest of the answer. Everything without an offset
 * (uploads, generated images, and tool events from the non-streaming path,
 * which has no positional information) keeps the original behaviour and renders
 * as one block above the text.
 *
 * Offsets are clamped and sorted here rather than trusted, so a stale or
 * out-of-range value from an older stored message degrades to a sensible
 * position instead of throwing.
 *
 * @param {HTMLElement} messageDiv - the bubble to append into
 * @param {string} displayText - already stripped of prefill/expression tag
 * @param {Array} attachments
 * @returns {HTMLElement} the LAST `.message-content` — what a live stream writes into
 */
export function renderMessageBody(messageDiv, displayText, attachments, { isStreaming = false, conversationId = null } = {}) {
    const list = Array.isArray(attachments) ? attachments : [];
    const text = displayText || '';
    const at = (a) => Math.max(0, Math.min(text.length, a.textOffset));
    const seenLockKeys = new Set();

    const inline = list
        .filter(a => Number.isInteger(a.textOffset))
        .sort((a, b) => at(a) - at(b));
    const above = list.filter(a => !Number.isInteger(a.textOffset));

    if (above.length > 0) {
        const attachDiv = document.createElement('div');
        attachDiv.className = 'message-attachments';
        renderMessageAttachments(above, attachDiv, { openToolRuns: isStreaming, seenLockKeys, conversationId });
        messageDiv.appendChild(attachDiv);
    }

    const addSegment = (segment) => {
        const contentDiv = document.createElement('div');
        contentDiv.className = 'message-content';
        contentDiv.innerHTML = renderMarkdown(segment);
        messageDiv.appendChild(contentDiv);
        return contentDiv;
    };

    if (inline.length === 0) return addSegment(text);

    let cursor = 0;
    let i = 0;
    while (i < inline.length) {
        const offset = at(inline[i]);
        const segment = text.slice(cursor, offset);
        // An empty segment means two tools ran back to back with no text
        // between them — emit no empty paragraph, just let the cards stack.
        if (segment.trim()) addSegment(segment);
        cursor = offset;

        // Everything that fired at this same point renders as one group.
        const group = [];
        while (i < inline.length && at(inline[i]) === offset) group.push(inline[i++]);

        const attachDiv = document.createElement('div');
        attachDiv.className = 'message-attachments inline';
        if (isStreaming) attachDiv.dataset.liveOffset = String(offset);
        renderMessageAttachments(group, attachDiv, { openToolRuns: isStreaming, seenLockKeys, conversationId });
        messageDiv.appendChild(attachDiv);
    }

    // Always append the tail segment, even when empty: it is the element a live
    // stream keeps writing into after the last tool card.
    return addSegment(text.slice(cursor));
}

function resolveUserSpeakerLabel() {
    const persona = getConversationPersona();
    const profileShared = persona?.modelConfig?.profileEnabled !== false;
    if (profileShared) {
        const localized = (state.profile?.localizedNames?.[getLocale()] || '').trim();
        if (localized) return localized;
        const preferred = (state.profile?.preferredName || '').trim();
        if (preferred) return preferred;
        const accountName = (state.user?.displayName || '').trim();
        if (accountName) return accountName;
    }
    return t('common.you', {}, 'You');
}

export async function appendMessage(role, content, save = true, explicitIndex = null, attachments = null, model = null, sources = null, meta = null) {
    // F-03: only touch the DOM when this conversation's thread is the view on
    // screen. Without this, a reply arriving after the user navigated away is
    // appended into whatever list is showing — the defect the harness reports as
    // "1 chat message(s) rendered into the workspaces list". State and
    // persistence below are unconditional; only rendering is gated.
    const visible = threadIsVisible();

    const welcome = visible && elements.messagesContainer.querySelector('.welcome-message');
    if (welcome) {
        welcome.remove();
    }

    // Which model generated this assistant message (WR-14): stored messages
    // pass theirs in; a fresh reply uses the model recorded at request time.
    const messageModel = role === 'assistant'
        ? (model || (save ? state.lastRequestModel : null))
        : null;
    const messageMeta = role === 'assistant'
        ? (meta?.meta || null)
        : null;

    const msgCreatedAt = Number.isFinite(meta?.createdAt) ? meta.createdAt : (save ? Date.now() : null);
    const msgTimezone = meta?.timezone || (save ? getClientTimeZone() : null);

    const messageDiv = document.createElement('div');
    messageDiv.className = `message ${role}`;
    const msgExpr = role === 'assistant'
        ? (typeof messageMeta?.expression === 'string' && messageMeta.expression ? messageMeta.expression : 'neutral')
        : null;
    if (msgExpr) messageDiv.dataset.expression = msgExpr;

    // Add speaker label + subtle muted timestamp (TL-01/TL-02)
    const labelDiv = document.createElement('div');
    labelDiv.className = 'message-label';
    if (role === 'user') {
        const headerSlot = document.createElement('span');
        headerSlot.className = 'inline-avatar-header-slot user-avatar-slot';
        const headerAvatar = createInlineAvatarEl('user', 'neutral', { isHeader: true });
        if (headerAvatar) headerSlot.appendChild(headerAvatar);
        labelDiv.appendChild(headerSlot);

        const who = document.createElement('span');
        who.textContent = resolveUserSpeakerLabel();
        labelDiv.appendChild(who);
    } else if (role === 'assistant') {
        const headerSlot = document.createElement('span');
        headerSlot.className = 'inline-avatar-header-slot';
        const headerAvatar = createInlineAvatarEl('assistant', msgExpr, { isHeader: true });
        if (headerAvatar) headerSlot.appendChild(headerAvatar);
        labelDiv.appendChild(headerSlot);

        const activeConvo = getActiveConversation();
        const persona = getConversationPersona(activeConvo);
        const who = document.createElement('span');
        who.textContent = persona
            ? personaDisplayName(persona)
            : t('chat.formerPersona', {}, 'Former persona');
        labelDiv.appendChild(who);
        if (messageModel) {
            labelDiv.appendChild(createModelTagButton(messageModel));
        }
    }
    if ((role === 'user' || role === 'assistant') && msgCreatedAt) {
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
    messageDiv.appendChild(labelDiv);

    // For assistant messages, strip expression tags before display
    const displayContent = role === 'assistant' ? stripExpressionTag(content) : content;
    renderMessageBody(messageDiv, displayContent, attachments, { conversationId: state.activeConversationId });

    // Collapsible web search sources beneath assistant reply (WS-04, Variant S2).
    if (role === 'assistant' && sources) {
        const sourcesEl = buildSourcesDisclosure(sources);
        if (sourcesEl) messageDiv.appendChild(sourcesEl);
    }

    // Add message action buttons (not on error messages)
    if (role === 'user' || role === 'assistant') {
        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'message-actions';
        const rerunTitle = role === 'user'
            ? t('chat.resend', {}, 'Resend')
            : t('chat.regenerate', {}, 'Regenerate');
        actionsDiv.innerHTML = messageActionsHTML(rerunTitle, {
            showInfo: role === 'assistant',
            readOnly: isArchivedConversation(),
        });
        messageDiv.appendChild(actionsDiv);
    }

    if (visible) {
        if (role === 'assistant') {
            const rowDiv = document.createElement('div');
            rowDiv.className = 'message-row assistant';
            const gutterDiv = document.createElement('div');
            gutterDiv.className = 'inline-avatar-gutter';
            const gutterAvatar = createInlineAvatarEl('assistant', msgExpr, { isHeader: false });
            if (gutterAvatar) gutterDiv.appendChild(gutterAvatar);
            rowDiv.append(gutterDiv, messageDiv);
            elements.messagesContainer.appendChild(rowDiv);
        } else if (role === 'user') {
            const rowDiv = document.createElement('div');
            rowDiv.className = 'message-row user';
            const gutterDiv = document.createElement('div');
            gutterDiv.className = 'inline-avatar-gutter user-avatar-slot';
            const gutterAvatar = createInlineAvatarEl('user', 'neutral', { isHeader: false });
            if (gutterAvatar) gutterDiv.appendChild(gutterAvatar);
            rowDiv.append(messageDiv, gutterDiv);
            elements.messagesContainer.appendChild(rowDiv);
        } else {
            elements.messagesContainer.appendChild(messageDiv);
        }
    }

    if (save) {
        // Auto-create conversation if none exists. createConversation is now
        // async (server-generated id), so this whole branch awaits — callers
        // must therefore await appendMessage.
        if (!state.activeConversationId) {
            // Always the default name — AX-02 names it after the first reply.
            const title = 'New Chat';
            try {
                await createConversation(title);
            } catch (err) {
                console.error('Auto-create conversation failed:', err);
                return; // can't persist a message without a conversation
            }
        }

        const activeConvo = getActiveConversation();
        if (activeConvo) {
            const msg = {
                role,
                content: displayContent,
                attachments: attachments || [],
                ...(messageModel ? { model: messageModel } : {}),
                ...(sources ? { sources } : {}),
                ...(msgTimezone ? { timezone: msgTimezone } : {}),
                ...(messageMeta ? { meta: messageMeta } : {}),
                ...(msgCreatedAt ? { createdAt: msgCreatedAt } : {}),
            };
            activeConvo.messages.push(msg);
            messageDiv.dataset.msgIndex = activeConvo.messages.length - 1;

            activeConvo.updatedAt = Date.now();
            // What the chat list shows and sorts on — kept in step with the
            // server's derived value without waiting for a reload.
            activeConvo.lastMessageAt = Date.now();
            renderRail();

            // Persist the message and AWAIT the result so msg.id is
            // populated before control returns. Edit/delete handlers depend
            // on msg.id to target the correct server row — a fire-and-forget
            // here let fast follow-up actions (click delete immediately
            // after send) see an undefined id and silently fail to delete
            // server-side, leaving zombie messages on reload.
            try {
                const undoneBefore = (msg.attachments || []).filter((a) => a && a.undone).length;
                const grantResBefore = (msg.attachments || []).map((a) => a?.grantResolution || '').join(',');
                const saved = await persistMessage(activeConvo.id, msg);
                if (saved) {
                    if (saved.id) msg.id = saved.id;
                    if (saved.createdAt) msg.createdAt = saved.createdAt;
                    if (saved.timezone !== undefined) msg.timezone = saved.timezone;
                }
                const undoneAfter = (msg.attachments || []).filter((a) => a && a.undone).length;
                const grantResAfter = (msg.attachments || []).map((a) => a?.grantResolution || '').join(',');
                if (msg.id && (undoneAfter > undoneBefore || grantResAfter !== grantResBefore)) {
                    API.messages.update(activeConvo.id, msg.id, {
                        content: msg.content,
                        attachments: msg.attachments,
                    }).catch((err) => {
                        console.warn('Could not flush in-flight attachment state flag:', err);
                    });
                }
            } catch (err) {
                console.error('Failed to persist message:', err);
            }
        }

        // Update token estimate (rough: 1 token ≈ 4 chars)
        state.estimatedTokens += Math.ceil(content.length / 4);
        updateStatusBar();
    } else {
        // When re-rendering (save=false), use explicit index
        if (explicitIndex !== null) {
            messageDiv.dataset.msgIndex = explicitIndex;
        }
    }

    if (visible) scrollToBottom();
    return messageDiv;
}

export function showTypingIndicator() {
    // F-03: same rule as appendMessage — never write into a thread that is not
    // the view on screen.
    if (!threadIsVisible()) return;
    const indicator = document.createElement('div');
    indicator.className = 'message assistant typing-indicator-container';
    indicator.id = 'typingIndicator';
    indicator.innerHTML = `
        <div class="typing-indicator">
            <span></span>
            <span></span>
            <span></span>
        </div>
    `;
    elements.messagesContainer.appendChild(indicator);
    scrollToBottom();
}

export function hideTypingIndicator() {
    const indicator = document.getElementById('typingIndicator');
    if (indicator) {
        indicator.remove();
    }
}

/**
 * Delete every message from `fromIndex` onward — both locally and on the
 * server. Server deletes are issued in parallel; individual failures are
 * logged but don't block local truncation, since the user's mental model is
 * "this rerun replaces what came after."
 */
export async function truncateMessagesFrom(convo, fromIndex) {
    const toDelete = convo.messages.slice(fromIndex).filter(m => m.id);
    convo.messages.splice(fromIndex);
    convo.updatedAt = Date.now();
    saveConversations();
    if (toDelete.length > 0) {
        await Promise.all(toDelete.map(m =>
            API.messages.delete(convo.id, m.id).catch(err => {
                console.error(`Failed to delete message ${m.id}:`, err);
            })
        ));
    }
}

// Helper: render attachments in a message
/**
 * Normalize a server tool event (from the tool loop's SSE 'tool-activity'
 * events, or the non-streaming toolEvents array) into a persistable attachment
 * entry, so tool chips + created-file cards survive a reload via the message's
 * existing `attachments` JSON (no schema change — Track A decision).
 * @param {Object} ev - { tool, filename?, ok, + create_file display fields }
 * @returns {Object} attachment entry (type 'created_file' or 'tool_event')
 */
export function sanitizeLockedPrompt(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const containerType = raw.containerType === 'workspace' || raw.containerType === 'project'
        ? raw.containerType
        : null;
    const containerId = typeof raw.containerId === 'string' ? raw.containerId.trim() : '';
    const containerName = typeof raw.containerName === 'string' ? raw.containerName.trim() : '';
    if (!containerType || !containerId || !containerName) return null;
    const parentWorkspaceName = typeof raw.parentWorkspaceName === 'string' && raw.parentWorkspaceName.trim()
        ? raw.parentWorkspaceName.trim()
        : undefined;
    return {
        containerType,
        containerId,
        containerName,
        ...(parentWorkspaceName ? { parentWorkspaceName } : {}),
    };
}

export function lockedPromptKey(lp) {
    return lp ? `${lp.containerType}:${lp.containerId}` : '';
}

export function toolEventToAttachment(ev) {
    // Where in the reply this tool ran, when the streaming path recorded it.
    // Absent on the non-streaming path (all tools finish before any text
    // exists), which renderMessageBody reads as "render above the text".
    const pos = Number.isInteger(ev.textOffset) ? { textOffset: ev.textOffset } : {};
    // move_file's target scope, read by the history trail (TT-01). A successful
    // move returns a download url, so it lands in the card branch below.
    const dest = typeof ev.destination === 'string' ? { destination: ev.destination } : {};
    const pageUrl = ev.pageUrl || (ev.tool === 'fetch_url' ? ev.url : '');
    const lockedPrompt = sanitizeLockedPrompt(ev.lockedPrompt);
    const extras = {
        ...(typeof ev.callId === 'string' && ev.callId ? { callId: ev.callId } : {}),
        ...(typeof ev.query === 'string' && ev.query ? { query: ev.query } : {}),
        ...(typeof pageUrl === 'string' && pageUrl ? { pageUrl } : {}),
        ...(typeof ev.meta === 'string' && ev.meta ? { meta: ev.meta } : {}),
        ...(Number.isInteger(ev.resultCount) ? { resultCount: ev.resultCount } : {}),
        ...(typeof ev.memoryTarget === 'string' && ev.memoryTarget ? { memoryTarget: ev.memoryTarget } : {}),
        ...(Number.isInteger(ev.memoryCount) ? { memoryCount: ev.memoryCount } : {}),
        ...(Number.isInteger(ev.memoryResultCount) ? { memoryResultCount: ev.memoryResultCount } : {}),
        ...(typeof ev.memoryAction === 'string' && ev.memoryAction ? { memoryAction: ev.memoryAction } : {}),
        ...(typeof ev.memoryScope === 'string' && ev.memoryScope ? { memoryScope: ev.memoryScope } : {}),
        ...(typeof ev.topicId === 'string' && ev.topicId ? { topicId: ev.topicId } : {}),
        ...(typeof ev.topicSlug === 'string' && ev.topicSlug ? { topicSlug: ev.topicSlug } : {}),
        ...(typeof ev.topicTitle === 'string' && ev.topicTitle ? { topicTitle: ev.topicTitle } : {}),
        ...(typeof ev.revisionId === 'string' && ev.revisionId ? { revisionId: ev.revisionId } : {}),
        ...(typeof ev.diff === 'string' && ev.diff ? { diff: ev.diff } : {}),
        ...(ev.undone === true ? { undone: true } : {}),
        ...(typeof ev.chatId === 'string' && ev.chatId ? { chatId: ev.chatId } : {}),
        ...(typeof ev.chatTitle === 'string' && ev.chatTitle ? { chatTitle: ev.chatTitle } : {}),
        ...(typeof ev.chatScope === 'string' && ev.chatScope ? { chatScope: ev.chatScope } : {}),
        ...(Number.isInteger(ev.chatResultCount) ? { chatResultCount: ev.chatResultCount } : {}),
        ...(typeof ev.turnRange === 'string' && ev.turnRange ? { turnRange: ev.turnRange } : {}),
        ...(typeof ev.browsePath === 'string' && ev.browsePath ? { browsePath: ev.browsePath } : {}),
        ...(lockedPrompt ? { lockedPrompt } : {}),
        ...(typeof ev.grantResolution === 'string' && ['once', 'chat', 'denied'].includes(ev.grantResolution)
            ? { grantResolution: ev.grantResolution }
            : {}),
        ...(ev.status === 'running' ? { status: 'running' } : {}),
    };

    // MM-05: tool-backed generated images carry `kind: 'generated_image'` + Drive url
    // so they render directly as full-res inline image cards AND appear in tool runs + <tool_trail>.
    if (ev.status !== 'running' && ev.ok === true && ev.kind === 'generated_image' && ev.url) {
        return {
            type: 'generated',
            tool: ev.tool || 'generate_image',
            fileId: ev.fileId,
            fileName: ev.filename,
            url: ev.url,
            mimeType: ev.mimeType || 'image/png',
            sizeBytes: ev.sizeBytes || 0,
            model: ev.model,
            ok: true,
            source: 'tool',
            ...pos,
        };
    }

    // A download url on a successful event IS the "produced a file" signal —
    // read/list tools never carry one, and any future file-producing tool
    // gets a card without touching this list. The tool name is only a label.
    if (ev.status !== 'running' && ev.ok === true && ev.url && ev.tool !== 'fetch_url') {
        return {
            type: 'created_file',
            tool: ev.tool,
            fileName: ev.filename || 'file',
            url: ev.url,
            mimeType: ev.mimeType || '',
            sizeBytes: ev.sizeBytes || 0,
            overwritten: !!ev.overwritten,
            ...dest,
            ...extras,
            ...pos,
        };
    }
    return { type: 'tool_event', tool: ev.tool, filename: ev.filename || null, ok: ev.ok !== false, ...dest, ...extras, ...pos };
}

/**
 * Append the shared non-image file-card parts (type badge + icon + filename)
 * to `el`. Used by both the uploaded-file attachment card and the model-
 * created-file download card so the structure stays in sync.
 */
export function appendFileCardParts(el, fileName, mimeType) {
    const badge = document.createElement('span');
    badge.className = 'att-badge';
    badge.textContent = getFileTypeLabel(fileName, mimeType);
    el.appendChild(badge);

    const iconDiv = document.createElement('div');
    iconDiv.className = 'att-icon';
    iconDiv.textContent = getFileIcon(mimeType);
    el.appendChild(iconDiv);

    const nameDiv = document.createElement('div');
    nameDiv.className = 'att-name';
    const fallbackName = t('common.fileFallback', {}, 'File');
    nameDiv.textContent = fileName || fallbackName;
    nameDiv.title = fileName || fallbackName;
    el.appendChild(nameDiv);
}

/**
 * Build a card for a model-created file (Track A). The card body is a real
 * <button> that opens the file in the file panel; the corner arrow is the
 * download link. They are DOM siblings (never nested interactives), so
 * keyboard activation and screen readers treat them as two distinct controls.
 */
export function buildCreatedFileCard(att) {
    const el = document.createElement('div');
    el.className = 'message-attachment message-attachment--file tool-file-card';

    const fileFallbackLower = t('common.fileLower', {}, 'file');
    const view = document.createElement('button');
    view.type = 'button';
    view.className = 'tool-file-view';
    view.title = t('chat.viewFileTitle', { fileName: att.fileName || fileFallbackLower }, `View ${att.fileName || fileFallbackLower}`);
    appendFileCardParts(view, att.fileName, att.mimeType);
    view.addEventListener('click', () => FilePanel.open(att));
    el.appendChild(view);

    const dl = document.createElement('a');
    dl.className = 'tool-file-dl';
    dl.href = att.url;
    dl.setAttribute('download', att.fileName || 'file');
    dl.title = t('chat.downloadFileTitle', { fileName: att.fileName || fileFallbackLower }, `Download ${att.fileName || fileFallbackLower}`);
    dl.innerHTML = '&#8681;'; // down arrow
    el.appendChild(dl);

    return el;
}

/** Build a compact chip describing a tool action (read/list, or a failure). */
export function buildToolChip(att) {
    const chip = document.createElement('span');
    chip.className = 'tool-chip' + (att.ok === false ? ' is-error' : '');
    const makeCode = (text) => {
        const c = document.createElement('code');
        c.textContent = text;
        return c;
    };
    const fileFallback = t('tools.fileFallback', {}, 'a file');
    const targetBuilder = att.filename ? () => makeCode(att.filename) : fileFallback;

    if (att.ok === false) {
        const toolName = att.tool || t('tools.genericTool', {}, 'tool');
        if (att.filename) {
            renderInlineTemplate(
                chip,
                t('tools.chipFailedWithTarget', {}, '{tool} failed — {target}'),
                { tool: toolName, target: () => makeCode(att.filename) }
            );
        } else {
            chip.textContent = t('tools.chipFailed', { tool: toolName }, `${toolName} failed`);
        }
    } else if (att.tool === 'read_file') {
        renderInlineTemplate(chip, t('tools.chipRead', {}, 'Read {target}'), { target: targetBuilder });
    } else if (att.tool === 'list_files') {
        chip.textContent = t('tools.chipListed', {}, 'Listed files');
    } else if (att.tool === 'create_file') {
        renderInlineTemplate(chip, t('tools.chipCreated', {}, 'Created {target}'), { target: targetBuilder });
    } else if (att.tool === 'edit_file') {
        renderInlineTemplate(chip, t('tools.chipEdited', {}, 'Edited {target}'), { target: targetBuilder });
    } else if (att.tool === 'move_file') {
        if (att.destination) {
            renderInlineTemplate(
                chip,
                t('tools.chipMovedTo', {}, 'Moved {target} to {destination}'),
                { target: targetBuilder, destination: att.destination }
            );
        } else {
            renderInlineTemplate(chip, t('tools.chipMoved', {}, 'Moved {target}'), { target: targetBuilder });
        }
    } else if (att.tool === 'write_scratchpad') {
        chip.textContent = t('tools.chipUpdatedScratchpad', {}, 'Updated scratchpad');
    } else if (att.tool === 'edit_scratchpad') {
        chip.textContent = t('tools.chipEditedScratchpad', {}, 'Edited scratchpad');
    } else if (att.tool === 'recent_chats') {
        chip.textContent = t('tools.chipCheckedRecentChats', {}, 'Checked recent chats');
    } else if (att.tool === 'search_chats') {
        chip.textContent = t('tools.chipSearchedPastChats', {}, 'Searched past chats');
    } else if (att.tool === 'read_chat') {
        chip.textContent = t('tools.chipReadPastChat', {}, 'Read past chat');
    } else if (att.tool === 'browse_solier') {
        chip.textContent = t('tools.chipBrowsedStudy', {}, 'Browsed study');
    } else {
        chip.textContent = att.tool || t('tools.chipUsed', {}, 'Tool used');
    }
    const chipIcon = att.ok === false
        ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    const iconSpan = document.createElement('span');
    iconSpan.className = 'tool-chip-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = chipIcon;
    chip.prepend(iconSpan, ' ');
    return chip;
}

/**
 * True when an attachment is a completed `save_memory` write that renders its
 * own inline Inspect Diff / Undo chip card (`MEM-03` D3).
 */
export function isMemoryWriteCardAttachment(att) {
    return Boolean(
        att
        && att.type === 'tool_event'
        && att.tool === 'save_memory'
        && att.status !== 'running'
        && att.ok !== false
        && att.revisionId
    );
}

/**
 * Refresh in-memory `memoryCount` / `noteCount` badges on personas, workspaces,
 * and projects after a chat-side `save_memory` or 1-click Undo completes.
 */
export function refreshMemoryOwnerCounts() {
    Promise.all([
        API.personas.list().catch(() => null),
        API.workspaces.list().catch(() => null),
        API.projects.list().catch(() => null),
    ]).then(([personas, workspaces, projects]) => {
        if (Array.isArray(personas)) {
            for (const p of personas) {
                if (state.personas[p.id] && Number.isFinite(p.memoryCount)) {
                    state.personas[p.id].memoryCount = p.memoryCount;
                }
            }
        }
        if (Array.isArray(workspaces)) {
            for (const w of workspaces) {
                if (state.workspaces[w.id] && Number.isFinite(w.noteCount)) {
                    state.workspaces[w.id].noteCount = w.noteCount;
                }
            }
        }
        if (Array.isArray(projects)) {
            for (const pr of projects) {
                if (state.projects[pr.id] && Number.isFinite(pr.noteCount)) {
                    state.projects[pr.id].noteCount = pr.noteCount;
                }
            }
        }
    });
}

function memoryScopePillLabel(scopeToken) {
    if (scopeToken === 'workspace') return t('memories.scopeWorkspace', {}, 'Workspace');
    if (scopeToken === 'project') return t('memories.scopeProject', {}, 'Project');
    if (scopeToken === 'personal') return t('memories.scopePersonal', {}, 'Personal');
    return t('memories.scopeGeneral', {}, 'General');
}

/**
 * Build a quiet inline card for a completed `save_memory` tool write with
 * non-modal word-level diff toggle (`buildRichDiff`) and 1-click Undo (`MEM-03`).
 */
export function buildMemoryWriteCard(att) {
    const card = document.createElement('div');
    card.className = 'memory-save-card' + (att.undone ? ' is-undone' : '');
    if (att.revisionId) card.dataset.revId = att.revisionId;

    const row = document.createElement('div');
    row.className = 'memory-save-row';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'memory-save-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
    row.appendChild(iconSpan);

    const action = typeof att.memoryAction === 'string' ? att.memoryAction.toLowerCase() : 'create';
    const actionEl = document.createElement('span');
    actionEl.className = 'memory-save-verb';
    actionEl.textContent = action === 'delete'
        ? t('tools.memory.cardRemoved', {}, 'Removed memory')
        : (action === 'update'
            ? t('tools.memory.cardUpdated', {}, 'Updated memory')
            : t('tools.memory.cardSaved', {}, 'Saved memory'));
    row.appendChild(actionEl);

    const titleText = (att.topicTitle || att.topicSlug || '').trim();
    if (titleText) {
        const sep = document.createElement('span');
        sep.className = 'memory-save-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '·';
        row.appendChild(sep);

        const titleEl = document.createElement('span');
        titleEl.className = 'memory-save-title';
        titleEl.textContent = titleText;
        titleEl.title = titleText;
        row.appendChild(titleEl);
    }

    const scopeEl = document.createElement('span');
    const safeScope = ['persona', 'workspace', 'project', 'personal'].includes(att.memoryScope)
        ? att.memoryScope
        : 'persona';
    scopeEl.className = `memory-save-scope is-${safeScope}`;
    scopeEl.textContent = memoryScopePillLabel(att.memoryScope);
    row.appendChild(scopeEl);

    const actionsEl = document.createElement('div');
    actionsEl.className = 'memory-save-actions';

    const diffPanel = document.createElement('div');
    diffPanel.className = 'memory-save-diff';
    diffPanel.hidden = true;

    let diffRendered = false;
    let diffLoading = false;

    const diffBtn = document.createElement('button');
    diffBtn.type = 'button';
    diffBtn.className = 'memory-save-btn';
    diffBtn.setAttribute('aria-expanded', 'false');
    diffBtn.textContent = t('tools.memory.inspectDiff', {}, 'Diff');
    diffBtn.addEventListener('click', async () => {
        const nextOpen = diffPanel.hidden;
        diffPanel.hidden = !nextOpen;
        diffBtn.setAttribute('aria-expanded', String(nextOpen));
        diffBtn.classList.toggle('is-open', nextOpen);
        if (!nextOpen || diffRendered || diffLoading) return;

        if (typeof att.diff === 'string' && att.diff) {
            diffPanel.replaceChildren(buildRichDiff(att.diff));
            diffRendered = true;
            return;
        }
        if (!att.revisionId) {
            diffPanel.replaceChildren(buildRichDiff(''));
            diffRendered = true;
            return;
        }
        diffLoading = true;
        const loadingNote = document.createElement('p');
        loadingNote.className = 'memory-save-diff-note';
        loadingNote.textContent = t('common.loading', {}, 'Loading…');
        diffPanel.replaceChildren(loadingNote);
        try {
            const res = await API.memories.getRevision(att.revisionId);
            const fetchedDiff = res?.revision?.diff || '';
            att.diff = fetchedDiff;
            diffPanel.replaceChildren(buildRichDiff(fetchedDiff));
            diffRendered = true;
        } catch (err) {
            const errNote = document.createElement('p');
            errNote.className = 'memory-save-diff-note is-error';
            errNote.textContent = t('tools.memory.diffLoadError', {}, "Couldn't load revision diff.");
            diffPanel.replaceChildren(errNote);
        } finally {
            diffLoading = false;
        }
    });
    actionsEl.appendChild(diffBtn);

    const appendUndoneBadge = () => {
        const badge = document.createElement('span');
        badge.className = 'memory-save-undone';
        badge.textContent = t('tools.memory.undoneBadge', {}, 'Undone');
        actionsEl.appendChild(badge);
    };

    if (att.undone) {
        appendUndoneBadge();
    } else if (att.revisionId) {
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'memory-save-btn memory-save-undo-btn';
        undoBtn.textContent = t('memory.toast.undoBtn', {}, 'Undo');
        undoBtn.addEventListener('click', async () => {
            undoBtn.disabled = true;
            try {
                await API.memories.undoRevision(att.revisionId);
                att.undone = true;
                // Keep streaming state aligned if clicked while the turn is still in flight.
                for (const sev of (state.streamingToolEvents || [])) {
                    if (sev && sev.revisionId === att.revisionId) sev.undone = true;
                }
                // Persist `undone: true` on the saved assistant message so reloads reflect it
                // (while `<tool_trail>` ignores `undone` to keep prompt caching intact).
                // Scan conversations by `revisionId` rather than relying on `card.closest(...)`
                // so a concurrent stream finalization / thread repaint cannot lose the flag.
                const candidateConvos = [
                    getActiveConversation(),
                    ...Object.values(state.conversations || {}),
                ].filter(Boolean);
                const seenConvoIds = new Set();
                for (const convo of candidateConvos) {
                    if (!convo.id || seenConvoIds.has(convo.id)) continue;
                    seenConvoIds.add(convo.id);
                    const msgs = Array.isArray(convo.messages) ? convo.messages : [];
                    let foundMsg = null;
                    for (let i = msgs.length - 1; i >= 0; i--) {
                        const m = msgs[i];
                        if (!Array.isArray(m?.attachments)) continue;
                        let matched = false;
                        for (const savedAtt of m.attachments) {
                            if (savedAtt && savedAtt.revisionId === att.revisionId) {
                                savedAtt.undone = true;
                                matched = true;
                            }
                        }
                        if (matched) {
                            foundMsg = m;
                            break;
                        }
                    }
                    if (foundMsg) {
                        if (foundMsg.id) {
                            API.messages.update(convo.id, foundMsg.id, {
                                content: foundMsg.content,
                                attachments: foundMsg.attachments,
                            }).catch((err) => {
                                console.warn('Could not persist memory undo flag on message:', err);
                            });
                        }
                        break;
                    }
                }
                refreshMemoryOwnerCounts();
                const markCardUndone = (cardNode) => {
                    if (!cardNode || cardNode.classList.contains('is-undone')) return;
                    cardNode.classList.add('is-undone');
                    const btn = cardNode.querySelector('.memory-save-undo-btn');
                    if (btn) btn.remove();
                    const act = cardNode.querySelector('.memory-save-actions');
                    if (act && !act.querySelector('.memory-save-undone')) {
                        const badge = document.createElement('span');
                        badge.className = 'memory-save-undone';
                        badge.textContent = t('tools.memory.undoneBadge', {}, 'Undone');
                        act.appendChild(badge);
                    }
                };
                markCardUndone(card);
                if (elements.messagesContainer) {
                    for (const liveCard of elements.messagesContainer.querySelectorAll('.memory-save-card')) {
                        if (liveCard.dataset.revId === att.revisionId) markCardUndone(liveCard);
                    }
                }
                showToast(t('memory.toast.undone', {}, 'Change undone'));
            } catch (err) {
                undoBtn.disabled = false;
                displayError(err, { action: t('errors.actions.undoMemory', {}, 'undo memory change') });
            }
        });
        actionsEl.appendChild(undoBtn);
    }

    row.appendChild(actionsEl);
    card.append(row, diffPanel);
    return card;
}

/**
 * True when an attachment carries structured `lockedPrompt` metadata from any tool
 * encountering an externally `Locked` Workspace or Project (`MEM-06` D6).
 */
export function isLockedAccessCardAttachment(att) {
    return Boolean(
        att
        && att.type === 'tool_event'
        && att.status !== 'running'
        && sanitizeLockedPrompt(att.lockedPrompt)
    );
}

/**
 * Re-sync every mounted `.locked-access-card` in `#messagesContainer` after a grant
 * click or after a single-turn `'once'` grant is consumed at turn end (`MEM-06` D6).
 */
export function syncVisibleLockedAccessCards(conversationId = state.activeConversationId) {
    if (!elements.messagesContainer) return;
    for (const node of elements.messagesContainer.querySelectorAll('.locked-access-card')) {
        if (conversationId && node.dataset.convoId && node.dataset.convoId !== conversationId) continue;
        if (typeof node._syncLockedCard === 'function') node._syncLockedCard();
    }
}

/**
 * Build an inline permission card offering temporary session (`'chat'`) or single-turn
 * (`'once'`) access to a `Locked` Workspace or Project without mutating persistent
 * `is_locked` or historical `<tool_trail>` bytes (`MEM-06` D6, `PC-01`).
 */
export function buildLockedAccessCard(att, { conversationId = null } = {}) {
    const lp = sanitizeLockedPrompt(att?.lockedPrompt);
    const card = document.createElement('div');
    card.className = 'locked-access-card';
    if (!lp) return card;

    const key = lockedPromptKey(lp);
    const pinnedConvoId = conversationId || state.activeConversationId || '';
    card.dataset.lockKey = key;
    if (pinnedConvoId) card.dataset.convoId = pinnedConvoId;

    const head = document.createElement('div');
    head.className = 'locked-access-head';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'locked-access-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    head.appendChild(iconSpan);

    const copy = document.createElement('div');
    copy.className = 'locked-access-copy';

    const titleEl = document.createElement('div');
    titleEl.className = 'locked-access-title';
    if (lp.containerType === 'project') {
        const displayName = lp.parentWorkspaceName
            ? `${lp.parentWorkspaceName} / ${lp.containerName}`
            : lp.containerName;
        titleEl.textContent = t('tools.lockedCard.projectTitle', { name: displayName }, `Project "${displayName}" is locked`);
    } else {
        titleEl.textContent = t('tools.lockedCard.workspaceTitle', { name: lp.containerName }, `Workspace "${lp.containerName}" is locked`);
    }
    copy.appendChild(titleEl);

    const descEl = document.createElement('div');
    descEl.className = 'locked-access-desc';
    descEl.textContent = t(
        'tools.lockedCard.desc',
        {},
        'Grant temporary access in this chat without unlocking it everywhere.'
    );
    copy.appendChild(descEl);
    head.appendChild(copy);

    const footer = document.createElement('div');
    footer.className = 'locked-access-footer';

    let saving = false;

    const resolveConvo = () => {
        const cid = card.dataset.convoId || state.activeConversationId;
        return (cid && state.conversations[cid]) || getActiveConversation() || null;
    };

    const resolveLatestResolution = (convo) => {
        let latest = ['once', 'chat', 'denied'].includes(att.grantResolution) ? att.grantResolution : null;
        const msgs = Array.isArray(convo?.messages) ? convo.messages : [];
        for (let i = msgs.length - 1; i >= 0; i--) {
            const atts = Array.isArray(msgs[i]?.attachments) ? msgs[i].attachments : [];
            for (let j = atts.length - 1; j >= 0; j--) {
                const a = atts[j];
                if (!a || !['once', 'chat', 'denied'].includes(a.grantResolution)) continue;
                const aLp = sanitizeLockedPrompt(a.lockedPrompt);
                if (lockedPromptKey(aLp) === key) return a.grantResolution;
            }
        }
        return latest;
    };

    const applyGrant = async (nextGrant) => {
        if (saving) return;
        const convo = resolveConvo();
        if (!convo?.id) return;
        saving = true;
        footer.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        try {
            const res = await API.conversations.setContainerGrant(convo.id, {
                containerType: lp.containerType,
                containerId: lp.containerId,
                grant: nextGrant,
            });
            if (res && res.lockedContainerGrants) {
                convo.lockedContainerGrants = res.lockedContainerGrants;
            }
            const nextResolution = nextGrant === 'deny' ? 'denied' : nextGrant;
            att.grantResolution = nextResolution;

            for (const sev of (state.streamingToolEvents || [])) {
                const sevLp = sanitizeLockedPrompt(sev?.lockedPrompt);
                if (lockedPromptKey(sevLp) === key) {
                    sev.grantResolution = nextResolution;
                }
            }

            const msgs = Array.isArray(convo.messages) ? convo.messages : [];
            for (const m of msgs) {
                if (!Array.isArray(m?.attachments)) continue;
                let touched = false;
                for (const savedAtt of m.attachments) {
                    const savedLp = sanitizeLockedPrompt(savedAtt?.lockedPrompt);
                    if (lockedPromptKey(savedLp) === key) {
                        savedAtt.grantResolution = nextResolution;
                        touched = true;
                    }
                }
                if (touched && m.id) {
                    API.messages.update(convo.id, m.id, {
                        content: m.content,
                        attachments: m.attachments,
                    }).catch((err) => {
                        console.warn('Could not persist locked container grant resolution on message:', err);
                    });
                }
            }

            saving = false;
            syncVisibleLockedAccessCards(convo.id);

            if (nextGrant === 'once') {
                showToast(t('tools.lockedCard.toastOnce', { name: lp.containerName }, `Allowed "${lp.containerName}" for your next reply`));
            } else if (nextGrant === 'chat') {
                showToast(t('tools.lockedCard.toastChat', { name: lp.containerName }, `Allowed "${lp.containerName}" for this chat`));
            } else {
                showToast(t('tools.lockedCard.toastDenied', { name: lp.containerName }, `Kept "${lp.containerName}" locked`));
            }
        } catch (err) {
            saving = false;
            renderFooter();
            displayError(err, { action: t('errors.actions.updateLockedGrant', {}, 'update locked container access') });
        }
    };

    const makeBtn = (label, nextGrant, { primary = false } = {}) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'locked-access-btn' + (primary ? ' is-primary' : '');
        btn.dataset.grantAction = nextGrant;
        btn.textContent = label;
        btn.disabled = saving;
        btn.addEventListener('click', () => applyGrant(nextGrant));
        return btn;
    };

    const makeBadge = (label, { active = false } = {}) => {
        const badge = document.createElement('span');
        badge.className = 'locked-access-badge' + (active ? ' is-active' : '');
        badge.textContent = label;
        return badge;
    };

    function renderFooter() {
        const isGloballyUnlocked = lp.containerType === 'workspace'
            ? Boolean(state.workspaces?.[lp.containerId] && !state.workspaces[lp.containerId].isLocked)
            : Boolean(
                state.projects?.[lp.containerId]
                && !state.projects[lp.containerId].isLocked
                && !(state.projects[lp.containerId].workspaceId && state.workspaces?.[state.projects[lp.containerId].workspaceId]?.isLocked)
            );
        if (isGloballyUnlocked) {
            card.classList.toggle('is-granted', false);
            card.classList.toggle('is-muted', true);
            footer.replaceChildren(
                makeBadge(t('tools.lockedCard.statusGlobalUnlocked', {}, 'Unlocked'))
            );
            return;
        }

        const convo = resolveConvo();
        const grants = convo?.lockedContainerGrants;
        const bucket = lp.containerType === 'workspace' ? grants?.workspaces : grants?.projects;
        const liveGrant = bucket && (bucket[lp.containerId] === 'once' || bucket[lp.containerId] === 'chat')
            ? bucket[lp.containerId]
            : null;
        const resolution = resolveLatestResolution(convo);

        card.classList.toggle('is-granted', Boolean(liveGrant));
        card.classList.toggle('is-muted', !liveGrant && (resolution === 'denied' || resolution === 'once'));
        footer.replaceChildren();

        if (liveGrant === 'once') {
            footer.append(
                makeBadge(t('tools.lockedCard.statusOnce', {}, 'Allowed for next reply'), { active: true }),
                makeBtn(t('tools.lockedCard.allowChatBtn', {}, 'Allow for this chat'), 'chat'),
                makeBtn(t('tools.lockedCard.revokeBtn', {}, 'Revoke'), 'deny'),
            );
        } else if (liveGrant === 'chat') {
            footer.append(
                makeBadge(t('tools.lockedCard.statusChat', {}, 'Allowed for this chat'), { active: true }),
                makeBtn(t('tools.lockedCard.revokeBtn', {}, 'Revoke'), 'deny'),
            );
        } else if (resolution === 'once') {
            footer.append(
                makeBadge(t('tools.lockedCard.statusUsedOnce', {}, 'Used for 1 reply · locked again')),
                makeBtn(t('tools.lockedCard.allowOnceBtn', {}, 'Allow once'), 'once', { primary: true }),
                makeBtn(t('tools.lockedCard.allowChatBtn', {}, 'Allow for this chat'), 'chat'),
            );
        } else if (resolution === 'denied') {
            footer.append(
                makeBadge(t('tools.lockedCard.statusDenied', {}, 'Kept locked')),
                makeBtn(t('tools.lockedCard.allowOnceBtn', {}, 'Allow once'), 'once', { primary: true }),
                makeBtn(t('tools.lockedCard.allowChatBtn', {}, 'Allow for this chat'), 'chat'),
            );
        } else {
            footer.append(
                makeBtn(t('tools.lockedCard.allowOnceBtn', {}, 'Allow once'), 'once', { primary: true }),
                makeBtn(t('tools.lockedCard.allowChatBtn', {}, 'Allow for this chat'), 'chat'),
                makeBtn(t('tools.lockedCard.keepLockedBtn', {}, 'Keep locked'), 'deny'),
            );
        }
    }

    card._syncLockedCard = renderFooter;
    renderFooter();
    card.append(head, footer);
    return card;
}

export function renderMessageAttachments(attachments, containerDiv, { openToolRuns = false, seenLockKeys = null, conversationId = null } = {}) {
    if (!attachments || attachments.length === 0) return;

    // Group tool steps (`tool_event` + `created_file`) into one quiet A+C
    // disclosure (UIP-10), while keeping clickable created-file cards,
    // actionable `save_memory` Diff/Undo cards, and `Locked` container
    // permission cards visible directly beneath it.
    const localSeenLocks = seenLockKeys instanceof Set ? seenLockKeys : new Set();
    const toolSteps = [];
    const createdFiles = [];
    const memoryWriteCards = [];
    const lockedAccessCards = [];
    const others = [];
    for (const att of attachments) {
        if (!att) continue;
        if (att.type === 'created_file') {
            toolSteps.push(att);
            createdFiles.push(att);
        } else if (att.type === 'generated' && att.tool === 'generate_image') {
            toolSteps.push(att);
            others.push(att);
        } else if (att.type === 'tool_event') {
            toolSteps.push(att);
            if (isMemoryWriteCardAttachment(att)) {
                memoryWriteCards.push(att);
            }
            if (isLockedAccessCardAttachment(att)) {
                const key = lockedPromptKey(sanitizeLockedPrompt(att.lockedPrompt));
                if (key && !localSeenLocks.has(key)) {
                    localSeenLocks.add(key);
                    lockedAccessCards.push(att);
                }
            }
        } else {
            others.push(att);
        }
    }

    const allStepsHaveDedicatedMemoryCards = toolSteps.length > 0
        && toolSteps.every(isMemoryWriteCardAttachment);
    if (toolSteps.length > 0 && (openToolRuns || !allStepsHaveDedicatedMemoryCards)) {
        const shouldOpen = openToolRuns || toolSteps.some(s => s.status === 'running');
        containerDiv.appendChild(buildToolRunDisclosure(toolSteps, { open: shouldOpen }));
    }
    for (const att of memoryWriteCards) {
        containerDiv.appendChild(buildMemoryWriteCard(att));
    }
    for (const att of lockedAccessCards) {
        containerDiv.appendChild(buildLockedAccessCard(att, { conversationId }));
    }
    for (const att of createdFiles) {
        containerDiv.appendChild(buildCreatedFileCard(att));
    }

    others.forEach(att => {
        const attEl = document.createElement('div');
        attEl.className = 'message-attachment';

        const inlineUrl = att.url
            ? (att.url.includes('?') ? `${att.url}&inline=1` : `${att.url}?inline=1`)
            : null;
        const isYouTube = att.type === 'youtube' && att.url;
        const isWebLink = att.type === 'web_link' && /^https?:\/\//i.test(att.url || '');
        const isImage = (att.type === 'image' || att.type === 'generated') && (inlineUrl || att.imageStoreKey);
        const isVideo = att.type === 'video' && inlineUrl;
        const isAudio = att.type === 'audio' && inlineUrl;

        if (isYouTube) {
            attEl.classList.add('message-attachment--youtube');
            const link = document.createElement('a');
            link.className = 'youtube-card-link';
            link.href = att.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            const thumb = att.thumbnailUrl || (att.videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(att.videoId)}/hqdefault.jpg` : '');
            const ytLabel = t('chat.youtubeVideo', {}, 'YouTube video');
            link.innerHTML = `
                <div class="youtube-card-thumb">
                    ${thumb ? `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(ytLabel).replace(/"/g, '&quot;')}" loading="lazy">` : ''}
                    <span class="yt-play-badge" aria-hidden="true">▶</span>
                </div>
                <div class="att-name" title="${escapeHtml(att.url)}">${escapeHtml(att.fileName || ytLabel)}</div>
            `;
            attEl.appendChild(link);
        } else if (isWebLink) {
            attEl.classList.add('message-attachment--link');
            const link = document.createElement('a');
            link.className = 'web-link-card';
            link.href = att.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.title = att.url;
            const displayLabel = att.label || att.fileName || att.host || att.url;
            link.innerHTML = `
                <svg class="web-link-card-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>
                <span class="web-link-card-label">${escapeHtml(displayLabel)}</span>
                <span class="web-link-card-ext" aria-hidden="true">↗</span>
            `;
            attEl.appendChild(link);
        } else if (isImage) {
            if (att.type === 'generated') {
                // Badge label comes from data-badge so i18n can translate it cleanly.
                attEl.classList.add('generated-image');
                attEl.dataset.badge = t('chat.aiGenerated', {}, 'AI generated');
            } else {
                const badge = document.createElement('span');
                badge.className = 'att-badge';
                badge.textContent = getFileTypeLabel(att.fileName, att.mimeType);
                attEl.appendChild(badge);
            }

            const imgWrapper = document.createElement('div');
            imgWrapper.className = 'attachment-image-wrapper';

            const img = document.createElement('img');
            img.alt = att.fileName || (att.type === 'generated'
                ? t('chat.generatedImage.one', {}, 'Generated image')
                : t('chat.attachedImageAlt', {}, 'Attached image'));
            img.loading = 'lazy';
            img.classList.add('is-clickable');
            if (inlineUrl) {
                img.src = inlineUrl;
            } else if (att.imageStoreKey) {
                ImageStore.get(att.imageStoreKey).then(url => {
                    if (url) img.src = url;
                });
            }
            img.addEventListener('click', () => {
                if (img.src) {
                    openImageLightbox(img.src, {
                        alt: img.alt,
                        filename: att.fileName || 'image.png',
                        downloadUrl: att.url || img.src,
                    });
                }
            });
            imgWrapper.appendChild(img);

            if (att.type === 'generated') {
                const downloadBtn = document.createElement('button');
                downloadBtn.type = 'button';
                downloadBtn.className = 'download-btn';
                downloadBtn.innerHTML = '&#8681;'; // Down arrow
                downloadBtn.title = t('chat.downloadImageTitle', {}, 'Download image');
                downloadBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    downloadGeneratedImage(att);
                });
                imgWrapper.appendChild(downloadBtn);
            }

            attEl.appendChild(imgWrapper);

            // Filename caption for uploaded images (and Drive-named generated images).
            if (att.fileName && att.type !== 'generated') {
                const nameDiv = document.createElement('div');
                nameDiv.className = 'att-name';
                nameDiv.textContent = att.fileName;
                nameDiv.title = att.fileName;
                attEl.appendChild(nameDiv);
            }
        } else if (isVideo) {
            attEl.classList.add('message-attachment--video');
            const video = document.createElement('video');
            video.controls = true;
            video.preload = 'metadata';
            video.src = inlineUrl;
            attEl.appendChild(video);
            if (att.fileName) {
                const nameDiv = document.createElement('div');
                nameDiv.className = 'att-name';
                nameDiv.textContent = att.fileName;
                nameDiv.title = att.fileName;
                attEl.appendChild(nameDiv);
            }
        } else if (isAudio) {
            attEl.classList.add('message-attachment--audio');
            const audio = document.createElement('audio');
            audio.controls = true;
            audio.preload = 'metadata';
            audio.src = inlineUrl;
            attEl.appendChild(audio);
            if (att.fileName) {
                const nameDiv = document.createElement('div');
                nameDiv.className = 'att-name';
                nameDiv.textContent = att.fileName;
                nameDiv.title = att.fileName;
                attEl.appendChild(nameDiv);
            }
        } else {
            // Non-image file → compact card (type badge + icon + filename).
            attEl.classList.add('message-attachment--file');
            appendFileCardParts(attEl, att.fileName, att.mimeType);
            if (att.url) {
                const isPdfAtt = att.mediaKind === 'pdf'
                    || (att.mimeType || '').toLowerCase() === 'application/pdf'
                    || /\.pdf$/i.test(att.fileName || '');
                attEl.classList.add('is-clickable');
                const pdfFallback = t('common.pdfLower', {}, 'PDF');
                const fileFallbackLower = t('common.fileLower', {}, 'file');
                attEl.title = isPdfAtt
                    ? t('chat.previewPdfTitle', { fileName: att.fileName || pdfFallback }, `Preview ${att.fileName || pdfFallback}`)
                    : t('chat.downloadFileTitle', { fileName: att.fileName || fileFallbackLower }, `Download ${att.fileName || fileFallbackLower}`);
                attEl.addEventListener('click', () => {
                    if (isPdfAtt) {
                        FilePanel.open({
                            fileName: att.fileName,
                            url: att.url,
                            mimeType: att.mimeType || 'application/pdf',
                            sizeBytes: att.fileSize || att.sizeBytes || 0,
                        });
                        return;
                    }
                    const a = document.createElement('a');
                    a.href = att.url;
                    a.download = att.fileName || 'file';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                });
            }
        }

        containerDiv.appendChild(attEl);
    });
}

/**
 * Download a generated image (Drive-backed URL or legacy IndexedDB blob).
 * @param {Object} attachment - The attachment metadata
 */
export async function downloadGeneratedImage(attachment) {
    if (attachment.url) {
        const a = document.createElement('a');
        a.href = attachment.url;
        a.download = attachment.fileName || 'generated-image.png';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
    }

    const blob = await ImageStore.getBlob(attachment.imageStoreKey);
    if (!blob) {
        console.error('Image not found for download');
        return;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = attachment.fileName || 'generated-image.png';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// The router paints a chat view through this; see js/shell.js.
registerShell({ renderChatThread });
