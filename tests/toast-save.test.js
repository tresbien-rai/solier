/**
 * Toast & save-indicator unit tests
 *
 * Covers `trackSave` (Promise and function normalization) and `showToast`
 * (object options, defensive string `type` normalization, and dedupe).
 *
 * Run with: node tests/toast-save.test.js
 */

import assert from 'node:assert/strict';

// Prevent auto-dismiss / animation fallback timers from keeping Node alive.
const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
    const handle = origSetTimeout(...args);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
};

class ElementStub {
    constructor(tagName) {
        this.tagName = String(tagName || 'div').toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this._classes = new Set();
        this.textContent = '';
        this.type = '';
        this.classList = {
            add: (...names) => names.forEach((n) => n && this._classes.add(n)),
            remove: (...names) => names.forEach((n) => this._classes.delete(n)),
            contains: (name) => this._classes.has(name),
        };
    }

    get className() {
        return [...this._classes].join(' ');
    }

    set className(value) {
        this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean));
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }
}

const toastContainerStub = new ElementStub('div');
toastContainerStub.id = 'toastContainer';

globalThis.document = {
    body: null,
    getElementById(id) {
        return id === 'toastContainer' ? toastContainerStub : null;
    },
    createElement(tag) {
        return new ElementStub(tag);
    },
};

const { showToast } = await import('../js/components/toast.js');
const { trackSave } = await import('../js/components/save-indicator.js');

let failures = 0;
async function check(label, fn) {
    try {
        await fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

console.log('Toast & Save Indicator helpers');

await check('trackSave passes through a Promise value and propagates rejections', async () => {
    const ok = await trackSave(Promise.resolve({ saved: true }));
    assert.deepEqual(ok, { saved: true });

    await assert.rejects(
        () => trackSave(Promise.reject(new Error('network down'))),
        /network down/
    );
});

await check('trackSave invokes a zero-arg function and resolves to its Promise value', async () => {
    let called = 0;
    const res = await trackSave(async () => {
        called++;
        return { id: 'starter-1', reset: true };
    });
    assert.equal(called, 1, 'expected callback to be invoked once');
    assert.deepEqual(res, { id: 'starter-1', reset: true });
});

await check('trackSave catches a synchronous throw from a function as a rejected Promise', async () => {
    const p = trackSave(() => {
        throw new Error('sync boom');
    });
    await assert.rejects(() => p, /sync boom/);
});

await check('showToast applies { type: "warning" } class cleanly', () => {
    const el = showToast('Attachment blocked', { type: 'warning', duration: 0 });
    assert.ok(el, 'expected toast element');
    assert.equal(el.className, 'toast toast-warning');
});

await check('showToast accepts defensive string type argument without degrading to info', () => {
    const el = showToast('Unsupported file format', 'warning');
    assert.ok(el, 'expected toast element');
    assert.equal(el.className, 'toast toast-warning');
});

await check('showToast dedupes identical notifications within the dedupe window', () => {
    const first = showToast('Dedupe check', { type: 'info', duration: 0 });
    const second = showToast('Dedupe check', { type: 'info', duration: 0 });
    assert.ok(first, 'first toast should render');
    assert.equal(second, null, 'duplicate toast within window should be suppressed');
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll toast & save indicator tests passed!');
