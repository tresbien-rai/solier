/**
 * Migration 035 — Sparse Per-Model Pricing Overrides (U-07, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Adds `settings.model_pricing` (TEXT, default '{}'): a sparse JSON map of user
 * rate overrides `{ [provider]: { [modelId]: { ...rateFields } } }`. Following
 * Solier's "Overrides, not copies" principle, untouched models track the
 * built-in `pricingCatalog` automatically, and resetting a model deletes its
 * override entry.
 *
 * Idempotent: guarded by table + column existence.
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
  if (!hasTable(db, 'settings')) return;
  if (!hasColumn(db, 'settings', 'model_pricing')) {
    db.exec(`ALTER TABLE settings ADD COLUMN model_pricing TEXT DEFAULT '{}'`);
  }
}

module.exports = { up };
