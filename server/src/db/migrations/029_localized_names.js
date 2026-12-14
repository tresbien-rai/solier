/**
 * Migration 029 — Multilingual persona labels and user localized names
 *
 * Adds:
 *   - `personas.localized_meta` (TEXT DEFAULT '{}'): sparse JSON map
 *     `{ [locale]: { name?, roleLabel?, tagline? } }` for display localization
 *     and prompt alias hints.
 *   - `user_profile.localized_names` (TEXT DEFAULT '{}'): sparse JSON map
 *     `{ [locale]: string }` for user name localization and prompt aliases.
 *
 * Also backfills existing built-in starter Soli rows (`is_starter = 1`) that
 * have an empty `localized_meta` so existing users get Soli's translations
 * automatically without losing any custom edits.
 *
 * Idempotent: guarded by table + column existence checks.
 */

const SOLI_LOCALIZED_META = JSON.stringify({
  ko: { name: '솔리', roleLabel: '동반자', tagline: '창가에 늘 빈 의자 하나.' },
  ja: { name: 'ソリ', roleLabel: 'コンパニオン', tagline: '窓際にいつも空いた椅子を。' },
  'zh-Hans': { name: '索莉', roleLabel: '伙伴', tagline: '窗边总留着一把空椅子。' },
  'zh-Hant': { name: '索莉', roleLabel: '夥伴', tagline: '窗邊總留著一張空椅子。' },
  es: { roleLabel: 'Compañera', tagline: 'Siempre hay una silla libre junto a la ventana.' },
  fr: { roleLabel: 'Compagne', tagline: 'Toujours une chaise libre près de la fenêtre.' },
  de: { roleLabel: 'Begleiterin', tagline: 'Immer ein freier Stuhl am Fenster.' },
  'pt-BR': { roleLabel: 'Companheira', tagline: 'Sempre uma cadeira livre perto da janela.' },
  it: { roleLabel: 'Compagna', tagline: 'Sempre una sedia libera vicino alla finestra.' },
});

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
  if (hasTable(db, 'personas') && !hasColumn(db, 'personas', 'localized_meta')) {
    db.exec("ALTER TABLE personas ADD COLUMN localized_meta TEXT DEFAULT '{}'");
  }
  if (hasTable(db, 'user_profile') && !hasColumn(db, 'user_profile', 'localized_names')) {
    db.exec("ALTER TABLE user_profile ADD COLUMN localized_names TEXT DEFAULT '{}'");
  }
  if (
    hasTable(db, 'personas')
    && hasColumn(db, 'personas', 'localized_meta')
    && hasColumn(db, 'personas', 'is_starter')
  ) {
    db.prepare(`
      UPDATE personas
      SET localized_meta = ?
      WHERE is_starter = 1
        AND (localized_meta IS NULL OR localized_meta = '' OR localized_meta = '{}')
    `).run(SOLI_LOCALIZED_META);
  }
}

module.exports = { up };
