/**
 * Migration 024 — activeMediaTurns setting (MM Pass 1)
 *
 * Adds `settings.active_media_turns` (INTEGER, default 2): how many turns a
 * generated image stays visually in context on follow-up turns before the model
 * needs to re-inspect it via `read_file`. Separate from `active_file_turns`.
 */

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

module.exports = {
  id: '024_active_media_turns',

  up(db) {
    if (!hasColumn(db, 'settings', 'active_media_turns')) {
      db.exec(`ALTER TABLE settings ADD COLUMN active_media_turns INTEGER DEFAULT 2`);
    }
  },
};
