/**
 * Frozen `<memory_index>` Assembler (MEM-03, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D2, D6)
 *
 * Builds the compact Table of Contents injected once into the leading cached
 * Message-layer context turn (ahead of Conversation History, behind `CONTEXT_ACK`):
 *   1. Active Persona's General Memory (`## Your General Memory`)
 *   2. Active Workspace Notes (`## Workspace Notes: "…"`) — Shared + this Persona's Personal
 *   3. Active Project Notes (`## Project Notes: "…"`) — Shared + this Persona's Personal
 *   4. Locked Containers Footer (`## Locked Containers`) — container names ONLY (`[locked]`)
 *      for any locked Workspaces/Projects outside the active chat's home so the Persona
 *      knows they exist without seeing inside them.
 *
 * Follows Solier's absence rule (`SS-02`): active scopes with zero topics explicitly
 * emit `none yet` rather than vanishing silently.
 */

const dal = require('../db/dal');

/**
 * Sanitize a single-line string for safe inclusion inside `<memory_index>` lines
 * (collapses whitespace and strips XML tag brackets that could close `<memory_index>`).
 * @param {unknown} str
 * @returns {string}
 */
function cleanInline(str) {
  return String(str || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Subjective author attribution from the viewing Persona's perspective (D1):
 *   - User-authored -> `added by <userName>` (or `added by the user` when unnamed)
 *   - Active Persona -> `added by you`
 *   - Colleague Persona -> `added by <PersonaName>` (or `added by a former persona`)
 *
 * @param {Object} topic - Formatted memory topic row from `memoryDal`
 * @param {{ activePersonaId?: string|null, userName?: string }} [ctx]
 * @returns {string}
 */
function formatSubjectiveMemoryAuthor(topic, { activePersonaId = null, userName = '' } = {}) {
  if (!topic || topic.updatedByType === 'user') {
    const cleanUser = cleanInline(userName);
    return cleanUser ? `added by ${cleanUser}` : 'added by the user';
  }
  if (activePersonaId && topic.updatedByPersonaId === activePersonaId) {
    return 'added by you';
  }
  const colleague = cleanInline(topic.updatedByPersonaName);
  if (colleague) {
    return `added by ${colleague}`;
  }
  return 'added by a former persona';
}

/**
 * Format one 1-line `<memory_index>` entry:
 *   `- [key] Title — Summary (added by …)`
 * Omits the `— Summary` segment when `summary` is empty or identical to `title`
 * so short self-explanatory titles aren't repeated twice on the same line.
 *
 * @param {Object} topic
 * @param {{ key: string, activePersonaId?: string|null, userName?: string, includePersonalTag?: boolean }} opts
 * @returns {string}
 */
function formatIndexEntryLine(topic, { key, activePersonaId = null, userName = '', includePersonalTag = false }) {
  const title = cleanInline(topic.title) || 'Untitled';
  const summary = cleanInline(topic.summary);
  const showSummary = Boolean(summary && summary.toLowerCase() !== title.toLowerCase());
  const author = formatSubjectiveMemoryAuthor(topic, { activePersonaId, userName });
  const meta = includePersonalTag && topic.tier === 'personal'
    ? `personal; ${author}`
    : author;
  return showSummary
    ? `- [${key}] ${title} — ${summary} (${meta})`
    : `- [${key}] ${title} (${meta})`;
}

/**
 * Filter container topics visible to `activePersonaId`:
 *   - Tier 2 Shared notes (`personaId === null`)
 *   - Tier 3 Personal notes owned by `activePersonaId` (`personaId === activePersonaId`)
 * Never includes another Persona's Personal notes.
 */
function filterVisibleContainerTopics(topics, activePersonaId) {
  return (topics || []).filter((t) => {
    if (!t.personaId) return true;
    return Boolean(activePersonaId && t.personaId === activePersonaId);
  });
}

/**
 * Assemble a fresh `<memory_index>...</memory_index>` block from current DB state.
 *
 * @param {Object} opts
 * @param {string} opts.userId
 * @param {string|null} [opts.personaId]
 * @param {Object|null} [opts.workspace] - raw workspace row (`id`, `name`, `is_locked`)
 * @param {Object|null} [opts.project] - raw project row (`id`, `name`, `workspace_id`, `is_locked`)
 * @param {string} [opts.userName]
 * @returns {string}
 */
function buildMemoryIndexBlock({ userId, personaId = null, workspace = null, project = null, userName = '' }) {
  const personaExists = Boolean(personaId && dal.getPersonaById(personaId, userId));
  const activePersonaId = personaExists ? personaId : null;

  const generalTopics = activePersonaId
    ? dal.listMemoryTopics(userId, { personaId: activePersonaId, tier: 'general', sort: 'recent' })
    : [];

  const workspaceTopics = workspace?.id
    ? filterVisibleContainerTopics(
        dal.listMemoryTopics(userId, { workspaceId: workspace.id, tier: 'all', sort: 'recent' }),
        activePersonaId
      )
    : [];

  const projectTopics = project?.id
    ? filterVisibleContainerTopics(
        dal.listMemoryTopics(userId, { projectId: project.id, tier: 'all', sort: 'recent' }),
        activePersonaId
      )
    : [];

  // Count slug occurrences across active sections so colliding slugs across tiers
  // get disambiguated as `persona:<slug>` / `workspace:<slug>` / `project:<slug>`.
  const slugCounts = new Map();
  const bumpSlug = (t) => {
    const s = cleanInline(t.slug) || t.id;
    slugCounts.set(s, (slugCounts.get(s) || 0) + 1);
  };
  generalTopics.forEach(bumpSlug);
  workspaceTopics.forEach(bumpSlug);
  projectTopics.forEach(bumpSlug);

  const keyFor = (topic, scopePrefix) => {
    const s = cleanInline(topic.slug) || topic.id;
    return (slugCounts.get(s) || 0) > 1 ? `${scopePrefix}:${s}` : s;
  };

  const sections = [];

  if (activePersonaId) {
    const lines = generalTopics.length > 0
      ? generalTopics.map((t) => formatIndexEntryLine(t, {
          key: keyFor(t, 'persona'),
          activePersonaId,
          userName,
          includePersonalTag: false,
        })).join('\n')
      : 'none yet';
    sections.push(`## Your General Memory\n${lines}`);
  }

  if (workspace?.id) {
    const wsName = cleanInline(workspace.name) || 'Untitled workspace';
    const lines = workspaceTopics.length > 0
      ? workspaceTopics.map((t) => formatIndexEntryLine(t, {
          key: keyFor(t, (t.tier === 'personal' || t.personaId) ? 'workspace_personal' : 'workspace'),
          activePersonaId,
          userName,
          includePersonalTag: true,
        })).join('\n')
      : 'none yet';
    sections.push(`## Workspace Notes: "${wsName}"\n${lines}`);
  }

  if (project?.id) {
    const projName = cleanInline(project.name) || 'Untitled project';
    const lines = projectTopics.length > 0
      ? projectTopics.map((t) => formatIndexEntryLine(t, {
          key: keyFor(t, (t.tier === 'personal' || t.personaId) ? 'project_personal' : 'project'),
          activePersonaId,
          userName,
          includePersonalTag: true,
        })).join('\n')
      : 'none yet';
    sections.push(`## Project Notes: "${projName}"\n${lines}`);
  }

  // Locked containers footer (D2 & D6): list any Locked Workspaces or Projects
  // outside the active chat's home by container name ONLY (`[locked] ...`).
  const allWorkspaces = dal.listWorkspacesByUser(userId) || [];
  const allProjects = dal.listProjectsByUser(userId) || [];
  const wsMap = new Map(allWorkspaces.map((w) => [w.id, w]));

  const lockedLines = [];
  for (const w of allWorkspaces) {
    if (workspace?.id && w.id === workspace.id) continue;
    if (w.is_locked === 1) {
      lockedLines.push(`- [locked] Workspace: "${cleanInline(w.name) || 'Untitled workspace'}"`);
    }
  }
  for (const p of allProjects) {
    if (project?.id && p.id === project.id) continue;
    const parentWs = p.workspace_id ? wsMap.get(p.workspace_id) : null;
    const parentExternallyLocked = Boolean(
      parentWs && parentWs.is_locked === 1 && (!workspace?.id || workspace.id !== parentWs.id)
    );
    // An externally locked parent Workspace is already listed as `[locked] Workspace: "…"`
    // above; skip all of its child projects so internal project names never leak.
    if (parentExternallyLocked) continue;
    // Otherwise (standalone project, project in an unlocked workspace, or sibling project
    // inside the currently active locked workspace), list it only when the project itself is locked.
    if (p.is_locked !== 1) continue;
    const pName = cleanInline(p.name) || 'Untitled project';
    if (parentWs) {
      const wName = cleanInline(parentWs.name) || 'Untitled workspace';
      lockedLines.push(`- [locked] Project: "${wName} / ${pName}"`);
    } else {
      lockedLines.push(`- [locked] Project: "${pName}"`);
    }
  }

  if (lockedLines.length > 0) {
    sections.push(`## Locked Containers\n${lockedLines.join('\n')}`);
  }

  if (sections.length === 0) return '';

  return [
    '<memory_index>',
    '# Memory Index',
    'Compact table of contents frozen at the start of this chat. Open full topic cards on demand with `read_memories` or search across topics with `search_memories`.',
    '',
    sections.join('\n\n'),
    '</memory_index>',
  ].join('\n');
}

/**
 * Resolve the frozen `<memory_index>` for a chat request:
 *   - Reuses `conversation.memory_index_snapshot` verbatim when already captured.
 *   - Otherwise builds a fresh `<memory_index>` and persists it once on `conversations`
 *     (skipped when `previewOnly === true` so inspecting a fresh chat before turn 1
 *     never freezes the index prematurely).
 *
 * @param {Object} opts
 * @param {string} opts.userId
 * @param {Object|null} opts.conversation
 * @param {Object|null} opts.workspace
 * @param {Object|null} opts.project
 * @param {string} [opts.userName]
 * @param {boolean} [opts.previewOnly]
 * @returns {string}
 */
function resolveFrozenMemoryIndex({
  userId,
  conversation = null,
  workspace = null,
  project = null,
  userName = '',
  previewOnly = false,
}) {
  if (!conversation) return '';
  if (typeof conversation.memory_index_snapshot === 'string' && conversation.memory_index_snapshot.length > 0) {
    return conversation.memory_index_snapshot;
  }

  const rendered = buildMemoryIndexBlock({
    userId,
    personaId: conversation.persona_id || null,
    workspace,
    project,
    userName,
  });

  if (rendered && conversation.id && !previewOnly) {
    const saved = dal.setConversationMemoryIndexSnapshot(conversation.id, userId, rendered);
    conversation.memory_index_snapshot = saved || rendered;
    return conversation.memory_index_snapshot;
  }

  return rendered;
}

module.exports = {
  cleanInline,
  formatSubjectiveMemoryAuthor,
  buildMemoryIndexBlock,
  resolveFrozenMemoryIndex,
};
