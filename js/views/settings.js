/**
 * The Settings view: its tab strip, and the Advanced tab (AP-02).
 *
 * Settings used to be one long scroll of `.settings-section` blocks. Advanced
 * adds a whole surface of its own — prompt presets now, the block editor and the
 * prompt inspector next — which is more than a scroll can carry, so the sections
 * are grouped into tabs. The tab strip is built from the sections themselves
 * (each declares `data-settings-tab`), so adding a section to a tab is an
 * attribute, not a change here.
 *
 * Three layers live here, in order down the file (see docs/design/ADVANCED_PROMPTS_PLAN.md):
 *   AP-02  the preset lifecycle — create, duplicate, rename, delete, account default
 *   AP-03  the block editor behind a preset's Edit
 *   AP-04  selection — the composer pill + menu, and the persona editor's picker
 *
 * The AP-04 helpers mirror the server's resolvePromptPreset precedence. That
 * duplication is deliberate and load-bearing: the pill has to say what a send
 * will actually do. The server stays the authority — nothing here is trusted by
 * it — so the two are kept in step by the precedence test in
 * server/src/prompts/test-presets.js plus the end-to-end check in the PR.
 */

import { state } from '../state.js';
import { CONFIG } from '../config.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { getActivePersona, getActiveConversation } from '../state.js';
import { escapeHtml } from '../util/format.js';
import { t, tp, formatLocaleNumber, renderInlineTemplate } from '../i18n.js';
import { showToast } from '../components/toast.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { confirmDialog, promptName } from '../components/dialogs.js';
import { positionPopover, attachPopoverOutsideClose } from '../components/menus.js';
import { assemblePersonaPrompt } from '../persona-sections.js';
// AP-04 only: the composer pill's menu can jump to this view, and the persona
// editor's picker writes through the persona save path like every other field.
import { navigate } from '../shell.js';
import { savePersonas } from '../settings-store.js';
// AP-05: the inspector runs the real assembly, which needs the active model.
import { getActiveModelConfig, hasActiveModel } from '../model-layer.js';
// AP-06: the .tesserapreset exporter's second call site for the shared helper.
import { downloadBlob } from '../util/blob.js';

/**
 * Sentinel meaning "the built-in layer, explicitly" — mirrors PRESET_NONE in
 * server/src/prompts/presets.js. null means "inherit the next level down", so
 * without this a chat could never opt OUT of a preset its persona supplies.
 */
export const PRESET_NONE = 'none';

// Tab id → labelKey, in strip order. A section opts in with data-settings-tab.
const SETTINGS_TABS = [
    { id: 'appearance', labelKey: 'settings.tabs.appearance', label: 'Appearance' },
    { id: 'files',      labelKey: 'settings.tabs.files',      label: 'Files' },
    { id: 'advanced',   labelKey: 'settings.tabs.advanced',   label: 'Advanced' },
    { id: 'account',    labelKey: 'settings.tabs.account',    label: 'Account' },
];

const DEFAULT_TAB = 'appearance';

// Session-local: which tab is showing. Deliberately not persisted — Settings is
// somewhere you visit to do one thing, and landing back on Advanced days later
// because you once opened it is disorienting.
let activeTab = DEFAULT_TAB;

/**
 * Build the tab strip and wire it. Called once, after the settings body has been
 * re-parented into #settingsView (main.js), because it inserts the strip above
 * the sections it controls.
 */
export function setupSettingsTabs() {
    const body = elements.settingsView && elements.settingsView.querySelector('.settings-modal-body');
    if (!body) return;

    const strip = document.createElement('div');
    strip.className = 'settings-tabs';
    strip.setAttribute('role', 'tablist');
    strip.innerHTML = SETTINGS_TABS.map(tab => `
        <button type="button" class="settings-tab" role="tab" data-tab="${tab.id}"
                data-i18n="${tab.labelKey}" aria-selected="false">${escapeHtml(t(tab.labelKey, {}, tab.label))}</button>`).join('');
    body.parentNode.insertBefore(strip, body);

    strip.addEventListener('click', (e) => {
        const btn = e.target.closest('.settings-tab');
        if (btn) showSettingsTab(btn.dataset.tab);
    });

    showSettingsTab(activeTab);
}

/**
 * Show one tab: highlight it and reveal only the sections that belong to it.
 * A section with no `data-settings-tab` falls in the first tab rather than
 * vanishing — a new section is then visible-but-misfiled, which is noticed and
 * fixed, where invisible is not.
 * @param {string} tabId
 */
export function showSettingsTab(tabId) {
    const known = SETTINGS_TABS.some(t => t.id === tabId);
    activeTab = known ? tabId : DEFAULT_TAB;

    document.querySelectorAll('#settingsView .settings-tab').forEach(btn => {
        const on = btn.dataset.tab === activeTab;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('#settingsView .settings-section').forEach(section => {
        const tab = section.dataset.settingsTab || DEFAULT_TAB;
        section.hidden = tab !== activeTab;
    });

    // Leaving Advanced with an edit still in its debounce window would let the
    // save land after the UI moved on; flush it while the editor is still here.
    if (activeTab !== 'advanced') flushPresetSave();

    // The list is fetched when its tab is first shown, not on boot: most
    // sessions never open Advanced, and presets aren't needed to send a message.
    if (activeTab === 'advanced') loadPresets();
}

// ===== Prompt presets =====

let presetsLoaded = false;
let presetsLoading = false;

/** Fetch the user's presets into state and render (once per session). */
export async function loadPresets({ force = false } = {}) {
    if (presetsLoading || (presetsLoaded && !force)) {
        renderPresetList();
        return;
    }
    presetsLoading = true;
    renderPresetList(); // shows the loading note
    try {
        const presets = await API.presets.list();
        state.presets = {};
        presets.forEach(p => { state.presets[p.id] = p; });
        presetsLoaded = true;
    } catch (err) {
        console.error('Failed to load prompt presets:', err);
        displayError(err, { action: t('errors.actions.loadPresets', {}, 'load your prompt presets') });
    } finally {
        presetsLoading = false;
        renderPresetList();
        refreshPresetDependentUi();
    }
}

/** Presets newest-updated first — the order the server returns them in. */
function presetList() {
    return Object.values(state.presets).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * Repaint UI outside the preset list that reads the preset set: the persona
 * editor's picker names the account default in its "Inherit" row, so it goes
 * stale when presets are created, deleted, or the account default changes.
 */
function refreshPresetDependentUi() {
    syncPersonaPresetControl();
}

/**
 * Render the preset list. The built-in layer is a row of its own rather than an
 * absence: "no preset" IS a choice (and the default one), so it needs to be
 * selectable and to show when it is active.
 */
export function renderPresetList() {
    const host = document.getElementById('presetList');
    if (!host) return;

    if (presetsLoading && !presetsLoaded) {
        host.innerHTML = `<p class="section-note">${escapeHtml(t('settings.presets.loadingList', {}, 'Loading presets…'))}</p>`;
        return;
    }

    const activeId = state.settings.defaultPresetId || null;
    const defaultBadge = `<span class="preset-badge">${escapeHtml(t('settings.presets.defaultBadge', {}, 'Default'))}</span>`;
    const useBtn = `<button type="button" class="preset-action" data-action="use">${escapeHtml(t('settings.presets.useBtn', {}, 'Use'))}</button>`;
    const editLabel = escapeHtml(t('common.edit', {}, 'Edit'));
    const renameLabel = escapeHtml(t('settings.presets.renameBtn', {}, 'Rename'));
    const duplicateLabel = escapeHtml(t('settings.presets.duplicateBtn', {}, 'Duplicate'));
    const deleteLabel = escapeHtml(t('common.delete', {}, 'Delete'));

    const rows = [`
        <div class="preset-row${activeId === null ? ' active' : ''}" data-preset-id="">
            <div class="preset-row-main">
                <span class="preset-name">${escapeHtml(t('settings.presets.builtinName', {}, 'Built-in prompt'))}</span>
                <span class="preset-note">${escapeHtml(t('settings.presets.builtinSubtitle', { brand: CONFIG.brand }, `${CONFIG.brand}'s default prompt layer`))}</span>
            </div>
            ${activeId === null ? defaultBadge : useBtn}
        </div>`];

    for (const p of presetList()) {
        const isDefault = p.id === activeId;
        rows.push(`
        <div class="preset-row${isDefault ? ' active' : ''}" data-preset-id="${escapeHtml(p.id)}">
            <div class="preset-row-main">
                <span class="preset-name">${escapeHtml(p.name)}</span>
                <span class="preset-note">${describeOverrides(p)}</span>
            </div>
            ${isDefault ? defaultBadge : useBtn}
            <button type="button" class="preset-action" data-action="edit">${editLabel}</button>
            <button type="button" class="preset-action" data-action="rename">${renameLabel}</button>
            <button type="button" class="preset-action" data-action="duplicate">${duplicateLabel}</button>
            <button type="button" class="preset-action danger-quiet" data-action="delete">${deleteLabel}</button>
        </div>`);
    }

    host.innerHTML = rows.join('');
}

/** "2 blocks edited · +1 custom · reordered", or "No changes from the built-in yet". */
function describeOverrides(preset) {
    const blocks = (preset.blocks && preset.blocks.blocks) || {};
    const order = (preset.blocks && preset.blocks.order) || [];
    const customCount = Object.keys(blocks).filter(id => id.startsWith('custom_')).length;
    const edited = Object.entries(blocks)
        .filter(([id, b]) => !id.startsWith('custom_') && typeof b.text === 'string').length;
    const disabled = Object.values(blocks).filter(b => b.enabled === false).length;
    const defaultOrder = presetDefaults?.systemBlockIds || ['orientation', 'persona', 'capabilities'];
    const builtInOrder = order.filter(id => !id.startsWith('custom_'));
    const reordered = blocks.profile?.layer === 'system'
        || blocks.persona?.layer === 'message'
        || blocks.state?.position === 'after'
        || (builtInOrder.length > 0 && builtInOrder.join(',') !== defaultOrder.join(','));
    const bits = [];
    if (edited) {
        bits.push(tp(
            'settings.presets.blocksEdited',
            edited,
            {},
            { one: '{count} block edited', other: '{count} blocks edited' },
        ));
    }
    if (customCount) {
        bits.push(t('settings.presets.customCount', { count: formatLocaleNumber(customCount) }, `+${customCount} custom`));
    }
    if (disabled) {
        bits.push(t('settings.presets.disabledCount', { count: formatLocaleNumber(disabled) }, `${disabled} off`));
    }
    if (reordered) bits.push(t('settings.presets.reordered', {}, 'reordered'));
    return bits.length
        ? escapeHtml(bits.join(' · '))
        : escapeHtml(t('settings.presets.noChanges', {}, 'No changes from the built-in yet'));
}

/** Delegated handler for the preset list's buttons. */
export async function handlePresetListClick(e) {
    const btn = e.target.closest('.preset-action');
    if (!btn) return;
    const row = btn.closest('.preset-row');
    if (!row) return;
    const id = row.dataset.presetId || null;

    if (btn.dataset.action === 'use') return setDefaultPreset(id);
    if (!id) return; // the built-in row has no other actions
    if (btn.dataset.action === 'edit') return openPresetEditor(id);
    if (btn.dataset.action === 'rename') return renamePreset(id);
    if (btn.dataset.action === 'duplicate') return duplicatePreset(id);
    if (btn.dataset.action === 'delete') return deletePreset(id);
}

/**
 * Make a preset (or the built-in layer, for `null`) the account default.
 *
 * Optimistic: the row highlights immediately and rolls back if the write fails,
 * because the alternative is a click that appears to do nothing on a slow link.
 * @param {string|null} presetId
 */
export async function setDefaultPreset(presetId) {
    const previous = state.settings.defaultPresetId || null;
    if (previous === presetId) return;

    state.settings.defaultPresetId = presetId;
    renderPresetList();
    try {
        await API.settings.update({ defaultPresetId: presetId });
    } catch (err) {
        state.settings.defaultPresetId = previous;
        renderPresetList();
        displayError(err, { action: t('errors.actions.changeDefaultPreset', {}, 'change your default preset') });
        return;
    }
    refreshPresetDependentUi();
    showToast(presetId
        ? t('settings.presets.nowDefaultToast', { name: state.presets[presetId].name }, `"${state.presets[presetId].name}" is now your default prompt.`)
        : t('settings.presets.backToBuiltinToast', {}, 'Back to the built-in prompt.'));
}

/** Create an empty preset (all blocks inheriting the built-in) and select it. */
export async function createPreset() {
    const name = await promptName({
        title: t('settings.presets.newTitle', {}, 'New prompt preset'),
        label: t('settings.presets.presetNameLabel', {}, 'Preset name'),
        placeholder: t('settings.presets.newPlaceholder', {}, 'e.g., Roleplay'),
        confirmLabel: t('settings.presets.createLabel', {}, 'Create'),
    });
    if (!name) return;

    try {
        const preset = await API.presets.create({ name });
        state.presets[preset.id] = preset;
        renderPresetList();
        refreshPresetDependentUi(); // the first preset is what reveals the pill
        showToast(t('settings.presets.createdToast', { name: preset.name }, `Created "${preset.name}". Open Edit to change its blocks.`));
    } catch (err) {
        displayError(err, { action: t('errors.actions.createPreset', {}, 'create the preset') });
    }
}

/** Copy a preset, blocks and all. The server does the copy — see the route. */
export async function duplicatePreset(presetId) {
    const original = state.presets[presetId];
    if (!original) return;
    const name = await promptName({
        title: t('settings.presets.duplicateTitle', {}, 'Duplicate preset'),
        label: t('settings.presets.duplicateLabel', {}, 'Name for the copy'),
        value: t('settings.presets.duplicateDefault', { name: original.name }, `${original.name} copy`),
        confirmLabel: t('settings.presets.duplicateBtn', {}, 'Duplicate'),
    });
    if (!name) return;

    try {
        const preset = await API.presets.create({ name, cloneFrom: presetId });
        state.presets[preset.id] = preset;
        renderPresetList();
        refreshPresetDependentUi();
        showToast(t('settings.presets.duplicatedToast', { name: preset.name }, `Duplicated as "${preset.name}"`));
    } catch (err) {
        displayError(err, { action: t('errors.actions.duplicatePreset', {}, 'duplicate the preset') });
    }
}

export async function renamePreset(presetId) {
    const preset = state.presets[presetId];
    if (!preset) return;
    const name = await promptName({
        title: t('settings.presets.renameTitle', {}, 'Rename preset'),
        label: t('settings.presets.presetNameLabel', {}, 'Preset name'),
        value: preset.name,
        confirmLabel: t('common.save', {}, 'Save'),
    });
    if (!name || name === preset.name) return;

    try {
        const updated = await API.presets.update(presetId, { name });
        state.presets[presetId] = updated;
        renderPresetList();
        refreshPresetDependentUi(); // the name shows on the pill and the picker
    } catch (err) {
        displayError(err, { action: t('errors.actions.renamePreset', {}, 'rename the preset') });
    }
}

/**
 * Delete a preset. The confirm names what else changes: the server clears every
 * pointer at it, so chats using it — and the account default, if it was this one
 * — fall back to the built-in layer. Silently reverting someone's prompt is
 * exactly the kind of thing they should be told before it happens, not after.
 */
export async function deletePreset(presetId) {
    const preset = state.presets[presetId];
    if (!preset) return;

    const wasDefault = state.settings.defaultPresetId === presetId;
    const ok = await confirmDialog({
        title: t('settings.presets.deleteTitle', { name: preset.name }, `Delete "${preset.name}"?`),
        body: wasDefault
            ? t('settings.presets.deleteBodyDefault', {}, "This is your default preset. Chats using it — and any new chat — will go back to the built-in prompt. This can't be undone.")
            : t('settings.presets.deleteBodyOther', {}, "Any chat using it will go back to the built-in prompt. This can't be undone."),
        confirmLabel: t('common.delete', {}, 'Delete'),
        danger: true,
    });
    if (!ok) return;

    try {
        await API.presets.delete(presetId);
    } catch (err) {
        displayError(err, { action: t('errors.actions.deletePreset', {}, 'delete the preset') });
        return;
    }
    delete state.presets[presetId];
    if (wasDefault) state.settings.defaultPresetId = null;
    if (editingPresetId === presetId) closePresetEditor();
    renderPresetList();
    refreshPresetDependentUi();
    showToast(t('settings.presets.deletedToast', { name: preset.name }, `Deleted "${preset.name}"`));
}

// =============================================================================
// Block editor (AP-03)
// =============================================================================

/**
 * UI copy for each block. Lives here rather than coming from the server with the
 * text: the server owns what a block IS, the client owns how it is explained.
 *
 * `conditional` is the sentence that keeps Decision D3 honest on screen — these
 * blocks are sent only when something the preset does NOT control is true, and a
 * user editing the scratchpad wording deserves to know why it isn't showing up.
 */
const BLOCK_INFO = {
    orientation: {
        labelKey: 'settings.presets.block.orientationLabel',
        label: 'Orientation',
        descKey: 'settings.presets.block.orientationDesc',
        get description() {
            return `What ${CONFIG.brand} is (<operating_environment>) and how your persona shares the room with tools.`;
        },
    },
    persona: {
        labelKey: 'settings.presets.block.personaLabel',
        label: 'Persona prompt',
        descKey: 'settings.presets.block.personaDesc',
        description: "The active persona's prompt, auto-wrapped in <main_persona> with its name. Position only — edit its text on the persona.",
        positionOnly: true,
    },
    capabilities: {
        labelKey: 'settings.presets.block.capabilitiesLabel',
        label: 'Capabilities',
        descKey: 'settings.presets.block.capabilitiesDesc',
        description: 'Protected <capabilities> sub-layer wrapping whichever features are active (workspaces, file tools, web search, image generation, scratchpad, expressions, time, and location). Position can move; wording is server-managed for reliable tool use.',
        positionOnly: true,
        locked: true,
        lockedLabelKey: 'settings.presets.badgeProtected',
        lockedLabel: 'Protected',
        lockedTitleKey: 'settings.presets.block.capabilitiesLockedTitle',
        lockedTitle: "Server-managed sub-layer — emitted automatically when any capability is active, and can't be edited or turned off",
    },
    profile: {
        labelKey: 'settings.presets.block.profileLabel',
        label: 'Your profile',
        descKey: 'settings.presets.block.profileDesc',
        description: 'Who you are (<user_profile>), placed at the start of the Message layer by default. Reword the framing here; content comes from your Profile page.',
        condKey: 'settings.presets.block.profileNote',
        conditional: 'Sent only when you have written a profile and the persona is allowed to see it.',
    },
    context_ack: {
        labelKey: 'settings.presets.block.contextAckLabel',
        label: 'Context acknowledgment',
        descKey: 'settings.presets.block.contextAckDesc',
        description: 'Voice-neutral synthetic assistant reply after leading cached context (profile, persona, custom blocks, and/or Workspace/Project KB).',
        condKey: 'settings.presets.block.contextAckNote',
        conditional: 'Sent only when leading context is included.',
    },
    state: {
        labelKey: 'settings.presets.block.stateLabel',
        label: 'Current context',
        descKey: 'settings.presets.block.stateDesc',
        description: 'Live <current_context> (<session_state>, active files, scratchpad) sent alongside your latest message. Omitted on bare chats.',
        positionOnly: true,
        locked: true,
        lockedLabelKey: 'settings.presets.badgeAuto',
        lockedLabel: 'Auto',
        lockedTitleKey: 'settings.presets.block.stateLockedTitle',
        lockedTitle: "Generated from live session state and omitted on bare chats — can't be edited or turned off",
    },
    memory_index: {
        labelKey: 'settings.presets.block.memoryIndexLabel',
        label: 'Memory index',
        descKey: 'settings.presets.block.memoryIndexDesc',
        description: 'Frozen <memory_index> table of contents listing your persona general memories, active workspace or project notes, and any locked containers. Snapshotted once at chat start to preserve prompt caching.',
    },
};

function getBlockInfo(id) {
    const raw = BLOCK_INFO[id];
    if (!raw) return { label: id, description: '' };
    return {
        ...raw,
        label: raw.labelKey ? t(raw.labelKey, {}, raw.label) : raw.label,
        description: raw.descKey ? t(raw.descKey, { brand: CONFIG.brand }, raw.description) : raw.description,
        lockedLabel: raw.lockedLabelKey ? t(raw.lockedLabelKey, {}, raw.lockedLabel) : raw.lockedLabel,
        lockedTitle: raw.lockedTitleKey ? t(raw.lockedTitleKey, {}, raw.lockedTitle) : raw.lockedTitle,
        conditional: raw.condKey ? t(raw.condKey, {}, raw.conditional) : raw.conditional,
    };
}

// Static informational cards that sit alongside preset blocks in the Message
// Layer so the editor reflects the COMPLETE assembled prompt picture (DF-03).
const INFO_CARDS = {
    workspace_kb: {
        id: 'workspace_kb',
        labelKey: 'settings.presets.block.kbLabel',
        label: 'Workspace & Project KB',
        roleKey: 'settings.presets.roleUser',
        roleTag: 'User',
        roleClass: 'role-user',
        cacheKey: 'settings.presets.cacheCached',
        cacheTag: 'Cached',
        cacheClass: 'cache-cached',
        descKey: 'settings.presets.block.kbDesc',
        description: 'Active Workspace and Project instructions plus reference files. Included in the leading context turn right alongside Your profile so they stay 100% inside the cached prefix.',
        noteKey: 'settings.presets.block.kbNote',
        note: 'Managed on each Workspace and Project page; omitted on unfiled chats.',
    },
    memory_index: {
        id: 'memory_index',
        labelKey: 'settings.presets.block.memoryIndexLabel',
        label: 'Memory index',
        roleKey: 'settings.presets.roleUser',
        roleTag: 'User',
        roleClass: 'role-user',
        cacheKey: 'settings.presets.cacheCached',
        cacheTag: 'Cached',
        cacheClass: 'cache-cached',
        descKey: 'settings.presets.block.memoryIndexDesc',
        description: 'Frozen <memory_index> table of contents listing your persona general memories, active workspace or project notes, and any locked containers. Snapshotted once at chat start to preserve prompt caching.',
        noteKey: 'settings.presets.block.memoryIndexNote',
        note: 'Managed in each Persona Memories tab and Workspace/Project Notes tab; omitted when Memory is turned off.',
    },
    history: {
        id: 'history',
        labelKey: 'settings.presets.block.historyLabel',
        label: 'Conversation history',
        roleKey: 'settings.presets.roleMultiTurn',
        roleTag: 'Multi-turn',
        roleClass: 'role-history',
        cacheKey: 'settings.presets.cacheCached',
        cacheTag: 'Cached',
        cacheClass: 'cache-cached',
        descKey: 'settings.presets.block.historyDesc',
        description: 'Prior user and assistant turns sent as native API messages (never flattened into XML) for multi-turn fidelity and incremental prompt caching.',
        noteKey: 'settings.presets.block.historyNote',
        note: 'Earlier assistant replies may include a one-line <tool_trail> when tools ran.',
    },
    latest_user: {
        id: 'latest_user',
        labelKey: 'settings.presets.block.latestUserLabel',
        label: 'Latest user message',
        roleKey: 'settings.presets.roleUser',
        roleTag: 'User',
        roleClass: 'role-user',
        cacheKey: 'settings.presets.cacheVolatile',
        cacheTag: 'Volatile',
        cacheClass: 'cache-volatile',
        descKey: 'settings.presets.block.latestUserDesc',
        description: 'Your current message (plus any image, PDF, or file attachments for this turn). Sits below the cache boundary so earlier turns stay cached.',
        noteKey: 'settings.presets.block.latestUserNote',
        note: 'Use the Before / After toggle on Current context to choose whether <current_context> is prepended ahead of your message or appended after it.',
    },
};

function getInfoCard(card) {
    return {
        ...card,
        label: card.labelKey ? t(card.labelKey, {}, card.label) : card.label,
        roleTag: card.roleKey ? t(card.roleKey, {}, card.roleTag) : card.roleTag,
        cacheTag: card.cacheKey ? t(card.cacheKey, {}, card.cacheTag) : card.cacheTag,
        description: card.descKey ? t(card.descKey, {}, card.description) : card.description,
        note: card.noteKey ? t(card.noteKey, {}, card.note) : card.note,
    };
}

// The built-in text + macro reference from GET /api/presets/defaults. Static per
// deployment, so it is fetched once and kept for the session.
let presetDefaults = null;

let editingPresetId = null;
let saveTimer = null;
// Tracks which block cards are expanded while editing the active preset so
// reordering, moving layers, or toggling Before/After never collapses open cards.
const expandedBlockIds = new Set();

/** The preset being edited, or null. */
function editingPreset() {
    return editingPresetId ? state.presets[editingPresetId] : null;
}

/** Open the editor for a preset, fetching the built-in text if we lack it. */
export async function openPresetEditor(presetId) {
    if (!state.presets[presetId]) return;
    if (editingPresetId !== presetId) expandedBlockIds.clear();
    editingPresetId = presetId;
    showEditorPanel(true);
    elements.presetEditor.innerHTML = `<p class="section-note">${escapeHtml(t('common.loading', {}, 'Loading…'))}</p>`;

    if (!presetDefaults) {
        try {
            presetDefaults = await API.presets.defaults();
        } catch (err) {
            displayError(err, { action: t('errors.actions.loadBuiltinPrompt', {}, 'load built-in prompt text') });
            closePresetEditor();
            return;
        }
    }
    // The user may have navigated away while that was in flight.
    if (editingPresetId !== presetId) return;
    renderPresetEditor();
}

/** Back to the list. Any pending edit is flushed rather than dropped. */
export function closePresetEditor() {
    flushPresetSave();
    editingPresetId = null;
    expandedBlockIds.clear();
    showEditorPanel(false);
    renderPresetList();
}

function showEditorPanel(showEditor) {
    if (elements.presetEditor) elements.presetEditor.hidden = !showEditor;
    if (elements.presetListPanel) elements.presetListPanel.hidden = showEditor;
}

/** The blocks object being edited (normalized server-side on every write). */
function editingBlocks() {
    const preset = editingPreset();
    return preset && preset.blocks ? preset.blocks : null;
}

/** Whether a block id belongs to a user-added custom block (`custom_*`). */
function isCustomId(id) {
    return typeof id === 'string' && id.startsWith('custom_');
}

/** Generate a unique custom block id matching server `CUSTOM_BLOCK_ID_RE`. */
function generateCustomBlockId(blocksObj, name) {
    const slug = String(name || 'block')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 18) || 'block';
    const base = `custom_${slug}`;
    if (!blocksObj[base]) return base;
    for (let n = 2; n < 999; n++) {
        const candidate = `${base}_${n}`.slice(0, 38);
        if (!blocksObj[candidate]) return candidate;
    }
    return `custom_${Date.now().toString(36)}`;
}

/** Normalized built-in text for an editable block (LF line endings). */
function builtInText(id) {
    return String(presetDefaults?.blocks?.[id] || '').replace(/\r\n/g, '\n');
}

/** Effective text shown inside an editable textarea (override or built-in). */
function effectiveBlockText(id, block) {
    if (isCustomId(id)) return typeof block?.text === 'string' ? block.text : '';
    return typeof block?.text === 'string' ? block.text : builtInText(id);
}

/** Whether a built-in editable block carries a custom override distinct from built-in. */
function isBlockOverridden(id, block) {
    if (isCustomId(id)) return false;
    return typeof block?.text === 'string' && block.text !== builtInText(id);
}

/** Ensure `blocks.messageOrder` exists on presets loaded before DF-04 normalization. */
function ensureMessageOrder(blocks) {
    if (!Array.isArray(blocks.messageOrder)) {
        const crossLayerIds = presetDefaults?.crossLayerBlockIds || ['persona', 'profile'];
        blocks.messageOrder = [
            ...crossLayerIds.filter(id => blocks.blocks[id]?.layer === 'message'),
            ...Object.keys(blocks.blocks).filter(id => isCustomId(id) && blocks.blocks[id]?.layer === 'message'),
        ];
    }
    return blocks.messageOrder;
}

const MACRO_DESC_KEYS = {
    char: 'settings.presets.macros.char',
    user: 'settings.presets.macros.user',
    profile: 'settings.presets.macros.profile',
    expressions: 'settings.presets.macros.expressions',
    workspace: 'settings.presets.macros.workspace',
    project: 'settings.presets.macros.project',
    model: 'settings.presets.macros.model',
    date: 'settings.presets.macros.date',
    time: 'settings.presets.macros.time',
};

const CAPABILITY_SECTION_KEYS = {
    workspace:          { titleKey: 'settings.presets.cap.workspaceTitle',  condKey: 'settings.presets.cap.workspaceCond' },
    file_tools:         { titleKey: 'settings.presets.cap.fileToolsTitle',  condKey: 'settings.presets.cap.fileToolsCond' },
    scratchpad:         { titleKey: 'settings.presets.cap.scratchpadTitle', condKey: 'settings.presets.cap.scratchpadCond' },
    memory:             { titleKey: 'settings.presets.cap.memoryTitle',     condKey: 'settings.presets.cap.memoryCond' },
    chat_reference:     { titleKey: 'settings.presets.cap.chatRefTitle',    condKey: 'settings.presets.cap.chatRefCond' },
    study_browsing:     { titleKey: 'settings.presets.cap.studyTitle',      condKey: 'settings.presets.cap.studyCond' },
    web_search:         { titleKey: 'settings.presets.cap.webSearchTitle',  condKey: 'settings.presets.cap.webSearchCond' },
    image_generation:   { titleKey: 'settings.presets.cap.imageGenTitle',   condKey: 'settings.presets.cap.imageGenCond' },
    time_awareness:     { titleKey: 'settings.presets.cap.timeTitle',       condKey: 'settings.presets.cap.timeCond' },
    location_awareness: { titleKey: 'settings.presets.cap.locationTitle',   condKey: 'settings.presets.cap.locationCond' },
    expressions:        { titleKey: 'settings.presets.cap.expressionsTitle',condKey: 'settings.presets.cap.expressionsCond' },
    inactive:           { titleKey: 'settings.presets.cap.inactiveTitle',   condKey: 'settings.presets.cap.inactiveCond' },
};

export function renderPresetEditor() {
    const preset = editingPreset();
    const blocks = editingBlocks();
    if (!elements.presetEditor || !preset || !blocks) return;

    const systemIds = presetDefaults.systemBlockIds;
    const crossLayerIds = presetDefaults.crossLayerBlockIds || ['persona', 'profile'];
    const msgOrder = ensureMessageOrder(blocks);

    const systemOrder = blocks.order.filter(id => {
        const b = blocks.blocks[id];
        if (!b) return false;
        if (isCustomId(id)) return b.layer !== 'message';
        if (crossLayerIds.includes(id)) return b.layer === 'system';
        return systemIds.includes(id);
    });

    const messageCachedOrder = msgOrder.filter(id => {
        const b = blocks.blocks[id];
        if (!b || b.layer !== 'message') return false;
        if (isCustomId(id)) return b.placement !== 'tail';
        return crossLayerIds.includes(id);
    });

    const messageTailOrder = msgOrder.filter(id => {
        const b = blocks.blocks[id];
        return Boolean(b && isCustomId(id) && b.layer === 'message' && b.placement === 'tail');
    });

    const customCount = Object.keys(blocks.blocks).filter(isCustomId).length;
    const maxCustom = presetDefaults.limits?.customBlocks || 16;
    const atCustomCap = customCount >= maxCustom;
    const statePosition = blocks.blocks.state?.position === 'after' ? 'after' : 'before';

    const volatileTailCustomHTML = messageTailOrder.map((id, i) => blockCardHTML(id, blocks.blocks[id], {
        layer: 'message',
        placement: 'tail',
        index: i,
        count: messageTailOrder.length,
        draggable: true,
        crossLayer: true,
    })).join('');

    // Match the exact wire order: when `state.position === 'before'`, both
    // Current context and tail custom blocks prepend ahead of Latest user message;
    // when `'after'`, they append after Latest user message.
    const stateCardHTML = blockCardHTML('state', blocks.blocks.state, { layer: 'message', draggable: false });
    const latestCardHTML = infoCardHTML(INFO_CARDS.latest_user);
    const volatileCardsHTML = statePosition === 'after'
        ? latestCardHTML + stateCardHTML + volatileTailCustomHTML
        : stateCardHTML + volatileTailCustomHTML + latestCardHTML;

    const addBlockLabel = escapeHtml(t('settings.presets.addBlockBtn', {}, '+ Add block'));

    elements.presetEditor.innerHTML = `
        <div class="preset-editor-head">
            <button type="button" class="cp-crumb" id="presetEditorBack">${escapeHtml(t('settings.presets.backToList', {}, '‹ Prompt presets'))}</button>
            <span class="preset-editor-head-actions">
                <button type="button" class="preset-action" id="presetToggleAllBtn" aria-expanded="false">
                    <span class="toggle-all-expand">${escapeHtml(t('settings.presets.expandAll', {}, 'Expand all'))}</span>
                    <span class="toggle-all-collapse">${escapeHtml(t('settings.presets.collapseAll', {}, 'Collapse all'))}</span>
                </button>
                <button type="button" class="preset-action" id="presetExportBtn">${escapeHtml(t('settings.presets.exportBtn', {}, 'Export'))}</button>
            </span>
        </div>
        <h4 class="preset-editor-title">${escapeHtml(preset.name)}</h4>
        <p class="section-note">${escapeHtml(t('settings.presets.editorHint', {}, 'Editable built-in blocks start pre-filled and follow updates until changed. Add custom blocks in either layer, drag or use ↑ ↓ to reorder, and move Persona, Profile, or custom blocks across layers.'))}</p>

        <section class="preset-layer" aria-labelledby="presetLayerSystemHeading">
            <div class="preset-layer-head">
                <div class="preset-layer-meta">
                    <span class="preset-layer-title" id="presetLayerSystemHeading">${escapeHtml(t('settings.presets.systemLayerTitle', {}, 'System layer'))}</span>
                    <span class="preset-layer-hint">${escapeHtml(t('settings.presets.systemLayerSubtitle', {}, 'Cached prefix sent ahead of messages · drag to reorder'))}</span>
                </div>
                <button type="button" class="preset-action preset-action-xs" id="presetAddSystemBtn" aria-label="${escapeHtml(t('settings.presets.addToSystemAria', {}, 'Add block to System layer'))}"${atCustomCap ? ' disabled' : ''}>${addBlockLabel}</button>
            </div>
            <div class="preset-blocks" id="presetSystemBlocks" data-drop-layer="system">
                ${systemOrder.map((id, i) => blockCardHTML(id, blocks.blocks[id], {
                    layer: 'system',
                    index: i,
                    count: systemOrder.length,
                    draggable: true,
                    crossLayer: isCustomId(id) || crossLayerIds.includes(id),
                })).join('')}
            </div>
        </section>

        <section class="preset-layer" aria-labelledby="presetLayerMessageHeading">
            <div class="preset-layer-head">
                <div class="preset-layer-meta">
                    <span class="preset-layer-title" id="presetLayerMessageHeading">${escapeHtml(t('settings.presets.messageLayerTitle', {}, 'Message layer'))}</span>
                    <span class="preset-layer-hint">${escapeHtml(t('settings.presets.messageLayerSubtitle', {}, 'Leading cached context, native chat turns, and volatile per-turn tail'))}</span>
                </div>
                <button type="button" class="preset-action preset-action-xs" id="presetAddMessageBtn" aria-label="${escapeHtml(t('settings.presets.addToMessageAria', {}, 'Add block to Message layer'))}"${atCustomCap ? ' disabled' : ''}>${addBlockLabel}</button>
            </div>
            <div class="preset-blocks" id="presetMessageCachedBlocks" data-drop-layer="message">
                ${messageCachedOrder.map((id, i) => blockCardHTML(id, blocks.blocks[id], {
                    layer: 'message',
                    placement: 'cached',
                    index: i,
                    count: messageCachedOrder.length,
                    draggable: true,
                    crossLayer: true,
                })).join('')}
                ${infoCardHTML(INFO_CARDS.workspace_kb)}
                ${infoCardHTML(INFO_CARDS.memory_index)}
                ${blockCardHTML('context_ack', blocks.blocks.context_ack, { layer: 'message', draggable: false })}
                ${infoCardHTML(INFO_CARDS.history)}
            </div>

            <div class="preset-cache-divider" role="separator">
                <span>${escapeHtml(t('settings.presets.cacheBoundary', {}, 'Cache boundary · volatile per-turn tail below'))}</span>
            </div>

            <div class="preset-blocks" id="presetMessageVolatileBlocks" data-drop-layer="tail">
                ${volatileCardsHTML}
            </div>
        </section>

        <div class="preset-editor-preview">
            <button type="button" class="preset-action" id="presetPreviewBtn">${escapeHtml(t('settings.presets.previewPresetBtn', {}, 'Preview this preset'))}</button>
            <div class="prompt-inspector" id="presetInspector"></div>
        </div>

        <details class="preset-macros">
            <summary>${escapeHtml(t('settings.presets.macrosHeading', {}, 'Macros you can use'))}</summary>
            <ul>
                ${presetDefaults.macros.map(m => {
                    const descKey = MACRO_DESC_KEYS[m.name];
                    const desc = descKey ? t(descKey, {}, m.description) : m.description;
                    return `
                    <li><code>{{${escapeHtml(m.name)}}}</code> — ${escapeHtml(desc)}</li>`;
                }).join('')}
            </ul>
            <p class="section-note">${escapeHtml(t('settings.presets.macrosUnknownNote', {}, 'An unknown macro is left as-is rather than blanked, so a typo shows up in the prompt instead of vanishing.'))}</p>
            <p class="section-note" id="presetMacrosTimingNote"></p>
        </details>`;

    const timingEl = elements.presetEditor.querySelector('#presetMacrosTimingNote');
    if (timingEl) {
        const makeCode = (codeText) => {
            const code = document.createElement('code');
            code.textContent = codeText;
            return code;
        };
        renderInlineTemplate(
            timingEl,
            t(
                'settings.presets.macrosTimingNote',
                {},
                '{time} changes every minute, so a block using it rewrites the system prompt on every send and nothing in the conversation can be cached. {date} is stable within a day. Prefer putting either in your message over the system prompt if you care about cost.',
            ),
            {
                time: () => makeCode('{{time}}'),
                date: () => makeCode('{{date}}'),
            },
        );
    }

    elements.presetEditor.querySelector('#presetEditorBack')
        .addEventListener('click', closePresetEditor);
    elements.presetEditor.querySelector('#presetExportBtn').addEventListener('click', () => {
        flushPresetSave(); // export what is on screen, not the last autosave
        exportPreset(editingPresetId);
    });
    elements.presetEditor.querySelector('#presetPreviewBtn').addEventListener('click', () => {
        // Flush first: previewing text still sitting in the debounce window
        // would show the PREVIOUS save and quietly mislead.
        flushPresetSave();
        renderPromptInspector(document.getElementById('presetInspector'), { presetId: editingPresetId });
    });
    elements.presetEditor.querySelector('#presetAddSystemBtn')
        ?.addEventListener('click', () => addCustomBlock('system'));
    elements.presetEditor.querySelector('#presetAddMessageBtn')
        ?.addEventListener('click', () => addCustomBlock('message'));
    wireEditorEvents();
    syncToggleAllButton();
}

/** Add a user-defined custom block to System or Message layer. */
async function addCustomBlock(layer) {
    const targetPresetId = editingPresetId;
    const initialBlocks = editingBlocks();
    if (!targetPresetId || !initialBlocks) return;
    const maxCustom = presetDefaults?.limits?.customBlocks || 16;
    const currentCustom = Object.keys(initialBlocks.blocks).filter(isCustomId).length;
    if (currentCustom >= maxCustom) {
        showToast(
            t('settings.presets.maxCustomBlocksToast', { max: formatLocaleNumber(maxCustom) }, `You can add up to ${maxCustom} custom blocks per preset.`),
            { type: 'warning' },
        );
        return;
    }
    const name = await promptName({
        title: layer === 'system'
            ? t('settings.presets.addBlockSystemTitle', {}, 'Add block to System layer')
            : t('settings.presets.addBlockMessageTitle', {}, 'Add block to Message layer'),
        label: t('settings.presets.blockNameLabel', {}, 'Block name'),
        placeholder: t('settings.presets.blockNamePlaceholder', {}, 'e.g., Style rules, Lore notes, Final reminder'),
        confirmLabel: t('settings.presets.addBlockConfirm', {}, 'Add block'),
    });
    if (!name || editingPresetId !== targetPresetId) return;
    const blocks = editingBlocks();
    if (!blocks) return;

    const cleanName = name.trim().slice(0, 80);
    if (!cleanName) return;
    const id = generateCustomBlockId(blocks.blocks, cleanName);
    blocks.blocks[id] = {
        custom: true,
        name: cleanName,
        layer,
        ...(layer === 'message' ? { placement: 'cached' } : {}),
        enabled: true,
        text: '',
    };
    if (layer === 'system') {
        blocks.order.push(id);
    } else {
        ensureMessageOrder(blocks).push(id);
    }
    expandedBlockIds.add(id);
    renderPresetEditor();
    const ta = document.getElementById(`presetText_${id}`);
    if (ta) ta.focus();
    queuePresetSave();
}

/** Remove a user-added custom block from the preset. */
async function removeCustomBlock(id) {
    const targetPresetId = editingPresetId;
    const initialBlocks = editingBlocks();
    const initialBlock = initialBlocks?.blocks?.[id];
    if (!targetPresetId || !initialBlocks || !initialBlock || !isCustomId(id)) return;
    const removedName = initialBlock.name;
    const hasText = typeof initialBlock.text === 'string' && initialBlock.text.trim().length > 0;
    if (hasText) {
        const ok = await confirmDialog({
            title: t('settings.presets.removeBlockTitle', { name: removedName }, `Remove "${removedName}"?`),
            body: t('settings.presets.removeBlockBody', {}, 'This custom block and its text will be removed from this preset.'),
            confirmLabel: t('settings.presets.removeBtn', {}, 'Remove'),
            danger: true,
        });
        if (!ok || editingPresetId !== targetPresetId) return;
    }
    const blocks = editingBlocks();
    if (!blocks || !blocks.blocks[id]) return;
    delete blocks.blocks[id];
    blocks.order = blocks.order.filter(x => x !== id);
    if (Array.isArray(blocks.messageOrder)) {
        blocks.messageOrder = blocks.messageOrder.filter(x => x !== id);
    }
    expandedBlockIds.delete(id);
    renderPresetEditor();
    queuePresetSave();
    showToast(t('settings.presets.removedToast', { name: removedName }, `Removed "${removedName}"`));
}

/** Role + cache metadata badges for each preset block id. */
function blockMetaTags(id, layer, placement = 'cached') {
    if (layer === 'system') {
        return {
            role: t('settings.presets.roleSystem', {}, 'System'),
            roleClass: 'role-system',
            cache: t('settings.presets.cacheCached', {}, 'Cached'),
            cacheClass: 'cache-cached',
        };
    }
    if (id === 'context_ack') {
        return {
            role: t('settings.presets.roleAssistant', {}, 'Assistant'),
            roleClass: 'role-assistant',
            cache: t('settings.presets.cacheCached', {}, 'Cached'),
            cacheClass: 'cache-cached',
        };
    }
    if (id === 'state' || placement === 'tail') {
        return {
            role: t('settings.presets.roleUser', {}, 'User'),
            roleClass: 'role-user',
            cache: t('settings.presets.cacheVolatile', {}, 'Volatile'),
            cacheClass: 'cache-volatile',
        };
    }
    return {
        role: t('settings.presets.roleUser', {}, 'User'),
        roleClass: 'role-user',
        cache: t('settings.presets.cacheCached', {}, 'Cached'),
        cacheClass: 'cache-cached',
    };
}

/** One preset block card (accessible custom disclosure + sibling action bar). */
function blockCardHTML(id, block, { layer = 'system', placement = 'cached', index = 0, count = 1, draggable = false, crossLayer = false } = {}) {
    block = block || { enabled: true, text: null };
    const isCustom = isCustomId(id);
    const info = isCustom
        ? {
            label: block.name || t('settings.presets.customBlockDefault', {}, 'Custom block'),
            description: layer === 'system'
                ? t('settings.presets.customDescSystem', {}, 'Custom block included in the System layer at this position. Supports macros like {{char}} and {{user}}.')
                : (placement === 'tail'
                    ? t('settings.presets.customDescTail', {}, 'Custom volatile block attached to your latest user message (below the cache boundary). Supports macros.')
                    : t('settings.presets.customDescCached', {}, 'Custom block included in the leading cached context ahead of Conversation history. Supports macros.')),
        }
        : getBlockInfo(id);
    const editable = isCustom || !info.positionOnly;
    const overridden = !isCustom && editable && isBlockOverridden(id, block);
    const currentText = editable ? effectiveBlockText(id, block) : '';
    const stateLabel = block.enabled === false
        ? t('settings.presets.badgeOff', {}, 'Off')
        : (isCustom
            ? t('settings.presets.badgeCustom', {}, 'Custom')
            : (overridden ? t('settings.presets.badgeEdited', {}, 'Edited') : t('settings.presets.badgeBuiltin', {}, 'Built-in')));
    const stateClass = block.enabled === false ? 'state-off' : ((isCustom || overridden) ? 'state-edited' : 'state-builtin');
    const tags = blockMetaTags(id, layer, placement);
    const isOpen = expandedBlockIds.has(id);
    const bodyId = `presetBlockBody_${id}`;
    const statePosition = block.position === 'after' ? 'after' : 'before';
    const showReorder = draggable && count > 1;
    const charLabel = t('settings.presets.shortChars', { count: formatLocaleNumber(currentText.length) }, `${currentText.length.toLocaleString()} ch`);
    const promptAria = t('settings.presets.promptTextAria', { label: info.label }, `${info.label} prompt text`);

    const bodyContent = isCustom
        ? `
            <div class="preset-block-subbar">
                <label class="preset-name-field">
                    <span>${escapeHtml(t('settings.presets.nameFieldLabel', {}, 'Name'))}</span>
                    <input type="text" class="preset-block-name-input" data-block-name
                           maxlength="80" value="${escapeHtml(block.name || '')}"
                           aria-label="${escapeHtml(t('settings.presets.customNameAria', {}, 'Custom block name'))}">
                </label>
                <button type="button" class="preset-action preset-action-xs danger-quiet" data-action="remove">${escapeHtml(t('settings.presets.removeBlockBtn', {}, 'Remove block'))}</button>
            </div>
            <textarea id="presetText_${escapeHtml(id)}" class="preset-block-text" data-block-text rows="5"
                      maxlength="${presetDefaults.limits.blockChars}"
                      placeholder="${escapeHtml(t('settings.presets.customBodyPlaceholder', {}, 'Write instructions or context for this block (macros like {{char}} and {{user}} work here)…'))}"
                      aria-label="${escapeHtml(promptAria)}">${escapeHtml(currentText)}</textarea>`
        : editable
            ? `
            <div class="preset-block-subbar">
                <span class="preset-block-sync" data-sync-note>${escapeHtml(overridden ? t('settings.presets.sourceCustomOverride', {}, 'Custom override for this preset') : t('settings.presets.sourceMatchesBuiltin', {}, 'Matches built-in text (follows updates)'))}</span>
                <button type="button" class="preset-action preset-action-xs" data-action="reset"${overridden ? '' : ' disabled'}>${escapeHtml(t('settings.presets.resetToBuiltin', {}, 'Reset to built-in'))}</button>
            </div>
            <textarea id="presetText_${escapeHtml(id)}" class="preset-block-text" data-block-text rows="6"
                      maxlength="${presetDefaults.limits.blockChars}"
                      aria-label="${escapeHtml(promptAria)}">${escapeHtml(currentText)}</textarea>
            <p class="preset-block-warn" data-warn hidden></p>`
            : id === 'capabilities'
                ? capabilitiesSublistHTML()
                : id === 'persona'
                    ? personaAnchorBodyHTML()
                    : id === 'state'
                        ? statePositionBodyHTML(statePosition)
                        : '';

    return `
    <div class="preset-block${block.enabled === false ? ' is-off' : ''}${isOpen ? ' is-open' : ''}"
         data-block-id="${escapeHtml(id)}" data-layer="${escapeHtml(layer)}" data-placement="${escapeHtml(placement)}"${draggable ? ' draggable="true"' : ''}>
        <div class="preset-block-head">
            ${draggable ? `<span class="preset-block-grip" aria-hidden="true" title="${escapeHtml(t('settings.presets.dragToReorder', {}, 'Drag to reorder'))}">⋮⋮</span>` : ''}
            <button type="button" class="preset-block-trigger" data-action="expand"
                    aria-expanded="${isOpen ? 'true' : 'false'}" aria-controls="${escapeHtml(bodyId)}">
                <span class="preset-block-chevron" aria-hidden="true"></span>
                <span class="preset-block-title" data-title>${escapeHtml(info.label)}</span>
                <span class="preset-pill-tag ${tags.roleClass}">${escapeHtml(tags.role)}</span>
                <span class="preset-pill-tag ${tags.cacheClass}">${escapeHtml(tags.cache)}</span>
                ${!info.locked ? `<span class="preset-pill-tag ${stateClass}" data-state>${escapeHtml(stateLabel)}</span>` : ''}
            </button>
            <div class="preset-block-actions">
                ${editable ? `<span class="preset-char-count" data-char-count>${escapeHtml(charLabel)}</span>` : ''}
                ${isCustom && layer === 'message' ? `
                    <div class="segmented preset-pos-seg" role="group" aria-label="${escapeHtml(t('settings.presets.placementAria', {}, 'Message layer placement'))}">
                        <button type="button" data-action="custom-placement" data-placement="cached" class="${placement === 'cached' ? 'active' : ''}" aria-pressed="${placement === 'cached'}" title="${escapeHtml(t('settings.presets.placementCachedTitle', {}, 'Leading cached prefix before history'))}">${escapeHtml(t('settings.presets.placementCachedLabel', {}, 'Cached'))}</button>
                        <button type="button" data-action="custom-placement" data-placement="tail" class="${placement === 'tail' ? 'active' : ''}" aria-pressed="${placement === 'tail'}" title="${escapeHtml(t('settings.presets.placementTailTitle', {}, 'Volatile tail with latest user message'))}">${escapeHtml(t('settings.presets.placementTailLabel', {}, 'Tail'))}</button>
                    </div>` : ''}
                ${crossLayer ? `
                    <button type="button" class="preset-action preset-action-xs" data-action="toggle-layer"
                            title="${escapeHtml(layer === 'system' ? t('settings.presets.moveToMessageTitle', {}, 'Move to Message layer (cached prefix)') : t('settings.presets.moveToSystemTitle', {}, 'Move to System layer'))}">
                        ${escapeHtml(layer === 'system' ? t('settings.presets.moveToMessageLabel', {}, '→ Message') : t('settings.presets.moveToSystemLabel', {}, '↑ System'))}
                    </button>` : ''}
                ${showReorder ? `
                    <button type="button" class="preset-action preset-action-icon" data-action="move-up" aria-label="${escapeHtml(t('settings.presets.moveBlockUpAria', { label: info.label }, `Move ${info.label} up`))}"${index === 0 ? ' disabled' : ''}>↑</button>
                    <button type="button" class="preset-action preset-action-icon" data-action="move-down" aria-label="${escapeHtml(t('settings.presets.moveBlockDownAria', { label: info.label }, `Move ${info.label} down`))}"${index === count - 1 ? ' disabled' : ''}>↓</button>` : ''}
                ${id === 'state' ? `
                    <div class="segmented preset-pos-seg" role="group" aria-label="${escapeHtml(t('settings.presets.statePosAria', {}, 'Current context placement'))}">
                        <button type="button" data-action="state-pos" data-position="before" class="${statePosition === 'before' ? 'active' : ''}" aria-pressed="${statePosition === 'before'}">${escapeHtml(t('settings.presets.statePosBefore', {}, 'Before'))}</button>
                        <button type="button" data-action="state-pos" data-position="after" class="${statePosition === 'after' ? 'active' : ''}" aria-pressed="${statePosition === 'after'}">${escapeHtml(t('settings.presets.statePosAfter', {}, 'After'))}</button>
                    </div>` : ''}
                ${info.locked
                    ? `<span class="preset-block-locked" title="${escapeHtml(info.lockedTitle || t('settings.presets.managedProtectedTitle', {}, "Managed by the server — can't be edited or turned off"))}">${escapeHtml(info.lockedLabel || t('settings.presets.badgeProtected', {}, 'Protected'))}</span>`
                    : `<input type="checkbox" role="switch" class="setting-switch preset-block-switch" data-action="toggle"
                              aria-label="${escapeHtml(t('settings.presets.enableBlockAria', { label: info.label }, `Enable ${info.label}`))}"${block.enabled === false ? '' : ' checked'}>`}
            </div>
        </div>
        <div class="preset-block-body" id="${escapeHtml(bodyId)}"${isOpen ? '' : ' hidden="until-found"'}>
            <p class="preset-block-desc">
                ${escapeHtml(info.description)}
                ${info.conditional ? `<em class="preset-block-cond">${escapeHtml(info.conditional)}</em>` : ''}
            </p>
            ${bodyContent}
        </div>
    </div>`;
}

/** Read-only informational data-slot card (Workspace KB, History, Latest message). */
function infoCardHTML(rawCard) {
    const card = getInfoCard(rawCard);
    const isOpen = expandedBlockIds.has(card.id);
    const bodyId = `presetInfoBody_${card.id}`;
    return `
    <div class="preset-block preset-block-info${isOpen ? ' is-open' : ''}" data-info-id="${escapeHtml(card.id)}">
        <div class="preset-block-head">
            <button type="button" class="preset-block-trigger" data-action="expand"
                    aria-expanded="${isOpen ? 'true' : 'false'}" aria-controls="${escapeHtml(bodyId)}">
                <span class="preset-block-chevron" aria-hidden="true"></span>
                <span class="preset-block-title">${escapeHtml(card.label)}</span>
                <span class="preset-pill-tag ${card.roleClass}">${escapeHtml(card.roleTag)}</span>
                <span class="preset-pill-tag ${card.cacheClass}">${escapeHtml(card.cacheTag)}</span>
            </button>
            <div class="preset-block-actions">
                <span class="preset-pill-tag state-data">${escapeHtml(t('settings.presets.badgeData', {}, 'Data'))}</span>
            </div>
        </div>
        <div class="preset-block-body" id="${escapeHtml(bodyId)}"${isOpen ? '' : ' hidden="until-found"'}>
            <p class="preset-block-desc">${escapeHtml(card.description)}</p>
            <p class="preset-block-cond">${escapeHtml(card.note)}</p>
        </div>
    </div>`;
}

/** Read-only list of server-managed sub-sections inside `<capabilities>`. */
function capabilitiesSublistHTML() {
    const sections = presetDefaults?.capabilitySections || [];
    if (!sections.length) return '';
    return `
        <div class="preset-cap-list">
            ${sections.map(s => {
                const keys = CAPABILITY_SECTION_KEYS[s.id];
                const title = keys ? t(keys.titleKey, {}, s.title) : s.title;
                const condition = keys ? t(keys.condKey, {}, s.condition) : s.condition;
                return `
                <div class="preset-cap-item">
                    <div class="preset-cap-head">
                        <span class="preset-cap-title">${escapeHtml(title)}</span>
                        <span class="preset-cap-cond">${escapeHtml(condition)}</span>
                    </div>
                    <pre class="preset-cap-preview">${escapeHtml(s.text)}</pre>
                </div>`;
            }).join('')}
        </div>`;
}

/** Read-only preview note for the auto-wrapped `<main_persona>` slot. */
function personaAnchorBodyHTML() {
    const active = getActivePersona();
    const name = active?.name ? `# Persona: ${active.name}` : '# Persona: {{char}}';
    const placeholder = t('settings.presets.personaActivePlaceholder', {}, '…active persona sections & traits…');
    return `<pre class="preset-cap-preview">${escapeHtml(`<main_persona>\n${name}\nThis is who you are.\n\n${placeholder}\n</main_persona>`)}</pre>`;
}

/** Contextual hint inside the expanded `Current context` (`state`) card. */
function statePositionBodyHTML(position) {
    const detail = position === 'after'
        ? t('settings.presets.block.statePosAfterNote', {}, 'Currently appended right after your latest message.')
        : t('settings.presets.block.statePosBeforeNote', {}, 'Currently prepended right before your latest message (recommended so your words stay last).');
    return `<p class="preset-block-cond">${escapeHtml(detail)}</p>`;
}

/** Open or close a single card and keep aria-expanded + Expand-all synced. */
function setCardExpanded(card, open) {
    const key = card.dataset.blockId || card.dataset.infoId;
    const trigger = card.querySelector('[data-action="expand"]');
    const body = card.querySelector('.preset-block-body');
    if (!trigger || !body) return;
    card.classList.toggle('is-open', open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
        body.removeAttribute('hidden');
        if (key) expandedBlockIds.add(key);
    } else {
        body.setAttribute('hidden', 'until-found');
        if (key) expandedBlockIds.delete(key);
    }
    syncToggleAllButton();
}

/** Mark Expand-all button expanded only when every card in the editor is open. */
function syncToggleAllButton() {
    const btn = document.getElementById('presetToggleAllBtn');
    if (!btn || !elements.presetEditor) return;
    const cards = [...elements.presetEditor.querySelectorAll('.preset-block')];
    const allOpen = cards.length > 0 && cards.every(c => c.classList.contains('is-open'));
    btn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
}

/** Wire the editor's controls. Re-run after every re-render. */
function wireEditorEvents() {
    const systemHost = document.getElementById('presetSystemBlocks');
    const messageHost = document.getElementById('presetMessageCachedBlocks');

    const toggleAllBtn = document.getElementById('presetToggleAllBtn');
    if (toggleAllBtn) {
        toggleAllBtn.addEventListener('click', () => {
            const expand = toggleAllBtn.getAttribute('aria-expanded') !== 'true';
            elements.presetEditor.querySelectorAll('.preset-block').forEach(card => {
                setCardExpanded(card, expand);
            });
        });
    }

    elements.presetEditor.querySelectorAll('.preset-block').forEach(card => {
        const id = card.dataset.blockId;

        const expandBtn = card.querySelector('[data-action="expand"]');
        if (expandBtn) {
            expandBtn.addEventListener('click', () => {
                setCardExpanded(card, !card.classList.contains('is-open'));
            });
        }

        // Native Find-in-Page reveals hidden="until-found" bodies automatically;
        // mirror that into aria-expanded, visual state, and expandedBlockIds.
        const body = card.querySelector('.preset-block-body');
        if (body) {
            body.addEventListener('beforematch', () => setCardExpanded(card, true));
        }

        // Only allow card dragging when the pointer starts on non-interactive
        // header space (such as the drag grip), never on buttons, switches, or
        // the expanded body/textarea so text selection and clicks aren't hijacked.
        if (card.draggable) {
            card.addEventListener('pointerdown', (e) => {
                if (e.target.closest('.preset-block-body, button, input, textarea, select')) {
                    card.draggable = false;
                }
            });
            const restoreDraggable = () => { card.draggable = true; };
            card.addEventListener('pointerup', restoreDraggable);
            card.addEventListener('pointercancel', restoreDraggable);
        }

        if (!id) return; // informational data card — expand/collapse only

        const nameInput = card.querySelector('[data-block-name]');
        if (nameInput) {
            nameInput.addEventListener('input', () => {
                const blocks = editingBlocks();
                if (!blocks || !blocks.blocks[id]) return;
                const clean = nameInput.value.trim().slice(0, 80);
                blocks.blocks[id].name = clean || t('settings.presets.customBlockDefault', {}, 'Custom block');
                const titleEl = card.querySelector('[data-title]');
                if (titleEl) titleEl.textContent = blocks.blocks[id].name;
                queuePresetSave();
            });
            nameInput.addEventListener('blur', () => {
                const blocks = editingBlocks();
                if (!blocks || !blocks.blocks[id]) return;
                if (nameInput.value.trim() === '') {
                    nameInput.value = blocks.blocks[id].name;
                }
            });
        }

        const textarea = card.querySelector('[data-block-text]');
        if (textarea) {
            textarea.addEventListener('input', () => {
                const blocks = editingBlocks();
                if (!blocks || !blocks.blocks[id]) return;
                const val = textarea.value;
                if (isCustomId(id)) {
                    blocks.blocks[id].text = val;
                } else {
                    // Matching built-in text verbatim stores null so the block
                    // continues following future built-in updates (Decision D2).
                    blocks.blocks[id].text = val === builtInText(id) ? null : val;
                }
                refreshBlockChrome(card, id);
                queuePresetSave();
            });
        }

        const removeBtn = card.querySelector('[data-action="remove"]');
        if (removeBtn) removeBtn.addEventListener('click', () => removeCustomBlock(id));

        const toggle = card.querySelector('[data-action="toggle"]');
        if (toggle) toggle.addEventListener('change', (e) => {
            const blocks = editingBlocks();
            if (!blocks) return;
            blocks.blocks[id].enabled = e.target.checked;
            card.classList.toggle('is-off', !e.target.checked);
            refreshBlockChrome(card, id);
            queuePresetSave();
        });

        const reset = card.querySelector('[data-action="reset"]');
        if (reset) reset.addEventListener('click', () => {
            const blocks = editingBlocks();
            if (!blocks) return;
            const builtIn = builtInText(id);
            blocks.blocks[id].text = null;
            if (textarea) textarea.value = builtIn;
            refreshBlockChrome(card, id);
            queuePresetSave();
        });

        const toggleLayerBtn = card.querySelector('[data-action="toggle-layer"]');
        if (toggleLayerBtn) {
            toggleLayerBtn.addEventListener('click', () => {
                const targetLayer = card.dataset.layer === 'system' ? 'message' : 'system';
                moveBlockLayer(id, targetLayer);
            });
        }

        card.querySelectorAll('[data-action="custom-placement"]').forEach(btn => {
            btn.addEventListener('click', () => {
                const blocks = editingBlocks();
                if (!blocks || !blocks.blocks[id]) return;
                const placement = btn.dataset.placement === 'tail' ? 'tail' : 'cached';
                if (blocks.blocks[id].placement === placement) return;
                blocks.blocks[id].placement = placement;
                renderPresetEditor();
                restoreEditorFocus(`.preset-block[data-block-id="${CSS.escape(id)}"] [data-action="custom-placement"][data-placement="${placement}"]`);
                queuePresetSave();
            });
        });

        const up = card.querySelector('[data-action="move-up"]');
        const down = card.querySelector('[data-action="move-down"]');
        if (up) up.addEventListener('click', () => moveBlock(id, -1, card.dataset.layer, card.dataset.placement, 'move-up'));
        if (down) down.addEventListener('click', () => moveBlock(id, 1, card.dataset.layer, card.dataset.placement, 'move-down'));

        card.querySelectorAll('[data-action="state-pos"]').forEach(btn => {
            btn.addEventListener('click', () => {
                const blocks = editingBlocks();
                if (!blocks) return;
                const pos = btn.dataset.position === 'after' ? 'after' : 'before';
                if (blocks.blocks.state.position === pos) return;
                blocks.blocks.state.position = pos;
                renderPresetEditor();
                restoreEditorFocus(`.preset-block[data-block-id="state"] [data-action="state-pos"][data-position="${pos}"]`);
                queuePresetSave();
            });
        });
    });

    if (systemHost) wireBlockDragging(systemHost, messageHost);
}

/** Restore keyboard focus to a control after a full editor re-render. */
function restoreEditorFocus(selector, fallbackSelector) {
    if (!elements.presetEditor) return;
    let target = elements.presetEditor.querySelector(selector);
    if ((!target || target.disabled) && fallbackSelector) {
        target = elements.presetEditor.querySelector(fallbackSelector);
    }
    if (target && !target.disabled) target.focus();
}

/** Keep a card's state pill, char count, sync hint, and Reset button in step. */
function refreshBlockChrome(card, id) {
    const block = editingBlocks()?.blocks?.[id];
    if (!block) return;
    const isCustom = isCustomId(id);
    const info = BLOCK_INFO[id] || {};
    const editable = isCustom || !info.positionOnly;
    const overridden = !isCustom && editable && isBlockOverridden(id, block);
    const pill = card.querySelector('[data-state]');
    if (pill) {
        pill.textContent = block.enabled === false
            ? t('settings.presets.badgeOff', {}, 'Off')
            : (isCustom
                ? t('settings.presets.badgeCustom', {}, 'Custom')
                : (overridden ? t('settings.presets.badgeEdited', {}, 'Edited') : t('settings.presets.badgeBuiltin', {}, 'Built-in')));
        pill.classList.remove('state-off', 'state-edited', 'state-builtin');
        pill.classList.add(block.enabled === false ? 'state-off' : ((isCustom || overridden) ? 'state-edited' : 'state-builtin'));
    }
    const countEl = card.querySelector('[data-char-count]');
    if (countEl && editable) {
        const len = effectiveBlockText(id, block).length;
        countEl.textContent = t('settings.presets.shortChars', { count: formatLocaleNumber(len) }, `${len.toLocaleString()} ch`);
    }
    const syncNote = card.querySelector('[data-sync-note]');
    if (syncNote) {
        syncNote.textContent = overridden
            ? t('settings.presets.sourceCustomOverride', {}, 'Custom override for this preset')
            : t('settings.presets.sourceMatchesBuiltin', {}, 'Matches built-in text (follows updates)');
    }
    const reset = card.querySelector('[data-action="reset"]');
    if (reset) reset.disabled = !overridden;
}

/** Move a block within its current list (System, Message cached, or Message tail). */
function moveBlock(id, delta, layer, placement, focusAction) {
    const blocks = editingBlocks();
    if (!blocks) return;
    if (layer === 'system') {
        const order = blocks.order;
        const from = order.indexOf(id);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= order.length) return;
        order.splice(to, 0, order.splice(from, 1)[0]);
    } else {
        const msgOrder = ensureMessageOrder(blocks);
        const group = msgOrder.filter(x => {
            const b = blocks.blocks[x];
            if (!b || b.layer !== 'message') return false;
            return placement === 'tail' ? (isCustomId(x) && b.placement === 'tail') : (!isCustomId(x) || b.placement !== 'tail');
        });
        const gFrom = group.indexOf(id);
        const gTo = gFrom + delta;
        if (gFrom < 0 || gTo < 0 || gTo >= group.length) return;
        const swapWith = group[gTo];
        const iFrom = msgOrder.indexOf(id);
        const iTo = msgOrder.indexOf(swapWith);
        if (iFrom < 0 || iTo < 0) return;
        msgOrder[iFrom] = swapWith;
        msgOrder[iTo] = id;
    }
    renderPresetEditor();
    if (focusAction) {
        const escaped = CSS.escape(id);
        const altAction = focusAction === 'move-up' ? 'move-down' : 'move-up';
        restoreEditorFocus(
            `.preset-block[data-block-id="${escaped}"] [data-action="${focusAction}"]`,
            `.preset-block[data-block-id="${escaped}"] [data-action="${altAction}"]`
        );
    }
    queuePresetSave();
}

/** Move a cross-layer block (`persona`, `profile`, or custom) between System and Message layers. */
function moveBlockLayer(id, targetLayer, insertIndex = -1) {
    const blocks = editingBlocks();
    if (!blocks || !blocks.blocks[id]) return;
    blocks.blocks[id].layer = targetLayer;
    if (isCustomId(id)) {
        if (targetLayer === 'message') {
            blocks.blocks[id].placement = blocks.blocks[id].placement === 'tail' ? 'tail' : 'cached';
        } else {
            delete blocks.blocks[id].placement;
        }
    }
    blocks.order = blocks.order.filter(x => x !== id);
    blocks.messageOrder = ensureMessageOrder(blocks).filter(x => x !== id);
    if (targetLayer === 'system') {
        if (insertIndex >= 0 && insertIndex <= blocks.order.length) {
            blocks.order.splice(insertIndex, 0, id);
        } else {
            blocks.order.push(id);
        }
    } else {
        if (insertIndex >= 0 && insertIndex <= blocks.messageOrder.length) {
            blocks.messageOrder.splice(insertIndex, 0, id);
        } else {
            blocks.messageOrder.push(id);
        }
    }
    renderPresetEditor();
    restoreEditorFocus(`.preset-block[data-block-id="${CSS.escape(id)}"] [data-action="toggle-layer"]`);
    queuePresetSave();
}

/**
 * Native HTML5 drag to reorder within System Layer, within Message Layer
 * (cached group), and across System ⇄ Message for cross-layer & custom blocks.
 * Keyboard/touch users have ↑/↓ and → Message / ↑ System buttons covering the
 * exact same actions.
 */
function wireBlockDragging(systemHost, messageHost) {
    let draggingId = null;
    let draggingLayer = null;
    let snapshotOrder = null;
    let snapshotMsgOrder = null;
    let snapshotLayer = null;
    let snapshotPlacement = null;
    let dropped = false;
    let changed = false;

    const isCrossLayer = (id) => isCustomId(id) || (presetDefaults?.crossLayerBlockIds || ['persona', 'profile']).includes(id);

    const onDragStart = (e) => {
        const card = e.target.closest('.preset-block[draggable="true"]');
        if (!card || !card.dataset.blockId) return;
        const blocks = editingBlocks();
        if (!blocks) return;
        draggingId = card.dataset.blockId;
        draggingLayer = card.dataset.layer;
        snapshotOrder = [...blocks.order];
        snapshotMsgOrder = [...ensureMessageOrder(blocks)];
        snapshotLayer = blocks.blocks[draggingId]?.layer;
        snapshotPlacement = blocks.blocks[draggingId]?.placement;
        dropped = false;
        changed = false;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggingId);
    };

    const onDragEnd = () => {
        if (!draggingId) return;
        const id = draggingId;
        systemHost.classList.remove('is-drop-target');
        if (messageHost) messageHost.classList.remove('is-drop-target');
        if (volatileHost) volatileHost.classList.remove('is-drop-target');
        draggingId = null;
        draggingLayer = null;

        if (!dropped) {
            const blocks = editingBlocks();
            if (blocks && snapshotOrder) {
                blocks.order = snapshotOrder;
                if (snapshotMsgOrder) blocks.messageOrder = snapshotMsgOrder;
                if (blocks.blocks[id]) {
                    if (snapshotLayer !== undefined) blocks.blocks[id].layer = snapshotLayer;
                    if (snapshotPlacement !== undefined) blocks.blocks[id].placement = snapshotPlacement;
                    else if (isCustomId(id)) delete blocks.blocks[id].placement;
                }
            }
            snapshotOrder = null;
            snapshotMsgOrder = null;
            snapshotLayer = null;
            snapshotPlacement = null;
            renderPresetEditor();
            return;
        }

        snapshotOrder = null;
        snapshotMsgOrder = null;
        snapshotLayer = null;
        snapshotPlacement = null;
        if (changed) {
            renderPresetEditor();
            queuePresetSave();
        } else {
            elements.presetEditor.querySelectorAll('.preset-block.dragging')
                .forEach(el => el.classList.remove('dragging'));
        }
    };

    const volatileHost = document.getElementById('presetMessageVolatileBlocks');
    [systemHost, messageHost, volatileHost].filter(Boolean).forEach(host => {
        host.addEventListener('dragstart', onDragStart);
        host.addEventListener('dragend', onDragEnd);
    });

    systemHost.addEventListener('dragover', (e) => {
        if (!draggingId) return;
        if (draggingLayer !== 'system' && !isCrossLayer(draggingId)) return;
        e.preventDefault();
        systemHost.classList.add('is-drop-target');
        if (messageHost) messageHost.classList.remove('is-drop-target');
        if (volatileHost) volatileHost.classList.remove('is-drop-target');

        const blocks = editingBlocks();
        if (!blocks) return;
        const over = e.target.closest('#presetSystemBlocks > .preset-block[data-block-id]');

        if (draggingLayer !== 'system') {
            blocks.blocks[draggingId].layer = 'system';
            if (isCustomId(draggingId)) delete blocks.blocks[draggingId].placement;
            blocks.messageOrder = ensureMessageOrder(blocks).filter(x => x !== draggingId);
            blocks.order = blocks.order.filter(x => x !== draggingId);
            const targetIdx = over ? blocks.order.indexOf(over.dataset.blockId) : blocks.order.length;
            blocks.order.splice(targetIdx >= 0 ? targetIdx : blocks.order.length, 0, draggingId);
            const dragged = elements.presetEditor.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
            if (dragged) {
                dragged.dataset.layer = 'system';
                if (over) over.before(dragged);
                else systemHost.appendChild(dragged);
            }
            draggingLayer = 'system';
            changed = true;
            return;
        }

        if (!over || over.dataset.blockId === draggingId) return;
        const order = blocks.order;
        const from = order.indexOf(draggingId);
        const to = order.indexOf(over.dataset.blockId);
        if (from < 0 || to < 0) return;
        order.splice(to, 0, order.splice(from, 1)[0]);
        const dragged = systemHost.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
        if (dragged) {
            if (from < to) over.after(dragged);
            else over.before(dragged);
        }
        changed = true;
    });

    systemHost.addEventListener('dragleave', (e) => {
        if (!systemHost.contains(e.relatedTarget)) {
            systemHost.classList.remove('is-drop-target');
        }
    });

    systemHost.addEventListener('drop', (e) => {
        e.preventDefault();
        systemHost.classList.remove('is-drop-target');
        if (draggingId && (draggingLayer === 'system' || isCrossLayer(draggingId))) {
            dropped = true;
        }
    });

    if (messageHost) {
        messageHost.addEventListener('dragover', (e) => {
            if (!draggingId || !isCrossLayer(draggingId)) return;
            e.preventDefault();
            messageHost.classList.add('is-drop-target');
            systemHost.classList.remove('is-drop-target');
            if (volatileHost) volatileHost.classList.remove('is-drop-target');

            const blocks = editingBlocks();
            if (!blocks) return;
            const over = e.target.closest('#presetMessageCachedBlocks > .preset-block[draggable="true"]');
            const msgOrder = ensureMessageOrder(blocks);

            if (draggingLayer !== 'message' || (isCustomId(draggingId) && blocks.blocks[draggingId].placement === 'tail')) {
                blocks.blocks[draggingId].layer = 'message';
                if (isCustomId(draggingId)) blocks.blocks[draggingId].placement = 'cached';
                blocks.order = blocks.order.filter(x => x !== draggingId);
                blocks.messageOrder = msgOrder.filter(x => x !== draggingId);
                const targetIdx = over ? blocks.messageOrder.indexOf(over.dataset.blockId) : blocks.messageOrder.length;
                blocks.messageOrder.splice(targetIdx >= 0 ? targetIdx : blocks.messageOrder.length, 0, draggingId);
                const dragged = elements.presetEditor.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
                if (dragged) {
                    dragged.dataset.layer = 'message';
                    dragged.dataset.placement = 'cached';
                    const anchor = over || messageHost.querySelector('.preset-block-info');
                    if (anchor) anchor.before(dragged);
                    else messageHost.appendChild(dragged);
                }
                draggingLayer = 'message';
                changed = true;
                return;
            }

            if (!over || over.dataset.blockId === draggingId) return;
            const from = msgOrder.indexOf(draggingId);
            const to = msgOrder.indexOf(over.dataset.blockId);
            if (from < 0 || to < 0) return;
            msgOrder.splice(to, 0, msgOrder.splice(from, 1)[0]);
            const dragged = messageHost.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
            if (dragged) {
                if (from < to) over.after(dragged);
                else over.before(dragged);
            }
            changed = true;
        });
        messageHost.addEventListener('dragleave', (e) => {
            if (!messageHost.contains(e.relatedTarget)) {
                messageHost.classList.remove('is-drop-target');
            }
        });
        messageHost.addEventListener('drop', (e) => {
            e.preventDefault();
            messageHost.classList.remove('is-drop-target');
            if (draggingId && isCrossLayer(draggingId)) {
                dropped = true;
            }
        });
    }

    if (volatileHost) {
        volatileHost.addEventListener('dragover', (e) => {
            if (!draggingId || !isCustomId(draggingId)) return;
            e.preventDefault();
            volatileHost.classList.add('is-drop-target');
            systemHost.classList.remove('is-drop-target');
            if (messageHost) messageHost.classList.remove('is-drop-target');

            const blocks = editingBlocks();
            if (!blocks) return;
            const over = e.target.closest('#presetMessageVolatileBlocks > .preset-block[draggable="true"]');
            const msgOrder = ensureMessageOrder(blocks);

            if (draggingLayer !== 'message' || blocks.blocks[draggingId].placement !== 'tail') {
                blocks.blocks[draggingId].layer = 'message';
                blocks.blocks[draggingId].placement = 'tail';
                blocks.order = blocks.order.filter(x => x !== draggingId);
                blocks.messageOrder = msgOrder.filter(x => x !== draggingId);
                const targetIdx = over ? blocks.messageOrder.indexOf(over.dataset.blockId) : blocks.messageOrder.length;
                blocks.messageOrder.splice(targetIdx >= 0 ? targetIdx : blocks.messageOrder.length, 0, draggingId);
                const dragged = elements.presetEditor.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
                if (dragged) {
                    dragged.dataset.layer = 'message';
                    dragged.dataset.placement = 'tail';
                    if (over) over.before(dragged);
                    else if (blocks.blocks.state?.position === 'after') volatileHost.appendChild(dragged);
                    else {
                        const latest = volatileHost.querySelector('.preset-block-info');
                        if (latest) latest.before(dragged);
                        else volatileHost.appendChild(dragged);
                    }
                }
                draggingLayer = 'message';
                changed = true;
                return;
            }

            if (!over || over.dataset.blockId === draggingId) return;
            const from = msgOrder.indexOf(draggingId);
            const to = msgOrder.indexOf(over.dataset.blockId);
            if (from < 0 || to < 0) return;
            msgOrder.splice(to, 0, msgOrder.splice(from, 1)[0]);
            const dragged = volatileHost.querySelector(`.preset-block[data-block-id="${CSS.escape(draggingId)}"]`);
            if (dragged) {
                if (from < to) over.after(dragged);
                else over.before(dragged);
            }
            changed = true;
        });
        volatileHost.addEventListener('dragleave', (e) => {
            if (!volatileHost.contains(e.relatedTarget)) {
                volatileHost.classList.remove('is-drop-target');
            }
        });
        volatileHost.addEventListener('drop', (e) => {
            e.preventDefault();
            volatileHost.classList.remove('is-drop-target');
            if (draggingId && isCustomId(draggingId)) {
                dropped = true;
            }
        });
    }
}

// ===== Saving =====

/**
 * Debounced save, matching the rest of Settings (which auto-saves rather than
 * asking). Prompt text is typed in long runs, so the window is longer than the
 * settings tick — and every path that leaves the editor flushes it, so nothing
 * is lost to a fast exit.
 */
function queuePresetSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(savePreset, 800);
}

/** Write a pending edit immediately (leaving the editor, tab, or view). */
export function flushPresetSave() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    savePreset();
}

async function savePreset() {
    saveTimer = null;
    const preset = editingPreset();
    if (!preset) return;
    const id = preset.id;

    try {
        const updated = await trackSave(API.presets.update(id, { blocks: preset.blocks }));
        // Keep the local blocks object: replacing it wholesale would discard
        // keystrokes typed while the request was in flight.
        state.presets[id] = { ...updated, blocks: preset.blocks };
    } catch (err) {
        displayError(err, { action: t('errors.actions.savePreset', {}, 'save the preset') });
    }
}

// =============================================================================
// Per-chat + per-persona selection (AP-04)
// =============================================================================

/**
 * These mirror the server's resolvePromptPreset precedence exactly:
 *
 *   chat override → persona base → account default → built-in
 *
 * with PRESET_NONE stopping the walk at any level. The UI has to agree with what
 * a send will actually do — a picker that says "Roleplay" while the server
 * resolves something else is worse than no picker at all. The server stays the
 * authority; this is a read-only mirror of the same rule.
 */

/** The persona's base preset choice: an id, PRESET_NONE, or null to inherit. */
export function personaPresetBase(persona) {
    const id = persona?.modelConfig?.presetId;
    return typeof id === 'string' && id ? id : null;
}

/** The active chat's override, including one chosen before the chat existed. */
export function getChatPresetOverride() {
    const convo = getActiveConversation();
    const value = convo ? convo.presetId : state.pendingPresetId;
    return typeof value === 'string' && value ? value : null;
}

/**
 * The preset that WILL be used for the active chat.
 * @returns {{id: string|null, source: 'chat'|'persona'|'account'|'builtin'}}
 *   `id` null means the built-in layer; `source` is which level decided.
 */
export function effectivePreset() {
    const chat = getChatPresetOverride();
    if (chat === PRESET_NONE) return { id: null, source: 'chat' };
    if (chat) return { id: chat, source: 'chat' };

    const base = personaPresetBase(getActivePersona());
    if (base === PRESET_NONE) return { id: null, source: 'persona' };
    if (base) return { id: base, source: 'persona' };

    const account = state.settings.defaultPresetId || null;
    if (account) return { id: account, source: 'account' };
    return { id: null, source: 'builtin' };
}

/** Display name for a preset id (or the built-in layer). */
export function presetLabel(id) {
    const builtin = t('settings.presets.builtinName', {}, 'Built-in prompt');
    if (!id || id === PRESET_NONE) return builtin;
    const preset = state.presets[id];
    // A preset deleted elsewhere leaves a dangling id; the server falls back to
    // the built-in, so say that rather than showing a raw uuid.
    return preset ? preset.name : builtin;
}

// ===== Persona default =====

/** Fill the persona editor's preset select and reflect the persona's choice. */
export function syncPersonaPresetControl() {
    const select = elements.personaPresetSelect;
    if (!select) return;
    const current = personaPresetBase(getActivePersona());
    const accountLabel = presetLabel(state.settings.defaultPresetId || null);

    select.innerHTML = [
        `<option value="">${escapeHtml(t('settings.inspector.inheritOption', {}, 'Inherit'))}</option>`,
        `<option value="${PRESET_NONE}">${escapeHtml(t('settings.presets.builtinName', {}, 'Built-in prompt'))}</option>`,
        ...presetList().map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`),
    ].join('');
    const desc = document.getElementById('personaPresetDesc');
    if (desc) {
        desc.textContent = t(
            'persona.preset.inheritDescWithAccount',
            { account: accountLabel },
            `Uses your account default in Settings (${accountLabel}) when set to Inherit.`,
        );
    }
    select.value = current || '';
    // A preset deleted elsewhere leaves an id with no <option>; the select would
    // show blank, so fall back to the inherit row it now behaves as.
    if (select.value !== (current || '')) select.value = '';
}

/** Persona editor: set this persona's base preset (absent = inherit). */
export function setPersonaPresetBase(value) {
    const persona = getActivePersona();
    if (!persona) return;
    persona.modelConfig = { ...persona.modelConfig };
    if (value) persona.modelConfig.presetId = value;
    else delete persona.modelConfig.presetId;
    persona.updatedAt = Date.now();
    savePersonas();
}

// =============================================================================
// Prompt inspector (AP-05)
// =============================================================================

/**
 * Why a block was left out, in the user's terms. The server sends stable codes;
 * the sentences live here with the rest of the UI copy.
 *
 * This is the half of the inspector that earns its keep: "my scratchpad wording
 * isn't showing up" is answered by a line that says the pad is off for this
 * chat, not by staring at the assembled prompt looking for something absent.
 */
const EXCLUSION_REASONS = {
    disabled: { reasonKey: 'settings.inspector.exclusion.disabled', text: 'turned off in this preset' },
    'no-capabilities': { reasonKey: 'settings.inspector.exclusion.noCapabilities', text: 'no capabilities are active for this chat' },
    'no-persona-prompt': { reasonKey: 'settings.inspector.exclusion.noPersonaPrompt', text: 'the persona has no prompt text' },
    'no-profile': { reasonKey: 'settings.inspector.exclusion.noProfile', text: "you haven't written a profile yet" },
    'profile-off': { reasonKey: 'settings.inspector.exclusion.profileOff', text: 'this persona is set not to see your profile' },
    'memory-off': { reasonKey: 'settings.inspector.exclusion.memoryOff', text: 'memory is turned off for this chat' },
    'bare-chat': { reasonKey: 'settings.inspector.exclusion.bareChat', text: 'omitted on bare chats (no workspace, tools, scratchpad, or chat files)' },
    'no-session-state': { reasonKey: 'settings.inspector.exclusion.noSessionState', text: 'no session state was resolved for this request' },
    'no-context': { reasonKey: 'settings.inspector.exclusion.noContext', text: 'this chat has no leading context blocks' },
    empty: { reasonKey: 'settings.inspector.exclusion.empty', text: 'the text is empty' },
};

const SOURCE_LABELS = {
    'built-in': { labelKey: 'settings.inspector.source.builtin', text: 'Built-in' },
    preset: { labelKey: 'settings.inspector.source.preset', text: 'Preset' },
    persona: { labelKey: 'settings.inspector.source.persona', text: 'Persona' },
    generated: { labelKey: 'settings.inspector.source.generated', text: 'Generated' },
};

/**
 * Render the assembled-prompt inspector into `host`.
 *
 * Runs the REAL assembly through /api/chat/preview — the same endpoint and the
 * same code path a send uses — rather than composing anything client-side. The
 * point of the inspector is to show what will actually happen, so re-deriving
 * it here would defeat it.
 *
 * @param {HTMLElement} host
 * @param {Object} [options]
 * @param {string} [options.presetId] - preview THIS preset (the editor's
 *   "Preview" button) instead of whatever the active chat resolves to
 */
export async function renderPromptInspector(host, { presetId } = {}) {
    if (!host) return;
    host.innerHTML = `<p class="section-note">${escapeHtml(t('settings.inspector.assembling', {}, 'Assembling…'))}</p>`;

    // The inspector is reachable without ever opening the preset editor, which
    // is the only other thing that loads this — and it needs `messageBlockIds`
    // below to tell the two prompt layers apart.
    if (!presetDefaults) {
        try {
            presetDefaults = await API.presets.defaults();
        } catch (err) {
            host.innerHTML = `<p class="section-note">${escapeHtml(t('settings.inspector.failedError', {}, "Couldn't assemble the prompt."))}</p>`;
            displayError(err, { action: t('errors.actions.loadBuiltinPrompt', {}, 'load built-in prompt text') });
            return;
        }
    }

    const makeStrong = (text) => {
        const s = document.createElement('strong');
        s.textContent = text;
        return s;
    };

    const cfg = getActiveModelConfig();
    if (!hasActiveModel(cfg)) {
        const p = document.createElement('p');
        p.className = 'setting-desc';
        p.style.paddingTop = '12px';
        renderInlineTemplate(
            p,
            t('settings.inspector.pickModel', {}, 'Pick a model in {models} to preview the assembled prompt.'),
            { models: () => makeStrong(t('nav.models', {}, 'Models')) },
        );
        host.replaceChildren(p);
        return;
    }
    let result;
    try {
        result = await API.chat.preview({
            provider: cfg.provider,
            model: cfg.model,
            // One representative user turn: the assembly prepends per-turn blocks
            // to the LAST user message, so an empty thread would under-report.
            messages: [{ role: 'user', content: '…' }],
            // Assembled, exactly as the send path builds it (PS-01).
            systemPrompt: getActivePersona() ? assemblePersonaPrompt(getActivePersona()) : '',
            personaName: getActivePersona()?.name || '',
            expressionNames: Object.keys(getActivePersona()?.expressions || {}),
            conversationId: state.activeConversationId || undefined,
            ...(presetId ? { presetId } : {}),
        });
    } catch (err) {
        host.innerHTML = `<p class="section-note">${escapeHtml(t('settings.inspector.failedError', {}, "Couldn't assemble the prompt."))}</p>`;
        displayError(err, { action: t('errors.actions.previewPrompt', {}, 'preview prompt') });
        return;
    }

    const blocks = Array.isArray(result.promptBlocks) ? result.promptBlocks : [];
    const messageIds = presetDefaults.messageBlockIds;
    const included = blocks.filter(b => b.included);
    const excluded = blocks.filter(b => !b.included);
    // Split by layer. Use each block's reported `layer` (supporting cross-layer
    // blocks like `profile` that a preset can move to System), falling back to
    // messageIds for older payloads.
    const isMessageBlock = (b) => b.layer === 'message' || (!b.layer && messageIds.includes(b.id));
    const systemBlocks = included.filter(b => !isMessageBlock(b));
    const messageBlocks = included.filter(isMessageBlock);
    const total = systemBlocks.reduce((n, b) => n + b.chars, 0);

    const blockHTML = (b) => {
        const srcMeta = SOURCE_LABELS[b.source];
        const srcLabel = srcMeta ? t(srcMeta.labelKey, {}, srcMeta.text) : b.source;
        return `
            <details class="inspector-block">
                <summary>
                    <span class="inspector-block-name">${escapeHtml(blockLabel(b))}</span>
                    <span class="inspector-source source-${escapeHtml(b.source)}">${escapeHtml(srcLabel)}</span>
                    <span class="inspector-chars">${escapeHtml(formatLocaleNumber(b.chars))}</span>
                </summary>
                <pre class="inspector-text">${escapeHtml(b.text || '')}</pre>
            </details>`;
    };

    host.innerHTML = `
        <p class="section-note">${escapeHtml(describeInspectorContext(presetId))}</p>
        <div class="inspector-summary">
            <span data-inspector-blocks></span>
            <span data-inspector-chars></span>
            <span>${escapeHtml(result.presetApplied ? t('settings.inspector.presetApplied', {}, 'Preset applied') : t('settings.presets.builtinName', {}, 'Built-in prompt'))}</span>
        </div>
        ${systemBlocks.map(blockHTML).join('')}
        ${messageBlocks.length === 0 ? '' : `
            <p class="preset-group-label">${escapeHtml(t('settings.inspector.sentWithMessage', {}, 'Sent with your message, not in the system prompt'))}</p>
            ${messageBlocks.map(blockHTML).join('')}`}
        ${excluded.length === 0 ? '' : `
            <p class="preset-group-label">${escapeHtml(t('settings.inspector.notSent', {}, 'Not sent this time'))}</p>
            <ul class="inspector-excluded">
                ${excluded.map(b => {
                    const reasonMeta = EXCLUSION_REASONS[b.reason];
                    const reasonText = reasonMeta ? t(reasonMeta.reasonKey, {}, reasonMeta.text) : b.reason;
                    return `
                    <li><strong>${escapeHtml(blockLabel(b))}</strong> — ${escapeHtml(reasonText)}</li>`;
                }).join('')}
            </ul>`}`;

    const blocksSpan = host.querySelector('[data-inspector-blocks]');
    if (blocksSpan) {
        renderInlineTemplate(
            blocksSpan,
            tp('settings.inspector.blockCount', systemBlocks.length, { count: '{n}' }, { one: '{count} block', other: '{count} blocks' }),
            { n: () => makeStrong(formatLocaleNumber(systemBlocks.length)) },
        );
    }
    const charsSpan = host.querySelector('[data-inspector-chars]');
    if (charsSpan) {
        renderInlineTemplate(
            charsSpan,
            tp('settings.inspector.charCount', total, { count: '{n}' }, { one: '{count} character', other: '{count} characters' }),
            { n: () => makeStrong(formatLocaleNumber(total)) },
        );
    }
}

/** Human label for a block provenance entry or id. */
function blockLabel(blockOrId) {
    if (blockOrId && typeof blockOrId === 'object') {
        if (blockOrId.name) return blockOrId.name;
        return getBlockInfo(blockOrId.id).label;
    }
    return getBlockInfo(blockOrId).label;
}

/** One line naming what this preview was assembled against. */
function describeInspectorContext(presetId) {
    const convo = getActiveConversation();
    const persona = getActivePersona();
    const where = convo
        ? t(
            'settings.inspector.contextOpenChat',
            { title: convo.title || t('common.untitled', {}, 'Untitled') },
            `the open chat "${convo.title || 'Untitled'}"`,
        )
        : t('settings.inspector.contextNoOpenChat', {}, 'no open chat (so no persona override applies)');
    const summary = presetId
        ? t('settings.inspector.previewingPreset', { name: presetLabel(presetId) }, `Previewing "${presetLabel(presetId)}"`)
        : t('settings.inspector.previewingFor', { where }, `Previewing the prompt for ${where}`);
    return convo && persona
        ? t('settings.inspector.subtitleWithPersona', { summary, persona: persona.name }, `${summary}, persona "${persona.name}". This is the real assembly, not an approximation.`)
        : t('settings.inspector.subtitle', { summary }, `${summary}. This is the real assembly, not an approximation.`);
}

// =============================================================================
// Export / import (AP-06)
// =============================================================================

// Mirrors the persona bundle's envelope (js/views/personas.js) so `carte.<Name>.solier`
// and `folio.<Name>.solier` share one `.solier` family. `kind` tells them apart —
// importing a persona carte here fails with a clear sentence, not a stack trace.
const PRESET_FORMAT = 'solier.bundle';
const PRESET_VERSION = 1;

/**
 * Download a preset as a `folio.<Name>.solier` file.
 *
 * Only the name and blocks travel. Not the id (the importer mints its own), not
 * whether it was your default (that is the importer's choice, not the
 * exporter's), and no user content beyond the prompt text you wrote.
 * @param {string} presetId
 */
export function exportPreset(presetId) {
    const preset = state.presets[presetId];
    if (!preset) return;

    const bundle = {
        format: PRESET_FORMAT,
        version: PRESET_VERSION,
        kind: 'preset',
        exportedAt: Date.now(),
        preset: {
            name: preset.name || t('common.untitled', {}, 'Untitled'),
            blocks: preset.blocks,
        },
    };

    const json = JSON.stringify(bundle, null, 2);
    const slug = (preset.name || 'preset').trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'preset';
    const filename = `folio.${slug}.solier`;
    downloadBlob(new Blob([json], { type: 'application/json' }), filename);
    showToast(t('settings.presets.exportedToast', { filename }, `Exported ${filename}`), { type: 'success' });
}

/** Open a file picker and import the chosen `.solier` preset folio. */
export function promptPresetImport() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.solier,.json,application/json';
    input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        if (file) importPresetFromFile(file);
    });
    input.click();
}

/**
 * Read a `folio.<Name>.solier` file and create a preset from it.
 *
 * Parsed here only to fail fast with a readable message — the file is untrusted,
 * so the SERVER does the real validation (same validateBlocks the editor writes
 * through). Anything malformed inside `blocks` is either rejected there or
 * normalised away, so a hand-edited file can't smuggle in a block that the
 * composer would then have to cope with.
 * @param {File} file
 */
export async function importPresetFromFile(file) {
    let bundle;
    try {
        bundle = JSON.parse(await file.text());
    } catch {
        showToast(
            t('settings.presets.importUnreadable', { brand: CONFIG.brand }, `That file isn't a readable ${CONFIG.brand} preset.`),
            { type: 'warning' },
        );
        return;
    }
    if (!bundle || bundle.format !== PRESET_FORMAT || bundle.kind !== 'preset' || !bundle.preset) {
        showToast(
            bundle && bundle.format === PRESET_FORMAT && bundle.kind === 'persona'
                ? t('settings.presets.importWrongKindPersona', {}, "That's a persona bundle — import it from the Personas section.")
                : t('settings.presets.importNotPreset', { brand: CONFIG.brand }, `That file isn't a ${CONFIG.brand} preset.`),
            { type: 'warning' },
        );
        return;
    }

    try {
        const preset = await API.presets.create({
            name: uniquePresetName(bundle.preset.name || t('settings.presets.importedDefaultName', {}, 'Imported preset')),
            blocks: bundle.preset.blocks,
        });
        state.presets[preset.id] = preset;
        renderPresetList();
        refreshPresetDependentUi();
        showToast(t('settings.presets.importedToast', { name: preset.name }, `Imported "${preset.name}"`), { type: 'success' });
    } catch (err) {
        console.error('Failed to import preset:', err);
        displayError(err, { action: t('errors.actions.importPreset', {}, 'import preset') });
    }
}

/**
 * A name that doesn't collide with an existing preset. Importing the same file
 * twice is a normal thing to do (a tweak, a shared file re-downloaded), and two
 * rows with identical names would be indistinguishable in every picker.
 */
function uniquePresetName(name) {
    const taken = new Set(Object.values(state.presets).map(p => p.name));
    if (!taken.has(name)) return name;
    for (let n = 2; n < 100; n++) {
        const candidate = `${name} (${n})`;
        if (!taken.has(candidate)) return candidate;
    }
    return `${name} (${Date.now()})`;
}

/**
 * Refresh translated copy inside the Settings view when the locale changes.
 * Avoids re-rendering the preset editor while focus is inside an input/textarea.
 */
export function refreshSettingsLocale() {
    document.querySelectorAll('#settingsView .settings-tab[data-i18n]').forEach(btn => {
        const tab = SETTINGS_TABS.find(item => item.id === btn.dataset.tab);
        if (tab) btn.textContent = t(tab.labelKey, {}, tab.label);
    });
    if (activeTab === 'advanced' || presetsLoaded) {
        renderPresetList();
    }
    if (editingPresetId && elements.presetEditor && !elements.presetEditor.hidden && presetDefaults) {
        const activeEl = document.activeElement;
        const typingInEditor = elements.presetEditor.contains(activeEl)
            && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
        if (!typingInEditor) {
            renderPresetEditor();
        }
    }
    syncPersonaPresetControl();
}
