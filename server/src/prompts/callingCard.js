/**
 * Persona Calling Card — Aux prompt builder, reply sanitizer & zero-cost fallback
 * (MEM-01, docs/design/MEMORY_SYSTEM_DESIGN.md D5).
 *
 * A Calling card is a concise internal "who they are" summary of a Persona used
 * by `browse_solier` (`MEM-06`) and future Sub-agents (`SA-*`) so colleagues and
 * the system recognize who else is in the study without injecting raw prompt text
 * or meta-instructions, and NEVER injected into the Persona's own `<main_persona>`.
 */

const CALLING_CARD_MAX = 1200;
const MAX_DOSSIER_CHARS = 12000;

const CALLING_CARD_SYSTEM_PROMPT = [
  "You write a concise internal 'calling card' summarizing an AI persona inside Solier.",
  'Other personas and internal directories read this summary to understand who this colleague is.',
  '',
  'Rules:',
  '- Write 2 to 4 crisp sentences (aim for 220 to 480 characters) in third person.',
  '- Distill WHO they are: their role or background, temperament, areas of strength or curiosity, and how they carry themselves with others.',
  '- Omit all meta-instructions, prompt-engineering rules, formatting constraints, response-length caps, tool protocols, or avatar expression instructions.',
  '- Write in the primary language of the character sheet (default to English if mixed or minimal).',
  '- Output plain prose only — no headings, bullet lists, quotation marks, markdown fences, or preamble like "Calling card:".',
].join('\n');

function clip(text, max) {
  const s = String(text == null ? '' : text).trim();
  if (s.length <= max) return s;
  const slice = s.slice(0, max);
  const lastBreak = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\n'));
  const cut = lastBreak > max / 2 ? slice.slice(0, lastBreak) : slice;
  return `${cut.trimEnd()}…`;
}

function humanizeTraitId(id) {
  const raw = String(id || '').trim().replace(/_/g, ' ');
  if (!raw) return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Build a character dossier from a persona record (or live editor snapshot) for
 * the Aux calling-card pass. Returns `''` when the persona has no meaningful
 * character material beyond a bare display name.
 *
 * @param {Object} input
 * @returns {string}
 */
function buildPersonaDossier({
  name = '',
  roleLabel = '',
  tagline = '',
  profile = {},
  sections = {},
  traits = {},
  systemPrompt = '',
  assembledPrompt = '',
} = {}) {
  const lines = [];
  const cleanRole = String(roleLabel || '').trim();
  const cleanTagline = String(tagline || '').trim();
  const assembled = String(assembledPrompt || '').trim();

  if (cleanRole) lines.push(`Role badge: ${cleanRole}`);
  if (cleanTagline) lines.push(`Tagline: ${cleanTagline}`);

  if (assembled) {
    lines.push(assembled);
  } else {
    const prof = profile && typeof profile === 'object' ? profile : {};
    const profileOrder = [
      ['fullName', 'Full name'],
      ['role', 'Role / Occupation'],
      ['gender', 'Gender / Sex'],
      ['age', 'Age'],
      ['identity', 'Identity'],
      ['language', 'Language & culture'],
      ['appearance', 'Appearance'],
    ];
    const profLines = [];
    for (const [key, label] of profileOrder) {
      const val = typeof prof[key] === 'string' ? prof[key].trim() : '';
      if (val) profLines.push(`- ${label}: ${val}`);
    }
    if (profLines.length > 0) {
      lines.push(`## Profile\n${profLines.join('\n')}`);
    }

    const secObj = sections && typeof sections === 'object' ? sections : {};
    const traitObj = traits && typeof traits === 'object' ? traits : {};
    const sectionOrder = [
      ['personality', 'Personality'],
      ['speech', 'Voice'],
      ['expertise', 'Expertise'],
      ['relationship', 'Relationship'],
      ['backstory', 'Background'],
    ];
    for (const [secId, heading] of sectionOrder) {
      const picks = Array.isArray(traitObj[secId]) ? traitObj[secId] : [];
      const traitBullets = picks
        .filter((p) => p && typeof p.id === 'string')
        .map((p) => (typeof p.text === 'string' && p.text.trim()
          ? `- ${humanizeTraitId(p.id)}: ${p.text.trim()}`
          : `- ${humanizeTraitId(p.id)}`))
        .filter(Boolean);
      const freeText = typeof secObj[secId] === 'string' ? secObj[secId].trim() : '';
      const combined = [...traitBullets, freeText].filter(Boolean).join('\n');
      if (combined) {
        lines.push(`## ${heading}\n${combined}`);
      }
    }

    const general = String(systemPrompt || '').trim();
    if (general) {
      lines.push(`## General guidance\n${general}`);
    }
  }

  if (lines.length === 0) return '';

  const cleanName = String(name || '').trim() || 'Unnamed Persona';
  return clip(`Name: ${cleanName}\n\n${lines.join('\n\n')}`, MAX_DOSSIER_CHARS);
}

/**
 * Build `{ system, messages }` for an Aux `persona_card` generation call.
 * Returns `null` when the persona has no character content to summarize.
 *
 * @param {Object} input
 * @returns {{ system: string, messages: Array<{role: string, content: string}> } | null}
 */
function buildCallingCardRequest(input = {}) {
  const dossier = buildPersonaDossier(input);
  if (!dossier) return null;

  return {
    system: CALLING_CARD_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: `<character_sheet>\n${dossier}\n</character_sheet>\n\nWrite this persona's internal calling card:`,
      },
    ],
  };
}

/**
 * Clean up an Aux model's calling-card reply into plain bounded prose.
 *
 * @param {string} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizeCallingCardReply(raw, maxLen = CALLING_CARD_MAX) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) return '';

  // Strip markdown code fences if wrapped
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/u, '$1').trim();
  // Strip leading "Calling card:" / "**Calling card:**" / "**Calling card**:" preamble
  text = text.replace(/^[*_]*\s*calling\s+card\s*[*_]*\s*[:\-–—]\s*[*_]*\s*/iu, '').trim();
  // Strip outer quotation marks when the entire paragraph was quoted
  if (
    (text.startsWith('"') && text.endsWith('"') && text.slice(1, -1).indexOf('"') === -1)
    || (text.startsWith('“') && text.endsWith('”') && text.slice(1, -1).indexOf('”') === -1)
  ) {
    text = text.slice(1, -1).trim();
  }
  // Collapse excessive blank lines into single spaces so the card reads cleanly
  text = text.replace(/\s*\r?\n+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();

  if (text.length > maxLen) {
    text = clip(text, maxLen);
  }
  return text;
}

/**
 * Server-side zero-cost Calling card fallback builder (mirrors
 * `buildPersonaCallingCardFallback` in `js/persona-sections.js` for `MEM-06`
 * `browse_solier` directory listings when `persona.calling_card` is empty).
 *
 * @param {Object} persona - DAL or API persona record
 * @param {(traitId: string) => string} [resolveTraitLabel] - optional trait label resolver
 * @returns {string}
 */
function buildServerCallingCardFallback(persona, resolveTraitLabel = null) {
  if (!persona || typeof persona !== 'object') return '';

  const parts = [];
  const roleLabel = String(persona.roleLabel ?? persona.role_label ?? '').trim();
  const tagline = String(persona.tagline ?? '').trim();
  const prof = (persona.profile && typeof persona.profile === 'object') ? persona.profile : {};

  const profRole = typeof prof.role === 'string' ? prof.role.trim() : '';
  const headerBits = [];
  if (roleLabel && (!profRole || profRole.toLowerCase() !== roleLabel.toLowerCase())) {
    headerBits.push(roleLabel);
  }
  if (tagline) {
    headerBits.push(tagline);
  }
  if (headerBits.length > 0) {
    parts.push(headerBits.join(' — '));
  }

  // Filled Basic details (excluding Appearance, which is visual avatar detail)
  const detailPairs = [
    ['Full name', prof.fullName],
    ['Role', profRole],
    ['Identity', prof.identity],
    ['Gender', prof.gender],
    ['Age', prof.age],
    ['Language & culture', prof.language],
  ];
  const detailBits = [];
  for (const [label, val] of detailPairs) {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean) detailBits.push(`${label}: ${clean}`);
  }
  if (detailBits.length > 0) {
    parts.push(detailBits.join(' · '));
  }

  // Picked Personality traits + Personality free-text
  const traitsObj = (persona.traits && typeof persona.traits === 'object') ? persona.traits : {};
  const personalityPicks = Array.isArray(traitsObj.personality) ? traitsObj.personality : [];
  const chipLabels = [];
  for (const pick of personalityPicks) {
    if (!pick || typeof pick.id !== 'string') continue;
    if (typeof pick.text === 'string' && pick.text.trim()) {
      const lbl = resolveTraitLabel ? resolveTraitLabel(pick.id) : humanizeTraitId(pick.id);
      chipLabels.push(lbl ? `${lbl} (${pick.text.trim()})` : pick.text.trim());
    } else {
      const lbl = resolveTraitLabel ? resolveTraitLabel(pick.id) : humanizeTraitId(pick.id);
      if (lbl) chipLabels.push(lbl);
    }
  }
  const sectionsObj = (persona.sections && typeof persona.sections === 'object') ? persona.sections : {};
  const personalityFree = typeof sectionsObj.personality === 'string' ? sectionsObj.personality.trim() : '';

  if (chipLabels.length > 0 && personalityFree) {
    parts.push(`Personality: ${chipLabels.join(', ')}. ${personalityFree}`);
  } else if (chipLabels.length > 0) {
    parts.push(`Personality: ${chipLabels.join(', ')}`);
  } else if (personalityFree) {
    parts.push(`Personality: ${personalityFree}`);
  }

  return clip(parts.join(' | '), CALLING_CARD_MAX);
}

module.exports = {
  CALLING_CARD_MAX,
  CALLING_CARD_SYSTEM_PROMPT,
  buildPersonaDossier,
  buildCallingCardRequest,
  sanitizeCallingCardReply,
  buildServerCallingCardFallback,
};
