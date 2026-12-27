/**
 * Migration 038 — Per-Chat Memory Toggle & Frozen `<memory_index>` Snapshot (MEM-03)
 *
 * Adds two columns to `conversations` (docs/design/MEMORY_SYSTEM_DESIGN.md D2):
 *   - `memory_enabled`: tri-state per-chat capability override
 *       NULL = inherit persona default (ON by default), 1 = forced on, 0 = forced off.
 *   - `memory_index_snapshot`: nullable TEXT storing the rendered `<memory_index>`
 *       table of contents captured on the conversation's first memory-enabled turn
 *       and reused verbatim on every subsequent turn so mid-chat `save_memory` writes
 *       never invalidate the cached prompt prefix (`PC-01`).
 */

function up(db) {
  const cols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  if (!cols.includes('memory_enabled')) {
    db.exec('ALTER TABLE conversations ADD COLUMN memory_enabled INTEGER DEFAULT NULL');
  }
  if (!cols.includes('memory_index_snapshot')) {
    db.exec('ALTER TABLE conversations ADD COLUMN memory_index_snapshot TEXT DEFAULT NULL');
  }
}

module.exports = { up };
