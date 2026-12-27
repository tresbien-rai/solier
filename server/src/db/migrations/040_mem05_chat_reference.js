/**
 * Migration 040 — MEM-05 Chat Reference Capability & Multilingual Messages FTS5
 * (docs/design/MEMORY_SYSTEM_DESIGN.md D4, §3, §4)
 *
 * Adds:
 *   - `conversations.chat_reference_enabled`: tri-state per-chat capability override
 *       NULL = inherit persona default (OFF by default: `chat -> persona -> off`),
 *       1 = forced on, 0 = forced off.
 *   - `messages_fts` (`unicode61 remove_diacritics 2`) + `messages_trigram` (`trigram`)
 *       SQLite FTS5 virtual tables over `messages.content`, synchronized via
 *       `AFTER INSERT / UPDATE OF content / DELETE` triggers on `messages` (plus a
 *       defensive `AFTER DELETE ON conversations` cleanup trigger).
 *
 * Idempotent: checks `PRAGMA table_info(conversations)` before `ALTER TABLE`, uses
 * `IF NOT EXISTS` on all virtual tables/triggers, and backfills existing messages
 * whenever the FTS row count disagrees with `messages`.
 */

const CHAT_REFERENCE_FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    conversation_id UNINDEXED,
    content,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_trigram USING fts5(
    message_id UNINDEXED,
    conversation_id UNINDEXED,
    content,
    tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(message_id, conversation_id, content)
    VALUES (new.id, new.conversation_id, COALESCE(new.content, ''));
    INSERT INTO messages_trigram(message_id, conversation_id, content)
    VALUES (new.id, new.conversation_id, COALESCE(new.content, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_ad AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE message_id = old.id;
    DELETE FROM messages_trigram WHERE message_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_au AFTER UPDATE OF content ON messages BEGIN
    DELETE FROM messages_fts WHERE message_id = old.id;
    INSERT INTO messages_fts(message_id, conversation_id, content)
    VALUES (new.id, new.conversation_id, COALESCE(new.content, ''));
    DELETE FROM messages_trigram WHERE message_id = old.id;
    INSERT INTO messages_trigram(message_id, conversation_id, content)
    VALUES (new.id, new.conversation_id, COALESCE(new.content, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_conversations_messages_fts_ad AFTER DELETE ON conversations BEGIN
    DELETE FROM messages_fts WHERE conversation_id = old.id;
    DELETE FROM messages_trigram WHERE conversation_id = old.id;
END;
`;

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  if (!convCols.includes('chat_reference_enabled')) {
    db.exec('ALTER TABLE conversations ADD COLUMN chat_reference_enabled INTEGER DEFAULT NULL');
  }

  db.exec(CHAT_REFERENCE_FTS_DDL);

  // Backfill existing messages when migrating a populated DB (or heal out-of-sync counts).
  const msgCount = db.prepare('SELECT COUNT(*) AS c FROM messages').get()?.c || 0;
  const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM messages_fts').get()?.c || 0;
  const triCount = db.prepare('SELECT COUNT(*) AS c FROM messages_trigram').get()?.c || 0;
  if (msgCount > 0 && (ftsCount !== msgCount || triCount !== msgCount)) {
    db.exec(`
      DELETE FROM messages_fts;
      DELETE FROM messages_trigram;
      INSERT INTO messages_fts(message_id, conversation_id, content)
        SELECT id, conversation_id, COALESCE(content, '') FROM messages;
      INSERT INTO messages_trigram(message_id, conversation_id, content)
        SELECT id, conversation_id, COALESCE(content, '') FROM messages;
    `);
  }
}

module.exports = { up };
