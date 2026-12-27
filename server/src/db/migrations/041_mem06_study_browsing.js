/**
 * Migration 041 — Study Browsing Capability (`browse_solier`) & Session Locked-Container Grants
 * (`MEM-06`, docs/design/MEMORY_SYSTEM_DESIGN.md D6, §3, §4).
 *
 * Adds to `conversations`:
 *   1. `browse_solier_enabled` (nullable tri-state INTEGER: `NULL` = inherit persona default `off`,
 *      `1` = forced on, `0` = forced off).
 *   2. `locked_container_grants` (TEXT JSON object `{ workspaces: {}, projects: {}, everGranted: false }`)
 *      holding ephemeral per-chat (`'chat'`) and single-turn (`'once'`) temporary access grants
 *      from the in-chat Locked container permission card without mutating `workspaces.is_locked`
 *      or `projects.is_locked`, while tracking `everGranted` so background Aux `memory_extract`
 *      permanently blocks outbound promotion to Persona General memory.
 */

module.exports = {
  id: '041_mem06_study_browsing',

  up(db) {
    const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
    if (!convCols.includes('browse_solier_enabled')) {
      db.exec('ALTER TABLE conversations ADD COLUMN browse_solier_enabled INTEGER DEFAULT NULL');
    }
    if (!convCols.includes('locked_container_grants')) {
      db.exec("ALTER TABLE conversations ADD COLUMN locked_container_grants TEXT NOT NULL DEFAULT '{}'");
    }
  },
};
