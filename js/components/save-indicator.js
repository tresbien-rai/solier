/**
 * Quiet Save / Sync Indicator (QoL Pass 2, unified top-center in Stage 2)
 *
 * A non-intrusive pill anchored in the top-center feedback stack that surfaces
 * in-flight background saves ("Saving…") after a short debounce (avoiding
 * flash on instant saves) and fades cleanly to a brief checkmark + label
 * ("Saved" or "OpenAI API key saved") once completed. Absent when idle.
 *
 * Never uses native dialogs, never uses `transition: all`, and never blocks
 * pointer interaction (`pointer-events: none`).
 */

import { t } from '../i18n.js';

let pillEl = null;
let inFlight = 0;
let showTimer = null;
let hideTimer = null;
let collapseTimer = null;
let batchLabel = null;

const CHECK_SVG = '<svg class="save-sync-check" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"></polyline></svg>';

function ensurePill() {
    if (pillEl && (pillEl.isConnected || document.body?.contains?.(pillEl))) return pillEl;
    if (typeof document === 'undefined') return null;
    const existing = typeof document.getElementById === 'function'
        ? document.getElementById('saveSyncIndicator')
        : null;
    if (existing) {
        pillEl = existing;
        return pillEl;
    }
    if (!document.body) return null;
    pillEl = document.createElement('div');
    pillEl.id = 'saveSyncIndicator';
    pillEl.className = 'save-sync-pill';
    pillEl.setAttribute('role', 'status');
    pillEl.setAttribute('aria-live', 'polite');
    pillEl.setAttribute('aria-atomic', 'true');
    pillEl.hidden = true;
    const stack = typeof document.getElementById === 'function'
        ? document.getElementById('feedbackStack')
        : null;
    (stack || document.body).appendChild(pillEl);
    return pillEl;
}

function revealPill(el) {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    if (el.hidden) {
        el.hidden = false;
        // Flush layout once when un-hiding so opacity/translate transitions play.
        void el.offsetWidth;
    }
    el.classList.add('is-visible');
}

function renderSaving() {
    const el = ensurePill();
    if (!el) return;
    el.innerHTML = '<span class="save-sync-spinner" aria-hidden="true"></span><span class="save-sync-text"></span>';
    const span = el.querySelector('.save-sync-text');
    if (span) span.textContent = t('save.saving', {}, 'Saving…');
    el.classList.remove('is-saved');
    revealPill(el);
}

function renderSaved(label) {
    const el = ensurePill();
    if (!el) return;
    el.innerHTML = `${CHECK_SVG}<span class="save-sync-text"></span>`;
    const span = el.querySelector('.save-sync-text');
    if (span) span.textContent = label || t('save.saved', {}, 'Saved');
    el.classList.add('is-saved');
    revealPill(el);

    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        if (inFlight === 0 && pillEl) {
            pillEl.classList.remove('is-visible');
            clearTimeout(collapseTimer);
            collapseTimer = setTimeout(() => {
                collapseTimer = null;
                if (inFlight === 0 && pillEl && !pillEl.classList.contains('is-visible')) {
                    pillEl.hidden = true;
                }
            }, 200);
        }
    }, 1600);
}

function hideQuietly() {
    clearTimeout(showTimer);
    showTimer = null;
    clearTimeout(hideTimer);
    hideTimer = null;
    clearTimeout(collapseTimer);
    collapseTimer = null;
    if (pillEl) {
        pillEl.classList.remove('is-visible', 'is-saved');
        pillEl.hidden = true;
    }
}

/**
 * Show a brief quiet saved confirmation immediately.
 * @param {string|null} [label=null]
 */
export function flashSaved(label = null) {
    if (typeof document === 'undefined') return;
    clearTimeout(showTimer);
    showTimer = null;
    renderSaved(label || t('save.saved', {}, 'Saved'));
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
 * @param {{ savedLabel?: string|null, showSaving?: boolean }} [opts]
 * @returns {Promise<T>}
 */
export function trackSave(promiseOrFn, { savedLabel = null, showSaving = true } = {}) {
    const promise = typeof promiseOrFn === 'function'
        ? Promise.resolve().then(promiseOrFn)
        : promiseOrFn;
    if (typeof document === 'undefined') return promise;

    inFlight++;
    clearTimeout(hideTimer);
    hideTimer = null;

    // Preserve explicit specific labels (e.g. "OpenAI API key saved") over
    // generic "Saved" when multiple saves complete in the same batch.
    const defaultSavedLabel = t('save.saved', {}, 'Saved');
    const isGeneric = savedLabel == null || savedLabel === 'Saved' || savedLabel === defaultSavedLabel;
    if (savedLabel && (!isGeneric || !batchLabel)) {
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
                const label = batchLabel || t('save.saved', {}, 'Saved');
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
