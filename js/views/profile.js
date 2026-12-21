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
 *     or when the underlying profile or UI language was replaced).
 *   - Typing mutates `state.profile` in place and schedules a save. No re-render.
 *   - Structural edits (add / delete / move a section) mutate BOTH the model and
 *     the DOM directly, then restore focus deliberately.
 */

import { state } from '../state.js';
import { elements } from '../dom.js';
import { API } from '../api-client.js';
import { showToast } from '../components/toast.js';
import { confirmDialog } from '../components/dialogs.js';
import { displayError } from '../components/errors.js';
import { trackSave } from '../components/save-indicator.js';
import { escapeHtml } from '../util/format.js';
import { t, formatLocaleNumber, getLocale, SUPPORTED_LOCALE_CODES } from '../i18n.js';
import { setupTextareaResizers } from '../components/textarea-resize.js';
import { mobileMenuButtonHTML } from '../shell.js';
import { getUserAvatarUrl, bumpUserAvatarVersion, syncUserProfileAvatarUI } from '../avatar.js';
import {
    formatClientAliases,
    getUserBaseLocale,
    getUserCanonicalField,
    getUserLocalizedField,
    getUserFilledLocales,
    setUserLocalizedField,
    localePillHTML,
    localePopoverHTML,
} from '../components/locale-switcher.js';

/**
 * Server limits + suggested sections, fetched once and cached.
 * Falls back to conservative numbers if the probe fails, so the editor still
 * works (and still guards) when offline — the server re-checks everything
 * anyway, so a stale client limit can never corrupt a profile.
 */
let meta = null;
const FALLBACK_DETAIL_FIELDS = [
    { id: 'fullName', label: 'Full name', width: 'half', type: 'text', placeholder: 'e.g., Jordan Taylor' },
    { id: 'gender', label: 'Gender / Sex', width: 'half', type: 'text', placeholder: 'e.g., Woman (she/her), Male, Non-binary' },
    { id: 'age', label: 'Age', width: 'half', type: 'text', placeholder: 'e.g., 28, early 30s' },
    { id: 'role', label: 'Role / Occupation', width: 'half', type: 'text', placeholder: 'e.g., Product designer, grad student' },
    { id: 'location', label: 'Location', width: 'half', type: 'text', placeholder: 'e.g., Vancouver, BC or Tokyo' },
    { id: 'timezone', label: 'Time zone', width: 'half', type: 'timezone', placeholder: 'Not set' },
    { id: 'identity', label: 'Identity', width: 'half', type: 'text', placeholder: 'e.g., Nationality, heritage, or how you describe yourself' },
    { id: 'language', label: 'Language & culture', width: 'half', type: 'text', placeholder: 'e.g., English & Korean; metric units' },
];

const DETAIL_FIELD_KEYS = {
    fullName: { labelKey: 'profile.details.fullNameLabel', placeholderKey: 'profile.details.fullNamePlaceholder' },
    gender:   { labelKey: 'profile.details.genderLabel',   placeholderKey: 'profile.details.genderPlaceholder' },
    age:      { labelKey: 'profile.details.ageLabel',      placeholderKey: 'profile.details.agePlaceholder' },
    role:     { labelKey: 'profile.details.roleLabel',     placeholderKey: 'profile.details.rolePlaceholder' },
    location: { labelKey: 'profile.details.locationLabel', placeholderKey: 'profile.details.locationPlaceholder' },
    timezone: { labelKey: 'profile.details.timezoneLabel', placeholderKey: 'profile.details.timezonePlaceholder' },
    identity: { labelKey: 'profile.details.identityLabel', placeholderKey: 'profile.details.identityPlaceholder' },
    language: { labelKey: 'profile.details.languageLabel', placeholderKey: 'profile.details.languagePlaceholder' },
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

/** Debounce handle for the profile PUT. Mirrors autoSaveSettings' 1000ms. */
let saveTimeout = null;
/** Set when the DOM has been built for the current profile object. */
let built = false;
let builtLocale = null;
let wired = false;
let escapeWired = false;
/** Synced 10-language switcher locale across Preferred name and Full name. */
let profileEditLocale = null;
let activeProfileTriggerField = 'preferredName';
/** Active bottom-bar drawer (`null | 'preview' | 'breakdown'`). */
let activeProfileDrawer = null;

/** The id of whatever created a newly added section, so focus can land on it. */
let focusSectionId = null;

function ensureProfileEditLocale() {
    if (!profileEditLocale || !SUPPORTED_LOCALE_CODES.includes(profileEditLocale)) {
        profileEditLocale = getLocale();
    }
    return profileEditLocale;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function detailFields() {
    return (meta && Array.isArray(meta.detailFields) && meta.detailFields.length > 0)
        ? meta.detailFields
        : FALLBACK_DETAIL_FIELDS;
}

function filledDetailsCount(profile) {
    const d = (profile && profile.details) || {};
    return detailFields().filter((f) => {
        if (f.id === 'fullName') {
            return Boolean(getUserCanonicalField(profile, 'fullName').trim())
                || getUserFilledLocales(profile, 'fullName').length > 0;
        }
        return typeof d[f.id] === 'string' && d[f.id].trim().length > 0;
    }).length;
}

/**
 * Assemble the exact `<user_profile>` prompt string (matching `server/src/prompts/profile.js`)
 * together with per-block breakdown rows for the shared bottom bar.
 */
function computeProfilePromptAndBreakdown(profile) {
    const accountName = (state.user && state.user.displayName) || '';
    const canonicalPref = getUserCanonicalField(profile, 'preferredName').trim() || accountName.trim();
    const formattedName = formatClientAliases(canonicalPref, profile?.localizedNames) || 'User';
    const headerBlock = `<user_profile>\n# User: ${formattedName}`;

    const d = (profile && profile.details) || {};
    const detailBullets = [];
    for (const f of detailFields()) {
        if (f.id === 'fullName') {
            const canonicalFull = getUserCanonicalField(profile, 'fullName').trim();
            const formattedFull = formatClientAliases(canonicalFull, profile?.localizedFullNames);
            if (formattedFull) detailBullets.push(`- ${f.label}: ${formattedFull}`);
            continue;
        }
        const val = typeof d[f.id] === 'string' ? d[f.id].trim() : '';
        if (!val) continue;
        detailBullets.push(`- ${f.label}: ${val}`);
    }
    const basicText = detailBullets.join('\n');

    const sectionItems = [];
    const fallbackTitle = t('profile.sectionTitlePlaceholder', {}, 'Section title');
    for (const s of (profile?.sections || [])) {
        if (!s) continue;
        const enabled = s.enabled !== false;
        const title = (s.title || '').trim();
        const body = (s.body || '').trim();
        const secText = (!enabled || (!title && !body))
            ? ''
            : (title ? `### ${title}\n${body}`.trim() : body);
        sectionItems.push({
            id: `sec_${s.id}`,
            label: title || fallbackTitle,
            text: secText,
        });
    }

    const hasPrefName = Boolean(getUserCanonicalField(profile, 'preferredName').trim())
        || getUserFilledLocales(profile, 'preferredName').length > 0;
    const innerParts = [basicText, ...sectionItems.map((item) => item.text)].filter(Boolean);
    const hasContent = hasPrefName || innerParts.length > 0;

    const breakdown = [
        { id: 'header', label: t('persona.breakdown.headerName', {}, 'Header & name'), text: hasContent ? headerBlock : '' },
        { id: 'details', label: t('profile.basicDetailsHeading', {}, 'Basic details'), text: basicText },
        ...sectionItems,
    ];

    const fullPrompt = hasContent
        ? ['<user_profile>', `# User: ${formattedName}`, ...(innerParts.length ? ['', innerParts.join('\n\n')] : []), '</user_profile>'].join('\n')
        : '';

    return { hasContent, fullPrompt, breakdown };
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
    saveTimeout = setTimeout(save, 1000);
    syncStatus();
}

async function save() {
    if (!state.profile) return;
    saveTimeout = null;
    try {
        const saved = await trackSave(API.profile.update({
            preferredName: state.profile.preferredName || '',
            localizedNames: state.profile.localizedNames || {},
            localizedFullNames: state.profile.localizedFullNames || {},
            details: state.profile.details || {},
            sections: (state.profile.sections || []).map((s) => ({
                id: s.id,
                title: s.title || '',
                body: s.body || '',
                enabled: s.enabled !== false,
            })),
        }));
        state.profile.updatedAt = saved.updatedAt;
        state.profile.textLength = saved.textLength;
    } catch (err) {
        displayError(err, { action: t('errors.actions.saveProfile', {}, 'save your profile') });
    } finally {
        syncStatus();
    }
}

/**
 * Flush a pending save immediately when navigating away from the view.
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
    const loc = ensureProfileEditLocale();
    const deviceTz = getDeviceTimeZone();
    const dragTitle = escapeHtml(t('common.dragToResize', {}, 'Drag to resize'));
    return detailFields().map((f) => {
        const val = typeof d[f.id] === 'string' ? d[f.id] : '';
        const cls = f.width === 'full' ? 'profile-detail-field full' : 'profile-detail-field';
        const keys = DETAIL_FIELD_KEYS[f.id];
        const label = keys ? t(keys.labelKey, {}, f.label) : f.label;
        const placeholder = keys ? t(keys.placeholderKey, {}, f.placeholder || '') : (f.placeholder || '');
        if (f.id === 'fullName') {
            const locVal = getUserLocalizedField(profile, 'fullName', loc);
            const fallbackPh = getUserCanonicalField(profile, 'fullName').trim() || placeholder;
            return `<div class="${cls}">
                <label for="profileDetail_fullName">${escapeHtml(label)}</label>
                <div class="localized-input-wrap">
                    <input type="text" id="profileDetail_fullName" data-detail-field="fullName"
                           maxlength="80" placeholder="${escapeHtml(fallbackPh)}" value="${escapeHtml(locVal)}">
                    <span class="inside-pill-slot" id="profileFullNameLocSlot"></span>
                </div>
            </div>`;
        }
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

/** Build the whole page (unified with Persona Editor: inline 10-language switcher + centered sticky bottom dock). */
function build() {
    const limits = meta.limits;
    const profile = state.profile;
    if (!profile.details || typeof profile.details !== 'object') profile.details = {};
    if (!profile.localizedNames || typeof profile.localizedNames !== 'object') profile.localizedNames = {};
    if (!profile.localizedFullNames || typeof profile.localizedFullNames !== 'object') profile.localizedFullNames = {};
    const loc = ensureProfileEditLocale();
    const accountName = (state.user && state.user.displayName) || '';
    const filledCount = filledDetailsCount(profile);
    const prefHelp = t('profile.preferredNameHelp', {}, 'What personas call you in chats.');
    const prefDesc = accountName
        ? `${prefHelp} ${t('profile.preferredNameAccountFallback', { name: accountName }, `Leave blank to use your account name (${accountName}).`)}`
        : prefHelp;
    const prefLocVal = getUserLocalizedField(profile, 'preferredName', loc);
    const prefFallbackPh = getUserCanonicalField(profile, 'preferredName').trim()
        || accountName
        || t('profile.preferredNamePlaceholderFallback', {}, 'Your name');
    const badgeLabel = filledCount > 0
        ? t('profile.detailsFilledCount', { count: formatLocaleNumber(filledCount) }, `${filledCount} filled`)
        : t('profile.optionalBadge', {}, 'Optional');
    const limitsSummary = t(
        'profile.limitsSummary',
        { chars: formatLocaleNumber(limits.profileChars), sections: formatLocaleNumber(limits.sections) },
        `Limit: ${limits.profileChars.toLocaleString()} chars · Up to ${limits.sections} sections`,
    );

    elements.profileView.classList.add('editor-docked-panel');
    elements.profileView.innerHTML = `
        <div class="editor-panel-scroll">
            <div class="profile-page">
                <div class="profile-header">
                    <div class="section-head-left">
                        ${mobileMenuButtonHTML()}
                        <h1 class="section-title">${escapeHtml(t('profile.heading', {}, 'Profile'))}</h1>
                        <span class="profile-sync-pill">${escapeHtml(t('common.synced', {}, 'Synced'))}</span>
                    </div>
                </div>

                <div class="setting-card profile-identity-card">
                    <div class="setting-row profile-avatar-row">
                        <div class="profile-avatar-preview" id="profileAvatarPreview"></div>
                        <div class="setting-copy">
                            <span class="setting-label">${escapeHtml(t('profile.avatar.heading', {}, 'Profile picture'))}</span>
                            <span class="setting-desc">${escapeHtml(t('profile.avatar.help', {}, 'PNG, JPG, GIF, or WebP up to 20 MB. Shown in the sidebar and beside your chat messages.'))}</span>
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
                            <div class="localized-input-wrap">
                                <input type="text" class="profile-name-input" id="profilePreferredName"
                                       maxlength="${limits.preferredNameChars}"
                                       placeholder="${escapeHtml(prefFallbackPh)}"
                                       value="${escapeHtml(prefLocVal)}">
                                <span class="inside-pill-slot" id="profilePreferredNameLocSlot"></span>
                            </div>
                            <span class="profile-name-counter" id="profileNameCount"></span>
                        </div>
                    </div>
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
            </div>
        </div>

        <div class="editor-bottom-dock" id="profileBottomDock">
            <div class="editor-bottom-drawer-wrap" id="profileDrawerWrap" hidden>
                <div class="editor-bottom-drawer" id="profilePreviewDrawer" hidden>
                    <div class="editor-bottom-drawer-head">
                        <span class="editor-bottom-drawer-title">${escapeHtml(t('persona.drawer.previewTitle', {}, 'Prompt preview as sent'))}</span>
                    </div>
                    <pre class="profile-preview-box" id="profilePreviewBox"></pre>
                </div>
                <div class="editor-bottom-drawer" id="profileBreakdownDrawer" hidden>
                    <div class="editor-bottom-drawer-head">
                        <span class="editor-bottom-drawer-title">${escapeHtml(t('persona.drawer.breakdownTitle', {}, 'Prompt size breakdown'))}</span>
                        <span class="editor-bottom-drawer-meta">${escapeHtml(limitsSummary)}</span>
                    </div>
                    <div class="usage-breakdown-list" id="profileBreakdownList"></div>
                </div>
            </div>
            <div class="editor-bottom-bar-inner">
                <div class="bottom-bar-left">
                    <button type="button" class="btn btn-secondary btn-pill btn-sm" id="profileTogglePreview">
                        <span class="ui-btn-label" id="profilePreviewBtnLabel">${escapeHtml(t('profile.previewAsSentBtn', {}, 'Preview as sent'))}</span>
                    </button>
                </div>
                <button type="button" class="btn btn-secondary btn-pill btn-sm editor-usage-pill" id="profileUsageToggleBtn" title="${escapeHtml(t('profile.sentStatusTitle', {}, 'Included in chats with personas that have profile access enabled'))}">
                    <span id="profileUsageSummaryText"></span>
                    <span aria-hidden="true">▾</span>
                </button>
            </div>
        </div>

        <div id="profileLocalePopover" popover="auto" class="loc-popover"></div>`;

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

function syncLocalizedFieldsUI() {
    const profile = state.profile;
    if (!profile) return;
    const loc = ensureProfileEditLocale();
    const limits = meta ? meta.limits : FALLBACK_META.limits;
    const accountName = (state.user && state.user.displayName) || '';

    const prefInput = document.getElementById('profilePreferredName');
    if (prefInput) {
        const canonicalPref = getUserCanonicalField(profile, 'preferredName').trim();
        prefInput.placeholder = canonicalPref
            || accountName
            || t('profile.preferredNamePlaceholderFallback', {}, 'Your name');
        if (document.activeElement !== prefInput) {
            prefInput.value = getUserLocalizedField(profile, 'preferredName', loc);
        }
        const counter = document.getElementById('profileNameCount');
        if (counter) {
            counter.textContent = `${prefInput.value.length}/${limits.preferredNameChars}`;
        }
    }

    const fullInput = document.getElementById('profileDetail_fullName');
    if (fullInput) {
        const fullKeys = DETAIL_FIELD_KEYS.fullName;
        const defaultFullPh = t(fullKeys.placeholderKey, {}, 'e.g., Jordan Taylor');
        const canonicalFull = getUserCanonicalField(profile, 'fullName').trim();
        fullInput.placeholder = canonicalFull || defaultFullPh;
        if (document.activeElement !== fullInput) {
            fullInput.value = getUserLocalizedField(profile, 'fullName', loc);
        }
    }

    const prefSlot = document.getElementById('profilePreferredNameLocSlot');
    if (prefSlot) {
        prefSlot.innerHTML = localePillHTML({
            activeLocale: loc,
            filledLocales: getUserFilledLocales(profile, 'preferredName'),
            popoverId: 'profileLocalePopover',
            triggerKey: 'preferredName',
        });
    }
    const fullSlot = document.getElementById('profileFullNameLocSlot');
    if (fullSlot) {
        fullSlot.innerHTML = localePillHTML({
            activeLocale: loc,
            filledLocales: getUserFilledLocales(profile, 'fullName'),
            popoverId: 'profileLocalePopover',
            triggerKey: 'fullName',
        });
    }
}

function populateProfileLocalePopover(popEl, fieldKey) {
    if (!popEl || !state.profile) return;
    activeProfileTriggerField = fieldKey === 'fullName' ? 'fullName' : 'preferredName';
    const loc = ensureProfileEditLocale();
    const filled = getUserFilledLocales(state.profile, activeProfileTriggerField);
    const base = getUserBaseLocale(state.profile, activeProfileTriggerField);
    popEl.innerHTML = localePopoverHTML({
        activeLocale: loc,
        filledLocales: filled,
        baseLocale: base,
        getPreview: (code) => getUserLocalizedField(state.profile, activeProfileTriggerField, code),
    });
}

/** Update localized name pills/counters, basic-details badge, avatar preview, and sticky bottom bar. */
function syncStatus() {
    if (!state.profile) return;

    syncLocalizedFieldsUI();
    syncProfileAvatarPreview();

    const badge = document.getElementById('profileDetailsBadge');
    if (badge) {
        const count = filledDetailsCount(state.profile);
        badge.textContent = count > 0
            ? t('profile.detailsFilledCount', { count: formatLocaleNumber(count) }, `${count} filled`)
            : t('profile.optionalBadge', {}, 'Optional');
        badge.classList.toggle('has-values', count > 0);
    }

    const { hasContent, fullPrompt, breakdown } = computeProfilePromptAndBreakdown(state.profile);
    const totalChars = fullPrompt.length;
    const totalTokens = Math.round(totalChars / 4);

    const summaryEl = document.getElementById('profileUsageSummaryText');
    if (summaryEl) {
        summaryEl.textContent = t(
            'profile.charTokensSummary',
            { chars: formatLocaleNumber(totalChars), tokens: formatLocaleNumber(totalTokens) },
            `${totalChars.toLocaleString()} chars (~${totalTokens.toLocaleString()} tokens)`,
        );
    }

    const previewBox = document.getElementById('profilePreviewBox');
    if (previewBox) {
        previewBox.textContent = hasContent
            ? fullPrompt
            : t(
                'profile.emptyPreview',
                {},
                '(Empty — nothing is sent to personas until you add a preferred name, basic detail, or enabled section.)',
            );
    }

    const listEl = document.getElementById('profileBreakdownList');
    if (listEl) {
        const maxLen = Math.max(1, ...breakdown.map((b) => b.text.length));
        listEl.innerHTML = breakdown.map((b) => {
            const chars = b.text.length;
            const tok = Math.round(chars / 4);
            const pct = totalChars ? Math.round((chars / totalChars) * 100) : 0;
            const barW = chars ? Math.max(3, Math.round((chars / maxLen) * 100)) : 0;
            const numLabel = chars
                ? t('persona.breakdown.rowFigures', { tokens: formatLocaleNumber(tok), pct: formatLocaleNumber(pct) }, `~${tok.toLocaleString()} tok (${pct}%)`)
                : '—';
            return `
                <div class="usage-row${chars === 0 ? ' empty' : ''}">
                    <span class="usage-row-label">${escapeHtml(b.label)}</span>
                    <div class="usage-bar-track"><div class="usage-bar-fill" style="width:${barW}%"></div></div>
                    <span class="usage-row-num">${escapeHtml(numLabel)}</span>
                </div>`;
        }).join('');
    }

    const wrap = document.getElementById('profileDrawerWrap');
    const prevDrawer = document.getElementById('profilePreviewDrawer');
    const brkDrawer = document.getElementById('profileBreakdownDrawer');
    const prevBtn = document.getElementById('profileTogglePreview');
    const usgBtn = document.getElementById('profileUsageToggleBtn');
    if (wrap) wrap.hidden = !activeProfileDrawer;
    if (prevDrawer) prevDrawer.hidden = activeProfileDrawer !== 'preview';
    if (brkDrawer) brkDrawer.hidden = activeProfileDrawer !== 'breakdown';
    if (prevBtn) {
        prevBtn.classList.toggle('active', activeProfileDrawer === 'preview');
        const previewLbl = document.getElementById('profilePreviewBtnLabel');
        if (previewLbl) {
            previewLbl.textContent = activeProfileDrawer === 'preview'
                ? t('profile.hidePreviewBtn', {}, 'Hide prompt preview')
                : t('profile.previewAsSentBtn', {}, 'Preview as sent');
        }
    }
    if (usgBtn) usgBtn.classList.toggle('active', activeProfileDrawer === 'breakdown');
}

function syncProfileAvatarPreview() {
    const preview = document.getElementById('profileAvatarPreview');
    const removeBtn = document.getElementById('profileAvatarRemoveBtn');
    const url = getUserAvatarUrl();
    if (preview) {
        const nextUrl = url || '';
        if (preview.dataset.avatarUrl !== nextUrl) {
            preview.dataset.avatarUrl = nextUrl;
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
    }
    if (removeBtn) removeBtn.hidden = !url;
}

const PROFILE_AVATAR_ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const PROFILE_AVATAR_MAX_BYTES = 20 * 1024 * 1024;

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
            t('profile.avatar.tooLargeToast', {}, 'Image is too large. Choose an image under 20 MB.'),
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
        bumpUserAvatarVersion(state.profile.updatedAt);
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
        bumpUserAvatarVersion('');
        syncProfileAvatarPreview();
        syncUserProfileAvatarUI();
    } catch (err) {
        console.error('Failed to remove profile avatar:', err);
        displayError(err, { action: t('errors.actions.removeAvatar', {}, 'remove avatar') });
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

/** Wire the page once via delegation on `elements.profileView`. */
function wire() {
    const root = elements.profileView;
    if (!root || wired) return;
    wired = true;

    if (!escapeWired) {
        escapeWired = true;
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && activeProfileDrawer && !root.hidden) {
                activeProfileDrawer = null;
                syncStatus();
            }
        });
    }

    // Typing: mutate the model, save, and keep caret intact.
    root.addEventListener('input', (e) => {
        const target = e.target;
        if (target.id === 'profilePreferredName') {
            setUserLocalizedField(state.profile, 'preferredName', ensureProfileEditLocale(), target.value);
            syncUserProfileAvatarUI();
            scheduleSave();
            return;
        }
        if (target.dataset.detailField === 'fullName') {
            setUserLocalizedField(state.profile, 'fullName', ensureProfileEditLocale(), target.value);
            scheduleSave();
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
        if (target.dataset.detailField && target.dataset.detailField !== 'fullName') {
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
        const locTrigger = e.target.closest('[data-loc-trigger]');
        if (locTrigger) {
            const popEl = document.getElementById(locTrigger.dataset.popId || 'profileLocalePopover');
            populateProfileLocalePopover(popEl, locTrigger.dataset.locTrigger);
            return;
        }

        const locPick = e.target.closest('[data-pick-loc]');
        if (locPick) {
            const nextLoc = locPick.dataset.pickLoc;
            if (SUPPORTED_LOCALE_CODES.includes(nextLoc)) {
                profileEditLocale = nextLoc;
                document.getElementById('profileLocalePopover')?.hidePopover?.();
                syncStatus();
            }
            return;
        }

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

        const addBtn = e.target.closest('#profileAddSection');
        if (addBtn) return addSection();

        const previewBtn = e.target.closest('#profileTogglePreview');
        if (previewBtn) {
            activeProfileDrawer = activeProfileDrawer === 'preview' ? null : 'preview';
            syncStatus();
            return;
        }

        const usageBtn = e.target.closest('#profileUsageToggleBtn');
        if (usageBtn) {
            activeProfileDrawer = activeProfileDrawer === 'breakdown' ? null : 'breakdown';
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
 */
export async function renderProfileView() {
    if (!elements.profileView) return;
    try {
        await ensureLoaded();
    } catch (err) {
        displayError(err, { action: t('errors.actions.loadProfile', {}, 'load your profile') });
        elements.profileView.classList.remove('editor-docked-panel');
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
    const currentUiLoc = getLocale();
    if (!built || builtLocale !== currentUiLoc) {
        if (builtLocale !== currentUiLoc) {
            profileEditLocale = currentUiLoc;
        }
        build();
    }
    syncStatus();
}
