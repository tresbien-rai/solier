/**
 * Rendering the user profile into prompt text (UP-03)
 *
 * Tier 1 of docs/design/PROFILE_DESIGN.md. The stored profile is structured — a
 * preferred name plus ordered, individually toggleable sections — and this
 * turns it into the prose the model actually reads.
 *
 * It lives apart from tessera.js on purpose. tessera.js owns the FRAMING (the
 * block that says "here is the person you are talking to, use it like this");
 * this owns the CONTENT. The framing is preset-overridable text and the content
 * never is, so keeping them in one function would make the overridable and the
 * non-overridable halves impossible to separate.
 *
 * Empty in, empty out: a user who has written nothing produces no text, which
 * is what makes the block skip itself rather than emitting an empty heading.
 */

/**
 * Render a profile as the body of the `profile` block.
 *
 * Disabled sections are omitted entirely — not greyed, not labelled, just
 * absent. The toggle means "keep this but don't send it", so anything that
 * reached the prompt would break the promise the UI makes.
 *
 * A section with a title and no body IS emitted: an empty "Health" heading
 * still tells the model the user chose to name that topic. A section with
 * neither is dropped, because it says nothing at all.
 *
 * @param {{preferredName: string, sections: Array}} profile - a NORMALIZED profile
 * @returns {string} the rendered body, or '' when there is nothing to say
 */
const { DETAIL_FIELDS } = require('../utils/userProfile');
const { formatNameWithAliases } = require('../utils/localizedNames');

function renderProfile(profile) {
  if (!profile) return '';
  const parts = [];

  // Structured quick-details (UIP-13): bullet list ahead of free-text sections,
  // omitting any blank fields completely (mirrors Persona Profile assembly).
  const d = profile.details || {};
  const detailBullets = [];
  let notesText = '';
  for (const field of DETAIL_FIELDS) {
    const val = typeof d[field.id] === 'string' ? d[field.id].trim() : '';
    if (!val) continue;
    if (field.isNotes) notesText = val;
    else detailBullets.push(`- ${field.label}: ${val}`);
  }
  const detailParts = [];
  if (detailBullets.length > 0) detailParts.push(detailBullets.join('\n'));
  if (notesText) detailParts.push(notesText);
  if (detailParts.length > 0) parts.push(detailParts.join('\n\n'));

  for (const section of profile.sections || []) {
    if (!section || section.enabled === false) continue;
    const title = (section.title || '').trim();
    const body = (section.body || '').trim();
    if (!title && !body) continue;
    // A heading per section, so the model can tell where one topic ends and
    // the next begins — the user's own division of themselves is information.
    parts.push(title ? `### ${title}\n${body}`.trim() : body);
  }

  return parts.join('\n\n');
}

/**
 * True when the user has written anything on their Profile page — either a
 * preferred name (which populates `# User: {{user}}` in `<user_profile>`) or
 * at least one enabled non-empty section.
 */
function hasProfileData(profile) {
  if (!profile) return false;
  if ((profile.preferredName || '').trim()) return true;
  if (Object.values(profile.localizedNames || {}).some((v) => typeof v === 'string' && v.trim())) {
    return true;
  }
  return renderProfile(profile) !== '';
}

/**
 * The name to address the user by: their chosen one, else their account name,
 * with any distinct localized names appended (`Name (also known as …)`).
 *
 * This is what `{{user}}` resolves to from UP-03 onward. It used to be the
 * Google display name alone, which is frequently not what anyone wants to be
 * called — the whole reason `preferred_name` is a real field (D1).
 *
 * @param {{preferredName: string, localizedNames?: Object}|null} profile
 * @param {string} [accountName] - users.display_name
 * @returns {string}
 */
function resolveUserName(profile, accountName) {
  const preferred = (profile && profile.preferredName || '').trim();
  const baseName = preferred || (accountName || '').trim();
  return formatNameWithAliases(baseName, profile?.localizedNames);
}

module.exports = { renderProfile, hasProfileData, resolveUserName };
