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
        this.innerHTML = '';
        this.hidden = false;
        this.isConnected = true;
        this.offsetWidth = 0;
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

    contains(node) {
        if (node === this) return true;
        return this.children.some((c) => typeof c.contains === 'function' && c.contains(node));
    }

    querySelector(selector) {
        if (selector === '.save-sync-text') {
            if (!this._syncTextStub) this._syncTextStub = new ElementStub('span');
            return this._syncTextStub;
        }
        return null;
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

    dispatchEvent(event) {
        const list = this.listeners.get(event.type) || [];
        for (const fn of list) fn(event);
    }
}

const feedbackStackStub = new ElementStub('div');
feedbackStackStub.id = 'feedbackStack';
const saveSyncIndicatorStub = new ElementStub('div');
saveSyncIndicatorStub.id = 'saveSyncIndicator';
saveSyncIndicatorStub.className = 'save-sync-pill';
saveSyncIndicatorStub.hidden = true;
const toastContainerStub = new ElementStub('div');
toastContainerStub.id = 'toastContainer';
feedbackStackStub.appendChild(saveSyncIndicatorStub);
feedbackStackStub.appendChild(toastContainerStub);

const bodyStub = new ElementStub('body');
bodyStub.appendChild(feedbackStackStub);
bodyStub.contains = (node) => feedbackStackStub.contains(node);

globalThis.document = {
    body: bodyStub,
    getElementById(id) {
        if (id === 'toastContainer') return toastContainerStub;
        if (id === 'saveSyncIndicator') return saveSyncIndicatorStub;
        if (id === 'feedbackStack') return feedbackStackStub;
        return null;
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

await check('showToast uses role="alert" for error and role="status" for non-error', () => {
    const errEl = showToast('Critical failure', { type: 'error', duration: 0 });
    const infoEl = showToast('FYI note', { type: 'info', duration: 0 });
    const warnEl = showToast('Careful note', { type: 'warning', duration: 0 });
    const okEl = showToast('Done note', { type: 'success', duration: 0 });
    assert.equal(errEl.getAttribute('role'), 'alert');
    assert.equal(infoEl.getAttribute('role'), 'status');
    assert.equal(warnEl.getAttribute('role'), 'status');
    assert.equal(okEl.getAttribute('role'), 'status');
});

await check('showToast renders inline SVG icons for all types without platform emoji', () => {
    for (const type of ['error', 'warning', 'success', 'info']) {
        const el = showToast(`SVG icon ${type}`, { type, duration: 0 });
        const iconEl = el.children[0];
        assert.ok(iconEl.innerHTML.includes('<svg'), `expected SVG icon for ${type}`);
        assert.ok(!/[⛔⚠️ℹ️]/.test(iconEl.innerHTML), `unexpected emoji in ${type} toast`);
    }
});

await check('showToast pauses auto-dismiss on mouseenter and resumes on mouseleave', async () => {
    const sleep = (ms) => new Promise((r) => origSetTimeout(r, ms));
    const el = showToast('Hover pause toast', { type: 'warning', duration: 120 });
    assert.ok(el, 'expected toast element');

    await sleep(20);
    el.dispatchEvent({ type: 'mouseenter' });
    await sleep(150);
    assert.equal(el.classList.contains('toast-hiding'), false, 'toast should stay visible while hovered');

    el.dispatchEvent({ type: 'mouseleave' });
    await sleep(150);
    assert.equal(el.classList.contains('toast-hiding'), true, 'toast should dismiss after mouseleave');
});

await check('trackSave unhides saveSyncIndicator on save and hides it cleanly on failure', async () => {
    await trackSave(Promise.resolve({ ok: true }), { savedLabel: 'File saved' });
    assert.equal(saveSyncIndicatorStub.hidden, false);
    assert.equal(saveSyncIndicatorStub.classList.contains('is-visible'), true);
    assert.equal(saveSyncIndicatorStub.classList.contains('is-saved'), true);
    assert.equal(saveSyncIndicatorStub.querySelector('.save-sync-text').textContent, 'File saved');

    await assert.rejects(
        () => trackSave(Promise.reject(new Error('save failed'))),
        /save failed/
    );
    assert.equal(saveSyncIndicatorStub.hidden, true);
    assert.equal(saveSyncIndicatorStub.classList.contains('is-visible'), false);
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll toast & save indicator tests passed!');
