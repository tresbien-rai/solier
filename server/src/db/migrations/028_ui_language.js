/**
 * Migration 028 — UI display language preference column
 *
 * Adds:
 *   - `settings.ui_language` (TEXT DEFAULT NULL): nullable BCP-47 locale tag
 *     for the user's interface language (I18N-02). NULL means follow browser
 *     language detection.
 *
 * Idempotent: guarded by table + column existence checks.
 */

/** @param {import('better-sqlite3').Database} db @param {string} table @param {string} column */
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
  if (hasTable(db, 'settings') && !hasColumn(db, 'settings', 'ui_language')) {
    db.exec('ALTER TABLE settings ADD COLUMN ui_language TEXT DEFAULT NULL');
  }
}

module.exports = { up };
