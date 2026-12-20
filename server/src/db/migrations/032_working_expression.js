/**
 * Migration 032 — Rename reserved `generating` expression slot to `working` (DF-05)
 *
 * Updates stored `personas.expressions` JSON objects across existing personas:
 *   - Moves `expressions.generating` -> `expressions.working` (unless `working`
 *     already exists, in which case stale `generating` is dropped).
 *   - If `generating.imageKey` points to `{personaId}_expr_generating.{ext}` in
 *     `server/data/avatars/`, renames the file on disk to
 *     `{personaId}_expr_working.{ext}` and updates `imageKey`.
 *
 * Idempotent: safe to run multiple times or when `AVATARS_DIR` is empty/missing.
 */

const fs = require('fs');
const path = require('path');

const AVATARS_DIR = path.resolve(__dirname, '../../../data/avatars');

/** @param {import('better-sqlite3').Database} db @param {string} table */
function hasTable(db, table) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

/** @param {import('better-sqlite3').Database} db @param {string} table @param {string} column */
function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((col) => col.name === column);
}

/**
 * Rename `{personaId}_expr_generating.{ext}` -> `{personaId}_expr_working.{ext}`
 * when present on disk, returning the updated `imageKey`.
 * @param {string} personaId
 * @param {string} imageKey
 * @returns {string}
 */
function migrateGeneratingImageKey(personaId, imageKey) {
  if (typeof imageKey !== 'string' || !imageKey) return '';
  const oldPrefix = `${personaId}_expr_generating.`;
  if (!imageKey.startsWith(oldPrefix)) return imageKey;

  const ext = imageKey.slice(oldPrefix.length - 1); // includes leading '.'
  const nextKey = `${personaId}_expr_working${ext}`;
  try {
    const oldPath = path.join(AVATARS_DIR, imageKey);
    const nextPath = path.join(AVATARS_DIR, nextKey);
    if (fs.existsSync(oldPath) && !fs.existsSync(nextPath)) {
      fs.renameSync(oldPath, nextPath);
    }
  } catch {
    // Best-effort filesystem rename; DB key still updates consistently.
  }
  return nextKey;
}

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  if (!hasTable(db, 'personas') || !hasColumn(db, 'personas', 'expressions')) return;

  const rows = db.prepare('SELECT id, expressions FROM personas').all();
  const update = db.prepare('UPDATE personas SET expressions = ? WHERE id = ?');

  for (const row of rows) {
    if (!row.expressions) continue;
    let parsed;
    try {
      parsed = JSON.parse(row.expressions);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (!Object.prototype.hasOwnProperty.call(parsed, 'generating')) continue;

    const gen = parsed.generating;
    if (!Object.prototype.hasOwnProperty.call(parsed, 'working') && gen && typeof gen === 'object') {
      parsed.working = {
        ...gen,
        imageKey: migrateGeneratingImageKey(row.id, gen.imageKey || ''),
      };
    }
    delete parsed.generating;
    update.run(JSON.stringify(parsed), row.id);
  }
}

module.exports = { up };
