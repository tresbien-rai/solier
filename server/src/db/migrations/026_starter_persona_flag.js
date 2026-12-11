/**
 * Migration 026 — Built-in Starter Persona flag (`personas.is_starter`) (QoL Pass 3)
 *
 * Adds `personas.is_starter INTEGER NOT NULL DEFAULT 0` so Soli (Option 2)
 * stays protected from deletion, auto-seeds on older accounts missing her, and
 * can be reset cleanly to the latest system defaults while preserving any user
 * customizations across updates.
 */

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

module.exports = {
  id: '026_starter_persona_flag',

  up(db) {
    if (!hasColumn(db, 'personas', 'is_starter')) {
      db.exec(`ALTER TABLE personas ADD COLUMN is_starter INTEGER NOT NULL DEFAULT 0`);
    }

    // Mark the earliest existing 'Soli' row per user as starter if none is
    // flagged yet so existing customizations are recognized as Soli.
    db.exec(`
      UPDATE personas
      SET is_starter = 1
      WHERE id IN (
        SELECT id FROM personas p1
        WHERE p1.name = 'Soli'
          AND p1.user_id NOT IN (SELECT DISTINCT user_id FROM personas WHERE is_starter = 1)
          AND p1.created_at = (
            SELECT MIN(p2.created_at) FROM personas p2
            WHERE p2.user_id = p1.user_id AND p2.name = 'Soli'
          )
      )
    `);
  },
};
