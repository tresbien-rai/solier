/**
 * Migration 021 — Web Search Stage 1 columns (WS-01, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Adds:
 *   1. `conversations.web_search_enabled` (INTEGER DEFAULT NULL): tri-state
 *      per-chat override (NULL = inherit persona default, 1 = on, 0 = off).
 *   2. `messages.sources` (TEXT DEFAULT NULL): JSON payload of sanitised web
 *      search queries, clickable sources, and optional Gemini searchEntryPointHtml.
 *   3. `usage_events.web_search_requests` (INTEGER DEFAULT 0): integer count of
 *      web search requests billed/executed in that round (counts, never money).
 *
 * Idempotent: every ALTER TABLE is guarded by table + column existence checks.
 */

/** @param {import('better-sqlite3').Database} db @param {string} table */
function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((col) => col.name === column);
}

/** @param {import('better-sqlite3').Database} db @param {string} table */
function hasTable(db, table) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  if (hasTable(db, 'conversations') && !hasColumn(db, 'conversations', 'web_search_enabled')) {
    db.exec('ALTER TABLE conversations ADD COLUMN web_search_enabled INTEGER DEFAULT NULL');
  }
  if (hasTable(db, 'messages') && !hasColumn(db, 'messages', 'sources')) {
    db.exec('ALTER TABLE messages ADD COLUMN sources TEXT DEFAULT NULL');
  }
  if (hasTable(db, 'usage_events') && !hasColumn(db, 'usage_events', 'web_search_requests')) {
    db.exec('ALTER TABLE usage_events ADD COLUMN web_search_requests INTEGER DEFAULT 0');
  }
}

module.exports = { up };
