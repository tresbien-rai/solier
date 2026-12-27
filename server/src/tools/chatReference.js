/**
 * Chat Reference Hot-Path Tool Executors (MEM-05, docs/design/MEMORY_SYSTEM_DESIGN.md D4, D6, §3, §4)
 *
 * Implements:
 *   - `recent_chats({ limit?, scope?, before?, after? })` — chronological past-thread directory
 *   - `search_chats({ query, scope?, limit? })` — multilingual SQLite FTS5 (`unicode61` +
 *       `trigram` + 1–2 char CJK `LIKE`) search over past transcripts & titles
 *   - `read_chat({ chat_id, start_turn?, end_turn? })` — bounded turn-window reader (max 15 turns
 *       and 16 KB per call)
 *
 * Security & Isolation Invariants:
 *   1. All queries enforce `user_id = ctx.userId` and `is_private = 0` (`Private` chats are
 *      strictly off-the-record and invisible across listing, search, and direct ID reads).
 *   2. Unfiled chats (`workspace_id IS NULL AND project_id IS NULL`) are strictly personal:
 *      a Persona can ONLY list, search, or read its own unfiled chats (`persona_id === activePersonaId`).
 *   3. Workspace & Project chats are shared collaboration spaces: any Persona can list, search,
 *      and read non-private threads inside an accessible Workspace or Project (with subjective
 *      host attribution showing which Persona hosted each thread).
 *   4. Any Workspace or Project marked `is_locked = 1` (or inheriting a parent Workspace's
 *      `is_locked = 1`) outside the current chat's active home is never listed, searched, or
 *      read — returning a `[Locked container]` notice instructing the Persona to ask the user
 *      without leaking child project names inside an externally locked Workspace.
 */

const dal = require('../db/dal');
const { loadContainerAccessContext, lookupSubjectiveUserName } = require('./memories');
const { cleanInline } = require('../prompts/memoryIndex');

const RECENT_CHATS_DEFAULT_LIMIT = 10;
const RECENT_CHATS_MAX_LIMIT = 30;
const SEARCH_CHATS_DEFAULT_LIMIT = 10;
const SEARCH_CHATS_MAX_LIMIT = 25;
const READ_CHAT_MAX_TURNS = 15;
const READ_CHAT_MAX_CHARS = 16384;

function formatUtcTimestamp(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown time';
  try {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  } catch {
    return 'unknown time';
  }
}

const ISO_DATE_OR_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Parse an ISO date (`YYYY-MM-DD`) or ISO timestamp (`YYYY-MM-DDTHH:MM...`) bound.
 * For date-only strings, `boundKind === 'after'` resolves to `00:00:00.000Z` and
 * `boundKind === 'before'` resolves to `23:59:59.999Z` so inclusive day ranges behave naturally.
 */
function parseIsoBound(raw, boundKind) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, ms: null };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { ok: true, ms: raw };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `\`${boundKind}\` must be an ISO-8601 date or timestamp string (e.g. "2026-12-20").` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, ms: null };

  const match = ISO_DATE_OR_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid \`${boundKind}\` timestamp "${trimmed}". Use ISO-8601 format (e.g. "2026-12-20" or "2026-12-20T14:30:00Z").`,
    };
  }

  const datePart = match[1];
  const dateCheckMs = Date.parse(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(dateCheckMs) || !new Date(dateCheckMs).toISOString().startsWith(datePart)) {
    return { ok: false, error: `Invalid \`${boundKind}\` calendar date "${datePart}". Expected a valid YYYY-MM-DD date.` };
  }

  if (!match[2]) {
    const iso = boundKind === 'before'
      ? `${datePart}T23:59:59.999Z`
      : `${datePart}T00:00:00.000Z`;
    return { ok: true, ms: Date.parse(iso) };
  }

  const normalizedIso = trimmed.replace(' ', 'T');
  const ms = Date.parse(normalizedIso);
  if (!Number.isFinite(ms)) {
    return {
      ok: false,
      error: `Invalid \`${boundKind}\` timestamp "${trimmed}". Use ISO-8601 format (e.g. "2026-12-20" or "2026-12-20T14:30:00Z").`,
    };
  }
  return { ok: true, ms };
}

function isChatVisibleToPersona(chat, activePersonaId) {
  if (!chat) return false;
  if (!chat.workspaceId && !chat.projectId) {
    return Boolean(activePersonaId && chat.personaId === activePersonaId);
  }
  return true;
}

function isChatLockedForSession(chat, access) {
  if (!chat) return true;
  if (chat.projectId) return access.isProjectLockedForSession(chat.projectId);
  if (chat.workspaceId) return access.isWorkspaceLockedForSession(chat.workspaceId);
  return false;
}

function describeChatHome(chat, access) {
  if (chat.projectId) {
    const proj = access.projById.get(chat.projectId);
    const ws = proj?.workspace_id ? access.wsById.get(proj.workspace_id) : (chat.workspaceId ? access.wsById.get(chat.workspaceId) : null);
    const pName = cleanInline(proj?.name || chat.projectName || 'Project');
    const wName = ws ? cleanInline(ws.name) : cleanInline(chat.workspaceName || '');
    return wName ? `Project "${wName} / ${pName}"` : `Project "${pName}"`;
  }
  if (chat.workspaceId) {
    const ws = access.wsById.get(chat.workspaceId);
    return `Workspace "${cleanInline(ws?.name || chat.workspaceName || 'Workspace')}"`;
  }
  return 'Unfiled (personal)';
}

function formatSubjectiveHost(chat, activePersonaId) {
  if (activePersonaId && chat.personaId === activePersonaId) {
    const ownName = cleanInline(chat.hostPersonaName || '');
    return ownName ? `${ownName} (you)` : 'you';
  }
  if (chat.personaId && chat.hostPersonaName) {
    return cleanInline(chat.hostPersonaName);
  }
  return 'former persona';
}

function collectLockedFooterLines(access, { withinWorkspaceId = null } = {}) {
  const lockedItems = [];
  if (withinWorkspaceId) {
    for (const p of access.projects) {
      if (p.workspace_id === withinWorkspaceId && access.isProjectLockedForSession(p.id)) {
        lockedItems.push(`Project "${cleanInline(p.name)}"`);
      }
    }
    return lockedItems;
  }

  const externallyLockedWsIds = new Set();
  for (const w of access.workspaces) {
    if (access.isWorkspaceLockedForSession(w.id)) {
      externallyLockedWsIds.add(w.id);
      lockedItems.push(`Workspace "${cleanInline(w.name)}"`);
    }
  }
  // Only name locked Projects whose parent Workspace is NOT externally locked (anti-leak).
  for (const p of access.projects) {
    if (p.workspace_id && externallyLockedWsIds.has(p.workspace_id)) continue;
    if (access.isProjectLockedForSession(p.id)) {
      const ws = p.workspace_id ? access.wsById.get(p.workspace_id) : null;
      const label = ws ? `${cleanInline(ws.name)} / ${cleanInline(p.name)}` : cleanInline(p.name);
      lockedItems.push(`Project "${label}"`);
    }
  }
  return lockedItems;
}

/**
 * Resolve `scope` for `recent_chats` and `search_chats` into either:
 *   - `{ error: string }` (`isError: true`)
 *   - `{ lockedNotice: string, scopeLabel: string }` (non-error locked response)
 *   - `{ emptyNotice: string, scopeLabel: string }`
 *   - `{ filterFn: (chat) => boolean, scopeLabel: string, lockedFooter: string[] }`
 */
function resolveChatReferenceScope(rawScopeInput, { access, activePersonaId }) {
  const rawScope = typeof rawScopeInput === 'string' && rawScopeInput.trim()
    ? rawScopeInput.trim()
    : 'all';
  const scopeLower = rawScope.toLowerCase();

  if (scopeLower === 'all') {
    return {
      scopeLabel: 'all',
      lockedFooter: collectLockedFooterLines(access),
      filterFn: (chat) => isChatVisibleToPersona(chat, activePersonaId) && !isChatLockedForSession(chat, access),
    };
  }

  if (['unfiled', 'personal', 'persona'].includes(scopeLower)) {
    if (!activePersonaId) {
      return {
        scopeLabel: 'unfiled',
        emptyNotice: 'No active persona is bound to this conversation, so there are no personal unfiled chats.',
      };
    }
    return {
      scopeLabel: 'unfiled',
      lockedFooter: [],
      filterFn: (chat) => !chat.workspaceId && !chat.projectId && chat.personaId === activePersonaId,
    };
  }

  if (scopeLower === 'active') {
    if (access.activeProjId) {
      const proj = access.projById.get(access.activeProjId);
      return {
        scopeLabel: proj?.name ? `project:${proj.name}` : 'project',
        lockedFooter: [],
        filterFn: (chat) => chat.projectId === access.activeProjId,
      };
    }
    if (access.activeWsId) {
      const ws = access.wsById.get(access.activeWsId);
      return {
        scopeLabel: ws?.name ? `workspace:${ws.name}` : 'workspace',
        lockedFooter: collectLockedFooterLines(access, { withinWorkspaceId: access.activeWsId }),
        filterFn: (chat) => chat.workspaceId === access.activeWsId && !isChatLockedForSession(chat, access),
      };
    }
    if (!activePersonaId) {
      return {
        scopeLabel: 'unfiled',
        emptyNotice: 'No active persona is bound to this conversation, so there are no personal unfiled chats.',
      };
    }
    return {
      scopeLabel: 'unfiled',
      lockedFooter: [],
      filterFn: (chat) => !chat.workspaceId && !chat.projectId && chat.personaId === activePersonaId,
    };
  }

  if (scopeLower === 'workspace') {
    if (!access.activeWsId) {
      return { error: 'This conversation is not inside a Workspace. Use `scope: "all"` or `"unfiled"`, or name an existing Workspace.' };
    }
    const ws = access.wsById.get(access.activeWsId);
    return {
      scopeLabel: ws?.name ? `workspace:${ws.name}` : 'workspace',
      lockedFooter: collectLockedFooterLines(access, { withinWorkspaceId: access.activeWsId }),
      filterFn: (chat) => chat.workspaceId === access.activeWsId && !isChatLockedForSession(chat, access),
    };
  }

  if (scopeLower === 'project') {
    if (!access.activeProjId) {
      return { error: 'This conversation is not inside a Project. Use `scope: "all"`, `"workspace"`, `"unfiled"`, or name an existing Project.' };
    }
    const proj = access.projById.get(access.activeProjId);
    return {
      scopeLabel: proj?.name ? `project:${proj.name}` : 'project',
      lockedFooter: [],
      filterFn: (chat) => chat.projectId === access.activeProjId,
    };
  }

  // Specific Workspace or Project by UUID or case-insensitive name.
  const wsNameMatches = access.workspaces
    .filter((w) => (w.name || '').trim().toLowerCase() === scopeLower)
    .sort((a, b) => {
      const aRank = a.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(a.id) ? 2 : 1);
      const bRank = b.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(b.id) ? 2 : 1);
      return aRank - bRank;
    });
  const targetedWs = access.wsById.get(rawScope) || wsNameMatches[0] || null;
  if (targetedWs) {
    if (access.isWorkspaceLockedForSession(targetedWs.id)) {
      return {
        scopeLabel: targetedWs.name,
        lockedNotice: `[Locked container]\nWorkspace "${cleanInline(targetedWs.name)}" is locked — ask the user before accessing its chats.`,
        lockedPrompt: access.buildLockedContainerPrompt('workspace', targetedWs.id),
      };
    }
    return {
      scopeLabel: targetedWs.name,
      lockedFooter: collectLockedFooterLines(access, { withinWorkspaceId: targetedWs.id }),
      filterFn: (chat) => chat.workspaceId === targetedWs.id && !isChatLockedForSession(chat, access),
    };
  }

  // Never expose child project names or IDs inside an externally locked Workspace.
  const isHiddenInsideExternallyLockedWs = (proj) => Boolean(
    proj
    && proj.workspace_id
    && access.isWorkspaceLockedForSession(proj.workspace_id)
  );
  const normalizeQualifiedScope = (s) => String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s*\/\s*/g, ' / ');
  const normalizedScope = normalizeQualifiedScope(rawScope);
  const byProjId = access.projById.get(rawScope);
  let targetedProj = null;
  if (byProjId && !isHiddenInsideExternallyLockedWs(byProjId)) {
    targetedProj = byProjId;
  } else {
    const projNameMatches = access.projects
      .filter((p) => {
        if (isHiddenInsideExternallyLockedWs(p)) return false;
        const pLower = (p.name || '').trim().toLowerCase();
        if (pLower === scopeLower) return true;
        const ws = p.workspace_id ? access.wsById.get(p.workspace_id) : null;
        if (!ws) return false;
        const qualifiedLower = normalizeQualifiedScope(`${ws.name || ''} / ${p.name || ''}`);
        return qualifiedLower === normalizedScope;
      })
      .sort((a, b) => {
        const aRank = a.id === access.activeProjId ? 0 : (access.isProjectLockedForSession(a.id) ? 2 : 1);
        const bRank = b.id === access.activeProjId ? 0 : (access.isProjectLockedForSession(b.id) ? 2 : 1);
        return aRank - bRank;
      });
    targetedProj = projNameMatches[0] || null;
  }

  if (targetedProj) {
    if (access.isProjectLockedForSession(targetedProj.id)) {
      return {
        scopeLabel: targetedProj.name,
        lockedNotice: `[Locked container]\nProject "${cleanInline(targetedProj.name)}" is locked — ask the user before accessing its chats.`,
        lockedPrompt: access.buildLockedContainerPrompt('project', targetedProj.id),
      };
    }
    return {
      scopeLabel: targetedProj.name,
      lockedFooter: [],
      filterFn: (chat) => chat.projectId === targetedProj.id,
    };
  }

  return {
    error: `Unknown scope "${rawScope}". Use "all", "active", "unfiled", "workspace", "project", or an existing Workspace/Project name.`,
  };
}

/**
 * Execute `recent_chats({ limit?, scope?, before?, after? })`.
 */
function executeRecentChats(input = {}, ctx = {}) {
  if (ctx.chatReferenceEnabled === false) {
    return { content: 'Chat Reference is turned off for this session.', isError: true };
  }
  const { userId } = ctx;
  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);

  let limit = RECENT_CHATS_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    const parsed = Number(input.limit);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return { content: '`limit` must be a positive integer (1–30).', isError: true };
    }
    limit = Math.min(RECENT_CHATS_MAX_LIMIT, Math.floor(parsed));
  }

  const beforeParsed = parseIsoBound(input.before, 'before');
  if (!beforeParsed.ok) return { content: beforeParsed.error, isError: true };
  const afterParsed = parseIsoBound(input.after, 'after');
  if (!afterParsed.ok) return { content: afterParsed.error, isError: true };
  if (
    Number.isFinite(afterParsed.ms)
    && Number.isFinite(beforeParsed.ms)
    && afterParsed.ms > beforeParsed.ms
  ) {
    return { content: '`after` must not be later than `before`.', isError: true };
  }

  const resolved = resolveChatReferenceScope(input.scope, { access, activePersonaId });
  if (resolved.error) {
    return { content: resolved.error, isError: true };
  }
  if (resolved.lockedNotice) {
    return {
      content: resolved.lockedNotice,
      display: {
        chatScope: resolved.scopeLabel,
        chatResultCount: 0,
        meta: 'locked',
        ...(resolved.lockedPrompt ? { lockedPrompt: resolved.lockedPrompt } : {}),
      },
    };
  }
  if (resolved.emptyNotice) {
    return {
      content: resolved.emptyNotice,
      display: { chatScope: resolved.scopeLabel, chatResultCount: 0, meta: '0 chats' },
    };
  }

  const chats = dal.listRecentChatsForReference(userId, {
    excludeConversationId: ctx.conversationId || null,
    beforeMs: beforeParsed.ms,
    afterMs: afterParsed.ms,
    filterFn: resolved.filterFn,
    limit,
  });

  const sections = [];
  if (chats.length === 0) {
    const dateQual = (input.before || input.after) ? ' matching the requested date range' : '';
    sections.push(`No accessible past chats found in scope "${resolved.scopeLabel}"${dateQual}.`);
  } else {
    const lines = chats.map((c, idx) => {
      const title = cleanInline(c.title || 'New Chat');
      const home = describeChatHome(c, access);
      const host = formatSubjectiveHost(c, activePersonaId);
      const lastStr = formatUtcTimestamp(c.lastMessageAt);
      return `${idx + 1}. "${title}" (chat_id: ${c.id})\n   - Last active: ${lastStr} · Home: ${home} · Host: ${host} · ${c.turnCount} ${c.turnCount === 1 ? 'turn' : 'turns'}`;
    });
    sections.push(`Recent chats (${chats.length} shown):\n${lines.join('\n')}`);
  }

  if (Array.isArray(resolved.lockedFooter) && resolved.lockedFooter.length > 0) {
    sections.push(`[Locked containers omitted: ${resolved.lockedFooter.join(', ')}. Ask the user before accessing them.]`);
  }

  return {
    content: sections.join('\n\n'),
    display: {
      chatScope: resolved.scopeLabel,
      chatResultCount: chats.length,
      meta: `${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}`,
    },
  };
}

/**
 * Execute `search_chats({ query, scope?, limit? })`.
 */
function executeSearchChats(input = {}, ctx = {}) {
  if (ctx.chatReferenceEnabled === false) {
    return { content: 'Chat Reference is turned off for this session.', isError: true };
  }
  const { userId } = ctx;
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) {
    return { content: 'A non-empty `query` string is required.', isError: true };
  }

  let limit = SEARCH_CHATS_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    const parsed = Number(input.limit);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return { content: '`limit` must be a positive integer (1–25).', isError: true };
    }
    limit = Math.min(SEARCH_CHATS_MAX_LIMIT, Math.floor(parsed));
  }

  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);
  const userName = lookupSubjectiveUserName(userId) || 'User';

  const resolved = resolveChatReferenceScope(input.scope, { access, activePersonaId });
  if (resolved.error) {
    return { content: resolved.error, isError: true };
  }
  if (resolved.lockedNotice) {
    return {
      content: resolved.lockedNotice,
      display: {
        query,
        chatScope: resolved.scopeLabel,
        chatResultCount: 0,
        meta: 'locked',
        ...(resolved.lockedPrompt ? { lockedPrompt: resolved.lockedPrompt } : {}),
      },
    };
  }
  if (resolved.emptyNotice) {
    return {
      content: resolved.emptyNotice,
      display: { query, chatScope: resolved.scopeLabel, chatResultCount: 0, meta: '0 matches' },
    };
  }

  const hits = dal.searchChatsForReference(userId, {
    query,
    excludeConversationId: ctx.conversationId || null,
    filterFn: resolved.filterFn,
    limit,
  });

  const sections = [];
  if (hits.length === 0) {
    sections.push(`No past chat messages matched "${query}" in scope "${resolved.scopeLabel}".`);
  } else {
    const formattedHits = hits.map((hit, idx) => {
      const { chat } = hit;
      const title = cleanInline(chat.title || 'New Chat');
      const home = describeChatHome(chat, access);
      const host = formatSubjectiveHost(chat, activePersonaId);
      const speaker = hit.role === 'user' ? cleanInline(userName) : host;
      const when = formatUtcTimestamp(hit.createdAt);
      const snippet = hit.snippet || '(attachment / non-text turn)';
      return [
        `${idx + 1}. "${title}" (chat_id: ${chat.id}) — Turn ${hit.turn} of ${hit.totalTurns}`,
        `   - Home: ${home} · Host: ${host} · ${when}`,
        `   - ${speaker}: "${snippet}"`,
      ].join('\n');
    });
    sections.push(
      `Found ${hits.length} matching turn${hits.length === 1 ? '' : 's'} for "${query}" (call \`read_chat\` with \`chat_id\` and \`start_turn\`/\`end_turn\` for full verbatim exchanges):\n\n${formattedHits.join('\n\n')}`
    );
  }

  if (Array.isArray(resolved.lockedFooter) && resolved.lockedFooter.length > 0) {
    sections.push(`[Locked containers omitted: ${resolved.lockedFooter.join(', ')}. Ask the user before accessing them.]`);
  }

  return {
    content: sections.join('\n\n'),
    display: {
      query,
      chatScope: resolved.scopeLabel,
      chatResultCount: hits.length,
      meta: `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`,
    },
  };
}

function summarizeMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const files = [];
  const tools = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    if (att.type === 'tool_event') {
      if (att.tool) {
        const target = att.topicTitle || att.filename || att.query || att.pageUrl || '';
        tools.push(target ? `${att.tool} (${cleanInline(target)})` : att.tool);
      }
    } else if (att.type === 'created_file') {
      files.push(`created ${cleanInline(att.fileName || 'file')}`);
    } else if (att.type === 'generated') {
      files.push(`generated image ${cleanInline(att.fileName || 'image')}`);
    } else if (att.type === 'youtube') {
      files.push(`YouTube (${cleanInline(att.videoId || att.url || 'video')})`);
    } else if (att.type === 'web_link') {
      files.push(`link ${cleanInline(att.url || att.label || '')}`);
    } else if (att.fileName || att.filename) {
      files.push(cleanInline(att.fileName || att.filename));
    }
  }
  const notes = [];
  if (files.length > 0) notes.push(`[Attachments: ${files.slice(0, 6).join(', ')}]`);
  if (tools.length > 0) notes.push(`[Tools run: ${tools.slice(0, 6).join(', ')}]`);
  return notes.join(' ');
}

/**
 * Execute `read_chat({ chat_id, start_turn?, end_turn? })`.
 */
function executeReadChat(input = {}, ctx = {}) {
  if (ctx.chatReferenceEnabled === false) {
    return { content: 'Chat Reference is turned off for this session.', isError: true };
  }
  const { userId } = ctx;
  const chatId = typeof input.chat_id === 'string' ? input.chat_id.trim() : '';
  if (!chatId) {
    return { content: 'A non-empty `chat_id` string is required.', isError: true };
  }

  if (ctx.conversationId && chatId === ctx.conversationId) {
    return {
      content: 'That `chat_id` is the current conversation — its transcript is already in your active context.',
      isError: true,
    };
  }

  const activePersonaId = (ctx.personaId && dal.getPersonaById(ctx.personaId, userId)) ? ctx.personaId : null;
  const access = loadContainerAccessContext(userId, ctx);
  const userName = lookupSubjectiveUserName(userId) || 'User';

  // Returns null if non-existent, owned by another user, or `is_private = 1`.
  const loaded = dal.getChatTurnsForReference(chatId, userId);
  if (!loaded || !loaded.chat) {
    return { content: `Chat "${chatId}" was not found or is not accessible.`, isError: true };
  }

  const { chat, turns } = loaded;

  // Unfiled chats belong strictly to their host persona — never leak existence to another persona.
  if (!isChatVisibleToPersona(chat, activePersonaId)) {
    return { content: `Chat "${chatId}" was not found or is not accessible.`, isError: true };
  }

  // Enforce Locked Workspace / Project boundaries without leaking hidden child project names
  // inside an externally locked Workspace.
  if (isChatLockedForSession(chat, access)) {
    const parentWs = chat.workspaceId ? access.wsById.get(chat.workspaceId) : null;
    if (parentWs && access.isWorkspaceLockedForSession(parentWs.id)) {
      return {
        content: `[Locked container]\nThis chat belongs to locked Workspace "${cleanInline(parentWs.name)}" — ask the user before accessing it.`,
        display: {
          chatId,
          turnRange: '',
          meta: 'locked',
          lockedPrompt: access.buildLockedContainerPrompt('workspace', parentWs.id),
        },
      };
    }
    const proj = chat.projectId ? access.projById.get(chat.projectId) : null;
    const lockedLabel = proj
      ? `Project "${cleanInline(proj.name)}"`
      : `Workspace "${cleanInline(parentWs?.name || 'Locked workspace')}"`;
    const lockedPrompt = proj
      ? access.buildLockedContainerPrompt('project', proj.id)
      : access.buildLockedContainerPrompt('workspace', parentWs?.id || chat.workspaceId);
    return {
      content: `[Locked container]\nThis chat belongs to locked ${lockedLabel} — ask the user before accessing it.`,
      display: { chatId, turnRange: '', meta: 'locked', lockedPrompt },
    };
  }

  const totalTurns = turns.length;
  if (totalTurns === 0) {
    return {
      content: `Chat "${cleanInline(chat.title)}" (chat_id: ${chat.id}) has no messages yet.`,
      display: { chatId: chat.id, chatTitle: chat.title, turnRange: '', meta: '0 turns' },
    };
  }

  let startTurn = 1;
  let endTurn = Math.min(totalTurns, READ_CHAT_MAX_TURNS);

  const hasStart = input.start_turn !== undefined && input.start_turn !== null;
  const hasEnd = input.end_turn !== undefined && input.end_turn !== null;

  if (hasStart) {
    const parsedStart = Number(input.start_turn);
    if (!Number.isFinite(parsedStart) || parsedStart < 1) {
      return { content: '`start_turn` must be a positive 1-based integer.', isError: true };
    }
    startTurn = Math.floor(parsedStart);
  }
  if (hasEnd) {
    const parsedEnd = Number(input.end_turn);
    if (!Number.isFinite(parsedEnd) || parsedEnd < 1) {
      return { content: '`end_turn` must be a positive 1-based integer.', isError: true };
    }
    endTurn = Math.floor(parsedEnd);
  }

  if (hasStart && !hasEnd) {
    endTurn = Math.min(totalTurns, startTurn + READ_CHAT_MAX_TURNS - 1);
  } else if (!hasStart && hasEnd) {
    endTurn = Math.min(totalTurns, endTurn);
    startTurn = Math.max(1, endTurn - READ_CHAT_MAX_TURNS + 1);
  }

  if (startTurn > endTurn) {
    return { content: '`start_turn` must be less than or equal to `end_turn`.', isError: true };
  }
  if (startTurn > totalTurns) {
    return {
      content: `Requested \`start_turn: ${startTurn}\` exceeds this chat's length (${totalTurns} ${totalTurns === 1 ? 'turn' : 'turns'}).`,
      isError: true,
    };
  }

  let clampedByTurnLimit = false;
  let effectiveEnd = Math.min(totalTurns, endTurn);
  if (effectiveEnd - startTurn + 1 > READ_CHAT_MAX_TURNS) {
    effectiveEnd = startTurn + READ_CHAT_MAX_TURNS - 1;
    clampedByTurnLimit = true;
  }

  const title = cleanInline(chat.title || 'New Chat');
  const home = describeChatHome(chat, access);
  const host = formatSubjectiveHost(chat, activePersonaId);
  const headerLines = [
    `### Chat: "${title}"`,
    `- chat_id: ${chat.id}`,
    `- Home: ${home}`,
    `- Host: ${host}`,
    `- Total turns: ${totalTurns}`,
  ];
  const headerText = headerLines.join('\n');

  const sliceTurns = turns.slice(startTurn - 1, effectiveEnd);
  const renderedTurns = [];
  let usedChars = headerText.length + 120;
  let lastIncludedTurn = startTurn - 1;
  let truncatedByCharBudget = false;

  for (const turnObj of sliceTurns) {
    const msgBlocks = turnObj.messages.map((m) => {
      const speaker = m.role === 'user' ? cleanInline(userName) : host;
      const when = formatUtcTimestamp(m.createdAt);
      const attNote = summarizeMessageAttachments(m.attachments);
      const bodyParts = [];
      if (m.content && m.content.trim()) bodyParts.push(m.content.trim());
      if (attNote) bodyParts.push(attNote);
      const body = bodyParts.join('\n') || '(empty message)';
      return `**${speaker}** (${when}):\n${body}`;
    });
    let turnBlock = `#### Turn ${turnObj.turn}\n${msgBlocks.join('\n\n')}`;

    const budgetLeft = READ_CHAT_MAX_CHARS - usedChars;
    if (renderedTurns.length > 0 && turnBlock.length + 2 > budgetLeft) {
      truncatedByCharBudget = true;
      break;
    }
    if (renderedTurns.length === 0 && turnBlock.length > budgetLeft) {
      const safeCap = Math.max(256, budgetLeft - 64);
      turnBlock = `${turnBlock.slice(0, safeCap)}\n…[turn truncated at 16 KB per-call budget]`;
      truncatedByCharBudget = sliceTurns.length > 1;
    }
    renderedTurns.push(turnBlock);
    usedChars += turnBlock.length + 2;
    lastIncludedTurn = turnObj.turn;
  }

  const shownRange = startTurn === lastIncludedTurn
    ? `${startTurn}`
    : `${startTurn}–${lastIncludedTurn}`;

  const footerNotes = [];
  footerNotes.push(`[Showing turns ${shownRange} of ${totalTurns}.]`);
  if (truncatedByCharBudget || clampedByTurnLimit || lastIncludedTurn < totalTurns) {
    const nextStart = lastIncludedTurn + 1;
    if (nextStart <= totalTurns) {
      footerNotes.push(
        `Call \`read_chat({ chat_id: "${chat.id}", start_turn: ${nextStart} })\` to continue reading later turns.`
      );
    }
  }

  return {
    content: [headerText, renderedTurns.join('\n\n'), footerNotes.join(' ')].join('\n\n'),
    display: {
      chatId: chat.id,
      chatTitle: title,
      turnRange: shownRange,
      meta: startTurn === lastIncludedTurn ? `turn ${shownRange}` : `turns ${shownRange}`,
    },
  };
}

module.exports = {
  READ_CHAT_MAX_TURNS,
  READ_CHAT_MAX_CHARS,
  parseIsoBound,
  executeRecentChats,
  executeSearchChats,
  executeReadChat,
};
