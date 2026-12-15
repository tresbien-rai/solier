/**
 * Profile view (UP-02, docs/design/PROFILE_DESIGN.md tier 1)
 *
 * Who the USER is, in their own words — the counterpart to the persona editor.
 * A persona describes the character the model plays; this describes the person
 * it is playing to. That framing is deliberate and is why this sits beside
 * Personas in the rail rather than inside Settings: Settings is configuration,
 * and none of this is configuration.
 *
 * WHY THIS VIEW BUILDS ITS DOM ONCE AND THEN MUTATES IT
 *
 * Every other list view re-renders wholesale on change, which is fine for rows
 * you click. It is NOT fine here: this page is mostly textareas, and
 * re-rendering one while it has focus destroys the caret mid-word. So:
 *
 *   - `renderProfileView()` builds the page only when it has to (first visit,
 *     or when the underlying profile was replaced).
 *   - Typing mutates `state.profile` in place and schedules a save. No re-render.
 *   - Structural edits (add / delete / move a section) mutate BOTH the model and
 *     the DOM directly, then restore focus deliberately.
 *
 * Nothing here reaches the model yet — UP-03 adds the `profile` system block.
 * This slice ships a page you can fill in before it has anywhere to go.
 */

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { showToast } from '../components/toast.js';
import { confirmDialog } from '../components/dialogs.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { escapeHtml } from '../util/format.js';
import { t, tp, formatLocaleNumber, getLocale, SUPPORTED_LOCALES } from '../i18n.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';
import { mobileMenuButtonHTML } from '../shell.js';
import { getUserAvatarUrl, syncUserProfileAvatarUI } from '../avatar.js';

/**
 * Server limits + suggested sections, fetched once and cached.
 * Falls back to conservative numbers if the probe fails, so the editor still
 * works (and still guards) when offline — the server re-checks everything
 * anyway, so a stale client limit can never corrupt a profile.
 */
let meta = null;
const FALLBACK_DETAIL_FIELDS = [
    { id: 'fullName', label: 'Full name', width: 'half', type: 'text', placeholder: 'e.g., Jordan Taylor' },
    { id: 'pronouns', label: 'Pronouns', width: 'half', type: 'text', placeholder: 'e.g., she/her, he/him, they/them' },
    { id: 'age', label: 'Age', width: 'half', type: 'text', placeholder: 'e.g., 28, early 30s' },
    { id: 'role', label: 'Role / Occupation', width: 'half', type: 'text', placeholder: 'e.g., Product designer, grad student' },
    { id: 'location', label: 'Location', width: 'half', type: 'text', placeholder: 'e.g., Vancouver, BC or Tokyo' },
    { id: 'timezone', label: 'Time zone', width: 'half', type: 'timezone', placeholder: 'Not set' },
    { id: 'language', label: 'Language & culture', width: 'full', type: 'text', placeholder: 'e.g., English & Korean; metric units' },
    { id: 'notes', label: 'Quick notes', width: 'full', type: 'textarea', rows: 3, isNotes: true, placeholder: 'Communication style, accessibility, or quick reminders…' },
];

const DETAIL_FIELD_KEYS = {
    fullName: { labelKey: 'profile.details.fullNameLabel', placeholderKey: 'profile.details.fullNamePlaceholder' },
    pronouns: { labelKey: 'profile.details.pronounsLabel', placeholderKey: 'profile.details.pronounsPlaceholder' },
    age:      { labelKey: 'profile.details.ageLabel',      placeholderKey: 'profile.details.agePlaceholder' },
    role:     { labelKey: 'profile.details.roleLabel',     placeholderKey: 'profile.details.rolePlaceholder' },
    location: { labelKey: 'profile.details.locationLabel', placeholderKey: 'profile.details.locationPlaceholder' },
    timezone: { labelKey: 'profile.details.timezoneLabel', placeholderKey: 'profile.details.timezonePlaceholder' },
    language: { labelKey: 'profile.details.languageLabel', placeholderKey: 'profile.details.languagePlaceholder' },
    notes:    { labelKey: 'profile.details.notesLabel',    placeholderKey: 'profile.details.notesPlaceholder' },
};

const TZ_REGION_KEYS = {
    America: 'profile.tzRegion.america',
    Europe: 'profile.tzRegion.europe',
    Asia: 'profile.tzRegion.asia',
    Pacific: 'profile.tzRegion.pacific',
    Australia: 'profile.tzRegion.australia',
    Africa: 'profile.tzRegion.africa',
    Atlantic: 'profile.tzRegion.atlantic',
    Indian: 'profile.tzRegion.indian',
    Arctic: 'profile.tzRegion.arctic',
    Antarctica: 'profile.tzRegion.antarctica',
    UTC: 'profile.tzRegion.utc',
    Other: 'profile.tzRegion.other',
};

const SUGGESTED_SECTION_KEYS = [
    { titleKey: 'profile.suggestedSections.aboutTitle', placeholderKey: 'profile.suggestedSections.aboutPlaceholder' },
    { titleKey: 'profile.suggestedSections.workingOnTitle', placeholderKey: 'profile.suggestedSections.workingOnPlaceholder' },
    { titleKey: 'profile.suggestedSections.careAboutTitle', placeholderKey: 'profile.suggestedSections.careAboutPlaceholder' },
];

const FALLBACK_TIMEZONES = [
    'UTC',
    'America/Anchorage', 'America/Los_Angeles', 'America/Vancouver', 'America/Denver',
    'America/Phoenix', 'America/Chicago', 'America/Mexico_City', 'America/New_York',
    'America/Toronto', 'America/Halifax', 'America/Sao_Paulo', 'America/Argentina/Buenos_Aires',
    'Europe/London', 'Europe/Dublin', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid',
    'Europe/Rome', 'Europe/Amsterdam', 'Europe/Stockholm', 'Europe/Warsaw', 'Europe/Athens',
    'Europe/Helsinki', 'Europe/Istanbul',
    'Africa/Cairo', 'Africa/Johannesburg', 'Africa/Lagos', 'Africa/Nairobi',
    'Asia/Dubai', 'Asia/Kolkata', 'Asia/Bangkok', 'Asia/Singapore', 'Asia/Hong_Kong',
    'Asia/Shanghai', 'Asia/Taipei', 'Asia/Seoul', 'Asia/Tokyo', 'Asia/Manila', 'Asia/Jakarta',
    'Australia/Perth', 'Australia/Adelaide', 'Australia/Sydney', 'Australia/Brisbane',
    'Pacific/Auckland', 'Pacific/Honolulu',
];

const TZ_REGION_ORDER = [
    'America', 'Europe', 'Asia', 'Pacific', 'Australia', 'Africa', 'Atlantic', 'Indian', 'Arctic', 'Antarctica', 'UTC',
];

let cachedTimezones = null;

function getDeviceTimeZone() {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return typeof tz === 'string' && tz.trim() ? tz.trim() : '';
    } catch {
        return '';
    }
}

function getAllTimeZones() {
    if (cachedTimezones) return cachedTimezones;
    let zones = FALLBACK_TIMEZONES;
    try {
        if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
            const supported = Intl.supportedValuesOf('timeZone');
            if (Array.isArray(supported) && supported.length > 0) {
                zones = supported.includes('UTC') ? supported : ['UTC', ...supported];
            }
        }
    } catch {
        // Use fallback list
    }
    const now = new Date();
    cachedTimezones = zones.map((tz) => {
        let offset = '';
        try {
            const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: tz,
                timeZoneName: 'shortOffset',
            }).formatToParts(now);
            const raw = parts.find((p) => p.type === 'timeZoneName')?.value || '';
            offset = raw.replace(/^GMT/, 'UTC').replace('-', '−');
        } catch {
            offset = '';
        }
        const region = tz.includes('/') ? tz.split('/')[0] : 'UTC';
        const display = tz.replace(/_/g, ' ');
        return {
            id: tz,
            region,
            label: offset ? `${display} (${offset})` : display,
        };
    });
    return cachedTimezones;
}

function timezoneOptionsHTML(selectedValue) {
    const zones = getAllTimeZones();
    const groups = new Map();
    let hasSelected = !selectedValue;
    for (const z of zones) {
        if (z.id === selectedValue) hasSelected = true;
        const key = TZ_REGION_ORDER.includes(z.region) ? z.region : 'Other';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(z);
    }

    let html = `<option value=""${!selectedValue ? ' selected' : ''}>${escapeHtml(t('profile.tzNotSet', {}, 'Not set'))}</option>`;
    if (selectedValue && !hasSelected) {
        html += `<option value="${escapeHtml(selectedValue)}" selected>${escapeHtml(selectedValue.replace(/_/g, ' '))}</option>`;
    }

    const orderedKeys = [
        ...TZ_REGION_ORDER.filter((k) => groups.has(k)),
        ...[...groups.keys()].filter((k) => !TZ_REGION_ORDER.includes(k)),
    ];
    for (const region of orderedKeys) {
        const regionLabel = TZ_REGION_KEYS[region] ? t(TZ_REGION_KEYS[region], {}, region) : region;
        const opts = groups.get(region)
            .map((z) => `<option value="${escapeHtml(z.id)}"${z.id === selectedValue ? ' selected' : ''}>${escapeHtml(z.label)}</option>`)
            .join('');
        html += `<optgroup label="${escapeHtml(regionLabel)}">${opts}</optgroup>`;
    }
    return html;
}
const FALLBACK_META = {
    detailFields: FALLBACK_DETAIL_FIELDS,
    sections: [],
    limits: { preferredNameChars: 60, detailValueChars: 300, sections: 12, titleChars: 60, bodyChars: 4000, profileChars: 16000 },
};

const UP_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12V4M4.5 7.5L8 4l3.5 3.5"/></svg>';
const DN_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4v8M4.5 8.5L8 12l3.5-3.5"/></svg>';
const DEL_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const CHEV_SVG = '<svg class="profile-details-chev" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

/** Debounce handle for the profile PUT. Mirrors autoSaveSettings' 300ms. */
let saveTimeout = null;
/** Set when the DOM has been built for the current profile object. */
let built = false;
let builtLocale = null;
let wired = false;
/** Whether the "Preview as sent" box is expanded. */
let showPreview = false;

/** The id of whatever created a newly added section, so focus can land on it. */
let focusSectionId = null;

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function detailFields() {
    return (meta && Array.isArray(meta.detailFields) && meta.detailFields.length > 0)
        ? meta.detailFields
        : FALLBACK_DETAIL_FIELDS;
}

/** Characters that would actually reach the model (mirrors profileTextLength). */
function textLength(profile) {
    if (!profile) return 0;
    let total = (profile.preferredName || '').length;
    for (const val of Object.values(profile.localizedNames || {})) {
        if (typeof val === 'string') total += val.length;
    }
    const d = profile.details || {};
    for (const f of detailFields()) {
        const v = typeof d[f.id] === 'string' ? d[f.id].trim() : '';
        if (v) total += v.length;
    }
    for (const s of profile.sections || []) {
        if (s.enabled === false) continue;
        total += (s.title || '').length + (s.body || '').length;
    }
    return total;
}

function filledDetailsCount(profile) {
    const d = (profile && profile.details) || {};
    return detailFields().filter((f) => typeof d[f.id] === 'string' && d[f.id].trim().length > 0).length;
}

function filledLocalizedNames(profile) {
    const map = (profile && profile.localizedNames) || {};
    return SUPPORTED_LOCALES.filter((l) => typeof map[l.code] === 'string' && map[l.code].trim().length > 0);
}

/** Format `Name (also known as …)` matching server/src/utils/localizedNames.js. */
function formatUserPreviewName(profile) {
    const accountName = (state.user && state.user.displayName) || '';
    const base = (profile?.preferredName || '').trim() || accountName.trim();
    const map = (profile && profile.localizedNames) || {};
    const seen = new Set();
    if (base) seen.add(base.toLowerCase());
    const aliases = [];
    for (const loc of SUPPORTED_LOCALES) {
        const raw = typeof map[loc.code] === 'string' ? map[loc.code].trim() : '';
        if (!raw) continue;
        const key = raw.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(raw);
    }
    if (aliases.length === 0) return base || 'User';
    if (!base) return aliases.join(' / ');
    return `${base} (also known as ${aliases.join(' / ')})`;
}

/** Compose the exact `<user_profile>` preview string matching server/src/prompts/profile.js. */
function buildPreviewText(profile) {
    const name = formatUserPreviewName(profile);
    const d = (profile && profile.details) || {};
    const detailBullets = [];
    let notesText = '';
    for (const f of detailFields()) {
        const val = typeof d[f.id] === 'string' ? d[f.id].trim() : '';
        if (!val) continue;
        if (f.isNotes) notesText = val;
        else detailBullets.push(`- ${f.label}: ${val}`);
    }
    const parts = [];
    if (detailBullets.length > 0) parts.push(detailBullets.join('\n'));
    if (notesText) parts.push(notesText);
    for (const s of (profile?.sections || [])) {
        if (!s || s.enabled === false) continue;
        const title = (s.title || '').trim();
        const body = (s.body || '').trim();
        if (!title && !body) continue;
        parts.push(title ? `### ${title}\n${body}`.trim() : body);
    }
    if (!((profile?.preferredName || '').trim()) && filledLocalizedNames(profile).length === 0 && parts.length === 0) {
        return t(
            'profile.emptyPreview',
            {},
            '(Empty — nothing is sent to personas until you add a preferred name, basic detail, or enabled section.)',
        );
    }
    return ['<user_profile>', `# User: ${name}`, ...(parts.length ? ['', parts.join('\n\n')] : []), '</user_profile>'].join('\n');
}

/**
 * Load the profile and the server's limits, once.
 * Both are cheap and the view cannot render without them.
 */
async function ensureLoaded() {
    if (!meta) {
        try {
            meta = await API.profile.suggested();
        } catch (err) {
            console.warn('Profile suggestions unavailable; using fallbacks:', err);
            meta = FALLBACK_META;
        }
    }
    if (!state.profile) {
        state.profile = await API.profile.get();
        built = false;
    }
}

/**
 * Persist the profile (debounced).
 *
 * Sends the WHOLE document, because that is what the endpoint takes — sections
 * are reordered and deleted, which no field-level patch could express.
 */
function scheduleSave() {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = setTimeout(save, 300);
    syncStatus();
}

async function save() {
    if (!state.profile) return;
    // Release the debounce handle: it has already fired, and syncStatus reads
    // it as "a save is still pending". Left set, the status line sticks on
    // "Saving…" forever after the first successful save.
    saveTimeout = null;
    try {
        const saved = await trackSave(API.profile.update({
            preferredName: state.profile.preferredName || '',
            localizedNames: state.profile.localizedNames || {},
            details: state.profile.details || {},
            sections: (state.profile.sections || []).map((s) => ({
                id: s.id,
                title: s.title || '',
                body: s.body || '',
                enabled: s.enabled !== false,
            })),
        }));
        // Keep the server's view of ids/updatedAt without disturbing what the
        // user is typing: only the bookkeeping fields are copied back.
        state.profile.updatedAt = saved.updatedAt;
        state.profile.textLength = saved.textLength;
    } catch (err) {
        displayError(err, { action: t('errors.actions.saveProfile', {}, 'save your profile') });
    } finally {
        syncStatus();
    }
}

/**
 * Flush a pending save immediately.
 *
 * Called when the view is navigated away from: the 300ms debounce is longer
 * than it takes to click the rail, and losing the last sentence you typed
 * because you switched pages would be the worst bug this page could have.
 */
export function flushProfileSave() {
    if (!saveTimeout) return;
    clearTimeout(saveTimeout);
    saveTimeout = null;
    save();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * One section's markup.
 *
 * The section id appears twice on purpose: as `data-section-id` on the wrapper,
 * which is how event delegation finds the model object, and as the textarea's
 * own `id`, which is what setupTextareaResizers keys a dragged height on. Without
 * the second one a resized box would snap back every time the list re-renders —
 * which it does on every add, delete and reorder.
 */
function sectionMarkup(section, index, total, limits) {
    const enabled = section.enabled !== false;
    const sugg = meta.sections[index];
    const suggKeys = SUGGESTED_SECTION_KEYS[index];
    const placeholder = sugg
        ? (suggKeys ? t(suggKeys.placeholderKey, {}, sugg.placeholder) : sugg.placeholder)
        : t('profile.sectionDefaultPlaceholder', {}, 'Context, preferences, or background you want carried into your conversations…');
    const titlePlaceholder = escapeHtml(t('profile.sectionTitlePlaceholder', {}, 'Section title'));
    const titleAria = escapeHtml(t('profile.sectionTitleAria', {}, 'Section title'));
    const switchTitle = escapeHtml(enabled ? t('profile.sectionIncludedTitle', {}, 'Included in chats') : t('profile.sectionExcludedTitle', {}, 'Kept, not sent to personas'));
    const switchAria = escapeHtml(t('profile.sectionIncludeAria', {}, 'Include section in chats'));
    const moveUpTitle = escapeHtml(t('profile.moveUpTitle', {}, 'Move up'));
    const moveUpAria = escapeHtml(t('profile.moveUpAria', {}, 'Move section up'));
    const moveDownTitle = escapeHtml(t('profile.moveDownTitle', {}, 'Move down'));
    const moveDownAria = escapeHtml(t('profile.moveDownAria', {}, 'Move section down'));
    const deleteTitle = escapeHtml(t('profile.deleteSectionTitle', {}, 'Delete section'));
    const deleteAria = escapeHtml(t('profile.deleteSectionAria', {}, 'Delete section'));
    const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));
    return `
        <div class="profile-section${enabled ? '' : ' disabled'}" data-section-id="${escapeHtml(section.id)}">
            <div class="profile-section-head">
                <input type="text" class="profile-section-title" data-field="title"
                       maxlength="${limits.titleChars}" placeholder="${titlePlaceholder}"
                       value="${escapeHtml(section.title || '')}" aria-label="${titleAria}">
                <div class="profile-section-actions">
                    <input type="checkbox" role="switch" class="setting-switch" data-field="enabled"
                           ${enabled ? 'checked' : ''}
                           title="${switchTitle}"
                           aria-label="${switchAria}">
                    <span class="profile-actions-divider" aria-hidden="true"></span>
                    <button type="button" class="profile-section-btn" data-action="up" ${index === 0 ? 'disabled' : ''} title="${moveUpTitle}" aria-label="${moveUpAria}">${UP_SVG}</button>
                    <button type="button" class="profile-section-btn" data-action="down" ${index === total - 1 ? 'disabled' : ''} title="${moveDownTitle}" aria-label="${moveDownAria}">${DN_SVG}</button>
                    <button type="button" class="profile-section-btn danger" data-action="delete" title="${deleteTitle}" aria-label="${deleteAria}">${DEL_SVG}</button>
                </div>
            </div>
            <div class="profile-section-card-body">
                <div class="textarea-resizable">
                    <textarea id="profileSection_${escapeHtml(section.id)}"
                              class="profile-section-body" data-field="body" rows="4"
                              maxlength="${limits.bodyChars}"
                              placeholder="${escapeHtml(placeholder)}">${escapeHtml(section.body || '')}</textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
                </div>
            </div>
        </div>`;
}

function detailFieldsMarkup(profile, limits) {
    const d = (profile && profile.details) || {};
    const max = limits.detailValueChars || 300;
    const deviceTz = getDeviceTimeZone();
    const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));
    return detailFields().map((f) => {
        const val = typeof d[f.id] === 'string' ? d[f.id] : '';
        const cls = f.width === 'full' ? 'profile-detail-field full' : 'profile-detail-field';
        const keys = DETAIL_FIELD_KEYS[f.id];
        const label = keys ? t(keys.labelKey, {}, f.label) : f.label;
        const placeholder = keys ? t(keys.placeholderKey, {}, f.placeholder || '') : (f.placeholder || '');
        if (f.type === 'textarea') {
            return `<div class="${cls}">
                <label for="profileDetail_${escapeHtml(f.id)}">${escapeHtml(label)}</label>
                <div class="textarea-resizable">
                    <textarea id="profileDetail_${escapeHtml(f.id)}" data-detail-field="${escapeHtml(f.id)}"
                              rows="${f.rows || 2}" maxlength="${max}"
                              placeholder="${escapeHtml(placeholder)}">${escapeHtml(val)}</textarea>
                    <div class="textarea-resize-handle" aria-hidden="true" title="${dragTitle}"></div>
                </div>
            </div>`;
        }
        if (f.type === 'timezone') {
            const useDeviceTitle = deviceTz
                ? t('profile.useDeviceTzTitle', { tz: deviceTz }, `Set to this device's time zone (${deviceTz})`)
                : '';
            const useDeviceBtn = deviceTz
                ? `<button type="button" class="profile-detail-action" id="profileUseDeviceTz" title="${escapeHtml(useDeviceTitle)}">${escapeHtml(t('profile.useDeviceBtn', {}, 'Use device'))}</button>`
                : '';
            return `<div class="${cls}">
                <div class="profile-detail-label-row">
                    <label for="profileDetail_${escapeHtml(f.id)}">${escapeHtml(label)}</label>
                    ${useDeviceBtn}
                </div>
                <select id="profileDetail_${escapeHtml(f.id)}" name="${escapeHtml(f.id)}" class="profile-detail-select" data-detail-field="${escapeHtml(f.id)}">
                    ${timezoneOptionsHTML(val)}
                </select>
            </div>`;
        }
        return `<div class="${cls}">
            <label for="profileDetail_${escapeHtml(f.id)}">${escapeHtml(label)}</label>
            <input type="text" id="profileDetail_${escapeHtml(f.id)}" data-detail-field="${escapeHtml(f.id)}"
                   maxlength="${max}" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(val)}">
        </div>`;
    }).join('');
}

/** Build the whole page (UIP-13 Option A — Prompt Section Cards + Basic details). */
function build() {
    const limits = meta.limits;
    const profile = state.profile;
    if (!profile.details || typeof profile.details !== 'object') profile.details = {};
    if (!profile.localizedNames || typeof profile.localizedNames !== 'object') profile.localizedNames = {};
    const accountName = (state.user && state.user.displayName) || '';
    const filledCount = filledDetailsCount(profile);
    const localizedFilled = filledLocalizedNames(profile);
    const uiLoc = getLocale();
    const defaultLoc = uiLoc !== 'en' ? uiLoc : 'ko';
    const prefHelp = t('profile.preferredNameHelp', {}, 'What personas call you in chats.');
    const prefDesc = accountName
        ? `${prefHelp} ${t('profile.preferredNameAccountFallback', { name: accountName }, `Leave blank to use your account name (${accountName}).`)}`
        : prefHelp;
    const localizedBadgeLabel = localizedFilled.length > 0
        ? tp('profile.localizedNamesCount', localizedFilled.length, { count: formatLocaleNumber(localizedFilled.length) }, {
            one: '{count} language',
            other: '{count} languages',
        })
        : t('profile.optionalBadge', {}, 'Optional');
    const localizedOptions = SUPPORTED_LOCALES.map((loc) => {
        const has = typeof profile.localizedNames[loc.code] === 'string' && profile.localizedNames[loc.code].trim().length > 0;
        const label = has ? `${loc.autonym} •` : loc.autonym;
        return `<option value="${escapeHtml(loc.code)}"${loc.code === defaultLoc ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
    const badgeLabel = filledCount > 0
        ? t('profile.detailsFilledCount', { count: formatLocaleNumber(filledCount) }, `${filledCount} filled`)
        : t('profile.optionalBadge', {}, 'Optional');
    const zeroStatus = t(
        'profile.charTokensSummary',
        { chars: formatLocaleNumber(0), tokens: formatLocaleNumber(0) },
        '0 chars (~0 tokens)',
    );
    const limitsSummary = t(
        'profile.limitsSummary',
        { chars: formatLocaleNumber(limits.profileChars), sections: formatLocaleNumber(limits.sections) },
        `Limit: ${limits.profileChars.toLocaleString()} chars · Up to ${limits.sections} sections`,
    );

    elements.profileView.innerHTML = `
        <div class="profile-page">
            <div class="profile-header">
                <div class="section-head-left">
                    ${mobileMenuButtonHTML()}
                    <h1 class="section-title">${escapeHtml(t('profile.heading', {}, 'Profile'))}</h1>
                    <span class="profile-sync-pill">${escapeHtml(t('common.synced', {}, 'Synced'))}</span>
                </div>
                <div class="profile-status-pill" id="profileStatus" title="${escapeHtml(t('profile.sentStatusTitle', {}, 'Included in chats with personas that have profile access enabled'))}">
                    <span id="profileStatusText">${escapeHtml(zeroStatus)}</span>
                </div>
            </div>

            <div class="profile-group-head">
                <span class="profile-group-title">${escapeHtml(t('profile.identityHeading', {}, 'Identity'))}</span>
            </div>
            <div class="setting-card profile-identity-card">
                <div class="setting-row profile-avatar-row">
                    <div class="profile-avatar-preview" id="profileAvatarPreview"></div>
                    <div class="setting-copy">
                        <span class="setting-label">${escapeHtml(t('profile.avatar.heading', {}, 'Profile picture'))}</span>
                        <span class="setting-desc">${escapeHtml(t('profile.avatar.help', {}, 'PNG, JPG, GIF, or WebP up to 5 MB. Shown in the sidebar and beside your chat messages.'))}</span>
                    </div>
                    <div class="setting-control profile-avatar-actions">
                        <input type="file" id="profileAvatarInput" accept="image/jpeg,image/png,image/gif,image/webp" hidden>
                        <button type="button" class="btn btn-secondary btn-pill btn-sm" id="profileAvatarChooseBtn">
                            <span class="ui-btn-label">${escapeHtml(t('common.chooseImage', {}, 'Choose image'))}</span>
                        </button>
                        <button type="button" class="btn btn-danger-quiet btn-pill btn-sm" id="profileAvatarRemoveBtn" hidden>
                            <span class="ui-btn-label">${escapeHtml(t('common.removeImage', {}, 'Remove image'))}</span>
                        </button>
                    </div>
                </div>
                <div class="setting-row">
                    <div class="setting-copy">
                        <label class="setting-label" for="profilePreferredName">${escapeHtml(t('profile.preferredNameLabel', {}, 'Preferred name'))}</label>
                        <div class="setting-desc">${escapeHtml(prefDesc)}</div>
                    </div>
                    <div class="setting-control profile-name-control">
                        <input type="text" class="profile-name-input" id="profilePreferredName"
                               maxlength="${limits.preferredNameChars}"
                               placeholder="${escapeHtml(accountName || t('profile.preferredNamePlaceholderFallback', {}, 'Your name'))}"
                               value="${escapeHtml(profile.preferredName || '')}">
                        <span class="profile-name-counter" id="profileNameCount"></span>
                    </div>
                </div>
                <details class="profile-details-disclosure" id="profileLocalizedDisclosure">
                    <summary class="profile-details-summary">
                        <div class="setting-copy">
                            <span class="setting-label">${escapeHtml(t('profile.localizedNamesHeading', {}, 'Localized names'))}</span>
                            <span class="setting-desc">${escapeHtml(t('profile.localizedNamesHelp', {}, 'Optional name in other languages or scripts — shown in chat for that language and shared with personas.'))}</span>
                        </div>
                        <div class="profile-details-meta-wrap">
                            <span class="profile-details-badge${localizedFilled.length > 0 ? ' has-values' : ''}" id="profileLocalizedBadge">${escapeHtml(localizedBadgeLabel)}</span>
                            ${CHEV_SVG}
                        </div>
                    </summary>
                    <div class="profile-details-body">
                        <div class="localized-disclosure-toolbar">
                            <label for="profileLocalizedLocale">${escapeHtml(t('persona.identity.localizedLocaleLabel', {}, 'Language'))}</label>
                            <select id="profileLocalizedLocale" class="localized-locale-select">${localizedOptions}</select>
                        </div>
                        <div class="localized-chips" id="profileLocalizedChips"></div>
                        <div class="localized-field">
                            <input type="text" id="profileLocalizedNameInput"
                                   maxlength="${limits.preferredNameChars}"
                                   placeholder="${escapeHtml(t('profile.localizedNamesPlaceholder', {}, 'e.g., 민수, アレックス, 索莉'))}"
                                   value="${escapeHtml(profile.localizedNames[defaultLoc] || '')}">
                        </div>
                    </div>
                </details>
                <details class="profile-details-disclosure"${filledCount > 0 ? ' open' : ''}>
                    <summary class="profile-details-summary">
                        <div class="setting-copy">
                            <span class="setting-label">${escapeHtml(t('profile.basicDetailsHeading', {}, 'Basic details'))}</span>
                            <span class="setting-desc">${escapeHtml(t('profile.basicDetailsHelp', {}, 'Share only what you want personas to know — blank fields are never sent.'))}</span>
                        </div>
                        <div class="profile-details-meta-wrap">
                            <span class="profile-details-badge${filledCount > 0 ? ' has-values' : ''}" id="profileDetailsBadge">${escapeHtml(badgeLabel)}</span>
                            ${CHEV_SVG}
                        </div>
                    </summary>
                    <div class="profile-details-body">
                        <div class="profile-details-grid">
                            ${detailFieldsMarkup(profile, limits)}
                        </div>
                    </div>
                </details>
            </div>

            <div class="profile-group-head">
                <span class="profile-group-title">${escapeHtml(t('profile.sectionsHeading', {}, 'Context sections'))}</span>
                <button type="button" class="btn btn-secondary btn-pill btn-sm" id="profileAddSection">
                    <span class="ui-btn-label">${escapeHtml(t('profile.addSectionBtn', {}, '+ Add section'))}</span>
                </button>
            </div>
            <p class="profile-group-desc">
                ${escapeHtml(t('profile.sectionsHelp', {}, 'Shared with personas that have profile access enabled. Toggle a section off to keep it saved without sending it.'))}
            </p>
            <div class="profile-sections-list" id="profileSections"></div>

            <div class="profile-footer-row">
                <button type="button" class="btn btn-secondary btn-pill btn-sm" id="profileTogglePreview">
                    <span class="ui-btn-label" id="profilePreviewBtnLabel">${escapeHtml(t('profile.previewAsSentBtn', {}, 'Preview as sent'))}</span>
                </button>
                <span class="setting-desc">${escapeHtml(limitsSummary)}</span>
            </div>
            <pre class="profile-preview-box" id="profilePreviewBox" hidden></pre>
        </div>`;

    renderSections();
    setupTextareaResizers();
    wire();
    built = true;
    builtLocale = getLocale();
}

/** Repaint just the sections list (structural changes only — never on typing). */
function renderSections() {
    const host = document.getElementById('profileSections');
    if (!host) return;
    const sections = state.profile.sections || [];
    if (sections.length === 0) {
        host.innerHTML = `<p class="profile-empty">${escapeHtml(t('profile.emptySections', {}, 'No context sections yet. Add one to share ongoing projects, preferences, or background.'))}</p>`;
        return;
    }
    host.innerHTML = sections.map((s, i) => sectionMarkup(s, i, sections.length, meta.limits)).join('');
    setupTextareaResizers();
}

/** Update the prompt-budget pill, name counter, basic-details badge, and preview box. */
function syncStatus() {
    const textEl = document.getElementById('profileStatusText');
    const chars = textLength(state.profile);
    const limits = meta ? meta.limits : FALLBACK_META.limits;
    const tokens = Math.round(chars / 4);
    if (textEl) {
        textEl.textContent = t(
            'profile.charTokensSummary',
            { chars: formatLocaleNumber(chars), tokens: formatLocaleNumber(tokens) },
            `${chars.toLocaleString()} chars (~${tokens.toLocaleString()} tokens)`,
        );
    }

    const counter = document.getElementById('profileNameCount');
    if (counter) {
        const n = (state.profile.preferredName || '').length;
        counter.textContent = `${n}/${limits.preferredNameChars}`;
    }

    const badge = document.getElementById('profileDetailsBadge');
    if (badge) {
        const count = filledDetailsCount(state.profile);
        badge.textContent = count > 0
            ? t('profile.detailsFilledCount', { count: formatLocaleNumber(count) }, `${count} filled`)
            : t('profile.optionalBadge', {}, 'Optional');
        badge.classList.toggle('has-values', count > 0);
    }

    syncLocalizedNamesUI();
    syncProfileAvatarPreview();

    const previewBox = document.getElementById('profilePreviewBox');
    if (previewBox) {
        previewBox.hidden = !showPreview;
        if (showPreview) previewBox.textContent = buildPreviewText(state.profile);
    }
    const previewLbl = document.getElementById('profilePreviewBtnLabel');
    if (previewLbl) {
        previewLbl.textContent = showPreview
            ? t('profile.hidePreviewBtn', {}, 'Hide prompt preview')
            : t('profile.previewAsSentBtn', {}, 'Preview as sent');
    }
}

function syncProfileAvatarPreview() {
    const preview = document.getElementById('profileAvatarPreview');
    const removeBtn = document.getElementById('profileAvatarRemoveBtn');
    const url = getUserAvatarUrl();
    if (preview) {
        if (url) {
            preview.innerHTML = '';
            const img = document.createElement('img');
            img.src = url;
            img.alt = t('profile.avatar.heading', {}, 'Profile picture');
            preview.appendChild(img);
        } else {
            preview.innerHTML = '<svg class="profile-avatar-placeholder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.8"></circle><path d="M5 20a7 7 0 0 1 14 0"></path></svg>';
        }
    }
    if (removeBtn) removeBtn.hidden = !url;
}

const PROFILE_AVATAR_ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const PROFILE_AVATAR_MAX_BYTES = 5 * 1024 * 1024;

async function handleProfileAvatarSelect(file) {
    if (!file) return;
    if (!PROFILE_AVATAR_ALLOWED_TYPES.has(file.type)) {
        showToast(
            t('profile.avatar.invalidTypeToast', {}, 'Choose a PNG, JPG, GIF, or WebP image.'),
            { type: 'warning' }
        );
        return;
    }
    if (file.size > PROFILE_AVATAR_MAX_BYTES) {
        showToast(
            t('profile.avatar.tooLargeToast', {}, 'Image is too large. Choose an image under 5 MB.'),
            { type: 'warning' }
        );
        return;
    }
    try {
        const res = await trackSave(
            API.profile.uploadAvatar(file),
            { savedLabel: t('profile.avatar.uploadedToast', {}, 'Profile picture updated') }
        );
        if (!state.profile) state.profile = {};
        state.profile.avatarFilename = res?.avatarFilename || '1';
        state.profile.updatedAt = res?.updatedAt || Date.now();
        syncProfileAvatarPreview();
        syncUserProfileAvatarUI();
    } catch (err) {
        console.error('Failed to upload profile avatar:', err);
        displayError(err, { action: t('errors.actions.uploadImage', {}, 'upload image') });
    }
}

async function handleProfileAvatarRemove() {
    if (!state.profile?.avatarFilename) return;
    try {
        const res = await trackSave(
            API.profile.deleteAvatar(),
            { savedLabel: t('profile.avatar.removedToast', {}, 'Profile picture removed') }
        );
        state.profile.avatarFilename = '';
        state.profile.updatedAt = res?.updatedAt || Date.now();
        syncProfileAvatarPreview();
        syncUserProfileAvatarUI();
    } catch (err) {
        console.error('Failed to remove profile avatar:', err);
        displayError(err, { action: t('errors.actions.removeAvatar', {}, 'remove avatar') });
    }
}

function syncLocalizedNamesUI() {
    if (!state.profile) return;
    const map = (state.profile.localizedNames && typeof state.profile.localizedNames === 'object')
        ? state.profile.localizedNames
        : {};
    const select = document.getElementById('profileLocalizedLocale');
    const badge = document.getElementById('profileLocalizedBadge');
    const chips = document.getElementById('profileLocalizedChips');
    const filled = filledLocalizedNames(state.profile);
    const activeLoc = select ? select.value : (getLocale() !== 'en' ? getLocale() : 'ko');

    if (select) {
        for (const opt of select.options) {
            const loc = SUPPORTED_LOCALES.find((l) => l.code === opt.value);
            if (!loc) continue;
            const has = typeof map[loc.code] === 'string' && map[loc.code].trim().length > 0;
            opt.textContent = has ? `${loc.autonym} •` : loc.autonym;
        }
    }
    if (badge) {
        const count = filled.length;
        badge.textContent = count > 0
            ? tp('profile.localizedNamesCount', count, { count: formatLocaleNumber(count) }, {
                one: '{count} language',
                other: '{count} languages',
            })
            : t('profile.optionalBadge', {}, 'Optional');
        badge.classList.toggle('has-values', count > 0);
    }
    if (chips) {
        chips.innerHTML = '';
        for (const loc of filled) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `localized-chip${loc.code === activeLoc ? ' active' : ''}`;
            btn.dataset.profileLoc = loc.code;
            btn.textContent = `${loc.autonym}: ${map[loc.code].trim()}`;
            chips.appendChild(btn);
        }
    }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Find the section object a DOM event happened inside. */
function sectionFor(target) {
    const host = target.closest('[data-section-id]');
    if (!host) return null;
    const id = host.dataset.sectionId;
    return (state.profile.sections || []).find((s) => s.id === id) || null;
}

/** Wire the page once. Delegation, so section nodes can come and go freely. */
function wire() {
    const root = elements.profileView;
    if (!root || wired) return;
    wired = true;

    // Typing: mutate the model, save, and touch NOTHING else in the DOM. The
    // status pill and optional preview box are not ancestors of any input.
    root.addEventListener('input', (e) => {
        const target = e.target;
        if (target.id === 'profilePreferredName') {
            state.profile.preferredName = target.value;
            syncUserProfileAvatarUI();
            scheduleSave();
            return;
        }
        if (target.id === 'profileLocalizedNameInput') {
            const sel = document.getElementById('profileLocalizedLocale');
            const loc = sel ? sel.value : '';
            if (loc) {
                if (!state.profile.localizedNames || typeof state.profile.localizedNames !== 'object') {
                    state.profile.localizedNames = {};
                }
                const v = target.value.trim();
                if (v) state.profile.localizedNames[loc] = v;
                else delete state.profile.localizedNames[loc];
                syncUserProfileAvatarUI();
                scheduleSave();
            }
            return;
        }
        if (target.dataset.detailField) {
            if (!state.profile.details || typeof state.profile.details !== 'object') state.profile.details = {};
            state.profile.details[target.dataset.detailField] = target.value;
            scheduleSave();
            return;
        }
        const section = sectionFor(target);
        if (!section) return;
        if (target.dataset.field === 'title') section.title = target.value;
        else if (target.dataset.field === 'body') section.body = target.value;
        else return;
        scheduleSave();
    });

    // The enabled toggle, <select> details, and file input fire change, not input.
    root.addEventListener('change', (e) => {
        const target = e.target;
        if (target.id === 'profileAvatarInput') {
            const file = target.files && target.files[0];
            target.value = '';
            if (file) handleProfileAvatarSelect(file);
            return;
        }
        if (target.id === 'profileLocalizedLocale') {
            const inp = document.getElementById('profileLocalizedNameInput');
            if (inp) inp.value = (state.profile.localizedNames && state.profile.localizedNames[target.value]) || '';
            syncLocalizedNamesUI();
    syncProfileAvatarPreview();
            return;
        }
        if (target.dataset.detailField) {
            if (!state.profile.details || typeof state.profile.details !== 'object') state.profile.details = {};
            state.profile.details[target.dataset.detailField] = target.value;
            scheduleSave();
            return;
        }
        if (target.dataset.field !== 'enabled') return;
        const section = sectionFor(target);
        if (!section) return;
        section.enabled = target.checked;
        const host = target.closest('.profile-section');
        if (host) host.classList.toggle('disabled', !target.checked);
        target.title = target.checked
            ? t('profile.sectionIncludedTitle', {}, 'Included in chats')
            : t('profile.sectionExcludedTitle', {}, 'Kept, not sent to personas');
        scheduleSave();
    });

    root.addEventListener('click', async (e) => {
        const chooseAvatarBtn = e.target.closest('#profileAvatarChooseBtn');
        if (chooseAvatarBtn) {
            const inp = document.getElementById('profileAvatarInput');
            if (inp) inp.click();
            return;
        }
        const removeAvatarBtn = e.target.closest('#profileAvatarRemoveBtn');
        if (removeAvatarBtn) {
            await handleProfileAvatarRemove();
            return;
        }
        const deviceTzBtn = e.target.closest('#profileUseDeviceTz');
        if (deviceTzBtn) {
            const tz = getDeviceTimeZone();
            const sel = document.getElementById('profileDetail_timezone');
            if (tz && sel) {
                if (![...sel.options].some((o) => o.value === tz)) {
                    const opt = document.createElement('option');
                    opt.value = tz;
                    opt.textContent = tz.replace(/_/g, ' ');
                    sel.appendChild(opt);
                }
                sel.value = tz;
                if (!state.profile.details || typeof state.profile.details !== 'object') state.profile.details = {};
                state.profile.details.timezone = tz;
                scheduleSave();
            }
            return;
        }

        const locChip = e.target.closest('[data-profile-loc]');
        if (locChip) {
            const sel = document.getElementById('profileLocalizedLocale');
            const inp = document.getElementById('profileLocalizedNameInput');
            if (sel) sel.value = locChip.dataset.profileLoc;
            if (inp) {
                inp.value = (state.profile.localizedNames && state.profile.localizedNames[locChip.dataset.profileLoc]) || '';
                inp.focus();
            }
            syncLocalizedNamesUI();
    syncProfileAvatarPreview();
            return;
        }

        const addBtn = e.target.closest('#profileAddSection');
        if (addBtn) return addSection();

        const previewBtn = e.target.closest('#profileTogglePreview');
        if (previewBtn) {
            showPreview = !showPreview;
            syncStatus();
            return;
        }

        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const section = sectionFor(btn);
        if (!section) return;
        const sections = state.profile.sections;
        const i = sections.indexOf(section);

        if (btn.dataset.action === 'delete') {
            const label = section.title ? `"${section.title}"` : t('profile.thisSectionFallback', {}, 'this section');
            const ok = await confirmDialog({
                title: t('profile.deleteSectionConfirmTitle', {}, 'Delete section?'),
                body: t('profile.deleteSectionConfirmBody', { label }, `Delete ${label} and everything written in it? This can't be undone.`),
                confirmLabel: t('common.delete', {}, 'Delete'),
                danger: true,
            });
            if (!ok) return;
            sections.splice(i, 1);
        } else if (btn.dataset.action === 'up') {
            if (i <= 0) return;
            [sections[i - 1], sections[i]] = [sections[i], sections[i - 1]];
            focusSectionId = section.id;
        } else if (btn.dataset.action === 'down') {
            if (i < 0 || i >= sections.length - 1) return;
            [sections[i + 1], sections[i]] = [sections[i], sections[i + 1]];
            focusSectionId = section.id;
        }
        renderSections();
        restoreFocus(btn.dataset.action);
        scheduleSave();
    });
}

/**
 * Put focus back after a structural repaint.
 *
 * Reordering with the keyboard is unusable if focus is lost on every press —
 * the button you just hit has to still be under your finger for the second
 * press. So the moved section's matching button is re-focused by id.
 */
function restoreFocus(action) {
    if (!focusSectionId) return;
    const host = elements.profileView.querySelector(`[data-section-id="${CSS.escape(focusSectionId)}"]`);
    focusSectionId = null;
    if (!host) return;
    const btn = host.querySelector(`[data-action="${action}"]`);
    if (btn) btn.focus();
}

/** Add a section: seeded from the next unused suggestion, else untitled. */
function addSection() {
    const sections = state.profile.sections || (state.profile.sections = []);
    const limits = meta.limits;
    if (sections.length >= limits.sections) {
        showToast(
            t('profile.maxSectionsToast', { max: formatLocaleNumber(limits.sections) }, `A profile can have at most ${limits.sections} sections.`),
            { type: 'warning' },
        );
        return;
    }
    // Offer the suggestions in order, skipping any title already used, so the
    // second and third "Add section" keep teaching rather than repeating.
    const used = new Set(sections.map((s) => (s.title || '').toLowerCase()));
    const suggestion = meta.sections.find((s, idx) => {
        const keys = SUGGESTED_SECTION_KEYS[idx];
        const localTitle = keys ? t(keys.titleKey, {}, s.title) : s.title;
        return !used.has(s.title.toLowerCase()) && !used.has(localTitle.toLowerCase());
    });
    const suggestionIdx = suggestion ? meta.sections.indexOf(suggestion) : -1;
    const suggestionKeys = suggestionIdx >= 0 ? SUGGESTED_SECTION_KEYS[suggestionIdx] : null;
    const title = suggestion
        ? (suggestionKeys ? t(suggestionKeys.titleKey, {}, suggestion.title) : suggestion.title)
        : '';

    const id = (crypto.randomUUID && crypto.randomUUID()) || `s${Date.now()}`;
    sections.push({ id, title, body: '', enabled: true });
    renderSections();

    // Land the caret in the new section: an empty titled box is an invitation,
    // but only if the cursor is already in it.
    const host = elements.profileView.querySelector(`[data-section-id="${CSS.escape(id)}"]`);
    if (host) {
        const field = host.querySelector(suggestion ? '.profile-section-body' : '.profile-section-title');
        if (field) field.focus();
    }
    scheduleSave();
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Render the Profile view. Called by the router when the section is active.
 *
 * Async because the first visit fetches; the router does not await it, so the
 * panel is briefly empty on a cold open. That is the same shape as every other
 * view that loads (and it is one request against localhost-or-better).
 */
export async function renderProfileView() {
    if (!elements.profileView) return;
    try {
        await ensureLoaded();
    } catch (err) {
        displayError(err, { action: t('errors.actions.loadProfile', {}, 'load your profile') });
        elements.profileView.innerHTML =
            `<div class="section-head">
                <div class="section-head-left">
                    ${mobileMenuButtonHTML()}
                    <h1 class="section-title">${escapeHtml(t('profile.heading', {}, 'Profile'))}</h1>
                </div>
             </div>
             <div class="settings-modal-body"><p class="help-text">${escapeHtml(t('profile.loadError', {}, "Couldn't load your profile."))}</p></div>`;
        return;
    }
    if (!built || builtLocale !== getLocale()) build();
    syncStatus();
}
