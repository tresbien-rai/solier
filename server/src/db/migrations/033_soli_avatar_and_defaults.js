/**
 * Migration 033 — Seed Soli built-in avatar/expressions & refreshed starter defaults (DF-06)
 *
 * Non-destructively upgrades existing built-in starter Soli rows (`is_starter = 1`):
 *   - Backfills `avatar_filename` with `builtin:soli/neutral.webp` when empty.
 *   - Backfills `expressions` with Soli's 15+1 `builtin:soli/*.webp` portrait set
 *     when no custom expression images were uploaded (or fills missing/unillustrated
 *     Soli slots without overwriting any user-uploaded `imageKey`).
 *   - Backfills `profile` (Full name `Soline Lumière`, gender, age, role, identity,
 *     language, appearance) when `profile` is still empty `{}` (plus localized
 *     `fullName` entries in `localized_meta`).
 *   - Upgrades untouched DF-01 starter prompt fields (`sections`, `traits`,
 *     `system_prompt`) and sets `model_config.timeAwarenessEnabled = true` when
 *     not previously configured.
 *
 * Idempotent: safe to run repeatedly and preserves any custom user edits.
 */

const {
  SOLI_BUILTIN_AVATAR,
  SOLI_DEFAULT_EXPRESSIONS,
  DEFAULT_STARTER_PERSONA,
} = require('../starterDefaults');

const LEGACY_DF01_PROMPT = "Keep answers clear and grounded, say when you're unsure, and match the pace of the conversation.";
const LEGACY_DF01_TRAITS_JSON = JSON.stringify({
  personality: [{ id: 'calm' }, { id: 'warm' }, { id: 'curious' }],
  speech: [{ id: 'conversational' }],
  expertise: [{ id: 'general_helper' }],
  relationship: [{ id: 'peer' }],
});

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

function parseJsonObj(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isEmptyObj(obj) {
  return !obj || typeof obj !== 'object' || Object.keys(obj).length === 0;
}

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  if (!hasTable(db, 'personas') || !hasColumn(db, 'personas', 'is_starter')) return;

  const cols = new Set(db.prepare('PRAGMA table_info(personas)').all().map((c) => c.name));
  const required = ['avatar_filename', 'expressions', 'profile', 'sections', 'traits', 'system_prompt', 'model_config', 'localized_meta', 'updated_at'];
  if (!required.every((c) => cols.has(c))) return;

  const rows = db.prepare('SELECT * FROM personas WHERE is_starter = 1').all();
  if (rows.length === 0) return;

  const update = db.prepare(`
    UPDATE personas
    SET avatar_filename = ?,
        expressions = ?,
        profile = ?,
        localized_meta = ?,
        sections = ?,
        traits = ?,
        system_prompt = ?,
        model_config = ?,
        updated_at = ?
    WHERE id = ?
  `);

  const timestamp = Date.now();

  for (const row of rows) {
    let changed = false;

    // 1. Main portrait
    let avatarFilename = row.avatar_filename || '';
    if (!avatarFilename) {
      avatarFilename = SOLI_BUILTIN_AVATAR;
      changed = true;
    }

    // 2. Expression portraits (preserve any custom user-uploaded imageKey or custom slots)
    const prevExprs = parseJsonObj(row.expressions);
    const hasCustomExprImages = Object.values(prevExprs).some(
      (e) => e && typeof e === 'object' && e.imageKey && !String(e.imageKey).startsWith('builtin:')
    );
    let nextExprs = { ...prevExprs };
    if (!hasCustomExprImages) {
      const merged = {};
      for (const [name, def] of Object.entries(SOLI_DEFAULT_EXPRESSIONS)) {
        merged[name] = { ...def };
      }
      // Keep any extra custom-named slots the user added beyond default emoji slots
      for (const [name, prev] of Object.entries(prevExprs)) {
        if (!Object.prototype.hasOwnProperty.call(merged, name) && name !== 'thinking' && name !== 'generating') {
          merged[name] = prev;
        }
      }
      if (JSON.stringify(merged) !== JSON.stringify(prevExprs)) {
        nextExprs = merged;
        changed = true;
      }
    } else {
      for (const [name, def] of Object.entries(SOLI_DEFAULT_EXPRESSIONS)) {
        const cur = nextExprs[name];
        if (!cur || !cur.imageKey) {
          nextExprs[name] = { emoji: (cur && cur.emoji) || def.emoji, imageKey: def.imageKey };
          changed = true;
        }
      }
    }

    // 3. Profile & localized full names
    let profile = parseJsonObj(row.profile);
    if (isEmptyObj(profile)) {
      profile = { ...DEFAULT_STARTER_PERSONA.profile };
      changed = true;
    }

    const localizedMeta = parseJsonObj(row.localized_meta);
    if (profile.fullName === DEFAULT_STARTER_PERSONA.profile.fullName) {
      for (const loc of ['ko', 'ja', 'zh-Hans', 'zh-Hant']) {
        const defLoc = DEFAULT_STARTER_PERSONA.localizedMeta[loc];
        if (!defLoc || !defLoc.fullName) continue;
        if (!localizedMeta[loc] || typeof localizedMeta[loc] !== 'object') {
          localizedMeta[loc] = { ...defLoc };
          changed = true;
        } else if (!localizedMeta[loc].fullName) {
          localizedMeta[loc] = { ...localizedMeta[loc], fullName: defLoc.fullName };
          changed = true;
        }
      }
    }

    // 4. Sections, traits, and General guidance (only when still matching untouched DF-01 defaults)
    let sections = parseJsonObj(row.sections);
    let traits = parseJsonObj(row.traits);
    let systemPrompt = typeof row.system_prompt === 'string' ? row.system_prompt : '';

    const isUntouchedDf01Prompt =
      isEmptyObj(sections)
      && (systemPrompt === '' || systemPrompt === LEGACY_DF01_PROMPT)
      && (isEmptyObj(traits) || JSON.stringify(traits) === LEGACY_DF01_TRAITS_JSON);

    if (isUntouchedDf01Prompt) {
      sections = { ...DEFAULT_STARTER_PERSONA.sections };
      traits = JSON.parse(JSON.stringify(DEFAULT_STARTER_PERSONA.traits));
      systemPrompt = DEFAULT_STARTER_PERSONA.systemPrompt;
      changed = true;
    }

    // 5. Time awareness default
    const modelConfig = parseJsonObj(row.model_config);
    if (modelConfig.timeAwarenessEnabled === undefined) {
      modelConfig.timeAwarenessEnabled = true;
      if (!modelConfig.mode) modelConfig.mode = 'shared';
      changed = true;
    }

    if (changed) {
      update.run(
        avatarFilename,
        JSON.stringify(nextExprs),
        JSON.stringify(profile),
        JSON.stringify(localizedMeta),
        JSON.stringify(sections),
        JSON.stringify(traits),
        systemPrompt,
        JSON.stringify(modelConfig),
        timestamp,
        row.id
      );
    }
  }
}

module.exports = { up };
