/**
 * Memory Library Data Access Layer (MEM-02, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D3)
 *
 * Manages the 3-tier topic-indexed Memory & Container Notes store:
 *   1. Persona General:    `persona_id` set, `workspace_id` NULL, `project_id` NULL
 *   2. Container Shared:   `persona_id` NULL, `workspace_id` or `project_id` set
 *   3. Container Personal: `persona_id` set AND (`workspace_id` or `project_id` set)
 *
 * Every mutation writes through a single transaction that appends a `memory_revisions`
 * snapshot + unified diff row (`utils/diff.js`), keeping `memory_topics_fts` (`unicode61`)
 * and `memory_topics_trigram` (`trigram`) synchronized via SQLite triggers.
 *
 * Multilingual search combines:
 *   - `memory_topics_fts` (`unicode61 remove_diacritics 2`) for space-delimited words/prefixes
 *   - `memory_topics_trigram` (`trigram`) for >= 3-codepoint CJK & substring phrases
 *   - Parameterized `LIKE ... ESCAPE '\'` fallback for 1–2 codepoint queries (e.g., `솔리`, `ソリ`, `嘉瑞`)
 */

const { getDb, generateId, now } = require('./connection');
const { unifiedDiff } = require('../utils/diff');

const MAX_MEMORY_TITLE_CHARS = 120;
const MAX_MEMORY_SLUG_CHARS = 64;
const MAX_MEMORY_SUMMARY_CHARS = 240;
const MAX_MEMORY_CONTENT_CHARS = 8000;
const MAX_REVISIONS_PER_TOPIC = 50;

const CJK_RE = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function codepointLength(str) {
  return [...String(str || '')].length;
}

/**
 * Derive a compact Unicode-preserving slug from a topic title or raw slug.
 * @param {string} raw
 * @param {string} [fallbackId]
 * @returns {string}
 */
function deriveMemorySlug(raw, fallbackId = '') {
  const normalized = String(raw || '')
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const chars = [...normalized];
  const clipped = chars.slice(0, 48).join('').replace(/-+$/g, '');
  if (clipped) return clipped;
  const suffix = String(fallbackId || 'item').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'item';
  return `topic-${suffix.toLowerCase()}`;
}

/**
 * Ensure single-line summary for `<memory_index>` (`MEMORY_SYSTEM_DESIGN.md` D2).
 * Auto-derives from the first non-empty content line (or title) when omitted.
 * @param {string} rawSummary
 * @param {string} fallbackContent
 * @param {string} fallbackTitle
 * @returns {string}
 */
function normalizeMemorySummary(rawSummary, fallbackContent = '', fallbackTitle = '') {
  const clean = String(rawSummary ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (clean) {
    return clean.slice(0, MAX_MEMORY_SUMMARY_CHARS);
  }
  const firstContentLine = String(fallbackContent || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+\.\s+|#+\s+|>\s+)/, '').trim())
    .find(Boolean);
  if (firstContentLine) {
    return firstContentLine.slice(0, 160);
  }
  return String(fallbackTitle || '').trim().slice(0, MAX_MEMORY_SUMMARY_CHARS);
}

function formatSnapshotForDiff(title, summary, content) {
  const parts = [
    `Title: ${title || ''}`,
    `Summary: ${summary || ''}`,
  ];
  const body = String(content || '');
  if (body) {
    parts.push('', body);
  }
  return parts.join('\n');
}

function classifyTier(row) {
  const hasContainer = Boolean(row.workspace_id || row.project_id);
  if (!hasContainer) return 'general';
  return row.persona_id ? 'personal' : 'shared';
}

function formatMemoryTopicRow(row) {
  if (!row) return undefined;
  return {
    id: row.id,
    userId: row.user_id,
    personaId: row.persona_id || null,
    personaName: row.persona_name || null,
    workspaceId: row.workspace_id || null,
    workspaceName: row.workspace_name || null,
    projectId: row.project_id || null,
    projectName: row.project_name || null,
    parentWorkspaceId: row.parent_workspace_id || null,
    parentWorkspaceName: row.parent_workspace_name || null,
    subjectPersonaId: row.subject_persona_id || null,
    tier: classifyTier(row),
    containerKind: row.project_id ? 'project' : (row.workspace_id ? 'workspace' : null),
    slug: row.slug,
    title: row.title,
    summary: row.summary || '',
    content: row.content || '',
    createdByType: row.created_by_type || 'user',
    createdByPersonaId: row.created_by_persona_id || null,
    createdByPersonaName: row.created_by_persona_name || null,
    updatedByType: row.updated_by_type || 'user',
    updatedByPersonaId: row.updated_by_persona_id || null,
    updatedByPersonaName: row.updated_by_persona_name || null,
    revisionCount: Number(row.revision_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatMemoryRevisionRow(row) {
  if (!row) return undefined;
  let scopeSnapshot = null;
  if (typeof row.scope_snapshot === 'string' && row.scope_snapshot) {
    try {
      scopeSnapshot = JSON.parse(row.scope_snapshot);
    } catch {
      scopeSnapshot = null;
    }
  }
  return {
    id: row.id,
    userId: row.user_id,
    topicId: row.topic_id,
    conversationId: row.conversation_id || null,
    messageId: row.message_id || null,
    turn: row.turn == null ? null : row.turn,
    op: row.op,
    authorType: row.author_type || 'user',
    authorPersonaId: row.author_persona_id || null,
    authorPersonaName: row.author_persona_name || null,
    diff: row.diff || '',
    prevTitle: row.prev_title ?? null,
    prevSummary: row.prev_summary ?? null,
    prevContent: row.prev_content ?? null,
    nextTitle: row.next_title ?? null,
    nextSummary: row.next_summary ?? null,
    nextContent: row.next_content ?? null,
    scopeSnapshot,
    createdAt: row.created_at,
  };
}

const TOPIC_SELECT_SQL = `
  SELECT
    mt.*,
    p.name AS persona_name,
    w.name AS workspace_name,
    pr.name AS project_name,
    pr.workspace_id AS parent_workspace_id,
    prw.name AS parent_workspace_name,
    cp.name AS created_by_persona_name,
    up.name AS updated_by_persona_name,
    (SELECT COUNT(*) FROM memory_revisions mr WHERE mr.user_id = mt.user_id AND mr.topic_id = mt.id) AS revision_count
  FROM memory_topics mt
  LEFT JOIN personas p ON p.id = mt.persona_id
  LEFT JOIN workspaces w ON w.id = mt.workspace_id
  LEFT JOIN projects pr ON pr.id = mt.project_id
  LEFT JOIN workspaces prw ON prw.id = pr.workspace_id
  LEFT JOIN personas cp ON cp.id = mt.created_by_persona_id
  LEFT JOIN personas up ON up.id = mt.updated_by_persona_id
`;

/**
 * Deduplicate a slug within the exact `(user_id, persona_id, workspace_id, project_id)` scope.
 */
function ensureUniqueMemorySlug(db, userId, { personaId = null, workspaceId = null, projectId = null }, baseSlug, excludeId = null) {
  const cleanBase = deriveMemorySlug(baseSlug, excludeId || 'item');
  const rows = db.prepare(`
    SELECT id, slug FROM memory_topics
    WHERE user_id = ?
      AND (persona_id IS ?)
      AND (workspace_id IS ?)
      AND (project_id IS ?)
  `).all(userId, personaId || null, workspaceId || null, projectId || null);

  const taken = new Set(
    rows.filter((r) => !excludeId || r.id !== excludeId).map((r) => r.slug)
  );
  if (!taken.has(cleanBase)) return cleanBase;

  let n = 2;
  while (n < 1000) {
    const suffix = `-${n}`;
    const stem = [...cleanBase].slice(0, MAX_MEMORY_SLUG_CHARS - suffix.length).join('');
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return candidate;
    n++;
  }
  return `${[...cleanBase].slice(0, 50).join('')}-${Date.now().toString(36)}`;
}

function pruneMemoryRevisions(db, userId, topicId, keep = MAX_REVISIONS_PER_TOPIC) {
  db.prepare(`
    DELETE FROM memory_revisions
    WHERE user_id = ? AND topic_id = ?
      AND id NOT IN (
        SELECT id FROM memory_revisions
        WHERE user_id = ? AND topic_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      )
  `).run(userId, topicId, userId, topicId, keep);
}

function insertMemoryRevision(db, {
  userId,
  topicId,
  conversationId = null,
  messageId = null,
  turn = null,
  op,
  authorType = 'user',
  authorPersonaId = null,
  diff = '',
  prevTitle = null,
  prevSummary = null,
  prevContent = null,
  nextTitle = null,
  nextSummary = null,
  nextContent = null,
  scopeSnapshot = null,
  timestamp = now(),
}) {
  const revId = generateId();
  db.prepare(`
    INSERT INTO memory_revisions (
      id, user_id, topic_id, conversation_id, message_id, turn,
      op, author_type, author_persona_id, diff,
      prev_title, prev_summary, prev_content,
      next_title, next_summary, next_content,
      scope_snapshot, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    revId,
    userId,
    topicId,
    conversationId || null,
    messageId || null,
    turn == null ? null : turn,
    op,
    authorType === 'persona' ? 'persona' : 'user',
    authorType === 'persona' ? (authorPersonaId || null) : null,
    diff || '',
    prevTitle,
    prevSummary,
    prevContent,
    nextTitle,
    nextSummary,
    nextContent,
    scopeSnapshot ? JSON.stringify(scopeSnapshot) : null,
    timestamp
  );
  pruneMemoryRevisions(db, userId, topicId);
  return revId;
}

/**
 * Get a single memory topic by ID (user-scoped).
 * @param {string} topicId
 * @param {string} userId
 * @returns {Object|undefined}
 */
function getMemoryTopicById(topicId, userId) {
  const db = getDb();
  const row = db.prepare(`${TOPIC_SELECT_SQL} WHERE mt.id = ? AND mt.user_id = ?`).get(topicId, userId);
  return formatMemoryTopicRow(row);
}

/**
 * Build SQL WHERE clauses and params for scoping memory topic queries.
 */
function buildMemoryScopeFilter(userId, {
  personaId = null,
  workspaceId = null,
  projectId = null,
  tier = 'all',
  author = 'all',
} = {}) {
  const clauses = ['mt.user_id = ?'];
  const params = [userId];

  if (projectId) {
    clauses.push('mt.project_id = ?');
    params.push(projectId);
    if (tier === 'shared') {
      clauses.push('mt.persona_id IS NULL');
    } else if (tier === 'personal') {
      clauses.push('mt.persona_id IS NOT NULL');
      if (personaId) {
        clauses.push('mt.persona_id = ?');
        params.push(personaId);
      }
    } else if (personaId) {
      clauses.push('mt.persona_id = ?');
      params.push(personaId);
    }
  } else if (workspaceId) {
    clauses.push('mt.workspace_id = ? AND mt.project_id IS NULL');
    params.push(workspaceId);
    if (tier === 'shared') {
      clauses.push('mt.persona_id IS NULL');
    } else if (tier === 'personal') {
      clauses.push('mt.persona_id IS NOT NULL');
      if (personaId) {
        clauses.push('mt.persona_id = ?');
        params.push(personaId);
      }
    } else if (personaId) {
      clauses.push('mt.persona_id = ?');
      params.push(personaId);
    }
  } else if (personaId) {
    clauses.push('mt.persona_id = ?');
    params.push(personaId);
    if (tier === 'general') {
      clauses.push('mt.workspace_id IS NULL AND mt.project_id IS NULL');
    } else if (tier === 'personal') {
      clauses.push('(mt.workspace_id IS NOT NULL OR mt.project_id IS NOT NULL)');
    }
  } else {
    if (tier === 'general') {
      clauses.push('mt.persona_id IS NOT NULL AND mt.workspace_id IS NULL AND mt.project_id IS NULL');
    } else if (tier === 'shared') {
      clauses.push('mt.persona_id IS NULL AND (mt.workspace_id IS NOT NULL OR mt.project_id IS NOT NULL)');
    } else if (tier === 'personal') {
      clauses.push('mt.persona_id IS NOT NULL AND (mt.workspace_id IS NOT NULL OR mt.project_id IS NOT NULL)');
    }
  }

  if (author && author !== 'all') {
    if (author === 'user') {
      clauses.push("mt.updated_by_type = 'user'");
    } else if (author === 'persona') {
      clauses.push("mt.updated_by_type = 'persona'");
    } else if (author === 'former') {
      clauses.push("mt.updated_by_type = 'persona' AND mt.updated_by_persona_id IS NULL");
    } else if (author.startsWith('persona:')) {
      const pid = author.slice('persona:'.length).trim();
      if (pid) {
        clauses.push("mt.updated_by_type = 'persona' AND mt.updated_by_persona_id = ?");
        params.push(pid);
      }
    }
  }

  return { whereSql: clauses.join(' AND '), params };
}

function escapeFtsPhrase(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function escapeLikePattern(token) {
  return `%${String(token).replace(/[\\%_]/g, '\\$&')}%`;
}

function scoreLikeMatch(topic, tokens) {
  let score = 0;
  const title = (topic.title || '').toLowerCase();
  const slug = (topic.slug || '').toLowerCase();
  const summary = (topic.summary || '').toLowerCase();
  const content = (topic.content || '').toLowerCase();
  for (const tok of tokens) {
    const needle = tok.toLowerCase();
    if (title.includes(needle)) score += 8;
    if (slug.includes(needle)) score += 6;
    if (summary.includes(needle)) score += 4;
    if (content.includes(needle)) score += 1;
  }
  return score;
}

function sortFormattedTopics(topics, sort, rankMap = null) {
  const mode = sort || (rankMap ? 'relevance' : 'recent');
  const copy = [...topics];
  if (mode === 'title') {
    copy.sort((a, b) => a.title.localeCompare(b.title) || (b.updatedAt - a.updatedAt));
  } else if (mode === 'author') {
    const labelOf = (t) => (t.updatedByType === 'user' ? '0_user' : `1_${t.updatedByPersonaName || 'zzz'}`);
    copy.sort((a, b) => labelOf(a).localeCompare(labelOf(b)) || (b.updatedAt - a.updatedAt));
  } else if (mode === 'relevance' && rankMap) {
    // Lower numeric rank = better match (FTS5 bm25 is negative; LIKE fallback stores negative score).
    copy.sort((a, b) => {
      const ra = rankMap.get(a.id) ?? 0;
      const rb = rankMap.get(b.id) ?? 0;
      if (ra !== rb) return ra - rb;
      return b.updatedAt - a.updatedAt;
    });
  } else {
    copy.sort((a, b) => (b.updatedAt - a.updatedAt) || a.title.localeCompare(b.title));
  }
  return copy;
}

/**
 * Estimate `<memory_index>` token footprint for a topic list (`~chars / 4`).
 * @param {Array} topics
 * @returns {number}
 */
function estimateMemoryIndexTokens(topics) {
  if (!Array.isArray(topics) || topics.length === 0) return 0;
  const totalChars = topics.reduce(
    (sum, t) => sum + (t.slug?.length || 0) + (t.title?.length || 0) + (t.summary?.length || 0) + 24,
    44
  );
  return Math.max(8, Math.ceil(totalChars / 4));
}

/**
 * List and/or search memory topics for a user with multilingual FTS5 + trigram + 1–2 char CJK `LIKE` fallback.
 * @param {string} userId
 * @param {Object} [opts]
 * @returns {Array<Object>}
 */
function listMemoryTopics(userId, opts = {}) {
  const db = getDb();
  const { whereSql, params } = buildMemoryScopeFilter(userId, opts);
  const cleanQuery = String(opts.query ?? opts.q ?? '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .trim();

  if (!cleanQuery) {
    const rows = db.prepare(`${TOPIC_SELECT_SQL} WHERE ${whereSql} ORDER BY mt.updated_at DESC`).all(...params);
    return sortFormattedTopics(rows.map(formatMemoryTopicRow), opts.sort || 'recent');
  }

  const rawTokens = cleanQuery.split(/\s+/).filter(Boolean).slice(0, 12);
  const hasCjk = CJK_RE.test(cleanQuery);
  const hasShortToken = rawTokens.some((tok) => codepointLength(tok) < 3);
  const wordTokens = cleanQuery
    .split(/[^\p{L}\p{N}_]+/gu)
    .filter(Boolean)
    .slice(0, 12);

  const rankMap = new Map(); // topicId -> best negative rank

  // 1. FTS5 `unicode61` prefix search for non-CJK queries.
  if (!hasCjk && wordTokens.length > 0) {
    const ftsExpr = wordTokens.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ');
    try {
      const ftsRows = db.prepare(`
        SELECT mt.id, bm25(memory_topics_fts, 0.0, 6.0, 8.0, 4.0, 1.0) AS rank
        FROM memory_topics_fts
        JOIN memory_topics mt ON mt.id = memory_topics_fts.topic_id
        WHERE ${whereSql} AND memory_topics_fts MATCH ?
      `).all(...params, ftsExpr);
      for (const r of ftsRows) {
        const prev = rankMap.get(r.id);
        if (prev === undefined || r.rank < prev) rankMap.set(r.id, r.rank);
      }
    } catch {
      // Fall through cleanly to trigram / LIKE on any unusual FTS syntax edge case.
    }
  }

  // 2. FTS5 `trigram` search whenever every token has >= 3 codepoints
  //    (handles >= 3-char Korean/Japanese/Chinese phrases + Latin mid-word substrings).
  if (!hasShortToken && rawTokens.length > 0) {
    const triExpr = rawTokens.map(escapeFtsPhrase).join(' ');
    try {
      const triRows = db.prepare(`
        SELECT mt.id, bm25(memory_topics_trigram, 0.0, 6.0, 8.0, 4.0, 1.0) AS rank
        FROM memory_topics_trigram
        JOIN memory_topics mt ON mt.id = memory_topics_trigram.topic_id
        WHERE ${whereSql} AND memory_topics_trigram MATCH ?
      `).all(...params, triExpr);
      for (const r of triRows) {
        const prev = rankMap.get(r.id);
        if (prev === undefined || r.rank < prev) rankMap.set(r.id, r.rank);
      }
    } catch {
      // Fall through cleanly to parameterized LIKE fallback.
    }
  }

  // 3. Parameterized `LIKE` fallback whenever any token is 1–2 codepoints (e.g., `솔리`, `ソリ`, `嘉瑞`, `UI`)
  //    or when FTS5 returned zero hits on a substring/punctuation query.
  if (hasShortToken || rankMap.size === 0) {
    const likeClauses = [];
    const likeParams = [...params];
    for (const tok of rawTokens) {
      const pat = escapeLikePattern(tok);
      likeClauses.push(
        "(mt.title LIKE ? ESCAPE '\\' COLLATE NOCASE OR mt.slug LIKE ? ESCAPE '\\' COLLATE NOCASE OR mt.summary LIKE ? ESCAPE '\\' COLLATE NOCASE OR mt.content LIKE ? ESCAPE '\\' COLLATE NOCASE)"
      );
      likeParams.push(pat, pat, pat, pat);
    }
    const fullWhere = likeClauses.length > 0
      ? `${whereSql} AND ${likeClauses.join(' AND ')}`
      : whereSql;
    const likeRows = db.prepare(`${TOPIC_SELECT_SQL} WHERE ${fullWhere}`).all(...likeParams);
    const formatted = likeRows.map(formatMemoryTopicRow);
    for (const topic of formatted) {
      const likeRank = -scoreLikeMatch(topic, rawTokens);
      const prev = rankMap.get(topic.id);
      if (prev === undefined || likeRank < prev) rankMap.set(topic.id, likeRank);
    }
    if (hasShortToken) {
      return sortFormattedTopics(formatted, opts.sort, rankMap);
    }
  }

  if (rankMap.size === 0) return [];

  const matchedIds = [...rankMap.keys()];
  const placeholders = matchedIds.map(() => '?').join(', ');
  const rows = db.prepare(
    `${TOPIC_SELECT_SQL} WHERE mt.user_id = ? AND mt.id IN (${placeholders})`
  ).all(userId, ...matchedIds);

  return sortFormattedTopics(rows.map(formatMemoryTopicRow), opts.sort, rankMap);
}

/**
 * Create a new memory topic and append its initial `'create'` revision row.
 * @param {string} userId
 * @param {Object} data
 * @returns {Object} Created formatted topic
 */
function createMemoryTopic(userId, {
  id: explicitId = null,
  personaId = null,
  workspaceId = null,
  projectId = null,
  subjectPersonaId = null,
  slug = '',
  title,
  summary = '',
  content = '',
  authorType = 'user',
  authorPersonaId = null,
  conversationId = null,
  messageId = null,
  turn = null,
}) {
  const db = getDb();
  const id = explicitId || generateId();
  const timestamp = now();

  // Project notes bind strictly to `project_id` (`workspace_id = NULL`) so moving or
  // deleting a project never drifts from its parent workspace.
  const normProjectId = projectId || null;
  const normWorkspaceId = normProjectId ? null : (workspaceId || null);
  const normPersonaId = personaId || null;
  const normSubjectPersonaId = subjectPersonaId || null;

  const cleanTitle = String(title || '').trim().slice(0, MAX_MEMORY_TITLE_CHARS);
  const cleanContent = String(content || '').trim().slice(0, MAX_MEMORY_CONTENT_CHARS);
  const cleanSummary = normalizeMemorySummary(summary, cleanContent, cleanTitle);
  const actorType = authorType === 'persona' ? 'persona' : 'user';
  const actorPersonaId = actorType === 'persona' ? (authorPersonaId || normPersonaId || null) : null;

  const tx = db.transaction(() => {
    const finalSlug = ensureUniqueMemorySlug(
      db,
      userId,
      { personaId: normPersonaId, workspaceId: normWorkspaceId, projectId: normProjectId },
      slug || cleanTitle,
      id
    );

    db.prepare(`
      INSERT INTO memory_topics (
        id, user_id, persona_id, workspace_id, project_id, subject_persona_id,
        slug, title, summary, content,
        created_by_type, created_by_persona_id, updated_by_type, updated_by_persona_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      userId,
      normPersonaId,
      normWorkspaceId,
      normProjectId,
      normSubjectPersonaId,
      finalSlug,
      cleanTitle,
      cleanSummary,
      cleanContent,
      actorType,
      actorPersonaId,
      actorType,
      actorPersonaId,
      timestamp,
      timestamp
    );

    const diff = unifiedDiff('', formatSnapshotForDiff(cleanTitle, cleanSummary, cleanContent));
    insertMemoryRevision(db, {
      userId,
      topicId: id,
      conversationId,
      messageId,
      turn,
      op: 'create',
      authorType: actorType,
      authorPersonaId: actorPersonaId,
      diff,
      prevTitle: null,
      prevSummary: null,
      prevContent: null,
      nextTitle: cleanTitle,
      nextSummary: cleanSummary,
      nextContent: cleanContent,
      scopeSnapshot: {
        personaId: normPersonaId,
        workspaceId: normWorkspaceId,
        projectId: normProjectId,
        subjectPersonaId: normSubjectPersonaId,
        slug: finalSlug,
        createdByType: actorType,
        createdByPersonaId: actorPersonaId,
      },
      timestamp,
    });
  });

  tx();
  return getMemoryTopicById(id, userId);
}

/**
 * Update an existing memory topic and append an `'update'` revision row when changed.
 * @param {string} topicId
 * @param {string} userId
 * @param {Object} patch
 * @returns {Object|undefined}
 */
function updateMemoryTopic(topicId, userId, patch = {}) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM memory_topics WHERE id = ? AND user_id = ?').get(topicId, userId);
  if (!existing) return undefined;

  const timestamp = now();
  const nextTitle = patch.title !== undefined
    ? String(patch.title).trim().slice(0, MAX_MEMORY_TITLE_CHARS)
    : existing.title;
  const nextContent = patch.content !== undefined
    ? String(patch.content).trim().slice(0, MAX_MEMORY_CONTENT_CHARS)
    : existing.content;
  const nextSummary = patch.summary !== undefined
    ? normalizeMemorySummary(patch.summary, nextContent, nextTitle)
    : existing.summary;

  // Container notes may toggle between Shared (`persona_id = NULL`) and Personal (`persona_id = <id>`).
  let nextPersonaId = existing.persona_id;
  if (patch.personaId !== undefined && (existing.workspace_id || existing.project_id)) {
    nextPersonaId = patch.personaId || null;
  }

  const actorType = patch.authorType === 'persona' ? 'persona' : 'user';
  const actorPersonaId = actorType === 'persona'
    ? (patch.authorPersonaId || nextPersonaId || null)
    : null;

  const requestedSlug = patch.slug !== undefined
    ? patch.slug
    : (patch.title !== undefined && patch.title.trim() !== existing.title ? nextTitle : existing.slug);

  const tx = db.transaction(() => {
    const nextSlug = ensureUniqueMemorySlug(
      db,
      userId,
      {
        personaId: nextPersonaId,
        workspaceId: existing.workspace_id,
        projectId: existing.project_id,
      },
      requestedSlug,
      topicId
    );

    const contentChanged = (
      nextTitle !== existing.title ||
      nextSummary !== existing.summary ||
      nextContent !== existing.content ||
      nextPersonaId !== existing.persona_id ||
      nextSlug !== existing.slug
    );

    if (!contentChanged) return;

    db.prepare(`
      UPDATE memory_topics
      SET persona_id = ?, slug = ?, title = ?, summary = ?, content = ?,
          updated_by_type = ?, updated_by_persona_id = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      nextPersonaId,
      nextSlug,
      nextTitle,
      nextSummary,
      nextContent,
      actorType,
      actorPersonaId,
      timestamp,
      topicId,
      userId
    );

    const oldSnap = formatSnapshotForDiff(existing.title, existing.summary, existing.content);
    const newSnap = formatSnapshotForDiff(nextTitle, nextSummary, nextContent);
    let diff = unifiedDiff(oldSnap, newSnap);
    if (!diff && nextPersonaId !== existing.persona_id) {
      diff = `@@ -1,1 +1,1 @@\n-Scope: ${existing.persona_id ? 'Personal' : 'Shared'}\n+Scope: ${nextPersonaId ? 'Personal' : 'Shared'}`;
    }

    insertMemoryRevision(db, {
      userId,
      topicId,
      conversationId: patch.conversationId || null,
      messageId: patch.messageId || null,
      turn: patch.turn == null ? null : patch.turn,
      op: patch.op || 'update',
      authorType: actorType,
      authorPersonaId: actorPersonaId,
      diff,
      prevTitle: existing.title,
      prevSummary: existing.summary,
      prevContent: existing.content,
      nextTitle,
      nextSummary,
      nextContent,
      scopeSnapshot: {
        personaId: nextPersonaId,
        prevPersonaId: existing.persona_id || null,
        workspaceId: existing.workspace_id,
        projectId: existing.project_id,
        subjectPersonaId: existing.subject_persona_id,
        slug: nextSlug,
        createdByType: existing.created_by_type,
        createdByPersonaId: existing.created_by_persona_id,
      },
      timestamp,
    });
  });

  tx();
  return getMemoryTopicById(topicId, userId);
}

/**
 * Delete a memory topic and record a `'delete'` revision row so 1-click Undo can restore it.
 * @param {string} topicId
 * @param {string} userId
 * @param {Object} [opts]
 * @returns {{ deleted: boolean, revisionId: string|null }}
 */
function deleteMemoryTopic(topicId, userId, opts = {}) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM memory_topics WHERE id = ? AND user_id = ?').get(topicId, userId);
  if (!existing) return { deleted: false, revisionId: null };

  const actorType = opts.authorType === 'persona' ? 'persona' : 'user';
  const actorPersonaId = actorType === 'persona' ? (opts.authorPersonaId || existing.persona_id || null) : null;
  const timestamp = now();
  let revisionId = null;

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM memory_topics WHERE id = ? AND user_id = ?').run(topicId, userId);
    if (opts.purgeRevisions) {
      db.prepare('DELETE FROM memory_revisions WHERE user_id = ? AND topic_id = ?').run(userId, topicId);
    } else {
      const diff = unifiedDiff(formatSnapshotForDiff(existing.title, existing.summary, existing.content), '');
      revisionId = insertMemoryRevision(db, {
        userId,
        topicId,
        conversationId: opts.conversationId || null,
        messageId: opts.messageId || null,
        turn: opts.turn == null ? null : opts.turn,
        op: 'delete',
        authorType: actorType,
        authorPersonaId: actorPersonaId,
        diff,
        prevTitle: existing.title,
        prevSummary: existing.summary,
        prevContent: existing.content,
        nextTitle: null,
        nextSummary: null,
        nextContent: null,
        scopeSnapshot: {
          personaId: existing.persona_id,
          workspaceId: existing.workspace_id,
          projectId: existing.project_id,
          subjectPersonaId: existing.subject_persona_id,
          slug: existing.slug,
          createdByType: existing.created_by_type,
          createdByPersonaId: existing.created_by_persona_id,
        },
        timestamp,
      });
    }
  });

  tx();
  return { deleted: true, revisionId };
}

/**
 * List revisions for a memory topic (newest first), user-scoped.
 * @param {string} topicId
 * @param {string} userId
 * @returns {Array<Object>}
 */
function listMemoryRevisions(topicId, userId) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT mr.*, ap.name AS author_persona_name
    FROM memory_revisions mr
    LEFT JOIN personas ap ON ap.id = mr.author_persona_id
    WHERE mr.user_id = ? AND mr.topic_id = ?
    ORDER BY mr.created_at DESC, mr.rowid DESC
  `).all(userId, topicId);
  return rows.map(formatMemoryRevisionRow);
}

/**
 * Get a single memory revision by ID (user-scoped).
 * @param {string} revisionId
 * @param {string} userId
 * @returns {Object|undefined}
 */
function getMemoryRevisionById(revisionId, userId) {
  const db = getDb();
  const row = db.prepare(`
    SELECT mr.*, ap.name AS author_persona_name
    FROM memory_revisions mr
    LEFT JOIN personas ap ON ap.id = mr.author_persona_id
    WHERE mr.id = ? AND mr.user_id = ?
  `).get(revisionId, userId);
  return formatMemoryRevisionRow(row);
}

/**
 * Restore an existing memory topic from a revision (`target: 'snapshot'` restores
 * that revision's `next_*` state; `target: 'before'` rolls back to `prev_*`).
 * @param {string} userId
 * @param {string} topicId
 * @param {string} revisionId
 * @param {Object} [opts]
 * @returns {Object|null}
 */
function restoreMemoryRevision(userId, topicId, revisionId, opts = {}) {
  const db = getDb();
  const existing = getMemoryTopicById(topicId, userId);
  if (!existing) return null;
  const rev = getMemoryRevisionById(revisionId, userId);
  if (!rev || rev.topicId !== topicId) return null;

  const useBefore = opts.target === 'before';
  const title = useBefore ? rev.prevTitle : rev.nextTitle;
  const summary = useBefore ? rev.prevSummary : rev.nextSummary;
  const content = useBefore ? rev.prevContent : rev.nextContent;
  if (title == null) {
    return undefined;
  }

  const patch = {
    title,
    summary: summary ?? '',
    content: content ?? '',
    op: 'restore',
    authorType: opts.authorType || 'user',
    authorPersonaId: opts.authorPersonaId || null,
    conversationId: opts.conversationId || null,
  };

  // Restore Shared <-> Personal visibility on container notes when recorded in `scopeSnapshot`.
  if (existing.workspaceId || existing.projectId) {
    const snap = rev.scopeSnapshot || {};
    const hasRecordedPersona = useBefore
      ? Object.prototype.hasOwnProperty.call(snap, 'prevPersonaId')
      : Object.prototype.hasOwnProperty.call(snap, 'personaId');
    if (hasRecordedPersona) {
      const targetPersonaId = (useBefore ? snap.prevPersonaId : snap.personaId) || null;
      if (targetPersonaId) {
        const personaStillExists = db
          .prepare('SELECT id FROM personas WHERE id = ? AND user_id = ?')
          .get(targetPersonaId, userId);
        if (!personaStillExists) return undefined;
      }
      patch.personaId = targetPersonaId;
    }
  }

  return updateMemoryTopic(topicId, userId, patch);
}

/**
 * 1-click Undo for a specific revision (`create` -> delete, `update`/`restore`/`tidy` -> restore `prev_*`,
 * `delete` -> recreate topic from `prev_*` + `scopeSnapshot`).
 * Ready for both UI undo and `MEM-03` inline tool-chip Undo.
 * @param {string} userId
 * @param {string} revisionId
 * @param {Object} [opts]
 * @returns {{ action: string, topic: Object|null }}
 */
function undoMemoryRevision(userId, revisionId, opts = {}) {
  const db = getDb();
  const rev = getMemoryRevisionById(revisionId, userId);
  if (!rev) return null;

  if (rev.op === 'create') {
    const res = deleteMemoryTopic(rev.topicId, userId, {
      authorType: opts.authorType || 'user',
      authorPersonaId: opts.authorPersonaId || null,
      conversationId: opts.conversationId || null,
    });
    return { action: 'deleted', deleted: res.deleted, topic: null };
  }

  if (rev.op === 'delete') {
    const current = getMemoryTopicById(rev.topicId, userId);
    if (current) {
      return { action: 'restored', topic: current };
    }
    const snap = rev.scopeSnapshot || {};
    const validPersonaId = snap.personaId
      && db.prepare('SELECT id FROM personas WHERE id = ? AND user_id = ?').get(snap.personaId, userId)
      ? snap.personaId
      : null;
    const validWorkspaceId = snap.workspaceId
      && db.prepare('SELECT id FROM workspaces WHERE id = ? AND user_id = ?').get(snap.workspaceId, userId)
      ? snap.workspaceId
      : null;
    const validProjectId = snap.projectId
      && db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(snap.projectId, userId)
      ? snap.projectId
      : null;

    // Never mutate a topic's tier on restore (e.g. never promote a deleted Tier-3 Personal note
    // into a Shared workspace note if its owning persona was subsequently deleted).
    if (
      (snap.personaId && !validPersonaId)
      || (snap.workspaceId && !validWorkspaceId)
      || (snap.projectId && !validProjectId)
      || (!validPersonaId && !validWorkspaceId && !validProjectId)
    ) {
      return undefined;
    }

    const validSubjectPersonaId = snap.subjectPersonaId
      && db.prepare('SELECT id FROM personas WHERE id = ? AND user_id = ?').get(snap.subjectPersonaId, userId)
      ? snap.subjectPersonaId
      : null;

    const timestamp = now();
    const restoredTitle = String(rev.prevTitle || 'Restored topic').slice(0, MAX_MEMORY_TITLE_CHARS);
    const restoredContent = String(rev.prevContent || '').slice(0, MAX_MEMORY_CONTENT_CHARS);
    const restoredSummary = normalizeMemorySummary(rev.prevSummary || '', restoredContent, restoredTitle);

    const tx = db.transaction(() => {
      const finalSlug = ensureUniqueMemorySlug(
        db,
        userId,
        { personaId: validPersonaId, workspaceId: validProjectId ? null : validWorkspaceId, projectId: validProjectId },
        snap.slug || restoredTitle,
        rev.topicId
      );
      const origType = snap.createdByType === 'persona' ? 'persona' : 'user';
      const origPersonaId = origType === 'persona' && snap.createdByPersonaId
        && db.prepare('SELECT id FROM personas WHERE id = ? AND user_id = ?').get(snap.createdByPersonaId, userId)
        ? snap.createdByPersonaId
        : null;

      db.prepare(`
        INSERT INTO memory_topics (
          id, user_id, persona_id, workspace_id, project_id, subject_persona_id,
          slug, title, summary, content,
          created_by_type, created_by_persona_id, updated_by_type, updated_by_persona_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', NULL, ?, ?)
      `).run(
        rev.topicId,
        userId,
        validPersonaId,
        validProjectId ? null : validWorkspaceId,
        validProjectId,
        validSubjectPersonaId,
        finalSlug,
        restoredTitle,
        restoredSummary,
        restoredContent,
        origType,
        origPersonaId,
        timestamp,
        timestamp
      );

      const diff = unifiedDiff('', formatSnapshotForDiff(restoredTitle, restoredSummary, restoredContent));
      insertMemoryRevision(db, {
        userId,
        topicId: rev.topicId,
        conversationId: opts.conversationId || null,
        op: 'restore',
        authorType: 'user',
        authorPersonaId: null,
        diff,
        prevTitle: null,
        prevSummary: null,
        prevContent: null,
        nextTitle: restoredTitle,
        nextSummary: restoredSummary,
        nextContent: restoredContent,
        scopeSnapshot: {
          personaId: validPersonaId,
          workspaceId: validProjectId ? null : validWorkspaceId,
          projectId: validProjectId,
          subjectPersonaId: validSubjectPersonaId,
          slug: finalSlug,
          createdByType: origType,
          createdByPersonaId: origPersonaId,
        },
        timestamp,
      });
    });

    tx();
    return { action: 'restored', topic: getMemoryTopicById(rev.topicId, userId) };
  }

  const restored = restoreMemoryRevision(userId, rev.topicId, revisionId, {
    target: 'before',
    authorType: opts.authorType || 'user',
    authorPersonaId: opts.authorPersonaId || null,
    conversationId: opts.conversationId || null,
  });
  if (!restored) return undefined;
  return { action: 'restored', topic: restored };
}

module.exports = {
  MAX_MEMORY_TITLE_CHARS,
  MAX_MEMORY_SLUG_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  MAX_MEMORY_CONTENT_CHARS,
  deriveMemorySlug,
  normalizeMemorySummary,
  estimateMemoryIndexTokens,
  getMemoryTopicById,
  listMemoryTopics,
  createMemoryTopic,
  updateMemoryTopic,
  deleteMemoryTopic,
  listMemoryRevisions,
  getMemoryRevisionById,
  restoreMemoryRevision,
  undoMemoryRevision,
};
