/**
 * Migration 020 — User profile structured quick-details (UIP-13)
 *
 * Adds `user_profile.details` (TEXT, default '{}'): a JSON object of optional
 * structured quick-facts (pronouns, age, location, role, language, notes)
 * assembled ahead of free-text sections in `<user_profile>`. Blank fields are
 * omitted completely.
 *
 * Idempotent: guarded by table + column existence (mirrors migration 018).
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
  if (!hasTable(db, 'user_profile')) return;
  if (!hasColumn(db, 'user_profile', 'details')) {
    db.exec(`ALTER TABLE user_profile ADD COLUMN details TEXT DEFAULT '{}'`);
  }
}

module.exports = { up };
