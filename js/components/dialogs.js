/**
 * In-app confirm and name-prompt dialogs (R-02, moved verbatim from main.js).
 *
 * These exist because native confirm()/prompt() can be permanently suppressed
 * by the browser, after which every guarded action silently does nothing.
 * See CLAUDE.md — nothing in this app may call the native dialogs.
 */

import { elements } from '../dom.js';
import { closeSidebar } from '../sidebar.js';
import { TEXT_FILE_EXTENSION_GROUPS, resolveNewTextFilename } from '../util/file-names.js';
import { t, renderInlineTemplate } from '../i18n.js';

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
    title = t('dialogs.confirmTitle', {}, 'Are you sure?'),
    body = '',
    confirmLabel = t('common.confirm', {}, 'Confirm'),
    cancelLabel = t('common.cancel', {}, 'Cancel'),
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

// ===== Shared Modal Focus, Escape & Scroll-Lock Helper =====
const MODAL_FOCUSABLE_SELECTOR = [
    'button:not(:disabled)',
    '[href]',
    'input:not(:disabled):not([type="hidden"])',
    'select:not(:disabled)',
    'textarea:not(:disabled)',
    '[tabindex]:not([tabindex="-1"])',
].join(', ');

const _modalStack = [];
let _modalPrevOverflow = '';

function isElementVisibleForFocus(el) {
    if (!el || el.hidden || el.disabled) return false;
    if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
}

function getModalFocusables(overlayEl) {
    if (!overlayEl || typeof overlayEl.querySelectorAll !== 'function') return [];
    return Array.from(overlayEl.querySelectorAll(MODAL_FOCUSABLE_SELECTOR))
        .filter(isElementVisibleForFocus);
}

/**
 * Activate Escape-to-close, Tab focus trapping, body scroll lock, and initial
 * focus for an open `.modal-overlay`. Safe for stacked modals.
 *
 * @param {HTMLElement} overlayEl
 * @param {{ onClose?: Function, initialFocus?: HTMLElement|null }} [opts]
 */
export function activateModalFocus(overlayEl, { onClose, initialFocus = null } = {}) {
    if (!overlayEl) return;

    const existingIdx = _modalStack.findIndex((entry) => entry.overlayEl === overlayEl);
    let lastFocus = document.activeElement;
    if (existingIdx !== -1) {
        const [prev] = _modalStack.splice(existingIdx, 1);
        document.removeEventListener('keydown', prev.onKeyDown);
        lastFocus = prev.lastFocus;
    } else if (_modalStack.length === 0) {
        _modalPrevOverflow = document.body ? document.body.style.overflow : '';
        if (document.body) document.body.style.overflow = 'hidden';
    }

    const onKeyDown = (e) => {
        const top = _modalStack[_modalStack.length - 1];
        if (!top || top.overlayEl !== overlayEl) return;
        if (elements.confirmModal?.classList?.contains('visible')) return;

        if (e.key === 'Escape') {
            if (typeof document.querySelector === 'function' && document.querySelector('.key-popover, .context-menu')) {
                return;
            }
            e.preventDefault();
            if (typeof onClose === 'function') onClose();
            return;
        }

        if (e.key === 'Tab') {
            const focusables = getModalFocusables(overlayEl);
            if (focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            const inside = typeof overlayEl.contains === 'function'
                ? overlayEl.contains(active)
                : focusables.includes(active);
            if (!inside) {
                e.preventDefault();
                (e.shiftKey ? last : first).focus();
            } else if (e.shiftKey && active === first) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && active === last) {
                e.preventDefault();
                first.focus();
            }
        }
    };

    _modalStack.push({ overlayEl, onClose, lastFocus, onKeyDown });
    document.addEventListener('keydown', onKeyDown);

    const target = (initialFocus && isElementVisibleForFocus(initialFocus))
        ? initialFocus
        : getModalFocusables(overlayEl)[0];
    if (target && typeof target.focus === 'function') {
        target.focus();
        if (document.activeElement !== target && typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                if (_modalStack.some((entry) => entry.overlayEl === overlayEl)) {
                    target.focus();
                }
            });
        }
    }
}

/**
 * Clean up keyboard/focus state registered by `activateModalFocus()`,
 * restoring body scroll lock and returning focus to the opener.
 *
 * @param {HTMLElement} overlayEl
 */
export function deactivateModalFocus(overlayEl) {
    const idx = _modalStack.findIndex((entry) => entry.overlayEl === overlayEl);
    if (idx === -1) return;
    const [entry] = _modalStack.splice(idx, 1);
    document.removeEventListener('keydown', entry.onKeyDown);

    if (_modalStack.length === 0 && document.body && !elements.confirmModal?.classList?.contains('visible')) {
        document.body.style.overflow = _modalPrevOverflow;
    }

    if (entry.lastFocus && entry.lastFocus.isConnected && typeof entry.lastFocus.focus === 'function') {
        entry.lastFocus.focus();
    }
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
export function promptName({
    title = t('dialogs.promptNewTitle', {}, 'New'),
    label = t('dialogs.promptNameLabel', {}, 'Name'),
    placeholder = '',
    value = '',
    confirmLabel = t('dialogs.promptCreateLabel', {}, 'Create'),
} = {}) {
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
        activateModalFocus(elements.nameModal, {
            onClose: () => closeNameModal(null),
            initialFocus: elements.nameModalInput,
        });
        // Renaming starts with the old name in place: select it so typing
        // replaces it, rather than landing the caret at position 0.
        if (value) elements.nameModalInput.select();
    });
}

/** Close the name modal, resolving the pending promise with `result`. */
export function closeNameModal(result = null) {
    elements.nameModal.classList.remove('visible');
    deactivateModalFocus(elements.nameModal);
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
    confirmLabel = t('common.confirm', {}, 'Confirm'),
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
    heading.textContent = title || t('dialogs.confirmActionTitle', {}, 'Confirm action');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.setAttribute('aria-label', t('common.close', {}, 'Close'));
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
    renderInlineTemplate(
        promptLabel,
        t('dialogs.typePhrasePrompt', {}, 'Type {phrase} to confirm'),
        { phrase: () => code }
    );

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
    cancelBtn.textContent = t('common.cancel', {}, 'Cancel');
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

let activeNewFileDialogCleanup = null;

/**
 * Prompt for a new text-file name (CF-03).
 *
 * Shows a right-edge `.txt` default badge inside the input whenever no explicit
 * extension is typed, a live preview / validation line underneath, and a
 * collapsible disclosure listing every supported text extension. Resolves to
 * the validated filename (with `.txt` appended when omitted), or `null` on cancel.
 *
 * @param {Object} [opts]
 * @param {string} [opts.title='New file']
 * @param {string} [opts.subtitle='']
 * @param {string} [opts.confirmLabel='Start writing']
 * @param {string} [opts.actionVerb='created'] - 'created' | 'saved'
 * @param {string} [opts.placeholder='e.g., outline or notes.md']
 * @param {string} [opts.initialValue='']
 * @param {string[]} [opts.existingNames=[]]
 * @returns {Promise<string|null>}
 */
export function promptNewFileName({
    title = t('files.newFile', {}, 'New file'),
    subtitle = '',
    confirmLabel = t('files.startWriting', {}, 'Start writing'),
    actionMode = '',
    actionVerb = 'created',
    placeholder = t('files.namePlaceholder', {}, 'e.g., outline or notes.md'),
    initialValue = '',
    existingNames = [],
} = {}) {
    if (activeNewFileDialogCleanup) activeNewFileDialogCleanup(null);
    closeSidebar();
    const isSaveMode = actionMode === 'save' || actionVerb === 'saved';

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay new-file-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'newFileModalTitle');

    const card = document.createElement('div');
    card.className = 'modal-content modal-small new-file-modal';

    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.id = 'newFileModalTitle';
    heading.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.setAttribute('aria-label', t('common.close', {}, 'Close'));
    closeBtn.textContent = '×';
    header.append(heading, closeBtn);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'modal-body';

    if (subtitle) {
        const sub = document.createElement('p');
        sub.className = 'new-file-subtitle';
        sub.textContent = subtitle;
        bodyEl.appendChild(sub);
    }

    const fieldGroup = document.createElement('div');
    fieldGroup.className = 'form-group new-file-field';

    const label = document.createElement('label');
    label.setAttribute('for', 'newFileNameInput');
    label.textContent = t('files.fileNameLabel', {}, 'File name');

    const inputWrap = document.createElement('div');
    inputWrap.className = 'new-file-input-wrap';

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'newFileNameInput';
    input.className = 'new-file-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = placeholder;
    input.value = initialValue;

    const extBadge = document.createElement('span');
    extBadge.className = 'new-file-ext-badge';
    extBadge.textContent = '.txt';
    extBadge.title = t('files.defaultExtTitle', {}, 'Default extension when none is typed');
    extBadge.setAttribute('aria-hidden', 'true');

    inputWrap.append(input, extBadge);

    const statusLine = document.createElement('p');
    statusLine.className = 'new-file-status';
    statusLine.setAttribute('aria-live', 'polite');

    fieldGroup.append(label, inputWrap, statusLine);
    bodyEl.appendChild(fieldGroup);

    const details = document.createElement('details');
    details.className = 'new-file-types';
    const summary = document.createElement('summary');
    summary.textContent = t('files.supportedTypesLabel', {}, 'Supported file types');
    const typesList = document.createElement('div');
    typesList.className = 'new-file-types-body';
    for (const group of TEXT_FILE_EXTENSION_GROUPS) {
        const row = document.createElement('div');
        row.className = 'new-file-types-group';
        const grpLabel = document.createElement('span');
        grpLabel.className = 'new-file-types-label';
        grpLabel.textContent = group.labelKey ? t(group.labelKey, {}, group.label) : group.label;
        const grpExts = document.createElement('span');
        grpExts.className = 'new-file-types-exts';
        grpExts.textContent = group.extensions.join('  ');
        row.append(grpLabel, grpExts);
        typesList.appendChild(row);
    }
    details.append(summary, typesList);
    bodyEl.appendChild(details);

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'modal-btn secondary';
    cancelBtn.textContent = t('common.cancel', {}, 'Cancel');
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'modal-btn primary';
    confirmBtn.textContent = confirmLabel;
    confirmBtn.disabled = true;
    footer.append(cancelBtn, confirmBtn);

    card.append(header, bodyEl, footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    overlay.classList.add('visible');

    return new Promise((resolve) => {
        let settled = false;
        let lastCheck = null;

        const syncState = () => {
            const check = resolveNewTextFilename(input.value, { existingNames });
            lastCheck = check;
            extBadge.hidden = !check.appendedDefault;
            inputWrap.classList.toggle('has-ext-badge', check.appendedDefault);
            inputWrap.classList.toggle('is-invalid', !check.ok && !check.empty);
            confirmBtn.disabled = !check.ok;

            statusLine.classList.toggle('is-error', !check.ok && !check.empty);
            if (check.empty) {
                statusLine.textContent = t('files.defaultsToTxt', {}, 'Defaults to .txt if no extension is given.');
            } else if (check.ok) {
                const code = document.createElement('code');
                code.textContent = check.resolved;
                renderInlineTemplate(
                    statusLine,
                    isSaveMode
                        ? t('files.willSaveAs', {}, 'Will be saved as {filename}')
                        : t('files.willCreateAs', {}, 'Will be created as {filename}'),
                    { filename: () => code }
                );
            } else {
                statusLine.textContent = check.reason;
            }
        };

        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (activeNewFileDialogCleanup === finish) activeNewFileDialogCleanup = null;
            overlay.classList.remove('visible');
            deactivateModalFocus(overlay);
            setTimeout(() => overlay.remove(), 220);
            resolve(result);
        };

        activeNewFileDialogCleanup = finish;

        activateModalFocus(overlay, {
            onClose: () => finish(null),
            initialFocus: input,
        });

        input.addEventListener('input', syncState);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (lastCheck?.ok) finish(lastCheck.resolved);
            }
        });
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) finish(null);
        });
        closeBtn.addEventListener('click', () => finish(null));
        cancelBtn.addEventListener('click', () => finish(null));
        confirmBtn.addEventListener('click', () => {
            if (lastCheck?.ok) finish(lastCheck.resolved);
        });

        syncState();
        if (initialValue) input.select();
    });
}

/**
 * Open a container's inline page in the main area. Also syncs the active-
 * container navigation (breadcrumb + sidebar drill level) to match.
 * @param {'workspace'|'project'} kind
 * @param {string} id
 */
