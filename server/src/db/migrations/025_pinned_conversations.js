/**
 * Migration 025 — Pinned conversations (QoL Pass 2)
 *
 * Adds `conversations.pinned_at` (INTEGER, NULL = unpinned, Unix ms when pinned)
 * so users can pin chats to the top of the sidebar Recent list across devices.
 */

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

module.exports = {
  id: '025_pinned_conversations',

  up(db) {
    if (!hasColumn(db, 'conversations', 'pinned_at')) {
      db.exec(`ALTER TABLE conversations ADD COLUMN pinned_at INTEGER DEFAULT NULL`);
    }
  },
};
