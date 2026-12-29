/**
 * Migration 042 — Retired Personas (Soft-Delete)
 *
 * Adds `retired_at` (nullable INTEGER Unix ms timestamp) to `personas`.
 * - `NULL` = active persona
 * - `<timestamp>` = retired persona (soft-deleted: excluded from active pickers
 *   and new chats, existing chats become read-only until restored, permanent ID
 *   and linked memories/chats remain intact unless permanently retired).
 */

module.exports = {
  id: '042_retired_personas',

  up(db) {
    const cols = db.prepare('PRAGMA table_info(personas)').all().map((c) => c.name);
    if (!cols.includes('retired_at')) {
      db.exec('ALTER TABLE personas ADD COLUMN retired_at INTEGER DEFAULT NULL');
    }
  },
};
