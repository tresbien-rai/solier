/**
 * Persona sections — the vocabulary, and the assembly (PS-01)
 *
 * A persona used to be one "System Prompt" textarea. That is fine once you know
 * what a system prompt wants, and a blank page before you do — someone arriving
 * with a clear idea of their character still has to invent a structure to put it
 * in. These sections are that structure, offered rather than imposed: named
 * boxes that say what is worth writing, with an escape hatch for everything
 * else.
 *
 * WHY THIS IS A FIXED VOCABULARY, UNLIKE PROFILE SECTIONS
 *
 * Profile sections are the user's own arbitrary topics, so they are
 * add/rename/reorder. These are scaffolding, and scaffolding you have to design
 * yourself is just a blank page with extra steps. The set is fixed, the order is
 * fixed, and `general` absorbs anything that does not fit.
 *
 * WHY ASSEMBLY LIVES ON THE CLIENT
 *
 * The client has always composed the persona prompt and sent it as
 * `systemPrompt` (js/chat/send.js); the server never reads personas.system_prompt
 * for a chat. Moving assembly server-side would mean changing every send path to
 * stop sending it, for no gain — so this stays where the seam already is, in ONE
 * function that every caller goes through.
 *
 * WHY MARKDOWN HEADINGS AND NOT XML
 *
 * Tessera already distinguishes the two: XML-ish tags (`<session_state>`,
 * `<active_files>`, `<scratchpad>`) mark DATA the model consults, and prose under
 * Markdown headings marks INSTRUCTIONS it follows. A persona is emphatically the
 * second kind. Wrapping it in tags would file it with the reference material,
 * which is the opposite of what a block about embodiment wants.
 */

import { t, SUPPORTED_LOCALE_CODES } from './i18n.js';
import { traitLines, findTrait } from './persona-traits.js';

/**
 * Optional character-sheet profile fields, assembled into `## Profile` at the
 * very top of `<main_persona>` (ahead of Personality). Every field is optional;
 * blank fields are omitted, and an empty profile emits no heading at all.
 */
export const PERSONA_PROFILE_FIELDS = [
    {
        id: 'fullName',
        label: 'Full name',
        labelKey: 'persona.profileField.fullNameLabel',
        width: 'half',
        type: 'text',
        localized: true,
        placeholder: 'e.g., Solier, Dr. Clara Vance',
        placeholderKey: 'persona.profileField.fullNamePlaceholder',
    },
    {
        id: 'gender',
        label: 'Gender / Sex',
        labelKey: 'persona.profileField.genderLabel',
        width: 'half',
        type: 'text',
        placeholder: 'e.g., Woman (she/her), Male, Non-binary',
        placeholderKey: 'persona.profileField.genderPlaceholder',
    },
    {
        id: 'age',
        label: 'Age',
        labelKey: 'persona.profileField.ageLabel',
        width: 'half',
        type: 'text',
        placeholder: 'e.g., 28, late 30s, ageless',
        placeholderKey: 'persona.profileField.agePlaceholder',
    },
    {
        id: 'role',
        label: 'Role / Occupation',
        labelKey: 'persona.profileField.roleLabel',
        width: 'half',
        type: 'text',
        placeholder: 'e.g., Senior archivist, detective, tutor',
        placeholderKey: 'persona.profileField.rolePlaceholder',
    },
    {
        id: 'identity',
        label: 'Identity',
        labelKey: 'persona.profileField.identityLabel',
        width: 'half',
        type: 'text',
        hint: 'Species, nature, nationality, or what they are.',
        hintKey: 'persona.profileField.identityHint',
        placeholder: 'e.g., Human, Android, Talking black cat',
        placeholderKey: 'persona.profileField.identityPlaceholder',
    },
    {
        id: 'language',
        label: 'Language & culture',
        labelKey: 'persona.profileField.languageLabel',
        width: 'half',
        type: 'text',
        placeholder: 'e.g., Speaks English with occasional Korean idioms; Seoul café sensibility',
        placeholderKey: 'persona.profileField.languagePlaceholder',
    },
    {
        id: 'appearance',
        label: 'Appearance',
        labelKey: 'persona.profileField.appearanceLabel',
        width: 'full',
        type: 'textarea',
        rows: 2,
        placeholder: 'Visual details matching their avatar — e.g., Warm amber eyes, ink-stained fingers, oversized cream cardigan',
        placeholderKey: 'persona.profileField.appearancePlaceholder',
    },
];

/** Every profile field id, for validation and DOM reading. */
export const PERSONA_PROFILE_FIELD_IDS = PERSONA_PROFILE_FIELDS.map((f) => f.id);

/**
 * The trimmed value of one profile field.
 * @param {Object} persona
 * @param {string} id - a PERSONA_PROFILE_FIELD_IDS entry
 * @returns {string}
 */
export function profileFieldValue(persona, id) {
    const profile = (persona && persona.profile) || {};
    return typeof profile[id] === 'string' ? profile[id].trim() : '';
}

function formatPersonaFullName(persona) {
    const canonical = profileFieldValue(persona, 'fullName');
    const meta = persona && persona.localizedMeta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return canonical;
    const seen = new Set();
    if (canonical) seen.add(canonical.toLowerCase());
    const aliases = [];
    for (const code of SUPPORTED_LOCALE_CODES) {
        const raw = meta[code]?.fullName;
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(trimmed);
    }
    if (aliases.length === 0) return canonical;
    if (!canonical) return aliases.join(', ');
    return `${canonical} (${aliases.join(', ')})`;
}

/**
 * How many profile fields have non-empty values.
 * @param {Object} persona
 * @returns {number}
 */
export function profileFieldCount(persona) {
    return PERSONA_PROFILE_FIELDS.filter((f) => {
        if (f.id === 'fullName') return Boolean(formatPersonaFullName(persona));
        return Boolean(profileFieldValue(persona, f.id));
    }).length;
}

/**
 * The body of `## Profile` as it goes into the prompt: `- Label: Value` bullets
 * for filled fields in vocabulary order. Returns '' when nothing is filled.
 * @param {Object} persona
 * @returns {string}
 */
export function profileBody(persona) {
    const lines = [];
    for (const field of PERSONA_PROFILE_FIELDS) {
        const value = field.id === 'fullName'
            ? formatPersonaFullName(persona)
            : profileFieldValue(persona, field.id);
        if (!value) continue;
        lines.push(`- ${field.label}: ${value}`);
    }
    return lines.join('\n');
}

/**
 * The sections, in assembly order.
 *
 * Order is deliberate: the behaviour-shaping parts come first and Background
 * (`backstory`) sits late, because lore is reliably the longest thing anyone writes and a
 * three-hundred-word history should not bury a two-line voice instruction.
 *
 * `general` is last and is NOT a leftovers bin — it is the escape hatch that
 * keeps the scaffolding from being a cage, and it is the section every existing
 * persona already has (see `generalOf`).
 *
 * `placeholder` is the part that actually teaches. The heading tells someone
 * which box to type in; the example tells them what good looks like, and it is
 * the cheapest thing here to iterate on.
 */
export const PERSONA_SECTIONS = [
    {
        id: 'personality',
        label: 'Personality',
        labelKey: 'persona.section.personalityLabel',
        heading: 'Personality',
        help: 'Temperament, disposition, and sense of humor — how they carry themselves beneath the task.',
        helpKey: 'persona.section.personalityHelp',
        placeholder: 'Dry and unflappable. Amused by chaos rather than alarmed by it. Notices small absurdities and lets them sit without explaining the joke.',
        placeholderKey: 'persona.section.personalityPlaceholder',
    },
    {
        // The id stays `speech` while the label reads "Voice": the id is stored
        // data and renaming it would orphan every persona that has written one,
        // for a change nobody can see.
        id: 'speech',
        label: 'Voice',
        labelKey: 'persona.section.speechLabel',
        heading: 'Voice',
        help: 'Cadence, phrasing, and habits on the page. Concrete rules here hold up best over a long conversation.',
        helpKey: 'persona.section.speechHelp',
        placeholder: 'Measured, unhurried sentences. Uses plain words for hard things. Never opens with "Certainly!" or "Great question", and never hedges with "It depends" without saying on what.',
        placeholderKey: 'persona.section.speechPlaceholder',
    },
    {
        id: 'expertise',
        label: 'Expertise',
        labelKey: 'persona.section.expertiseLabel',
        heading: 'Expertise',
        help: 'What they know deeply, how they approach a problem, and what you come to them for.',
        helpKey: 'persona.section.expertiseHelp',
        placeholder: 'Deep in book design and editorial structure. Comfortable with code, though they read it as craft rather than engineering. Cares about trade-offs more than textbook rules.',
        placeholderKey: 'persona.section.expertisePlaceholder',
    },
    {
        id: 'relationship',
        label: 'Relationship',
        labelKey: 'persona.section.relationshipLabel',
        heading: 'Relationship',
        help: 'Who they are to you and how they treat you — the counterpart to your Profile.',
        helpKey: 'persona.section.relationshipHelp',
        placeholder: 'Treats the user as a sharp colleague, not a client. Pushes back plainly when their reasoning is thin, skips the praise, and remembers what they are trying to build.',
        placeholderKey: 'persona.section.relationshipPlaceholder',
    },
    {
        // The id stays `backstory` while the label reads "Background" (PT-01),
        // for the same reason as `speech` above: the id is stored data.
        // "Background" because not every assistant has a story — a profession,
        // a setting or a plain role belongs here too.
        id: 'backstory',
        label: 'Background',
        labelKey: 'persona.section.backstoryLabel',
        heading: 'Background',
        help: 'Where they come from — a profession, a setting, a life lived, or the world they inhabit.',
        helpKey: 'persona.section.backstoryHelp',
        placeholder: 'Spent fifteen years running a small letterpress shop before moving to digital tools, and still judges every layout by how it would look on cotton paper.',
        placeholderKey: 'persona.section.backstoryPlaceholder',
    },
    {
        id: 'general',
        label: 'General guidance',
        labelKey: 'persona.section.generalLabel',
        heading: 'General guidance',
        help: 'Anything that doesn\'t fit the sections above — habits, boundaries, formatting rules — or the entire persona if you prefer writing in one place.',
        helpKey: 'persona.section.generalHelp',
        placeholder: 'Keep replies under three paragraphs unless asked for depth. When reviewing drafts, quote the exact line before suggesting a cut.',
        placeholderKey: 'persona.section.generalPlaceholder',
    },
];

export function getProfileFieldLabel(f) {
    return f?.labelKey ? t(f.labelKey, {}, f.label || '') : (f?.label || '');
}

export function getProfileFieldHint(f) {
    return f?.hintKey ? t(f.hintKey, {}, f.hint || '') : (f?.hint || '');
}

export function getProfileFieldPlaceholder(f) {
    return f?.placeholderKey ? t(f.placeholderKey, {}, f.placeholder || '') : (f?.placeholder || '');
}

export function getPersonaSectionLabel(s) {
    return s?.labelKey ? t(s.labelKey, {}, s.label || '') : (s?.label || '');
}

export function getPersonaSectionHelp(s) {
    return s?.helpKey ? t(s.helpKey, {}, s.help || '') : (s?.help || '');
}

export function getPersonaSectionPlaceholder(s) {
    return s?.placeholderKey ? t(s.placeholderKey, {}, s.placeholder || '') : (s?.placeholder || '');
}

/**
 * Localized group heading for the Trait Picker UI (prompt assembly stays English).
 * @param {{ id?: string, name?: string }} group
 * @returns {string}
 */
export function getTraitGroupName(group) {
    return group?.id ? t(`traits.groups.${group.id}`, {}, group.name || '') : (group?.name || '');
}

/**
 * Localized trait label for UI tags, edit bars, and the Trait Picker.
 * Unknown traits keep their stored label/id untouched.
 * @param {string|{ id?: string, label?: string, known?: boolean }} traitOrId
 * @param {string|null} [sectionId]
 * @returns {string}
 */
export function getTraitLabel(traitOrId, sectionId = null) {
    if (traitOrId && typeof traitOrId === 'object') {
        if (traitOrId.known === false) return traitOrId.label || traitOrId.id || '';
        const id = traitOrId.id || '';
        const fallback = traitOrId.label || id;
        return id ? t(`traits.items.${id}.label`, {}, fallback) : fallback;
    }
    const id = typeof traitOrId === 'string' ? traitOrId : '';
    if (!id) return '';
    const found = sectionId ? findTrait(sectionId, id) : null;
    const fallback = found ? found.trait.label : id;
    return t(`traits.items.${id}.label`, {}, fallback);
}

/**
 * Localized picker description for a trait (prompt assembly continues to use
 * `trait.text` in English so persona prompts stay invariant).
 * @param {{ id?: string, text?: string }} trait
 * @returns {string}
 */
export function getTraitHint(trait) {
    return trait?.id ? t(`traits.items.${trait.id}.hint`, {}, trait.text || '') : (trait?.text || '');
}

/** Every section id, for validation and iteration. */
export const PERSONA_SECTION_IDS = PERSONA_SECTIONS.map((s) => s.id);

/** Section ids that live in `persona.sections`; `general` lives in systemPrompt. */
export const AUTHORED_SECTION_IDS = PERSONA_SECTION_IDS.filter((id) => id !== 'general');

/**
 * The general-guidance text for a persona.
 *
 * It is `persona.systemPrompt` — the original column, repurposed rather than
 * migrated. Every persona written before PS-01 has its whole character in
 * there, and reading it as "the general section" means an upgrade moves no data
 * and reshapes nobody's character.
 *
 * @param {Object} persona
 * @returns {string}
 */
export function generalOf(persona) {
    return (persona && persona.systemPrompt) || '';
}

/**
 * The text of one section, wherever it happens to live.
 * @param {Object} persona
 * @param {string} id - a PERSONA_SECTION_IDS entry
 * @returns {string}
 */
export function sectionText(persona, id) {
    if (id === 'general') return generalOf(persona);
    const sections = (persona && persona.sections) || {};
    return typeof sections[id] === 'string' ? sections[id] : '';
}

/**
 * The body of one section as it goes into the prompt: the picked traits as a
 * character-sheet bullet list (`- Label: Text`), in pick order, then the
 * section's own free text as a paragraph of its own. Either may be absent.
 *
 * @param {Object} persona
 * @param {string} id - a PERSONA_SECTION_IDS entry
 * @returns {string} '' when the section has neither
 */
export function sectionBody(persona, id) {
    const traits = traitLines(persona, id).join('\n');
    const own = sectionText(persona, id).trim();
    return [traits, own].filter(Boolean).join('\n\n');
}

/**
 * Assemble a persona's sections into the prompt text sent as `systemPrompt`.
 *
 * Empty sections are never emitted — no heading, no blank line. A persona that
 * uses one box produces one heading and its text; a persona that uses all six
 * produces six. A section counts as filled when it has picked traits, its own
 * text, or both (see `sectionBody`).
 *
 * Headings are always emitted, including for a lone section. The alternative
 * considered was emitting bare prose until a second section appears, which
 * would have kept existing personas byte-identical; it was rejected because a
 * prompt whose shape changes the moment you fill in a second box is harder to
 * reason about than one that always looks the same. The cost is that personas
 * written before PS-01 gain a `## General guidance` heading they did not have.
 *
 * @param {Object} persona
 * @returns {string} the assembled persona prompt, or '' if nothing is written
 */
export function assemblePersonaPrompt(persona) {
    const parts = [];
    const profile = profileBody(persona);
    if (profile) parts.push(`## Profile\n${profile}`);
    for (const section of PERSONA_SECTIONS) {
        const text = sectionBody(persona, section.id);
        if (!text) continue;
        parts.push(`## ${section.heading}\n${text}`);
    }
    return parts.join('\n\n');
}

/**
 * How many sections a persona has actually filled, with profile fields, traits, or text.
 * Used by the editor to decide whether to show the scaffolding expanded.
 * @param {Object} persona
 * @returns {number}
 */
export function filledSectionCount(persona) {
    const profileCount = profileBody(persona) ? 1 : 0;
    return profileCount + PERSONA_SECTIONS.filter((s) => sectionBody(persona, s.id)).length;
}

/** Maximum character length of a Persona's internal Calling card (MEM-01). */
export const CALLING_CARD_MAX = 1200;

/**
 * Derive a zero-token-cost internal Calling card fallback from a Persona's
 * filled Basic details (excluding visual Appearance), Role/Tagline, and picked
 * Personality trait chips + Personality free-text (MEM-01, MEMORY_SYSTEM_DESIGN.md D5).
 *
 * Deliberately never includes meta-instructions (`General guidance`) or raw
 * formatting rules, and is never injected into `<main_persona>`.
 *
 * @param {Object|null} persona
 * @returns {string}
 */
export function buildPersonaCallingCardFallback(persona) {
    if (!persona || typeof persona !== 'object') return '';

    const parts = [];
    const roleLabel = typeof persona.roleLabel === 'string' ? persona.roleLabel.trim() : '';
    const tagline = typeof persona.tagline === 'string' ? persona.tagline.trim() : '';
    const profRole = profileFieldValue(persona, 'role');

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

    // Filled Basic details (excluding `appearance`, which is visual portrait detail)
    const detailDefs = [
        ['fullName', 'Full name'],
        ['role', 'Role'],
        ['identity', 'Identity'],
        ['gender', 'Gender'],
        ['age', 'Age'],
        ['language', 'Language & culture'],
    ];
    const detailBits = [];
    for (const [id, label] of detailDefs) {
        const val = id === 'fullName'
            ? formatPersonaFullName(persona)
            : profileFieldValue(persona, id);
        if (val) detailBits.push(`${label}: ${val}`);
    }
    if (detailBits.length > 0) {
        parts.push(detailBits.join(' · '));
    }

    // Picked Personality traits + Personality free-text
    const rawPicks = Array.isArray(persona.traits?.personality) ? persona.traits.personality : [];
    const chipLabels = [];
    const seen = new Set();
    for (const pick of rawPicks) {
        if (!pick || typeof pick.id !== 'string' || seen.has(pick.id)) continue;
        seen.add(pick.id);
        const found = findTrait('personality', pick.id);
        const label = found?.trait?.label || '';
        const customText = typeof pick.text === 'string' ? pick.text.trim() : '';
        if (customText) {
            chipLabels.push(label ? `${label} (${customText})` : customText);
        } else if (label) {
            chipLabels.push(label);
        }
    }
    const personalityFree = sectionText(persona, 'personality').trim();

    if (chipLabels.length > 0 && personalityFree) {
        parts.push(`Personality: ${chipLabels.join(', ')}. ${personalityFree}`);
    } else if (chipLabels.length > 0) {
        parts.push(`Personality: ${chipLabels.join(', ')}`);
    } else if (personalityFree) {
        parts.push(`Personality: ${personalityFree}`);
    }

    const joined = parts.join(' | ').trim();
    if (joined.length <= CALLING_CARD_MAX) return joined;
    return `${joined.slice(0, CALLING_CARD_MAX - 1).trimEnd()}…`;
}

/**
 * Resolve a Persona's effective internal Calling card: explicit authored /
 * Aux-generated `callingCard` when present, else the zero-cost fallback.
 *
 * @param {Object|null} persona
 * @returns {{ text: string, source: 'custom'|'fallback'|'empty' }}
 */
export function resolvePersonaCallingCard(persona) {
    const explicit = typeof persona?.callingCard === 'string' ? persona.callingCard.trim() : '';
    if (explicit) {
        return { text: explicit.slice(0, CALLING_CARD_MAX), source: 'custom' };
    }
    const fallback = buildPersonaCallingCardFallback(persona);
    if (fallback) {
        return { text: fallback, source: 'fallback' };
    }
    return { text: '', source: 'empty' };
}
