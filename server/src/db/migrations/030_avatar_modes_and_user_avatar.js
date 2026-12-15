/**
 * Migration 030 — Avatar display modes, Stage/Inline sizing, scroll-sync, & user profile photo
 *
 * Adds to `settings`:
 *   - `avatar_mode` (TEXT DEFAULT NULL): 'stage' | 'inline' | 'floating' | 'off'
 *     Backfilled from `show_avatar` for existing rows: 0 -> 'off', else 'stage'.
 *   - `inline_avatar_size` (TEXT DEFAULT 'large'): 'small' | 'medium' | 'large'
 *   - `stage_avatar_size` (TEXT DEFAULT 'medium'): 'small' | 'medium' | 'large'
 *   - `avatar_scroll_sync` (INTEGER DEFAULT 1): boolean (0/1)
 *
 * Adds to `user_profile`:
 *   - `avatar_filename` (TEXT DEFAULT ''): uploaded user profile picture filename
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
  if (hasTable(db, 'settings')) {
    if (!hasColumn(db, 'settings', 'avatar_mode')) {
      db.exec('ALTER TABLE settings ADD COLUMN avatar_mode TEXT DEFAULT NULL');
    }
    if (!hasColumn(db, 'settings', 'inline_avatar_size')) {
      db.exec("ALTER TABLE settings ADD COLUMN inline_avatar_size TEXT DEFAULT 'large'");
    }
    if (!hasColumn(db, 'settings', 'stage_avatar_size')) {
      db.exec("ALTER TABLE settings ADD COLUMN stage_avatar_size TEXT DEFAULT 'medium'");
    }
    if (!hasColumn(db, 'settings', 'avatar_scroll_sync')) {
      db.exec('ALTER TABLE settings ADD COLUMN avatar_scroll_sync INTEGER DEFAULT 1');
    }
    if (hasColumn(db, 'settings', 'avatar_mode') && hasColumn(db, 'settings', 'show_avatar')) {
      db.exec(`
        UPDATE settings
        SET avatar_mode = CASE WHEN show_avatar = 0 THEN 'off' ELSE 'stage' END
        WHERE avatar_mode IS NULL OR avatar_mode = ''
      `);
    }
  }

  if (hasTable(db, 'user_profile') && !hasColumn(db, 'user_profile', 'avatar_filename')) {
    db.exec("ALTER TABLE user_profile ADD COLUMN avatar_filename TEXT DEFAULT ''");
  }
}

module.exports = { up };
