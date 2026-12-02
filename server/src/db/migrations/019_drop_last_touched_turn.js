/**
 * Migration 019 — Drop unused `conversation_files.last_touched_turn` column
 *
 * Reserved originally for FC-03 recency tracking, then superseded by
 * `file_revisions.turn`. Nothing reads or writes it.
 *
 * Idempotent: guarded by table + column existence. SQLite 3.35+ (bundled by
 * better-sqlite3) supports `ALTER TABLE ... DROP COLUMN` directly.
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
  if (!hasTable(db, 'conversation_files')) return;
  if (hasColumn(db, 'conversation_files', 'last_touched_turn')) {
    db.exec(`ALTER TABLE conversation_files DROP COLUMN last_touched_turn`);
  }
}

module.exports = { up };
