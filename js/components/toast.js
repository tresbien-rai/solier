/**
 * Toasts and the critical banner (R-02, moved verbatim from main.js).
 *
 * The two error surfaces that are app chrome rather than chat content. The
 * other two members of the old "Error Display System" section —
 * `appendErrorMessage()` (inline chat errors) and `displayError()` (the
 * dispatcher) — stay in main.js: they write into the message thread and belong
 * with chat/ in R-05.
 */

import { elements } from '../dom.js';
import { t } from '../i18n.js';

// ===== Error Display System (P0-17): the two chrome-level surfaces =====
//
// Three presentation surfaces, chosen by severity/context:
//   - showToast()          : transient notifications (top-center, auto-dismiss)
//   - appendErrorMessage() : inline chat errors (tied to a conversation turn)
//   - showCriticalBanner() : persistent top banner for errors needing action
//
// displayError() is the central dispatcher: hand it any thrown error and a
// context hint, and it routes to the right surface based on the ApiError code.

// --- Toast manager ---
const TOAST_MAX = 3;
const TOAST_DEFAULT_MS = 5000;
const TOAST_DEDUPE_MS = 2000;
const _toastIcons = {
    error: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
    warning: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    success: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="9 12 11.5 14.5 16 9.5"/></svg>',
    info: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
};
// Tracks recently-shown toast keys to suppress duplicate spam.
const _recentToasts = new Map(); // key -> timestamp

/**
 * Show a transient toast notification.
 * @param {string} message - Text to display.
 * @param {Object|string} [opts] - Options object (or type string for safety).
 * @param {'error'|'warning'|'success'|'info'} [opts.type='info']
 * @param {number} [opts.duration] - ms before auto-dismiss; 0 = sticky. Defaults by type.
 * @param {string} [opts.key] - Dedupe key; defaults to type+message.
 * @returns {HTMLElement|null} The toast element (or null if deduped/suppressed).
 */
export function showToast(message, opts = {}) {
    const container = elements.toastContainer;
    if (!container) return null;

    const normalizedOpts = typeof opts === 'string' ? { type: opts } : (opts || {});
    const type = normalizedOpts.type || 'info';
    const key = normalizedOpts.key || `${type}:${message}`;
    const now = Date.now();

    // Prune dedupe entries older than the window so the Map can't grow
    // unbounded over a long session with many distinct messages.
    for (const [k, t] of _recentToasts) {
        if (now - t >= TOAST_DEDUPE_MS) _recentToasts.delete(k);
    }

    // Dedupe: skip if an identical toast fired within the dedupe window.
    const last = _recentToasts.get(key);
    if (last && now - last < TOAST_DEDUPE_MS) return null;
    _recentToasts.set(key, now);

    // Cap stacked toasts: drop the oldest *non-hiding* toast when over the
    // limit. Toasts mid-dismiss (class toast-hiding) linger ~300ms during the
    // fade; counting them would let the cap evict a fully-visible newer toast.
    let live = Array.from(container.children).filter(c => !c.classList.contains('toast-hiding'));
    while (live.length >= TOAST_MAX) {
        const oldest = live.shift();
        if (oldest) oldest.remove();
    }

    const duration = normalizedOpts.duration !== undefined
        ? normalizedOpts.duration
        : (type === 'error' ? 8000 : TOAST_DEFAULT_MS);

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const icon = document.createElement('span');
    icon.className = 'toast-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = _toastIcons[type] || _toastIcons.info;

    const body = document.createElement('div');
    body.className = 'toast-body';
    const msg = document.createElement('div');
    msg.className = 'toast-message';
    msg.textContent = message;
    body.appendChild(msg);

    const dismiss = document.createElement('button');
    dismiss.className = 'toast-dismiss';
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', t('dialogs.dismissNotification', {}, 'Dismiss notification'));
    dismiss.textContent = '×';

    let timer = null;
    let remaining = duration;
    let startedAt = 0;
    let removed = false;
    let isHovered = false;
    let isFocused = false;

    const remove = () => {
        if (removed) return;
        removed = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (!toast.parentNode) return;
        toast.classList.add('toast-hiding');
        toast.addEventListener('animationend', () => toast.remove(), { once: true });
        // Fallback in case animationend doesn't fire.
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 300);
    };

    const startTimer = () => {
        if (removed || isHovered || isFocused || duration <= 0 || timer) return;
        if (remaining <= 0) {
            remove();
            return;
        }
        startedAt = Date.now();
        timer = setTimeout(remove, remaining);
    };

    const pauseTimer = () => {
        if (!timer) return;
        clearTimeout(timer);
        timer = null;
        remaining = Math.max(0, remaining - (Date.now() - startedAt));
    };

    dismiss.addEventListener('click', remove);

    if (duration > 0) {
        toast.addEventListener('mouseenter', () => {
            isHovered = true;
            pauseTimer();
        });
        toast.addEventListener('mouseleave', () => {
            isHovered = false;
            startTimer();
        });
        toast.addEventListener('focusin', () => {
            isFocused = true;
            pauseTimer();
        });
        toast.addEventListener('focusout', (e) => {
            if (e.relatedTarget && typeof toast.contains === 'function' && toast.contains(e.relatedTarget)) {
                return;
            }
            isFocused = false;
            startTimer();
        });
    }

    toast.appendChild(icon);
    toast.appendChild(body);
    toast.appendChild(dismiss);
    container.appendChild(toast);

    if (duration > 0) {
        startTimer();
    }

    return toast;
}

/**
 * Show the persistent critical banner at the top of the page.
 * @param {string} message
 * @param {Object} [opts]
 * @param {string} [opts.actionLabel] - If set, shows an action button.
 * @param {Function} [opts.onAction] - Click handler for the action button.
 */
export function showCriticalBanner(message, opts = {}) {
    const banner = elements.criticalBanner;
    // Guard the inner nodes too — a partial HTML edit shouldn't turn an error
    // display into an uncaught TypeError.
    if (!banner || !elements.criticalBannerMessage) return;

    elements.criticalBannerMessage.textContent = message;

    const actionBtn = elements.criticalBannerAction;
    if (actionBtn && opts.actionLabel && typeof opts.onAction === 'function') {
        actionBtn.textContent = opts.actionLabel;
        actionBtn.hidden = false;
        // Replace handler by cloning to drop any prior listeners.
        const fresh = actionBtn.cloneNode(true);
        fresh.addEventListener('click', opts.onAction);
        actionBtn.parentNode.replaceChild(fresh, actionBtn);
        elements.criticalBannerAction = fresh;
    } else if (actionBtn) {
        actionBtn.hidden = true;
    }

    banner.hidden = false;
}

export function hideCriticalBanner() {
    if (elements.criticalBanner) elements.criticalBanner.hidden = true;
}
