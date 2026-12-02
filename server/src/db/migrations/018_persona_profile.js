/**
 * Migration 018 — Persona profile
 *
 * Adds `personas.profile` (TEXT, default '{}'): a JSON object of optional
 * character-sheet profile fields (fullName, age, gender, identity, language,
 * appearance, notes) assembled into `## Profile` at the top of `<main_persona>`.
 *
 * Like `sections` (015) and `traits` (016), the client owns the vocabulary and
 * assembly (js/persona-sections.js); the server stores the object opaquely and
 * bounds its shape and size.
 *
 * Idempotent: guarded by table + column existence (mirrors migrations 015/016).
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
  if (!hasTable(db, 'personas')) return;
  if (!hasColumn(db, 'personas', 'profile')) {
    db.exec(`ALTER TABLE personas ADD COLUMN profile TEXT DEFAULT '{}'`);
  }
}

module.exports = { up };
