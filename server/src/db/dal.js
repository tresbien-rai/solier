/**
 * Data Access Layer (DAL)
 *
 * Provides functions for all database operations, abstracting SQLite queries.
 * All functions that accept userId use it in WHERE clauses to enforce data isolation.
 */

const { getDb, generateId, now } = require('./connection');
const { DEFAULT_STARTER_PERSONA, seedNewUserDefaults } = require('./starterDefaults');
const { normalizeProfile } = require('../utils/userProfile');
const {
  normalizeLocalizedMeta,
  normalizeLocalizedNames,
  MAX_LOCALIZED_FULL_NAME_CHARS,
} = require('../utils/localizedNames');
const { sanitizeWebSources } = require('../utils/webSources');
const { normalizeTimeZone } = require('../utils/timeAwareness');
const { logger } = require('../utils/logger');
const memoryDal = require('./memoryDal');
const chatRefDal = require('./chatRefDal');

// =============================================================================
// USERS
// =============================================================================

/**
 * Find a user by their Google ID
 * @param {string} googleId - The Google OAuth ID
 * @returns {Object|undefined} The user record or undefined
 */
function findUserByGoogleId(googleId) {
  const db = getDb();
  return db.prepare('SELECT * FROM users WHERE google_id = ?').get(googleId);
}

/**
 * Find a user by their internal ID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The user record or undefined
 */
function findUserById(userId) {
  const db = getDb();
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}

/**
 * Create a new user
 * @param {Object} data - User data
 * @param {string} data.googleId - Google OAuth ID
 * @param {string} [data.email] - User's email
 * @param {string} [data.displayName] - User's display name
 * @param {string} [data.driveToken] - Encrypted Drive access token
 * @param {string} [data.driveRefresh] - Encrypted Drive refresh token
 * @returns {Object} The created user record
 */
function createUser({ googleId, email, displayName, driveToken, driveRefresh }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  const stmt = db.prepare(`
    INSERT INTO users (id, google_id, email, display_name, drive_token, drive_refresh, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(id, googleId, email || null, displayName || null, driveToken || null, driveRefresh || null, timestamp, timestamp);

  return findUserById(id);
}

/**
 * Update a user's Drive tokens
 * @param {string} userId - The user's UUID
 * @param {Object} tokens - Token data
 * @param {string} [tokens.driveToken] - Encrypted Drive access token
 * @param {string} [tokens.driveRefresh] - Encrypted Drive refresh token
 * @returns {Object} The updated user record
 */
function updateUserDriveTokens(userId, { driveToken, driveRefresh }) {
  const db = getDb();
  const timestamp = now();

  const stmt = db.prepare(`
    UPDATE users SET drive_token = ?, drive_refresh = ?, updated_at = ?
    WHERE id = ?
  `);

  stmt.run(driveToken || null, driveRefresh || null, timestamp, userId);

  return findUserById(userId);
}

// =============================================================================
// PERSONAS
// =============================================================================

/**
 * Get all personas for a user
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of persona records
 */
function getPersonasByUser(userId) {
  const db = getDb();
  const personas = db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.persona_id = p.id) AS memory_count
    FROM personas p
    WHERE p.user_id = ?
    ORDER BY p.updated_at DESC
  `).all(userId);

  return personas.map(parsePersonaJson);
}

/**
 * Get active (non-retired) personas for a user, ordered by updated_at desc.
 * @param {string} userId
 * @returns {Array}
 */
function getActivePersonasByUser(userId) {
  const db = getDb();
  const personas = db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.persona_id = p.id) AS memory_count
    FROM personas p
    WHERE p.user_id = ? AND p.retired_at IS NULL
    ORDER BY p.updated_at DESC
  `).all(userId);

  return personas.map(parsePersonaJson);
}

/**
 * Get the image references for every persona across ALL users.
 * Maintenance-only projection for the orphaned-avatar sweep — deliberately
 * unscoped by user_id, since the sweep reconciles the shared avatars directory
 * against the whole database. Returns just what the sweep needs.
 * @returns {Array<{avatar_filename: string, expressions: Object}>}
 */
function getAllPersonaImageRefs() {
  const db = getDb();
  const rows = db.prepare('SELECT avatar_filename, expressions FROM personas').all();
  return rows.map((row) => {
    let expressions = {};
    try {
      expressions = JSON.parse(row.expressions || '{}');
    } catch {
      // A corrupt expressions blob shouldn't make the sweep treat everything as
      // unreferenced — fall back to an empty set for this row.
      expressions = {};
    }
    return { avatar_filename: row.avatar_filename, expressions };
  });
}

/**
 * Get a single persona by ID (only if owned by the user)
 * @param {string} personaId - The persona's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The persona record or undefined
 */
function getPersonaById(personaId, userId) {
  const db = getDb();
  const persona = db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.persona_id = p.id) AS memory_count
    FROM personas p
    WHERE p.id = ? AND p.user_id = ?
  `).get(personaId, userId);

  return persona ? parsePersonaJson(persona) : undefined;
}

/**
 * Create a new persona
 * @param {string} userId - The user's UUID
 * @param {Object} data - Persona data
 * @returns {Object} The created persona record
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createPersona(userId, { id: requestedId, name, tagline, roleLabel, localizedMeta, systemPrompt, sections, traits, profile, callingCard, prefill, avatarFilename, expressions, modelConfig, isStarter = false }) {
  const db = getDb();
  const candidateId = typeof requestedId === 'string' && UUID_RE.test(requestedId.trim())
    ? requestedId.trim().toLowerCase()
    : null;
  const id = (candidateId && !db.prepare('SELECT 1 FROM personas WHERE id = ?').get(candidateId))
    ? candidateId
    : generateId();
  const timestamp = now();

  const stmt = db.prepare(`
    INSERT INTO personas (id, user_id, name, tagline, role_label, localized_meta, system_prompt, sections, traits, profile, calling_card, prefill, avatar_filename, expressions, model_config, is_starter, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    userId,
    name || 'New Persona',
    tagline || '',
    roleLabel || '',
    JSON.stringify(normalizeLocalizedMeta(localizedMeta)),
    systemPrompt || '',
    JSON.stringify(sections || {}),
    JSON.stringify(traits || {}),
    JSON.stringify(profile || {}),
    typeof callingCard === 'string' ? callingCard : '',
    prefill || '',
    avatarFilename || '',
    JSON.stringify(expressions || {}),
    JSON.stringify(modelConfig || {}),
    isStarter ? 1 : 0,
    timestamp,
    timestamp
  );

  return getPersonaById(id, userId);
}

/**
 * Update a persona
 * @param {string} personaId - The persona's UUID
 * @param {string} userId - The user's UUID
 * @param {Object} data - Fields to update
 * @returns {Object|undefined} The updated persona record or undefined if not found
 */
function updatePersona(personaId, userId, data) {
  const db = getDb();
  const existing = getPersonaById(personaId, userId);
  if (!existing) return undefined;

  const timestamp = now();
  const updates = [];
  const values = [];

  if (data.name !== undefined) {
    updates.push('name = ?');
    values.push(data.name);
  }
  if (data.tagline !== undefined) {
    updates.push('tagline = ?');
    values.push(data.tagline);
  }
  if (data.roleLabel !== undefined) {
    updates.push('role_label = ?');
    values.push(data.roleLabel);
  }
  if (data.localizedMeta !== undefined) {
    updates.push('localized_meta = ?');
    values.push(JSON.stringify(normalizeLocalizedMeta(data.localizedMeta)));
  }
  if (data.systemPrompt !== undefined) {
    updates.push('system_prompt = ?');
    values.push(data.systemPrompt);
  }
  if (data.sections !== undefined) {
    updates.push('sections = ?');
    values.push(JSON.stringify(data.sections || {}));
  }
  if (data.traits !== undefined) {
    updates.push('traits = ?');
    values.push(JSON.stringify(data.traits || {}));
  }
  if (data.profile !== undefined) {
    updates.push('profile = ?');
    values.push(JSON.stringify(data.profile || {}));
  }
  if (data.callingCard !== undefined) {
    updates.push('calling_card = ?');
    values.push(typeof data.callingCard === 'string' ? data.callingCard : '');
  }
  if (data.prefill !== undefined) {
    updates.push('prefill = ?');
    values.push(data.prefill);
  }
  if (data.avatarFilename !== undefined) {
    updates.push('avatar_filename = ?');
    values.push(data.avatarFilename);
  }
  if (data.expressions !== undefined) {
    updates.push('expressions = ?');
    values.push(JSON.stringify(data.expressions));
  }
  if (data.modelConfig !== undefined) {
    updates.push('model_config = ?');
    values.push(JSON.stringify(data.modelConfig));
  }

  if (updates.length === 0) {
    return existing;
  }

  updates.push('updated_at = ?');
  values.push(timestamp);
  values.push(personaId);
  values.push(userId);

  const stmt = db.prepare(`
    UPDATE personas SET ${updates.join(', ')} WHERE id = ? AND user_id = ?
  `);

  stmt.run(...values);

  return getPersonaById(personaId, userId);
}

/**
 * Soft-delete ("retire") a custom persona while keeping its permanent ID,
 * memories, avatar/expression assets, and linked chats intact.
 * @param {string} personaId
 * @param {string} userId
 * @returns {Object|undefined}
 */
function retirePersona(personaId, userId) {
  const db = getDb();
  const existing = getPersonaById(personaId, userId);
  if (!existing) return undefined;

  if (existing.is_starter) {
    throw new Error("Soli is Solier's built-in companion and cannot be retired");
  }
  if (existing.retired_at) {
    return existing;
  }

  const activeCount = countActivePersonasByUser(userId);
  if (activeCount <= 1) {
    throw new Error('Cannot retire the last remaining active persona');
  }

  const timestamp = now();
  db.prepare('UPDATE personas SET retired_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .run(timestamp, timestamp, personaId, userId);
  return getPersonaById(personaId, userId);
}

/**
 * Restore a previously retired persona back to active status.
 * @param {string} personaId
 * @param {string} userId
 * @returns {Object|undefined}
 */
function restorePersona(personaId, userId) {
  const db = getDb();
  const existing = getPersonaById(personaId, userId);
  if (!existing) return undefined;
  if (!existing.retired_at) return existing;

  const timestamp = now();
  db.prepare('UPDATE personas SET retired_at = NULL, updated_at = ? WHERE id = ? AND user_id = ?')
    .run(timestamp, personaId, userId);
  return getPersonaById(personaId, userId);
}

/**
 * Permanently delete ("permanently retire") a persona and its personal unfiled chats.
 * @param {string} personaId - The persona's UUID
 * @param {string} userId - The user's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deletePersona(personaId, userId) {
  const db = getDb();
  const existing = getPersonaById(personaId, userId);
  if (!existing) return false;

  if (existing.is_starter) {
    throw new Error("Soli is Solier's built-in companion and cannot be deleted");
  }

  // Block deleting the user's last active persona
  if (!existing.retired_at && countActivePersonasByUser(userId) <= 1) {
    throw new Error('Cannot delete the last remaining persona');
  }

  // Use a transaction to ensure atomicity.
  // Personal unfiled chats delete with their persona, while shared Workspace and
  // Project threads survive with `persona_id = NULL` (MEMORY_SYSTEM_DESIGN.md D4).
  const deleteTransaction = db.transaction(() => {
    db.prepare(
      'DELETE FROM memory_revisions WHERE user_id = ? AND topic_id IN (SELECT id FROM memory_topics WHERE user_id = ? AND persona_id = ?)'
    ).run(userId, userId, personaId);
    db.prepare(
      'DELETE FROM conversations WHERE persona_id = ? AND user_id = ? AND workspace_id IS NULL AND project_id IS NULL'
    ).run(personaId, userId);
    db.prepare(
      'UPDATE conversations SET persona_id = NULL WHERE persona_id = ? AND user_id = ?'
    ).run(personaId, userId);

    const stmt = db.prepare('DELETE FROM personas WHERE id = ? AND user_id = ?');
    return stmt.run(personaId, userId);
  });

  const result = deleteTransaction();
  return result.changes > 0;
}

/**
 * Ensure the user has the built-in starter companion (Soli, `is_starter = 1`),
 * automatically seeding her on older accounts without overwriting user changes
 * (QoL Pass 3 Option 2).
 * @param {string} userId
 * @returns {Object} The starter persona row
 */
function ensureStarterPersona(userId) {
  const db = getDb();
  const existing = db.prepare(
    'SELECT * FROM personas WHERE user_id = ? AND is_starter = 1 LIMIT 1'
  ).get(userId);
  if (existing) return parsePersonaJson(existing);
  return createPersona(userId, DEFAULT_STARTER_PERSONA);
}

/**
 * Reset the built-in starter persona (Soli) back to the latest system defaults
 * while keeping existing conversations intact (QoL Pass 3 Option 2).
 * @param {string} personaId
 * @param {string} userId
 * @returns {Object|undefined} Updated persona row, or undefined if not found/not starter
 */
function resetStarterPersona(personaId, userId) {
  const existing = getPersonaById(personaId, userId);
  if (!existing || !existing.is_starter) return undefined;
  return updatePersona(personaId, userId, {
    name: DEFAULT_STARTER_PERSONA.name,
    tagline: DEFAULT_STARTER_PERSONA.tagline,
    roleLabel: DEFAULT_STARTER_PERSONA.roleLabel,
    localizedMeta: DEFAULT_STARTER_PERSONA.localizedMeta,
    systemPrompt: DEFAULT_STARTER_PERSONA.systemPrompt,
    sections: DEFAULT_STARTER_PERSONA.sections,
    traits: DEFAULT_STARTER_PERSONA.traits,
    profile: DEFAULT_STARTER_PERSONA.profile,
    callingCard: DEFAULT_STARTER_PERSONA.callingCard || '',
    prefill: '',
    avatarFilename: DEFAULT_STARTER_PERSONA.avatarFilename,
    expressions: DEFAULT_STARTER_PERSONA.expressions,
    modelConfig: DEFAULT_STARTER_PERSONA.modelConfig,
  });
}

/** Delete orphaned file revisions belonging to a user's project/workspace/download files. */
function cleanupUserContainerRevisions(db, userId) {
  db.prepare('DELETE FROM file_revisions WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)').run(userId);
  db.prepare(`DELETE FROM file_revisions WHERE scope = 'project' AND file_id IN (SELECT pf.id FROM project_files pf JOIN projects p ON pf.project_id = p.id WHERE p.user_id = ?)`).run(userId);
  db.prepare(`DELETE FROM file_revisions WHERE scope = 'workspace' AND file_id IN (SELECT wf.id FROM workspace_files wf JOIN workspaces w ON wf.workspace_id = w.id WHERE w.user_id = ?)`).run(userId);
  db.prepare(`DELETE FROM file_revisions WHERE scope IN ('user', 'downloads') AND file_id IN (SELECT id FROM user_files WHERE user_id = ?)`).run(userId);
}

/**
 * Delete all conversations (and cascading messages, scratchpads, and chat
 * files) for a user, keeping personas, containers, settings, API keys, and
 * the account-wide `usage_events` ledger (`conversation_id` becomes NULL via
 * `ON DELETE SET NULL`, U-06).
 * @param {string} userId
 * @returns {number} Number of conversations deleted
 */
function clearUserConversations(userId) {
  const db = getDb();
  return db.prepare('DELETE FROM conversations WHERE user_id = ?').run(userId).changes;
}

/**
 * Factory-reset a user's account in one transaction: removes conversations,
 * usage ledger, workspaces, projects, personas, profile, presets, downloaded
 * files, and settings (and optionally API keys), then re-seeds fresh Soli + defaults.
 * @param {string} userId
 * @param {{ keepApiKeys?: boolean }} [opts]
 */
function resetUserAccount(userId, { keepApiKeys = true } = {}) {
  const db = getDb();
  const tx = db.transaction(() => {
    cleanupUserContainerRevisions(db, userId);
    db.prepare('DELETE FROM memory_revisions WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM memory_topics WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM usage_events WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM conversations WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM projects WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM workspaces WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM personas WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_files WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM prompt_presets WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_profile WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM settings WHERE user_id = ?').run(userId);
    if (!keepApiKeys) {
      db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(userId);
    }
    seedNewUserDefaults(userId, { createPersona, upsertSettings });
  });
  tx();
}

/**
 * Permanently delete a user account and cascade all associated SQLite records.
 * @param {string} userId
 * @returns {boolean}
 */
function deleteUser(userId) {
  const db = getDb();
  const tx = db.transaction(() => {
    cleanupUserContainerRevisions(db, userId);
    return db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes > 0;
  });
  return tx();
}

/**
 * Count personas for a user
 * @param {string} userId - The user's UUID
 * @returns {number} Number of personas
 */
function countPersonasByUser(userId) {
  const db = getDb();
  const result = db.prepare('SELECT COUNT(*) as count FROM personas WHERE user_id = ?').get(userId);
  return result.count;
}

function countActivePersonasByUser(userId) {
  const db = getDb();
  const result = db.prepare('SELECT COUNT(*) as count FROM personas WHERE user_id = ? AND retired_at IS NULL').get(userId);
  return result.count;
}

/**
 * Parse JSON fields in a persona record
 */
function parsePersonaJson(persona) {
  return {
    ...persona,
    expressions: JSON.parse(persona.expressions || '{}'),
    modelConfig: JSON.parse(persona.model_config || '{}'),
    // PS-01. Tolerant: a row written before the column existed, or hand-edited
    // into nonsense, reads as "no sections" rather than throwing inside a
    // persona list request.
    sections: parsePersonaObjectColumn(persona.sections),
    // PT-04. Same tolerance, same reason: an unreadable traits column reads
    // as "nothing picked", and the persona still assembles from its text.
    traits: parsePersonaObjectColumn(persona.traits),
    // Optional character-sheet profile fields (migration 018).
    profile: parsePersonaObjectColumn(persona.profile),
    // Sparse per-locale display overrides (migration 029).
    localizedMeta: normalizeLocalizedMeta(parsePersonaObjectColumn(persona.localized_meta)),
  };
}

/** Parse a persona JSON-object column (sections, traits). Never throws; bad input reads as {}. */
function parsePersonaObjectColumn(raw) {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// =============================================================================
// CONVERSATIONS
// =============================================================================

/**
 * Get all conversations for a user
 * @param {string} userId - The user's UUID
 * Container scoping (a chat lives in exactly one home):
 *   - `unfiled: true`     → only chats with no workspace and no project.
 *   - `projectId`         → only that project's chats.
 *   - `workspaceId`       → that workspace's chats. Combine with
 *                           `workspaceLevelOnly: true` to exclude project-level
 *                           chats (workspace_id set but project_id NULL).
 * Omit all three to list every chat (legacy/cross-container behaviour).
 *
 * @param {string} userId - The user's UUID
 * @param {Object} [options] - Query options
 * @param {string} [options.personaId] - Filter by persona ID
 * @param {boolean} [options.unfiled] - Only unfiled chats (no workspace/project)
 * @param {string} [options.workspaceId] - Only chats in this workspace
 * @param {boolean} [options.workspaceLevelOnly] - With workspaceId, exclude project-level chats
 * @param {string} [options.projectId] - Only chats in this project
 * @param {number} [options.limit] - Limit results
 * @param {number} [options.offset] - Offset for pagination
 * @returns {Array} Array of conversation records with message counts and
 *   `last_message_at` (the newest message's timestamp, null for an empty chat)
 */
function getConversationsByUser(userId, { personaId, unfiled, workspaceId, workspaceLevelOnly, projectId, limit, offset } = {}) {
  const db = getDb();

  let query = `
    SELECT c.*,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) as message_count,
           (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id) as last_message_at
    FROM conversations c
    WHERE c.user_id = ?
  `;
  const params = [userId];

  if (personaId) {
    query += ' AND c.persona_id = ?';
    params.push(personaId);
  }

  if (unfiled) {
    query += ' AND c.workspace_id IS NULL AND c.project_id IS NULL';
  } else if (projectId) {
    query += ' AND c.project_id = ?';
    params.push(projectId);
  } else if (workspaceId) {
    query += ' AND c.workspace_id = ?';
    params.push(workspaceId);
    if (workspaceLevelOnly) {
      query += ' AND c.project_id IS NULL';
    }
  }

  // Ordered by real activity, not by the last edit: `updated_at` is bumped by
  // metadata writes too (a rename, a per-chat toggle), which would otherwise
  // shuffle a chat to the top of the list without anything having been said in
  // it. A chat with no messages yet falls back to when it was created.
  query += ' ORDER BY COALESCE(last_message_at, c.created_at) DESC';

  if (limit) {
    query += ' LIMIT ?';
    params.push(limit);
  }

  if (offset) {
    query += ' OFFSET ?';
    params.push(offset);
  }

  return db.prepare(query).all(...params);
}

/**
 * Get a single conversation's metadata (no messages), user-scoped.
 * Lightweight alternative to getConversationById for hot paths that only need
 * fields like project_id and don't want to load the full message history.
 * @param {string} conversationId - The conversation's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The conversation row or undefined
 */
function getConversationMeta(conversationId, userId) {
  const db = getDb();
  return db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(conversationId, userId);
}

/**
 * Get a single conversation by ID with all its messages
 * @param {string} conversationId - The conversation's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The conversation with messages or undefined
 */
function getConversationById(conversationId, userId) {
  const db = getDb();

  const conversation = db.prepare(`
    SELECT * FROM conversations WHERE id = ? AND user_id = ?
  `).get(conversationId, userId);

  if (!conversation) return undefined;

  const messages = db.prepare(`
    SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC
  `).all(conversationId);

  return {
    ...conversation,
    messages: messages.map(parseMessageJson),
  };
}

/**
 * Create a new conversation
 * @param {string} userId - The user's UUID
 * @param {Object} data - Conversation data
 * @returns {Object} The created conversation record
 */
function createConversation(userId, { personaId, title, projectId, workspaceId, isPrivate = false, chatReferenceEnabled = undefined, browseSolierEnabled = undefined }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();
  const chatRefVal = chatReferenceEnabled === undefined || chatReferenceEnabled === null
    ? null
    : (chatReferenceEnabled ? 1 : 0);
  const browseVal = browseSolierEnabled === undefined || browseSolierEnabled === null
    ? null
    : (browseSolierEnabled ? 1 : 0);

  const stmt = db.prepare(`
    INSERT INTO conversations (id, user_id, persona_id, project_id, workspace_id, title, is_private, chat_reference_enabled, browse_solier_enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    userId,
    personaId || null,
    projectId || null,
    workspaceId || null,
    title || 'New Chat',
    isPrivate ? 1 : 0,
    chatRefVal,
    browseVal,
    timestamp,
    timestamp
  );

  return getConversationById(id, userId);
}

/**
 * Update a conversation
 * @param {string} conversationId - The conversation's UUID
 * @param {string} userId - The user's UUID
 * @param {Object} data - Fields to update
 * @returns {Object|undefined} The updated conversation or undefined if not found
 */
function updateConversation(conversationId, userId, data) {
  const db = getDb();

  // Verify ownership (include current container IDs so container changes can invalidate stale memory snapshots)
  const existing = db.prepare('SELECT id, workspace_id, project_id FROM conversations WHERE id = ? AND user_id = ?').get(conversationId, userId);
  if (!existing) return undefined;

  const timestamp = now();
  const updates = [];
  const values = [];

  if (data.title !== undefined) {
    updates.push('title = ?');
    values.push(data.title);
  }
  if (data.personaId !== undefined) {
    updates.push('persona_id = ?');
    values.push(data.personaId);
  }
  if (data.projectId !== undefined) {
    updates.push('project_id = ?');
    values.push(data.projectId);
  }
  if (data.workspaceId !== undefined) {
    updates.push('workspace_id = ?');
    values.push(data.workspaceId);
  }
  if (data.toolsEnabled !== undefined) {
    // Tri-state file-tools override (Track A): true/false → 1/0, null = clear
    // back to inheriting the persona base.
    updates.push('tools_enabled = ?');
    values.push(data.toolsEnabled === null ? null : (data.toolsEnabled ? 1 : 0));
  }
  if (data.scratchpadEnabled !== undefined) {
    // Tri-state scratchpad override (SP-02): true/false → 1/0, null = clear back
    // to inheriting the persona base + auto-arm.
    updates.push('scratchpad_enabled = ?');
    values.push(data.scratchpadEnabled === null ? null : (data.scratchpadEnabled ? 1 : 0));
  }
  if (data.webSearchEnabled !== undefined) {
    // Tri-state web search override (WS-01): true/false → 1/0, null = clear back
    // to inheriting the persona default (off).
    updates.push('web_search_enabled = ?');
    values.push(data.webSearchEnabled === null ? null : (data.webSearchEnabled ? 1 : 0));
  }
  if (data.imageGenEnabled !== undefined) {
    // Tri-state image generation override (MM-05): true/false → 1/0, null = inherit persona default (off).
    updates.push('image_gen_enabled = ?');
    values.push(data.imageGenEnabled === null ? null : (data.imageGenEnabled ? 1 : 0));
  }
  if (data.memoryEnabled !== undefined) {
    // Tri-state Memory override (MEM-03): true/false → 1/0, null = inherit persona default (on).
    updates.push('memory_enabled = ?');
    values.push(data.memoryEnabled === null ? null : (data.memoryEnabled ? 1 : 0));
  }
  if (data.chatReferenceEnabled !== undefined) {
    // Tri-state Chat Reference override (MEM-05): true/false → 1/0, null = inherit persona default (off).
    updates.push('chat_reference_enabled = ?');
    values.push(data.chatReferenceEnabled === null ? null : (data.chatReferenceEnabled ? 1 : 0));
  }
  if (data.browseSolierEnabled !== undefined) {
    // Tri-state Study Browsing override (MEM-06): true/false → 1/0, null = inherit persona default (off).
    updates.push('browse_solier_enabled = ?');
    values.push(data.browseSolierEnabled === null ? null : (data.browseSolierEnabled ? 1 : 0));
  }
  const wsChanged = data.workspaceId !== undefined && (data.workspaceId || null) !== (existing.workspace_id || null);
  const projChanged = data.projectId !== undefined && (data.projectId || null) !== (existing.project_id || null);
  if (data.memoryIndexSnapshot !== undefined) {
    updates.push('memory_index_snapshot = ?');
    values.push(data.memoryIndexSnapshot === null ? null : String(data.memoryIndexSnapshot));
  } else if (wsChanged || projChanged) {
    // Re-homing a conversation swaps its active container context; clear any cached
    // `<memory_index>` snapshot so future turns reflect the new home and never retain
    // notes from a previous container.
    updates.push('memory_index_snapshot = NULL');
  }
  if (data.presetId !== undefined) {
    // Prompt preset override (AP-01): an id, or null to clear back to inheriting
    // the persona default and then the user default.
    updates.push('preset_id = ?');
    values.push(data.presetId || null);
  }
  if (data.pinned !== undefined) {
    // Sidebar pin state (QoL Pass 2): boolean true stamps timestamp, false clears.
    updates.push('pinned_at = ?');
    values.push(data.pinned ? timestamp : null);
  } else if (data.pinnedAt !== undefined) {
    updates.push('pinned_at = ?');
    values.push(data.pinnedAt === null ? null : Number(data.pinnedAt));
  }
  if (data.isPrivate !== undefined) {
    updates.push('is_private = ?');
    values.push(data.isPrivate ? 1 : 0);
  }
  if (data.resetContainerGrants === true || data.lockedContainerGrants === null) {
    updates.push("locked_container_grants = '{}'");
  }

  if (updates.length === 0) {
    return getConversationById(conversationId, userId);
  }

  updates.push('updated_at = ?');
  values.push(timestamp);
  values.push(conversationId);
  values.push(userId);

  const stmt = db.prepare(`
    UPDATE conversations SET ${updates.join(', ')} WHERE id = ? AND user_id = ?
  `);

  stmt.run(...values);

  return getConversationById(conversationId, userId);
}

/**
 * Delete a conversation and all its messages
 * @param {string} conversationId - The conversation's UUID
 * @param {string} userId - The user's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteConversation(conversationId, userId) {
  const db = getDb();

  const stmt = db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?');
  const result = stmt.run(conversationId, userId);

  return result.changes > 0;
}

/**
 * Freeze a conversation's `<memory_index>` snapshot on its first memory-enabled turn
 * without bumping `updated_at` or overwriting an already-captured snapshot (`PC-01` / `MEM-03`).
 * @param {string} conversationId
 * @param {string} userId
 * @param {string} snapshotText
 * @returns {string|null} The stored snapshot (existing or newly written)
 */
function setConversationMemoryIndexSnapshot(conversationId, userId, snapshotText) {
  const db = getDb();
  if (!conversationId || !userId || typeof snapshotText !== 'string' || !snapshotText) return null;
  db.prepare(
    'UPDATE conversations SET memory_index_snapshot = ? WHERE id = ? AND user_id = ? AND memory_index_snapshot IS NULL'
  ).run(snapshotText, conversationId, userId);
  const row = db.prepare('SELECT memory_index_snapshot FROM conversations WHERE id = ? AND user_id = ?').get(conversationId, userId);
  return row?.memory_index_snapshot || null;
}

/**
 * Update a conversation's post-chat Aux memory extraction watermark (`memory_extracted_msg_id`)
 * without touching `updated_at` so background extraction never re-orders the chat sidebar (`MEM-04`).
 * @param {string} conversationId
 * @param {string} userId
 * @param {string|null} messageId
 * @returns {boolean}
 */
function setConversationMemoryExtractedMsgId(conversationId, userId, messageId) {
  const db = getDb();
  if (!conversationId || !userId) return false;
  const res = db.prepare(
    'UPDATE conversations SET memory_extracted_msg_id = ? WHERE id = ? AND user_id = ?'
  ).run(messageId || null, conversationId, userId);
  return res.changes > 0;
}

/**
 * Normalize a `conversations.locked_container_grants` JSON string or object (`MEM-06` D6).
 * @param {unknown} raw
 * @returns {{ workspaces: Record<string, 'once'|'chat'>, projects: Record<string, 'once'|'chat'>, everGranted: boolean }}
 */
function parseLockedContainerGrants(raw) {
  const empty = { workspaces: {}, projects: {}, everGranted: false };
  if (!raw) return empty;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty;
  const workspaces = {};
  const projects = {};
  if (obj.workspaces && typeof obj.workspaces === 'object' && !Array.isArray(obj.workspaces)) {
    for (const [k, v] of Object.entries(obj.workspaces)) {
      if (k && (v === 'once' || v === 'chat')) workspaces[k] = v;
    }
  }
  if (obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    for (const [k, v] of Object.entries(obj.projects)) {
      if (k && (v === 'once' || v === 'chat')) projects[k] = v;
    }
  }
  const everGranted = Boolean(
    obj.everGranted === true
    || Object.keys(workspaces).length > 0
    || Object.keys(projects).length > 0
  );
  return { workspaces, projects, everGranted };
}

/**
 * Read normalized temporary Locked-container grants for `conversationId` (`MEM-06` D6).
 */
function getConversationContainerGrants(conversationId, userId) {
  const db = getDb();
  if (!conversationId || !userId) return parseLockedContainerGrants(null);
  const row = db.prepare(
    'SELECT locked_container_grants FROM conversations WHERE id = ? AND user_id = ?'
  ).get(conversationId, userId);
  return parseLockedContainerGrants(row?.locked_container_grants);
}

/**
 * Grant (`'once' | 'chat'`) or revoke (`'deny'`) temporary session access to a Locked
 * Workspace or Project for `conversationId` without touching `workspaces.is_locked`,
 * `projects.is_locked`, or `conversations.updated_at` (`MEM-06` D6).
 */
function setConversationContainerGrant(conversationId, userId, { containerType, containerId, grant }) {
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db.prepare(
      'SELECT locked_container_grants FROM conversations WHERE id = ? AND user_id = ?'
    ).get(conversationId, userId);
    if (!row) return null;
    const next = parseLockedContainerGrants(row.locked_container_grants);
    const bucket = containerType === 'project' ? next.projects : next.workspaces;
    if (grant === 'once' || grant === 'chat') {
      bucket[containerId] = grant;
      next.everGranted = true;
    } else {
      delete bucket[containerId];
    }
    db.prepare(
      'UPDATE conversations SET locked_container_grants = ? WHERE id = ? AND user_id = ?'
    ).run(JSON.stringify(next), conversationId, userId);
    return next;
  });
  return tx();
}

/**
 * Consume single-turn (`'once'`) container grants after a chat turn completes,
 * preserving `'chat'` grants and `everGranted: true` (`MEM-06` D6).
 */
function consumeOnceContainerGrants(conversationId, userId, snapshotAtTurnStart = null) {
  const db = getDb();
  if (!conversationId || !userId) return null;
  const tx = db.transaction(() => {
    const row = db.prepare(
      'SELECT locked_container_grants FROM conversations WHERE id = ? AND user_id = ?'
    ).get(conversationId, userId);
    if (!row) return null;
    const current = parseLockedContainerGrants(row.locked_container_grants);
    const snap = snapshotAtTurnStart ? parseLockedContainerGrants(snapshotAtTurnStart) : null;
    let changed = false;

    for (const [wsId, mode] of Object.entries(current.workspaces)) {
      if (mode === 'once' && (!snap || snap.workspaces[wsId] === 'once')) {
        delete current.workspaces[wsId];
        changed = true;
      }
    }
    for (const [projId, mode] of Object.entries(current.projects)) {
      if (mode === 'once' && (!snap || snap.projects[projId] === 'once')) {
        delete current.projects[projId];
        changed = true;
      }
    }

    if (changed) {
      db.prepare(
        'UPDATE conversations SET locked_container_grants = ? WHERE id = ? AND user_id = ?'
      ).run(JSON.stringify(current), conversationId, userId);
    }
    return current;
  });
  return tx();
}

/**
 * Strip temporary session grants (`'once'` / `'chat'`) for `containerId` across all
 * conversations owned by `userId` whenever that Workspace or Project's global lock
 * state is toggled, while preserving `everGranted` taint history (`MEM-06` M2).
 */
function revokeContainerGrantAcrossUserConversations(userId, containerType, containerId) {
  if (!userId || !containerId) return;
  const db = getDb();
  const rows = db.prepare(
    "SELECT id, locked_container_grants FROM conversations WHERE user_id = ? AND locked_container_grants IS NOT NULL AND locked_container_grants != '{}'"
  ).all(userId);
  if (!rows.length) return;
  const updateStmt = db.prepare(
    'UPDATE conversations SET locked_container_grants = ? WHERE id = ? AND user_id = ?'
  );
  for (const row of rows) {
    const grants = parseLockedContainerGrants(row.locked_container_grants);
    const bucket = containerType === 'project' ? grants.projects : grants.workspaces;
    if (Object.prototype.hasOwnProperty.call(bucket, containerId)) {
      delete bucket[containerId];
      updateStmt.run(JSON.stringify(grants), row.id, userId);
    }
  }
}

/**
 * Touch a conversation's updated_at timestamp
 * @param {string} conversationId - The conversation's UUID
 */
function touchConversation(conversationId) {
  const db = getDb();
  const timestamp = now();
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(timestamp, conversationId);
}

// =============================================================================
// MESSAGES
// =============================================================================

/**
 * Get all messages for a conversation
 * @param {string} conversationId - The conversation's UUID
 * @param {string} userId - The user's UUID (for ownership verification)
 * @returns {Array} Array of message records
 */
function getMessagesByConversation(conversationId, userId) {
  const db = getDb();

  // Verify conversation ownership
  const conversation = db.prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?').get(conversationId, userId);
  if (!conversation) return [];

  const messages = db.prepare(`
    SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC
  `).all(conversationId);

  return messages.map(parseMessageJson);
}

/**
 * Create a new message
 * @param {string} conversationId - The conversation's UUID
 * @param {Object} data - Message data
 * @returns {Object} The created message record
 */
function createMessage(conversationId, { role, content, attachments, model, sources, timezone, meta }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();
  const cleanSources = sanitizeWebSources(sources);
  const cleanTimezone = normalizeTimeZone(timezone);
  const cleanMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? JSON.stringify(meta) : null;

  const stmt = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, attachments, model, sources, timezone, meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    conversationId,
    role,
    content || '',
    JSON.stringify(attachments || []),
    model || null,
    cleanSources ? JSON.stringify(cleanSources) : null,
    cleanTimezone,
    cleanMeta,
    timestamp
  );

  // Touch the conversation's updated_at
  touchConversation(conversationId);

  return parseMessageJson(db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
}

/**
 * Update a message's content and/or attachments
 * @param {string} messageId - The message's UUID
 * @param {Object} data - Fields to update
 * @returns {Object|undefined} The updated message or undefined if not found
 */
function updateMessage(messageId, { content, attachments }) {
  const db = getDb();

  const existing = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
  if (!existing) return undefined;

  if (content !== undefined) {
    db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, messageId);
  }
  if (attachments !== undefined) {
    db.prepare('UPDATE messages SET attachments = ? WHERE id = ?').run(JSON.stringify(attachments || []), messageId);
  }

  // Touch the conversation's updated_at
  touchConversation(existing.conversation_id);

  return parseMessageJson(db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId));
}

/**
 * Shallow-merge `patch` into a message's `meta` JSON object after verifying
 * conversation ownership. Preserves existing fields (provider, model, usage,
 * thinking, latencyMs, toolCount) while adding/updating keys like `expression`.
 * @param {string} conversationId
 * @param {string} messageId
 * @param {string} userId
 * @param {Object} patch
 * @returns {Object|null} Updated parsed message or null if not found
 */
function updateMessageMeta(conversationId, messageId, userId, patch) {
  const db = getDb();
  const convo = db.prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?').get(conversationId, userId);
  if (!convo) return null;

  const existing = db.prepare('SELECT * FROM messages WHERE id = ? AND conversation_id = ?').get(messageId, conversationId);
  if (!existing) return null;

  let currentMeta = {};
  if (typeof existing.meta === 'string' && existing.meta) {
    try {
      const parsed = JSON.parse(existing.meta);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        currentMeta = parsed;
      }
    } catch {
      currentMeta = {};
    }
  }

  const nextMeta = { ...currentMeta };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (v === null) delete nextMeta[k];
    else nextMeta[k] = v;
  }

  const serialized = Object.keys(nextMeta).length > 0 ? JSON.stringify(nextMeta) : null;
  db.prepare('UPDATE messages SET meta = ? WHERE id = ?').run(serialized, messageId);
  return parseMessageJson(db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId));
}

/**
 * Delete a message
 * @param {string} messageId - The message's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteMessage(messageId) {
  const db = getDb();

  const existing = db.prepare('SELECT id, rowid AS msg_rowid, conversation_id, created_at FROM messages WHERE id = ?').get(messageId);
  if (!existing) return false;

  const result = db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);

  if (result.changes > 0) {
    touchConversation(existing.conversation_id);
    const remaining = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?').get(existing.conversation_id)?.c || 0;
    if (remaining === 0) {
      db.prepare('UPDATE conversations SET memory_index_snapshot = NULL, memory_extracted_msg_id = NULL WHERE id = ?').run(existing.conversation_id);
    } else {
      // If the deleted message was the post-chat extraction watermark (e.g. re-roll or last-turn delete),
      // step the watermark back to the latest preceding assistant message so earlier turns aren't re-extracted.
      const convoRow = db.prepare('SELECT memory_extracted_msg_id FROM conversations WHERE id = ?').get(existing.conversation_id);
      if (convoRow && convoRow.memory_extracted_msg_id === messageId) {
        const prevAssistant = db.prepare(`
          SELECT id FROM messages
          WHERE conversation_id = ?
            AND role = 'assistant'
            AND (created_at < ? OR (created_at = ? AND rowid < ?))
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `).get(existing.conversation_id, existing.created_at, existing.created_at, existing.msg_rowid);
        db.prepare('UPDATE conversations SET memory_extracted_msg_id = ? WHERE id = ?')
          .run(prevAssistant ? prevAssistant.id : null, existing.conversation_id);
      }
    }
  }

  return result.changes > 0;
}

/**
 * Parse JSON fields in a message record
 */
function parseMessageJson(message) {
  let parsedSources = null;
  if (typeof message.sources === 'string' && message.sources) {
    try {
      parsedSources = sanitizeWebSources(JSON.parse(message.sources));
    } catch {
      parsedSources = null;
    }
  }
  let parsedMeta = null;
  if (typeof message.meta === 'string' && message.meta) {
    try {
      const m = JSON.parse(message.meta);
      if (m && typeof m === 'object' && !Array.isArray(m)) parsedMeta = m;
    } catch {
      parsedMeta = null;
    }
  }
  return {
    ...message,
    attachments: JSON.parse(message.attachments || '[]'),
    sources: parsedSources,
    meta: parsedMeta,
  };
}

// =============================================================================
// SETTINGS
// =============================================================================

const VALID_AVATAR_MODES = ['stage', 'inline', 'floating', 'off'];
const VALID_COMPACT_AVATAR_SIZES = ['small', 'medium', 'large'];
const VALID_MEMORY_WRITE_MODES = ['hybrid', 'main_only', 'readonly'];

function normalizeAvatarMode(mode, showAvatarFallback) {
  if (typeof mode === 'string' && VALID_AVATAR_MODES.includes(mode)) return mode;
  return showAvatarFallback === 0 || showAvatarFallback === false ? 'off' : 'stage';
}

function normalizeCompactAvatarSize(size, fallback) {
  return typeof size === 'string' && VALID_COMPACT_AVATAR_SIZES.includes(size) ? size : fallback;
}

function normalizeMemoryWriteMode(mode, fallback = 'hybrid') {
  return typeof mode === 'string' && VALID_MEMORY_WRITE_MODES.includes(mode) ? mode : fallback;
}

/**
 * Get settings for a user
 * @param {string} userId - The user's UUID
 * @returns {Object} The settings record (or defaults if none exist)
 */
function getSettingsByUser(userId) {
  const db = getDb();

  const settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);

  if (settings) {
    return parseSettingsJson(settings);
  }

  // Return defaults
  return {
    avatarSize: 'medium',
    avatarPosition: 'top-right',
    showAvatar: true,
    avatarMode: 'stage',
    inlineAvatarSize: 'large',
    stageAvatarSize: 'medium',
    avatarScrollSync: true,
    customModels: {},
    currentModelConfig: null,
    activeFileTurns: 2,
    activeMediaTurns: 2,
    catalogProviders: null,
    defaultPresetId: null,
    auxModel: null,
    imageModel: null,
    autoTitle: true,
    auxExpressions: false,
    uiLanguage: null,
    modelPricing: {},
    memoryWriteMode: 'hybrid',
    memoryAutoTidy: false,
  };
}

/**
 * Upsert settings for a user
 * @param {string} userId - The user's UUID
 * @param {Object} data - Settings to update
 * @returns {Object} The updated settings record
 */
function upsertSettings(userId, data) {
  const db = getDb();
  const timestamp = now();

  const existing = db.prepare('SELECT id, show_avatar, avatar_mode FROM settings WHERE user_id = ?').get(userId);

  if (existing) {
    const updates = [];
    const values = [];

    if (data.avatarSize !== undefined) {
      updates.push('avatar_size = ?');
      values.push(data.avatarSize);
    }
    if (data.avatarPosition !== undefined) {
      updates.push('avatar_position = ?');
      values.push(data.avatarPosition);
    }
    if (data.avatarMode !== undefined) {
      const mode = normalizeAvatarMode(data.avatarMode, existing.show_avatar);
      updates.push('avatar_mode = ?');
      values.push(mode);
      updates.push('show_avatar = ?');
      values.push(mode === 'off' ? 0 : 1);
    } else if (data.showAvatar !== undefined) {
      const show = Boolean(data.showAvatar);
      const currentMode = normalizeAvatarMode(existing.avatar_mode, existing.show_avatar);
      const nextMode = show ? (currentMode === 'off' ? 'stage' : currentMode) : 'off';
      updates.push('show_avatar = ?');
      values.push(show ? 1 : 0);
      updates.push('avatar_mode = ?');
      values.push(nextMode);
    }
    if (data.inlineAvatarSize !== undefined) {
      updates.push('inline_avatar_size = ?');
      values.push(normalizeCompactAvatarSize(data.inlineAvatarSize, 'large'));
    }
    if (data.stageAvatarSize !== undefined) {
      updates.push('stage_avatar_size = ?');
      values.push(normalizeCompactAvatarSize(data.stageAvatarSize, 'medium'));
    }
    if (data.avatarScrollSync !== undefined) {
      updates.push('avatar_scroll_sync = ?');
      values.push(data.avatarScrollSync ? 1 : 0);
    }
    if (data.customModels !== undefined) {
      updates.push('custom_models = ?');
      values.push(JSON.stringify(data.customModels));
    }
    if (data.currentModelConfig !== undefined) {
      updates.push('current_model_config = ?');
      values.push(data.currentModelConfig === null ? null : JSON.stringify(data.currentModelConfig));
    }
    if (data.activeFileTurns !== undefined) {
      updates.push('active_file_turns = ?');
      values.push(data.activeFileTurns);
    }
    if (data.activeMediaTurns !== undefined) {
      updates.push('active_media_turns = ?');
      values.push(data.activeMediaTurns);
    }
    if (data.catalogProviders !== undefined) {
      updates.push('catalog_providers = ?');
      values.push(data.catalogProviders == null ? null : JSON.stringify(data.catalogProviders));
    }
    if (data.defaultPresetId !== undefined) {
      updates.push('default_preset_id = ?');
      values.push(data.defaultPresetId || null);
    }
    if (data.auxModel !== undefined) {
      updates.push('aux_model = ?');
      values.push(data.auxModel == null ? null : JSON.stringify(data.auxModel));
    }
    if (data.autoTitle !== undefined) {
      updates.push('auto_title = ?');
      values.push(data.autoTitle ? 1 : 0);
    }
    if (data.auxExpressions !== undefined) {
      updates.push('aux_expressions = ?');
      values.push(data.auxExpressions ? 1 : 0);
    }
    if (data.imageModel !== undefined) {
      updates.push('image_model = ?');
      values.push(data.imageModel == null ? null : JSON.stringify(data.imageModel));
    }
    if (data.uiLanguage !== undefined) {
      updates.push('ui_language = ?');
      values.push(data.uiLanguage || null);
    }
    if (data.modelPricing !== undefined) {
      updates.push('model_pricing = ?');
      values.push(JSON.stringify(data.modelPricing || {}));
    }
    if (data.memoryWriteMode !== undefined) {
      updates.push('memory_write_mode = ?');
      values.push(normalizeMemoryWriteMode(data.memoryWriteMode, 'hybrid'));
    }
    if (data.memoryAutoTidy !== undefined) {
      updates.push('memory_auto_tidy = ?');
      values.push(data.memoryAutoTidy ? 1 : 0);
    }

    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(timestamp);
      values.push(userId);

      db.prepare(`UPDATE settings SET ${updates.join(', ')} WHERE user_id = ?`).run(...values);
    }
  } else {
    const id = generateId();
    const initialMode = data.avatarMode !== undefined
      ? normalizeAvatarMode(data.avatarMode, data.showAvatar)
      : (data.showAvatar === false ? 'off' : 'stage');
    const initialShow = initialMode === 'off' ? 0 : 1;
    const initialInlineSize = normalizeCompactAvatarSize(data.inlineAvatarSize, 'large');
    const initialStageSize = normalizeCompactAvatarSize(data.stageAvatarSize, 'medium');
    const initialScrollSync = data.avatarScrollSync === false ? 0 : 1;
    db.prepare(`
      INSERT INTO settings (id, user_id, avatar_size, avatar_position, show_avatar, avatar_mode, inline_avatar_size, stage_avatar_size, avatar_scroll_sync, custom_models, current_model_config, active_file_turns, active_media_turns, catalog_providers, default_preset_id, aux_model, auto_title, aux_expressions, image_model, ui_language, model_pricing, memory_write_mode, memory_auto_tidy, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      userId,
      data.avatarSize || 'medium',
      data.avatarPosition || 'top-right',
      initialShow,
      initialMode,
      initialInlineSize,
      initialStageSize,
      initialScrollSync,
      JSON.stringify(data.customModels || {}),
      data.currentModelConfig ? JSON.stringify(data.currentModelConfig) : null,
      data.activeFileTurns !== undefined ? data.activeFileTurns : 2,
      data.activeMediaTurns !== undefined ? data.activeMediaTurns : 2,
      data.catalogProviders == null ? null : JSON.stringify(data.catalogProviders),
      data.defaultPresetId || null,
      data.auxModel == null ? null : JSON.stringify(data.auxModel),
      data.autoTitle === false ? 0 : 1,
      data.auxExpressions === true ? 1 : 0,
      data.imageModel == null ? null : JSON.stringify(data.imageModel),
      data.uiLanguage || null,
      JSON.stringify(data.modelPricing || {}),
      normalizeMemoryWriteMode(data.memoryWriteMode, 'hybrid'),
      data.memoryAutoTidy === true ? 1 : 0,
      timestamp,
      timestamp
    );
  }

  return getSettingsByUser(userId);
}

// =============================================================================
// User profile (UP-01, docs/design/PROFILE_DESIGN.md tier 1)
// =============================================================================

/**
 * Get the user's profile, or an empty one if they have never written it.
 *
 * Always returns a usable profile rather than null — every caller wants "what
 * do we know about this user", and "nothing" is a perfectly good answer to
 * that. It saves the prompt assembly (UP-03) from a null check on the hot path.
 *
 * The stored JSON goes through the TOLERANT normalizer, so a row that is
 * malformed — hand-edited, or written by a future version — degrades to a
 * sane profile instead of throwing inside a chat request.
 *
 * @param {string} userId - The user's UUID
 * @returns {{preferredName: string, sections: Array, updatedAt: number|null}}
 */
function getUserProfile(userId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM user_profile WHERE user_id = ?').get(userId);
  if (!row) return { ...normalizeProfile(null), avatarFilename: '', updatedAt: null };

  let parsedSections = null;
  try {
    parsedSections = JSON.parse(row.sections);
  } catch {
    parsedSections = null;
  }
  let parsedDetails = null;
  try {
    parsedDetails = row.details ? JSON.parse(row.details) : null;
  } catch {
    parsedDetails = null;
  }
  let parsedLocalizedNames = null;
  try {
    parsedLocalizedNames = row.localized_names ? JSON.parse(row.localized_names) : null;
  } catch {
    parsedLocalizedNames = null;
  }
  let parsedLocalizedFullNames = null;
  try {
    parsedLocalizedFullNames = row.localized_full_names ? JSON.parse(row.localized_full_names) : null;
  } catch {
    parsedLocalizedFullNames = null;
  }
  const profile = normalizeProfile({
    preferredName: row.preferred_name,
    localizedNames: parsedLocalizedNames,
    localizedFullNames: parsedLocalizedFullNames,
    details: parsedDetails,
    sections: parsedSections,
  });
  return {
    ...profile,
    avatarFilename: row.avatar_filename || '',
    updatedAt: row.updated_at,
  };
}

/**
 * Create or replace the user's profile.
 *
 * A full REPLACE, not a merge: the profile is edited as one document (sections
 * get reordered, renamed and deleted), so a field-by-field patch could not
 * express "I deleted the third section" without a separate delete call. The
 * caller is expected to send the whole profile — which is what the editor has
 * in hand anyway.
 *
 * Takes an ALREADY-VALIDATED profile (see utils/userProfile.validateProfile);
 * this function does not re-check it, in the same way upsertSettings trusts its
 * route.
 *
 * @param {string} userId - The user's UUID
 * @param {{preferredName: string, details?: Object, sections: Array}} profile - validated profile
 * @returns {Object} The stored profile, read back
 */
function upsertUserProfile(userId, profile) {
  const db = getDb();
  const timestamp = now();
  const sections = JSON.stringify(profile.sections || []);
  const details = JSON.stringify(profile.details || {});
  const localizedNames = JSON.stringify(normalizeLocalizedNames(profile.localizedNames));
  const localizedFullNames = JSON.stringify(
    normalizeLocalizedNames(profile.localizedFullNames, MAX_LOCALIZED_FULL_NAME_CHARS)
  );
  const preferredName = profile.preferredName || '';

  const existing = db.prepare('SELECT id FROM user_profile WHERE user_id = ?').get(userId);
  if (existing) {
    db.prepare(
      'UPDATE user_profile SET preferred_name = ?, localized_names = ?, localized_full_names = ?, details = ?, sections = ?, updated_at = ? WHERE user_id = ?'
    ).run(preferredName, localizedNames, localizedFullNames, details, sections, timestamp, userId);
  } else {
    db.prepare(
      `INSERT INTO user_profile (id, user_id, preferred_name, localized_names, localized_full_names, details, sections, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'user', ?, ?)`
    ).run(generateId(), userId, preferredName, localizedNames, localizedFullNames, details, sections, timestamp, timestamp);
  }

  return getUserProfile(userId);
}

/**
 * Update (or clear) the user's uploaded profile picture filename, creating a
 * default user_profile row if none exists yet.
 * @param {string} userId
 * @param {string} filename
 * @returns {Object}
 */
function setUserProfileAvatar(userId, filename) {
  const db = getDb();
  const timestamp = now();
  const cleanName = typeof filename === 'string' ? filename : '';
  const existing = db.prepare('SELECT id FROM user_profile WHERE user_id = ?').get(userId);
  if (existing) {
    db.prepare('UPDATE user_profile SET avatar_filename = ?, updated_at = ? WHERE user_id = ?')
      .run(cleanName, timestamp, userId);
  } else {
    db.prepare(
      `INSERT INTO user_profile (id, user_id, preferred_name, localized_names, localized_full_names, details, sections, avatar_filename, source, created_at, updated_at)
       VALUES (?, ?, '', '{}', '{}', '{}', '[]', ?, 'user', ?, ?)`
    ).run(generateId(), userId, cleanName, timestamp, timestamp);
  }
  return getUserProfile(userId);
}

/**
 * Maintenance-only projection returning every non-empty user profile avatar
 * filename across all users so the orphan sweep preserves them.
 * @returns {string[]}
 */
function getAllUserProfileAvatarRefs() {
  const db = getDb();
  const rows = db.prepare("SELECT avatar_filename FROM user_profile WHERE avatar_filename IS NOT NULL AND avatar_filename != ''").all();
  return rows.map((r) => r.avatar_filename);
}

/** The stored aux model, or null if absent/unparseable/the wrong shape. */
function parseAuxModel(raw) {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v.provider !== 'string' || typeof v.model !== 'string') return null;
    return { provider: v.provider, model: v.model };
  } catch {
    return null;
  }
}

function parseModelPricing(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Degrade gracefully on malformed JSON rather than failing every settings read.
  }
  return {};
}

/**
 * Parse JSON fields in a settings record and convert to camelCase
 */
function parseSettingsJson(settings) {
  const avatarMode = normalizeAvatarMode(settings.avatar_mode, settings.show_avatar);
  return {
    id: settings.id,
    userId: settings.user_id,
    avatarSize: settings.avatar_size,
    avatarPosition: settings.avatar_position,
    showAvatar: avatarMode !== 'off',
    avatarMode,
    inlineAvatarSize: normalizeCompactAvatarSize(settings.inline_avatar_size, 'large'),
    stageAvatarSize: normalizeCompactAvatarSize(settings.stage_avatar_size, 'medium'),
    avatarScrollSync: settings.avatar_scroll_sync == null ? true : Boolean(settings.avatar_scroll_sync),
    customModels: JSON.parse(settings.custom_models || '{}'),
    currentModelConfig: settings.current_model_config ? JSON.parse(settings.current_model_config) : null,
    // FC-03b: turns a file stays live in context after a change. NULL (pre-migration
    // rows) reads as the default of 2.
    activeFileTurns: settings.active_file_turns == null ? 2 : settings.active_file_turns,
    activeMediaTurns: settings.active_media_turns == null ? 2 : settings.active_media_turns,
    // Models catalog "daily drivers" filter: a JSON array of provider ids, or
    // NULL (pre-migration rows and un-curated users) which reads as "All".
    catalogProviders: settings.catalog_providers == null ? null : JSON.parse(settings.catalog_providers),
    // AP-01: the user's default prompt preset. NULL (pre-migration rows and
    // anyone who never made one) reads as the built-in prompt layer.
    defaultPresetId: settings.default_preset_id == null ? null : settings.default_preset_id,
    // AX-01: {provider, model} for delegated background work, or NULL. Parsed
    // defensively — a hand-edited row must degrade to "no aux model" rather
    // than throw on every settings read the user makes.
    auxModel: parseAuxModel(settings.aux_model),
    imageModel: parseAuxModel(settings.image_model),
    // AX-02: on unless explicitly turned off. NULL (pre-migration rows) reads as
    // ON, so the feature reaches existing users without them opting in.
    autoTitle: settings.auto_title == null ? true : Boolean(settings.auto_title),
    auxExpressions: Boolean(settings.aux_expressions),
    uiLanguage: settings.ui_language == null ? null : settings.ui_language,
    modelPricing: parseModelPricing(settings.model_pricing),
    memoryWriteMode: normalizeMemoryWriteMode(settings.memory_write_mode, 'hybrid'),
    memoryAutoTidy: Boolean(settings.memory_auto_tidy),
    createdAt: settings.created_at,
    updatedAt: settings.updated_at,
  };
}

/**
 * Read the last auto-tidy check timestamp (ms) for a scope key (`persona:<id>`, `workspace:<id>`, `project:<id>`).
 * @param {string} userId
 * @param {string} scopeKey
 * @returns {number}
 */
function getMemoryTidyCursor(userId, scopeKey) {
  if (!userId || !scopeKey) return 0;
  const db = getDb();
  const row = db.prepare('SELECT memory_tidy_state FROM settings WHERE user_id = ?').get(userId);
  if (!row || typeof row.memory_tidy_state !== 'string' || !row.memory_tidy_state) return 0;
  try {
    const parsed = JSON.parse(row.memory_tidy_state);
    const ts = Number(parsed?.[scopeKey]);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

/**
 * Record the last auto-tidy check timestamp (ms) for a scope key, bounding map size to 200 entries.
 * @param {string} userId
 * @param {string} scopeKey
 * @param {number} [timestampMs]
 */
function setMemoryTidyCursor(userId, scopeKey, timestampMs = now()) {
  if (!userId || !scopeKey) return;
  const db = getDb();
  const existing = db.prepare('SELECT id, memory_tidy_state FROM settings WHERE user_id = ?').get(userId);
  let stateMap = {};
  if (existing && typeof existing.memory_tidy_state === 'string' && existing.memory_tidy_state) {
    try {
      const parsed = JSON.parse(existing.memory_tidy_state);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stateMap = parsed;
    } catch {
      stateMap = {};
    }
  }
  stateMap[scopeKey] = Number(timestampMs) || now();
  const entries = Object.entries(stateMap)
    .filter(([, v]) => Number.isFinite(Number(v)))
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 200);
  const serialized = JSON.stringify(Object.fromEntries(entries));
  if (existing) {
    db.prepare('UPDATE settings SET memory_tidy_state = ? WHERE user_id = ?').run(serialized, userId);
  } else {
    upsertSettings(userId, {});
    db.prepare('UPDATE settings SET memory_tidy_state = ? WHERE user_id = ?').run(serialized, userId);
  }
}

// =============================================================================
// PROMPT PRESETS (AP-01 — docs/design/ADVANCED_PROMPTS_PLAN.md)
// =============================================================================

/** Shape a prompt_presets row for the API / the composer. */
function formatPreset(row) {
  if (!row) return undefined;
  let blocks = {};
  try {
    blocks = JSON.parse(row.blocks || '{}');
  } catch {
    // A preset whose JSON is unreadable degrades to the built-in layer rather
    // than breaking every chat that points at it (normalizeBlocks fills it in).
    blocks = {};
  }
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    blocks,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * A user's prompt presets, newest first.
 * @param {string} userId
 * @returns {Object[]}
 */
function listPromptPresets(userId) {
  const db = getDb();
  return db
    .prepare('SELECT * FROM prompt_presets WHERE user_id = ? ORDER BY updated_at DESC')
    .all(userId)
    .map(formatPreset);
}

/**
 * One preset, scoped to its owner.
 * @param {string} presetId
 * @param {string} userId
 * @returns {Object|undefined}
 */
function getPromptPreset(presetId, userId) {
  if (!presetId) return undefined;
  const db = getDb();
  return formatPreset(
    db.prepare('SELECT * FROM prompt_presets WHERE id = ? AND user_id = ?').get(presetId, userId)
  );
}

/**
 * Create a preset.
 * @param {string} userId
 * @param {{name: string, blocks?: Object}} data
 * @returns {Object} the created preset
 */
function createPromptPreset(userId, { name, blocks }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();
  db.prepare(`
    INSERT INTO prompt_presets (id, user_id, name, blocks, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, userId, name, JSON.stringify(blocks || {}), timestamp, timestamp);
  return getPromptPreset(id, userId);
}

/**
 * Update a preset's name and/or blocks.
 * @param {string} presetId
 * @param {string} userId
 * @param {{name?: string, blocks?: Object}} data
 * @returns {Object|undefined} the updated preset, or undefined if not found
 */
function updatePromptPreset(presetId, userId, data) {
  const db = getDb();
  const existing = getPromptPreset(presetId, userId);
  if (!existing) return undefined;

  const updates = [];
  const values = [];
  if (data.name !== undefined) {
    updates.push('name = ?');
    values.push(data.name);
  }
  if (data.blocks !== undefined) {
    updates.push('blocks = ?');
    values.push(JSON.stringify(data.blocks || {}));
  }
  if (updates.length === 0) return existing;

  updates.push('updated_at = ?');
  values.push(now(), presetId, userId);
  db.prepare(`UPDATE prompt_presets SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);
  return getPromptPreset(presetId, userId);
}

/**
 * Delete a preset and drop every pointer at it, so nothing is left aiming at an
 * id that no longer resolves — the conversations and the user default fall back
 * to the next level down (ultimately the built-in layer).
 *
 * @param {string} presetId
 * @param {string} userId
 * @returns {boolean} whether a preset was deleted
 */
function deletePromptPreset(presetId, userId) {
  const db = getDb();
  const result = db
    .prepare('DELETE FROM prompt_presets WHERE id = ? AND user_id = ?')
    .run(presetId, userId);
  if (result.changes === 0) return false;

  db.prepare('UPDATE conversations SET preset_id = NULL WHERE preset_id = ? AND user_id = ?')
    .run(presetId, userId);
  db.prepare('UPDATE settings SET default_preset_id = NULL WHERE default_preset_id = ? AND user_id = ?')
    .run(presetId, userId);
  return true;
}

// =============================================================================
// API KEYS
// =============================================================================

/**
 * Get an encrypted API key for a user and provider
 * @param {string} userId - The user's UUID
 * @param {string} provider - The provider name ('anthropic', 'google', 'openai')
 * @returns {Object|undefined} The API key record or undefined
 */
function getApiKey(userId, provider) {
  const db = getDb();
  return db.prepare('SELECT * FROM api_keys WHERE user_id = ? AND provider = ?').get(userId, provider);
}

/**
 * Upsert an encrypted API key
 * @param {string} userId - The user's UUID
 * @param {string} provider - The provider name
 * @param {string} encryptedKey - The encrypted API key
 * @returns {Object} The API key record
 */
function upsertApiKey(userId, provider, encryptedKey) {
  const db = getDb();
  const timestamp = now();

  const existing = getApiKey(userId, provider);

  if (existing) {
    db.prepare(`
      UPDATE api_keys SET encrypted_key = ?, updated_at = ? WHERE user_id = ? AND provider = ?
    `).run(encryptedKey, timestamp, userId, provider);
  } else {
    const id = generateId();
    db.prepare(`
      INSERT INTO api_keys (id, user_id, provider, encrypted_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, userId, provider, encryptedKey, timestamp, timestamp);
  }

  return getApiKey(userId, provider);
}

/**
 * Delete an API key
 * @param {string} userId - The user's UUID
 * @param {string} provider - The provider name
 * @returns {boolean} True if deleted, false if not found
 */
function deleteApiKey(userId, provider) {
  const db = getDb();
  const result = db.prepare('DELETE FROM api_keys WHERE user_id = ? AND provider = ?').run(userId, provider);
  return result.changes > 0;
}

/**
 * Get all providers that have keys stored for a user
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of { provider, hasKey: true, updatedAt }
 */
function getApiKeyProviders(userId) {
  const db = getDb();
  const keys = db.prepare('SELECT provider, updated_at FROM api_keys WHERE user_id = ?').all(userId);
  return keys.map(k => ({
    provider: k.provider,
    hasKey: true,
    updatedAt: k.updated_at,
  }));
}

// =============================================================================
// WORKSPACES
// =============================================================================
//
// A workspace is the outer container in the hierarchy (workspace ⊃ project ⊃
// chat). It carries shared instructions + reference files and owns the projects
// nested under it.

/**
 * Create a new workspace.
 * @param {string} userId - The user's UUID
 * @param {Object} data - Workspace data
 * @param {string} data.name - Workspace name
 * @param {string} [data.instructions] - Shared workspace instructions
 * @param {string} [data.driveFolderId] - Drive folder id backing this workspace
 * @returns {Object} The created workspace record
 */
function createWorkspace(userId, { name, instructions, driveFolderId, isLocked = false }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO workspaces (id, user_id, name, instructions, drive_folder_id, is_locked, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, name || 'New Workspace', instructions || '', driveFolderId || '', isLocked ? 1 : 0, timestamp, timestamp);

  return getWorkspaceById(id, userId);
}

/**
 * List a user's workspaces, each with its project + file counts.
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of workspace records (with project_count, file_count)
 */
function listWorkspacesByUser(userId) {
  const db = getDb();
  return db.prepare(`
    SELECT w.*,
           (SELECT COUNT(*) FROM projects p WHERE p.workspace_id = w.id) as project_count,
           (SELECT COUNT(*) FROM workspace_files f WHERE f.workspace_id = w.id) as file_count,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.workspace_id = w.id AND mt.project_id IS NULL) as note_count
    FROM workspaces w
    WHERE w.user_id = ?
    ORDER BY w.updated_at DESC
  `).all(userId);
}

/**
 * Get a single workspace by ID (only if owned by the user).
 * @param {string} workspaceId - The workspace's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The workspace record or undefined
 */
function getWorkspaceById(workspaceId, userId) {
  const db = getDb();
  return db.prepare(`
    SELECT w.*,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.workspace_id = w.id AND mt.project_id IS NULL) as note_count
    FROM workspaces w
    WHERE w.id = ? AND w.user_id = ?
  `).get(workspaceId, userId);
}

/**
 * Update a workspace.
 * @param {string} workspaceId - The workspace's UUID
 * @param {string} userId - The user's UUID
 * @param {Object} data - Fields to update (name, instructions, driveFolderId)
 * @returns {Object|undefined} The updated workspace or undefined if not found
 */
function updateWorkspace(workspaceId, userId, data) {
  const db = getDb();
  const existing = getWorkspaceById(workspaceId, userId);
  if (!existing) return undefined;

  const timestamp = now();
  const updates = [];
  const values = [];

  if (data.name !== undefined) {
    updates.push('name = ?');
    values.push(data.name);
  }
  if (data.instructions !== undefined) {
    updates.push('instructions = ?');
    values.push(data.instructions);
  }
  if (data.driveFolderId !== undefined) {
    updates.push('drive_folder_id = ?');
    values.push(data.driveFolderId);
  }
  if (data.isLocked !== undefined) {
    updates.push('is_locked = ?');
    values.push(data.isLocked ? 1 : 0);
  }

  if (updates.length === 0) {
    return existing;
  }

  updates.push('updated_at = ?');
  values.push(timestamp);
  values.push(workspaceId);
  values.push(userId);

  db.prepare(`
    UPDATE workspaces SET ${updates.join(', ')} WHERE id = ? AND user_id = ?
  `).run(...values);

  if (data.isLocked !== undefined) {
    revokeContainerGrantAcrossUserConversations(userId, 'workspace', workspaceId);
  }

  return getWorkspaceById(workspaceId, userId);
}

/**
 * Delete a workspace. Its projects (and their files, via FK cascade) are
 * deleted; any chats that lived in this workspace or its projects become
 * unfiled (workspace_id + project_id cleared) rather than being destroyed.
 * Trashing the backing Drive folders is the route's responsibility.
 * @param {string} workspaceId - The workspace's UUID
 * @param {string} userId - The user's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteWorkspace(workspaceId, userId) {
  const db = getDb();
  const existing = getWorkspaceById(workspaceId, userId);
  if (!existing) return false;

  const tx = db.transaction(() => {
    // Detach chats first so they survive as unfiled.
    db.prepare(`
      UPDATE conversations SET project_id = NULL, workspace_id = NULL, updated_at = ?
      WHERE user_id = ? AND workspace_id = ?
    `).run(now(), userId, workspaceId);

    db.prepare(`
      DELETE FROM memory_revisions
      WHERE user_id = ? AND topic_id IN (
        SELECT id FROM memory_topics
        WHERE user_id = ? AND (
          workspace_id = ?
          OR project_id IN (SELECT id FROM projects WHERE user_id = ? AND workspace_id = ?)
        )
      )
    `).run(userId, userId, workspaceId, userId, workspaceId);

    db.prepare('DELETE FROM projects WHERE user_id = ? AND workspace_id = ?').run(userId, workspaceId);
    db.prepare('DELETE FROM workspaces WHERE id = ? AND user_id = ?').run(workspaceId, userId);
  });
  tx();

  return true;
}

// =============================================================================
// PROJECTS
// =============================================================================

/**
 * Create a new project nested under a workspace.
 * @param {string} userId - The user's UUID
 * @param {Object} data - Project data
 * @param {string} data.workspaceId - The owning workspace's UUID (required)
 * @param {string} data.name - Project name
 * @param {string} [data.instructions] - Project instructions
 * @param {string} [data.driveFolderId] - Drive folder id backing this project
 * @returns {Object} The created project record
 */
function createProject(userId, { workspaceId, name, instructions, driveFolderId, isLocked = false }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  const stmt = db.prepare(`
    INSERT INTO projects (id, user_id, workspace_id, name, instructions, drive_folder_id, is_locked, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(id, userId, workspaceId || null, name || 'New Project', instructions || '', driveFolderId || '', isLocked ? 1 : 0, timestamp, timestamp);

  return getProjectById(id, userId);
}

/**
 * List the projects nested under a workspace (user-scoped), each with file count.
 * @param {string} workspaceId - The workspace's UUID
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of project records (with file_count)
 */
function listProjectsByWorkspace(workspaceId, userId) {
  const db = getDb();
  return db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) as file_count,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.project_id = p.id) as note_count
    FROM projects p
    WHERE p.workspace_id = ? AND p.user_id = ?
    ORDER BY p.updated_at DESC
  `).all(workspaceId, userId);
}

/**
 * Get all projects for a user
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of project records (with file counts)
 */
function listProjectsByUser(userId) {
  const db = getDb();
  return db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) as file_count,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.project_id = p.id) as note_count
    FROM projects p
    WHERE p.user_id = ?
    ORDER BY p.updated_at DESC
  `).all(userId);
}

/**
 * Get a single project by ID (only if owned by the user)
 * @param {string} projectId - The project's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined} The project record or undefined
 */
function getProjectById(projectId, userId) {
  const db = getDb();
  return db.prepare(`
    SELECT p.*,
           (SELECT COUNT(*) FROM memory_topics mt WHERE mt.project_id = p.id) as note_count
    FROM projects p
    WHERE p.id = ? AND p.user_id = ?
  `).get(projectId, userId);
}

/**
 * Update a project
 * @param {string} projectId - The project's UUID
 * @param {string} userId - The user's UUID
 * @param {Object} data - Fields to update (name, instructions, driveFolderId, workspaceId)
 * @returns {Object|undefined} The updated project or undefined if not found
 */
function updateProject(projectId, userId, data) {
  const db = getDb();
  const existing = getProjectById(projectId, userId);
  if (!existing) return undefined;

  const timestamp = now();
  const updates = [];
  const values = [];

  if (data.name !== undefined) {
    updates.push('name = ?');
    values.push(data.name);
  }
  if (data.workspaceId !== undefined) {
    updates.push('workspace_id = ?');
    values.push(data.workspaceId);
  }
  if (data.instructions !== undefined) {
    updates.push('instructions = ?');
    values.push(data.instructions);
  }
  if (data.driveFolderId !== undefined) {
    updates.push('drive_folder_id = ?');
    values.push(data.driveFolderId);
  }
  if (data.isLocked !== undefined) {
    updates.push('is_locked = ?');
    values.push(data.isLocked ? 1 : 0);
  }

  if (updates.length === 0) {
    return existing;
  }

  updates.push('updated_at = ?');
  values.push(timestamp);
  values.push(projectId);
  values.push(userId);

  db.prepare(`
    UPDATE projects SET ${updates.join(', ')} WHERE id = ? AND user_id = ?
  `).run(...values);

  if (data.isLocked !== undefined) {
    revokeContainerGrantAcrossUserConversations(userId, 'project', projectId);
  }

  return getProjectById(projectId, userId);
}

/**
 * Delete a project and its file metadata (project_files cascade via FK).
 * Trashing the backing Drive folder is the route's responsibility.
 * @param {string} projectId - The project's UUID
 * @param {string} userId - The user's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteProject(projectId, userId) {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(
      'DELETE FROM memory_revisions WHERE user_id = ? AND topic_id IN (SELECT id FROM memory_topics WHERE user_id = ? AND project_id = ?)'
    ).run(userId, userId, projectId);
    db.prepare(
      'UPDATE conversations SET project_id = NULL WHERE user_id = ? AND project_id = ?'
    ).run(userId, projectId);
    return db.prepare('DELETE FROM projects WHERE id = ? AND user_id = ?').run(projectId, userId);
  });
  return tx().changes > 0;
}

// =============================================================================
// PROJECT FILES
// =============================================================================
//
// File functions are scoped by projectId. Callers MUST first verify the project
// belongs to the user (via getProjectById(projectId, userId)) before using these.

/**
 * Record a project file's metadata (the bytes live on Drive).
 * @param {string} projectId - The project's UUID
 * @param {Object} data - File metadata
 * @param {string} data.filename - Original filename
 * @param {string} [data.mimeType] - MIME type
 * @param {number} [data.sizeBytes] - File size in bytes
 * @param {string} [data.driveFileId] - Drive file id
 * @returns {Object} The created project_files record
 */
function addProjectFile(projectId, { filename, mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO project_files (id, project_id, filename, mime_type, size_bytes, drive_file_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, projectId, filename, mimeType || '', sizeBytes || 0, driveFileId || '', timestamp);

  return db.prepare('SELECT * FROM project_files WHERE id = ?').get(id);
}

/**
 * List a project's files (metadata only, from SQLite — no Drive calls).
 * @param {string} projectId - The project's UUID
 * @returns {Array} Array of project_files records
 */
function listProjectFiles(projectId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM project_files WHERE project_id = ? ORDER BY created_at ASC
  `).all(projectId);
}

/**
 * Get a single project file (scoped to its project).
 * @param {string} fileId - The file's UUID
 * @param {string} projectId - The project's UUID
 * @returns {Object|undefined} The project_files record or undefined
 */
function getProjectFile(fileId, projectId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM project_files WHERE id = ? AND project_id = ?
  `).get(fileId, projectId);
}

/**
 * Delete a project file's metadata row (scoped to its project).
 * Removing the file from Drive is the route's responsibility.
 * @param {string} fileId - The file's UUID
 * @param {string} projectId - The project's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteProjectFile(fileId, projectId) {
  const db = getDb();
  const result = db.prepare('DELETE FROM project_files WHERE id = ? AND project_id = ?').run(fileId, projectId);
  // Take any per-chat context overrides (CT-01) with it — only once we know the
  // delete actually matched, so a mis-scoped call can't prune another
  // container's state. Pruned here rather than at the call sites so it is
  // impossible to forget.
  if (result.changes > 0) deleteContextOverridesForFile('project', fileId);
  return result.changes > 0;
}

// =============================================================================
// WORKSPACE FILES
// =============================================================================
//
// Scoped by workspaceId. Callers MUST first verify the workspace belongs to the
// user (via getWorkspaceById(workspaceId, userId)) before using these. Mirrors
// the PROJECT FILES functions above.

/**
 * Record a workspace file's metadata (the bytes live on Drive).
 * @param {string} workspaceId - The workspace's UUID
 * @param {Object} data - File metadata
 * @param {string} data.filename - Original filename
 * @param {string} [data.mimeType] - MIME type
 * @param {number} [data.sizeBytes] - File size in bytes
 * @param {string} [data.driveFileId] - Drive file id
 * @returns {Object} The created workspace_files record
 */
function addWorkspaceFile(workspaceId, { filename, mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO workspace_files (id, workspace_id, filename, mime_type, size_bytes, drive_file_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, filename, mimeType || '', sizeBytes || 0, driveFileId || '', timestamp);

  return db.prepare('SELECT * FROM workspace_files WHERE id = ?').get(id);
}

/**
 * List a workspace's files (metadata only, from SQLite — no Drive calls).
 * @param {string} workspaceId - The workspace's UUID
 * @returns {Array} Array of workspace_files records
 */
function listWorkspaceFiles(workspaceId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM workspace_files WHERE workspace_id = ? ORDER BY created_at ASC
  `).all(workspaceId);
}

/**
 * Get a single workspace file (scoped to its workspace).
 * @param {string} fileId - The file's UUID
 * @param {string} workspaceId - The workspace's UUID
 * @returns {Object|undefined} The workspace_files record or undefined
 */
function getWorkspaceFile(fileId, workspaceId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM workspace_files WHERE id = ? AND workspace_id = ?
  `).get(fileId, workspaceId);
}

/**
 * Delete a workspace file's metadata row (scoped to its workspace).
 * Removing the file from Drive is the route's responsibility.
 * @param {string} fileId - The file's UUID
 * @param {string} workspaceId - The workspace's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteWorkspaceFile(fileId, workspaceId) {
  const db = getDb();
  const result = db.prepare('DELETE FROM workspace_files WHERE id = ? AND workspace_id = ?').run(fileId, workspaceId);
  // See deleteProjectFile — prune the file's per-chat overrides (CT-01).
  if (result.changes > 0) deleteContextOverridesForFile('workspace', fileId);
  return result.changes > 0;
}

// =============================================================================
// FILE OVERWRITE HELPERS (Track A, P2-03)
// =============================================================================
//
// create_file OVERWRITES an existing file with the same name in its scope
// (decision 6 in docs/design/PHASE2_TASKS.md): the row keeps its id (so previously
// shared download links keep working, now serving the new content) and points
// at the replacement Drive file.

/**
 * Find a project file by exact filename (scoped to its project).
 * @param {string} projectId
 * @param {string} filename
 * @returns {Object|undefined}
 */
function getProjectFileByName(projectId, filename) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM project_files WHERE project_id = ? AND filename = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(projectId, filename);
}

/**
 * Find a workspace file by exact filename (scoped to its workspace).
 * @param {string} workspaceId
 * @param {string} filename
 * @returns {Object|undefined}
 */
function getWorkspaceFileByName(workspaceId, filename) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM workspace_files WHERE workspace_id = ? AND filename = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(workspaceId, filename);
}

/**
 * Repoint a project file row at replacement content (overwrite semantics).
 * Scoped by projectId so the UPDATE can't touch another container's row.
 * @param {string} fileId
 * @param {string} projectId
 * @param {{mimeType?: string, sizeBytes?: number, driveFileId: string}} data
 * @returns {Object|undefined} The updated row, or undefined if not in scope
 */
function updateProjectFileContent(fileId, projectId, { mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const res = db.prepare(`
    UPDATE project_files SET mime_type = ?, size_bytes = ?, drive_file_id = ?
    WHERE id = ? AND project_id = ?
  `).run(mimeType || '', sizeBytes || 0, driveFileId || '', fileId, projectId);
  if (res.changes === 0) return undefined;
  return db.prepare('SELECT * FROM project_files WHERE id = ?').get(fileId);
}

/**
 * Repoint a workspace file row at replacement content (overwrite semantics).
 * Scoped by workspaceId so the UPDATE can't touch another container's row.
 * @param {string} fileId
 * @param {string} workspaceId
 * @param {{mimeType?: string, sizeBytes?: number, driveFileId: string}} data
 * @returns {Object|undefined} The updated row, or undefined if not in scope
 */
function updateWorkspaceFileContent(fileId, workspaceId, { mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const res = db.prepare(`
    UPDATE workspace_files SET mime_type = ?, size_bytes = ?, drive_file_id = ?
    WHERE id = ? AND workspace_id = ?
  `).run(mimeType || '', sizeBytes || 0, driveFileId || '', fileId, workspaceId);
  if (res.changes === 0) return undefined;
  return db.prepare('SELECT * FROM workspace_files WHERE id = ?').get(fileId);
}

// =============================================================================
// USER FILES (Track A, P2-03)
// =============================================================================
//
// Tool-created files from UNFILED chats, stored in the user's
// Tessera/Downloads/ Drive folder. Scoped directly by user_id — unlike
// project/workspace files there is no container to pre-verify, so every
// function here takes the userId itself.

/**
 * Record a user (Downloads) file's metadata (the bytes live on Drive).
 * @param {string} userId - The user's UUID
 * @param {{filename: string, mimeType?: string, sizeBytes?: number, driveFileId?: string}} data
 * @returns {Object} The created user_files record
 */
function addUserFile(userId, { filename, mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO user_files (id, user_id, filename, mime_type, size_bytes, drive_file_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, filename, mimeType || '', sizeBytes || 0, driveFileId || '', timestamp);

  return db.prepare('SELECT * FROM user_files WHERE id = ?').get(id);
}

/**
 * List a user's Downloads files (metadata only, from SQLite — no Drive calls).
 * @param {string} userId - The user's UUID
 * @returns {Array} Array of user_files records
 */
function listUserFiles(userId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM user_files WHERE user_id = ? ORDER BY created_at ASC
  `).all(userId);
}

/**
 * Get a single user file (user-scoped).
 * @param {string} fileId - The file's UUID
 * @param {string} userId - The user's UUID
 * @returns {Object|undefined}
 */
function getUserFile(fileId, userId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM user_files WHERE id = ? AND user_id = ?
  `).get(fileId, userId);
}

/**
 * Find a user file by exact filename (user-scoped).
 * @param {string} userId
 * @param {string} filename
 * @returns {Object|undefined}
 */
function getUserFileByName(userId, filename) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM user_files WHERE user_id = ? AND filename = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(userId, filename);
}

/**
 * Repoint a user file row at replacement content (overwrite semantics).
 * Scoped by userId so the UPDATE can't touch another user's row.
 * @param {string} fileId
 * @param {string} userId
 * @param {{mimeType?: string, sizeBytes?: number, driveFileId: string}} data
 * @returns {Object|undefined} The updated row, or undefined if not in scope
 */
function updateUserFileContent(fileId, userId, { mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const res = db.prepare(`
    UPDATE user_files SET mime_type = ?, size_bytes = ?, drive_file_id = ?
    WHERE id = ? AND user_id = ?
  `).run(mimeType || '', sizeBytes || 0, driveFileId || '', fileId, userId);
  if (res.changes === 0) return undefined;
  return db.prepare('SELECT * FROM user_files WHERE id = ?').get(fileId);
}

/**
 * Delete a user file's metadata row (user-scoped).
 * Removing the file from Drive is the caller's responsibility.
 * @param {string} fileId - The file's UUID
 * @param {string} userId - The user's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteUserFile(fileId, userId) {
  const db = getDb();
  const result = db.prepare('DELETE FROM user_files WHERE id = ? AND user_id = ?').run(fileId, userId);
  return result.changes > 0;
}

// =============================================================================
// CONVERSATION FILES (File Collaboration, FC-01)
// =============================================================================
//
// Tool-created files scoped to the CHAT that made them, stored in the user's
// Tessera/Chats/<conversationId>/ Drive folder. Scoped by conversationId (like
// project/workspace files are scoped by their container id). Callers reach these
// only through a ToolContext whose conversationId came from a user-scoped
// conversation lookup, or through a route that first verifies the conversation
// belongs to the user (getConversationMeta), so there is no user_id column here.
// Mirrors the USER FILES functions above.

/**
 * Record a conversation file's metadata (the bytes live on Drive).
 * @param {string} conversationId - The conversation's UUID
 * @param {{filename: string, mimeType?: string, sizeBytes?: number, driveFileId?: string}} data
 * @returns {Object} The created conversation_files record
 */
function addConversationFile(conversationId, { filename, mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO conversation_files (id, conversation_id, filename, mime_type, size_bytes, drive_file_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, filename, mimeType || '', sizeBytes || 0, driveFileId || '', timestamp);

  return db.prepare('SELECT * FROM conversation_files WHERE id = ?').get(id);
}

/**
 * List a conversation's files (metadata only, from SQLite — no Drive calls).
 * @param {string} conversationId - The conversation's UUID
 * @returns {Array} Array of conversation_files records
 */
function listConversationFiles(conversationId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM conversation_files WHERE conversation_id = ? ORDER BY created_at ASC
  `).all(conversationId);
}

/**
 * Get a single conversation file (scoped to its conversation).
 * @param {string} fileId - The file's UUID
 * @param {string} conversationId - The conversation's UUID
 * @returns {Object|undefined}
 */
function getConversationFile(fileId, conversationId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM conversation_files WHERE id = ? AND conversation_id = ?
  `).get(fileId, conversationId);
}

/**
 * Find a conversation file by exact filename (scoped to its conversation).
 * @param {string} conversationId
 * @param {string} filename
 * @returns {Object|undefined}
 */
function getConversationFileByName(conversationId, filename) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM conversation_files WHERE conversation_id = ? AND filename = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(conversationId, filename);
}

/**
 * Repoint a conversation file row at replacement content (overwrite semantics).
 * Scoped by conversationId so the UPDATE can't touch another chat's row.
 * @param {string} fileId
 * @param {string} conversationId
 * @param {{mimeType?: string, sizeBytes?: number, driveFileId: string}} data
 * @returns {Object|undefined} The updated row, or undefined if not in scope
 */
function updateConversationFileContent(fileId, conversationId, { mimeType, sizeBytes, driveFileId }) {
  const db = getDb();
  const res = db.prepare(`
    UPDATE conversation_files SET mime_type = ?, size_bytes = ?, drive_file_id = ?
    WHERE id = ? AND conversation_id = ?
  `).run(mimeType || '', sizeBytes || 0, driveFileId || '', fileId, conversationId);
  if (res.changes === 0) return undefined;
  return db.prepare('SELECT * FROM conversation_files WHERE id = ?').get(fileId);
}

/**
 * Delete a conversation file's metadata row (scoped to its conversation).
 * Removing the file from Drive is the caller's responsibility.
 * @param {string} fileId - The file's UUID
 * @param {string} conversationId - The conversation's UUID
 * @returns {boolean} True if deleted, false if not found
 */
function deleteConversationFile(fileId, conversationId) {
  const db = getDb();
  const result = db.prepare('DELETE FROM conversation_files WHERE id = ? AND conversation_id = ?').run(fileId, conversationId);
  return result.changes > 0;
}

// =============================================================================
// CONTEXT TOGGLES (CT-01 — docs/design/CONTEXT_TOGGLES_DESIGN.md)
// =============================================================================
//
// Three storage concerns behind the per-file context controls:
//   1. the container DEFAULT for a knowledge file (project_files.enabled /
//      workspace_files.enabled),
//   2. the per-chat OVERRIDE of that default (conversation_context_overrides),
//   3. a chat working file's INJECT MODE (conversation_files.inject_mode).
//
// These are raw accessors only — the layering rules (override → default → on)
// live in utils/contextState.js, which is the single place that resolves them.
//
// Scoping follows the same contract as the file functions above: callers MUST
// already have verified the container/conversation belongs to the user.

/**
 * Set a project file's container-level context default.
 * @param {string} fileId - The file's UUID
 * @param {string} projectId - The project's UUID (scopes the UPDATE)
 * @param {boolean} enabled
 * @returns {boolean} True if a row was updated, false if not found
 */
function setProjectFileEnabled(fileId, projectId, enabled) {
  const db = getDb();
  const result = db.prepare(`
    UPDATE project_files SET enabled = ? WHERE id = ? AND project_id = ?
  `).run(enabled ? 1 : 0, fileId, projectId);
  return result.changes > 0;
}

/**
 * Set a workspace file's container-level context default.
 * @param {string} fileId - The file's UUID
 * @param {string} workspaceId - The workspace's UUID (scopes the UPDATE)
 * @param {boolean} enabled
 * @returns {boolean} True if a row was updated, false if not found
 */
function setWorkspaceFileEnabled(fileId, workspaceId, enabled) {
  const db = getDb();
  const result = db.prepare(`
    UPDATE workspace_files SET enabled = ? WHERE id = ? AND workspace_id = ?
  `).run(enabled ? 1 : 0, fileId, workspaceId);
  return result.changes > 0;
}

/**
 * Set a chat working file's inject mode.
 * @param {string} fileId - The file's UUID
 * @param {string} conversationId - The chat's UUID (scopes the UPDATE)
 * @param {'auto'|'pin'|'mute'} mode - 'auto' is stored as NULL (the default)
 * @returns {boolean} True if a row was updated, false if not found
 */
function setConversationFileInjectMode(fileId, conversationId, mode) {
  const db = getDb();
  const result = db.prepare(`
    UPDATE conversation_files SET inject_mode = ? WHERE id = ? AND conversation_id = ?
  `).run(mode === 'auto' ? null : mode, fileId, conversationId);
  return result.changes > 0;
}

/**
 * Every per-chat knowledge-file override for a conversation. Returned as a
 * whole set (rather than queried per file) so resolution can do one read and
 * then resolve a whole file list in memory.
 * @param {string} conversationId
 * @returns {Array} conversation_context_overrides records
 */
function listConversationContextOverrides(conversationId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM conversation_context_overrides WHERE conversation_id = ?
  `).all(conversationId);
}

/**
 * Record that a conversation deviates from a knowledge file's container default.
 * Upserts, so repeated toggling never accumulates rows.
 * @param {string} conversationId
 * @param {'workspace'|'project'} scope
 * @param {string} fileId - row id in the matching *_files table
 * @param {boolean} enabled
 */
function setConversationContextOverride(conversationId, scope, fileId, enabled) {
  const db = getDb();
  db.prepare(`
    INSERT INTO conversation_context_overrides (conversation_id, scope, file_id, enabled, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id, scope, file_id) DO UPDATE SET enabled = excluded.enabled
  `).run(conversationId, scope, fileId, enabled ? 1 : 0, now());
}

/**
 * Drop a conversation's override so the file falls back to its container
 * default ("reset to default" is a DELETE, by design).
 * @param {string} conversationId
 * @param {'workspace'|'project'} scope
 * @param {string} fileId
 * @returns {boolean} True if an override existed and was removed
 */
function clearConversationContextOverride(conversationId, scope, fileId) {
  const db = getDb();
  const result = db.prepare(`
    DELETE FROM conversation_context_overrides
    WHERE conversation_id = ? AND scope = ? AND file_id = ?
  `).run(conversationId, scope, fileId);
  return result.changes > 0;
}

/**
 * Drop every conversation's overrides for one knowledge file. Called when the
 * file itself is deleted — orphans are harmless (resolution iterates files, not
 * overrides), but leaving them would let a re-used id inherit stale state.
 * @param {'workspace'|'project'} scope
 * @param {string} fileId
 * @returns {number} How many override rows were removed
 */
function deleteContextOverridesForFile(scope, fileId) {
  const db = getDb();
  const result = db.prepare(`
    DELETE FROM conversation_context_overrides WHERE scope = ? AND file_id = ?
  `).run(scope, fileId);
  return result.changes;
}

// =============================================================================
// FILE REVISIONS (File Collaboration, FC-02)
// =============================================================================
//
// Append-only change log across every file scope. Rows are written by the
// shared store-write path (storeWriter) whenever a file is created or edited by
// a tool or a user save. `scope` is the FileStore kind and `file_id` the row id
// in the matching *_files table; `conversation_id` (when set) carries an FK so a
// deleted chat's revisions cascade away.

/**
 * Append a revision to the log.
 * @param {Object} data
 * @param {string} data.scope - FileStore kind ('conversation'|'project'|'workspace'|'downloads')
 * @param {string} data.fileId - row id in the matching *_files table
 * @param {string} [data.conversationId] - the chat it happened in (nullable)
 * @param {string} [data.messageId] - the message it is tied to (nullable, FC-03)
 * @param {string} data.author - 'model' | 'user'
 * @param {string} data.op - 'create' | 'overwrite' | 'edit'
 * @param {string} [data.diff] - bounded unified diff
 * @param {number} [data.sizeBytes] - resulting file size
 * @param {string} [data.driveFileId] - the new blob's Drive id
 * @param {number} [data.turn] - conversation turn (user-msg count) at write time (FC-03b)
 * @returns {Object} The created file_revisions record
 */
function addFileRevision({ scope, fileId, conversationId, messageId, author, op, diff, sizeBytes, driveFileId, turn, content }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();

  db.prepare(`
    INSERT INTO file_revisions
      (id, scope, file_id, conversation_id, message_id, author, op, diff, size_bytes, drive_file_id, turn, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, scope, fileId, conversationId || null, messageId || null,
    author, op, diff || '', sizeBytes || 0, driveFileId || '',
    turn == null ? null : turn, content == null ? null : content, timestamp
  );

  return db.prepare('SELECT * FROM file_revisions WHERE id = ?').get(id);
}

/**
 * Keep full-text snapshots only for the most recent `keep` revisions of a file
 * (File Collaboration, FC-06a); null out `content` on older ones so stored
 * snapshots stay bounded. The diff + metadata of pruned revisions is retained.
 * @param {string} scope
 * @param {string} fileId
 * @param {number} keep
 */
function pruneRevisionSnapshots(scope, fileId, keep) {
  const db = getDb();
  db.prepare(`
    UPDATE file_revisions SET content = NULL
    WHERE scope = ? AND file_id = ? AND content IS NOT NULL
      AND id NOT IN (
        SELECT id FROM file_revisions
        WHERE scope = ? AND file_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
  `).run(scope, fileId, scope, fileId, keep);
}

/**
 * Model-authored revisions in a conversation at or after a turn (File
 * Collaboration, FC-06a) — the file changes to undo when that turn is
 * re-rolled. Newest first.
 * @param {string} conversationId
 * @param {number} fromTurn
 * @returns {Array}
 */
function listModelRevisionsFromTurn(conversationId, fromTurn) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM file_revisions
    WHERE conversation_id = ? AND author = 'model' AND turn IS NOT NULL AND turn >= ?
    ORDER BY created_at DESC
  `).all(conversationId, fromTurn);
}

/**
 * The newest revision of a file strictly BEFORE a turn that still has a content
 * snapshot — the state to roll a file back to (File Collaboration, FC-06a).
 * @param {string} scope
 * @param {string} fileId
 * @param {number} turn
 * @returns {Object|undefined}
 */
function getSnapshotBeforeTurn(scope, fileId, turn) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM file_revisions
    WHERE scope = ? AND file_id = ? AND content IS NOT NULL AND turn IS NOT NULL AND turn < ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(scope, fileId, turn);
}

/**
 * Delete a file's revisions at or after a turn (File Collaboration, FC-06a):
 * used after a re-roll rolls the file back, to drop the undone history.
 * @param {string} scope
 * @param {string} fileId
 * @param {number} fromTurn
 * @returns {number} rows deleted
 */
function deleteRevisionsFromTurn(scope, fileId, fromTurn) {
  const db = getDb();
  return db.prepare(
    'DELETE FROM file_revisions WHERE scope = ? AND file_id = ? AND turn IS NOT NULL AND turn >= ?'
  ).run(scope, fileId, fromTurn).changes;
}

/**
 * List a file's revisions oldest-first (a file is identified by scope + id,
 * since ids are only unique within their scope's table).
 * @param {string} scope - FileStore kind
 * @param {string} fileId - row id in the matching *_files table
 * @returns {Array} Array of file_revisions records
 */
function listFileRevisions(scope, fileId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM file_revisions WHERE scope = ? AND file_id = ? ORDER BY created_at ASC
  `).all(scope, fileId);
}

/**
 * Record one provider call's usage (U-01, docs/design/USAGE_MEASUREMENT_DESIGN.md).
 *
 * One row per CALL, not per turn — a tools-on turn is up to
 * MAX_TOOL_ITERATIONS calls, and the per-round breakdown is the whole point.
 *
 * @param {Object} data
 * @param {string} [data.conversationId]
 * @param {string} [data.messageId]
 * @param {number} [data.turn] - conversation turn ordinal
 * @param {number} data.round - 0-based index within the turn
 * @param {string} data.provider
 * @param {string} data.model
 * @param {number} [data.inputTokens]
 * @param {number} [data.outputTokens] - BILLED output (Gemini sums candidates+thoughts)
 * @param {number} [data.cacheRead]
 * @param {number} [data.cacheWrite]
 * @param {number|null} [data.thinkingTokens] - null when not separately reported
 * @param {boolean} [data.outputPartial] - output is a floor, not a total
 * @param {Object} [data.raw] - the provider's own usage object, stored verbatim
 * @returns {Object} the created row
 */
const VALID_USAGE_KINDS = new Set([
  'chat',
  'title',
  'expression',
  'web_search_bridge',
  'image_gen',
  'persona_card',
  'memory_extract',
  'memory_tidy',
  'subagent',
  'background',
]);

const USAGE_ACTIVITY_ORDER = ['chats', 'background', 'tools'];

/**
 * Classify a `usage_events.kind` value into one of the three high-level
 * dashboard activity buckets (`chats`, `background`, `tools`).
 * @param {string} kind
 * @returns {'chats'|'background'|'tools'}
 */
function classifyUsageActivity(kind) {
  if (kind === 'image_gen' || kind === 'web_search_bridge') return 'tools';
  if (
    kind === 'title'
    || kind === 'expression'
    || kind === 'persona_card'
    || kind === 'memory_extract'
    || kind === 'memory_tidy'
    || kind === 'subagent'
    || kind === 'background'
  ) {
    return 'background';
  }
  return 'chats';
}

function clampNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function addUsageEvent({
  userId, conversationId, personaId, kind = 'chat',
  messageId, turn, round = 0, provider, model,
  inputTokens, outputTokens, cacheRead, cacheWrite, thinkingTokens,
  webSearchRequests, imageInputTokens, imageOutputTokens, imagesGenerated,
  outputPartial, raw, createdAt,
}) {
  const db = getDb();
  const id = generateId();
  const timestamp = Number.isInteger(createdAt) ? createdAt : now();
  let normalizedKind = 'chat';
  if (kind != null && kind !== '') {
    if (typeof kind === 'string' && VALID_USAGE_KINDS.has(kind)) {
      normalizedKind = kind;
    } else {
      logger.warn({ kind }, 'Unknown usage_events.kind; recording as background');
      normalizedKind = 'background';
    }
  }

  let resolvedUserId = userId || null;
  let resolvedConversationId = conversationId || null;
  let resolvedPersonaId = personaId === undefined ? undefined : (personaId || null);

  // Always verify `conversationId` against `conversations`: resolves missing
  // `userId`/`personaId` AND prevents a `FOREIGN KEY constraint failed` drop if
  // the user deleted the conversation while a provider request was in flight.
  if (resolvedConversationId) {
    const conv = db.prepare('SELECT id, user_id, persona_id FROM conversations WHERE id = ?').get(resolvedConversationId);
    if (conv) {
      if (!resolvedUserId) resolvedUserId = conv.user_id;
      if (resolvedPersonaId === undefined) resolvedPersonaId = conv.persona_id || null;
    } else {
      resolvedConversationId = null;
    }
  }
  if (resolvedPersonaId === undefined) resolvedPersonaId = null;

  // Guard FK on persona_id in case a caller passed a stale deleted persona id.
  if (resolvedPersonaId) {
    const exists = db.prepare('SELECT 1 FROM personas WHERE id = ?').get(resolvedPersonaId);
    if (!exists) resolvedPersonaId = null;
  }

  if (!resolvedUserId) {
    throw new Error('addUsageEvent requires userId (or an existing conversationId)');
  }

  const searches = clampNonNegInt(webSearchRequests);
  const imgIn = clampNonNegInt(imageInputTokens);
  const imgOut = clampNonNegInt(imageOutputTokens);
  const imgsGen = clampNonNegInt(imagesGenerated);

  db.prepare(`
    INSERT INTO usage_events
      (id, user_id, conversation_id, persona_id, kind, message_id, turn, round, provider, model,
       input_tokens, output_tokens, cache_read, cache_write, thinking_tokens,
       web_search_requests, image_input_tokens, image_output_tokens, images_generated,
       aborted, output_partial, raw, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    resolvedUserId,
    resolvedConversationId,
    resolvedPersonaId,
    normalizedKind,
    messageId || null,
    turn == null ? null : turn,
    Number.isInteger(round) ? round : 0,
    provider,
    model,
    clampNonNegInt(inputTokens),
    clampNonNegInt(outputTokens),
    clampNonNegInt(cacheRead),
    clampNonNegInt(cacheWrite),
    // null and 0 are DIFFERENT claims: null is "the provider does not report
    // thinking separately", 0 is "it does, and there was none".
    thinkingTokens == null ? null : clampNonNegInt(thinkingTokens),
    searches,
    imgIn,
    imgOut,
    imgsGen,
    outputPartial ? 1 : 0,
    raw === undefined ? null : JSON.stringify(raw),
    timestamp
  );

  return db.prepare('SELECT * FROM usage_events WHERE id = ?').get(id);
}

/**
 * Flag every round already recorded for a turn as belonging to an aborted turn.
 *
 * The rounds that COMPLETED before the user hit stop carry exact usage and are
 * already written; this marks them so a rollup can label the turn rather than
 * presenting it as a normal one. The interrupted round itself is a separate
 * problem — the provider call threw, so there is no usage object to record.
 *
 * @param {string} conversationId
 * @param {number} turn
 * @returns {number} rows updated
 */
function markTurnAborted(conversationId, turn) {
  const db = getDb();
  if (!conversationId || turn == null) return 0;
  return db.prepare(
    'UPDATE usage_events SET aborted = 1 WHERE conversation_id = ? AND turn = ?'
  ).run(conversationId, turn).changes;
}

/**
 * A conversation's usage rows, oldest first (U-01; the rollups land in U-03).
 * @param {string} conversationId
 * @returns {Array}
 */
function listUsageEvents(conversationId) {
  const db = getDb();
  // Ordered by (turn, round) rather than created_at: that pair IS the position
  // in the conversation, and two turns sharing a millisecond would otherwise
  // interleave. created_at breaks any remaining tie.
  return db.prepare(
    'SELECT * FROM usage_events WHERE conversation_id = ? ORDER BY turn ASC, round ASC, created_at ASC'
  ).all(conversationId);
}

/**
 * Roll a conversation's usage up for the read API (U-03).
 *
 * Returns BOTH levels rather than a choice between them: the rounds (why a
 * turn was expensive), the turns (what a user reads day to day), and the
 * conversation total.
 *
 * EVERY level is grouped by (provider, model). Tessera reports tokens and
 * never money, so a total is only useful if the user can apply a rate to it —
 * and the composer's quick-switch makes changing model mid-conversation one
 * click, so a turn's rounds are not guaranteed to share one. A cross-model sum
 * is a number nobody can price.
 *
 * `outputPartial` propagates upward: any level containing an interrupted round
 * is a floor, and must never be presented as exact.
 *
 * @param {string} conversationId
 * @returns {{rounds: Array, turns: Array, total: Object}}
 */
function blankUsageMetrics() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    thinkingTokens: null,
    webSearchRequests: 0,
    imageInputTokens: 0,
    imageOutputTokens: 0,
    imagesGenerated: 0,
  };
}

function accumulateUsageMetrics(acc, r) {
  acc.inputTokens += r.input_tokens || 0;
  acc.outputTokens += r.output_tokens || 0;
  acc.cacheRead += r.cache_read || 0;
  acc.cacheWrite += r.cache_write || 0;
  acc.webSearchRequests += r.web_search_requests || 0;
  acc.imageInputTokens += r.image_input_tokens || 0;
  acc.imageOutputTokens += r.image_output_tokens || 0;
  acc.imagesGenerated += r.images_generated || 0;
  // null + number must not become the number's own value: a provider that
  // never reports thinking apart should not read as "0 thinking tokens"
  // just because another one in the same conversation does.
  if (r.thinking_tokens != null) {
    acc.thinkingTokens = (acc.thinkingTokens || 0) + r.thinking_tokens;
  }
  return acc;
}

/**
 * Group a subset of `usage_events` rows by `(provider, model)` using a
 * collision-proof U+0000 escape separator so providers or models containing
 * `/` or spaces can never merge into an un-priceable cross-model row.
 *
 * @param {Array<Object>} subset
 * @returns {Array<Object>}
 */
function foldUsageByModel(subset) {
  const byModel = new Map();
  for (const r of subset) {
    const key = `${r.provider}\u0000${r.model}`;
    if (!byModel.has(key)) {
      byModel.set(key, {
        provider: r.provider,
        model: r.model,
        rounds: 0,
        ...blankUsageMetrics(),
        aborted: false,
        outputPartial: false,
      });
    }
    const m = byModel.get(key);
    accumulateUsageMetrics(m, r);
    m.rounds += 1;
    if (r.aborted) m.aborted = true;
    if (r.output_partial) m.outputPartial = true;
  }
  return [...byModel.values()];
}

function summariseUsage(conversationId) {
  const rows = listUsageEvents(conversationId);
  const fold = foldUsageByModel;

  // A null turn cannot be grouped, so each such row stands alone rather than
  // collapsing with every other null-turn row in the conversation. Collapsing
  // would merge unrelated sends into one pseudo-turn and let a partial flag on
  // any of them contaminate the rest.
  //
  // This was written as a guard against something unreachable — every call
  // site passed a real ordinal. It is reachable now: AX-02's chat-naming call
  // records `turn: null` on purpose, because naming belongs to no conversation
  // turn. So the aux model's row stands on its own in the per-turn view
  // instead of being folded into whichever turn happened to be adjacent.
  //
  // Same separator note as `fold` above.
  const keyOf = (r) => (r.turn == null ? `null\u0000${r.id}` : `t${r.turn}`);

  const byTurn = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!byTurn.has(k)) byTurn.set(k, []);
    byTurn.get(k).push(r);
  }

  const turns = [...byTurn.values()].map((subset) => ({
    turn: subset[0].turn,
    kind: subset[0].turn == null ? (subset[0].kind || 'background') : 'chat',
    rounds: subset.length,
    aborted: subset.some((r) => r.aborted === 1),
    outputPartial: subset.some((r) => r.output_partial === 1),
    byModel: fold(subset),
  }));

  return {
    // Normalised to the same camelCase shape as the levels above, and without
    // the `raw` blob: it exists so a question we have not thought of yet is
    // answerable from the DB, not so every read ships it over the wire.
    rounds: rows.map((r) => ({
      turn: r.turn,
      round: r.round,
      kind: r.kind || 'chat',
      provider: r.provider,
      model: r.model,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      thinkingTokens: r.thinking_tokens,
      webSearchRequests: r.web_search_requests || 0,
      imageInputTokens: r.image_input_tokens || 0,
      imageOutputTokens: r.image_output_tokens || 0,
      imagesGenerated: r.images_generated || 0,
      aborted: r.aborted === 1,
      outputPartial: r.output_partial === 1,
      createdAt: r.created_at,
    })),
    turns,
    total: {
      turns: turns.length,
      rounds: rows.length,
      aborted: rows.some((r) => r.aborted === 1),
      outputPartial: rows.some((r) => r.output_partial === 1),
      byModel: fold(rows),
    },
  };
}

/**
 * List account-wide `usage_events` rows for a user over an optional `[fromMs, toMs)`
 * half-open timestamp window and optional provider / kind filter (U-06).
 *
 * @param {string} userId
 * @param {{ fromMs?: number|null, toMs?: number|null, provider?: string|null, kind?: string|null }} [opts]
 * @returns {Array<Object>}
 */
function listUserUsageEvents(userId, { fromMs = null, toMs = null, provider = null, kind = null } = {}) {
  const db = getDb();
  const clauses = ['user_id = ?'];
  const params = [userId];

  if (Number.isFinite(fromMs)) {
    clauses.push('created_at >= ?');
    params.push(Math.floor(fromMs));
  }
  if (Number.isFinite(toMs)) {
    clauses.push('created_at < ?');
    params.push(Math.floor(toMs));
  }
  if (typeof provider === 'string' && provider.trim()) {
    clauses.push('provider = ?');
    params.push(provider.trim());
  }
  if (typeof kind === 'string' && kind.trim()) {
    clauses.push('kind = ?');
    params.push(kind.trim());
  }

  return db
    .prepare(`SELECT * FROM usage_events WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, round ASC`)
    .all(...params);
}

/**
 * Format a Unix-ms timestamp into a `YYYY-MM-DD` calendar date string in the
 * caller's validated IANA timezone using `formatToParts` (never relying on
 * locale separator quirks).
 *
 * @param {Intl.DateTimeFormat} formatter
 * @param {number} timestampMs
 * @returns {string}
 */
function formatDayKey(formatter, timestampMs) {
  const parts = formatter.formatToParts(new Date(timestampMs));
  let y = '1970';
  let m = '01';
  let d = '01';
  for (const p of parts) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') d = p.value;
  }
  return `${y}-${m}-${d}`;
}

/**
 * Roll up a user's account-wide usage across chats, chatless background tasks,
 * and deleted conversations for the `Usage` dashboard (U-06).
 *
 * Every rollup slice (`total`, `byProvider`, `byActivity`, `byKind`, `byDay`)
 * preserves the `(provider, model)` breakdown (`byModel`) so per-model rate
 * cards (`U-07`) can price any slice accurately without collapsing distinct models.
 *
 * @param {string} userId
 * @param {{ fromMs?: number|null, toMs?: number|null, timeZone?: string, provider?: string|null }} [opts]
 */
function summariseAccountUsage(userId, { fromMs = null, toMs = null, timeZone = 'UTC', provider = null } = {}) {
  let effectiveTz = 'UTC';
  if (typeof timeZone === 'string' && timeZone.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
      effectiveTz = timeZone.trim();
    } catch {
      effectiveTz = 'UTC';
    }
  }

  const dayFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: effectiveTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const rows = listUserUsageEvents(userId, { fromMs, toMs, provider });

  const summarizeSubset = (subset) => ({
    calls: subset.length,
    aborted: subset.some((r) => r.aborted === 1),
    outputPartial: subset.some((r) => r.output_partial === 1),
    byModel: foldUsageByModel(subset),
  });

  const providerBuckets = new Map();
  const activityBuckets = new Map();
  const kindBuckets = new Map();
  const dayBuckets = new Map();

  for (const r of rows) {
    const kind = r.kind || 'chat';
    const activity = classifyUsageActivity(kind);
    const day = formatDayKey(dayFormatter, r.created_at);

    if (!providerBuckets.has(r.provider)) providerBuckets.set(r.provider, []);
    providerBuckets.get(r.provider).push(r);

    if (!activityBuckets.has(activity)) activityBuckets.set(activity, []);
    activityBuckets.get(activity).push(r);

    if (!kindBuckets.has(kind)) kindBuckets.set(kind, []);
    kindBuckets.get(kind).push(r);

    if (!dayBuckets.has(day)) dayBuckets.set(day, []);
    dayBuckets.get(day).push(r);
  }

  const byProvider = [...providerBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([prov, subset]) => ({
      provider: prov,
      ...summarizeSubset(subset),
    }));

  const byActivity = USAGE_ACTIVITY_ORDER
    .filter((act) => activityBuckets.has(act))
    .map((act) => ({
      activity: act,
      ...summarizeSubset(activityBuckets.get(act)),
    }));

  const byKind = [...kindBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, subset]) => ({
      kind: k,
      activity: classifyUsageActivity(k),
      ...summarizeSubset(subset),
    }));

  const byDay = [...dayBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, subset]) => {
      const dayActivities = new Map();
      for (const r of subset) {
        const act = classifyUsageActivity(r.kind || 'chat');
        if (!dayActivities.has(act)) dayActivities.set(act, []);
        dayActivities.get(act).push(r);
      }
      return {
        date,
        ...summarizeSubset(subset),
        byActivity: USAGE_ACTIVITY_ORDER
          .filter((act) => dayActivities.has(act))
          .map((act) => ({
            activity: act,
            ...summarizeSubset(dayActivities.get(act)),
          })),
      };
    });

  return {
    range: {
      from: Number.isFinite(fromMs) ? Math.floor(fromMs) : null,
      to: Number.isFinite(toMs) ? Math.floor(toMs) : null,
      timeZone: effectiveTz,
      provider: typeof provider === 'string' && provider.trim() ? provider.trim() : null,
    },
    total: summarizeSubset(rows),
    byProvider,
    byActivity,
    byKind,
    byDay,
  };
}

/**
 * Where a file came from (P-02, docs/design/FILE_PROVENANCE_DESIGN.md).
 *
 * Read from the EARLIEST revision, not the latest: a user's file that the model
 * later edited is still the user's file. `'unknown'` is a first-class answer,
 * never folded into `'user'` — collapsing them would recreate exactly the
 * ambiguity this exists to remove (a file with no recoverable origin would be
 * confidently attributed to someone).
 *
 * @param {string} scope - FileStore kind
 * @param {string} fileId - row id in the matching *_files table
 * @returns {'model'|'user'|'unknown'}
 */
function getFileProvenance(scope, fileId) {
  return getFileProvenanceBatch(scope, [fileId]).get(fileId) || 'unknown';
}

/**
 * Provenance for many files in one query — the manifest can name up to
 * MANIFEST_MAX_NAMES files, and N round trips to answer one word each would be
 * an absurd trade.
 *
 * Ordering is resolved in JS rather than with SQLite's bare-column MIN() trick,
 * which PostgreSQL rejects; this DAL is written to survive that migration. The
 * row count is bounded by the caller's file list, so the cost is trivial.
 *
 * @param {string} scope - FileStore kind
 * @param {Array<string>} fileIds
 * @returns {Map<string, 'model'|'user'>} only files WITH a revision log; a
 *   missing key means unknown, which callers must handle rather than default.
 */
function getFileProvenanceBatch(scope, fileIds) {
  const out = new Map();
  const ids = (fileIds || []).filter(Boolean);
  if (ids.length === 0) return out;

  const db = getDb();
  const placeholders = ids.map(() => '?').join(', ');
  // created_at is a millisecond stamp, so writes inside one tick can tie; id
  // breaks it deterministically rather than leaving the winner to row order.
  const rows = db.prepare(`
    SELECT file_id, author, created_at FROM file_revisions
    WHERE scope = ? AND file_id IN (${placeholders})
    ORDER BY created_at ASC, id ASC
  `).all(scope, ...ids);

  for (const row of rows) {
    // First row per file wins: the list is already oldest-first.
    if (!out.has(row.file_id) && (row.author === 'model' || row.author === 'user')) {
      out.set(row.file_id, row.author);
    }
  }
  return out;
}

/**
 * Get a single revision by id (File Collaboration, FC-06b) — used by restore,
 * which then verifies the revision belongs to the file being restored.
 * @param {string} id
 * @returns {Object|undefined}
 */
function getFileRevisionById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM file_revisions WHERE id = ?').get(id);
}

/**
 * Delete all revisions for a file (File Collaboration, FC-04). Called when a
 * file is deleted from a scope with no cascading FK (project/workspace/user
 * files, and any null-conversation revisions), so the log doesn't orphan.
 * @param {string} scope
 * @param {string} fileId
 * @returns {number} rows deleted
 */
function deleteFileRevisions(scope, fileId) {
  const db = getDb();
  return db.prepare('DELETE FROM file_revisions WHERE scope = ? AND file_id = ?').run(scope, fileId).changes;
}

/**
 * Conversation-scoped revisions for a chat, newest first (File Collaboration,
 * FC-03b). The active-file injection uses these to find files touched recently
 * (dedupes to the latest per file and filters by the turn window). Limited to
 * the `conversation` scope: project/workspace file content already rides in the
 * knowledge-base block, so only chat-created files need full re-injection.
 * @param {string} conversationId
 * @returns {Array} Array of file_revisions records, newest first
 */
function listConversationFileRevisions(conversationId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM file_revisions
    WHERE conversation_id = ? AND scope = 'conversation'
    ORDER BY created_at DESC
  `).all(conversationId);
}

/**
 * Count the user-role messages in a conversation — the turn ordinal a file
 * write is stamped with (FC-03b), so panel saves outside the chat request can
 * stamp the same "turn" the tool loop would.
 * @param {string} conversationId
 * @returns {number}
 */
function countUserMessages(conversationId) {
  const db = getDb();
  const row = db.prepare(
    `SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ? AND role = 'user'`
  ).get(conversationId);
  return row ? row.c : 0;
}

// =============================================================================
// SCRATCHPAD (docs/design/SCRATCHPAD_DESIGN.md)
// =============================================================================

/**
 * The conversation's scratchpad row, or undefined if none exists yet.
 * @param {string} conversationId
 * @returns {Object|undefined}
 */
function getScratchpad(conversationId) {
  const db = getDb();
  return db.prepare('SELECT * FROM scratchpads WHERE conversation_id = ?').get(conversationId);
}

/**
 * Get the conversation's scratchpad, creating an empty one if absent. One pad
 * per conversation (UNIQUE conversation_id).
 * @param {string} conversationId
 * @returns {Object} the scratchpad row
 */
function ensureScratchpad(conversationId) {
  const existing = getScratchpad(conversationId);
  if (existing) return existing;
  const db = getDb();
  const id = generateId();
  const timestamp = now();
  db.prepare(`
    INSERT INTO scratchpads (id, conversation_id, content, created_at, updated_at)
    VALUES (?, ?, '', ?, ?)
  `).run(id, conversationId, timestamp, timestamp);
  return db.prepare('SELECT * FROM scratchpads WHERE id = ?').get(id);
}

/**
 * Replace the scratchpad's content (the churn primitive). Creates the pad if
 * absent. Returns the updated row.
 * @param {string} conversationId
 * @param {string} content
 * @returns {Object} the updated scratchpad row
 */
function updateScratchpadContent(conversationId, content) {
  ensureScratchpad(conversationId);
  const db = getDb();
  db.prepare('UPDATE scratchpads SET content = ?, updated_at = ? WHERE conversation_id = ?')
    .run(content, now(), conversationId);
  return getScratchpad(conversationId);
}

/**
 * Append a scratchpad revision (mirrors addFileRevision, no Drive columns).
 * @param {Object} rev - { scratchpadId, conversationId, author, op, diff, sizeBytes, turn, content }
 * @returns {Object} the inserted revision row
 */
function addScratchpadRevision({ scratchpadId, conversationId, author, op, diff, sizeBytes, turn, content }) {
  const db = getDb();
  const id = generateId();
  const timestamp = now();
  db.prepare(`
    INSERT INTO scratchpad_revisions
      (id, scratchpad_id, conversation_id, author, op, diff, size_bytes, turn, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, scratchpadId, conversationId || null, author, op,
    diff || '', sizeBytes || 0, turn == null ? null : turn,
    content == null ? null : content, timestamp
  );
  return db.prepare('SELECT * FROM scratchpad_revisions WHERE id = ?').get(id);
}

/**
 * A scratchpad's revisions, oldest first (the frontend rail reverses for
 * display, matching listFileRevisions).
 * @param {string} scratchpadId
 * @returns {Array}
 */
function listScratchpadRevisions(scratchpadId) {
  const db = getDb();
  return db.prepare(
    'SELECT * FROM scratchpad_revisions WHERE scratchpad_id = ? ORDER BY created_at ASC'
  ).all(scratchpadId);
}

/** A single scratchpad revision by id (restore verifies it belongs to the pad). */
function getScratchpadRevisionById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM scratchpad_revisions WHERE id = ?').get(id);
}

/**
 * Keep full-text snapshots only for the most recent `keep` revisions of a pad
 * (mirrors pruneRevisionSnapshots); null out older ones so storage stays bounded.
 * @param {string} scratchpadId
 * @param {number} keep
 */
function pruneScratchpadSnapshots(scratchpadId, keep) {
  const db = getDb();
  db.prepare(`
    UPDATE scratchpad_revisions SET content = NULL
    WHERE scratchpad_id = ? AND content IS NOT NULL
      AND id NOT IN (
        SELECT id FROM scratchpad_revisions
        WHERE scratchpad_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
  `).run(scratchpadId, scratchpadId, keep);
}

/**
 * Model-authored scratchpad revisions at/after a turn (SP-04, mirrors
 * listModelRevisionsFromTurn) — the model pad writes to undo on a re-roll.
 * @param {string} conversationId
 * @param {number} fromTurn
 * @returns {Array}
 */
function getScratchpadModelRevisionsFromTurn(conversationId, fromTurn) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM scratchpad_revisions
    WHERE conversation_id = ? AND author = 'model' AND turn IS NOT NULL AND turn >= ?
    ORDER BY created_at DESC
  `).all(conversationId, fromTurn);
}

/**
 * The newest scratchpad snapshot strictly BEFORE a turn — the pre-turn state to
 * roll back to (SP-04, mirrors getSnapshotBeforeTurn).
 * @param {string} scratchpadId
 * @param {number} turn
 * @returns {Object|undefined}
 */
function getScratchpadSnapshotBeforeTurn(scratchpadId, turn) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM scratchpad_revisions
    WHERE scratchpad_id = ? AND content IS NOT NULL AND turn IS NOT NULL AND turn < ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(scratchpadId, turn);
}

/**
 * Delete scratchpad revisions at/after a turn (SP-04) — used after a re-roll
 * rolls the pad back, to drop the undone history.
 * @param {string} scratchpadId
 * @param {number} fromTurn
 * @returns {number} rows deleted
 */
function deleteScratchpadRevisionsFromTurn(scratchpadId, fromTurn) {
  const db = getDb();
  return db.prepare(
    'DELETE FROM scratchpad_revisions WHERE scratchpad_id = ? AND turn IS NOT NULL AND turn >= ?'
  ).run(scratchpadId, fromTurn).changes;
}

// =============================================================================
// EXPORTS
// =============================================================================

module.exports = {
  // Users
  findUserByGoogleId,
  findUserById,
  createUser,
  updateUserDriveTokens,
  deleteUser,
  clearUserConversations,
  resetUserAccount,

  // Personas
  getPersonasByUser,
  getActivePersonasByUser,
  getAllPersonaImageRefs,
  getPersonaById,
  createPersona,
  updatePersona,
  retirePersona,
  restorePersona,
  deletePersona,
  countPersonasByUser,
  countActivePersonasByUser,
  ensureStarterPersona,
  resetStarterPersona,

  // Conversations
  getConversationsByUser,
  getConversationMeta,
  getConversationById,
  createConversation,
  updateConversation,
  deleteConversation,
  setConversationMemoryIndexSnapshot,
  setConversationMemoryExtractedMsgId,

  // Messages
  getMessagesByConversation,
  createMessage,
  updateMessage,
  updateMessageMeta,
  deleteMessage,

  // Settings
  VALID_MEMORY_WRITE_MODES,
  normalizeMemoryWriteMode,
  getSettingsByUser,
  upsertSettings,
  getMemoryTidyCursor,
  setMemoryTidyCursor,

  // User profile (UP-01)
  getUserProfile,
  upsertUserProfile,
  setUserProfileAvatar,
  getAllUserProfileAvatarRefs,

  // API Keys
  getApiKey,
  upsertApiKey,
  deleteApiKey,
  getApiKeyProviders,

  // Workspaces
  createWorkspace,
  listWorkspacesByUser,
  getWorkspaceById,
  updateWorkspace,
  deleteWorkspace,

  // Projects
  createProject,
  listProjectsByUser,
  listProjectsByWorkspace,
  getProjectById,
  updateProject,
  deleteProject,

  // Project Files
  addProjectFile,
  listProjectFiles,
  getProjectFile,
  deleteProjectFile,

  // Workspace Files
  addWorkspaceFile,
  listWorkspaceFiles,
  getWorkspaceFile,
  deleteWorkspaceFile,

  // File overwrite helpers (Track A, P2-03)
  getProjectFileByName,
  getWorkspaceFileByName,
  updateProjectFileContent,
  updateWorkspaceFileContent,

  // User Files (Track A, P2-03 — unfiled/Downloads)
  addUserFile,
  listUserFiles,
  getUserFile,
  getUserFileByName,
  updateUserFileContent,
  deleteUserFile,

  // Conversation Files (File Collaboration, FC-01 — per-chat scope)
  addConversationFile,
  listConversationFiles,
  getConversationFile,
  getConversationFileByName,
  updateConversationFileContent,
  deleteConversationFile,

  // Context toggles (CT-01) — raw accessors; layering lives in utils/contextState.js
  setProjectFileEnabled,
  setWorkspaceFileEnabled,
  setConversationFileInjectMode,
  listConversationContextOverrides,
  setConversationContextOverride,
  clearConversationContextOverride,
  deleteContextOverridesForFile,

  // File Revisions (File Collaboration, FC-02 — change log)
  addFileRevision,
  listFileRevisions,
  getFileProvenance,
  getFileProvenanceBatch,
  addUsageEvent,
  markTurnAborted,
  listUsageEvents,
  summariseUsage,
  listUserUsageEvents,
  summariseAccountUsage,
  classifyUsageActivity,
  VALID_USAGE_KINDS,
  listConversationFileRevisions,
  countUserMessages,
  deleteFileRevisions,
  // Snapshots + re-roll rollback (FC-06a)
  pruneRevisionSnapshots,
  listModelRevisionsFromTurn,
  getSnapshotBeforeTurn,
  deleteRevisionsFromTurn,
  // Version restore (FC-06b)
  getFileRevisionById,

  // Prompt presets (AP-01, docs/design/ADVANCED_PROMPTS_PLAN.md)
  listPromptPresets,
  getPromptPreset,
  createPromptPreset,
  updatePromptPreset,
  deletePromptPreset,

  // Scratchpad (SCRATCHPAD_DESIGN.md)
  getScratchpad,
  ensureScratchpad,
  updateScratchpadContent,
  addScratchpadRevision,
  listScratchpadRevisions,
  getScratchpadRevisionById,
  pruneScratchpadSnapshots,
  getScratchpadModelRevisionsFromTurn,
  getScratchpadSnapshotBeforeTurn,
  deleteScratchpadRevisionsFromTurn,

  // Session Locked-container grants (MEM-06, MEMORY_SYSTEM_DESIGN.md D6)
  parseLockedContainerGrants,
  getConversationContainerGrants,
  setConversationContainerGrant,
  consumeOnceContainerGrants,

  // Memory Library & Revisions (MEM-02, MEMORY_SYSTEM_DESIGN.md)
  ...memoryDal,

  // Chat Reference FTS5 & Turn Reader (MEM-05, MEMORY_SYSTEM_DESIGN.md)
  ...chatRefDal,
};
