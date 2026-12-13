/**
 * The file panel (R-03, moved verbatim from main.js).
 *
 * Shows a model-created or user-uploaded working file beside the chat: viewer,
 * editor, revision history, version restore, and the per-file context toggle.
 * At ~1,300 lines it was already the most self-contained region of the old
 * file, which is why it moves as one piece rather than being split further —
 * see docs/design/REFACTOR_PLAN.md.
 *
 * The INJECT_MODE_* constants travel with it because nothing else uses them.
 */

import { state, getActivePersona } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { UiPrefs } from '../ui-prefs.js';
import { renderMarkdown } from '../util/markdown.js';
import { escapeHtml, formatFileSize, formatTimeAgo, getFileTypeLabel } from '../util/format.js';
import { diffStats, buildRichDiff } from '../util/diff.js';
import { positionPopover } from '../components/menus.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { confirmDialog, promptNewFileName } from '../components/dialogs.js';
import { openImageLightbox } from '../components/lightbox.js';
// One-way, like chat/expressions.js → avatar.js: the panel resizes the chat
// column, so it tells the avatar to re-derive its position. The avatar knows
// nothing about the panel.
import { repositionFloatingAvatar } from '../avatar.js';
import { t, formatDateTime, formatLocaleNumber } from '../i18n.js';

// Chat working-file inject modes (CT-04). Order IS the cycle order, and matches
// the server's INJECT_MODES so a round trip can't disagree with the UI.
const INJECT_MODES = ['auto', 'pin', 'mute'];

const INJECT_MODE_ICONS = {
    auto: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/></svg>',
    pin: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    mute: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="5.64" y1="5.64" x2="18.36" y2="18.36"/></svg>',
};

function getInjectModeTitle(mode) {
    if (mode === 'pin') return t('files.injectPinTitle', {}, 'Pinned — kept in context every turn. Click to mute.');
    if (mode === 'mute') return t('files.injectMuteTitle', {}, 'Muted — never loaded automatically. Click for auto.');
    return t('files.injectAutoTitle', {}, 'Auto — kept in context after changes, then read on demand. Click to pin.');
}

// ===== File Panel (edit-in-context slice 1: viewer) =====
// Shows a model-created file beside the chat instead of only as a download
// card. Device-local filePanelMode picks between auto-opening on create_file
// activity and a quiet edge-tab alert; small screens never auto-open (the
// panel is a full-screen overlay there).
export const FilePanel = {
    // File currently associated with the panel: { fileName, url, mimeType,
    // sizeBytes } (the created_file attachment shape). Kept even while the
    // panel is closed so the edge tab can reopen it.
    file: null,
    // Which conversation `file` belongs to — syncUi re-derives on mismatch.
    conversationId: null,
    isOpen: false,
    unseen: false,   // live activity arrived while closed → tab dot pulses
    rawMode: false,  // markdown only: show source instead of rendered
    editMode: false, // user is editing in a textarea (slice 3)
    isNewDraft: false, // CF-03: unsaved local draft of a brand-new text file
    // FC-04: a container/Downloads file opened from a file LIST (not a chat).
    // `standalone` decouples the panel from conversation plumbing; historyMode
    // shows the revision log instead of the file's content.
    standalone: false,
    standaloneView: null, // the mainView key it was opened on (dismiss on nav away)
    historyMode: false,
    // CF-01b: the panel is showing the chat's file LIST (browser view) rather
    // than a single file. The top-bar files button opens here; picking a file
    // switches to the viewer.
    browseMode: false,
    historyRevisions: [],  // FC-06b: fetched revisions, NEWEST first
    selectedRevId: null,   // the version shown in the detail pane
    conflict: false, // the assistant rewrote the file mid-edit (Save confirms)
    locked: false,   // SP-03b: editor read-only while the model's turn is in flight
    _fetchSeq: 0,    // ignore stale fetch responses after rapid updates
    _cache: null,    // { url, text } — last fetched content, so raw/rendered
                     // toggles and card re-clicks don't re-download
    _draftBaseline: null,   // text the open draft started from (dirty check)
    // Server-resolved scratchpad state from the last context fetch (SP-03a):
    // the files view shows the pad's toggle without the pad being open, and
    // only the server can see whether an untouched pad has auto-armed.
    _scratchpadResolved: null,
    _pendingActivity: null, // { att, convoId } that arrived mid-edit; re-
                            // dispatched when the draft closes

    MAX_RENDER_CHARS: 500000,
    // Above this size, skip markdown/highlight parsing and show plain text —
    // a synchronous parse of hundreds of KB visibly janks the main thread.
    MAX_RICH_RENDER_CHARS: 150000,

    isMobile() {
        return window.matchMedia('(max-width: 768px)').matches;
    },

    mode() {
        return UiPrefs.get('filePanelMode') === 'click' ? 'click' : 'auto';
    },

    /**
     * Live create_file activity. `convoId` is the conversation the turn was
     * sent in, pinned at request time — if the user switched chats while the
     * turn was in flight, the event is ignored here (the file still persists
     * in that chat's message attachments, so its edge tab reappears on
     * return via syncUi's re-derivation).
     */
    notifyActivity(att, convoId) {
        if (!att || att.type !== 'created_file' || !att.url) return;
        if (convoId && convoId !== state.activeConversationId) return;
        // The file's content just changed server-side — drop the stale cache.
        if (this._cache && this._cache.url === att.url) this._cache = null;
        // Never clobber an in-progress user edit: same file → flag the
        // conflict so Save asks before overwriting; a different file is
        // queued and re-dispatched when the edit ends, so its panel/edge-tab
        // signal isn't lost.
        if (this.editMode) {
            if (this.file && this.file.url === att.url) {
                this.conflict = true;
                // While locked (SP-03b) the lock note is shown instead; the
                // conflict note is revealed when the turn ends (syncTurnLock).
                if (elements.filePanelConflict && !this.locked) elements.filePanelConflict.hidden = false;
            } else {
                this._pendingActivity = { att, convoId };
            }
            return;
        }
        if (this.isOpen || (this.mode() === 'auto' && !this.isMobile())) {
            this.open(att);
        } else {
            this.file = att;
            this.conversationId = state.activeConversationId;
            this.unseen = true;
            this.syncUi();
        }
    },

    /** Open the panel on a file (from activity, a card click, or the tab). */
    async open(att) {
        if (!att || !att.url) return;
        // A card click while editing another file must not discard the draft.
        if (this.editMode && this.file && this.file.url !== att.url) {
            if (!(await this.confirmDiscardDraft())) return;
        } else if (this.editMode && this.hasUnsavedDraft()) {
            if (!(await this.confirmDiscardDraft())) return;
        }
        this.exitEditMode();
        this._fetchSeq++;
        this.standalone = false;
        this.historyMode = false;
        this.browseMode = false;
        this.isNewDraft = false;
        this.file = att;
        this.conversationId = state.activeConversationId;
        this.isOpen = true;
        this.unseen = false;
        this.rawMode = false;
        this.renderHeader();
        this.loadContent();
        this.syncUi();
    },

    /**
     * Open the panel to the BROWSER view: the chat's file list (CF-01b). This
     * is what the top-bar files button opens. The list is fetched per opening,
     * not cached — a tool can add a file on any turn, and a stale list is worse
     * than a brief "Loading…".
     */
    async openBrowser() {
        if (!state.activeConversationId) return;
        if (!(await this.confirmDiscardDraft())) return;
        this.exitEditMode();
        this._fetchSeq++;
        this.standalone = false;
        this.historyMode = false;
        this.browseMode = true;
        this.isNewDraft = false;
        this.conversationId = state.activeConversationId;
        this.isOpen = true;
        this.unseen = false;
        this.renderHeader();
        this.loadBrowser();
        this.syncUi();
    },

    /**
     * Top-bar files button. Adaptive so the button always "goes to the files":
     * closed → open the list; showing a single file → switch to the list;
     * already on the list → close.
     */
    toggleExplorer() {
        if (this.isOpen && this.browseMode && !this.standalone) {
            this.close();
        } else {
            this.openBrowser();
        }
    },

    /**
     * Drag the handle on the panel's left edge to resize it (desktop only),
     * mirroring the sidebar's handle: clamped, persisted per-device at gesture
     * end, reset on double-click.
     *
     * The clamp is the contract the user asked for — the panel keeps at least
     * MIN_W and the chat column at least CHAT_MIN, and the drag shares out
     * whatever is left. CSS enforces the same floors independently (see
     * .file-panel's max-width), so a window resize can't break them either.
     */
    setupResize() {
        const handle = document.getElementById('filePanelResizeHandle');
        const panel = elements.filePanel;
        if (!handle || !panel) return;

        const MIN_W = 320;
        const CHAT_MIN = 420;
        // Whatever is left after the sidebar column and the chat's floor.
        const maxW = () => {
            const sidebar = elements.sidebar;
            // Rendered width, so a collapsed/overlay sidebar isn't charged for.
            const sidebarW = sidebar && window.getComputedStyle(sidebar).position !== 'fixed'
                ? sidebar.getBoundingClientRect().width
                : 0;
            return Math.max(MIN_W, Math.round(window.innerWidth - sidebarW - CHAT_MIN));
        };
        const clamp = (w) => Math.max(MIN_W, Math.min(maxW(), Math.round(w)));

        let dragging = false;
        let startX = 0;
        let startW = 0;
        let currentW = 0;

        const applyLive = (w) => {
            currentW = clamp(w);
            document.documentElement.style.setProperty('--file-panel-width', `${currentW}px`);
            repositionFloatingAvatar(); // the chat column just changed width
        };

        handle.addEventListener('pointerdown', (e) => {
            dragging = true;
            startX = e.clientX;
            startW = panel.getBoundingClientRect().width;
            handle.classList.add('dragging');
            try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            e.preventDefault();
        });

        handle.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            applyLive(startW - (e.clientX - startX)); // drag LEFT widens
        });

        const endDrag = (e) => {
            if (!dragging) return;
            dragging = false;
            handle.classList.remove('dragging');
            try { handle.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
            UiPrefs.set('filePanelWidth', currentW); // persist once, at gesture end
        };
        handle.addEventListener('pointerup', endDrag);
        handle.addEventListener('pointercancel', endDrag);

        // Double-click clears the pinned width, handing the panel back to its
        // responsive CSS default rather than to some other fixed number.
        handle.addEventListener('dblclick', () => {
            document.documentElement.style.removeProperty('--file-panel-width');
            UiPrefs.set('filePanelWidth', null);
        });

        // CF-03: warn before closing or reloading the tab with unsaved edits.
        if (!this._beforeUnloadBound) {
            this._beforeUnloadBound = true;
            window.addEventListener('beforeunload', (e) => {
                if (this.hasUnsavedDraft()) {
                    e.preventDefault();
                    e.returnValue = '';
                }
            });
        }
    },

    // ---- Scratchpad (SP-03a) ----

    /** Whether the panel is currently showing the conversation's scratchpad. */
    isScratchpad() {
        return !!(this.file && this.file.scratchpad);
    },

    /**
     * Open the conversation's scratchpad in the panel. Modelled as a special
     * "file" whose url is the /scratchpad/content endpoint, so the panel's
     * load / edit / history / restore machinery (all url-convention-driven)
     * works on it unchanged.
     */
    openScratchpad() {
        if (!state.activeConversationId) return;
        this.open({
            fileName: t('files.scratchpad', {}, 'Scratchpad'),
            url: API.conversations.scratchpad.contentUrl(state.activeConversationId),
            mimeType: 'text/markdown',
            scratchpad: true,
        });
    },

    /**
     * Effective scratchpad-enabled state, mirroring the server's
     * resolveScratchpadEnabled: override ?? persona base ?? auto-arm on a
     * non-empty pad. The auto-arm leg uses the loaded content (available
     * whenever the toggle is shown, i.e. the pad is open), so a pad the model
     * filled reads as active even before the user touches the toggle.
     */
    scratchpadEffectiveEnabled() {
        const convo = state.conversations[state.activeConversationId];
        if (!convo) return false;
        if (convo.scratchpadEnabled === true) return true;
        if (convo.scratchpadEnabled === false) return false;
        const persona = getActivePersona();
        if (persona?.modelConfig?.scratchpadEnabled === true) return true;
        const cache = this._cache;
        if (cache && this.file && cache.url === this.file.url) return cache.text.trim() !== '';
        // Auto-arm without the pad's content in hand (the files view, where the
        // pad isn't open): fall back to the server's own resolution from the
        // last context fetch, which reads the pad directly.
        return this._scratchpadResolved === true;
    },

    /** Reflect the effective enabled state on the header toggle. */
    syncScratchpadToggle() {
        this.paintScratchpadToggle(elements.filePanelScratchpadToggle);
    },

    /**
     * The same toggle on the files-view pad row (kept in sync separately
     * because the two surfaces are never on screen at once).
     */
    syncScratchpadRowToggle() {
        this.paintScratchpadToggle(document.getElementById('fpBrowserScratchpadToggle'));
    },

    /** Paint one scratchpad toggle button from the effective enabled state. */
    paintScratchpadToggle(btn) {
        if (!btn) return;
        const on = this.scratchpadEffectiveEnabled();
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', String(on));
        const label = btn.querySelector('.scratchpad-toggle-label');
        if (label) {
            label.textContent = on
                ? t('common.active', {}, 'Active')
                : t('common.off', {}, 'Off');
        }
        btn.title = on
            ? t('files.scratchpadOnTitle', {}, 'The assistant can see and edit this scratchpad — click to turn off')
            : t('files.scratchpadOffTitle', {}, "The assistant can't see this scratchpad yet — click to turn on");
    },

    /** Flip the per-conversation scratchpad override and persist it. */
    async toggleScratchpadEnabled() {
        const convo = state.conversations[state.activeConversationId];
        if (!convo) return;
        const next = !this.scratchpadEffectiveEnabled();
        convo.scratchpadEnabled = next;
        // Both surfaces read the same effective state; whichever is on screen
        // updates, the other is rebuilt from it when it next renders.
        this.syncScratchpadToggle();
        this.syncScratchpadRowToggle();
        try {
            await API.conversations.update(convo.id, { scratchpadEnabled: next });
        } catch (err) {
            console.error('Failed to save scratchpad toggle:', err);
        }
    },

    /**
     * The model edited the scratchpad during its turn (SP-03a live refresh).
     * If the pad is open in view mode, drop the stale cache and reload so the
     * user sees the model's change without reopening. (The hard lock + richer
     * conflict handling is SP-03b; here, edit mode is already blocked while a
     * turn is in flight by the state.isLoading guards.)
     */
    refreshScratchpadFromActivity(convoId) {
        if (!this.isScratchpad() || !this.isOpen) return;
        if (convoId && convoId !== state.activeConversationId) return;
        if (this.editMode) return;
        this._cache = null;
        if (this.historyMode) this.showHistory();
        else this.loadContent();
    },

    /**
     * Auto-save a dirty scratchpad draft before a send (Decision 11): for the
     * pad, sending IS the commit gesture, so the model gets the committed
     * content rather than stale pre-draft text. Awaited by the send path so the
     * write lands before the server assembles the request. Returns the pad to
     * view mode either way (a send closes the editor).
     */
    async autoSaveScratchpadOnSend() {
        if (!this.isScratchpad() || !this.editMode) return;
        const ta = document.getElementById('filePanelEditor');
        if (!ta) return;
        const file = this.file;
        const text = ta.value;
        const dirty = typeof this._draftBaseline === 'string' && text !== this._draftBaseline;
        if (dirty) {
            try {
                await API.files.saveText(file.url, text);
                this._cache = { url: file.url, text };
                this.maybeAutoArmScratchpad(text);
            } catch (err) {
                console.error('Auto-save scratchpad on send failed:', err);
                showToast(
                    t('files.scratchpadSaveBeforeSendError', {}, "Couldn't save the scratchpad before sending."),
                    { type: 'warning' }
                );
            }
        }
        if (this.file === file) this.returnToView();
    },

    /**
     * Lock the panel editor while the model's turn is in flight (Decision 10):
     * an open editor goes read-only with a note, and unlocks when the turn ends.
     * Simultaneous editing has no benefit and several failure modes, so it is
     * simply prevented. Driven from state.isLoading via updateSendButtonState,
     * so every turn start/end syncs it. (The scratchpad also auto-saves on send,
     * so it is in view mode during the turn; this covers a file editor left open
     * across a send.)
     */
    syncTurnLock() {
        const locked = !!state.isLoading;
        if (this.locked === locked) return;
        this.locked = locked;
        const ta = document.getElementById('filePanelEditor');
        if (ta) ta.readOnly = locked;
        if (elements.filePanelSaveBtn) elements.filePanelSaveBtn.disabled = locked;
        if (elements.filePanel) elements.filePanel.classList.toggle('is-locked', locked);
        if (elements.filePanelLockNote) elements.filePanelLockNote.hidden = !(locked && this.editMode);
        // The lock note supersedes the file conflict note while a turn runs; when
        // the turn ends, reveal the conflict note if the model changed this file
        // meanwhile (the "you were locked out, saving overwrites" signal).
        if (elements.filePanelConflict) {
            elements.filePanelConflict.hidden = locked ? true : !(this.conflict && this.editMode);
        }
    },

    /**
     * Auto-arm (Decision 2): the first non-empty user Save of a pad with no
     * explicit override flips the toggle on and persists it, so "using it
     * enables it" — and it stays armed even if later cleared.
     */
    maybeAutoArmScratchpad(text) {
        if (!this.isScratchpad()) return;
        const convo = state.conversations[this.conversationId];
        if (!convo || convo.scratchpadEnabled != null) return;
        if (typeof text === 'string' && text.trim() !== '') {
            convo.scratchpadEnabled = true;
            this.syncScratchpadToggle();
            API.conversations.update(convo.id, { scratchpadEnabled: true })
                .catch(err => console.error('Failed to auto-arm scratchpad:', err));
        }
    },

    /**
     * From the browser view, load and render the chat's CONTEXT (CT-04): the
     * knowledge files it inherits from its workspace/project, resolved for this
     * chat, plus its own working files. One call — the server does the layering.
     */
    async loadBrowser() {
        const body = elements.filePanelBody;
        const conversationId = state.activeConversationId;
        if (!body || !conversationId) return;
        body.innerHTML = `<p class="file-panel-empty">${escapeHtml(t('common.loading', {}, 'Loading…'))}</p>`;
        const seq = ++this._fetchSeq;
        let context;
        try {
            context = await API.conversations.context.get(conversationId);
        } catch (err) {
            console.error('Failed to load chat context:', err);
            if (seq === this._fetchSeq && this.browseMode && body) {
                body.innerHTML = `<p class="file-panel-empty">${escapeHtml(t('files.loadError', {}, "Couldn't load files."))}</p>`;
            }
            return;
        }
        // Stale response (switched files/chat or left the browser since).
        if (seq !== this._fetchSeq || !this.browseMode) return;
        if (state.activeConversationId !== conversationId) return;
        this.renderBrowser(context, conversationId);
    },

    /**
     * Render the chat's context into the panel body: the scratchpad pinned at
     * the top (SP-03a), then a section per source — the inherited workspace,
     * the inherited project, and the chat's own files (CT-04).
     *
     * Sections answer a question the flat list couldn't: where is this chat's
     * context actually coming from?
     *
     * @param {{workspace: Object|null, project: Object|null, chatFiles: Array}} context
     * @param {string} conversationId
     */
    renderBrowser(context, conversationId) {
        const body = elements.filePanelBody;
        if (!body) return;

        // Kept so an in-place toggle can recompute the count badge without a
        // re-fetch: the row builders below mutate the very `f` objects this
        // holds (CT-06).
        this._browserContext = context;

        const list = document.createElement('div');
        list.className = 'fp-browser';

        // The server's resolved pad state, so the row's toggle can show the
        // truth (including auto-arm) without the pad being open.
        this._scratchpadResolved = context?.scratchpadEnabled === true;

        // Pinned scratchpad entry — always present (the shared thinking space),
        // above everything else. Its on/off toggle is the same control as the
        // one in the pad's own header: without it here, checking whether the
        // assistant can see the pad meant opening the pad.
        const padRow = document.createElement('div');
        padRow.className = 'chat-file-row scratchpad-row';
        const scratchpadTitle = escapeHtml(t('files.scratchpadTitle', {}, 'The shared scratchpad for this chat')).replace(/"/g, '&quot;');
        const scratchpadLabel = escapeHtml(t('files.scratchpad', {}, 'Scratchpad'));
        const offLabel = escapeHtml(t('common.off', {}, 'Off'));
        padRow.innerHTML =
            `<span class="project-file-badge">PAD</span>`
            + `<button type="button" class="chat-file-name clickable" title="${scratchpadTitle}">${scratchpadLabel}</button>`
            + `<button type="button" class="file-panel-btn scratchpad-toggle" id="fpBrowserScratchpadToggle" aria-pressed="false">`
            + `<span class="scratchpad-toggle-dot" aria-hidden="true"></span>`
            + `<span class="scratchpad-toggle-label">${offLabel}</span>`
            + `</button>`;
        padRow.querySelector('.chat-file-name').addEventListener('click', () => this.openScratchpad());
        padRow.querySelector('#fpBrowserScratchpadToggle')
            .addEventListener('click', () => this.toggleScratchpadEnabled());
        list.appendChild(padRow);

        const knowledge = [
            { scope: 'workspace', label: t('files.sectionWorkspace', {}, 'Workspace'), data: context?.workspace },
            { scope: 'project', label: t('files.sectionProject', {}, 'Project'), data: context?.project },
        ].filter(s => s.data && s.data.files.length > 0);

        // Tools-off note (CT-06): with file tools off there is no read_file, so an
        // unchecked knowledge file is genuinely unreachable — not merely unloaded.
        // This is the one case worth calling out; muted chat files stay reachable
        // through this very panel, so they don't trigger it.
        const hasDisabledKnowledge = knowledge.some(({ data }) => data.files.some(f => !f.enabled));
        if (context && context.toolsEnabled === false && hasDisabledKnowledge) {
            const note = document.createElement('p');
            note.className = 'fp-tools-off-note';
            note.textContent = t(
                'files.toolsOffNotice',
                {},
                "File tools are off, so unchecked files below are fully excluded — the assistant can't open them on request until you turn file tools on."
            );
            list.appendChild(note);
        }

        knowledge.forEach(({ scope, label, data }) => {
            list.appendChild(this.browserSectionHeader(
                t('files.sectionHeaderWithName', { scopeLabel: label, name: data.name }, `${label} · ${data.name}`)
            ));
            // Knowledge files keep their upload order: in a reference library the
            // useful question is "what is this called", the opposite of a chat's.
            data.files.forEach(f => list.appendChild(
                this.knowledgeRow(f, scope, data.id, conversationId)));
        });

        const chatFiles = Array.isArray(context?.chatFiles) ? context.chatFiles : [];
        if (chatFiles.length > 0) {
            // Only label the section when there is something above it to
            // distinguish it from.
            if (knowledge.length > 0) {
                list.appendChild(this.browserSectionHeader(t('files.sectionThisChat', {}, 'This chat')));
            }
            // Newest first: in a chat the useful question is "what were we just
            // working on", not "what is this called".
            [...chatFiles]
                .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
                .forEach(f => list.appendChild(this.chatFileRow(f, conversationId)));
        } else if (knowledge.length === 0) {
            const note = document.createElement('p');
            note.className = 'file-panel-empty fp-browser-empty';
            note.textContent = t('files.emptyList', {}, 'No files in this chat yet.');
            list.appendChild(note);
        }

        body.innerHTML = '';
        body.appendChild(list);
        // In the document now, so the shared painter can find it by id.
        this.syncScratchpadRowToggle();

        // The panel's own fetch is the freshest read of this chat's context, so
        // let it settle the badge too (CT-06) — and mark it current so a
        // navigation-time sync won't re-fetch what we just rendered.
        this._badgeConvId = conversationId;
        this.applyContextBadge(this.contextNotLoadedItems(context));
    },

    /** A source divider in the browser list (CT-04). */
    browserSectionHeader(text) {
        const el = document.createElement('div');
        el.className = 'fp-browser-section';
        el.textContent = text;
        return el;
    },

    /**
     * One inherited knowledge file (CT-04): a checkbox resolving this chat's
     * state, plus a reset control when the row overrides its container default.
     */
    knowledgeRow(f, scope, containerId, conversationId) {
        const api = scope === 'workspace' ? API.workspaces.files : API.projects.files;
        const href = api.contentUrl(containerId, f.id);
        const viewable = true;
        const overridden = f.source === 'chat';

        const row = document.createElement('div');
        row.className = `chat-file-row knowledge-row${f.enabled ? '' : ' is-context-off'}${overridden ? ' is-overridden' : ''}`;
        row.title = f.filename || '';
        const loadAria = escapeHtml(t('files.loadIntoChatAria', { filename: f.filename }, `Load ${f.filename} into this chat`));
        const loadTitle = escapeHtml(t('files.loadIntoChatTitle', {}, "Load this file into this chat. Other chats aren't affected."));
        const resetTitle = escapeHtml(scope === 'workspace'
            ? t('files.resetWorkspaceTitle', {}, 'Reset to the workspace default')
            : t('files.resetProjectTitle', {}, 'Reset to the project default'));
        const resetAria = escapeHtml(scope === 'workspace'
            ? t('files.resetWorkspaceAria', { filename: f.filename }, `Reset ${f.filename} to the workspace default`)
            : t('files.resetProjectAria', { filename: f.filename }, `Reset ${f.filename} to the project default`));
        row.innerHTML =
            `<input type="checkbox" class="project-file-toggle" ${f.enabled ? 'checked' : ''}
                    aria-label="${loadAria}"
                    title="${loadTitle}">`
            + `<span class="project-file-badge">${escapeHtml(getFileTypeLabel(f.filename, f.mimeType))}</span>`
            + (viewable
                ? `<button type="button" class="chat-file-name clickable">${escapeHtml(f.filename)}</button>`
                : `<span class="chat-file-name">${escapeHtml(f.filename)}</span>`)
            + `<span class="project-file-size">${escapeHtml(formatFileSize(f.sizeBytes))}</span>`
            + `<button type="button" class="fp-reset-btn" title="${resetTitle}"
                       aria-label="${resetAria}"${overridden ? '' : ' hidden'}>↺</button>`;

        if (viewable) {
            row.querySelector('.chat-file-name').addEventListener('click', () => {
                this.open({ fileName: f.filename, url: href, mimeType: f.mimeType, sizeBytes: f.sizeBytes });
            });
        }
        row.querySelector('.project-file-toggle').addEventListener('change', (e) =>
            this.setKnowledgeOverride(f, scope, conversationId, e.target, row));
        row.querySelector('.fp-reset-btn').addEventListener('click', () =>
            this.resetKnowledgeOverride(f, scope, conversationId, row));
        return row;
    },

    /** One of the chat's own working files, with its auto/pin/mute control. */
    chatFileRow(f, conversationId) {
        const href = API.conversations.files.contentUrl(conversationId, f.id);
        const viewable = true;
        const mode = INJECT_MODES.includes(f.injectMode) ? f.injectMode : 'auto';

        const row = document.createElement('div');
        row.className = `chat-file-row${mode === 'mute' ? ' is-context-off' : ''}`;
        row.title = f.filename || '';
        const modeTitle = getInjectModeTitle(mode);
        const modeAria = t('files.injectAria', { filename: f.filename, status: modeTitle }, `${f.filename}: ${modeTitle}`);
        const dlTitle = escapeHtml(t('common.download', {}, 'Download'));
        const dlAria = escapeHtml(t('files.downloadFilenameAria', { filename: f.filename }, `Download ${f.filename}`));
        row.innerHTML =
            `<button type="button" class="fp-mode-btn mode-${mode}" data-mode="${mode}"
                     title="${escapeHtml(modeTitle)}"
                     aria-label="${escapeHtml(modeAria)}">${INJECT_MODE_ICONS[mode]}</button>`
            + `<span class="project-file-badge">${escapeHtml(getFileTypeLabel(f.filename, f.mimeType))}</span>`
            + (viewable
                ? `<button type="button" class="chat-file-name clickable">${escapeHtml(f.filename)}</button>`
                : `<span class="chat-file-name">${escapeHtml(f.filename)}</span>`)
            + `<span class="project-file-size">${escapeHtml(formatFileSize(f.sizeBytes))}</span>`
            + `<a class="project-file-download" href="${href}" download title="${dlTitle}" aria-label="${dlAria}">⤓</a>`;

        if (viewable) {
            row.querySelector('.chat-file-name').addEventListener('click', () => {
                this.open({ fileName: f.filename, url: href, mimeType: f.mimeType, sizeBytes: f.sizeBytes });
            });
        }
        row.querySelector('.fp-mode-btn').addEventListener('click', (e) =>
            this.cycleInjectMode(f, conversationId, e.currentTarget, row));
        return row;
    },

    /**
     * Flip a knowledge file's state FOR THIS CHAT (CT-04). Optimistic, same
     * reasoning as the container page: free to undo, so a round trip per click
     * would just feel slow.
     */
    async setKnowledgeOverride(f, scope, conversationId, checkbox, row) {
        const enabled = checkbox.checked;
        const prev = { enabled: f.enabled, source: f.source };
        // Toggling back to the container default is a RESET, not an override:
        // an override that equals the default is a phantom (it would show the
        // "overridden" marker while deviating from nothing). Keeps the panel
        // faithful to "an override exists only when the chat deviates".
        const matchesDefault = f.containerEnabled !== undefined && enabled === f.containerEnabled;
        this.applyKnowledgeRowState(row, f, { enabled, source: matchesDefault ? 'container' : 'chat' });
        checkbox.disabled = true;
        try {
            if (matchesDefault) {
                await API.conversations.context.reset(conversationId, scope, f.id);
            } else {
                await API.conversations.context.setEnabled(conversationId, scope, f.id, enabled);
            }
        } catch (err) {
            console.error('Failed to set per-chat context override:', err);
            checkbox.checked = prev.enabled;
            this.applyKnowledgeRowState(row, f, prev);
            displayError(err, { action: t('errors.actions.updateFile', {}, 'update file') });
        } finally {
            checkbox.disabled = false;
        }
    },

    /** Drop this chat's override and fall back to the container default. */
    async resetKnowledgeOverride(f, scope, conversationId, row) {
        const prev = { enabled: f.enabled, source: f.source };
        const btn = row.querySelector('.fp-reset-btn');
        if (btn) btn.disabled = true;
        try {
            const res = await API.conversations.context.reset(conversationId, scope, f.id);
            // The server echoes what the file now resolves to, so the row can
            // snap to the container default without a second round trip.
            this.applyKnowledgeRowState(row, f, { enabled: res.enabled, source: 'container' });
            const cb = row.querySelector('.project-file-toggle');
            if (cb) cb.checked = res.enabled;
        } catch (err) {
            console.error('Failed to reset per-chat context override:', err);
            this.applyKnowledgeRowState(row, f, prev);
            displayError(err, { action: t('errors.actions.resetFile', {}, 'reset file') });
        } finally {
            if (btn) btn.disabled = false;
        }
    },

    /** Write a resolved state onto a knowledge row (and its cached record). */
    applyKnowledgeRowState(row, f, { enabled, source }) {
        f.enabled = enabled;
        f.source = source;
        row.classList.toggle('is-context-off', !enabled);
        row.classList.toggle('is-overridden', source === 'chat');
        const btn = row.querySelector('.fp-reset-btn');
        if (btn) btn.hidden = source !== 'chat';
        this.refreshBadgeFromBrowser(); // the count changed with the row (CT-06)
    },

    /**
     * Cycle a chat working file through auto → pin → mute → auto (CT-04). One
     * click, no menu: the icon carries the state, so the control is as cheap to
     * read as it is to change.
     */
    async cycleInjectMode(f, conversationId, btn, row) {
        const current = INJECT_MODES.includes(f.injectMode) ? f.injectMode : 'auto';
        const next = INJECT_MODES[(INJECT_MODES.indexOf(current) + 1) % INJECT_MODES.length];
        this.applyInjectMode(btn, row, f, next);
        btn.disabled = true;
        try {
            await API.conversations.files.setInjectMode(conversationId, f.id, next);
        } catch (err) {
            console.error('Failed to set inject mode:', err);
            this.applyInjectMode(btn, row, f, current);
            displayError(err, { action: t('errors.actions.updateFile', {}, 'update file') });
        } finally {
            btn.disabled = false;
        }
    },

    /** Write an inject mode onto a chat-file row (and its cached record). */
    applyInjectMode(btn, row, f, mode) {
        f.injectMode = mode;
        btn.dataset.mode = mode;
        btn.className = `fp-mode-btn mode-${mode}`;
        btn.innerHTML = INJECT_MODE_ICONS[mode];
        const modeTitle = getInjectModeTitle(mode);
        btn.title = modeTitle;
        btn.setAttribute('aria-label', t('files.injectAria', { filename: f.filename, status: modeTitle }, `${f.filename}: ${modeTitle}`));
        row.classList.toggle('is-context-off', mode === 'mute');
        this.refreshBadgeFromBrowser(); // muting/unmuting changes the count (CT-06)
    },

    // ---- Not-loaded count badge + popover (CT-06) ----

    _badgeConvId: null,   // the chat the badge currently reflects (skip re-fetch)
    _badgeSeq: 0,         // ignore stale badge fetches after rapid switches
    _notLoaded: [],       // [{ name, note }] currently not loaded — feeds the popover
    _contextPopover: null,
    _browserContext: null,

    /**
     * The files not loaded into this chat, for the badge count + hover popover:
     * disabled knowledge files (with where they live) and muted chat files.
     * Pinned/auto/enabled files are loaded, so they don't appear.
     * @param {Object} context - a /context response
     * @returns {Array<{name: string, note: string}>}
     */
    contextNotLoadedItems(context) {
        const items = [];
        const scopes = [
            ['workspace', t('files.sectionWorkspace', {}, 'Workspace')],
            ['project', t('files.sectionProject', {}, 'Project')],
        ];
        for (const [scope, label] of scopes) {
            const sec = context && context[scope];
            if (!sec) continue;
            for (const f of sec.files) {
                if (!f.enabled) items.push({ name: f.filename, note: label });
            }
        }
        const mutedNote = t('files.badgeMuted', {}, 'Muted');
        for (const f of (context && context.chatFiles) || []) {
            if (f.injectMode === 'mute') items.push({ name: f.filename, note: mutedNote });
        }
        return items;
    },

    /** Recompute the badge from the panel's last-rendered context (no fetch). */
    refreshBadgeFromBrowser() {
        if (this._browserContext) this.applyContextBadge(this.contextNotLoadedItems(this._browserContext));
    },

    /**
     * React to the chat's file-tools state changing (CT-06). The tools-off note
     * lives in the browser view, so an open list must re-render to show or hide
     * it — otherwise a user who flips tools off with the panel open never sees
     * the warning that their disabled files are now truly unreachable. We know
     * the new value, so update the cached context and re-render without a fetch.
     * @param {boolean} enabled - the new effective file-tools state
     */
    onToolsToggled(enabled) {
        if (!this._browserContext) return;
        this._browserContext.toolsEnabled = enabled;
        if (this.isOpen && this.browseMode && this.conversationId) {
            this.renderBrowser(this._browserContext, this.conversationId);
        }
    },

    /**
     * Write a not-loaded list onto the badge: count, visibility, the button's
     * accessible name, and any open popover. Hidden entirely at zero, so a user
     * who never touches a toggle never sees new chrome.
     * @param {Array<{name: string, note: string}>} items
     */
    applyContextBadge(items) {
        this._notLoaded = items || [];
        const n = this._notLoaded.length;
        const badge = elements.filesExplorerCount;
        if (badge) {
            badge.hidden = n === 0;
            badge.textContent = n > 0 ? String(n) : '';
        }
        const btn = elements.filesExplorerBtn;
        if (btn) {
            const base = t('chat.filesInChat', {}, 'Files in this chat');
            btn.setAttribute('aria-label', n > 0
                ? t('files.unreadNotLoaded', { count: formatLocaleNumber(n) }, `${base}, ${n} not loaded`)
                : base);
            // Drop the native title while the count popover covers the same
            // ground, so the two tooltips don't stack; restore it at zero.
            if (n > 0) btn.removeAttribute('title');
            else btn.title = base;
        }
        if (this._contextPopover) this.renderContextPopover();
    },

    /**
     * Refresh the badge for the active chat (CT-06). Called on navigation, when
     * the panel may be closed — the whole point is a signal you can't miss
     * without opening the panel. Skips the fetch when it already reflects this
     * chat (an in-place toggle keeps it current).
     */
    async syncContextBadge() {
        const inChat = (state.ui.mainView || {}).type === 'chat';
        const conversationId = state.activeConversationId;
        if (!inChat || !conversationId) {
            this._badgeConvId = null;
            this._browserContext = null;
            this.hideContextPopover();
            this.applyContextBadge([]);
            return;
        }
        if (conversationId === this._badgeConvId) return; // already current

        this._badgeConvId = conversationId;
        const seq = ++this._badgeSeq;
        let context;
        try {
            context = await API.conversations.context.get(conversationId);
        } catch (err) {
            console.error('Failed to load context badge:', err);
            this._badgeConvId = null; // allow a retry on the next navigation
            return;
        }
        if (seq !== this._badgeSeq || state.activeConversationId !== conversationId) return;
        this.applyContextBadge(this.contextNotLoadedItems(context));
    },

    /** Show the hover/focus popover naming the not-loaded files. */
    showContextPopover() {
        if (!this._notLoaded || this._notLoaded.length === 0) return;
        this.hideContextPopover();
        const pop = document.createElement('div');
        pop.className = 'fp-context-popover';
        this._contextPopover = pop;
        this.renderContextPopover();
        positionPopover(pop, elements.filesExplorerBtn, 'right');
    },

    /** (Re)render the popover body from the current not-loaded list. */
    renderContextPopover() {
        const pop = this._contextPopover;
        if (!pop) return;
        const items = this._notLoaded || [];
        if (items.length === 0) { this.hideContextPopover(); return; }
        pop.innerHTML =
            `<div class="fp-context-popover-title">${escapeHtml(t('files.notLoadedTitle', {}, 'Not loaded in this chat'))}</div>`
            + items.map(it =>
                `<div class="fp-context-popover-row">`
                + `<span class="fp-cp-name">${escapeHtml(it.name)}</span>`
                + `<span class="fp-cp-note">${escapeHtml(it.note)}</span>`
                + `</div>`).join('');
    },

    hideContextPopover() {
        if (this._contextPopover) {
            this._contextPopover.remove();
            this._contextPopover = null;
        }
    },

    /**
     * Open a container/Downloads file from a file list (FC-04). Unlike open(),
     * this is not tied to a conversation — the panel floats beside the
     * project/workspace page it was opened on and is dismissed on navigation.
     * @param {{fileName:string, url:string, mimeType?:string, sizeBytes?:number}} descriptor
     */
    openStandalone(descriptor) {
        if (!descriptor || !descriptor.url) return;
        this.discardDraft();
        const view = state.ui.mainView || {};
        this.standalone = true;
        this.standaloneView = `${view.type}:${view.id || ''}`;
        this.historyMode = false;
        this.browseMode = false;
        this.isNewDraft = false;
        this.file = descriptor;
        this.conversationId = null;
        this.isOpen = true;
        this.unseen = false;
        this.rawMode = false;
        this.renderHeader();
        this.loadContent();
        this.syncUi();
    },

    async close() {
        if (!(await this.confirmDiscardDraft())) return;
        this.exitEditMode();
        if (this.isNewDraft) {
            this.isNewDraft = false;
            this.file = this.deriveConversationFile();
        }
        this.isOpen = false;
        this.syncUi();
    },

    /** Whether an open editor has unsaved changes that would be lost. */
    hasUnsavedDraft() {
        if (!this.editMode) return false;
        const ta = document.getElementById('filePanelEditor');
        return !!(ta && typeof this._draftBaseline === 'string' && ta.value !== this._draftBaseline);
    },

    /**
     * Prompt the user before discarding an unsaved edit or new-file draft
     * (CF-03). Resolves true when safe to proceed (no dirty draft, or user
     * confirmed Discard); false when the user chooses to keep editing.
     * @returns {Promise<boolean>}
     */
    async confirmDiscardDraft() {
        if (!this.hasUnsavedDraft()) return true;
        const newFallback = t('files.discardNewFallback', {}, 'this new file');
        const existingFallback = t('files.discardExistingFallback', {}, 'this file');
        return confirmDialog({
            title: this.isNewDraft
                ? t('files.discardNewTitle', {}, 'Discard unsaved file?')
                : t('files.discardChangesTitle', {}, 'Discard unsaved changes?'),
            body: this.isNewDraft
                ? t('files.discardNewBody', { filename: this.file?.fileName || newFallback }, `You have unsaved text in "${this.file?.fileName || newFallback}". Leaving now will discard it.`)
                : t('files.discardChangesBody', { filename: this.file?.fileName || existingFallback }, `You have unsaved edits in "${this.file?.fileName || existingFallback}". Leaving now will discard them.`),
            confirmLabel: t('files.discardConfirm', {}, 'Discard'),
            cancelLabel: t('files.discardCancel', {}, 'Keep editing'),
            danger: true,
        });
    },

    /**
     * Leave edit mode without saving, warning only when the draft actually
     * differed from its baseline (silent for an untouched editor). The
     * baseline is captured at enterEdit — deliberately not the fetch cache,
     * which a mid-edit assistant rewrite invalidates.
     */
    discardDraft() {
        if (!this.editMode) return;
        const dirty = this.hasUnsavedDraft();
        this.exitEditMode();
        if (dirty) showToast(t('files.discardedToast', {}, 'Your unsaved edit was discarded.'), { type: 'warning' });
    },

    /** Fetch or read the current chat's existing filenames for duplicate checks. */
    async _existingChatFileNames(conversationId) {
        if (this._browserContext && this._badgeConvId === conversationId && Array.isArray(this._browserContext.chatFiles)) {
            return this._browserContext.chatFiles.map(f => f.filename).filter(Boolean);
        }
        try {
            const files = await API.conversations.files.list(conversationId);
            return Array.isArray(files) ? files.map(f => f.filename).filter(Boolean) : [];
        } catch {
            return [];
        }
    },

    /**
     * Create a new text file in the active chat (CF-03). Prompts for a name
     * (defaulting to `.txt`), then opens a local draft directly in Edit mode —
     * nothing is uploaded to Drive until the user clicks Save.
     */
    async startNewFile() {
        const conversationId = state.activeConversationId;
        if (!conversationId) return;
        if (state.isLoading) {
            showToast(t('files.waitAssistantToast', {}, 'Wait for the assistant to finish its turn first.'), { type: 'warning' });
            return;
        }
        if (!(await this.confirmDiscardDraft())) return;

        const existingNames = await this._existingChatFileNames(conversationId);
        const filename = await promptNewFileName({
            title: t('files.newFile', {}, 'New file'),
            confirmLabel: t('files.startWriting', {}, 'Start writing'),
            actionMode: 'create',
            existingNames,
        });
        if (!filename) return;
        if (state.activeConversationId !== conversationId) return;

        this.exitEditMode();
        this._fetchSeq++;
        this.standalone = false;
        this.historyMode = false;
        this.browseMode = false;
        this.isNewDraft = true;
        this.editMode = true;
        this.conflict = false;
        this.rawMode = false;
        this.unseen = false;
        this.conversationId = conversationId;
        this.file = {
            fileName: filename,
            url: null,
            mimeType: '',
            sizeBytes: 0,
            isNewDraft: true,
        };
        this._draftBaseline = '';
        this.isOpen = true;
        this.renderHeader();
        if (elements.filePanel) elements.filePanel.classList.add('is-editing');
        if (elements.filePanelBody) {
            elements.filePanelBody.innerHTML = '';
            const ta = document.createElement('textarea');
            ta.className = 'file-panel-editor';
            ta.id = 'filePanelEditor';
            ta.placeholder = t('files.startWritingPlaceholder', {}, 'Start writing…');
            ta.setAttribute('aria-label', t('files.editFileAria', { filename }, `Edit ${filename}`));
            ta.value = '';
            elements.filePanelBody.appendChild(ta);
            ta.focus();
        }
        if (elements.filePanelFooter) elements.filePanelFooter.hidden = false;
        if (elements.filePanelConflict) elements.filePanelConflict.hidden = true;
        this.syncUi();
        this.syncTurnLock();
    },

    /**
     * Save a copy of the current scratchpad as a working file in this chat
     * (CF-03). Non-destructive: the scratchpad itself stays untouched.
     */
    async saveScratchpadAsFile() {
        const conversationId = state.activeConversationId;
        if (!conversationId || !this.isScratchpad() || this.editMode) return;
        if (state.isLoading) {
            showToast(t('files.waitAssistantToast', {}, 'Wait for the assistant to finish its turn first.'), { type: 'warning' });
            return;
        }
        const text = (this._cache && this.file && this._cache.url === this.file.url) ? this._cache.text : '';
        if (!text.trim()) {
            showToast(t('files.scratchpadEmptyToast', {}, 'The scratchpad is empty.'), { type: 'warning' });
            return;
        }

        const existingNames = await this._existingChatFileNames(conversationId);
        const filename = await promptNewFileName({
            title: t('files.saveScratchpadAsFile', {}, 'Save scratchpad as file'),
            subtitle: t('files.saveScratchpadSubtitle', {}, 'Creates a new working file in this chat with a copy of your scratchpad.'),
            confirmLabel: t('files.saveFile', {}, 'Save file'),
            actionMode: 'save',
            existingNames,
        });
        if (!filename) return;
        if (state.activeConversationId !== conversationId) return;

        const saveAsBtn = elements.filePanelSaveAsFileBtn;
        if (saveAsBtn) saveAsBtn.disabled = true;
        try {
            const created = await trackSave(
                API.conversations.files.create(conversationId, {
                    filename,
                    content: text,
                    overwrite: false,
                }),
                { savedLabel: t('files.savedAsToast', { filename }, `Saved as ${filename}`) }
            );
            const url = API.conversations.files.contentUrl(conversationId, created.id);
            this._cache = { url, text };
            this._browserContext = null;
            this._badgeConvId = null;
            if (state.activeConversationId === conversationId) {
                this.open({
                    fileName: created.filename,
                    url,
                    mimeType: created.mimeType || '',
                    sizeBytes: created.sizeBytes ?? 0,
                });
                this.syncContextBadge();
            }
        } catch (err) {
            console.error('Failed to save scratchpad as file:', err);
            displayError(err, { action: t('errors.actions.saveScratchpad', {}, 'save scratchpad as file') });
        } finally {
            if (saveAsBtn) saveAsBtn.disabled = false;
        }
    },

    /**
     * Central visibility sync, called from syncChatChrome on every navigation.
     * Panel + tab exist only in a chat view; when the active conversation
     * changed underneath us, re-derive the file from its messages.
     */
    syncUi() {
        if (!elements.filePanel) return;
        const view = state.ui.mainView || {};
        const inChat = view.type === 'chat';

        // FC-04 standalone viewer: a file opened from a container/Downloads list.
        // It floats beside the page it was opened on; opening a chat or
        // navigating to any other page dismisses it.
        if (this.standalone) {
            const viewKey = `${view.type}:${view.id || ''}`;
            if (inChat || viewKey !== this.standaloneView) {
                this.discardDraft();
                this.standalone = false;
                this.historyMode = false;
                this.browseMode = false;
                this.isNewDraft = false;
                this.isOpen = false;
                this.file = null;
                // fall through to the chat logic below (hides or re-derives)
            } else {
                elements.filePanel.hidden = !(this.isOpen && !!this.file);
                if (elements.filesExplorerDot) elements.filesExplorerDot.hidden = true;
                return;
            }
        }

        if (inChat && this.conversationId !== state.activeConversationId) {
            this.discardDraft();
            this.conversationId = state.activeConversationId;
            this.file = this.deriveConversationFile();
            this.isOpen = false;
            this.unseen = false;
            this._scratchpadResolved = null; // belonged to the previous chat
            this.historyMode = false;
            this.browseMode = false;
            this.isNewDraft = false;
        }

        // The panel shows for the browser view (no file needed) or the viewer
        // (needs a file). The top-bar files button (renderTopBar) is the entry
        // point; its dot signals unseen activity while the panel is closed.
        const showPanel = inChat && this.isOpen && (this.browseMode || !!this.file);
        const wasShown = !elements.filePanel.hidden;
        elements.filePanel.hidden = !showPanel;
        // Opening/closing the panel resizes the chat column under the floating
        // avatar, whose free position is a % of that column — without this it
        // keeps its old pixel offset and the panel covers it.
        if (wasShown !== showPanel) repositionFloatingAvatar();
        if (elements.filesExplorerDot) {
            elements.filesExplorerDot.hidden = !(inChat && !showPanel && this.unseen);
        }
    },

    /** Most recent created_file attachment in the active conversation, if any. */
    deriveConversationFile() {
        const convo = state.conversations[state.activeConversationId];
        if (!convo || !Array.isArray(convo.messages)) return null;
        for (let i = convo.messages.length - 1; i >= 0; i--) {
            const atts = convo.messages[i].attachments;
            if (!Array.isArray(atts)) continue;
            for (let j = atts.length - 1; j >= 0; j--) {
                if (atts[j] && atts[j].type === 'created_file' && atts[j].url) return atts[j];
            }
        }
        return null;
    },

    renderHeader() {
        // The browse toggle (CF-01b) flips list ⇄ file; active while the list
        // is shown. It's a chat-files affordance, so it's hidden for the FC-04
        // standalone viewer (a container/Downloads file on a non-chat page).
        if (elements.filePanelBrowseBtn) {
            elements.filePanelBrowseBtn.hidden = this.standalone;
            elements.filePanelBrowseBtn.classList.toggle('active', this.browseMode);
        }

        // Browser view: no single file, so the per-file controls don't apply.
        if (this.browseMode) {
            if (elements.filePanelBadge) elements.filePanelBadge.hidden = true;
            if (elements.filePanelName) {
                elements.filePanelName.textContent = t('chat.filesInChat', {}, 'Files in this chat');
                elements.filePanelName.title = '';
            }
            if (elements.filePanelNewBtn) {
                elements.filePanelNewBtn.hidden = this.standalone || !state.activeConversationId;
            }
            [elements.filePanelEditBtn, elements.filePanelRawToggle,
             elements.filePanelHistoryBtn, elements.filePanelDownload,
             elements.filePanelScratchpadToggle, elements.filePanelSaveAsFileBtn].forEach(el => {
                if (el) el.hidden = true;
            });
            return;
        }

        if (elements.filePanelNewBtn) elements.filePanelNewBtn.hidden = true;

        const f = this.file;
        if (!f) return;
        const isPad = this.isScratchpad();
        const padHasContent = isPad && !!(this._cache && this._cache.url === f.url && this._cache.text.trim() !== '');

        // Scratchpad "active" toggle: only for the pad.
        if (elements.filePanelScratchpadToggle) {
            elements.filePanelScratchpadToggle.hidden = !isPad || this.editMode || this.historyMode;
            if (isPad) this.syncScratchpadToggle();
        }

        // CF-03: "Save scratchpad as file" button when viewing a non-empty scratchpad.
        if (elements.filePanelSaveAsFileBtn) {
            elements.filePanelSaveAsFileBtn.hidden = !padHasContent || this.editMode || this.historyMode;
        }

        if (elements.filePanelBadge) {
            elements.filePanelBadge.hidden = false;
            elements.filePanelBadge.textContent = isPad ? 'PAD' : getFileTypeLabel(f.fileName, f.mimeType);
        }
        if (elements.filePanelName) {
            const displayName = isPad
                ? t('files.scratchpad', {}, 'Scratchpad')
                : (f.fileName || t('common.fileFallback', {}, 'File'));
            elements.filePanelName.textContent = displayName;
            elements.filePanelName.title = displayName;
        }
        if (elements.filePanelDownload) {
            // The scratchpad and unsaved new-file drafts aren't downloadable yet.
            elements.filePanelDownload.hidden = isPad || this.isNewDraft;
            if (!isPad && !this.isNewDraft) {
                elements.filePanelDownload.href = f.url;
                elements.filePanelDownload.setAttribute('download', f.fileName || 'file');
            }
        }
        const readOnlyBinary = this.isPdf() || this.isImage() || this.isVideo() || this.isAudio();
        if (elements.filePanelRawToggle) {
            elements.filePanelRawToggle.hidden = this.editMode || this.historyMode || readOnlyBinary || !this.isMarkdown();
            elements.filePanelRawToggle.classList.toggle('active', this.rawMode);
        }
        // History toggle (FC-04): available for text files except while editing.
        if (elements.filePanelHistoryBtn) {
            elements.filePanelHistoryBtn.hidden = this.editMode || readOnlyBinary;
            elements.filePanelHistoryBtn.classList.toggle('active', this.historyMode);
        }
        // Text files are editable; binary media previews (PDF/image/video/audio) are read-only.
        if (elements.filePanelEditBtn) elements.filePanelEditBtn.hidden = this.editMode || this.historyMode || readOnlyBinary;
    },

    isPdf() {
        const f = this.file;
        if (!f || this.isScratchpad()) return false;
        return (f.mimeType || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(f.fileName || '');
    },

    isImage() {
        const f = this.file;
        if (!f || this.isScratchpad()) return false;
        const m = (f.mimeType || '').toLowerCase();
        if (m.startsWith('image/') && m !== 'image/svg+xml') return true;
        return /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(f.fileName || '');
    },

    isVideo() {
        const f = this.file;
        if (!f || this.isScratchpad()) return false;
        return (f.mimeType || '').toLowerCase().startsWith('video/') || /\.(?:mp4|mov|webm|m4v)$/i.test(f.fileName || '');
    },

    isAudio() {
        const f = this.file;
        if (!f || this.isScratchpad()) return false;
        return (f.mimeType || '').toLowerCase().startsWith('audio/') || /\.(?:mp3|wav|ogg|m4a|flac|aac)$/i.test(f.fileName || '');
    },

    isMarkdown() {
        if (this.isScratchpad()) return true; // the pad renders as markdown notes
        const name = (this.file && this.file.fileName || '').toLowerCase();
        return name.endsWith('.md') || name.endsWith('.markdown');
    },

    toggleRaw() {
        this.rawMode = !this.rawMode;
        this.renderHeader();
        this.loadContent();
    },

    // ---- Change history (FC-04) ----


    /** Toggle between the file's content and its revision history. */
    toggleHistory() {
        if (!this.file || this.editMode) return;
        if (this.historyMode) {
            this.historyMode = false;
            this.renderHeader();
            this.loadContent();
        } else {
            this.showHistory();
        }
    },

    /** Fetch the file's revisions and render the version viewer (FC-06b). */
    async showHistory() {
        if (!this.file) return;
        this.historyMode = true;
        this.renderHeader();
        const body = elements.filePanelBody;
        if (body) body.innerHTML = `<p class="file-panel-empty">${escapeHtml(t('files.loadingHistory', {}, 'Loading history…'))}</p>`;
        const seq = ++this._fetchSeq;
        let revs;
        try {
            revs = await API.files.revisions(this.file.url);
        } catch (err) {
            console.error('Failed to load file history:', err);
            if (seq === this._fetchSeq && this.historyMode && body) {
                body.innerHTML = `<p class="file-panel-empty">${escapeHtml(t('files.historyLoadError', {}, "Couldn't load history."))}</p>`;
            }
            return;
        }
        // Ignore a stale response (panel switched files / left history since).
        if (seq !== this._fetchSeq || !this.historyMode) return;
        // Newest first; select the newest version by default.
        this.historyRevisions = Array.isArray(revs) ? [...revs].reverse() : [];
        this.selectedRevId = this.historyRevisions.length ? this.historyRevisions[0].id : null;
        this.renderHistory();
    },

    /** Render the version list + the selected version's detail (FC-06b). */
    renderHistory() {
        const body = elements.filePanelBody;
        if (!body) return;
        const revs = this.historyRevisions;
        if (!revs.length) {
            body.innerHTML = `<p class="file-panel-empty">${escapeHtml(t('files.historyEmpty', {}, 'No changes recorded yet.'))}</p>`;
            return;
        }

        const wrap = document.createElement('div');
        wrap.className = 'fp-history';
        const opLabels = {
            create: t('files.opCreated', {}, 'Created'),
            edit: t('files.opEdited', {}, 'Edited'),
            restore: t('files.opRestored', {}, 'Restored'),
            move: t('files.opMoved', {}, 'Moved'),
        };
        const formatOp = (op) => opLabels[op] || op;

        // Version rail (newest first). Index 0 is the current version.
        const rail = document.createElement('div');
        rail.className = 'fp-versions';
        revs.forEach((rev, i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'fp-version' + (rev.id === this.selectedRevId ? ' is-selected' : '');
            const { adds, dels } = diffStats(rev.diff);
            const who = rev.author === 'user' ? t('common.you', {}, 'You') : t('common.assistant', {}, 'Assistant');
            btn.innerHTML =
                `<span class="fp-version-line">`
                + `<span class="fp-version-who">${escapeHtml(who)}</span>`
                + `<span class="fp-version-op">${escapeHtml(formatOp(rev.op))}</span>`
                + (i === 0 ? `<span class="fp-version-current">${escapeHtml(t('files.historyCurrentBadge', {}, 'current'))}</span>` : '')
                + `</span>`
                + `<span class="fp-version-line fp-version-sub">`
                + `<span class="fp-version-when">${escapeHtml(formatTimeAgo(rev.createdAt))}</span>`
                + `<span class="fp-version-stat">`
                + (adds ? `<span class="fp-add">+${escapeHtml(formatLocaleNumber(adds))}</span>` : '')
                + (dels ? `<span class="fp-del">−${escapeHtml(formatLocaleNumber(dels))}</span>` : '')
                + `</span></span>`;
            btn.addEventListener('click', () => this.selectVersion(rev.id));
            rail.appendChild(btn);
        });
        wrap.appendChild(rail);

        // Detail pane for the selected version.
        const detail = document.createElement('div');
        detail.className = 'fp-detail';
        const rev = revs.find(r => r.id === this.selectedRevId) || revs[0];
        const isCurrent = rev.id === revs[0].id;

        const head = document.createElement('div');
        head.className = 'fp-detail-head';
        const who = rev.author === 'user' ? t('common.you', {}, 'You') : t('common.assistant', {}, 'Assistant');
        const opText = formatOp(rev.op);
        const dateTimeText = formatDateTime(rev.createdAt);
        const metaText = t(
            'files.historyMeta',
            { author: who, operation: opText, dateTime: dateTimeText },
            `${who} · ${opText} · ${dateTimeText}`
        );
        head.innerHTML = `<span class="fp-detail-title">${escapeHtml(metaText)}</span>`;
        if (!isCurrent && rev.hasSnapshot) {
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'fp-restore-btn';
            restore.textContent = t('files.restoreVersionBtn', {}, 'Restore this version');
            restore.addEventListener('click', () => this.restoreVersion(rev.id));
            head.appendChild(restore);
        }
        detail.appendChild(head);
        detail.appendChild(buildRichDiff(rev.diff));
        wrap.appendChild(detail);

        body.innerHTML = '';
        body.appendChild(wrap);
    },

    /** Show a different version in the detail pane. */
    selectVersion(revId) {
        this.selectedRevId = revId;
        if (this.historyMode) this.renderHistory();
    },

    /** Restore the file to a stored version (adds a new version, FC-06b). */
    async restoreVersion(revId) {
        if (!this.file || state.isLoading) {
            if (state.isLoading) showToast(t('files.waitAssistantToast', {}, 'Wait for the assistant to finish its turn first.'), { type: 'warning' });
            return;
        }
        const ok = await confirmDialog({
            title: t('files.restoreConfirmTitle', {}, 'Restore this version?'),
            body: t('files.restoreConfirmBody', {}, "The file's current content is replaced with this version, and the replacement is added as a new entry in the history."),
            confirmLabel: t('files.restoreConfirmLabel', {}, 'Restore'),
        });
        if (!ok) return;
        try {
            const updated = await API.files.restoreRevision(this.file.url, revId);
            if (updated && typeof updated.sizeBytes === 'number') this.file.sizeBytes = updated.sizeBytes;
            this._cache = null; // content changed server-side
            showToast(t('files.versionRestoredToast', {}, 'Version restored'), { type: 'success' });
            this.showHistory(); // refresh the log (restore appended a version)
        } catch (err) {
            console.error('Failed to restore version:', err);
            displayError(err, { action: t('errors.actions.restoreVersion', {}, 'restore version') });
        }
    },

    // ---- User editing (slice 3) ----

    /** Switch the body to a textarea holding the file's full current text. */
    enterEdit() {
        if (this.editMode || !this.file) return;
        if (state.isLoading) {
            showToast(t('files.waitAssistantToast', {}, 'Wait for the assistant to finish its turn first.'), { type: 'warning' });
            return;
        }
        // The full text lives in the fetch cache; without it (load still in
        // flight or failed) there is nothing safe to edit yet.
        if (!this._cache || this._cache.url !== this.file.url) {
            showToast(t('files.stillLoadingToast', {}, 'Still loading the file — try again in a moment.'), { type: 'warning' });
            return;
        }
        if (this._cache.text.length > this.MAX_RENDER_CHARS) {
            showToast(t('files.tooLargeToEditToast', {}, 'This file is too large to edit here. Download it instead.'), { type: 'warning' });
            return;
        }
        this.editMode = true;
        this.conflict = false;
        // Dirty-detection baseline: what the draft started from. Kept apart
        // from the fetch cache, which a mid-edit assistant rewrite nulls.
        this._draftBaseline = this._cache.text;
        this.renderHeader();
        if (elements.filePanel) elements.filePanel.classList.add('is-editing');
        if (elements.filePanelBody) {
            elements.filePanelBody.innerHTML = '';
            const ta = document.createElement('textarea');
            ta.className = 'file-panel-editor';
            ta.id = 'filePanelEditor';
            ta.setAttribute(
                'aria-label',
                t(
                    'files.editFileAria',
                    { filename: this.file.fileName || t('common.fileLower', {}, 'file') },
                    `Edit ${this.file.fileName || 'file'}`
                )
            );
            ta.value = this._cache.text;
            elements.filePanelBody.appendChild(ta);
            ta.focus();
        }
        if (elements.filePanelFooter) elements.filePanelFooter.hidden = false;
        if (elements.filePanelConflict) elements.filePanelConflict.hidden = true;
    },

    /**
     * Clear edit-mode state + chrome (does not repaint the body), then
     * re-dispatch any file activity that arrived while the draft was open so
     * its panel/edge-tab signal is delivered, not lost.
     */
    exitEditMode() {
        this.editMode = false;
        this.conflict = false;
        this._draftBaseline = null;
        if (elements.filePanel) elements.filePanel.classList.remove('is-editing');
        if (elements.filePanelFooter) elements.filePanelFooter.hidden = true;
        if (elements.filePanelConflict) elements.filePanelConflict.hidden = true;
        const pending = this._pendingActivity;
        this._pendingActivity = null;
        // Re-dispatch outside edit mode: normal open/tab-dot behavior, and the
        // stale-conversation guard drops it if the user has switched chats.
        if (pending) this.notifyActivity(pending.att, pending.convoId);
    },

    /** Return the panel to view mode showing the file's current content. */
    returnToView() {
        this.exitEditMode();
        this.renderHeader();
        this.loadContent();
    },

    /** Discard the draft and show the file's current content again (or the browser for a new-file draft). */
    async cancelEdit() {
        if (!this.editMode) return;
        if (!(await this.confirmDiscardDraft())) return;
        if (this.isNewDraft) {
            this.exitEditMode();
            this.isNewDraft = false;
            this.file = this.deriveConversationFile();
            this.openBrowser();
            return;
        }
        this.returnToView();
    },

    /** Save the draft to the server, then return to view mode. */
    async saveEdit() {
        if (!this.editMode || !this.file) return;
        if (state.isLoading) {
            showToast(t('files.waitAssistantToast', {}, 'Wait for the assistant to finish its turn first.'), { type: 'warning' });
            return;
        }
        const ta = document.getElementById('filePanelEditor');
        if (!ta) return;
        const text = ta.value;

        // Mirrors the server's PROJECT_FILE_MAX_BYTES default — a friendlier
        // stop than the request bouncing off the body-size limit.
        if (new TextEncoder().encode(text).length > 10 * 1024 * 1024) {
            showToast(t('files.tooLargeToSaveToast', {}, 'This file is too large to save (10 MB limit). Trim the content, or download and edit it locally.'), { type: 'warning' });
            return;
        }

        // The assistant rewrote this file mid-edit — saving is a deliberate
        // choice to overwrite its version, so ask.
        if (!this.isNewDraft && this.conflict) {
            const ok = await confirmDialog({
                title: t('files.overwriteConflictTitle', {}, "Overwrite the assistant's version?"),
                body: t('files.overwriteConflictBody', {}, 'The assistant updated this file while you were editing. Saving replaces its version with yours.'),
                confirmLabel: t('files.overwriteConfirm', {}, 'Save anyway'),
                danger: true,
            });
            if (!ok) return;
        }

        // Pinned: a conversation switch or panel close while the request is in
        // flight reassigns this.file — the result must apply to THIS file.
        const file = this.file;
        const convoId = this.conversationId || state.activeConversationId;
        const creatingNew = this.isNewDraft;
        const saveBtn = elements.filePanelSaveBtn;
        const cancelBtn = elements.filePanelCancelBtn;
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = t('common.saving', {}, 'Saving…'); }
        if (cancelBtn) cancelBtn.disabled = true;
        try {
            if (creatingNew) {
                const created = await trackSave(
                    API.conversations.files.create(convoId, {
                        filename: file.fileName,
                        content: text,
                        overwrite: false,
                    }),
                    { savedLabel: t('files.fileCreatedToast', {}, 'File created') }
                );
                const url = API.conversations.files.contentUrl(convoId, created.id);
                this._cache = { url, text };
                this._browserContext = null;
                this._badgeConvId = null;
                if (this.file === file && this.editMode) {
                    this.isNewDraft = false;
                    this.file = {
                        fileName: created.filename,
                        url,
                        mimeType: created.mimeType || '',
                        sizeBytes: created.sizeBytes ?? 0,
                    };
                    this.returnToView();
                    this.syncContextBadge();
                }
            } else {
                const updated = await trackSave(
                    API.files.saveText(file.url, text),
                    { savedLabel: t('files.fileSavedToast', {}, 'File saved') }
                );
                if (updated && typeof updated.sizeBytes === 'number') file.sizeBytes = updated.sizeBytes;
                // The saved text is now the freshest content for this url — cache
                // it under the PINNED url (url-keyed, so this can never mislabel
                // another file's content even after a mid-save switch).
                this._cache = { url: file.url, text };
                // Auto-arm the scratchpad on its first non-empty save (SP-03a).
                if (file.scratchpad) this.maybeAutoArmScratchpad(text);
                // Only repaint if the panel still shows the file we saved; a
                // mid-save conversation switch already tore the editor down.
                if (this.file === file && this.editMode) {
                    this.returnToView();
                }
            }
        } catch (err) {
            console.error('Failed to save file:', err);
            displayError(err, {
                action: creatingNew
                    ? t('errors.actions.createFile', {}, 'create file')
                    : t('errors.actions.saveFile', {}, 'save file'),
            });
        } finally {
            if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = t('common.save', {}, 'Save'); }
            if (cancelBtn) cancelBtn.disabled = false;
        }
    },

    /**
     * Fetch the file's text (same content URL the download uses, via the
     * api-client so 401s trigger the app's re-auth flow) and render. Serves
     * from the in-memory cache when the content hasn't changed — raw/rendered
     * toggles and repeat card clicks cost no network round-trip.
     */
    async loadContent() {
        if (!this.file || !elements.filePanelBody) return;
        if (this.editMode) return; // never repaint over an open draft
        const seq = ++this._fetchSeq;

        // MM-03 / MM-02: binary media (PDF, image, video, audio) render directly
        // via the authenticated `?inline=1` stream instead of fetchText().
        const inlineUrl = this.file.url.includes('?') ? `${this.file.url}&inline=1` : `${this.file.url}?inline=1`;
        if (this.isPdf()) {
            elements.filePanelBody.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'file-panel-pdf-wrap';
            const frame = document.createElement('iframe');
            frame.className = 'file-panel-pdf-frame';
            frame.src = inlineUrl;
            frame.title = this.file.fileName || t('files.pdfPreviewTitle', {}, 'PDF preview');
            wrap.appendChild(frame);
            const fallback = document.createElement('div');
            fallback.className = 'file-panel-pdf-bar';
            fallback.innerHTML = `<a href="${escapeHtml(inlineUrl)}" target="_blank" rel="noopener">${escapeHtml(t('files.openInNewTab', {}, 'Open in new tab'))}</a>`
                + `<span>·</span>`
                + `<a href="${escapeHtml(this.file.url)}" download="${escapeHtml(this.file.fileName || 'document.pdf')}">${escapeHtml(t('files.downloadPdf', {}, 'Download PDF'))}</a>`;
            wrap.appendChild(fallback);
            elements.filePanelBody.appendChild(wrap);
            return;
        }
        if (this.isImage()) {
            elements.filePanelBody.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'file-panel-media-wrap';
            const img = document.createElement('img');
            img.className = 'file-panel-image';
            img.src = inlineUrl;
            img.alt = this.file.fileName || t('files.imagePreviewAlt', {}, 'Image preview');
            img.addEventListener('click', () => openImageLightbox(inlineUrl, {
                alt: img.alt,
                filename: this.file.fileName,
                downloadUrl: this.file.url,
            }));
            wrap.appendChild(img);
            elements.filePanelBody.appendChild(wrap);
            return;
        }
        if (this.isVideo()) {
            elements.filePanelBody.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'file-panel-media-wrap';
            const video = document.createElement('video');
            video.className = 'file-panel-video';
            video.controls = true;
            video.preload = 'metadata';
            video.src = inlineUrl;
            wrap.appendChild(video);
            elements.filePanelBody.appendChild(wrap);
            return;
        }
        if (this.isAudio()) {
            elements.filePanelBody.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'file-panel-media-wrap';
            const audio = document.createElement('audio');
            audio.className = 'file-panel-audio';
            audio.controls = true;
            audio.preload = 'metadata';
            audio.src = inlineUrl;
            wrap.appendChild(audio);
            elements.filePanelBody.appendChild(wrap);
            return;
        }

        let text;
        if (this._cache && this._cache.url === this.file.url) {
            text = this._cache.text;
        } else {
            elements.filePanelBody.innerHTML = `<div class="file-panel-loading">${escapeHtml(t('common.loading', {}, 'Loading…'))}</div>`;
            try {
                text = await API.files.fetchText(this.file.url);
            } catch (err) {
                if (seq !== this._fetchSeq) return;
                elements.filePanelBody.innerHTML =
                    `<div class="file-panel-error">${escapeHtml(t('files.fileLoadError', {}, "Couldn't load this file. It may have been deleted — try downloading it, or ask the assistant to recreate it."))}</div>`;
                return;
            }
            if (seq !== this._fetchSeq || this.editMode) return;
            this._cache = { url: this.file.url, text };
        }

        // Empty scratchpad: a hint instead of a blank pane (SP-03a).
        if (this.isScratchpad() && text.trim() === '') {
            elements.filePanelBody.innerHTML =
                `<div class="file-panel-empty scratchpad-empty">${escapeHtml(t('files.scratchpadEmpty', {}, 'The scratchpad is empty. Use the edit button to start jotting ideas — the assistant can see and edit it too.'))}</div>`;
            this.syncScratchpadToggle();
            if (elements.filePanelSaveAsFileBtn) elements.filePanelSaveAsFileBtn.hidden = true;
            return;
        }

        let truncated = false;
        if (text.length > this.MAX_RENDER_CHARS) {
            text = text.slice(0, this.MAX_RENDER_CHARS);
            truncated = true;
        }
        this.renderContent(text, truncated);
        // The auto-arm leg of the toggle and Save-as-file visibility depend on the now-loaded content.
        if (this.isScratchpad()) {
            this.syncScratchpadToggle();
            if (elements.filePanelSaveAsFileBtn) {
                elements.filePanelSaveAsFileBtn.hidden = this.editMode || this.historyMode || text.trim() === '';
            }
        }
    },

    renderContent(text, truncated) {
        const body = elements.filePanelBody;
        body.innerHTML = '';

        // Oversized content renders as plain text: parsing it would jank, and
        // a mid-source truncation would corrupt rendered markdown anyway.
        const plainOnly = text.length > this.MAX_RICH_RENDER_CHARS;

        if (this.isMarkdown() && !this.rawMode && !plainOnly) {
            const div = document.createElement('div');
            div.className = 'message-content';
            div.innerHTML = renderMarkdown(text);
            body.appendChild(div);
        } else {
            const pre = document.createElement('pre');
            pre.className = 'file-panel-raw';
            const code = document.createElement('code');
            const lang = plainOnly ? null : this.hljsLanguage();
            if (lang) {
                try {
                    code.innerHTML = hljs.highlight(text, { language: lang }).value;
                } catch {
                    code.textContent = text;
                }
            } else {
                code.textContent = text;
            }
            pre.appendChild(code);
            body.appendChild(pre);
        }

        if (truncated) {
            const note = document.createElement('div');
            note.className = 'file-panel-error';
            note.textContent = t('files.largeFileNotice', {}, 'This file is large — showing the beginning only. Download it to view the full content.');
            body.appendChild(note);
        }
    },

    /**
     * hljs language for the file's extension, or null for plain text. hljs
     * resolves common extensions as aliases itself (js, ts, py, yml, html,
     * md, …), so the extension is the language id — no mapping table.
     */
    hljsLanguage() {
        const name = (this.file && this.file.fileName || '').toLowerCase();
        const ext = name.slice(name.lastIndexOf('.') + 1);
        return ext && hljs.getLanguage(ext) ? ext : null;
    },
};
