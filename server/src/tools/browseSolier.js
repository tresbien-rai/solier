/**
 * Study Browsing (`browse_solier`) Tool Executor
 * (`MEM-06`, docs/design/MEMORY_SYSTEM_DESIGN.md D5, D6, §3, §4).
 *
 * Presents Solier's virtual study hierarchy as clean browsable shelves:
 *   - `/` — high-level overview: current chat home, Workspaces & Projects tree
 *       (marking `[locked]` containers by name only without leaking child projects or counts),
 *       this Persona's unfiled personal chat count, and the Persona Roster summary.
 *   - `/workspaces` & `/workspaces/<id_or_name>` — container instructions summary, child
 *       projects, file names/sizes, non-private chat titles/dates/hosts, and visible
 *       Workspace notes (Shared + active Persona's Personal notes).
 *   - `/projects` & `/projects/<id_or_name>` (or `/workspaces/<ws>/projects/<proj>`) —
 *       project instructions summary, files, non-private chats, and visible Project notes.
 *   - `/unfiled` — active Persona's own non-private unfiled personal chats.
 *   - `/personas` & `/personas/<id_or_name>` — "who else is in the room" directory:
 *       display name + localized aliases, Role / Tagline, filled Basic details, and
 *       Calling card (or zero-cost Personality fallback). Never exposes raw prompt text,
 *       private/unfiled chats, or another Persona's General/Personal memories.
 */

const dal = require('../db/dal');
const { loadContainerAccessContext, lookupSubjectiveUserName } = require('./memories');
const { cleanInline, formatSubjectiveMemoryAuthor } = require('../prompts/memoryIndex');
const { buildServerCallingCardFallback } = require('../prompts/callingCard');

const BROWSE_SOLIER_MAX_CHARS = 16384;
const MAX_PREVIEW_INSTRUCTIONS_CHARS = 420;
const MAX_LISTED_FILES = 30;
const MAX_LISTED_CHATS = 15;
const MAX_LISTED_NOTES = 25;

function formatCompactBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

function formatUtcDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown date';
  try {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  } catch {
    return 'unknown date';
  }
}

function clipText(raw, maxLen) {
  const text = cleanInline(raw);
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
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

function normalizeBrowsePath(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw || raw === '/') return { normalized: '/', segments: [] };
  const stripped = raw.replace(/^\/+|\/+$/g, '');
  if (!stripped) return { normalized: '/', segments: [] };
  const segments = stripped
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg).trim();
      } catch {
        return seg.trim();
      }
    })
    .filter(Boolean);
  if (segments.length === 0) return { normalized: '/', segments: [] };
  return {
    normalized: `/${segments.join('/')}`,
    segments,
  };
}

function clampShelfOutput(text) {
  if (text.length <= BROWSE_SOLIER_MAX_CHARS) return text;
  const cut = text.slice(0, BROWSE_SOLIER_MAX_CHARS - 110).trimEnd();
  return `${cut}\n\n…[truncated at 16 KB per-call budget — browse a more specific subpath for full details]`;
}

function collectPersonaAliases(persona) {
  const baseName = cleanInline(persona?.name || '');
  const meta = persona?.localizedMeta && typeof persona.localizedMeta === 'object'
    ? persona.localizedMeta
    : {};
  const seen = new Set(baseName ? [baseName.toLowerCase()] : []);
  const aliases = [];
  for (const entry of Object.values(meta)) {
    const locName = cleanInline(entry?.name || '');
    if (locName && !seen.has(locName.toLowerCase())) {
      seen.add(locName.toLowerCase());
      aliases.push(locName);
    }
  }
  return aliases;
}

function collectPersonaFullNameWithAliases(persona) {
  const prof = persona?.profile && typeof persona.profile === 'object' ? persona.profile : {};
  const baseFull = cleanInline(prof.fullName || '');
  const meta = persona?.localizedMeta && typeof persona.localizedMeta === 'object'
    ? persona.localizedMeta
    : {};
  const seen = new Set(baseFull ? [baseFull.toLowerCase()] : []);
  const fullAliases = [];
  for (const entry of Object.values(meta)) {
    const locFull = cleanInline(entry?.fullName || '');
    if (locFull && !seen.has(locFull.toLowerCase())) {
      seen.add(locFull.toLowerCase());
      fullAliases.push(locFull);
    }
  }
  if (!baseFull && fullAliases.length === 0) return '';
  if (!baseFull) return fullAliases.join(', ');
  return fullAliases.length > 0 ? `${baseFull} (${fullAliases.join(', ')})` : baseFull;
}

function humanizeTraitId(id) {
  const raw = String(id || '').trim().replace(/_/g, ' ');
  if (!raw) return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Derive a non-duplicative Calling card summary for `/personas` entries when
 * `persona.calling_card` is empty: uses only structured Personality traits and
 * Personality prose (never raw `systemPrompt` and without repeating `Role / Tagline`
 * or `Basic details` already printed immediately above `- Calling card:`).
 */
function buildDirectoryCallingCardFallback(persona) {
  const traitsObj = (persona?.traits && typeof persona.traits === 'object') ? persona.traits : {};
  const personalityPicks = Array.isArray(traitsObj.personality) ? traitsObj.personality : [];
  const chipLabels = [];
  for (const pick of personalityPicks) {
    if (!pick || typeof pick.id !== 'string') continue;
    const lbl = humanizeTraitId(pick.id);
    const customText = typeof pick.text === 'string' ? cleanInline(pick.text) : '';
    if (customText) {
      chipLabels.push(lbl ? `${lbl} (${customText})` : customText);
    } else if (lbl) {
      chipLabels.push(lbl);
    }
  }
  const sectionsObj = (persona?.sections && typeof persona.sections === 'object') ? persona.sections : {};
  const personalityFree = typeof sectionsObj.personality === 'string' ? cleanInline(sectionsObj.personality) : '';

  if (chipLabels.length > 0 && personalityFree) {
    return clipText(`Personality: ${chipLabels.join(', ')}. ${personalityFree}`, 1200);
  }
  if (chipLabels.length > 0) {
    return clipText(`Personality: ${chipLabels.join(', ')}`, 1200);
  }
  if (personalityFree) {
    return clipText(`Personality: ${personalityFree}`, 1200);
  }
  return cleanInline(buildServerCallingCardFallback(persona));
}

function formatPersonaDirectoryEntry(persona, activePersonaId) {
  const name = cleanInline(persona.name || 'Unnamed Persona');
  const aliases = collectPersonaAliases(persona);
  const isSelf = Boolean(activePersonaId && persona.id === activePersonaId);
  const aliasPart = aliases.length > 0 ? ` (${aliases.join(', ')})` : '';
  const selfPart = isSelf ? ' — you' : '';
  const header = `### ${name}${aliasPart}${selfPart}\n- Path: /personas/${persona.id}`;

  const lines = [header];
  const roleLabel = cleanInline(persona.roleLabel ?? persona.role_label ?? '');
  const tagline = cleanInline(persona.tagline || '');
  if (roleLabel || tagline) {
    const badge = [roleLabel, tagline].filter(Boolean).join(' — ');
    lines.push(`- Role / Tagline: ${badge}`);
  }

  const prof = persona.profile && typeof persona.profile === 'object' ? persona.profile : {};
  const fullNameFormatted = collectPersonaFullNameWithAliases(persona);
  const detailPairs = [
    ['Full name', fullNameFormatted],
    ['Role / Occupation', cleanInline(prof.role || '')],
    ['Gender / Sex', cleanInline(prof.gender || '')],
    ['Age', cleanInline(prof.age || '')],
    ['Identity', cleanInline(prof.identity || '')],
    ['Language & culture', cleanInline(prof.language || '')],
  ];
  const filledDetails = detailPairs
    .filter(([, val]) => Boolean(val))
    .map(([label, val]) => `${label}: ${val}`);
  if (filledDetails.length > 0) {
    lines.push(`- Basic details: ${filledDetails.join(' · ')}`);
  }

  const authoredCard = cleanInline(persona.callingCard ?? persona.calling_card ?? '');
  const effectiveCard = authoredCard || buildDirectoryCallingCardFallback(persona);
  lines.push(`- Calling card: ${effectiveCard || 'none yet'}`);

  return lines.join('\n');
}

function findWorkspaceByRef(access, ref) {
  const trimmed = String(ref || '').trim();
  if (!trimmed) return null;
  if (access.wsById.has(trimmed)) return access.wsById.get(trimmed);
  const lower = trimmed.toLowerCase();
  const matches = access.workspaces
    .filter((w) => (w.name || '').trim().toLowerCase() === lower)
    .sort((a, b) => {
      const aRank = a.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(a.id) ? 2 : 1);
      const bRank = b.id === access.activeWsId ? 0 : (access.isWorkspaceLockedForSession(b.id) ? 2 : 1);
      return aRank - bRank;
    });
  return matches[0] || null;
}

function findProjectByRef(access, ref, { withinWorkspaceId = null } = {}) {
  const trimmed = String(ref || '').trim();
  if (!trimmed) return null;
  const isHidden = (proj) => Boolean(
    proj
    && proj.workspace_id
    && access.isWorkspaceLockedForSession(proj.workspace_id)
  );

  const byId = access.projById.get(trimmed);
  if (byId) {
    if (withinWorkspaceId && byId.workspace_id !== withinWorkspaceId) return null;
    if (isHidden(byId)) return null;
    return byId;
  }

  const lower = trimmed.toLowerCase();
  const normQual = lower.replace(/\s*\/\s*/g, ' / ');
  const candidates = access.projects
    .filter((p) => {
      if (withinWorkspaceId && p.workspace_id !== withinWorkspaceId) return false;
      if (isHidden(p)) return false;
      if ((p.name || '').trim().toLowerCase() === lower) return true;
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
  return candidates[0] || null;
}

function describeActiveSessionHome(access) {
  if (access.activeProjId) {
    const p = access.projById.get(access.activeProjId);
    const w = p?.workspace_id ? access.wsById.get(p.workspace_id) : null;
    if (p && w) return `Project "${cleanInline(w.name)} / ${cleanInline(p.name)}" (/projects/${p.id})`;
    if (p) return `Project "${cleanInline(p.name)}" (/projects/${p.id})`;
  }
  if (access.activeWsId) {
    const w = access.wsById.get(access.activeWsId);
    if (w) return `Workspace "${cleanInline(w.name)}" (/workspaces/${w.id})`;
  }
  return 'Unfiled (personal chat)';
}

function formatWorkspaceStatusTags(ws, access) {
  const tags = [];
  if (access.activeWsId === ws.id && !access.activeProjId) tags.push('current home');
  else if (access.activeWsId === ws.id) tags.push('current workspace');
  if (ws.is_locked === 1 && !access.isWorkspaceLockedForSession(ws.id) && access.activeWsId !== ws.id) {
    tags.push('temporarily unlocked');
  }
  return tags.length > 0 ? ` [${tags.join(', ')}]` : '';
}

function formatProjectStatusTags(proj, access) {
  const tags = [];
  if (access.activeProjId === proj.id) tags.push('current home');
  if (
    (proj.is_locked === 1 || (proj.workspace_id && access.wsById.get(proj.workspace_id)?.is_locked === 1))
    && !access.isProjectLockedForSession(proj.id)
    && access.activeProjId !== proj.id
  ) {
    tags.push('temporarily unlocked');
  }
  return tags.length > 0 ? ` [${tags.join(', ')}]` : '';
}

function buildLockedResponse(access, containerType, containerId, browsePath) {
  const prompt = access.buildLockedContainerPrompt(containerType, containerId);
  const label = prompt.containerType === 'project'
    ? (prompt.parentWorkspaceName
        ? `Project "${prompt.parentWorkspaceName} / ${prompt.containerName}"`
        : `Project "${prompt.containerName}"`)
    : `Workspace "${prompt.containerName}"`;
  return {
    content: `[Locked container]\n${label} is locked — ask the user for permission before accessing its contents. An in-chat permission prompt has been shown to the user.`,
    display: {
      browsePath,
      meta: 'locked',
      lockedPrompt: prompt,
    },
  };
}

function renderWorkspaceDetail({ userId, ws, access, activePersonaId, activeConversationId = null, userName, allNonPrivateChats }) {
  const wsName = cleanInline(ws.name || 'Workspace');
  const statusTag = formatWorkspaceStatusTags(ws, access);
  const instr = clipText(ws.instructions || '', MAX_PREVIEW_INSTRUCTIONS_CHARS) || 'none';

  const childProjects = access.projects.filter((p) => p.workspace_id === ws.id);
  const projectLines = childProjects.length === 0
    ? ['none']
    : childProjects.map((p) => {
        const pName = cleanInline(p.name || 'Project');
        if (access.isProjectLockedForSession(p.id)) {
          return `- [locked] Project "${pName}" (path: /projects/${p.id})`;
        }
        const pChats = allNonPrivateChats.filter((c) => c.projectId === p.id).length;
        const pFiles = Number(p.file_count || 0);
        const pNotes = dal.listMemoryTopics(userId, { projectId: p.id, tier: 'all', sort: 'recent' })
          .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId)).length;
        return `- Project "${pName}"${formatProjectStatusTags(p, access)} (path: /projects/${p.id}) — ${pFiles} ${pFiles === 1 ? 'file' : 'files'}, ${pChats} ${pChats === 1 ? 'chat' : 'chats'}, ${pNotes} ${pNotes === 1 ? 'note' : 'notes'}`;
      });

  const wsFiles = dal.listWorkspaceFiles(ws.id) || [];
  const fileLines = wsFiles.length === 0
    ? ['none']
    : wsFiles.slice(0, MAX_LISTED_FILES).map((f) => {
        const fn = cleanInline(f.filename || 'file');
        const mime = cleanInline(f.mime_type || '');
        const size = formatCompactBytes(f.size_bytes);
        return `- ${fn} (${mime ? `${mime}, ` : ''}${size})`;
      });
  if (wsFiles.length > MAX_LISTED_FILES) {
    fileLines.push(`- …and ${wsFiles.length - MAX_LISTED_FILES} more file(s)`);
  }

  // Direct Workspace chats + unlocked child-project chats (never chats from locked child projects!)
  const wsChats = allNonPrivateChats.filter((c) => {
    if (c.workspaceId !== ws.id) return false;
    if (c.projectId && access.isProjectLockedForSession(c.projectId)) return false;
    return true;
  });
  const chatLines = wsChats.length === 0
    ? ['none']
    : wsChats.slice(0, MAX_LISTED_CHATS).map((c) => {
        const title = cleanInline(c.title || 'New Chat');
        const currentTag = activeConversationId && c.id === activeConversationId ? ' [current chat]' : '';
        const host = formatSubjectiveHost(c, activePersonaId);
        const projBadge = c.projectId
          ? ` · Project: "${cleanInline(access.projById.get(c.projectId)?.name || c.projectName || 'Project')}"`
          : ' · Workspace-level';
        return `- "${title}"${currentTag} (chat_id: ${c.id}) — ${formatUtcDate(c.lastMessageAt)} · Host: ${host} · ${c.turnCount} ${c.turnCount === 1 ? 'turn' : 'turns'}${projBadge}`;
      });
  if (wsChats.length > MAX_LISTED_CHATS) {
    chatLines.push(`- …and ${wsChats.length - MAX_LISTED_CHATS} older chat(s)`);
  }

  const wsNotes = dal.listMemoryTopics(userId, { workspaceId: ws.id, tier: 'all', sort: 'recent' })
    .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
  const noteLines = wsNotes.length === 0
    ? ['none']
    : wsNotes.slice(0, MAX_LISTED_NOTES).map((t) => {
        const title = cleanInline(t.title || t.slug);
        const summary = cleanInline(t.summary || '');
        const author = formatSubjectiveMemoryAuthor(t, { activePersonaId, userName });
        const personalBadge = t.personaId ? 'personal; ' : '';
        const sumPart = summary && summary.toLowerCase() !== title.toLowerCase() ? ` — ${summary}` : '';
        return `- [${cleanInline(t.slug)}] ${title}${sumPart} (${personalBadge}${author})`;
      });
  if (wsNotes.length > MAX_LISTED_NOTES) {
    noteLines.push(`- …and ${wsNotes.length - MAX_LISTED_NOTES} more note(s)`);
  }

  const body = [
    `## Workspace: "${wsName}"${statusTag}`,
    `- Path: /workspaces/${ws.id}`,
    `- Instructions summary: ${instr}`,
    '',
    `### Projects (${childProjects.length})`,
    projectLines.join('\n'),
    '',
    `### Workspace Files (${wsFiles.length})`,
    fileLines.join('\n'),
    '',
    `### Recent Non-Private Chats (${wsChats.length})`,
    chatLines.join('\n'),
    '',
    `### Workspace Notes (${wsNotes.length})`,
    noteLines.join('\n'),
  ].join('\n');

  return {
    content: clampShelfOutput(body),
    display: {
      browsePath: `/workspaces/${wsName}`,
      meta: `${childProjects.length} ${childProjects.length === 1 ? 'project' : 'projects'} · ${wsFiles.length} ${wsFiles.length === 1 ? 'file' : 'files'}`,
    },
  };
}

function renderProjectDetail({ userId, proj, access, activePersonaId, activeConversationId = null, userName, allNonPrivateChats }) {
  const projName = cleanInline(proj.name || 'Project');
  const parentWs = proj.workspace_id ? access.wsById.get(proj.workspace_id) : null;
  const wsName = parentWs ? cleanInline(parentWs.name || 'Workspace') : '';
  const statusTag = formatProjectStatusTags(proj, access);
  const instr = clipText(proj.instructions || '', MAX_PREVIEW_INSTRUCTIONS_CHARS) || 'none';

  const projFiles = dal.listProjectFiles(proj.id) || [];
  const fileLines = projFiles.length === 0
    ? ['none']
    : projFiles.slice(0, MAX_LISTED_FILES).map((f) => {
        const fn = cleanInline(f.filename || 'file');
        const mime = cleanInline(f.mime_type || '');
        const size = formatCompactBytes(f.size_bytes);
        return `- ${fn} (${mime ? `${mime}, ` : ''}${size})`;
      });
  if (projFiles.length > MAX_LISTED_FILES) {
    fileLines.push(`- …and ${projFiles.length - MAX_LISTED_FILES} more file(s)`);
  }

  const projChats = allNonPrivateChats.filter((c) => c.projectId === proj.id);
  const chatLines = projChats.length === 0
    ? ['none']
    : projChats.slice(0, MAX_LISTED_CHATS).map((c) => {
        const title = cleanInline(c.title || 'New Chat');
        const currentTag = activeConversationId && c.id === activeConversationId ? ' [current chat]' : '';
        const host = formatSubjectiveHost(c, activePersonaId);
        return `- "${title}"${currentTag} (chat_id: ${c.id}) — ${formatUtcDate(c.lastMessageAt)} · Host: ${host} · ${c.turnCount} ${c.turnCount === 1 ? 'turn' : 'turns'}`;
      });
  if (projChats.length > MAX_LISTED_CHATS) {
    chatLines.push(`- …and ${projChats.length - MAX_LISTED_CHATS} older chat(s)`);
  }

  const projNotes = dal.listMemoryTopics(userId, { projectId: proj.id, tier: 'all', sort: 'recent' })
    .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId));
  const noteLines = projNotes.length === 0
    ? ['none']
    : projNotes.slice(0, MAX_LISTED_NOTES).map((t) => {
        const title = cleanInline(t.title || t.slug);
        const summary = cleanInline(t.summary || '');
        const author = formatSubjectiveMemoryAuthor(t, { activePersonaId, userName });
        const personalBadge = t.personaId ? 'personal; ' : '';
        const sumPart = summary && summary.toLowerCase() !== title.toLowerCase() ? ` — ${summary}` : '';
        return `- [${cleanInline(t.slug)}] ${title}${sumPart} (${personalBadge}${author})`;
      });
  if (projNotes.length > MAX_LISTED_NOTES) {
    noteLines.push(`- …and ${projNotes.length - MAX_LISTED_NOTES} more note(s)`);
  }

  const heading = wsName ? `## Project: "${wsName} / ${projName}"${statusTag}` : `## Project: "${projName}"${statusTag}`;
  const body = [
    heading,
    `- Path: /projects/${proj.id}`,
    ...(parentWs ? [`- Parent Workspace: "${wsName}" (/workspaces/${parentWs.id})`] : []),
    `- Instructions summary: ${instr}`,
    '',
    `### Project Files (${projFiles.length})`,
    fileLines.join('\n'),
    '',
    `### Recent Non-Private Chats (${projChats.length})`,
    chatLines.join('\n'),
    '',
    `### Project Notes (${projNotes.length})`,
    noteLines.join('\n'),
  ].join('\n');

  return {
    content: clampShelfOutput(body),
    display: {
      browsePath: wsName ? `/projects/${wsName} / ${projName}` : `/projects/${projName}`,
      meta: `${projFiles.length} ${projFiles.length === 1 ? 'file' : 'files'} · ${projChats.length} ${projChats.length === 1 ? 'chat' : 'chats'}`,
    },
  };
}

/**
 * Execute `browse_solier({ path? })`.
 */
function executeBrowseSolier(input = {}, ctx = {}) {
  if (ctx.browseSolierEnabled === false) {
    return { content: 'Study Browsing is turned off for this session.', isError: true };
  }

  const { userId } = ctx;
  const activeConversationId = ctx.conversationId || null;
  const activePersona = ctx.personaId ? dal.getPersonaById(ctx.personaId, userId) : null;
  const activePersonaId = activePersona ? activePersona.id : null;
  const access = loadContainerAccessContext(userId, ctx);
  const userName = lookupSubjectiveUserName(userId);
  const { normalized, segments } = normalizeBrowsePath(input.path);

  // Load non-private conversations with >= 1 message once (cap 500 for summary counts & recent shelf lists).
  const allNonPrivateChats = dal.listRecentChatsForReference(userId, {
    excludeConversationId: null,
    limit: 500,
  });

  // ---------------------------------------------------------------------------
  // 1. Root Study Overview: `/`
  // ---------------------------------------------------------------------------
  if (segments.length === 0) {
    const personas = dal.getActivePersonasByUser(userId) || [];
    const ownUnfiledChats = activePersonaId
      ? allNonPrivateChats.filter((c) => !c.workspaceId && !c.projectId && c.personaId === activePersonaId)
      : [];

    const wsLines = [];
    for (const ws of access.workspaces) {
      const wsName = cleanInline(ws.name || 'Workspace');
      if (access.isWorkspaceLockedForSession(ws.id)) {
        wsLines.push(`- [locked] Workspace "${wsName}" (path: /workspaces/${ws.id})`);
        continue;
      }
      const childProjs = access.projects.filter((p) => p.workspace_id === ws.id);
      const wsDirectFiles = Number(ws.file_count || 0);
      const wsAccessibleChats = allNonPrivateChats.filter(
        (c) => c.workspaceId === ws.id && (!c.projectId || !access.isProjectLockedForSession(c.projectId))
      ).length;
      const wsNotes = dal.listMemoryTopics(userId, { workspaceId: ws.id, tier: 'all', sort: 'recent' })
        .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId)).length;

      wsLines.push(
        `- Workspace "${wsName}"${formatWorkspaceStatusTags(ws, access)} (path: /workspaces/${ws.id}) — ${childProjs.length} ${childProjs.length === 1 ? 'project' : 'projects'}, ${wsDirectFiles} ${wsDirectFiles === 1 ? 'file' : 'files'}, ${wsAccessibleChats} ${wsAccessibleChats === 1 ? 'chat' : 'chats'}, ${wsNotes} ${wsNotes === 1 ? 'note' : 'notes'}`
      );

      for (const proj of childProjs) {
        const pName = cleanInline(proj.name || 'Project');
        if (access.isProjectLockedForSession(proj.id)) {
          wsLines.push(`  - [locked] Project "${pName}" (path: /projects/${proj.id})`);
        } else {
          const pFiles = Number(proj.file_count || 0);
          const pChats = allNonPrivateChats.filter((c) => c.projectId === proj.id).length;
          const pNotes = dal.listMemoryTopics(userId, { projectId: proj.id, tier: 'all', sort: 'recent' })
            .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId)).length;
          wsLines.push(
            `  - Project "${pName}"${formatProjectStatusTags(proj, access)} (path: /projects/${proj.id}) — ${pFiles} ${pFiles === 1 ? 'file' : 'files'}, ${pChats} ${pChats === 1 ? 'chat' : 'chats'}, ${pNotes} ${pNotes === 1 ? 'note' : 'notes'}`
          );
        }
      }
    }

    // Legacy standalone projects (`workspace_id IS NULL`), if any
    const orphanProjects = access.projects.filter((p) => !p.workspace_id);
    for (const proj of orphanProjects) {
      const pName = cleanInline(proj.name || 'Project');
      if (access.isProjectLockedForSession(proj.id)) {
        wsLines.push(`- [locked] Project "${pName}" (path: /projects/${proj.id})`);
      } else {
        const pFiles = Number(proj.file_count || 0);
        const pChats = allNonPrivateChats.filter((c) => c.projectId === proj.id).length;
        const pNotes = dal.listMemoryTopics(userId, { projectId: proj.id, tier: 'all', sort: 'recent' })
          .filter((t) => access.isTopicVisibleToPersona(t, activePersonaId)).length;
        wsLines.push(
          `- Project "${pName}"${formatProjectStatusTags(proj, access)} (path: /projects/${proj.id}) — ${pFiles} ${pFiles === 1 ? 'file' : 'files'}, ${pChats} ${pChats === 1 ? 'chat' : 'chats'}, ${pNotes} ${pNotes === 1 ? 'note' : 'notes'}`
        );
      }
    }

    const rosterPreview = personas
      .map((p) => {
        const nm = cleanInline(p.name || 'Persona');
        return activePersonaId && p.id === activePersonaId ? `${nm} (you)` : nm;
      })
      .join(', ');

    const body = [
      '## Solier Study Overview (`/`)',
      `- Current session home: ${describeActiveSessionHome(access)}`,
      '',
      `### Workspaces & Projects (${access.workspaces.length} ${access.workspaces.length === 1 ? 'workspace' : 'workspaces'}) — browse \`/workspaces/<id_or_name>\` or \`/projects/<id_or_name>\``,
      wsLines.length > 0 ? wsLines.join('\n') : 'none yet',
      '',
      '### Your Unfiled Personal Chats (`/unfiled`)',
      activePersonaId
        ? `${ownUnfiledChats.length} non-private unfiled ${ownUnfiledChats.length === 1 ? 'chat' : 'chats'} with you`
        : 'No active persona bound to this session',
      '',
      `### Persona Roster (\`/personas\` — ${personas.length} ${personas.length === 1 ? 'persona' : 'personas'})`,
      personas.length > 0
        ? `${rosterPreview}\n(Call \`browse_solier({ path: "/personas" })\` to view Calling Cards and profiles.)`
        : 'none',
    ].join('\n');

    return {
      content: clampShelfOutput(body),
      display: {
        browsePath: '/',
        meta: `${access.workspaces.length} ${access.workspaces.length === 1 ? 'workspace' : 'workspaces'} · ${personas.length} ${personas.length === 1 ? 'persona' : 'personas'}`,
      },
    };
  }

  const root = segments[0].toLowerCase();

  // ---------------------------------------------------------------------------
  // 2. `/personas` and `/personas/<id_or_name>`
  // ---------------------------------------------------------------------------
  if (root === 'personas' || root === 'persona') {
    const personas = dal.getActivePersonasByUser(userId) || [];
    if (segments.length === 1) {
      const entries = personas.map((p) => formatPersonaDirectoryEntry(p, activePersonaId));
      const body = [
        `## Persona Directory (\`/personas\` — ${personas.length} ${personas.length === 1 ? 'persona' : 'personas'})`,
        entries.length > 0 ? entries.join('\n\n') : 'none',
      ].join('\n\n');
      return {
        content: clampShelfOutput(body),
        display: {
          browsePath: '/personas',
          meta: `${personas.length} ${personas.length === 1 ? 'persona' : 'personas'}`,
        },
      };
    }

    const ref = segments.slice(1).join('/').trim();
    const refLower = ref.toLowerCase();
    const matched = personas.find((p) => {
      if (p.id === ref) return true;
      if ((p.name || '').trim().toLowerCase() === refLower) return true;
      return collectPersonaAliases(p).some((alias) => alias.toLowerCase() === refLower);
    });
    if (!matched) {
      return {
        content: `Persona "${cleanInline(ref)}" was not found. Call \`browse_solier({ path: "/personas" })\` to list the Persona Roster.`,
        isError: true,
      };
    }

    return {
      content: clampShelfOutput(formatPersonaDirectoryEntry(matched, activePersonaId)),
      display: {
        browsePath: `/personas/${cleanInline(matched.name)}`,
        meta: 'calling card',
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 3. `/unfiled` — this Persona's own non-private unfiled personal chats
  // ---------------------------------------------------------------------------
  if (root === 'unfiled' || root === 'personal') {
    if (!activePersonaId) {
      return {
        content: 'No active persona is bound to this conversation, so there are no personal unfiled chats.',
        display: { browsePath: '/unfiled', meta: '0 chats' },
      };
    }
    const ownUnfiled = allNonPrivateChats.filter(
      (c) => !c.workspaceId && !c.projectId && c.personaId === activePersonaId
    );
    const lines = ownUnfiled.length === 0
      ? ['none']
      : ownUnfiled.slice(0, MAX_LISTED_CHATS).map((c) => {
          const currentTag = activeConversationId && c.id === activeConversationId ? ' [current chat]' : '';
          return `- "${cleanInline(c.title || 'New Chat')}"${currentTag} (chat_id: ${c.id}) — ${formatUtcDate(c.lastMessageAt)} · ${c.turnCount} ${c.turnCount === 1 ? 'turn' : 'turns'}`;
        });
    if (ownUnfiled.length > MAX_LISTED_CHATS) {
      lines.push(`- …and ${ownUnfiled.length - MAX_LISTED_CHATS} older unfiled chat(s)`);
    }
    return {
      content: clampShelfOutput([
        `## Your Unfiled Personal Chats (\`/unfiled\` — ${ownUnfiled.length})`,
        lines.join('\n'),
      ].join('\n\n')),
      display: {
        browsePath: '/unfiled',
        meta: `${ownUnfiled.length} ${ownUnfiled.length === 1 ? 'chat' : 'chats'}`,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 4. `/workspaces`, `/workspaces/<ws>`, `/workspaces/<ws>/projects/<proj>`, `/workspaces/<ws>/<proj>`
  // ---------------------------------------------------------------------------
  if (root === 'workspaces' || root === 'workspace') {
    if (segments.length === 1) {
      const blocks = access.workspaces.map((ws) => {
        const wsName = cleanInline(ws.name || 'Workspace');
        if (access.isWorkspaceLockedForSession(ws.id)) {
          return `- [locked] Workspace "${wsName}" (path: /workspaces/${ws.id})`;
        }
        const instr = clipText(ws.instructions || '', 140);
        const childProjs = access.projects.filter((p) => p.workspace_id === ws.id);
        const projPart = childProjs.length > 0
          ? '\n' + childProjs.map((p) => {
              const pName = cleanInline(p.name || 'Project');
              return access.isProjectLockedForSession(p.id)
                ? `  - [locked] Project "${pName}" (path: /projects/${p.id})`
                : `  - Project "${pName}"${formatProjectStatusTags(p, access)} (path: /projects/${p.id})`;
            }).join('\n')
          : '';
        return `- Workspace "${wsName}"${formatWorkspaceStatusTags(ws, access)} (path: /workspaces/${ws.id})${instr ? ` — ${instr}` : ''}${projPart}`;
      });
      return {
        content: clampShelfOutput([
          `## Workspaces Shelf (\`/workspaces\` — ${access.workspaces.length})`,
          blocks.length > 0 ? blocks.join('\n') : 'none yet',
        ].join('\n\n')),
        display: {
          browsePath: '/workspaces',
          meta: `${access.workspaces.length} ${access.workspaces.length === 1 ? 'workspace' : 'workspaces'}`,
        },
      };
    }

    const ws = findWorkspaceByRef(access, segments[1]);
    if (!ws) {
      return {
        content: `Workspace "${cleanInline(segments[1])}" was not found. Call \`browse_solier({ path: "/workspaces" })\` to list available Workspaces.`,
        isError: true,
      };
    }

    // Check Workspace lock BEFORE inspecting any deeper subpath so child project names inside a locked Workspace never leak!
    if (access.isWorkspaceLockedForSession(ws.id)) {
      return buildLockedResponse(access, 'workspace', ws.id, `/workspaces/${cleanInline(ws.name)}`);
    }

    if (segments.length === 2) {
      return renderWorkspaceDetail({
        userId,
        ws,
        access,
        activePersonaId,
        activeConversationId,
        userName,
        allNonPrivateChats,
      });
    }

    // Subpath under unlocked Workspace: `/workspaces/<ws>/projects` | `/workspaces/<ws>/projects/<proj>` | `/workspaces/<ws>/<proj>`
    const subRoot = segments[2].toLowerCase();
    if ((subRoot === 'projects' || subRoot === 'project') && segments.length === 3) {
      const childProjs = access.projects.filter((p) => p.workspace_id === ws.id);
      const lines = childProjs.length === 0
        ? ['none']
        : childProjs.map((p) => {
            const pName = cleanInline(p.name || 'Project');
            return access.isProjectLockedForSession(p.id)
              ? `- [locked] Project "${pName}" (path: /projects/${p.id})`
              : `- Project "${pName}"${formatProjectStatusTags(p, access)} (path: /projects/${p.id})`;
          });
      return {
        content: clampShelfOutput([
          `## Projects in Workspace "${cleanInline(ws.name)}" (${childProjs.length})`,
          lines.join('\n'),
        ].join('\n\n')),
        display: {
          browsePath: `/workspaces/${cleanInline(ws.name)}/projects`,
          meta: `${childProjs.length} ${childProjs.length === 1 ? 'project' : 'projects'}`,
        },
      };
    }

    const projRef = (subRoot === 'projects' || subRoot === 'project')
      ? segments.slice(3).join('/')
      : segments.slice(2).join('/');
    const proj = findProjectByRef(access, projRef, { withinWorkspaceId: ws.id });
    if (!proj) {
      return {
        content: `Project "${cleanInline(projRef)}" was not found inside Workspace "${cleanInline(ws.name)}".`,
        isError: true,
      };
    }
    if (access.isProjectLockedForSession(proj.id)) {
      return buildLockedResponse(access, 'project', proj.id, `/projects/${cleanInline(proj.name)}`);
    }
    return renderProjectDetail({
      userId,
      proj,
      access,
      activePersonaId,
      activeConversationId,
      userName,
      allNonPrivateChats,
    });
  }

  // ---------------------------------------------------------------------------
  // 5. `/projects` and `/projects/<proj_id_or_name>`
  // ---------------------------------------------------------------------------
  if (root === 'projects' || root === 'project') {
    const visibleProjects = access.projects.filter(
      (p) => !p.workspace_id || !access.isWorkspaceLockedForSession(p.workspace_id)
    );
    if (segments.length === 1) {
      const lines = visibleProjects.length === 0
        ? ['none']
        : visibleProjects.map((p) => {
            const pName = cleanInline(p.name || 'Project');
            const ws = p.workspace_id ? access.wsById.get(p.workspace_id) : null;
            const label = ws ? `${cleanInline(ws.name)} / ${pName}` : pName;
            return access.isProjectLockedForSession(p.id)
              ? `- [locked] Project "${label}" (path: /projects/${p.id})`
              : `- Project "${label}"${formatProjectStatusTags(p, access)} (path: /projects/${p.id})`;
          });
      return {
        content: clampShelfOutput([
          `## Projects Shelf (\`/projects\` — ${visibleProjects.length} visible)`,
          lines.join('\n'),
        ].join('\n\n')),
        display: {
          browsePath: '/projects',
          meta: `${visibleProjects.length} ${visibleProjects.length === 1 ? 'project' : 'projects'}`,
        },
      };
    }

    const projRef = segments.slice(1).join('/').trim();
    const proj = findProjectByRef(access, projRef);
    if (!proj) {
      return {
        content: `Project "${cleanInline(projRef)}" was not found in accessible shelves. Call \`browse_solier({ path: "/" })\` to view available Workspaces and Projects.`,
        isError: true,
      };
    }
    if (access.isProjectLockedForSession(proj.id)) {
      return buildLockedResponse(access, 'project', proj.id, `/projects/${cleanInline(proj.name)}`);
    }
    return renderProjectDetail({
      userId,
      proj,
      access,
      activePersonaId,
      activeConversationId,
      userName,
      allNonPrivateChats,
    });
  }

  return {
    content: `Unknown shelf path "${cleanInline(normalized)}". Valid paths: "/", "/workspaces", "/workspaces/<id_or_name>", "/projects", "/projects/<id_or_name>", "/unfiled", "/personas", or "/personas/<id_or_name>".`,
    isError: true,
  };
}

module.exports = {
  BROWSE_SOLIER_MAX_CHARS,
  normalizeBrowsePath,
  executeBrowseSolier,
};
