/**
 * Shared modal focus-trap, Escape, and restoration unit tests
 *
 * Covers `activateModalFocus()` and `deactivateModalFocus()` in
 * `js/components/dialogs.js` across Escape dismissal, popover/confirmModal
 * precedence, Tab / Shift+Tab wrapping, and focus/scroll-lock restoration.
 *
 * Run with: node tests/modal-focus.test.js
 */

import assert from 'node:assert/strict';

class ElementStub {
    constructor(tagName = 'div', opts = {}) {
        this.tagName = tagName.toUpperCase();
        this.id = opts.id || '';
        this.children = [];
        this.parentNode = null;
        this.hidden = !!opts.hidden;
        this.disabled = !!opts.disabled;
        this.isConnected = opts.isConnected !== undefined ? opts.isConnected : true;
        this.style = { overflow: '', display: opts.display || '' };
        this._classes = new Set(opts.classes || []);
        this.classList = {
            add: (...names) => names.forEach((n) => n && this._classes.add(n)),
            remove: (...names) => names.forEach((n) => this._classes.delete(n)),
            contains: (name) => this._classes.has(name),
            toggle: (name, force) => {
                if (force === undefined) {
                    if (this._classes.has(name)) this._classes.delete(name);
                    else this._classes.add(name);
                } else if (force) {
                    this._classes.add(name);
                } else {
                    this._classes.delete(name);
                }
            },
        };
        this._focusables = opts.focusables || [];
    }

    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    contains(node) {
        if (node === this) return true;
        return this.children.some((c) => c === node || c.contains(node))
            || this._focusables.includes(node);
    }

    closest(selector) {
        if (selector === '[hidden]') {
            let cur = this;
            while (cur) {
                if (cur.hidden) return cur;
                cur = cur.parentNode;
            }
        }
        return null;
    }

    querySelectorAll() {
        return this._focusables;
    }

    focus() {
        globalThis.document.activeElement = this;
    }
}

const docListeners = new Map();
const confirmModalStub = new ElementStub('div', { id: 'confirmModal' });
let openPopoverStub = null;

globalThis.document = {
    body: new ElementStub('body'),
    activeElement: null,
    getElementById(id) {
        if (id === 'confirmModal') return confirmModalStub;
        return null;
    },
    querySelector(selector) {
        if (selector.includes('.key-popover') && openPopoverStub) return openPopoverStub;
        return null;
    },
    addEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`;
        if (!docListeners.has(key)) docListeners.set(key, new Set());
        docListeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`;
        docListeners.get(key)?.delete(fn);
    },
    dispatchKeydown(key, { shiftKey = false } = {}) {
        let defaultPrevented = false;
        const event = {
            key,
            shiftKey,
            preventDefault() { defaultPrevented = true; },
            stopPropagation() {},
        };
        for (const fn of [...(docListeners.get('keydown:false') || [])]) {
            fn(event);
        }
        return { defaultPrevented };
    },
};

const { activateModalFocus, deactivateModalFocus } = await import('../js/components/dialogs.js');

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

console.log('Modal focus, Escape, and restoration helpers');

check('activateModalFocus locks body scroll, focuses initial target, and wraps Tab/Shift+Tab', () => {
    const opener = new ElementStub('button', { id: 'opener' });
    opener.focus();

    const first = new ElementStub('button', { id: 'closeBtn' });
    const hiddenBtn = new ElementStub('button', { id: 'hiddenBtn', hidden: true });
    const middle = new ElementStub('input', { id: 'searchInput' });
    const last = new ElementStub('button', { id: 'saveBtn' });

    const modal = new ElementStub('div', {
        id: 'testModal',
        focusables: [first, hiddenBtn, middle, last],
    });

    let closed = 0;
    activateModalFocus(modal, { onClose: () => { closed++; }, initialFocus: middle });

    assert.equal(document.body.style.overflow, 'hidden');
    assert.equal(document.activeElement, middle);

    // Move to last, then Tab wraps to first (skipping hiddenBtn).
    last.focus();
    const tabRes = document.dispatchKeydown('Tab');
    assert.equal(tabRes.defaultPrevented, true);
    assert.equal(document.activeElement, first);

    // Shift+Tab from first wraps back to last.
    const shiftTabRes = document.dispatchKeydown('Tab', { shiftKey: true });
    assert.equal(shiftTabRes.defaultPrevented, true);
    assert.equal(document.activeElement, last);

    // Escape triggers onClose.
    const escRes = document.dispatchKeydown('Escape');
    assert.equal(escRes.defaultPrevented, true);
    assert.equal(closed, 1);

    deactivateModalFocus(modal);
    assert.equal(document.body.style.overflow, '');
    assert.equal(document.activeElement, opener);
});

check('activateModalFocus ignores Escape while a popover or confirmModal is open', () => {
    const btn = new ElementStub('button', { id: 'btn' });
    const modal = new ElementStub('div', { id: 'testModal2', focusables: [btn] });

    let closed = 0;
    activateModalFocus(modal, { onClose: () => { closed++; } });

    openPopoverStub = new ElementStub('div');
    document.dispatchKeydown('Escape');
    assert.equal(closed, 0, 'Escape should yield to open popover');
    openPopoverStub = null;

    confirmModalStub.classList.add('visible');
    document.dispatchKeydown('Escape');
    assert.equal(closed, 0, 'Escape should yield to visible confirmModal');
    confirmModalStub.classList.remove('visible');

    document.dispatchKeydown('Escape');
    assert.equal(closed, 1, 'Escape should close modal once overlays clear');

    deactivateModalFocus(modal);
});

check('activateModalFocus pulls stray outside focus back inside the modal on Tab', () => {
    const outside = new ElementStub('button', { id: 'outside' });
    const first = new ElementStub('button', { id: 'first' });
    const last = new ElementStub('button', { id: 'last' });
    const modal = new ElementStub('div', { id: 'testModal3', focusables: [first, last] });

    activateModalFocus(modal, { onClose: () => {} });
    outside.focus();

    const res = document.dispatchKeydown('Tab');
    assert.equal(res.defaultPrevented, true);
    assert.equal(document.activeElement, first);

    deactivateModalFocus(modal);
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll modal focus helper tests passed!');
