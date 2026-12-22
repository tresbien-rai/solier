/**
 * Per-chat usage breakdown modal (U-04 / U-09, docs/design/USAGE_MEASUREMENT_DESIGN.md
 * & docs/design/USAGE_DASHBOARD_DESIGN.md).
 *
 * Answers the question the status bar's single number cannot: WHERE the tokens
 * went inside this conversation. A tools-on turn is up to several provider calls,
 * each re-sending history plus tool definitions, alongside optional Web Search,
 * Image Generation, and chat-attached Aux passes (auto-title, expression pick).
 *
 * THREE RULES the display follows:
 *
 * 1. NEVER SUM TOKENS ACROSS MODELS. A conversation can switch models mid-way in
 *    one click (and runs Aux/Image models alongside the main chat model), so
 *    token figures stay grouped per (provider, model).
 *
 * 2. ESTIMATED SPEND USES USER-EDITABLE RATE CARDS (U-09). When a model has saved
 *    or built-in pricing rates, its row displays a subtle `~$X.XX` estimate;
 *    models without rates omit the dollar badge cleanly rather than faking `$0.00`.
 *
 * 3. A FLOOR IS NEVER SHOWN AS A TOTAL. An interrupted round's output count
 *    never settled, so anything containing one is marked `≥`.
 */

import { API } from '../api-client.js';
import { state } from '../state.js';
import { navigate } from '../shell.js';
import { escapeHtml } from '../util/format.js';
import { t } from '../i18n.js';
import { renderUsageModalBodyHtml } from '../util/usage-panel-render.js';

// Monotonic request token. Two reads can be in flight (switch away and back,
// or a send finishing after a switch), and the LAST ONE STARTED is the only
// one whose answer is still wanted — arrival order does not imply recency.
let usageRequestSeq = 0;

/**
 * Load real usage for a conversation into state. Best-effort: this is a
 * read-only nicety, and a failure must leave the chat entirely usable.
 *
 * The staleness guard lives HERE, on the assignment, not at the call sites.
 * Guarding only the repaint leaves `state.usage` holding another chat's totals
 * — invisible until any of the several other `updateStatusBar()` callers
 * (every appended message, every expression tag mid-stream) paints it, at
 * which point one conversation's spend is shown as another's.
 *
 * @param {string} conversationId
 * @returns {Promise<boolean>} whether this response was the current one
 */
export async function loadUsage(conversationId) {
    const seq = ++usageRequestSeq;
    if (!conversationId) { state.usage = null; return true; }

    let result = null;
    try {
        result = await API.conversations.usage(conversationId);
    } catch {
        result = null;   // null means "unknown", which the status bar renders as an estimate
    }

    // Superseded while in flight, or the user has moved on: drop it on the
    // floor rather than overwrite fresher data.
    if (seq !== usageRequestSeq) return false;
    if (state.activeConversationId !== conversationId) return false;

    state.usage = result;
    return true;
}

/**
 * Forget the current conversation's usage. Called whenever the active
 * conversation changes, so a new or switched-to chat can never display the
 * previous one's total while its own is still loading (or, for a brand-new
 * chat, forever — nothing would ever load).
 */
export function clearUsage() {
    usageRequestSeq++;   // invalidate anything in flight
    state.usage = null;
}

/**
 * Render the breakdown into a dialog. Reads `state.usage`, so the caller
 * refreshes it first if it may be stale.
 */
export function showUsagePanel() {
    // Never stack (the dialogs.js rule): the click handler awaits a network
    // read, so two quick clicks would otherwise append two overlays and only
    // the top one would ever be closed.
    if (document.querySelector('.usage-overlay')) return;

    const bodyHtml = renderUsageModalBodyHtml(state.usage, state.settings?.modelPricing || null);

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay usage-overlay';
    overlay.innerHTML = `
        <div class="modal-content usage-modal" role="dialog" aria-modal="true" aria-labelledby="usageModalTitle">
            <div class="modal-header">
                <h2 id="usageModalTitle">${escapeHtml(t('usage.modalTitle', {}, 'Token usage'))}</h2>
                <button class="modal-close" type="button" aria-label="${escapeHtml(t('common.close', {}, 'Close'))}">×</button>
            </div>
            <div class="modal-body">${bodyHtml}
            </div>
        </div>`;

    // Same chrome contract as confirmDialog: remember focus, lock the page
    // behind the overlay, and unbind in the ONE close path. Binding the escape
    // listener so it only unbinds on Escape leaks it on every ×/backdrop close,
    // retaining the detached overlay with it.
    const previouslyFocused = document.activeElement;
    const prevOverflow = document.body.style.overflow;

    const onKeydown = (e) => {
        if (e.key === 'Escape') { close(); return; }
        if (e.key !== 'Tab') return;
        // Trap: without it, tabbing walks the page behind the overlay.
        const focusable = overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };

    function close({ restoreFocus = true } = {}) {
        document.removeEventListener('keydown', onKeydown);
        document.body.style.overflow = prevOverflow;
        overlay.remove();
        if (restoreFocus && previouslyFocused && previouslyFocused.focus) {
            previouslyFocused.focus();
        }
    }

    overlay.querySelector('.modal-close').addEventListener('click', () => close());
    const openDashboardBtn = overlay.querySelector('[data-action="open-usage-dashboard"]');
    if (openDashboardBtn) {
        openDashboardBtn.addEventListener('click', () => {
            close({ restoreFocus: false });
            navigate({ type: 'usage' });
        });
    }
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', onKeydown);

    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
    // Deferred so the browser paints the element before `visible` transitions
    // it — the modal-chrome rule from docs/design/CONFIRM_DIALOG_PLAN.md.
    requestAnimationFrame(() => {
        overlay.classList.add('visible');
        overlay.querySelector('.modal-close').focus();
    });
}
