/**
 * Migration 039 — MEM-04 3-Mode Memory Writer, Post-Chat Extraction Watermark & Auto-Tidy
 * (docs/design/MEMORY_SYSTEM_DESIGN.md D3)
 *
 * Adds:
 *   - `settings.memory_write_mode`: `'hybrid' | 'main_only' | 'readonly'` (default `'hybrid'`)
 *   - `settings.memory_auto_tidy`: `0 | 1` optional background auto-tidy toggle (default `0`)
 *   - `settings.memory_tidy_state`: JSON map `{ [scopeKey]: lastCheckedAtMs }` bounding auto-tidy cadence
 *   - `conversations.memory_extracted_msg_id`: nullable TEXT watermark tracking the latest message
 *     already processed by post-chat Aux `memory_extract` so idle/leave triggers are idempotent.
 */

function up(db) {
  const settingsCols = db.prepare('PRAGMA table_info(settings)').all().map((c) => c.name);
  if (!settingsCols.includes('memory_write_mode')) {
    db.exec("ALTER TABLE settings ADD COLUMN memory_write_mode TEXT DEFAULT 'hybrid'");
  }
  if (!settingsCols.includes('memory_auto_tidy')) {
    db.exec('ALTER TABLE settings ADD COLUMN memory_auto_tidy INTEGER DEFAULT 0');
  }
  if (!settingsCols.includes('memory_tidy_state')) {
    db.exec("ALTER TABLE settings ADD COLUMN memory_tidy_state TEXT DEFAULT '{}'");
  }

  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  if (!convCols.includes('memory_extracted_msg_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN memory_extracted_msg_id TEXT DEFAULT NULL');
  }
}

module.exports = { up };
