/**
 * Aux Memory Extraction & Tidy Prompt Builders + Structured Reply Parsers
 * (`MEM-04`, docs/design/MEMORY_SYSTEM_DESIGN.md D3).
 *
 * Powers two background/maintenance operations:
 *   1. `memory_extract`: post-chat Aux distillation receiving the Persona's
 *      character sheet so relational nuance isn't flattened, routing enduring
 *      container-agnostic facts to Persona General while keeping project/workspace
 *      specifics inside their active container (and never promoting anything out
 *      of a `Locked` container).
 *   2. `memory_tidy`: consolidation pass merging duplicate topics, retiring
 *      superseded time-bound notes, and sharpening 1-line `<memory_index>` summaries.
 */

const { buildPersonaDossier } = require('./callingCard');

const MAX_EXTRACT_OPS = 5;
const MAX_TIDY_OPS = 25;
const MAX_TRANSCRIPT_CHARS = 24000;
const MAX_EXISTING_TOPIC_BODY_CHARS = 1200;

const MEMORY_EXTRACT_SYSTEM_PROMPT = [
  'You maintain the indexed Memory Library for an AI persona and collaboration study inside Solier.',
  'Review `<new_turns>` from a conversation alongside `<character_sheet>`, `<existing_topics>`, and `<already_saved_in_turn>`, and decide whether any durable memory topics should be created, updated, or retired.',
  '',
  'Core principles:',
  '- High signal only: most routine turns (casual small talk, one-off Q&A, transient debugging, temporary drafts) require ZERO memory writes. Return `{"operations": []}` whenever nothing enduring changed.',
  '- Never duplicate: if `<existing_topics>` or `<already_saved_in_turn>` already captures a fact, return no operation for it. When enriching or correcting an existing subject, prefer `"action": "update"` on that topic\'s `id` rather than creating a second overlapping topic.',
  '- Preserve character lens: for `"persona"`, `"workspace_personal"`, and `"project_personal"` scopes, reflect the Persona\'s relationship dynamic and perspective from `<character_sheet>` without copying raw prompt rules.',
  '- Strict scope routing (anti-bleed):',
  '  * `"persona"` (Persona General): ONLY enduring, container-agnostic user preferences, biography, habits, and relationship milestones with this Persona. Never place project-specific specs, deadlines, code details, or container lore in `"persona"`.',
  '  * `"workspace"` / `"project"` (Container Shared): architectural decisions, domain conventions, ongoing work, lore, or team rules shared across all Personas in that container. Write clearly and neutrally.',
  '  * `"workspace_personal"` / `"project_personal"` (Container Personal): role-specific reminders meant solely for this Persona inside the active container.',
  '- Only use scopes listed in `<allowed_scopes>`. Never invent other scopes.',
  '- Never store API keys, passwords, tokens, or raw secrets.',
  '- Match the primary language used by the user and persona in the conversation.',
  '',
  'Output format — respond with ONLY a valid JSON object (no markdown fences, no commentary):',
  '{',
  '  "operations": [',
  '    {',
  '      "action": "create" | "update" | "delete",',
  '      "scope": "<one of allowed_scopes>",',
  '      "id": "<existing topic id or slug; required for update/delete>",',
  '      "title": "<concise topic title, <= 120 chars>",',
  '      "summary": "<single-line table-of-contents summary, <= 240 chars>",',
  '      "content": "<distilled markdown body with concrete facts, <= 8000 chars>"',
  '    }',
  '  ]',
  '}',
].join('\n');

const MEMORY_TIDY_SYSTEM_PROMPT = [
  'You tidy and consolidate a single memory bucket inside Solier\'s indexed Memory Library.',
  'Your job is to merge duplicate or heavily overlapping topics, retire clearly superseded/expired time-bound notes, and sharpen 1-line `<memory_index>` summaries without losing any still-valid facts.',
  '',
  'Rules:',
  '- Conservative preservation: never discard distinct, still-true facts, names, preferences, decisions, or relational details. When merging Topic B into Topic A, fold ALL distinct details from both into Topic A via `"action": "update"` (`id`: Topic A\'s `id`) and emit `"action": "delete"` (`id`: Topic B\'s `id`).',
  '- Sharpen `summary`: every updated topic must have a crisp single-line `summary` (`<= 240` chars) suitable for a compact table of contents.',
  '- No churn: if the topics in `<topics>` are already distinct, well-organized, and have clear 1-line summaries, return `{"operations": []}`.',
  '- Only reference exact `id` values present in `<topics>`. Do not invent new IDs.',
  '- Match the language of each topic.',
  '',
  'Output format — respond with ONLY a valid JSON object (no markdown fences, no commentary):',
  '{',
  '  "operations": [',
  '    {',
  '      "action": "update" | "delete",',
  '      "id": "<exact existing topic id>",',
  '      "title": "<concise topic title for update, <= 120 chars>",',
  '      "summary": "<single-line index summary for update, <= 240 chars>",',
  '      "content": "<consolidated markdown body for update, <= 8000 chars>"',
  '    }',
  '  ]',
  '}',
].join('\n');

function clipText(str, maxChars) {
  const s = String(str == null ? '' : str).trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extract plain readable text from a stored message (`content` string or multimodal blocks).
 * @param {Object} msg
 * @returns {string}
 */
function extractMessageText(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Collect inline `save_memory` tool writes already executed by the main model in `messages`.
 * @param {Array<Object>} messages
 * @returns {string[]}
 */
function collectInTurnMemorySaves(messages = []) {
  const lines = [];
  for (const m of messages) {
    if (!Array.isArray(m?.attachments)) continue;
    for (const att of m.attachments) {
      if (!att || att.tool !== 'save_memory' || att.undone) continue;
      const action = att.memoryAction || 'save';
      const scope = att.memoryScope || 'persona';
      const title = att.topicTitle || att.topicSlug || att.topicId || 'untitled';
      lines.push(`- ${action} [${scope}] "${title}"${att.topicId ? ` (id: ${att.topicId})` : ''}`);
    }
  }
  return lines;
}

function formatMessagesForPrompt(messages = [], { userName = 'User', personaName = 'Assistant', maxChars = MAX_TRANSCRIPT_CHARS } = {}) {
  const chunks = [];
  let total = 0;
  // Walk backwards so if the transcript is huge we always keep the newest turns intact.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = extractMessageText(m);
    if (!text) continue;
    const speaker = m.role === 'user' ? (userName || 'User') : (personaName || 'Assistant');
    const entry = `[${speaker}]:\n${clipText(text, 6000)}`;
    if (chunks.length > 0 && total + entry.length > maxChars) break;
    chunks.push(entry);
    total += entry.length + 2;
  }
  return chunks.reverse().join('\n\n');
}

function formatTopicListForPrompt(topics = []) {
  if (!Array.isArray(topics) || topics.length === 0) return 'none';
  return topics.map((t) => {
    const body = clipText(t.content || '', MAX_EXISTING_TOPIC_BODY_CHARS);
    return [
      `- id: ${t.id} | slug: ${t.slug} | title: ${t.title}`,
      `  summary: ${t.summary || t.title}`,
      ...(body ? [`  content: ${body.replace(/\n/g, '\n    ')}`] : []),
    ].join('\n');
  }).join('\n');
}

/**
 * Tolerantly parse a JSON object from an LLM response (stripping optional markdown
 * fences or surrounding prose around the outer `{ ... }` block).
 * @param {string} rawText
 * @returns {Object|null}
 */
function extractJsonObject(rawText) {
  const text = String(rawText == null ? '' : rawText).trim();
  if (!text) return null;

  // 1. Try parsing the raw response directly first (preserves any ```code``` blocks inside JSON strings).
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {
    // Fall through.
  }

  // 2. If the entire reply is wrapped in outer ```json ... ``` fences, strip only the outer wrapper.
  const outerFenced = text.match(/^```(?:json)?\s*([\s\S]*)\s*```$/i);
  if (outerFenced && outerFenced[1]) {
    try {
      const inner = JSON.parse(outerFenced[1].trim());
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
    } catch {
      // Fall through to string-aware balanced-brace scan.
    }
  }

  // 3. String-aware balanced-brace scan across candidate `{` positions (skips incidental `{...}` in leading prose).
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
          } catch {
            // Not valid JSON (e.g. `{draft}` in leading prose); try the next `{`.
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Build `{ system, messages }` for post-chat Aux `memory_extract`.
 */
function buildMemoryExtractRequest({
  persona = null,
  userName = '',
  workspace = null,
  project = null,
  isContainerLocked = false,
  allowedScopes = [],
  existingTopics = {},
  priorMessages = [],
  newMessages = [],
} = {}) {
  const personaName = persona?.name || 'Assistant';
  const cleanUser = String(userName || '').trim() || 'User';
  const transcript = formatMessagesForPrompt(newMessages, { userName: cleanUser, personaName });
  if (!transcript || allowedScopes.length === 0) return null;

  const dossier = persona
    ? buildPersonaDossier({
        name: persona.name,
        roleLabel: persona.role_label || persona.roleLabel || '',
        tagline: persona.tagline || '',
        profile: persona.profile,
        sections: persona.sections,
        traits: persona.traits,
        systemPrompt: persona.system_prompt ?? persona.systemPrompt ?? '',
      })
    : '';

  const contextNotes = [];
  if (workspace) {
    contextNotes.push(`Active Workspace: "${workspace.name}"${workspace.is_locked === 1 ? ' (LOCKED — keep all facts strictly inside container notes; Persona General promotion is blocked)' : ''}`);
  }
  if (project) {
    contextNotes.push(`Active Project: "${project.name}"${project.is_locked === 1 ? ' (LOCKED — keep all facts strictly inside container notes; Persona General promotion is blocked)' : ''}`);
  }
  if (!workspace && !project) {
    contextNotes.push('Home: Unfiled personal conversation');
  }
  if (isContainerLocked) {
    contextNotes.push('LOCKED CONTAINER GUARDRAIL: `"persona"` scope is strictly forbidden for this session.');
  }

  const existingBlocks = [];
  if (allowedScopes.includes('persona')) {
    existingBlocks.push(`### scope: "persona" (Persona General)\n${formatTopicListForPrompt(existingTopics.persona)}`);
  }
  if (allowedScopes.includes('workspace') || allowedScopes.includes('workspace_personal')) {
    existingBlocks.push(`### scope: "workspace" / "workspace_personal"\n${formatTopicListForPrompt(existingTopics.workspace)}`);
  }
  if (allowedScopes.includes('project') || allowedScopes.includes('project_personal')) {
    existingBlocks.push(`### scope: "project" / "project_personal"\n${formatTopicListForPrompt(existingTopics.project)}`);
  }

  const alreadySaved = collectInTurnMemorySaves(newMessages);
  const priorText = priorMessages.length > 0
    ? formatMessagesForPrompt(priorMessages.slice(-4), { userName: cleanUser, personaName, maxChars: 4000 })
    : '';

  const userBlocks = [
    `<session_context>\nUser: ${cleanUser}\nPersona: ${personaName}\n${contextNotes.join('\n')}\n</session_context>`,
    `<allowed_scopes>${JSON.stringify(allowedScopes)}</allowed_scopes>`,
  ];
  if (dossier) {
    userBlocks.push(`<character_sheet>\n${dossier}\n</character_sheet>`);
  }
  userBlocks.push(`<existing_topics>\n${existingBlocks.join('\n\n')}\n</existing_topics>`);
  userBlocks.push(
    `<already_saved_in_turn>\n${alreadySaved.length > 0 ? alreadySaved.join('\n') : 'none'}\n</already_saved_in_turn>`
  );
  if (priorText) {
    userBlocks.push(`<prior_context>\n${priorText}\n</prior_context>`);
  }
  userBlocks.push(`<new_turns>\n${transcript}\n</new_turns>`);
  userBlocks.push('Return the JSON object with `"operations"` now:');

  return {
    system: MEMORY_EXTRACT_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userBlocks.join('\n\n') }],
  };
}

/**
 * Parse and sanitize `memory_extract` JSON output into bounded operation descriptors.
 * @param {string} rawText
 * @returns {{ ok: boolean, operations: Array<Object> }}
 */
function parseMemoryExtractReply(rawText) {
  const obj = extractJsonObject(rawText);
  if (!obj || !Array.isArray(obj.operations)) {
    return { ok: false, operations: [] };
  }
  const ops = [];
  for (const item of obj.operations.slice(0, MAX_EXTRACT_OPS)) {
    if (!item || typeof item !== 'object') continue;
    const action = typeof item.action === 'string' ? item.action.trim().toLowerCase() : '';
    if (!['create', 'update', 'delete'].includes(action)) continue;
    const scope = typeof item.scope === 'string' ? item.scope.trim().toLowerCase() : '';
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const summary = typeof item.summary === 'string' ? item.summary.replace(/[\r\n\t]+/g, ' ').trim() : '';
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (action === 'create' && !title) continue;
    if ((action === 'update' || action === 'delete') && !id) continue;
    ops.push({ action, scope, id, title, summary, content });
  }
  return { ok: true, operations: ops };
}

/**
 * Build `{ system, messages }` for a `memory_tidy` consolidation pass over a single bucket.
 */
function buildMemoryTidyRequest({
  scopeLabel = 'Memory Library',
  persona = null,
  topics = [],
} = {}) {
  if (!Array.isArray(topics) || topics.length === 0) return null;

  const dossier = persona
    ? buildPersonaDossier({
        name: persona.name,
        roleLabel: persona.role_label || persona.roleLabel || '',
        tagline: persona.tagline || '',
        profile: persona.profile,
        sections: persona.sections,
        traits: persona.traits,
        systemPrompt: persona.system_prompt ?? persona.systemPrompt ?? '',
      })
    : '';

  const formattedTopics = topics.map((t) => [
    `<topic id="${t.id}" slug="${t.slug}">`,
    `Title: ${t.title}`,
    `Summary: ${t.summary || ''}`,
    `Content:\n${clipText(t.content || '', 3000)}`,
    '</topic>',
  ].join('\n')).join('\n\n');

  const userBlocks = [
    `<bucket_scope>${scopeLabel}</bucket_scope>`,
  ];
  if (dossier) {
    userBlocks.push(`<character_sheet>\n${dossier}\n</character_sheet>`);
  }
  userBlocks.push(`<topics count="${topics.length}">\n${formattedTopics}\n</topics>`);
  userBlocks.push('Return the JSON object with `"operations"` now:');

  return {
    system: MEMORY_TIDY_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userBlocks.join('\n\n') }],
  };
}

/**
 * Parse and sanitize `memory_tidy` JSON output into bounded `update` / `delete` descriptors.
 * @param {string} rawText
 * @returns {{ ok: boolean, operations: Array<Object> }}
 */
function parseMemoryTidyReply(rawText) {
  const obj = extractJsonObject(rawText);
  if (!obj || !Array.isArray(obj.operations)) {
    return { ok: false, operations: [] };
  }
  const ops = [];
  for (const item of obj.operations.slice(0, MAX_TIDY_OPS)) {
    if (!item || typeof item !== 'object') continue;
    const action = typeof item.action === 'string' ? item.action.trim().toLowerCase() : '';
    if (!['update', 'delete'].includes(action)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const title = typeof item.title === 'string' ? item.title.trim() : undefined;
    const summary = typeof item.summary === 'string' ? item.summary.replace(/[\r\n\t]+/g, ' ').trim() : undefined;
    const content = typeof item.content === 'string' ? item.content.trim() : undefined;
    ops.push({ action, id, title, summary, content });
  }
  return { ok: true, operations: ops };
}

module.exports = {
  MAX_EXTRACT_OPS,
  MAX_TIDY_OPS,
  MEMORY_EXTRACT_SYSTEM_PROMPT,
  MEMORY_TIDY_SYSTEM_PROMPT,
  extractMessageText,
  extractJsonObject,
  buildMemoryExtractRequest,
  parseMemoryExtractReply,
  buildMemoryTidyRequest,
  parseMemoryTidyReply,
};
