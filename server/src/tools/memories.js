/**
 * Memory Library Hot-Path Tool Executors (MEM-03, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D3, D6)
 *
 * Implements:
 *   - `read_memories({ ids?, scope? })` — batch file-browser reader (1 ID, multiple IDs,
 *       or a whole active scope `'persona' | 'workspace' | 'project'`) bounded by a
 *       16 KB per-call character cap (`READ_MEMORIES_MAX_CHARS`).
 *   - `search_memories({ query, scope? })` — multilingual SQLite FTS5 (`unicode61` +
 *       `trigram` + 1–2 char CJK `LIKE`) search across active scopes or across all
 *       unlocked containers (`scope: 'all'`).
 *   - `save_memory({ action, id?, scope?, title?, summary?, content? })` — single
 *       write chokepoint recording an append-only `memory_revisions` diff row without
 *       mutating `conversations.memory_index_snapshot` (preserving `PC-01` prefix cache).
 *
 * Security & Isolation Invariants:
 *   1. All DB reads/writes are scoped strictly by `ctx.userId`.
 *   2. Persona A can NEVER read, search, update, or delete Persona B's Tier 1 General
 *      memories or Persona B's Tier 3 Personal container notes.
 *   3. Any Workspace or Project marked `is_locked = 1` (or inheriting a parent
 *      Workspace's `is_locked = 1`) that is outside the current chat's active
 *      `ctx.workspace` / `ctx.project` is strictly off-limits: never searched and never
 *      read, returning a structured locked-container notice telling the Persona to ask
 *      the user.
 */

const dal = require('../db/dal');
const { renderProfile, resolveUserName } = require('../prompts/profile');
const { formatSubjectiveMemoryAuthor, cleanInline } = require('../prompts/memoryIndex');

const READ_MEMORIES_MAX_CHARS = 16384;
const SEARCH_MEMORIES_MAX_RESULTS = 15;
const INLINE_DIFF_MAX_CHARS = 1600;

/**
 * Resolve the user's display name for subjective author labels (`added by <user>`).
 */
function lookupSubjectiveUserName(userId) {
  try {
    const profile = dal.getUserProfile(userId);
    const userRow = dal.findUserById(userId);
    // Keep `renderProfile` unused warning clear; only `resolveUserName` is needed.
    void renderProfile;
    return resolveUserName(profile, userRow?.display_name);
  } catch {
    return '';
  }
}

/**
 * Build container maps & lock evaluators for `userId` relative to the active chat's
 * home (`ctx.workspace`, `ctx.project`).
 */
function loadContainerAccessContext(userId, ctx) {
  const workspaces = dal.listWorkspacesByUser(userId) || [];
  const projects = dal.listProjectsByUser(userId) || [];
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const projById = new Map(projects.map((p) => [p.id, p]));

  const activeWsId = ctx.workspace?.id || null;
  const activeProjId = ctx.project?.id || null;
  const activeWsObj = ctx.workspace || (activeWsId ? wsById.get(activeWsId) : null);
  const activeProjObj = ctx.project || (activeProjId ? projById.get(activeProjId) : null);
  const isActiveHomeLocked = Boolean(
    (activeWsObj && activeWsObj.is_locked === 1)
    || (activeProjObj && activeProjObj.is_locked === 1)
  );

  const rawGrants = ctx.containerGrants !== undefined
    ? dal.parseLockedContainerGrants(ctx.containerGrants)
    : (ctx.conversationId ? dal.getConversationContainerGrants(ctx.conversationId, userId) : dal.parseLockedContainerGrants(null));
  const grantedWorkspaceIds = new Set(Object.keys(rawGrants.workspaces));
  const grantedProjectIds = new Set(Object.keys(rawGrants.projects));
  const everGranted = Boolean(rawGrants.everGranted);

  function isWorkspaceLockedForSession(wsId) {
    if (!wsId) return false;
    if (activeWsId && wsId === activeWsId) return false; // Active home container is open here
    const ws = wsById.get(wsId);
    if (!ws) return true;
    if (ws.is_locked !== 1) return false;
    if (grantedWorkspaceIds.has(wsId)) return false;
    return true;
  }

  function isProjectLockedForSession(projId) {
    if (!projId) return false;
    if (activeProjId && projId === activeProjId) return false; // Active home project is open here
    const proj = projById.get(projId);
    if (!proj) return true;
    if (proj.workspace_id && isWorkspaceLockedForSession(proj.workspace_id)) return true;
    if (proj.is_locked === 1 && !grantedProjectIds.has(projId)) return true;
    return false;
  }

  /**
   * Build the structured `lockedPrompt` metadata surfaced by the client as an
   * in-chat permission card (`Allow once` / `Allow for this chat` / `Keep locked`,
   * `MEM-06` D6). Enforces anti-leak: if a project's parent Workspace is externally
   * locked, reports the parent Workspace rather than leaking child project names/IDs.
   */
  function buildLockedContainerPrompt(containerType, containerId) {
    if (containerType === 'project') {
      const proj = projById.get(containerId);
      const parentWs = proj?.workspace_id ? wsById.get(proj.workspace_id) : null;
      if (parentWs && isWorkspaceLockedForSession(parentWs.id)) {
        return {
          containerType: 'workspace',
          containerId: parentWs.id,
          containerName: cleanInline(parentWs.name || 'Workspace'),
        };
      }
      if (proj) {
        return {
          containerType: 'project',
          containerId: proj.id,
          containerName: cleanInline(proj.name || 'Project'),
          ...(parentWs ? { parentWorkspaceName: cleanInline(parentWs.name || '') } : {}),
        };
      }
    }
    const ws = wsById.get(containerId);
    return {
      containerType: 'workspace',
      containerId: ws ? ws.id : String(containerId || ''),
      containerName: cleanInline(ws?.name || 'Workspace'),
    };
  }

  function isTopicLockedForSession(topic) {
    if (topic.projectId) return isProjectLockedForSession(topic.projectId);
    if (topic.workspaceId) return isWorkspaceLockedForSession(topic.workspaceId);
    return false;
  }

  function isTopicVisibleToPersona(topic, activePersonaId) {
    if (!topic) return false;
    // Tier 1 Persona General: strictly exclusive to `activePersonaId`
    if (!topic.workspaceId && !topic.projectId) {
      return Boolean(activePersonaId && topic.personaId === activePersonaId);
    }
    // Tier 2 Container Shared: visible to any persona when container is accessible
    if (!topic.personaId) return true;
    // Tier 3 Container Personal: strictly exclusive to `activePersonaId`
    return Boolean(activePersonaId && topic.personaId === activePersonaId);
  }

  function describeTopicScope(topic) {
    if (topic.projectId) {
      const p = projById.get(topic.projectId);
      const w = p?.workspace_id ? wsById.get(p.workspace_id) : null;
      const path = w ? `${w.name} / ${p.name}` : (p?.name || topic.projectName || 'Project');
      return topic.personaId ? `Project Personal (${path})` : `Project Shared (${path})`;
    }
    if (topic.workspaceId) {
      const w = wsById.get(topic.workspaceId);
      const name = w?.name || topic.workspaceName || 'Workspace';
      return topic.personaId ? `Workspace Personal (${name})` : `Workspace Shared (${name})`;
    }
    return 'Persona General';
  }

  function shortScopeToken(topic) {
    if (topic.personaId && (topic.workspaceId || topic.projectId)) return 'personal';
    if (topic.projectId) return 'project';
    if (topic.workspaceId) return 'workspace';
    return 'persona';
  }

  return {
    workspaces,
    projects,
    wsById,
    projById,
    activeWsId,
    activeProjId,
    isActiveHomeLocked,
    everGranted,
    grantedWorkspaceIds,
    grantedProjectIds,
    isWorkspaceLockedForSession,
    isProjectLockedForSession,
    buildLockedContainerPrompt,
    isTopicLockedForSession,
    isTopicVisibleToPersona,
    describeTopicScope,
    shortScopeToken,
  };
}

/**
 * Format a full topic card for `read_memories`.
 */
function formatTopicCardForModel(topic, { access, activePersonaId, userName }) {
  const author = formatSubjectiveMemoryAuthor(topic, { activePersonaId, userName });
  const scopeDesc = access.describeTopicScope(topic);
  const lines = [
    `### [${topic.slug}] ${topic.title}`,
    `- ID: ${topic.id}`,
    `- Scope: ${scopeDesc}`,
    `- Attribution: ${author}`,
    `- Summary: ${topic.summary || topic.title}`,
  ];
  if (topic.content && topic.content.trim()) {
    lines.push('', topic.content.trim());
  }
  return lines.join('\n');
}

/**
 * Parse a model-supplied topic reference (`"morning-coffee"`, `"[morning-coffee]"`,
 * `"workspace:house-style"`, or a UUID) into `{ prefix, key }`.
 */
function parseTopicRef(raw) {
  const trimmed = String(raw || '').trim().replace(/^\[|\]$/g, '').trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const maybePrefix = trimmed.slice(0, colonIdx).toLowerCase();
    if (['persona', 'general', 'workspace', 'workspace_personal', 'project', 'project_personal'].includes(maybePrefix)) {
      return {
        prefix: maybePrefix === 'general' ? 'persona' : maybePrefix,
        key: trimmed.slice(colonIdx + 1).trim(),
        raw: trimmed,
      };
    }
  }
  return { prefix: null, key: trimmed, raw: trimmed };
}

function validateMemoryWriteFields({ title, summary, content }) {
  if (title !== undefined) {
    if (title.length > dal.MAX_MEMORY_TITLE_CHARS) {
      return `\`title\` exceeds the ${dal.MAX_MEMORY_TITLE_CHARS}-character limit (${title.length} chars). Keep titles short and scannable.`;
    }
  }
  if (summary !== undefined) {
    const singleLineSummary = String(summary).replace(/[\r\n\t]+/g, ' ').trim();
    if (singleLineSummary.length > dal.MAX_MEMORY_SUMMARY_CHARS) {
      return `\`summary\` exceeds the ${dal.MAX_MEMORY_SUMMARY_CHARS}-character limit (${singleLineSummary.length} chars). Keep index summaries to one concise line.`;
    }
  }
  if (content !== undefined) {
    const trimmedContent = String(content).trim();
    if (trimmedContent.length > dal.MAX_MEMORY_CONTENT_CHARS) {
      return `\`content\` exceeds the ${dal.MAX_MEMORY_CONTENT_CHARS}-character limit (${trimmedContent.length} chars). Distill the note or split distinct subjects into separate topics.`;
    }
  }
  return null;
}

function resolveNamedMemoryContainer(access, rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw) return { targetedWorkspace: null, targetedProject: null };
  let kindHint = null;
  let ref = raw;
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx).trim().toLowerCase();
    if (prefix === 'workspace' || prefix === 'project') {
      kindHint = prefix;
      ref = raw.slice(colonIdx + 1).trim();
    }
  }
  if (!ref) return { targetedWorkspace: null, targetedProject: null };
  const refLower = ref.toLowerCase();

  const isHiddenInsideExternallyLockedWs = (proj) => Boolean(
    proj
    && proj.workspace_id
    && access.isWorkspaceLockedForSession(proj.workspace_id)
  );

  let targetedWorkspace = null;
  let targetedProject = null;

  if (kindHint !== 'project') {
    const wsNameMatches = access.workspaces
      .filter((w) => (w.name || '').trim().toLowerCase() === refLower)
      .sort((a, b) => {
        const aRank = a.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(a.id) ? 2 : 1);
        const bRank = b.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(b.id) ? 2 : 1);
        return aRank - bRank;
      });
    targetedWorkspace = access.wsById.get(ref) || wsNameMatches[0] || null;
  }

  if (!targetedWorkspace && kindHint !== 'workspace') {
    const normQual = refLower.replace(/\s*\/\s*/g, ' / ');
    const byProjId = access.projById.get(ref);
    if (byProjId && !isHiddenInsideExternallyLockedWs(byProjId)) {
      targetedProject = byProjId;
    } else {
      const projNameMatches = access.projects
        .filter((p) => {
          if (isHiddenInsideExternallyLockedWs(p)) return false;
          if ((p.name || '').trim().toLowerCase() === refLower) return true;
          const ws = p.workspace_id ? access.wsById.get(p.workspace_id) : null;
          if (!ws) return false;
          const qual = `${(ws.name || '').trim().toLowerCase()} / ${(p.name || '').trim().toLowerCase()}`;
          return qual === normQual;
        })
        .sort((a, b) => {
          const aRank = a.id === access.activeProjId ? 0 : (access.isProjectLockedForSession(a.id) ? 2 : 1);
          const bRank = b.id === access.activeProjId ? 0 : (access.isProjectLockedForSession(b.id) ? 2 : 1);
          return aRank - bRank;
        });
      targetedProject = projNameMatches[0] || null;
    }
  }

  return { targetedWorkspace, targetedProject };
}

/**
 * Execute `read_memories({ ids?, scope? })`.
 */
function executeReadMemories(input = {}, ctx = {}) {
  const { userId } = ctx;
  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);
  const userName = lookupSubjectiveUserName(userId);

  const rawIds = Array.isArray(input.ids)
    ? input.ids.map((x) => String(x || '').trim()).filter(Boolean)
    : (typeof input.id === 'string' && input.id.trim() ? [input.id.trim()] : []);
  const rawScope = typeof input.scope === 'string' ? input.scope.trim().toLowerCase() : '';

  if (rawIds.length === 0 && !rawScope) {
    return {
      content: 'Provide either `ids` (an array of one or more memory keys/IDs) or `scope` ("persona", "workspace", or "project").',
      isError: true,
    };
  }

  let matchedTopics = [];
  const notFoundRefs = [];
  const lockedNotices = [];
  const lockedPrompts = [];

  if (rawIds.length > 0) {
    // Load all topics owned by `userId` once so slug/UUID resolution + lock checks are O(N) in-memory.
    // Exact 128-bit UUIDs (e.g. re-reading a topic ID seen during an expired `'once'` grant, matching
    // `read_chat({ chat_id })`) surface a masked `[Locked container]` prompt, whereas human-readable
    // slug lookups match ONLY session-unlocked topics so guessed slugs never act as an existence oracle
    // and colliding slugs never emit `[Locked container]` (`MEM-03` & `MEM-06` M1).
    const allUserTopics = dal.listMemoryTopics(userId, { sort: 'recent' });
    const seenTopicIds = new Set();
    const visibleCandidates = allUserTopics.filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
    const unlockedCandidates = visibleCandidates.filter((t) => !access.isTopicLockedForSession(t));
    const droppedIdCount = Math.max(0, rawIds.length - 50);

    for (const refStr of rawIds.slice(0, 50)) {
      const parsed = parseTopicRef(refStr);
      if (!parsed || !parsed.key) {
        notFoundRefs.push(String(refStr || '').trim() || '(empty)');
        continue;
      }

      const keyLower = parsed.key.toLowerCase();

      // Prefer exact ID match, else slug match against session-unlocked topics only.
      let matches = visibleCandidates.filter((t) => t.id === parsed.key);
      if (matches.length === 0) {
        matches = unlockedCandidates.filter((t) => t.slug.toLowerCase() === keyLower);
        if (parsed.prefix === 'persona') {
          matches = matches.filter((t) => !t.workspaceId && !t.projectId);
        } else if (parsed.prefix === 'workspace_personal') {
          matches = matches.filter((t) => Boolean(t.workspaceId && activePersonaId && t.personaId === activePersonaId));
          if (matches.length > 1 && access.activeWsId) {
            const inActiveWs = matches.filter((t) => t.workspaceId === access.activeWsId);
            if (inActiveWs.length > 0) matches = inActiveWs;
          }
        } else if (parsed.prefix === 'workspace') {
          matches = matches.filter((t) => Boolean(t.workspaceId));
          if (matches.length > 1 && access.activeWsId) {
            const inActiveWs = matches.filter((t) => t.workspaceId === access.activeWsId);
            if (inActiveWs.length > 0) matches = inActiveWs;
          }
          if (matches.length > 1) {
            const sharedOnly = matches.filter((t) => !t.personaId);
            if (sharedOnly.length > 0) matches = sharedOnly;
          }
        } else if (parsed.prefix === 'project_personal') {
          matches = matches.filter((t) => Boolean(t.projectId && activePersonaId && t.personaId === activePersonaId));
          if (matches.length > 1 && access.activeProjId) {
            const inActiveProj = matches.filter((t) => t.projectId === access.activeProjId);
            if (inActiveProj.length > 0) matches = inActiveProj;
          }
        } else if (parsed.prefix === 'project') {
          matches = matches.filter((t) => Boolean(t.projectId));
          if (matches.length > 1 && access.activeProjId) {
            const inActiveProj = matches.filter((t) => t.projectId === access.activeProjId);
            if (inActiveProj.length > 0) matches = inActiveProj;
          }
          if (matches.length > 1) {
            const sharedOnly = matches.filter((t) => !t.personaId);
            if (sharedOnly.length > 0) matches = sharedOnly;
          }
        } else if (matches.length > 1) {
          // Prefer active chat's scopes over inactive containers when a bare slug matches multiple containers.
          const inActiveScope = matches.filter((t) =>
            (!t.workspaceId && !t.projectId)
            || (access.activeWsId && t.workspaceId === access.activeWsId)
            || (access.activeProjId && t.projectId === access.activeProjId)
          );
          if (inActiveScope.length > 0) matches = inActiveScope;
        }
      }

      if (matches.length === 0) {
        notFoundRefs.push(parsed.raw);
        continue;
      }

      for (const topic of matches) {
        if (access.isTopicLockedForSession(topic)) {
          const prompt = topic.projectId
            ? access.buildLockedContainerPrompt('project', topic.projectId)
            : access.buildLockedContainerPrompt('workspace', topic.workspaceId);
          lockedPrompts.push(prompt);
          lockedNotices.push(`"${prompt.containerName}" is locked — ask the user before accessing its notes.`);
          continue;
        }
        if (!seenTopicIds.has(topic.id)) {
          seenTopicIds.add(topic.id);
          matchedTopics.push(topic);
        }
      }
    }
    if (droppedIdCount > 0) {
      notFoundRefs.push(`(${droppedIdCount} additional ID(s) beyond the 50-ID per-call limit omitted)`);
    }
  } else {
    // Whole-scope batch read: `scope: 'persona' | 'workspace' | 'project'`
    if (rawScope === 'persona' || rawScope === 'general') {
      if (!activePersonaId) {
        return { content: 'No active persona is bound to this conversation.', isError: true };
      }
      matchedTopics = dal.listMemoryTopics(userId, { personaId: activePersonaId, tier: 'general', sort: 'recent' });
    } else if (rawScope === 'workspace') {
      if (!access.activeWsId) {
        return { content: 'This conversation is not inside a Workspace.', isError: true };
      }
      matchedTopics = dal.listMemoryTopics(userId, { workspaceId: access.activeWsId, tier: 'all', sort: 'recent' })
        .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
    } else if (rawScope === 'project') {
      if (!access.activeProjId) {
        return { content: 'This conversation is not inside a Project.', isError: true };
      }
      matchedTopics = dal.listMemoryTopics(userId, { projectId: access.activeProjId, tier: 'all', sort: 'recent' })
        .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
    } else {
      const { targetedWorkspace, targetedProject } = resolveNamedMemoryContainer(access, input.scope);
      if (!targetedWorkspace && !targetedProject) {
        return {
          content: `Invalid scope "${input.scope}". Use "persona", "workspace", or "project" (or pass specific \`ids\`).`,
          isError: true,
        };
      }
      if (targetedWorkspace) {
        if (access.isWorkspaceLockedForSession(targetedWorkspace.id)) {
          const prompt = access.buildLockedContainerPrompt('workspace', targetedWorkspace.id);
          lockedPrompts.push(prompt);
          lockedNotices.push(`"${prompt.containerName}" is locked — ask the user before accessing its notes.`);
        } else {
          matchedTopics = dal.listMemoryTopics(userId, { workspaceId: targetedWorkspace.id, tier: 'all', sort: 'recent' })
            .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
        }
      } else if (targetedProject) {
        if (access.isProjectLockedForSession(targetedProject.id)) {
          const prompt = access.buildLockedContainerPrompt('project', targetedProject.id);
          lockedPrompts.push(prompt);
          lockedNotices.push(`"${prompt.containerName}" is locked — ask the user before accessing its notes.`);
        } else {
          matchedTopics = dal.listMemoryTopics(userId, { projectId: targetedProject.id, tier: 'all', sort: 'recent' })
            .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
        }
      }
    }
  }

  // Enforce 16 KB character cap (`READ_MEMORIES_MAX_CHARS`).
  const includedCards = [];
  const overflowTopics = [];
  let usedChars = 0;

  for (const topic of matchedTopics) {
    const card = formatTopicCardForModel(topic, { access, activePersonaId, userName });
    const projected = usedChars + (includedCards.length > 0 ? 2 : 0) + card.length;
    if (includedCards.length > 0 && projected > READ_MEMORIES_MAX_CHARS) {
      overflowTopics.push(topic);
      continue;
    }
    const safeCard = card.length > READ_MEMORIES_MAX_CHARS
      ? `${card.slice(0, READ_MEMORIES_MAX_CHARS - 40)}\n…[truncated at 16 KB limit]`
      : card;
    includedCards.push(safeCard);
    if (card.length > READ_MEMORIES_MAX_CHARS) {
      usedChars = Math.max(usedChars, READ_MEMORIES_MAX_CHARS);
    } else {
      usedChars += (includedCards.length > 1 ? 2 : 0) + safeCard.length;
    }
  }

  const outSections = [];
  if (includedCards.length > 0) {
    outSections.push(includedCards.join('\n\n'));
  } else if (lockedNotices.length === 0 && notFoundRefs.length === 0) {
    outSections.push(`No memories stored in scope "${rawScope}" yet.`);
  }

  if (overflowTopics.length > 0) {
    const remList = overflowTopics
      .map((t) => `- [${t.slug}] (id: ${t.id}) ${cleanInline(t.title)}`)
      .join('\n');
    outSections.push(
      `[Truncated at 16 KB per-call budget — ${overflowTopics.length} remaining topic(s) not yet shown. Call \`read_memories\` with their \`ids\` if needed:]\n${remList}`
    );
  }

  if (lockedNotices.length > 0) {
    outSections.push(`[Locked container]\n${[...new Set(lockedNotices)].join('\n')}`);
  }

  if (notFoundRefs.length > 0) {
    outSections.push(`Not found: ${notFoundRefs.join(', ')}`);
  }

  const readCount = includedCards.length;
  const singleTitle = readCount === 1 && matchedTopics[0] ? matchedTopics[0].title : '';
  const targetLabel = singleTitle
    || (rawScope ? `${rawScope} (${readCount})` : `${readCount} ${readCount === 1 ? 'memory' : 'memories'}`);

  return {
    content: outSections.join('\n\n'),
    display: {
      memoryTarget: targetLabel,
      memoryCount: readCount,
      ...(overflowTopics.length > 0 ? { meta: `${readCount}/${matchedTopics.length} shown` } : {}),
      ...(readCount === 0 && lockedPrompts.length > 0 ? { meta: 'locked' } : {}),
      ...(lockedPrompts.length > 0 ? { lockedPrompt: lockedPrompts[0] } : {}),
    },
  };
}

/**
 * Execute `search_memories({ query, scope? })`.
 */
function executeSearchMemories(input = {}, ctx = {}) {
  const { userId } = ctx;
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) {
    return { content: 'A non-empty `query` string is required.', isError: true };
  }

  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);
  const userName = lookupSubjectiveUserName(userId);
  const rawScope = typeof input.scope === 'string' && input.scope.trim()
    ? input.scope.trim()
    : 'active';
  const scopeLower = rawScope.toLowerCase();

  // Check if the caller explicitly targeted a specific Workspace or Project by ID or name.
  let targetedWorkspace = null;
  let targetedProject = null;
  if (!['active', 'all', 'persona', 'general', 'workspace', 'project'].includes(scopeLower)) {
    const resolvedNamed = resolveNamedMemoryContainer(access, rawScope);
    targetedWorkspace = resolvedNamed.targetedWorkspace;
    targetedProject = resolvedNamed.targetedProject;
    if (!targetedWorkspace && !targetedProject) {
      return {
        content: `Unknown memory search scope "${rawScope}". Use "active", "all", "persona", "workspace", "project", or an existing workspace/project name.`,
        isError: true,
      };
    }
    if (targetedWorkspace && access.isWorkspaceLockedForSession(targetedWorkspace.id)) {
      return {
        content: JSON.stringify({
          status: 'locked',
          containerType: 'workspace',
          containerName: targetedWorkspace.name,
          message: `Workspace "${targetedWorkspace.name}" is locked. Ask the user if they would like to unlock it or share information from it.`,
        }),
        display: {
          query,
          memoryResultCount: 0,
          meta: 'locked',
          lockedPrompt: access.buildLockedContainerPrompt('workspace', targetedWorkspace.id),
        },
      };
    }
    if (targetedProject && access.isProjectLockedForSession(targetedProject.id)) {
      return {
        content: JSON.stringify({
          status: 'locked',
          containerType: 'project',
          containerName: targetedProject.name,
          message: `Project "${targetedProject.name}" is locked. Ask the user if they would like to unlock it or share information from it.`,
        }),
        display: {
          query,
          memoryResultCount: 0,
          meta: 'locked',
          lockedPrompt: access.buildLockedContainerPrompt('project', targetedProject.id),
        },
      };
    }
  }

  if (scopeLower === 'workspace' && !access.activeWsId) {
    return { content: 'This conversation is not inside a Workspace. Pass `scope: "all"` to search unlocked workspaces.', isError: true };
  }
  if (scopeLower === 'project' && !access.activeProjId) {
    return { content: 'This conversation is not inside a Project. Pass `scope: "all"` to search unlocked projects.', isError: true };
  }

  // Run multilingual FTS5 + trigram + 1–2 char CJK `LIKE` search via `memoryDal.listMemoryTopics`.
  const candidates = dal.listMemoryTopics(userId, { query, sort: 'relevance' });

  const filtered = candidates.filter((topic) => {
    if (!access.isTopicVisibleToPersona(topic, activePersonaId)) return false;
    if (access.isTopicLockedForSession(topic)) return false;

    if (targetedWorkspace) {
      return topic.workspaceId === targetedWorkspace.id;
    }
    if (targetedProject) {
      return topic.projectId === targetedProject.id;
    }
    if (scopeLower === 'persona' || scopeLower === 'general') {
      return topic.personaId === activePersonaId;
    }
    if (scopeLower === 'workspace') {
      return topic.workspaceId === access.activeWsId;
    }
    if (scopeLower === 'project') {
      return topic.projectId === access.activeProjId;
    }
    if (scopeLower === 'active') {
      const inGeneral = !topic.workspaceId && !topic.projectId && topic.personaId === activePersonaId;
      const inWs = Boolean(access.activeWsId && topic.workspaceId === access.activeWsId);
      const inProj = Boolean(access.activeProjId && topic.projectId === access.activeProjId);
      return inGeneral || inWs || inProj;
    }
    // `scopeLower === 'all'`: all unlocked containers + active persona's General & Personal notes!
    return true;
  });

  const shown = filtered.slice(0, SEARCH_MEMORIES_MAX_RESULTS);
  if (shown.length === 0) {
    return {
      content: `No matching memories found for "${query}" (scope: ${rawScope}).`,
      display: {
        query,
        memoryResultCount: 0,
        meta: '0 matches',
      },
    };
  }

  const lines = shown.map((t, idx) => {
    const author = formatSubjectiveMemoryAuthor(t, { activePersonaId, userName });
    const scopeDesc = access.describeTopicScope(t);
    return `${idx + 1}. [${t.slug}] (id: ${t.id}) ${cleanInline(t.title)} — ${cleanInline(t.summary || t.title)} [${scopeDesc} · ${author}]`;
  });

  const moreNote = filtered.length > shown.length
    ? `\n\n(${filtered.length - shown.length} additional lower-ranked match(es) omitted; refine your query if needed.)`
    : '';

  return {
    content: `Found ${filtered.length} matching memory topic(s) for "${query}". Call \`read_memories\` with \`ids\` to read full details:\n\n${lines.join('\n')}${moreNote}`,
    display: {
      query,
      memoryResultCount: filtered.length,
      meta: `${filtered.length} ${filtered.length === 1 ? 'match' : 'matches'}`,
    },
  };
}

/**
 * Execute `save_memory({ action, id?, scope?, title?, summary?, content? })`.
 */
function executeSaveMemory(input = {}, ctx = {}) {
  const { userId } = ctx;
  if (ctx.memoryWriteEnabled === false) {
    return {
      content: 'Memory is currently in Read-only mode for this session; writing or deleting memories is disabled.',
      isError: true,
    };
  }

  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
  if (!['create', 'update', 'delete'].includes(action)) {
    return {
      content: 'Invalid `action`. Must be one of: "create", "update", or "delete".',
      isError: true,
    };
  }

  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);
  const rawScope = typeof input.scope === 'string' ? input.scope.trim().toLowerCase() : '';

  // Outbound anti-bleed (`MEM-06` D6 / H1): once a locked container has been temporarily
  // unlocked in this chat (`everGranted === true`), pause `create` and `update` so details
  // read from the unlocked space cannot bleed into Persona General or another container's notes.
  if ((action === 'create' || action === 'update') && access.everGranted) {
    return {
      content: 'Saving or updating memories is paused in this chat because a locked container was temporarily unlocked during this session, preventing confidential details from bleeding across scopes.',
      isError: true,
    };
  }

  if (action === 'create') {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) {
      return { content: '`title` is required when `action` is "create".', isError: true };
    }
    const summary = typeof input.summary === 'string' ? input.summary : '';
    const content = typeof input.content === 'string' ? input.content : '';
    const lenErr = validateMemoryWriteFields({ title, summary, content });
    if (lenErr) {
      return { content: lenErr, isError: true };
    }

    const defaultCreateScope = access.isActiveHomeLocked
      ? (access.activeProjId ? 'project' : 'workspace')
      : (activePersonaId ? 'persona' : (access.activeProjId ? 'project' : 'workspace'));
    const effectiveScope = rawScope || defaultCreateScope;
    let targetPersonaId = null;
    let targetWorkspaceId = null;
    let targetProjectId = null;
    let uiScopeToken = 'persona';

    if (effectiveScope === 'persona' || effectiveScope === 'general') {
      if (access.isActiveHomeLocked) {
        return {
          content: 'Persona General memories cannot be created from inside a Locked Workspace or Project (to prevent confidential details from bleeding outside this container). Save to "workspace" or "project" instead.',
          isError: true,
        };
      }
      if (!activePersonaId) {
        return { content: 'Cannot create a Persona General memory without an active persona.', isError: true };
      }
      targetPersonaId = activePersonaId;
      uiScopeToken = 'persona';
    } else if (effectiveScope === 'workspace') {
      if (!access.activeWsId) {
        return { content: 'Cannot save a Workspace note because this chat is not in a Workspace.', isError: true };
      }
      targetWorkspaceId = access.activeWsId;
      uiScopeToken = 'workspace';
    } else if (effectiveScope === 'workspace_personal') {
      if (!access.activeWsId || !activePersonaId) {
        return { content: 'Workspace personal notes require both an active Workspace and an active Persona.', isError: true };
      }
      targetWorkspaceId = access.activeWsId;
      targetPersonaId = activePersonaId;
      uiScopeToken = 'personal';
    } else if (effectiveScope === 'project') {
      if (!access.activeProjId) {
        return { content: 'Cannot save a Project note because this chat is not in a Project.', isError: true };
      }
      targetProjectId = access.activeProjId;
      uiScopeToken = 'project';
    } else if (effectiveScope === 'project_personal') {
      if (!access.activeProjId || !activePersonaId) {
        return { content: 'Project personal notes require both an active Project and an active Persona.', isError: true };
      }
      targetProjectId = access.activeProjId;
      targetPersonaId = activePersonaId;
      uiScopeToken = 'personal';
    } else {
      return {
        content: `Invalid \`scope\` "${input.scope}". Use "persona", "workspace", "project", "workspace_personal", or "project_personal".`,
        isError: true,
      };
    }

    const created = dal.createMemoryTopic(userId, {
      personaId: targetPersonaId,
      workspaceId: targetWorkspaceId,
      projectId: targetProjectId,
      title,
      summary,
      content,
      authorType: 'persona',
      authorPersonaId: activePersonaId,
      conversationId: ctx.conversationId || null,
      turn: ctx.turnOrdinal ?? null,
    });
    const latestRev = dal.listMemoryRevisions(created.id, userId)[0] || null;
    const inlineDiff = latestRev?.diff && latestRev.diff.length <= INLINE_DIFF_MAX_CHARS
      ? latestRev.diff
      : undefined;

    return {
      content: `Created memory topic [${created.slug}] "${created.title}" (id: ${created.id}, scope: ${uiScopeToken}). Note: the chat-start <memory_index> stays frozen for prompt caching in this conversation, while future chats will list it automatically.`,
      display: {
        memoryAction: 'create',
        memoryScope: uiScopeToken,
        topicId: created.id,
        topicSlug: created.slug,
        topicTitle: created.title,
        revisionId: latestRev?.id || null,
        ...(inlineDiff ? { diff: inlineDiff } : {}),
      },
    };
  }

  // `action === 'update' || action === 'delete'`
  const refRaw = typeof input.id === 'string' ? input.id.trim() : '';
  if (!refRaw) {
    return { content: `\`id\` (topic key/slug or UUID) is required when \`action\` is "${action}".`, isError: true };
  }

  const parsed = parseTopicRef(refRaw);
  const allUserTopics = dal.listMemoryTopics(userId, { sort: 'recent' });
  // Active persona may only modify/delete topics in its own General memory or in the active chat's Workspace/Project
  // (never another persona's memories, and never notes in an external container not open in this chat).
  const writableCandidates = allUserTopics.filter((t) => {
    if (!access.isTopicVisibleToPersona(t, activePersonaId)) return false;
    if (!t.workspaceId && !t.projectId) {
      return Boolean(activePersonaId && t.personaId === activePersonaId);
    }
    if (t.workspaceId) return Boolean(access.activeWsId && t.workspaceId === access.activeWsId);
    if (t.projectId) return Boolean(access.activeProjId && t.projectId === access.activeProjId);
    return false;
  });

  let target = (parsed && parsed.key)
    ? (writableCandidates.find((t) => t.id === parsed.key) || null)
    : null;
  let scopeUsedToDisambiguate = false;

  if (!target && parsed && parsed.key) {
    const slugMatches = writableCandidates.filter((t) => t.slug.toLowerCase() === parsed.key.toLowerCase());
    const wsMatches = slugMatches.filter((t) => Boolean(t.workspaceId));
    const projMatches = slugMatches.filter((t) => Boolean(t.projectId));

    if (parsed.prefix === 'persona') {
      target = slugMatches.find((t) => !t.workspaceId && !t.projectId) || null;
    } else if (parsed.prefix === 'workspace_personal') {
      target = wsMatches.find((t) => Boolean(activePersonaId && t.personaId === activePersonaId)) || null;
    } else if (parsed.prefix === 'workspace') {
      target = wsMatches.length > 1
        ? (wsMatches.find((t) => !t.personaId) || null)
        : (wsMatches[0] || null);
    } else if (parsed.prefix === 'project_personal') {
      target = projMatches.find((t) => Boolean(activePersonaId && t.personaId === activePersonaId)) || null;
    } else if (parsed.prefix === 'project') {
      target = projMatches.length > 1
        ? (projMatches.find((t) => !t.personaId) || null)
        : (projMatches[0] || null);
    } else if (rawScope === 'persona' || rawScope === 'general') {
      target = slugMatches.find((t) => !t.workspaceId && !t.projectId) || null;
    } else if (rawScope === 'workspace_personal') {
      if (wsMatches.length > 1) {
        scopeUsedToDisambiguate = true;
        target = wsMatches.find((t) => Boolean(activePersonaId && t.personaId === activePersonaId)) || null;
      } else {
        target = wsMatches[0] || null;
      }
    } else if (rawScope === 'workspace') {
      if (wsMatches.length > 1) {
        scopeUsedToDisambiguate = true;
        target = wsMatches.find((t) => !t.personaId) || null;
      } else {
        target = wsMatches[0] || null;
      }
    } else if (rawScope === 'project_personal') {
      if (projMatches.length > 1) {
        scopeUsedToDisambiguate = true;
        target = projMatches.find((t) => Boolean(activePersonaId && t.personaId === activePersonaId)) || null;
      } else {
        target = projMatches[0] || null;
      }
    } else if (rawScope === 'project') {
      if (projMatches.length > 1) {
        scopeUsedToDisambiguate = true;
        target = projMatches.find((t) => !t.personaId) || null;
      } else {
        target = projMatches[0] || null;
      }
    } else if (slugMatches.length === 1) {
      target = slugMatches[0];
    } else if (slugMatches.length > 1) {
      return {
        content: `Ambiguous topic key "${parsed.key}" exists in multiple active scopes or visibility tiers. Specify \`scope\` ("persona", "workspace", "workspace_personal", "project", or "project_personal") or pass the topic's exact UUID \`id\`.`,
        isError: true,
      };
    }
  }

  if (!target) {
    return {
      content: `Editable memory topic "${refRaw}" was not found in your General memory or the active Workspace/Project.`,
      isError: true,
    };
  }

  if (action === 'update') {
    if (access.isActiveHomeLocked && !target.workspaceId && !target.projectId) {
      return {
        content: 'Persona General memories cannot be updated from inside a Locked Workspace or Project (to prevent confidential details from bleeding outside this container).',
        isError: true,
      };
    }
    const patch = {
      authorType: 'persona',
      authorPersonaId: activePersonaId,
      conversationId: ctx.conversationId || null,
      turn: ctx.turnOrdinal ?? null,
    };
    if (typeof input.title === 'string') {
      const cleanT = input.title.trim();
      if (!cleanT) return { content: '`title` cannot be empty.', isError: true };
      patch.title = cleanT;
    }
    if (typeof input.summary === 'string') {
      patch.summary = input.summary;
    }
    if (typeof input.content === 'string') {
      patch.content = input.content;
    }
    const updLenErr = validateMemoryWriteFields({
      title: patch.title,
      summary: patch.summary,
      content: patch.content,
    });
    if (updLenErr) {
      return { content: updLenErr, isError: true };
    }
    // Container notes may toggle Shared <-> Personal for this persona if `scope` explicitly asks
    // (skipping when `scope` was used purely to disambiguate colliding Shared & Personal slugs).
    if ((target.workspaceId || target.projectId) && !scopeUsedToDisambiguate) {
      if ((rawScope === 'workspace_personal' || rawScope === 'project_personal') && activePersonaId) {
        patch.personaId = activePersonaId;
      } else if (rawScope === 'workspace' || rawScope === 'project') {
        patch.personaId = null;
      }
    }

    if (
      patch.title === undefined
      && patch.summary === undefined
      && patch.content === undefined
      && patch.personaId === undefined
    ) {
      return {
        content: 'Provide at least one field (`title`, `summary`, `content`, or `scope`) to update.',
        isError: true,
      };
    }

    const prevTopRevId = dal.listMemoryRevisions(target.id, userId)[0]?.id || null;
    const updated = dal.updateMemoryTopic(target.id, userId, patch);
    if (!updated) {
      return { content: `Memory topic "${refRaw}" could not be updated.`, isError: true };
    }
    const uiScopeToken = access.shortScopeToken(updated);
    const topRev = dal.listMemoryRevisions(updated.id, userId)[0] || null;
    const createdNewRev = Boolean(topRev?.id && topRev.id !== prevTopRevId);
    const latestRev = createdNewRev ? topRev : null;
    const inlineDiff = latestRev?.diff && latestRev.diff.length <= INLINE_DIFF_MAX_CHARS
      ? latestRev.diff
      : undefined;

    return {
      content: createdNewRev
        ? `Updated memory topic [${updated.slug}] "${updated.title}" (id: ${updated.id}, scope: ${uiScopeToken}).`
        : `Memory topic [${updated.slug}] "${updated.title}" already matched those contents (no changes needed).`,
      display: {
        memoryAction: 'update',
        memoryScope: uiScopeToken,
        topicId: updated.id,
        topicSlug: updated.slug,
        topicTitle: updated.title,
        revisionId: latestRev?.id || null,
        ...(inlineDiff ? { diff: inlineDiff } : {}),
      },
    };
  }

  // `action === 'delete'`
  const uiScopeToken = access.shortScopeToken(target);
  const delRes = dal.deleteMemoryTopic(target.id, userId, {
    authorType: 'persona',
    authorPersonaId: activePersonaId,
    conversationId: ctx.conversationId || null,
    turn: ctx.turnOrdinal ?? null,
  });
  if (!delRes.deleted) {
    return { content: `Memory topic "${refRaw}" was already deleted.`, isError: true };
  }
  const rev = delRes.revisionId ? dal.getMemoryRevisionById(delRes.revisionId, userId) : null;
  const inlineDiff = rev?.diff && rev.diff.length <= INLINE_DIFF_MAX_CHARS
    ? rev.diff
    : undefined;

  return {
    content: `Deleted memory topic [${target.slug}] "${target.title}" (scope: ${uiScopeToken}).`,
    display: {
      memoryAction: 'delete',
      memoryScope: uiScopeToken,
      topicId: target.id,
      topicSlug: target.slug,
      topicTitle: target.title,
      revisionId: delRes.revisionId || null,
      ...(inlineDiff ? { diff: inlineDiff } : {}),
    },
  };
}

module.exports = {
  READ_MEMORIES_MAX_CHARS,
  loadContainerAccessContext,
  lookupSubjectiveUserName,
  executeReadMemories,
  executeSearchMemories,
  executeSaveMemory,
};
