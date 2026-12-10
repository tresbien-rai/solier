/**
 * Migration 023 — Image Generation settings & per-chat override (MM-05,
 * docs/design/MULTIMODAL_DESIGN.md)
 *
 * Adds:
 *   1. `settings.image_model` (TEXT DEFAULT NULL): JSON `{ provider, model }`
 *      naming the user's Dedicated Image Model (Google Imagen / Gemini Image
 *      or OpenAI gpt-image-*), or NULL when unconfigured.
 *   2. `conversations.image_gen_enabled` (INTEGER DEFAULT NULL): tri-state
 *      per-chat override (NULL = inherit persona default, 1 = on, 0 = off).
 *
 * Idempotent: every ALTER TABLE is guarded by table + column existence checks.
 */

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((col) => col.name === column);
}

function hasTable(db, table) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

function up(db) {
  if (hasTable(db, 'settings') && !hasColumn(db, 'settings', 'image_model')) {
    db.exec('ALTER TABLE settings ADD COLUMN image_model TEXT DEFAULT NULL');
  }
  if (hasTable(db, 'conversations') && !hasColumn(db, 'conversations', 'image_gen_enabled')) {
    db.exec('ALTER TABLE conversations ADD COLUMN image_gen_enabled INTEGER DEFAULT NULL');
  }
}

module.exports = { up };
