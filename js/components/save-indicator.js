/**
 * Quiet Save / Sync Indicator (QoL Pass 2)
 *
 * A non-intrusive pill anchored subtly in the top-right corner that surfaces
 * in-flight background saves ("Saving…") after a short debounce (avoiding
 * flash on instant saves) and fades cleanly to a brief checkmark + label
 * ("Saved" or "OpenAI API key saved") once completed.
 *
 * Never uses native dialogs, never uses `transition: all`, and never blocks
 * pointer interaction (`pointer-events: none`).
 */

let pillEl = null;
let inFlight = 0;
let showTimer = null;
let hideTimer = null;
let batchLabel = null;

const CHECK_SVG = '<svg class="save-sync-check" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"></polyline></svg>';

function ensurePill() {
    if (pillEl && document.body.contains(pillEl)) return pillEl;
    if (typeof document === 'undefined' || !document.body) return null;
    pillEl = document.createElement('div');
    pillEl.id = 'saveSyncIndicator';
    pillEl.className = 'save-sync-pill';
    pillEl.setAttribute('role', 'status');
    pillEl.setAttribute('aria-live', 'polite');
    pillEl.setAttribute('aria-atomic', 'true');
    document.body.appendChild(pillEl);
    return pillEl;
}

function renderSaving() {
    const el = ensurePill();
    if (!el) return;
    el.innerHTML = '<span class="save-sync-spinner" aria-hidden="true"></span><span>Saving…</span>';
    el.classList.remove('is-saved');
    el.classList.add('is-visible');
}

function renderSaved(label) {
    const el = ensurePill();
    if (!el) return;
    el.innerHTML = `${CHECK_SVG}<span class="save-sync-text"></span>`;
    const span = el.querySelector('.save-sync-text');
    if (span) span.textContent = label || 'Saved';
    el.classList.add('is-saved', 'is-visible');

    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        if (inFlight === 0 && pillEl) {
            pillEl.classList.remove('is-visible');
        }
    }, 1600);
}

function hideQuietly() {
    clearTimeout(showTimer);
    showTimer = null;
    clearTimeout(hideTimer);
    hideTimer = null;
    if (pillEl) {
        pillEl.classList.remove('is-visible', 'is-saved');
    }
}

/**
 * Show a brief quiet saved confirmation immediately.
 * @param {string} [label='Saved']
 */
export function flashSaved(label = 'Saved') {
    if (typeof document === 'undefined') return;
    clearTimeout(showTimer);
    showTimer = null;
    renderSaved(label);
}

/**
 * Track an async save/sync request cleanly. Transparently returns `promise`.
 *
 * Accepts either a Promise or a zero-arg function returning a Promise so
 * callers that wrap an API call in `() => API...` execute rather than silently
 * resolving to a function object.
 *
 * @template T
 * @param {Promise<T> | (() => Promise<T>)} promiseOrFn
 * @param {{ savedLabel?: string, showSaving?: boolean }} [opts]
 * @returns {Promise<T>}
 */
export function trackSave(promiseOrFn, { savedLabel = 'Saved', showSaving = true } = {}) {
    const promise = typeof promiseOrFn === 'function'
        ? Promise.resolve().then(promiseOrFn)
        : promiseOrFn;
    if (typeof document === 'undefined') return promise;

    inFlight++;
    clearTimeout(hideTimer);
    hideTimer = null;

    // Preserve explicit specific labels (e.g. "OpenAI API key saved") over
    // generic "Saved" when multiple saves complete in the same batch.
    if (savedLabel && (savedLabel !== 'Saved' || !batchLabel)) {
        batchLabel = savedLabel;
    }

    if (showSaving && !showTimer && (!pillEl || !pillEl.classList.contains('is-visible'))) {
        showTimer = setTimeout(() => {
            showTimer = null;
            if (inFlight > 0) renderSaving();
        }, 140);
    } else if (showSaving && pillEl && pillEl.classList.contains('is-visible') && pillEl.classList.contains('is-saved')) {
        renderSaving();
    }

    Promise.resolve(promise).then(
        () => {
            inFlight = Math.max(0, inFlight - 1);
            if (inFlight === 0) {
                clearTimeout(showTimer);
                showTimer = null;
                const label = batchLabel || 'Saved';
                batchLabel = null;
                renderSaved(label);
            }
        },
        () => {
            inFlight = Math.max(0, inFlight - 1);
            if (inFlight === 0) {
                batchLabel = null;
                hideQuietly();
            }
        }
    );

    return promise;
}
