/**
 * Migration 031 — Localized full names for user profiles
 *
 * Adds to `user_profile`:
 *   - `localized_full_names` (TEXT DEFAULT '{}'): sparse JSON map
 *     `{ [locale]: string, _base?: string }` for localized full-name aliases in `<user_profile>`.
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
  if (hasTable(db, 'user_profile') && !hasColumn(db, 'user_profile', 'localized_full_names')) {
    db.exec("ALTER TABLE user_profile ADD COLUMN localized_full_names TEXT DEFAULT '{}'");
  }
}

module.exports = { up };
