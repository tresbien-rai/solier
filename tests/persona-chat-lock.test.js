/**
 * Persona Model Pin Lock & Chat Host Binding Unit Tests
 *
 * Covers:
 *   1. `getConversationPersona`, `isArchivedConversation`, and `getEffectiveChatPersona`
 *      (`js/state.js`): saved chats stay bound to `convo.personaId` regardless of
 *      `state.activePersonaId`, and orphaned (`personaId: null`) threads resolve as
 *      read-only archives (`null`) rather than adopting `state.activePersonaId`.
 *   2. `getPersonaPinStatus` and `describeModelPillForPersona` (`js/model-layer.js`):
 *      - Valid `fixed` pin -> locked pill (`pinned: true`, `unset: false`).
 *      - Missing/removed `fixed` pin -> actionable unset pill (`pinned: false`, `unset: true`, `missingPin: true`).
 *      - `shared` persona -> unlocked switcher pill (`pinned: false`).
 *   3. `saveAllSettingsFromUI` (`js/settings-store.js`) and `applyModelToLayer`:
 *      switching the active model layer or autosaving settings NEVER overwrites a
 *      `fixed` persona's saved `modelConfig` pin.
 *
 * Run with: node tests/persona-chat-lock.test.js
 */

import assert from 'node:assert/strict';

function makeStubElement() {
    const classes = new Set();
    const attrs = new Map();
    return {
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        title: '',
        textContent: '',
        innerHTML: '',
        style: {},
        dataset: {},
        classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            toggle: (name, force) => {
                const on = force === undefined ? !classes.has(name) : Boolean(force);
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
            contains: (name) => classes.has(name),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
        toggleAttribute: (k, force) => {
            const on = force !== undefined ? Boolean(force) : !attrs.has(k);
            if (on) attrs.set(k, '');
            else attrs.delete(k);
            return on;
        },
        querySelector: (() => {
            const childCache = new Map();
            return (sel) => {
                if (!childCache.has(sel)) childCache.set(sel, makeStubElement());
                return childCache.get(sel);
            };
        })(),
        querySelectorAll: () => [],
        addEventListener: () => {},
    };
}

const domCache = new Map();
globalThis.document = {
    getElementById: (id) => {
        if (!id) return null;
        if (id.startsWith('personaProfile_') || id.startsWith('personaSection_')) return null;
        if (!domCache.has(id)) domCache.set(id, makeStubElement());
        return domCache.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: { lang: 'en', dataset: {} },
};
globalThis.marked = {
    Renderer: class {},
    setOptions() {},
    use() {},
    parse: (s) => String(s ?? ''),
};
globalThis.hljs = {
    getLanguage: () => null,
    highlightAuto: (s) => ({ value: String(s ?? '') }),
};

const {
    state,
    isPersonaRetired,
    getActivePersonas,
    getRetiredPersonas,
    getConversationPersona,
    getConversationArchiveState,
    isArchivedConversation,
    getEffectiveChatPersona,
} = await import('../js/state.js');
const {
    getPersonaPinStatus,
    describeModelPillForPersona,
    applyModelToLayer,
    setModelIndicator,
    updateSendButtonState,
} = await import('../js/model-layer.js');
const { saveAllSettingsFromUI } = await import('../js/settings-store.js');
const { elements } = await import('../js/dom.js');

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.error(`   ✗ ${label}\n     ${err.stack || err.message}`);
    }
}

console.log('Persona Model Pin Lock & Chat Host Binding Tests:');

// Seed catalog & personas
state.settings.customModels = {
    anthropic: [
        { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    ],
    google: [
        { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        { id: 'imagen-4.0-generate-001', name: 'Imagen 4' },
    ],
    openai: [],
};
state.apiKeyStatus = {
    anthropic: { hasKey: true, updatedAt: 1 },
    google: { hasKey: true, updatedAt: 1 },
    openai: { hasKey: false, updatedAt: null },
};

state.personas = {
    p_shared: {
        id: 'p_shared',
        name: 'Soli',
        systemPrompt: 'Warm companion.',
        modelConfig: {},
    },
    p_fixed: {
        id: 'p_fixed',
        name: 'Clara',
        systemPrompt: 'Careful translator.',
        modelConfig: { mode: 'fixed', provider: 'anthropic', model: 'claude-haiku-4-5', toolsEnabled: true },
    },
    p_broken_pin: {
        id: 'p_broken_pin',
        name: 'Vega',
        systemPrompt: 'Imported pin not in catalog.',
        modelConfig: { mode: 'fixed', provider: 'openai', model: 'gpt-missing-model' },
    },
};

check('getConversationPersona binds saved chats to convo.personaId and never leaks activePersonaId into archives', () => {
    state.conversations = {
        c_clara: { id: 'c_clara', personaId: 'p_fixed', messages: [] },
        c_archived: { id: 'c_archived', personaId: null, messages: [] },
        c_deleted_host: { id: 'c_deleted_host', personaId: 'p_gone', messages: [] },
    };

    // Active persona shifts to Soli while Clara's chat is open
    state.activePersonaId = 'p_shared';
    state.activeConversationId = 'c_clara';
    state.ui.mainView = { type: 'chat', id: 'c_clara' };

    assert.equal(getConversationPersona()?.id, 'p_fixed');
    assert.equal(getEffectiveChatPersona()?.id, 'p_fixed');
    assert.equal(isArchivedConversation(), false);

    // Orphaned shared thread (`personaId: null`) resolves to null (archive), never Soli
    state.activeConversationId = 'c_archived';
    state.ui.mainView = { type: 'chat', id: 'c_archived' };
    assert.equal(getConversationPersona(), null);
    assert.equal(getEffectiveChatPersona(), null);
    assert.equal(isArchivedConversation(), true);

    // Missing persona id also resolves as read-only archive
    state.activeConversationId = 'c_deleted_host';
    assert.equal(getConversationPersona(), null);
    assert.equal(isArchivedConversation(), true);

    // Unsaved draft chat (`activeConversationId = null`) uses `activePersonaId`
    state.activeConversationId = null;
    assert.equal(getConversationPersona()?.id, 'p_shared');
    assert.equal(isArchivedConversation(), false);
});

check('getPersonaPinStatus & describeModelPillForPersona distinguish shared, valid fixed, and missing fixed pins', () => {
    state.currentModelConfig.provider = 'anthropic';
    state.currentModelConfig.model = 'claude-sonnet-4-5';

    const sharedStatus = getPersonaPinStatus(state.personas.p_shared);
    assert.equal(sharedStatus.isFixed, false);
    const sharedPill = describeModelPillForPersona(state.personas.p_shared);
    assert.equal(sharedPill.pinned, false);
    assert.equal(sharedPill.unset, false);
    assert.equal(sharedPill.label, 'Claude Sonnet 4.5');

    const fixedStatus = getPersonaPinStatus(state.personas.p_fixed);
    assert.equal(fixedStatus.isFixed, true);
    assert.equal(fixedStatus.isValid, true);
    assert.equal(fixedStatus.entry.name, 'Claude Haiku 4.5');
    const fixedPill = describeModelPillForPersona(state.personas.p_fixed);
    assert.equal(fixedPill.pinned, true);
    assert.equal(fixedPill.unset, false);
    assert.equal(fixedPill.label, 'Claude Haiku 4.5');
    assert.match(fixedPill.title, /Clara/);

    const brokenStatus = getPersonaPinStatus(state.personas.p_broken_pin);
    assert.equal(brokenStatus.isFixed, true);
    assert.equal(brokenStatus.isValid, false);
    const brokenPill = describeModelPillForPersona(state.personas.p_broken_pin);
    assert.equal(brokenPill.pinned, false);
    assert.equal(brokenPill.unset, true);
    assert.equal(brokenPill.missingPin, true);
    assert.match(brokenPill.label, /gpt-missing-model/);

    // Pure image models never count as valid chat pins
    const imagePinPersona = {
        id: 'p_img',
        name: 'Art',
        modelConfig: { mode: 'fixed', provider: 'google', model: 'imagen-4.0-generate-001' },
    };
    assert.equal(getPersonaPinStatus(imagePinPersona).isValid, false);
});

check('switching active model layer and autosaving settings never mutates a fixed persona pin', () => {
    state.activePersonaId = 'p_fixed';
    state.activeConversationId = 'c_clara';
    state.currentModelConfig.provider = 'anthropic';
    state.currentModelConfig.model = 'claude-haiku-4-5';

    // Simulate switching the active layer to Gemini 3 Flash (e.g. browsing Models)
    // and running saveAllSettingsFromUI() (autosave tick).
    applyModelToLayer('google', 'gemini-3-flash');
    elements.systemPrompt.value = 'Careful translator.';
    saveAllSettingsFromUI();

    assert.equal(state.personas.p_fixed.modelConfig.mode, 'fixed');
    assert.equal(state.personas.p_fixed.modelConfig.provider, 'anthropic');
    assert.equal(state.personas.p_fixed.modelConfig.model, 'claude-haiku-4-5');
    assert.equal(state.personas.p_fixed.modelConfig.toolsEnabled, true);
});

check('setModelIndicator & updateSendButtonState lock valid fixed pins and block sending on broken pins or archives', () => {
    elements.messageInput.value = 'Hello there';
    state.isLoading = false;

    // 1. Valid fixed persona chat: composer pill locked (`is-pinned`), send enabled
    state.activePersonaId = 'p_shared';
    state.activeConversationId = 'c_clara';
    state.currentModelConfig.provider = 'anthropic';
    state.currentModelConfig.model = 'claude-haiku-4-5';
    setModelIndicator('Claude Haiku 4.5');
    updateSendButtonState();
    assert.equal(elements.composerModelButton.classList.contains('is-pinned'), true);
    assert.equal(elements.composerModelButton.getAttribute('aria-disabled'), 'true');
    assert.equal(elements.composerModelButton.getAttribute('aria-haspopup'), null);
    assert.equal(elements.composerModelButton.querySelector('.chevron').hasAttribute('hidden'), true);
    assert.equal(elements.composerModelButton.querySelector('.pin-lock-icon').hasAttribute('hidden'), false);
    assert.equal(elements.sendButton.disabled, false);

    // 2. Broken fixed pin: composer pill unset, send disabled even if active layer has another model
    state.conversations.c_vega = { id: 'c_vega', personaId: 'p_broken_pin', messages: [] };
    state.activeConversationId = 'c_vega';
    setModelIndicator('Claude Haiku 4.5');
    updateSendButtonState();
    assert.equal(elements.composerModelButton.classList.contains('is-pinned'), false);
    assert.equal(elements.composerModelButton.classList.contains('is-unset'), true);
    assert.equal(elements.composerModelButton.querySelector('.chevron').hasAttribute('hidden'), false);
    assert.equal(elements.composerModelButton.querySelector('.pin-lock-icon').hasAttribute('hidden'), true);
    assert.equal(elements.sendButton.disabled, true);

    // 3. Archived chat (`personaId: null`): send disabled even on a valid model
    state.activeConversationId = 'c_archived';
    state.currentModelConfig.provider = 'anthropic';
    state.currentModelConfig.model = 'claude-sonnet-4-5';
    updateSendButtonState();
    assert.equal(elements.sendButton.disabled, true);
    assert.equal(getConversationArchiveState(state.conversations.c_archived), 'deleted');

    // 4. Soft-retired persona chat: keeps host persona identity, blocks sending until restored
    state.personas.p_fixed.retiredAt = 1767000000000;
    assert.equal(isPersonaRetired(state.personas.p_fixed), true);
    assert.equal(getActivePersonas().some((p) => p.id === 'p_fixed'), false);
    assert.equal(getRetiredPersonas().map((p) => p.id).includes('p_fixed'), true);

    state.activeConversationId = 'c_clara';
    state.currentModelConfig.provider = 'anthropic';
    state.currentModelConfig.model = 'claude-haiku-4-5';
    assert.equal(getConversationPersona(state.conversations.c_clara)?.id, 'p_fixed');
    assert.equal(getConversationArchiveState(state.conversations.c_clara), 'retired');
    assert.equal(isArchivedConversation(state.conversations.c_clara), true);
    updateSendButtonState();
    assert.equal(elements.sendButton.disabled, true);

    // Restoring clears retiredAt and immediately makes the chat writable again
    state.personas.p_fixed.retiredAt = null;
    assert.equal(getConversationArchiveState(state.conversations.c_clara), 'none');
    assert.equal(isArchivedConversation(state.conversations.c_clara), false);
    updateSendButtonState();
    assert.equal(elements.sendButton.disabled, false);
});

if (failures > 0) {
    console.error(`\n${failures} test(s) failed.`);
    process.exit(1);
}
console.log('\nAll persona lock & model pin tests passed.');
