/**
 * Migration 027 — Per-message generation metadata column
 *
 * Adds:
 *   - `messages.meta` (TEXT DEFAULT NULL): JSON object recording non-sensitive
 *     generation metadata for assistant replies (provider, model, token counts,
 *     latencyMs, thinking/effort setting, toolCount) so the message info popover
 *     works across devices and reloads.
 *
 * Idempotent: guarded by table + column existence checks.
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
  if (hasTable(db, 'messages') && !hasColumn(db, 'messages', 'meta')) {
    db.exec('ALTER TABLE messages ADD COLUMN meta TEXT DEFAULT NULL');
  }
}

module.exports = { up };
