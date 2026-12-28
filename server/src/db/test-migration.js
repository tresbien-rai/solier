/**
 * Migration Test
 *
 * Verifies migration 001 against a legacy-shaped database (pre-Workspace
 * Restructure): no workspace_id columns, projects/conversations seeded the old
 * way. Asserts the backfill produces the intended hierarchy and is idempotent.
 *
 * Runs on an isolated in-memory DB — does NOT touch the app database.
 * Run with: node src/db/test-migration.js
 */

const Database = require('better-sqlite3');
const crypto = require('node:crypto');
const { runMigrations } = require('./migrate');

console.log('='.repeat(60));
console.log('Migration Test (001_workspaces)');
console.log('='.repeat(60));

const uuid = () => crypto.randomUUID();
let failures = 0;
function check(label, cond) {
  console.log(`   ${cond ? '✓' : '✗'} ${label}`);
  if (!cond) failures++;
}

const db = new Database(':memory:');

try {
  // --- Build a LEGACY schema (no workspace_id anywhere) ---------------------
  // projects/conversations are intentionally missing workspace_id; the
  // `workspaces` table exists because in production schema.sql runs first.
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY);
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      instructions TEXT DEFAULT '', drive_folder_id TEXT DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, persona_id TEXT,
      project_id TEXT, title TEXT DEFAULT 'New Chat',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      instructions TEXT DEFAULT '', drive_folder_id TEXT DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    -- Legacy settings shape (pre-WR-12: no current_model_config) so
    -- migration 002 is exercised too.
    CREATE TABLE settings (
      id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL,
      avatar_size TEXT DEFAULT 'medium', avatar_position TEXT DEFAULT 'top-right',
      show_avatar INTEGER DEFAULT 1, custom_models TEXT DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    -- Legacy messages shape (pre-WR-14: no model column) so migration 003
    -- is exercised too.
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT DEFAULT '', attachments TEXT DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    -- Legacy personas shape (before 008/015/016: no tagline, sections or
    -- traits) so the persona column migrations are exercised too.
    CREATE TABLE personas (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      system_prompt TEXT DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    -- Legacy conversation_files shape with unused last_touched_turn (dropped in 019).
    CREATE TABLE conversation_files (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, filename TEXT NOT NULL,
      mime_type TEXT DEFAULT '', size_bytes INTEGER DEFAULT 0,
      drive_file_id TEXT DEFAULT '', last_touched_turn INTEGER,
      created_at INTEGER NOT NULL
    );
    -- Legacy user_profile shape (before 020: no details column).
    CREATE TABLE user_profile (
      user_id TEXT PRIMARY KEY,
      preferred_name TEXT DEFAULT '',
      sections TEXT DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    -- Legacy usage_events shape (before 021: no web_search_requests column).
    CREATE TABLE usage_events (
      id TEXT PRIMARY KEY, conversation_id TEXT, message_id TEXT,
      turn INTEGER, round INTEGER NOT NULL, provider TEXT NOT NULL,
      model TEXT NOT NULL, input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0,
      cache_write INTEGER DEFAULT 0, thinking_tokens INTEGER,
      aborted INTEGER DEFAULT 0, output_partial INTEGER DEFAULT 0,
      raw TEXT, created_at INTEGER NOT NULL
    );
  `);

  // --- Seed legacy data -----------------------------------------------------
  // userA: 2 projects, + a project chat per project + one unfiled chat.
  // userB: no projects, just one unfiled chat (should get NO workspace).
  const t = Date.now();
  const userA = uuid();
  const userB = uuid();
  const p1 = uuid();
  const p2 = uuid();
  const cP1 = uuid();   // chat in p1
  const cP2 = uuid();   // chat in p2
  const cUnfiledA = uuid();
  const cUnfiledB = uuid();

  db.prepare('INSERT INTO users (id) VALUES (?)').run(userA);
  db.prepare('INSERT INTO users (id) VALUES (?)').run(userB);

  const insProj = db.prepare('INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  insProj.run(p1, userA, 'Proj One', t, t);
  insProj.run(p2, userA, 'Proj Two', t, t);

  const insConv = db.prepare('INSERT INTO conversations (id, user_id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  insConv.run(cP1, userA, p1, 'In P1', t, t);
  insConv.run(cP2, userA, p2, 'In P2', t, t);
  insConv.run(cUnfiledA, userA, null, 'Unfiled A', t, t);
  insConv.run(cUnfiledB, userB, null, 'Unfiled B', t, t);

  const legacyPersona = uuid();
  db.prepare('INSERT INTO personas (id, user_id, name, system_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(legacyPersona, userA, 'Legacy', 'You are helpful.', t, t);
  db.prepare('UPDATE conversations SET persona_id = ? WHERE id = ?').run(legacyPersona, cP1);

  const legacyMsgEn = uuid();
  const legacyMsgCjk = uuid();
  const insLegacyMsg = db.prepare(
    'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  insLegacyMsg.run(legacyMsgEn, cP1, 'user', 'Legacy pre-040 message about Shinkansen reservations', t);
  insLegacyMsg.run(legacyMsgCjk, cP1, 'assistant', '교토 대나무숲 일정과 嵐山の竹林 안내입니다.', t + 1);

  const legacyUsageChat = uuid();
  const legacyUsageAux = uuid();
  const legacyUsageOrphan = uuid();
  const insLegacyUsage = db.prepare(`
    INSERT INTO usage_events (id, conversation_id, turn, round, provider, model, input_tokens, output_tokens, created_at)
    VALUES (?, ?, ?, 0, 'anthropic', 'claude-sonnet-4-6', ?, ?, ?)
  `);
  insLegacyUsage.run(legacyUsageChat, cP1, 1, 120, 40, t);
  insLegacyUsage.run(legacyUsageAux, cUnfiledA, null, 80, 8, t + 1);
  insLegacyUsage.run(legacyUsageOrphan, null, null, 50, 5, t + 2);

  db.prepare('INSERT INTO settings (id, user_id, show_avatar, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(uuid(), userA, 1, t, t);
  db.prepare('INSERT INTO settings (id, user_id, show_avatar, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(uuid(), userB, 0, t, t);

  // --- Run migrations -------------------------------------------------------
  console.log('\n1. Running migrations...');
  const applied = runMigrations(db);
  check(`001_workspaces applied (got: ${applied.join(', ') || 'none'})`, applied.includes('001_workspaces'));

  // --- Assert backfill ------------------------------------------------------
  console.log('\n2. Asserting backfill...');
  const workspacesA = db.prepare('SELECT * FROM workspaces WHERE user_id = ?').all(userA);
  check('userA got exactly one default workspace', workspacesA.length === 1);
  const wsA = workspacesA[0];
  check('default workspace named "General"', wsA && wsA.name === 'General');

  const workspacesB = db.prepare('SELECT * FROM workspaces WHERE user_id = ?').all(userB);
  check('userB (no projects) got NO workspace', workspacesB.length === 0);

  const proj1 = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(p1);
  const proj2 = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(p2);
  check('project P1 attached to default workspace', proj1.workspace_id === wsA.id);
  check('project P2 attached to default workspace', proj2.workspace_id === wsA.id);

  const conv = (id) => db.prepare('SELECT workspace_id, project_id FROM conversations WHERE id = ?').get(id);
  check('chat in P1 inherited workspace', conv(cP1).workspace_id === wsA.id);
  check('chat in P2 inherited workspace', conv(cP2).workspace_id === wsA.id);
  check('unfiled chat A stays unfiled', conv(cUnfiledA).workspace_id === null);
  check('unfiled chat B stays unfiled', conv(cUnfiledB).workspace_id === null);

  // --- Assert 002 (current_model_config column) -------------------------------
  check('002_current_model_config applied', applied.includes('002_current_model_config'));
  const settingsCols = db.prepare('PRAGMA table_info(settings)').all().map(c => c.name);
  check('settings.current_model_config column added', settingsCols.includes('current_model_config'));
  check('017_aux_expressions applied', applied.includes('017_aux_expressions'));
  check('settings.aux_expressions column added', settingsCols.includes('aux_expressions'));

  // --- Assert 003 (messages.model column) --------------------------------------
  check('003_message_model applied', applied.includes('003_message_model'));
  const messageCols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  check('messages.model column added', messageCols.includes('model'));

  // --- Assert 004 (conversations.tools_enabled column) -------------------------
  // The fixture's conversations table is the legacy (pre-Track A) shape, so
  // the migration is exercised, and the column must arrive nullable (NULL =
  // inherit the persona base).
  check('004_conversation_tools applied', applied.includes('004_conversation_tools'));
  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
  check('conversations.tools_enabled column added', convCols.includes('tools_enabled'));

  // 016: persona traits (PT-04). An existing persona arrives with nothing
  // picked and its own text untouched, so it assembles exactly as before.
  check('016_persona_traits applied', applied.includes('016_persona_traits'));
  check('018_persona_profile applied', applied.includes('018_persona_profile'));
  const legacyRow = db.prepare('SELECT * FROM personas WHERE id = ?').get(legacyPersona);
  check('personas.traits column added, defaulting to {}', legacyRow.traits === '{}');
  check('personas.profile column added, defaulting to {}', legacyRow.profile === '{}');
  check('019_drop_last_touched_turn applied', applied.includes('019_drop_last_touched_turn'));
  const cfCols = db.prepare('PRAGMA table_info(conversation_files)').all().map(c => c.name);
  check('conversation_files.last_touched_turn dropped', !cfCols.includes('last_touched_turn'));
  check('020_user_profile_details applied', applied.includes('020_user_profile_details'));
  const upCols = db.prepare('PRAGMA table_info(user_profile)').all().map(c => c.name);
  check('user_profile.details column added', upCols.includes('details'));
  check('021_web_search applied', applied.includes('021_web_search'));
  const usageCols = db.prepare('PRAGMA table_info(usage_events)').all().map(c => c.name);
  check('conversations.web_search_enabled column added', convCols.includes('web_search_enabled'));
  check('messages.sources column added', messageCols.includes('sources'));
  check('usage_events.web_search_requests column added', usageCols.includes('web_search_requests'));
  check('022_message_timezone applied', applied.includes('022_message_timezone'));
  check('messages.timezone column added', messageCols.includes('timezone'));
  check('023_image_generation applied', applied.includes('023_image_generation'));
  check('settings.image_model column added', settingsCols.includes('image_model'));
  check('conversations.image_gen_enabled column added', convCols.includes('image_gen_enabled'));
  check('024_active_media_turns applied', applied.includes('024_active_media_turns'));
  check('settings.active_media_turns column added', settingsCols.includes('active_media_turns'));
  check('025_pinned_conversations applied', applied.includes('025_pinned_conversations'));
  check('conversations.pinned_at column added', convCols.includes('pinned_at'));
  const personaCols = db.prepare('PRAGMA table_info(personas)').all().map(c => c.name);
  check('026_starter_persona_flag applied', applied.includes('026_starter_persona_flag'));
  check('personas.is_starter column added', personaCols.includes('is_starter'));
  const messageColsAfter = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  check('027_message_meta applied', applied.includes('027_message_meta'));
  check('messages.meta column added', messageColsAfter.includes('meta'));
  const settingsColsAfter = db.prepare('PRAGMA table_info(settings)').all().map(c => c.name);
  check('028_ui_language applied', applied.includes('028_ui_language'));
  check('settings.ui_language column added', settingsColsAfter.includes('ui_language'));
  const upColsAfter = db.prepare('PRAGMA table_info(user_profile)').all().map(c => c.name);
  check('029_localized_names applied', applied.includes('029_localized_names'));
  check('personas.localized_meta column added', personaCols.includes('localized_meta'));
  check('user_profile.localized_names column added', upColsAfter.includes('localized_names'));
  check('030_avatar_modes_and_user_avatar applied', applied.includes('030_avatar_modes_and_user_avatar'));
  check('settings.avatar_mode column added', settingsColsAfter.includes('avatar_mode'));
  check('settings.inline_avatar_size column added', settingsColsAfter.includes('inline_avatar_size'));
  check('settings.stage_avatar_size column added', settingsColsAfter.includes('stage_avatar_size'));
  check('settings.avatar_scroll_sync column added', settingsColsAfter.includes('avatar_scroll_sync'));
  check('user_profile.avatar_filename column added', upColsAfter.includes('avatar_filename'));
  check('031_localized_full_names applied', applied.includes('031_localized_full_names'));
  check('user_profile.localized_full_names column added', upColsAfter.includes('localized_full_names'));
  check('032_working_expression applied', applied.includes('032_working_expression'));

  // Verify 032 data transformation directly on a personas table that has `expressions`
  {
    const exprDb = new Database(':memory:');
    exprDb.exec(`
      CREATE TABLE personas (
        id TEXT PRIMARY KEY,
        expressions TEXT DEFAULT '{}'
      );
    `);
    const pid = 'persona-032-check';
    exprDb.prepare('INSERT INTO personas (id, expressions) VALUES (?, ?)').run(
      pid,
      JSON.stringify({
        neutral: { emoji: '😊', imageKey: '' },
        generating: { emoji: '💭', imageKey: `${pid}_expr_generating.webp` },
      })
    );
    require('./migrations/032_working_expression').up(exprDb);
    const migrated = JSON.parse(exprDb.prepare('SELECT expressions FROM personas WHERE id = ?').get(pid).expressions);
    check(
      '032 renames expressions.generating -> working and rewrites imageKey',
      !Object.prototype.hasOwnProperty.call(migrated, 'generating')
        && migrated.working?.emoji === '💭'
        && migrated.working?.imageKey === `${pid}_expr_working.webp`
    );
    exprDb.close();
  }
  check('033_soli_avatar_and_defaults applied', applied.includes('033_soli_avatar_and_defaults'));

  // Verify 033 non-destructively upgrades untouched DF-01 Soli rows while preserving custom edits
  {
    const soliDb = new Database(':memory:');
    soliDb.exec(`
      CREATE TABLE personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        localized_meta TEXT DEFAULT '{}',
        system_prompt TEXT DEFAULT '',
        sections TEXT DEFAULT '{}',
        traits TEXT DEFAULT '{}',
        profile TEXT DEFAULT '{}',
        avatar_filename TEXT DEFAULT '',
        expressions TEXT DEFAULT '{}',
        model_config TEXT DEFAULT '{}',
        is_starter INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    const untouchedId = 'soli-untouched';
    const customId = 'soli-customized';
    soliDb.prepare(`
      INSERT INTO personas (id, name, localized_meta, system_prompt, sections, traits, profile, avatar_filename, expressions, model_config, is_starter, updated_at)
      VALUES (?, 'Soli', ?, ?, '{}', ?, '{}', '', '{}', '{"mode":"shared"}', 1, 1000)
    `).run(
      untouchedId,
      JSON.stringify({ ko: { name: '솔리', roleLabel: '동반자', tagline: '창가에 늘 빈 의자 하나.' } }),
      "Keep answers clear and grounded, say when you're unsure, and match the pace of the conversation.",
      JSON.stringify({
        personality: [{ id: 'calm' }, { id: 'warm' }, { id: 'curious' }],
        speech: [{ id: 'conversational' }],
        expertise: [{ id: 'general_helper' }],
        relationship: [{ id: 'peer' }],
      })
    );
    soliDb.prepare(`
      INSERT INTO personas (id, name, localized_meta, system_prompt, sections, traits, profile, avatar_filename, expressions, model_config, is_starter, updated_at)
      VALUES (?, 'My Soli', '{}', 'My custom Soli prompt', '{"personality":"Custom"}', '{}', '{"fullName":"Custom Name"}', 'custom_soli_avatar.png', ?, '{"mode":"shared","timeAwarenessEnabled":false}', 1, 1000)
    `).run(
      customId,
      JSON.stringify({ happy: { emoji: '😄', imageKey: 'custom_soli_expr_happy.png' } })
    );

    require('./migrations/033_soli_avatar_and_defaults').up(soliDb);

    const upUntouched = soliDb.prepare('SELECT * FROM personas WHERE id = ?').get(untouchedId);
    const upExprs = JSON.parse(upUntouched.expressions);
    const upProfile = JSON.parse(upUntouched.profile);
    const upMeta = JSON.parse(upUntouched.localized_meta);
    const upSections = JSON.parse(upUntouched.sections);
    const upModelCfg = JSON.parse(upUntouched.model_config);
    check(
      '033 upgrades untouched DF-01 Soli with builtin avatar, 16 expressions, Soline Lumière profile, sections, and timeAwarenessEnabled',
      upUntouched.avatar_filename === 'builtin:soli/neutral.webp'
        && Object.keys(upExprs).length === 16
        && upExprs.working?.imageKey === 'builtin:soli/working.webp'
        && upProfile.fullName === 'Soline Lumière'
        && upMeta.ko?.fullName === '솔린 뤼미에르'
        && Boolean(upSections.backstory)
        && upModelCfg.timeAwarenessEnabled === true
    );

    const upCustom = soliDb.prepare('SELECT * FROM personas WHERE id = ?').get(customId);
    const customExprs = JSON.parse(upCustom.expressions);
    const customProfile = JSON.parse(upCustom.profile);
    const customModelCfg = JSON.parse(upCustom.model_config);
    check(
      '033 preserves custom Soli avatar, uploaded expression art, custom prompt/profile, and explicit timeAwarenessEnabled:false',
      upCustom.avatar_filename === 'custom_soli_avatar.png'
        && customExprs.happy?.imageKey === 'custom_soli_expr_happy.png'
        && customExprs.working?.imageKey === 'builtin:soli/working.webp'
        && upCustom.system_prompt === 'My custom Soli prompt'
        && customProfile.fullName === 'Custom Name'
        && customModelCfg.timeAwarenessEnabled === false
    );
    soliDb.close();
  }
  const settingsRowA = db.prepare('SELECT avatar_mode, inline_avatar_size, stage_avatar_size, avatar_scroll_sync FROM settings WHERE user_id = ?').get(userA);
  const settingsRowB = db.prepare('SELECT avatar_mode FROM settings WHERE user_id = ?').get(userB);
  check('030 backfilled show_avatar=1 to avatar_mode=stage with defaults',
    settingsRowA.avatar_mode === 'stage' && settingsRowA.inline_avatar_size === 'large' && settingsRowA.stage_avatar_size === 'medium' && settingsRowA.avatar_scroll_sync === 1);
  check('030 backfilled show_avatar=0 to avatar_mode=off',
    settingsRowB.avatar_mode === 'off');
  check('an existing persona keeps its prompt and sections', legacyRow.system_prompt === 'You are helpful.' && legacyRow.sections === '{}');
  check('existing chats default to NULL (inherit)',
    db.prepare('SELECT tools_enabled FROM conversations WHERE id = ?').get(cP1).tools_enabled === null);

  // --- Assert 034 (usage_events v2 account-wide ledger) ---------------------
  check('034_usage_ledger_v2 applied', applied.includes('034_usage_ledger_v2'));
  check(
    'usage_events v2 columns present (user_id, persona_id, kind, image_input_tokens, image_output_tokens, images_generated)',
    ['user_id', 'persona_id', 'kind', 'image_input_tokens', 'image_output_tokens', 'images_generated'].every((c) => usageCols.includes(c))
  );
  const migratedChatUsage = db.prepare('SELECT * FROM usage_events WHERE id = ?').get(legacyUsageChat);
  const migratedAuxUsage = db.prepare('SELECT * FROM usage_events WHERE id = ?').get(legacyUsageAux);
  const migratedOrphanUsage = db.prepare('SELECT * FROM usage_events WHERE id = ?').get(legacyUsageOrphan);
  check(
    '034 backfills chat row with user_id, persona_id, and kind=chat',
    migratedChatUsage
      && migratedChatUsage.user_id === userA
      && migratedChatUsage.persona_id === legacyPersona
      && migratedChatUsage.kind === 'chat'
  );
  check(
    '034 backfills turn=NULL row with user_id and kind=background',
    migratedAuxUsage && migratedAuxUsage.user_id === userA && migratedAuxUsage.kind === 'background'
  );
  check('034 drops unattributable orphan usage row cleanly', !migratedOrphanUsage);
  const usageFks = db.prepare('PRAGMA foreign_key_list(usage_events)').all();
  const convFk = usageFks.find((fk) => fk.table === 'conversations' && fk.from === 'conversation_id');
  check('034 sets conversation_id FK on_delete to SET NULL', Boolean(convFk && convFk.on_delete === 'SET NULL'));
  check('035_model_pricing applied', applied.includes('035_model_pricing'));
  check('settings.model_pricing column added, defaulting to {}', settingsCols.includes('model_pricing') && db.prepare('SELECT model_pricing FROM settings WHERE user_id = ?').get(userA).model_pricing === '{}');
  check('037_memory_library applied', applied.includes('037_memory_library'));
  const memTopicCols = db.prepare('PRAGMA table_info(memory_topics)').all().map((c) => c.name);
  check(
    '037 creates memory_topics (incl. v2 subject_persona_id), memory_revisions, and FTS5 tables',
    memTopicCols.includes('subject_persona_id')
      && memTopicCols.includes('updated_by_persona_id')
      && Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_revisions'").get())
      && Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_topics_fts'").get())
      && Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_topics_trigram'").get())
  );
  check('038_memory_index_and_toggle applied', applied.includes('038_memory_index_and_toggle'));
  const convCols038 = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  check(
    '038 adds memory_enabled and memory_index_snapshot to conversations',
    convCols038.includes('memory_enabled') && convCols038.includes('memory_index_snapshot')
  );
  check('039_mem04_writer_and_tidy applied', applied.includes('039_mem04_writer_and_tidy'));
  const settingsCols039 = db.prepare('PRAGMA table_info(settings)').all().map((c) => c.name);
  check(
    '039 adds memory_write_mode, memory_auto_tidy, memory_tidy_state to settings and memory_extracted_msg_id to conversations',
    settingsCols039.includes('memory_write_mode')
      && settingsCols039.includes('memory_auto_tidy')
      && settingsCols039.includes('memory_tidy_state')
      && convCols038.includes('memory_extracted_msg_id')
  );
  check('040_mem05_chat_reference applied', applied.includes('040_mem05_chat_reference'));
  const convCols040 = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  const ftsBackfilledEn = db.prepare(
    'SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?'
  ).all('"Shinkansen"*');
  const triBackfilledCjk = db.prepare(
    'SELECT message_id FROM messages_trigram WHERE messages_trigram MATCH ?'
  ).all('"대나무숲"');
  check(
    '040 adds chat_reference_enabled to conversations, creates messages_fts + messages_trigram, and backfills pre-existing messages',
    convCols040.includes('chat_reference_enabled')
      && Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'").get())
      && Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_trigram'").get())
      && ftsBackfilledEn.some((r) => r.message_id === legacyMsgEn)
      && triBackfilledCjk.some((r) => r.message_id === legacyMsgCjk)
  );
  check('041_mem06_study_browsing applied', applied.includes('041_mem06_study_browsing'));
  const convCols041 = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  check(
    '041 adds browse_solier_enabled and locked_container_grants to conversations',
    convCols041.includes('browse_solier_enabled')
      && convCols041.includes('locked_container_grants')
      && db.prepare('SELECT locked_container_grants FROM conversations WHERE id = ?').get(cP1).locked_container_grants === '{}'
  );
  check('042_retired_personas applied', applied.includes('042_retired_personas'));
  const personaCols042 = db.prepare('PRAGMA table_info(personas)').all().map((c) => c.name);
  check('042 adds retired_at to personas', personaCols042.includes('retired_at'));

  // Production boot-order guard: `connection.js` runs `schema.sql` BEFORE
  // `runMigrations(db)`. Confirm a real pre-034 database (with full `users`,
  // `conversations`, and legacy `usage_events` lacking `user_id`) boots cleanly
  // through `db.exec(schemaSql)` followed by `runMigrations(db)`.
  {
    const fs = require('node:fs');
    const path = require('node:path');
    const bootDb = new Database(':memory:');
    bootDb.pragma('foreign_keys = ON');
    const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    // Seed pre-034 `usage_events` first so `CREATE TABLE IF NOT EXISTS usage_events`
    // in `schema.sql` leaves the legacy column set in place until migration 034 runs.
    bootDb.exec(`
      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY,
        conversation_id TEXT,
        message_id TEXT,
        turn INTEGER,
        round INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read INTEGER DEFAULT 0,
        cache_write INTEGER DEFAULT 0,
        thinking_tokens INTEGER,
        web_search_requests INTEGER DEFAULT 0,
        aborted INTEGER DEFAULT 0,
        output_partial INTEGER DEFAULT 0,
        raw TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    bootDb.exec(schemaSql);
    runMigrations(bootDb);
    const bootIdx = bootDb.prepare(`PRAGMA index_list(usage_events)`).all().map((i) => i.name);
    check(
      'schema.sql followed by runMigrations upgrades pre-034 usage_events and builds user indexes cleanly',
      bootIdx.includes('idx_usage_events_user_created') && bootIdx.includes('idx_usage_events_user_model')
    );
    bootDb.close();
  }

  // --- Assert idempotency ---------------------------------------------------
  console.log('\n3. Asserting idempotency...');
  const applied2 = runMigrations(db);
  check('second run applies nothing', applied2.length === 0);
  const workspaceCount = db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n;
  check('no duplicate workspaces created', workspaceCount === 1);

  console.log('\n' + '='.repeat(60));
  if (failures === 0) {
    console.log('All migration tests passed!');
    console.log('='.repeat(60) + '\n');
  } else {
    console.log(`${failures} migration assertion(s) FAILED`);
    console.log('='.repeat(60) + '\n');
    process.exit(1);
  }
} catch (err) {
  console.error('\n✗ Migration test failed:', err);
  process.exit(1);
} finally {
  db.close();
}
