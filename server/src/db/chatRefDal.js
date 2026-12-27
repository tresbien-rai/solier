/**
 * Chat Reference Data Access Layer (MEM-05, docs/design/MEMORY_SYSTEM_DESIGN.md D4, §3, §4)
 *
 * Powers `recent_chats`, `search_chats`, and `read_chat` over `conversations` + `messages`
 * backed by trigger-synchronized multilingual SQLite FTS5 indexes:
 *   - `messages_fts` (`unicode61 remove_diacritics 2`) for space-delimited words/prefixes
 *   - `messages_trigram` (`trigram`) for >= 3-codepoint CJK & substring phrases
 *   - Parameterized `LIKE ... ESCAPE '\'` fallback for 1–2 codepoint queries (e.g., `솔리`, `ソリ`, `京都`)
 *     and conversation-title matches.
 *
 * All queries enforce strict `user_id` scoping and `c.is_private = 0` at the SQL level;
 * container lock & persona visibility filters are supplied/verified by the tool layer.
 */

const { getDb } = require('./connection');

const CJK_RE = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LEADING_TOOL_TRAILS_RE = /^(?:\s*<tool_trail>[\s\S]*?<\/tool_trail>)+\s*/i;

function codepointLength(str) {
  return [...String(str || '')].length;
}

function escapeFtsPhrase(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function escapeLikePattern(token) {
  return `%${String(token).replace(/[\\%_]/g, '\\$&')}%`;
}

function stripLeadingToolTrails(text) {
  return String(text || '').replace(LEADING_TOOL_TRAILS_RE, '');
}

/**
 * Group an ordered list of raw `messages` rows (`created_at ASC, rowid ASC`) into
 * 1-based conversational turns matching `countUserTurns` (`routes/chat.js` FC-03b):
 *   - Each `user` message begins a new turn (`1, 2, ...`), paired with any `assistant`
 *     messages that follow it before the next `user` message.
 *   - Any leading `assistant` message before the first `user` message sits in Turn 1.
 *
 * Returns `{ turns: Array<{ turn: number, messages: Array }>, turnByMessageId: Map<string, number> }`.
 */
function groupMessagesIntoTurns(messages = []) {
  const turns = [];
  const turnByMessageId = new Map();
  let currentTurn = null;

  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'user') {
      currentTurn = {
        turn: turns.length + 1,
        messages: [m],
      };
      turns.push(currentTurn);
    } else {
      if (!currentTurn) {
        currentTurn = {
          turn: 1,
          messages: [m],
        };
        turns.push(currentTurn);
      } else {
        currentTurn.messages.push(m);
      }
    }
    if (m.id) {
      turnByMessageId.set(m.id, currentTurn.turn);
    }
  }

  return { turns, turnByMessageId };
}

/**
 * Build a compact single-line snippet centered around the first matched token.
 */
function buildMatchSnippet(rawText, tokens = [], maxChars = 220) {
  const clean = stripLeadingToolTrails(rawText)
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;

  const lower = clean.toLowerCase();
  let matchIdx = -1;
  let matchLen = 0;
  for (const tok of tokens) {
    const needle = String(tok || '').toLowerCase();
    if (!needle) continue;
    const idx = lower.indexOf(needle);
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
      matchLen = needle.length;
    }
  }

  if (matchIdx === -1) {
    return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
  }

  const halfWindow = Math.max(20, Math.floor((maxChars - matchLen) / 2));
  let start = Math.max(0, matchIdx - halfWindow);
  let end = Math.min(clean.length, start + maxChars);
  if (end - start < maxChars) {
    start = Math.max(0, end - maxChars);
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

function scoreLikeMessageMatch(content, title, tokens) {
  let score = 0;
  const lowerContent = String(content || '').toLowerCase();
  const lowerTitle = String(title || '').toLowerCase();
  for (const tok of tokens) {
    const needle = String(tok || '').toLowerCase();
    if (!needle) continue;
    if (lowerTitle.includes(needle)) score += 5;
    if (lowerContent.includes(needle)) {
      score += 3;
      // Modest bonus for multiple occurrences in the turn without unbounded inflation
      const parts = lowerContent.split(needle).length - 1;
      score += Math.min(3, Math.max(0, parts - 1));
    }
  }
  return score;
}

const CONVERSATION_REF_SELECT_SQL = `
  SELECT
    c.id,
    c.user_id,
    c.persona_id,
    c.workspace_id,
    c.project_id,
    c.title,
    c.is_private,
    c.created_at,
    c.updated_at,
    p.name AS host_persona_name,
    w.id AS resolved_workspace_id,
    w.name AS workspace_name,
    pr.id AS resolved_project_id,
    pr.name AS project_name,
    pr.workspace_id AS project_workspace_id,
    prw.id AS resolved_project_workspace_id,
    prw.name AS project_workspace_name,
    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS user_turn_count,
    (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_message_at
  FROM conversations c
  LEFT JOIN personas p ON p.id = c.persona_id AND p.user_id = c.user_id
  LEFT JOIN workspaces w ON w.id = c.workspace_id AND w.user_id = c.user_id
  LEFT JOIN projects pr ON pr.id = c.project_id AND pr.user_id = c.user_id
  LEFT JOIN workspaces prw ON prw.id = pr.workspace_id AND prw.user_id = c.user_id
`;

function formatConversationRefSummary(row) {
  if (!row) return null;
  const messageCount = Number(row.message_count || 0);
  const userTurnCount = Number(row.user_turn_count || 0);
  const turnCount = userTurnCount > 0 ? userTurnCount : (messageCount > 0 ? 1 : 0);
  return {
    id: row.id,
    userId: row.user_id,
    personaId: row.persona_id || null,
    hostPersonaName: row.host_persona_name || null,
    workspaceId: row.resolved_project_workspace_id || row.resolved_workspace_id || null,
    workspaceName: row.project_workspace_name || row.workspace_name || null,
    projectId: row.resolved_project_id || null,
    projectName: row.project_name || null,
    title: row.title || 'New Chat',
    isPrivate: row.is_private === 1,
    messageCount,
    turnCount,
    lastMessageAt: row.last_message_at || row.created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * List candidate non-private conversations for `userId` that have at least 1 message,
 * ordered chronologically descending by `last_message_at`.
 *
 * Caller supplies `filterFn(chatSummary) -> boolean` for fine-grained container lock
 * & persona unfiled visibility checks, plus optional `beforeMs` / `afterMs` & `limit`.
 */
function listRecentChatsForReference(userId, {
  excludeConversationId = null,
  beforeMs = null,
  afterMs = null,
  filterFn = null,
  limit = 10,
} = {}) {
  const db = getDb();
  const clauses = [
    'c.user_id = ?',
    'c.is_private = 0',
    'EXISTS (SELECT 1 FROM messages m0 WHERE m0.conversation_id = c.id)',
  ];
  const params = [userId];

  if (excludeConversationId) {
    clauses.push('c.id != ?');
    params.push(excludeConversationId);
  }

  let sql = `${CONVERSATION_REF_SELECT_SQL} WHERE ${clauses.join(' AND ')}`;
  const havingBounds = [];
  if (Number.isFinite(afterMs)) {
    havingBounds.push('COALESCE(last_message_at, c.created_at) >= ?');
    params.push(afterMs);
  }
  if (Number.isFinite(beforeMs)) {
    havingBounds.push('COALESCE(last_message_at, c.created_at) <= ?');
    params.push(beforeMs);
  }
  if (havingBounds.length > 0) {
    sql += ` AND ${havingBounds.map((b) => b.replace('last_message_at', '(SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id)')).join(' AND ')}`;
  }

  sql += ' ORDER BY COALESCE(last_message_at, c.created_at) DESC, c.rowid DESC';

  const rows = db.prepare(sql).all(...params);
  const out = [];
  const cap = Math.max(1, Math.min(50, Number(limit) || 10));

  for (const row of rows) {
    const formatted = formatConversationRefSummary(row);
    if (!formatted) continue;
    if (typeof filterFn === 'function' && !filterFn(formatted)) continue;
    out.push(formatted);
    if (out.length >= cap) break;
  }

  return out;
}

/**
 * Search past non-private conversations & message turns for `userId` using
 * multilingual FTS5 (`unicode61` + `trigram`) + parameterized `LIKE` fallback.
 *
 * Enforces `c.user_id = ?` and `c.is_private = 0` in SQL and applies `filterFn(chatSummary)`
 * BEFORE computing snippets or counting results so unauthorized/locked/private chats can
 * never leak or displace valid hits.
 */
function searchChatsForReference(userId, {
  query,
  excludeConversationId = null,
  filterFn = null,
  limit = 10,
  maxPerChat = 3,
} = {}) {
  const db = getDb();
  const cleanQuery = String(query || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .trim();
  if (!cleanQuery) return [];

  // Pre-load accessible non-private conversations for `userId` into a Map (`chatId -> chatSummary`).
  // Even a heavy power user has hundreds/low-thousands of conversations, making an indexed
  // metadata scan sub-millisecond while guaranteeing 100% consistent access filtering across
  // FTS5, trigram, and LIKE branches.
  const baseClauses = [
    'c.user_id = ?',
    'c.is_private = 0',
    'EXISTS (SELECT 1 FROM messages m0 WHERE m0.conversation_id = c.id)',
  ];
  const baseParams = [userId];
  if (excludeConversationId) {
    baseClauses.push('c.id != ?');
    baseParams.push(excludeConversationId);
  }
  const convRows = db.prepare(
    `${CONVERSATION_REF_SELECT_SQL} WHERE ${baseClauses.join(' AND ')}`
  ).all(...baseParams);

  const accessibleChats = new Map();
  for (const r of convRows) {
    const summary = formatConversationRefSummary(r);
    if (!summary) continue;
    if (typeof filterFn === 'function' && !filterFn(summary)) continue;
    accessibleChats.set(summary.id, summary);
  }
  if (accessibleChats.size === 0) return [];

  const rawTokens = cleanQuery.split(/\s+/).filter(Boolean).slice(0, 12);
  const wordTokens = cleanQuery
    .split(/[^\p{L}\p{N}_]+/gu)
    .filter(Boolean)
    .slice(0, 12);
  const effectiveTokens = wordTokens.length > 0 ? wordTokens : rawTokens;
  const hasCjk = CJK_RE.test(cleanQuery);
  const hasShortToken = effectiveTokens.some((tok) => codepointLength(tok) < 3);

  // `rankMap`: messageId -> { conversationId, rank } (lower/more-negative rank = stronger match)
  const rankMap = new Map();
  const recordRank = (messageId, conversationId, rank) => {
    if (!accessibleChats.has(conversationId)) return;
    const prev = rankMap.get(messageId);
    if (!prev || rank < prev.rank) {
      rankMap.set(messageId, { conversationId, rank });
    }
  };

  // 1. FTS5 `unicode61` prefix search for non-CJK queries.
  //    Only attach prefix `*` to tokens >= 3 chars so 1-2 char words (e.g. "B", "in")
  //    never prefix-match unrelated words ("beans", "into").
  const formatFtsToken = (w) => {
    const esc = w.replace(/"/g, '""');
    return codepointLength(w) >= 3 ? `"${esc}"*` : `"${esc}"`;
  };

  if (!hasCjk && wordTokens.length > 0) {
    const andExpr = wordTokens.map(formatFtsToken).join(' ');
    try {
      const ftsRows = db.prepare(`
        SELECT mf.message_id, mf.conversation_id, bm25(messages_fts) AS rank
        FROM messages_fts mf
        JOIN conversations c ON c.id = mf.conversation_id
        WHERE c.user_id = ? AND c.is_private = 0 AND messages_fts MATCH ?
      `).all(userId, andExpr);
      for (const r of ftsRows) {
        recordRank(r.message_id, r.conversation_id, Number(r.rank) || -1);
      }
    } catch {
      // Fall through cleanly on any FTS syntax edge case.
    }

    // Cross-turn / title+turn conversation-level AND fallback: when a multi-word query spans
    // a user question + assistant reply (or chat title + message), require EVERY query token to
    // appear somewhere within the SAME accessible conversation before surfacing its matching turns.
    if (wordTokens.length > 1 && rankMap.size === 0) {
      try {
        const perTokenStmt = db.prepare(`
          SELECT mf.message_id, mf.conversation_id, bm25(messages_fts) AS rank
          FROM messages_fts mf
          JOIN conversations c ON c.id = mf.conversation_id
          WHERE c.user_id = ? AND c.is_private = 0 AND messages_fts MATCH ?
        `);
        // Track which tokens each accessible conversation satisfies (via FTS message hit or title substring).
        const convMatchedTokenMask = new Map(); // cid -> Set<tokenIdx>
        const convMsgBestRank = new Map(); // message_id -> { cid, rank, hitCount }

        wordTokens.forEach((tok, idx) => {
          const tokLower = tok.toLowerCase();
          for (const [cid, chat] of accessibleChats.entries()) {
            if ((chat.title || '').toLowerCase().includes(tokLower)) {
              if (!convMatchedTokenMask.has(cid)) convMatchedTokenMask.set(cid, new Set());
              convMatchedTokenMask.get(cid).add(idx);
            }
          }
          const rows = perTokenStmt.all(userId, formatFtsToken(tok));
          for (const r of rows) {
            if (!accessibleChats.has(r.conversation_id)) continue;
            if (!convMatchedTokenMask.has(r.conversation_id)) {
              convMatchedTokenMask.set(r.conversation_id, new Set());
            }
            convMatchedTokenMask.get(r.conversation_id).add(idx);
            const cur = convMsgBestRank.get(r.message_id);
            const rNum = Number(r.rank) || -1;
            if (!cur) {
              convMsgBestRank.set(r.message_id, { cid: r.conversation_id, rank: rNum, hitCount: 1 });
            } else {
              cur.rank += rNum;
              cur.hitCount += 1;
            }
          }
        });

        const qualifyingConvs = new Set();
        for (const [cid, set] of convMatchedTokenMask.entries()) {
          if (set.size === wordTokens.length) qualifyingConvs.add(cid);
        }
        for (const [mid, info] of convMsgBestRank.entries()) {
          if (qualifyingConvs.has(info.cid)) {
            recordRank(mid, info.cid, info.rank - info.hitCount * 2 + 5.0);
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  // 2. FTS5 `trigram` search whenever every token has >= 3 codepoints
  //    (handles >= 3-char Korean/Japanese/Chinese phrases + Latin mid-word substrings).
  if (!hasShortToken && effectiveTokens.length > 0) {
    const triExpr = effectiveTokens.map(escapeFtsPhrase).join(' ');
    try {
      const triRows = db.prepare(`
        SELECT mt.message_id, mt.conversation_id, bm25(messages_trigram) AS rank
        FROM messages_trigram mt
        JOIN conversations c ON c.id = mt.conversation_id
        WHERE c.user_id = ? AND c.is_private = 0 AND messages_trigram MATCH ?
      `).all(userId, triExpr);
      for (const r of triRows) {
        recordRank(r.message_id, r.conversation_id, Number(r.rank) || -1);
      }
    } catch {
      // Fall through to parameterized LIKE fallback.
    }
  }

  // 3. Conversation title bonus / title-only matches: if a chat's `title` matches all
  //    tokens, boost its matching messages (or include its opening user turn if no body matched).
  const lowerTokens = effectiveTokens.map((t) => t.toLowerCase());
  const titleMatchedChatIds = [];
  for (const [cid, chat] of accessibleChats.entries()) {
    const tLower = (chat.title || '').toLowerCase();
    if (lowerTokens.length > 0 && lowerTokens.every((tok) => tLower.includes(tok))) {
      titleMatchedChatIds.push(cid);
    }
  }
  if (titleMatchedChatIds.length > 0) {
    for (const [mid, entry] of rankMap.entries()) {
      if (titleMatchedChatIds.includes(entry.conversationId)) {
        entry.rank -= 4.0;
        rankMap.set(mid, entry);
      }
    }
    const chatsAlreadyInRank = new Set([...rankMap.values()].map((v) => v.conversationId));
    const missingTitleChats = titleMatchedChatIds.filter((cid) => !chatsAlreadyInRank.has(cid));
    if (missingTitleChats.length > 0) {
      const firstMsgStmt = db.prepare(`
        SELECT id, conversation_id FROM messages
        WHERE conversation_id = ?
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1
      `);
      for (const cid of missingTitleChats) {
        const firstMsg = firstMsgStmt.get(cid);
        if (firstMsg) {
          recordRank(firstMsg.id, cid, -2.5);
        }
      }
    }
  }

  // 4. Parameterized `LIKE` fallback whenever any token is 1–2 codepoints (e.g., `솔리`, `ソリ`, `京都`, `UI`)
  //    or when FTS5/trigram returned zero hits.
  if (hasShortToken || rankMap.size === 0) {
    const likeClauses = ['c.user_id = ?', 'c.is_private = 0'];
    const likeParams = [userId];
    if (excludeConversationId) {
      likeClauses.push('c.id != ?');
      likeParams.push(excludeConversationId);
    }
    for (const tok of effectiveTokens) {
      const pat = escapeLikePattern(tok);
      likeClauses.push("(m.content LIKE ? ESCAPE '\\' COLLATE NOCASE OR c.title LIKE ? ESCAPE '\\' COLLATE NOCASE)");
      likeParams.push(pat, pat);
    }
    const likeRows = db.prepare(`
      SELECT m.id AS message_id, m.conversation_id, m.content, c.title
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE ${likeClauses.join(' AND ')}
    `).all(...likeParams);

    for (const r of likeRows) {
      if (!accessibleChats.has(r.conversation_id)) continue;
      const likeRank = -scoreLikeMessageMatch(r.content, r.title, effectiveTokens);
      recordRank(r.message_id, r.conversation_id, likeRank);
    }
  }

  if (rankMap.size === 0) return [];

  // Hydrate matched messages and sort by (rank ASC, created_at DESC).
  const matchedMsgIds = [...rankMap.keys()];
  const msgById = new Map();
  const chunkSize = 400;
  for (let i = 0; i < matchedMsgIds.length; i += chunkSize) {
    const slice = matchedMsgIds.slice(i, i + chunkSize);
    const ph = slice.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT id, conversation_id, role, content, created_at
      FROM messages
      WHERE id IN (${ph})
    `).all(...slice);
    for (const r of rows) {
      msgById.set(r.id, r);
    }
  }

  const candidates = [];
  for (const [mid, entry] of rankMap.entries()) {
    const msg = msgById.get(mid);
    const chat = accessibleChats.get(entry.conversationId);
    if (!msg || !chat) continue;
    candidates.push({
      msg,
      chat,
      rank: entry.rank,
    });
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return (b.msg.created_at || 0) - (a.msg.created_at || 0);
  });

  // Compute exact 1-based turn index for each candidate's conversation and deduplicate
  // per `(conversationId, turn)` (keeping the strongest-ranked message in each turn so
  // user+assistant halves of the same exchange don't consume duplicate result slots),
  // while capping per-conversation hits (`maxPerChat`) and total `limit`.
  const turnMapCache = new Map();
  const orderedMsgStmt = db.prepare(`
    SELECT id, role FROM messages
    WHERE conversation_id = ?
    ORDER BY created_at ASC, rowid ASC
  `);
  const getTurnLookup = (cid) => {
    if (!turnMapCache.has(cid)) {
      const ordered = orderedMsgStmt.all(cid);
      turnMapCache.set(cid, groupMessagesIntoTurns(ordered));
    }
    return turnMapCache.get(cid);
  };

  const cap = Math.max(1, Math.min(25, Number(limit) || 10));
  const perChatCap = Math.max(1, Number(maxPerChat) || 3);
  const perChatCounts = new Map();
  const seenChatTurns = new Set();
  const chosen = [];

  for (const cand of candidates) {
    const cid = cand.chat.id;
    const seen = perChatCounts.get(cid) || 0;
    if (seen >= perChatCap) continue;
    const { turns, turnByMessageId } = getTurnLookup(cid);
    const turn = turnByMessageId.get(cand.msg.id) || 1;
    const turnKey = `${cid}:${turn}`;
    if (seenChatTurns.has(turnKey)) continue;
    seenChatTurns.add(turnKey);
    perChatCounts.set(cid, seen + 1);
    chosen.push({
      ...cand,
      turn,
      totalTurns: turns.length || cand.chat.turnCount || 1,
    });
    if (chosen.length >= cap) break;
  }

  return chosen.map(({ msg, chat, rank, turn, totalTurns }) => ({
    messageId: msg.id,
    conversationId: chat.id,
    chat,
    role: msg.role,
    turn,
    totalTurns,
    snippet: buildMatchSnippet(msg.content, rawTokens.length > 0 ? rawTokens : wordTokens, 220),
    createdAt: msg.created_at,
    rank,
  }));
}

/**
 * Load a single conversation's summary metadata + ordered 1-based conversational turns
 * for `read_chat({ chat_id, start_turn?, end_turn? })`.
 *
 * Returns `null` when the conversation does not exist, belongs to another user, or is
 * marked `is_private = 1`.
 */
function getChatTurnsForReference(conversationId, userId) {
  if (!conversationId || !userId) return null;
  const db = getDb();
  const row = db.prepare(
    `${CONVERSATION_REF_SELECT_SQL} WHERE c.id = ? AND c.user_id = ? AND c.is_private = 0`
  ).get(conversationId, userId);
  if (!row) return null;

  const chat = formatConversationRefSummary(row);
  const rawMessages = db.prepare(`
    SELECT id, conversation_id, role, content, attachments, model, created_at
    FROM messages
    WHERE conversation_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(conversationId);

  const parsedMessages = rawMessages.map((m) => {
    let attachments = [];
    if (typeof m.attachments === 'string' && m.attachments) {
      try {
        const parsed = JSON.parse(m.attachments);
        if (Array.isArray(parsed)) attachments = parsed;
      } catch {
        attachments = [];
      }
    }
    return {
      id: m.id,
      conversationId: m.conversation_id,
      role: m.role,
      content: stripLeadingToolTrails(m.content || ''),
      attachments,
      model: m.model || null,
      createdAt: m.created_at,
    };
  });

  const { turns } = groupMessagesIntoTurns(parsedMessages);
  return {
    chat: {
      ...chat,
      turnCount: turns.length,
    },
    turns,
  };
}

module.exports = {
  groupMessagesIntoTurns,
  buildMatchSnippet,
  listRecentChatsForReference,
  searchChatsForReference,
  getChatTurnsForReference,
};
