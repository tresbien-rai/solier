/**
 * In-app confirm and name-prompt dialogs (R-02, moved verbatim from main.js).
 *
 * These exist because native confirm()/prompt() can be permanently suppressed
 * by the browser, after which every guarded action silently does nothing.
 * See CLAUDE.md — nothing in this app may call the native dialogs.
 */

import { elements } from '../dom.js';
import { closeSidebar } from '../sidebar.js';

// ===== Confirm dialog =====
// Replaces window.confirm(). Browsers let users permanently suppress native
// dialogs ("prevent this page from creating additional dialogs"); once ticked,
// confirm() returns false forever and every guarded action silently does
// nothing. Promise-based — resolves true to proceed, false to cancel.
let _confirmResolve = null;
let _confirmLastFocus = null;
let _confirmPrevOverflow = '';

/**
 * Ask the user to confirm an action.
 * `title` and `body` are set as text, never HTML — they routinely interpolate
 * user-controlled names (personas, files, imported .tessera bundles).
 * @param {{title?:string, body?:string, confirmLabel?:string, cancelLabel?:string, danger?:boolean}} [opts]
 * @returns {Promise<boolean>}
 */
export function confirmDialog({
    title = 'Are you sure?',
    body = '',
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    danger = false,
} = {}) {
    // Never stack: a second call cancels whatever is already on screen.
    if (_confirmResolve) closeConfirmDialog(false);

    return new Promise(resolve => {
        _confirmResolve = resolve;
        _confirmLastFocus = document.activeElement;

        elements.confirmModalTitle.textContent = title;
        elements.confirmModalBody.textContent = body;
        elements.confirmModalBody.style.display = body ? '' : 'none';
        elements.confirmModalConfirmBtn.textContent = confirmLabel;
        elements.confirmModalCancelBtn.textContent = cancelLabel;
        elements.confirmModalConfirmBtn.classList.toggle('danger', danger);
        elements.confirmModalConfirmBtn.classList.toggle('primary', !danger);

        _confirmPrevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        elements.confirmModal.classList.add('visible');

        // Esc/Tab are handled on the document (capture) rather than on the
        // dialog, so they still work if focus is somehow outside it.
        document.addEventListener('keydown', _confirmKeydown, true);

        // Destructive actions focus Cancel, so a stray Enter can't destroy
        // anything; everything else focuses Confirm. Enter then activates the
        // focused button natively — no extra key handling needed.
        // The styles deliberately keep `visibility` out of this dialog's
        // transitions so the buttons are focusable in this same tick; the
        // next-frame retry is a backstop in case that ever regresses.
        const initial = danger ? elements.confirmModalCancelBtn : elements.confirmModalConfirmBtn;
        initial.focus();
        if (document.activeElement !== initial) {
            requestAnimationFrame(() => {
                if (_confirmResolve) initial.focus();
            });
        }
    });
}

/**
 * Key handling while the confirm dialog is open. Bound to the document in the
 * capture phase so it runs before anything underneath (the dialog can be opened
 * from inside another modal that has its own Esc handler).
 */
function _confirmKeydown(e) {
    if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeConfirmDialog(false);
        return;
    }
    if (e.key === 'Tab') {
        // Two focusable elements, so Tab just toggles. Starting from anywhere
        // else — including <body> — this pulls focus into the dialog rather
        // than letting it walk the page behind.
        e.preventDefault();
        e.stopPropagation();
        const next = document.activeElement === elements.confirmModalCancelBtn
            ? elements.confirmModalConfirmBtn
            : elements.confirmModalCancelBtn;
        next.focus();
    }
}

/** Close the confirm dialog, resolving the pending promise with `result`. */
export function closeConfirmDialog(result) {
    document.removeEventListener('keydown', _confirmKeydown, true);
    elements.confirmModal.classList.remove('visible');
    document.body.style.overflow = _confirmPrevOverflow;

    // Hand focus back to whatever opened the dialog, if it's still around.
    if (_confirmLastFocus?.isConnected) _confirmLastFocus.focus();
    _confirmLastFocus = null;

    const resolve = _confirmResolve;
    _confirmResolve = null;
    if (resolve) resolve(result);
}

// ===== Name modal =====
// Asks for a single line of text. Used to create containers (the caller then
// opens the new container's inline page to fill in the rest) and to rename a
// chat. Promise-based — resolves to the trimmed name, or null if cancelled.
// Also the replacement for window.prompt(), which browsers can suppress just
// like confirm() — see the note on confirmDialog().
let _namePromptResolve = null;

/**
 * Show the name modal and resolve with the entered name (or null).
 * @param {{title?:string, label?:string, placeholder?:string, value?:string, confirmLabel?:string}} [opts]
 * @returns {Promise<string|null>}
 */
export function promptName({ title = 'New', label = 'Name', placeholder = '', value = '', confirmLabel = 'Create' } = {}) {
    // If one is somehow already open, cancel it before reusing the modal.
    if (_namePromptResolve) closeNameModal(null);
    return new Promise(resolve => {
        _namePromptResolve = resolve;
        elements.nameModalTitle.textContent = title;
        elements.nameModalLabel.textContent = label;
        elements.nameModalInput.value = value;
        elements.nameModalInput.placeholder = placeholder;
        elements.nameModalSaveBtn.textContent = confirmLabel;
        closeSidebar(); // close the mobile drawer if open
        elements.nameModal.classList.add('visible');
        // Works because .modal-overlay flips visibility without waiting on the
        // transition — see the comment on .modal-overlay in styles.css.
        elements.nameModalInput.focus();
        // Renaming starts with the old name in place: select it so typing
        // replaces it, rather than landing the caret at position 0.
        if (value) elements.nameModalInput.select();
    });
}

/** Close the name modal, resolving the pending promise with `result`. */
export function closeNameModal(result = null) {
    elements.nameModal.classList.remove('visible');
    const resolve = _namePromptResolve;
    _namePromptResolve = null;
    if (resolve) resolve(result);
}

/** Submit the name modal (Create button / Enter): resolve with the trimmed name. */
export function submitNameModal() {
    const name = elements.nameModalInput.value.trim();
    if (!name) {
        elements.nameModalInput.focus();
        return;
    }
    closeNameModal(name);
}

let activeTypedDialogCleanup = null;

/**
 * Open a typed-confirmation dialog (GitHub Danger Zone style).
 * Resolves to `{ confirmed: true, checked: boolean }` when the user enters the
 * required phrase (case-insensitive) and clicks the confirm button, or `null`
 * if cancelled/dismissed.
 *
 * @param {Object} opts
 * @param {string} opts.title
 * @param {string} opts.body
 * @param {string} opts.phrase - Exact phrase required to enable confirm (e.g. 'DELETE')
 * @param {string} [opts.confirmLabel='Confirm']
 * @param {string} [opts.checkboxLabel=''] - Optional checkbox label rendered above input
 * @param {boolean} [opts.checkboxChecked=true]
 * @returns {Promise<{confirmed: true, checked: boolean}|null>}
 */
export function confirmTypedDialog({
    title,
    body,
    phrase,
    confirmLabel = 'Confirm',
    checkboxLabel = '',
    checkboxChecked = true,
}) {
    if (activeTypedDialogCleanup) activeTypedDialogCleanup(null);

    const targetPhrase = String(phrase || '').trim().toUpperCase();
    const lastFocus = document.activeElement;
    const prevOverflow = document.body.style.overflow;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay typed-confirm-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    const card = document.createElement('div');
    card.className = 'modal-content typed-confirm-modal';

    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h3');
    heading.textContent = title || 'Confirm action';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    header.append(heading, closeBtn);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'modal-body';
    if (body) {
        const p = document.createElement('p');
        p.className = 'typed-confirm-body';
        p.textContent = body;
        bodyEl.appendChild(p);
    }

    let checkboxInput = null;
    if (checkboxLabel) {
        const checkWrap = document.createElement('label');
        checkWrap.className = 'typed-confirm-check';
        checkboxInput = document.createElement('input');
        checkboxInput.type = 'checkbox';
        checkboxInput.checked = Boolean(checkboxChecked);
        const checkText = document.createElement('span');
        checkText.textContent = checkboxLabel;
        checkWrap.append(checkboxInput, checkText);
        bodyEl.appendChild(checkWrap);
    }

    const promptLabel = document.createElement('label');
    promptLabel.className = 'typed-confirm-prompt';
    const code = document.createElement('code');
    code.className = 'typed-confirm-phrase';
    code.textContent = targetPhrase;
    promptLabel.append('Type ', code, ' to confirm');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'typed-confirm-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = targetPhrase;
    promptLabel.setAttribute('for', 'typedConfirmInput');
    input.id = 'typedConfirmInput';
    bodyEl.append(promptLabel, input);

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'modal-btn secondary';
    cancelBtn.textContent = 'Cancel';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'modal-btn danger';
    confirmBtn.textContent = confirmLabel;
    confirmBtn.disabled = true;
    footer.append(cancelBtn, confirmBtn);

    card.append(header, bodyEl, footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    overlay.classList.add('visible');

    return new Promise((resolve) => {
        let settled = false;

        const isPhraseMatched = () => input.value.trim().toUpperCase() === targetPhrase;

        const syncConfirmState = () => {
            confirmBtn.disabled = !isPhraseMatched();
        };

        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (activeTypedDialogCleanup === finish) activeTypedDialogCleanup = null;
            document.removeEventListener('keydown', onKeyDown, true);
            overlay.classList.remove('visible');
            document.body.style.overflow = prevOverflow;
            setTimeout(() => overlay.remove(), 320);
            if (lastFocus?.isConnected) lastFocus.focus();
            resolve(result);
        };

        activeTypedDialogCleanup = finish;

        const onKeyDown = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                finish(null);
                return;
            }
            if (e.key === 'Tab') {
                const focusables = [closeBtn, checkboxInput, input, cancelBtn, confirmBtn]
                    .filter((el) => el && !el.disabled);
                if (focusables.length === 0) return;
                e.preventDefault();
                e.stopPropagation();
                const idx = focusables.indexOf(document.activeElement);
                const delta = e.shiftKey ? -1 : 1;
                const nextIdx = idx === -1
                    ? (e.shiftKey ? focusables.length - 1 : 0)
                    : (idx + delta + focusables.length) % focusables.length;
                focusables[nextIdx].focus();
            }
        };

        document.addEventListener('keydown', onKeyDown, true);
        input.addEventListener('input', syncConfirmState);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && isPhraseMatched()) {
                e.preventDefault();
                finish({ confirmed: true, checked: checkboxInput ? checkboxInput.checked : false });
            }
        });
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) finish(null);
        });
        closeBtn.addEventListener('click', () => finish(null));
        cancelBtn.addEventListener('click', () => finish(null));
        confirmBtn.addEventListener('click', () => {
            if (!isPhraseMatched()) return;
            finish({ confirmed: true, checked: checkboxInput ? checkboxInput.checked : false });
        });

        input.focus();
    });
}

/**
 * Open a container's inline page in the main area. Also syncs the active-
 * container navigation (breadcrumb + sidebar drill level) to match.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 */
