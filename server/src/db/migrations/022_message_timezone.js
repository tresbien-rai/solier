/**
 * Migration 022 — Per-message IANA timezone column (TL-01/TL-02,
 * docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Adds:
 *   - `messages.timezone` (TEXT DEFAULT NULL): validated IANA timezone string
 *     recorded when a message is sent (e.g., "America/Vancouver", "Asia/Tokyo").
 *     Kept private unless the active persona has Time Awareness enabled, and
 *     ensures historical user-turn timestamps remain immutable across travel.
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
  if (hasTable(db, 'messages') && !hasColumn(db, 'messages', 'timezone')) {
    db.exec('ALTER TABLE messages ADD COLUMN timezone TEXT DEFAULT NULL');
  }
}

module.exports = { up };
