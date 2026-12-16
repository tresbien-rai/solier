/**
 * User profile — shape definition, tolerant read, strict write (UP-01)
 *
 * The Profile is tier 1 of `docs/design/PROFILE_DESIGN.md`: one per user, authored by
 * the user, and eventually rendered into a `profile` system block (UP-03) that
 * tells the persona who it is talking to.
 *
 * Shape:
 *
 *   {
 *     preferredName: 'Jack',
 *     sections: [ { id, title, body, enabled }, ... ]
 *   }
 *
 * Why `preferredName` is a real field when everything else is freeform (D1):
 * it is the one thing a persona needs on turn one, it should not have to be
 * inferred out of prose, and it takes over the `{{user}}` macro from the Google
 * account display name in UP-03.
 *
 * Why sections are an ORDERED ARRAY rather than a keyed object: the user
 * arranges them, and that order is the order they reach the model. An object
 * would leave ordering to insertion accident.
 *
 * This module mirrors the split in prompts/presets.js, which is the established
 * pattern for user-authored structured data here:
 *
 * - `normalizeProfile` is TOLERANT. It runs on the READ path, over rows that
 *   may have been written by an older version or hand-edited. Anything
 *   unrecognised degrades to a sane default rather than throwing, because a
 *   malformed profile must not be able to break every chat the user owns.
 * - `validateProfile` is STRICT. It runs on the WRITE path and throws
 *   AppError.validation, so bad input is rejected at the door instead of being
 *   silently reshaped into something the user did not ask for.
 */

const crypto = require('crypto');
const AppError = require('./AppError');
const {
  normalizeLocalizedNames,
  validateLocalizedNames,
  MAX_LOCALIZED_FULL_NAME_CHARS,
} = require('./localizedNames');

/**
 * Caps. Guard rails against accidents — a runaway paste, a loop building a
 * profile — not policy. A genuinely detailed profile fits inside these
 * comfortably. Sized in the same spirit as MAX_BLOCK_CHARS in prompts/presets.js.
 *
 * MAX_PROFILE_CHARS matters most: unlike a file or a scratchpad, the profile is
 * in EVERY request for the rest of time, so its cost is paid on every turn of
 * every conversation forever.
 */
const MAX_PREFERRED_NAME_CHARS = 60;
const MAX_DETAIL_VALUE_CHARS = 300;
const MAX_SECTIONS = 12;
const MAX_TITLE_CHARS = 60;
const MAX_BODY_CHARS = 4000;
const MAX_PROFILE_CHARS = 16000;

/**
 * Optional structured quick-details fields (UIP-13, mirroring Persona Profile).
 * Empty fields are omitted completely from `<user_profile>`.
 */
const DETAIL_FIELDS = [
  { id: 'fullName', label: 'Full name', width: 'half', type: 'text', placeholder: 'e.g., Jordan Taylor' },
  { id: 'gender', label: 'Gender / Sex', width: 'half', type: 'text', placeholder: 'e.g., Woman (she/her), Male, Non-binary' },
  { id: 'age', label: 'Age', width: 'half', type: 'text', placeholder: 'e.g., 28, early 30s' },
  { id: 'role', label: 'Role / Occupation', width: 'half', type: 'text', placeholder: 'e.g., Product designer, grad student' },
  { id: 'location', label: 'Location', width: 'half', type: 'text', placeholder: 'e.g., Vancouver, BC or Tokyo' },
  { id: 'timezone', label: 'Time zone', width: 'half', type: 'timezone', placeholder: 'Not set' },
  { id: 'identity', label: 'Identity', width: 'half', type: 'text', placeholder: 'e.g., Nationality, heritage, or how you describe yourself' },
  { id: 'language', label: 'Language & culture', width: 'half', type: 'text', placeholder: 'e.g., English & Korean; metric units' },
];
const DETAIL_FIELD_IDS = DETAIL_FIELDS.map((f) => f.id);

/** Check whether a non-empty string is a valid IANA time zone identifier. */
function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** A profile with nothing in it — what a user has before they write one. */
function emptyProfile() {
  return { preferredName: '', localizedNames: {}, localizedFullNames: {}, details: {}, sections: [] };
}

/**
 * The sections a brand-new profile is seeded with (D1).
 *
 * Titles only — every body starts empty. They exist because a blank page is a
 * worse prompt than a leading question: the point is to suggest the KIND of
 * thing worth writing without forcing the rigid field grid that most platforms
 * use. The user renames, reorders, deletes and adds freely; nothing here is
 * privileged once the profile exists.
 */
const SUGGESTED_SECTIONS = [
  {
    title: 'About me',
    placeholder: 'Who you are, what you do, where you are based, or how you like to work and be spoken to.',
  },
  {
    title: 'What I am working on',
    placeholder: 'Current projects, questions, or studies you return to often — enough context that you can jump straight in.',
  },
  {
    title: 'Things I care about',
    placeholder: 'Tastes, convictions, background knowledge, or reference points that shape what a good answer looks like to you.',
  },
];

/** Trim a value to a string, tolerating null/undefined/non-strings. */
function str(v) {
  return typeof v === 'string' ? v : '';
}

/**
 * Coerce stored/incoming profile JSON into the shape the app expects.
 * TOLERANT — see the module comment. Never throws.
 *
 * @param {unknown} raw - parsed `user_profile.sections` JSON, or null
 * @returns {{preferredName: string, sections: Array<{id: string, title: string, body: string, enabled: boolean}>}}
 */
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return emptyProfile();

  const preferredName = str(raw.preferredName).trim().slice(0, MAX_PREFERRED_NAME_CHARS);
  const localizedNames = normalizeLocalizedNames(raw.localizedNames);
  const localizedFullNames = normalizeLocalizedNames(raw.localizedFullNames, MAX_LOCALIZED_FULL_NAME_CHARS);

  const details = {};
  if (raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details)) {
    for (const id of DETAIL_FIELD_IDS) {
      const val = str(raw.details[id]).trim().slice(0, MAX_DETAIL_VALUE_CHARS);
      if (!val) continue;
      if (id === 'timezone' && !isValidTimeZone(val)) continue;
      details[id] = val;
    }
  }

  const sections = [];
  const seenIds = new Set();
  if (Array.isArray(raw.sections)) {
    for (const entry of raw.sections) {
      if (!entry || typeof entry !== 'object') continue;
      // A duplicate or missing id gets a fresh one rather than dropping the
      // section — the user's words matter more than the bookkeeping.
      let id = str(entry.id).trim();
      if (!id || seenIds.has(id)) id = crypto.randomUUID();
      seenIds.add(id);
      sections.push({
        id,
        title: str(entry.title).trim().slice(0, MAX_TITLE_CHARS),
        body: str(entry.body).slice(0, MAX_BODY_CHARS),
        // Absent means enabled: a section written before the toggle existed
        // should keep reaching the model, not silently go quiet.
        enabled: entry.enabled !== false,
      });
      if (sections.length >= MAX_SECTIONS) break;
    }
  }

  return { preferredName, localizedNames, localizedFullNames, details, sections };
}

/**
 * Validate incoming profile JSON from a client. STRICT — throws
 * AppError.validation on anything malformed.
 *
 * Returns the value to store, so the caller writes exactly what was checked
 * rather than the raw input.
 *
 * @param {unknown} raw
 * @returns {{preferredName: string, details: Object, sections: Array<Object>}}
 */
function validateProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw AppError.validation('Profile must be an object');
  }

  if (raw.preferredName !== undefined && typeof raw.preferredName !== 'string') {
    throw AppError.validation('preferredName must be a string');
  }
  const preferredName = str(raw.preferredName).trim();
  if (preferredName.length > MAX_PREFERRED_NAME_CHARS) {
    throw AppError.validation(`Preferred name must be ${MAX_PREFERRED_NAME_CHARS} characters or fewer`)
      .withI18n('errors.server.profilePreferredNameTooLong', { max: MAX_PREFERRED_NAME_CHARS });
  }

  const localizedNames = validateLocalizedNames(raw.localizedNames);
  const localizedFullNames = validateLocalizedNames(raw.localizedFullNames, {
    maxChars: MAX_LOCALIZED_FULL_NAME_CHARS,
    fieldName: 'localizedFullNames',
  });

  if (raw.details !== undefined && (typeof raw.details !== 'object' || raw.details === null || Array.isArray(raw.details))) {
    throw AppError.validation('details must be an object');
  }
  const details = {};
  if (raw.details) {
    for (const id of DETAIL_FIELD_IDS) {
      if (raw.details[id] === undefined) continue;
      if (typeof raw.details[id] !== 'string') {
        throw AppError.validation(`Profile detail "${id}" must be a string`);
      }
      const val = raw.details[id].trim();
      if (val.length > MAX_DETAIL_VALUE_CHARS) {
        throw AppError.validation(`Profile detail "${id}" must be ${MAX_DETAIL_VALUE_CHARS} characters or fewer`)
          .withI18n('errors.server.profileDetailTooLong', { id, max: MAX_DETAIL_VALUE_CHARS });
      }
      if (val && id === 'timezone' && !isValidTimeZone(val)) {
        throw AppError.validation(`Profile detail "timezone" must be a valid IANA time zone`)
          .withI18n('errors.server.profileInvalidTimezone');
      }
      if (val) details[id] = val;
    }
  }

  if (raw.sections !== undefined && !Array.isArray(raw.sections)) {
    throw AppError.validation('sections must be an array');
  }
  const rawSections = Array.isArray(raw.sections) ? raw.sections : [];
  if (rawSections.length > MAX_SECTIONS) {
    throw AppError.validation(`A profile may have at most ${MAX_SECTIONS} sections`)
      .withI18n('errors.server.profileMaxSections', { max: MAX_SECTIONS });
  }

  const sections = [];
  const seenIds = new Set();
  for (const entry of rawSections) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw AppError.validation('Each section must be an object');
    }
    if (typeof entry.title !== 'string' || typeof entry.body !== 'string') {
      throw AppError.validation('Each section needs a title and a body, both strings');
    }
    const title = entry.title.trim();
    if (title.length > MAX_TITLE_CHARS) {
      throw AppError.validation(`Section titles must be ${MAX_TITLE_CHARS} characters or fewer`)
        .withI18n('errors.server.profileSectionTitleTooLong', { max: MAX_TITLE_CHARS });
    }
    if (entry.body.length > MAX_BODY_CHARS) {
      throw AppError.validation(`Section text must be ${MAX_BODY_CHARS} characters or fewer`)
        .withI18n('errors.server.profileSectionTextTooLong', { max: MAX_BODY_CHARS });
    }

    // Ids are client-supplied so an edit round-trips to the same section, but a
    // collision would make two sections indistinguishable — reject rather than
    // silently renaming, since on the WRITE path that means a client bug.
    const id = str(entry.id).trim() || crypto.randomUUID();
    if (seenIds.has(id)) throw AppError.validation('Section ids must be unique');
    seenIds.add(id);

    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw AppError.validation('Section enabled must be a boolean');
    }

    sections.push({ id, title, body: entry.body, enabled: entry.enabled !== false });
  }

  const profile = { preferredName, localizedNames, localizedFullNames, details, sections };
  const total = JSON.stringify(profile).length;
  if (total > MAX_PROFILE_CHARS) {
    throw AppError.validation(`Profile is too large (${total} characters, limit ${MAX_PROFILE_CHARS})`)
      .withI18n('errors.server.profileTooLarge', { total, max: MAX_PROFILE_CHARS });
  }
  return profile;
}

/**
 * Characters of profile text that would reach the model — titles and bodies of
 * ENABLED sections, plus filled quick-details and the preferred name.
 *
 * @param {{preferredName: string, details?: Object, sections: Array}} profile - a NORMALIZED profile
 * @returns {number}
 */
function profileTextLength(profile) {
  let total = (profile.preferredName || '').length;
  for (const [k, val] of Object.entries(profile.localizedNames || {})) {
    if (k !== '_base' && typeof val === 'string') total += val.length;
  }
  for (const [k, val] of Object.entries(profile.localizedFullNames || {})) {
    if (k !== '_base' && typeof val === 'string') total += val.length;
  }
  const d = profile.details || {};
  for (const id of DETAIL_FIELD_IDS) {
    if (d[id]) total += d[id].length;
  }
  for (const section of profile.sections || []) {
    if (!section.enabled) continue;
    total += section.title.length + section.body.length;
  }
  return total;
}

module.exports = {
  emptyProfile,
  normalizeProfile,
  validateProfile,
  profileTextLength,
  isValidTimeZone,
  DETAIL_FIELDS,
  DETAIL_FIELD_IDS,
  SUGGESTED_SECTIONS,
  MAX_PREFERRED_NAME_CHARS,
  MAX_DETAIL_VALUE_CHARS,
  MAX_SECTIONS,
  MAX_TITLE_CHARS,
  MAX_BODY_CHARS,
  MAX_PROFILE_CHARS,
};
