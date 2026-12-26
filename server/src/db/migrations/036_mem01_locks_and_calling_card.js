/**
 * Migration 036 — MEM-01 Thread Privacy, Locked Containers & Persona Calling Cards
 * (docs/design/MEMORY_SYSTEM_DESIGN.md D4, D5, D6)
 *
 * Adds:
 *   - `personas.calling_card` (`TEXT DEFAULT ''`): distilled "who they are" internal
 *     calling card (excluded from `<main_persona>`, used by `browse_solier` & future
 *     sub-agents, with zero-cost Profile/Personality fallback when empty).
 *   - `conversations.is_private` (`INTEGER NOT NULL DEFAULT 0`): marks off-the-record
 *     chats excluded from `Chat Reference` and background Aux memory extraction.
 *   - `workspaces.is_locked` (`INTEGER NOT NULL DEFAULT 0`) and
 *     `projects.is_locked` (`INTEGER NOT NULL DEFAULT 0`): marks locked containers
 *     that remain indexed as `[locked]` by name while requiring user permission
 *     before an outside persona can inspect or search inside them.
 *
 * Idempotent: guarded by table + column existence.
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
  if (hasTable(db, 'personas') && !hasColumn(db, 'personas', 'calling_card')) {
    db.exec(`ALTER TABLE personas ADD COLUMN calling_card TEXT DEFAULT ''`);
  }
  if (hasTable(db, 'conversations') && !hasColumn(db, 'conversations', 'is_private')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0`);
  }
  if (hasTable(db, 'workspaces') && !hasColumn(db, 'workspaces', 'is_locked')) {
    db.exec(`ALTER TABLE workspaces ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0`);
  }
  if (hasTable(db, 'projects') && !hasColumn(db, 'projects', 'is_locked')) {
    db.exec(`ALTER TABLE projects ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0`);
  }
}

module.exports = { up };
