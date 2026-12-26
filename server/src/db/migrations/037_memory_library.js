/**
 * Migration 037 — MEM-02 Tiered Memory Library, Revisions & Multilingual FTS5
 * (docs/design/MEMORY_SYSTEM_DESIGN.md D1, D2, D3)
 *
 * Adds:
 *   - `memory_topics`: hybrid 3-tier topic-indexed memory & container notes store
 *     (Tier 1 Persona General, Tier 2 Container Shared, Tier 3 Container Personal,
 *     plus v2 `subject_persona_id` colleague-memory hook and subjective author columns).
 *   - `memory_revisions`: append-only snapshot & unified-diff log for revision
 *     inspection, version restore, and 1-click Undo.
 *   - `memory_topics_fts` (`unicode61 remove_diacritics 2`) + `memory_topics_trigram`
 *     (`trigram`) FTS5 virtual indexes kept in sync via `AFTER INSERT/UPDATE/DELETE`
 *     triggers on `memory_topics` (paired with parameterized `LIKE` fallback in DAL
 *     for 1–2 character CJK queries).
 *
 * Idempotent: all DDL uses `IF NOT EXISTS` and backfills FTS indexes if needed.
 */

const MEMORY_LIBRARY_DDL = `
CREATE TABLE IF NOT EXISTS memory_topics (
    id                      TEXT PRIMARY KEY,
    user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    persona_id              TEXT REFERENCES personas(id) ON DELETE CASCADE,
    workspace_id            TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id              TEXT REFERENCES projects(id) ON DELETE CASCADE,
    subject_persona_id      TEXT REFERENCES personas(id) ON DELETE SET NULL,
    slug                    TEXT NOT NULL,
    title                   TEXT NOT NULL,
    summary                 TEXT NOT NULL DEFAULT '',
    content                 TEXT NOT NULL DEFAULT '',
    created_by_type         TEXT NOT NULL DEFAULT 'user',
    created_by_persona_id   TEXT REFERENCES personas(id) ON DELETE SET NULL,
    updated_by_type         TEXT NOT NULL DEFAULT 'user',
    updated_by_persona_id   TEXT REFERENCES personas(id) ON DELETE SET NULL,
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_topics_user_updated ON memory_topics(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_topics_persona ON memory_topics(user_id, persona_id);
CREATE INDEX IF NOT EXISTS idx_memory_topics_workspace ON memory_topics(user_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_memory_topics_project ON memory_topics(user_id, project_id);

CREATE TABLE IF NOT EXISTS memory_revisions (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    topic_id            TEXT NOT NULL,
    conversation_id     TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    message_id          TEXT,
    turn                INTEGER,
    op                  TEXT NOT NULL,
    author_type         TEXT NOT NULL DEFAULT 'user',
    author_persona_id   TEXT REFERENCES personas(id) ON DELETE SET NULL,
    diff                TEXT NOT NULL DEFAULT '',
    prev_title          TEXT,
    prev_summary        TEXT,
    prev_content        TEXT,
    next_title          TEXT,
    next_summary        TEXT,
    next_content        TEXT,
    scope_snapshot      TEXT DEFAULT NULL,
    created_at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_topic ON memory_revisions(user_id, topic_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_revisions_conversation ON memory_revisions(conversation_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_topics_fts USING fts5(
    topic_id UNINDEXED,
    slug,
    title,
    summary,
    content,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_topics_trigram USING fts5(
    topic_id UNINDEXED,
    slug,
    title,
    summary,
    content,
    tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_memory_topics_ai AFTER INSERT ON memory_topics BEGIN
    INSERT INTO memory_topics_fts(topic_id, slug, title, summary, content)
    VALUES (new.id, new.slug, new.title, new.summary, new.content);
    INSERT INTO memory_topics_trigram(topic_id, slug, title, summary, content)
    VALUES (new.id, new.slug, new.title, new.summary, new.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_topics_ad AFTER DELETE ON memory_topics BEGIN
    DELETE FROM memory_topics_fts WHERE topic_id = old.id;
    DELETE FROM memory_topics_trigram WHERE topic_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_topics_au AFTER UPDATE OF slug, title, summary, content ON memory_topics BEGIN
    DELETE FROM memory_topics_fts WHERE topic_id = old.id;
    INSERT INTO memory_topics_fts(topic_id, slug, title, summary, content)
    VALUES (new.id, new.slug, new.title, new.summary, new.content);
    DELETE FROM memory_topics_trigram WHERE topic_id = old.id;
    INSERT INTO memory_topics_trigram(topic_id, slug, title, summary, content)
    VALUES (new.id, new.slug, new.title, new.summary, new.content);
END;
`;

/** @param {import('better-sqlite3').Database} db */
function up(db) {
  db.exec(MEMORY_LIBRARY_DDL);

  // Defensive sync in case rows existed prior to FTS creation.
  const topicCount = db.prepare('SELECT COUNT(*) AS c FROM memory_topics').get()?.c || 0;
  const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM memory_topics_fts').get()?.c || 0;
  if (topicCount > 0 && ftsCount !== topicCount) {
    db.exec(`
      DELETE FROM memory_topics_fts;
      DELETE FROM memory_topics_trigram;
      INSERT INTO memory_topics_fts(topic_id, slug, title, summary, content)
        SELECT id, slug, title, summary, content FROM memory_topics;
      INSERT INTO memory_topics_trigram(topic_id, slug, title, summary, content)
        SELECT id, slug, title, summary, content FROM memory_topics;
    `);
  }
}

module.exports = { up, MEMORY_LIBRARY_DDL };
