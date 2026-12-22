/**
 * Migration 034 — Account-Wide Usage Ledger v2 (U-06, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Rebuilds `usage_events` into a user-owned, account-wide ledger:
 *   - Adds `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
 *     (backfilled from `conversations.user_id`; any legacy orphan rows with
 *     no matching conversation/user are dropped so NOT NULL stays intact).
 *   - Changes `conversation_id` from `ON DELETE CASCADE` to `ON DELETE SET NULL`
 *     so deleting old chats preserves historical billed usage in the account ledger.
 *   - Adds `persona_id TEXT REFERENCES personas(id) ON DELETE SET NULL`
 *     (backfilled from `conversations.persona_id` when the persona row exists).
 *   - Adds `kind TEXT NOT NULL DEFAULT 'chat'` (backfilling existing `turn IS NULL`
 *     rows to `'background'` so prior Aux title/expression rows aren't mislabelled `'chat'`).
 *   - Adds multimodal/image columns: `image_input_tokens`, `image_output_tokens`,
 *     and `images_generated` (INTEGER DEFAULT 0).
 *   - Adds account-wide indexes on `(user_id, created_at)` and `(user_id, provider, model)`.
 *
 * Runs cleanly inside `migrate.js`'s transaction even with `foreign_keys = ON`
 * because `usage_events` is a leaf table (no other table references `usage_events.id`).
 */

/** @param {import('better-sqlite3').Database} db @param {string} table */
function hasTable(db, table) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

/** @param {import('better-sqlite3').Database} db @param {string} table */
function getColumnSet(db, table) {
  return new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name)
  );
}

/** @param {import('better-sqlite3').Database} db */
function isAlreadyV2(db, cols) {
  const required = [
    'user_id',
    'persona_id',
    'kind',
    'web_search_requests',
    'image_input_tokens',
    'image_output_tokens',
    'images_generated',
  ];
  if (!required.every((c) => cols.has(c))) return false;

  const fks = db.prepare(`PRAGMA foreign_key_list(usage_events)`).all();
  const convFk = fks.find((fk) => fk.table === 'conversations' && fk.from === 'conversation_id');
  return Boolean(convFk && String(convFk.on_delete || '').toUpperCase() === 'SET NULL');
}

/** @param {import('better-sqlite3').Database} db */
function ensureIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_events_conversation ON usage_events(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_usage_events_user_created ON usage_events(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_usage_events_user_model ON usage_events(user_id, provider, model);
  `);
}

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  if (!hasTable(db, 'usage_events')) return;

  const cols = getColumnSet(db, 'usage_events');
  if (isAlreadyV2(db, cols)) {
    ensureIndexes(db);
    return;
  }

  db.exec(`DROP TABLE IF EXISTS usage_events_v2`);
  db.exec(`
    CREATE TABLE usage_events_v2 (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id     TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      persona_id          TEXT REFERENCES personas(id) ON DELETE SET NULL,
      kind                TEXT NOT NULL DEFAULT 'chat',
      message_id          TEXT,
      turn                INTEGER,
      round               INTEGER NOT NULL,
      provider            TEXT NOT NULL,
      model               TEXT NOT NULL,
      input_tokens        INTEGER DEFAULT 0,
      output_tokens       INTEGER DEFAULT 0,
      cache_read          INTEGER DEFAULT 0,
      cache_write         INTEGER DEFAULT 0,
      thinking_tokens     INTEGER,
      web_search_requests INTEGER DEFAULT 0,
      image_input_tokens  INTEGER DEFAULT 0,
      image_output_tokens INTEGER DEFAULT 0,
      images_generated    INTEGER DEFAULT 0,
      aborted             INTEGER DEFAULT 0,
      output_partial      INTEGER DEFAULT 0,
      raw                 TEXT,
      created_at          INTEGER NOT NULL
    );
  `);

  const hasUserId = cols.has('user_id');
  const hasPersonaId = cols.has('persona_id');
  const hasKind = cols.has('kind');
  const hasWebSearch = cols.has('web_search_requests');
  const hasImgIn = cols.has('image_input_tokens');
  const hasImgOut = cols.has('image_output_tokens');
  const hasImgsGen = cols.has('images_generated');
  const hasPersonasTable = hasTable(db, 'personas');

  const userExpr = hasUserId ? 'COALESCE(u.user_id, c.user_id)' : 'c.user_id';
  const personaJoin = hasPersonasTable
    ? (hasPersonaId
      ? 'LEFT JOIN personas p ON p.id = COALESCE(u.persona_id, c.persona_id)'
      : 'LEFT JOIN personas p ON p.id = c.persona_id')
    : '';
  const personaExpr = hasPersonasTable ? 'p.id' : 'NULL';
  const kindExpr = hasKind
    ? "COALESCE(NULLIF(u.kind, ''), CASE WHEN u.turn IS NULL THEN 'background' ELSE 'chat' END)"
    : "CASE WHEN u.turn IS NULL THEN 'background' ELSE 'chat' END";
  const wsExpr = hasWebSearch ? 'COALESCE(u.web_search_requests, 0)' : '0';
  const imgInExpr = hasImgIn ? 'COALESCE(u.image_input_tokens, 0)' : '0';
  const imgOutExpr = hasImgOut ? 'COALESCE(u.image_output_tokens, 0)' : '0';
  const imgsGenExpr = hasImgsGen ? 'COALESCE(u.images_generated, 0)' : '0';

  db.exec(`
    INSERT INTO usage_events_v2 (
      id, user_id, conversation_id, persona_id, kind, message_id, turn, round,
      provider, model, input_tokens, output_tokens, cache_read, cache_write,
      thinking_tokens, web_search_requests, image_input_tokens, image_output_tokens,
      images_generated, aborted, output_partial, raw, created_at
    )
    SELECT
      u.id,
      usr.id,
      c.id,
      ${personaExpr},
      ${kindExpr},
      u.message_id,
      u.turn,
      u.round,
      u.provider,
      u.model,
      COALESCE(u.input_tokens, 0),
      COALESCE(u.output_tokens, 0),
      COALESCE(u.cache_read, 0),
      COALESCE(u.cache_write, 0),
      u.thinking_tokens,
      ${wsExpr},
      ${imgInExpr},
      ${imgOutExpr},
      ${imgsGenExpr},
      COALESCE(u.aborted, 0),
      COALESCE(u.output_partial, 0),
      u.raw,
      u.created_at
    FROM usage_events u
    LEFT JOIN conversations c ON c.id = u.conversation_id
    JOIN users usr ON usr.id = ${userExpr}
    ${personaJoin}
  `);

  db.exec(`
    DROP TABLE usage_events;
    ALTER TABLE usage_events_v2 RENAME TO usage_events;
  `);

  ensureIndexes(db);
}

module.exports = { up };
