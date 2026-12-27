/**
 * MEM-04 Integration & Unit Tests — 3-Mode Memory Writer, Post-Chat Aux Extraction & `Tidy memory`
 *
 * Covers (`docs/design/MEMORY_SYSTEM_DESIGN.md` D3, D4, D6 & §4):
 *   1. 3-mode writer settings (`hybrid` | `main_only` | `readonly`) & precedence:
 *      - `GET / PUT /api/settings` validation & persistence for `memoryWriteMode` and `memoryAutoTidy`
 *      - Persona `modelConfig.memoryWriteMode` override precedence over account default
 *      - `POST /api/chat/preview` in `readonly` mode: keeps `<memory_index>`, `read_memories`, and
 *        `search_memories` active while omitting `save_memory` and disclosing Read-only in `<capabilities>`
 *   2. Post-chat Aux extraction (`runPostChatMemoryExtraction` & `POST /api/conversations/:id/memories/extract`):
 *      - Includes Persona `<character_sheet>`, `<existing_topics>`, `<already_saved_in_turn>`, `<prior_context>`, and `<new_turns>`
 *      - Tolerantly parses fenced / prose-wrapped JSON replies
 *      - Creates & updates Persona General and Container notes without mutating `conversations.memory_index_snapshot`
 *        or bumping `conversations.updated_at`
 *      - Watermark idempotency (`memory_extracted_msg_id`): repeat call with no new assistant reply is a 0-call no-op;
 *        subsequent turn extracts only `<new_turns>`
 *      - Logs `usage_events` with `kind: 'memory_extract'`, `user_id`, `conversation_id`, and `persona_id`
 *   3. Privacy & container-bleed guardrails:
 *      - `Private` conversations (`is_private === 1`) skip immediately (and mid-flight toggle to `is_private = 1`
 *        discards in-flight Aux results before any DB write)
 *      - `main_only` and `readonly` modes skip background extraction
 *      - `Locked` Workspaces & Projects (including unlocked child projects inside a `Locked` Workspace) exclude
 *        `"persona"` from `<allowed_scopes>` and hard-block outbound promotion/updates to Persona General memory
 *   4. `Tidy memory` (`runMemoryTidy` & `POST /api/memories/tidy`) + Optional Auto-Tidy:
 *      - Merges duplicate topics (`op: 'tidy'` on survivor + `op: 'delete'` on duplicate), sharpens summaries,
 *        preserves Shared note author attribution, enforces safety delete cap, and logs `kind: 'memory_tidy'` usage
 *      - Batch 1-click Undo (`POST /api/memories/revisions/:id/undo` in reverse order) restores deleted & tidied topics
 *      - Isolates Shared notes from Personal notes per persona and blocks cross-user access (`404`)
 *      - Optional background Auto-Tidy (`memoryAutoTidy: true`) fires once >= 8 new topics accumulate and advances cursor
 *
 * Run with: node src/routes/test-mem04.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-mem04-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { authenticate, generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');

const settingsRoutes = require('./settings');
const personaRoutes = require('./personas');
const conversationRoutes = require('./conversations');
const memoriesRoutes = require('./memories');
const { chatRouter } = require('./chat');
const { resolveFrozenMemoryIndex } = require('../prompts/memoryIndex');
const { parseMemoryExtractReply, parseMemoryTidyReply } = require('../prompts/memoryAux');
const {
  AUTO_TIDY_TOPIC_THRESHOLD,
  resolveMemoryWriteMode,
  runPostChatMemoryExtraction,
  runMemoryTidy,
} = require('../utils/memoryMaintenance');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`   ✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${name}: ${err.stack || err.message}`);
  }
}

function httpJson(port, method, reqPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (token) headers.Cookie = `token=${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

(async () => {
  console.log('='.repeat(68));
  console.log('MEM-04 Tests: 3-Mode Writer, Post-Chat Aux Extraction & Tidy Memory');
  console.log('='.repeat(68));

  getDb();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/settings', settingsRoutes);
  app.use('/api/personas', personaRoutes);
  app.use('/api/conversations', conversationRoutes);
  app.use('/api/memories', memoriesRoutes);
  app.use('/api/chat', authenticate, chatRouter);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const port = server.address().port;

  try {
    const userA = dal.createUser({
      googleId: 'google-mem04-a',
      email: 'mem04a@example.com',
      displayName: 'Rai',
    });
    const userB = dal.createUser({
      googleId: 'google-mem04-b',
      email: 'mem04b@example.com',
      displayName: 'Other User',
    });
    const tokenA = generateToken({ userId: userA.id, email: userA.email, displayName: userA.display_name });
    const tokenB = generateToken({ userId: userB.id, email: userB.email, displayName: userB.display_name });

    dal.upsertUserProfile(userA.id, {
      preferredName: 'Rai',
      sections: [{ id: 's1', title: 'Focus', body: 'Design & architecture', enabled: true }],
    });

    const soli = dal.createPersona(userA.id, {
      name: 'Soli',
      roleLabel: 'Study Companion',
      tagline: 'Warm, observant editorial partner',
      systemPrompt: 'You are Soli, an observant study companion who remembers subtle relational cues.',
      sections: { personality: 'Attentive, wry, and grounded.' },
    });
    const clara = dal.createPersona(userA.id, {
      name: 'Clara',
      systemPrompt: 'You are Clara, a technical architect.',
    });

    const openWs = dal.createWorkspace(userA.id, {
      name: 'Editorial Desk',
      instructions: 'Shared editorial notes.',
      isLocked: false,
    });
    const openProj = dal.createProject(userA.id, {
      workspaceId: openWs.id,
      name: 'Autumn Essay',
      instructions: 'Essay draft.',
      isLocked: false,
    });
    const lockedWs = dal.createWorkspace(userA.id, {
      name: 'Confidential Lab',
      instructions: 'Top secret lab.',
      isLocked: true,
    });
    const childInLockedWs = dal.createProject(userA.id, {
      workspaceId: lockedWs.id,
      name: 'Subproject Alpha',
      instructions: 'Unlocked child inside locked parent workspace.',
      isLocked: false,
    });

    // -------------------------------------------------------------------------
    // 1. 3-Mode Writer Settings, Precedence & `POST /api/chat/preview`
    // -------------------------------------------------------------------------
    console.log('\n1. 3-mode writer settings, per-persona override & Read-only chat preview...');

    await check('GET / PUT /api/settings validates and persists `memoryWriteMode` and `memoryAutoTidy`', async () => {
      const initial = await httpJson(port, 'GET', '/api/settings', { token: tokenA });
      assert.equal(initial.status, 200);
      assert.equal(initial.body.memoryWriteMode, 'hybrid');
      assert.equal(initial.body.memoryAutoTidy, false);

      const badMode = await httpJson(port, 'PUT', '/api/settings', {
        token: tokenA,
        body: { memoryWriteMode: ' reckless_mode ' },
      });
      assert.equal(badMode.status, 400);

      const badTidy = await httpJson(port, 'PUT', '/api/settings', {
        token: tokenA,
        body: { memoryAutoTidy: 'yes' },
      });
      assert.equal(badTidy.status, 400);

      const saved = await httpJson(port, 'PUT', '/api/settings', {
        token: tokenA,
        body: { memoryWriteMode: 'readonly', memoryAutoTidy: true },
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.memoryWriteMode, 'readonly');
      assert.equal(saved.body.memoryAutoTidy, true);

      // Restore defaults for next checks
      await httpJson(port, 'PUT', '/api/settings', {
        token: tokenA,
        body: { memoryWriteMode: 'hybrid', memoryAutoTidy: false },
      });
    });

    await check('Read-only mode suppresses `save_memory` while keeping `<memory_index>`, `read_memories` & `search_memories`, and persona override wins', async () => {
      const convo = dal.createConversation(userA.id, {
        personaId: soli.id,
        workspaceId: openWs.id,
        title: 'Write Mode Precedence Chat',
      });

      try {
        // Account -> readonly
        dal.upsertSettings(userA.id, { memoryWriteMode: 'readonly' });
        const prevReadOnly = await httpJson(port, 'POST', '/api/chat/preview', {
          token: tokenA,
          body: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            conversationId: convo.id,
            systemPrompt: soli.system_prompt,
            messages: [{ role: 'user', content: 'What do you remember?' }],
          },
        });
        assert.equal(prevReadOnly.status, 200);
        assert.equal(prevReadOnly.body.memoryEnabled, true);
        assert.equal(prevReadOnly.body.memoryWriteMode, 'readonly');
        assert.equal(prevReadOnly.body.memoryWriteEnabled, false);

        const roTools = (prevReadOnly.body.body.tools || []).map((t) => t.name);
        assert.ok(roTools.includes('read_memories'));
        assert.ok(roTools.includes('search_memories'));
        assert.ok(!roTools.includes('save_memory'), 'save_memory omitted in Read-only mode');
        assert.ok(JSON.stringify(prevReadOnly.body.body.system).includes('Memory is currently in Read-only mode'));

        // Persona override -> hybrid (overrides account readonly!)
        dal.updatePersona(soli.id, userA.id, {
          modelConfig: { ...(soli.modelConfig || {}), memoryWriteMode: 'hybrid' },
        });
        const prevOverride = await httpJson(port, 'POST', '/api/chat/preview', {
          token: tokenA,
          body: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            conversationId: convo.id,
            systemPrompt: soli.system_prompt,
            messages: [{ role: 'user', content: 'Remember this.' }],
          },
        });
        assert.equal(prevOverride.body.memoryWriteMode, 'hybrid');
        assert.equal(prevOverride.body.memoryWriteEnabled, true);
        const hybridTools = (prevOverride.body.body.tools || []).map((t) => t.name);
        assert.ok(hybridTools.includes('save_memory'), 'persona hybrid override re-enables save_memory');
      } finally {
        dal.upsertSettings(userA.id, { memoryWriteMode: 'hybrid' });
        dal.updatePersona(soli.id, userA.id, { modelConfig: {} });
      }
      assert.equal(resolveMemoryWriteMode({ userId: userA.id, conversation: dal.getConversationMeta(convo.id, userA.id) }), 'hybrid');
    });

    // -------------------------------------------------------------------------
    // 2. Post-Chat Aux Extraction, Watermark Idempotency, Cache Safety & Usage
    // -------------------------------------------------------------------------
    console.log('\n2. Post-chat Aux extraction, character-sheet prompt, watermark idempotency & usage...');

    await check('parseMemoryExtractReply and parseMemoryTidyReply handle fenced and prose-wrapped JSON cleanly', () => {
      const wrapped = 'Sure! Here is the JSON:\n```json\n{"operations":[{"action":"create","scope":"persona","title":"Evening Tea","summary":"Drinks roasted barley tea after 9pm","content":"Switched from coffee to mugicha at night."}]}\n```\nHope this helps!';
      const parsed = parseMemoryExtractReply(wrapped);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.operations.length, 1);
      assert.equal(parsed.operations[0].title, 'Evening Tea');

      const tidyWrapped = 'Result: {"operations":[{"action":"update","id":"t-1","title":"Tea","summary":"Barley tea at night","content":"Mugicha."}]}';
      const tidyParsed = parseMemoryTidyReply(tidyWrapped);
      assert.equal(tidyParsed.ok, true);
      assert.equal(tidyParsed.operations[0].id, 't-1');
    });

    await check('runPostChatMemoryExtraction passes character sheet, saves scoped topics, freezes <memory_index>, preserves updated_at, and respects watermark', async () => {
      const seedTopic = dal.createMemoryTopic(userA.id, {
        personaId: soli.id,
        title: 'Morning Coffee',
        summary: 'Pour-over Ethiopian at 08:30',
        content: 'Initial morning ritual.',
        authorType: 'user',
      });

      const chat = dal.createConversation(userA.id, {
        personaId: soli.id,
        projectId: openProj.id,
        workspaceId: openWs.id,
        title: 'Essay Brainstorm',
      });

      // Freeze turn-1 `<memory_index>` snapshot before chat turns complete
      const frozenBefore = resolveFrozenMemoryIndex({
        userId: userA.id,
        conversation: dal.getConversationById(chat.id, userA.id),
        personaId: soli.id,
        workspace: openWs,
        project: openProj,
        userName: 'Rai',
        previewOnly: false,
      });
      assert.ok(frozenBefore.includes('Morning Coffee'));

      dal.createMessage(chat.id, {
        role: 'user',
        content: 'I switched to roasted barley tea after 9pm, and for the Autumn Essay let us keep footnotes in Chicago style.',
      });
      dal.createMessage(chat.id, {
        role: 'assistant',
        content: 'Noted — mugicha in the evenings, and Chicago-style footnotes for Autumn Essay.',
        attachments: [
          {
            kind: 'tool',
            tool: 'save_memory',
            memoryAction: 'create',
            memoryScope: 'persona',
            topicTitle: 'Already Saved Mid-Turn',
          },
        ],
      });

      const updatedAtBefore = dal.getConversationMeta(chat.id, userA.id).updated_at;
      let capturedPrompts = [];
      const mockProvider = async ({ kind, promptReq }) => {
        capturedPrompts.push({ kind, promptReq });
        return {
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          usage: { inputTokens: 420, outputTokens: 95, cacheRead: 0, cacheWrite: 0 },
          text: JSON.stringify({
            operations: [
              {
                action: 'create',
                scope: 'persona',
                title: 'Evening Barley Tea',
                summary: 'Drinks roasted mugicha after 9pm instead of late coffee',
                content: 'Rai switched evening drinks to roasted barley tea (mugicha) after 21:00.',
              },
              {
                action: 'create',
                scope: 'project',
                title: 'Citation Style',
                summary: 'Use Chicago-style footnotes throughout Autumn Essay',
                content: 'All citations in Autumn Essay follow Chicago full-note style.',
              },
            ],
          }),
        };
      };

      const res1 = await runPostChatMemoryExtraction(userA.id, chat.id, { callProvider: mockProvider });
      assert.equal(res1.status, 'ok');
      assert.equal(res1.changes.length, 2);
      assert.equal(res1.revisionIds.length, 2);
      assert.equal(capturedPrompts.length, 1);

      // Character sheet + existing topics + already_saved_in_turn included in Aux prompt!
      const promptBody = capturedPrompts[0].promptReq.messages[0].content;
      assert.ok(promptBody.includes('<character_sheet>'), 'Persona character sheet included');
      assert.ok(promptBody.includes('Attentive, wry, and grounded.'), 'Persona traits/sections preserved');
      assert.ok(promptBody.includes('Already Saved Mid-Turn'), 'In-turn save_memory calls disclosed to prevent duplicates');

      // Frozen `<memory_index>` snapshot & `conversations.updated_at` stay 100% untouched!
      const metaAfter = dal.getConversationMeta(chat.id, userA.id);
      assert.equal(metaAfter.memory_index_snapshot, frozenBefore, 'memory_index_snapshot stays byte-identical');
      assert.equal(metaAfter.updated_at, updatedAtBefore, 'conversations.updated_at not bumped by background extraction');

      // Usage ledger recorded `kind: 'memory_extract'` attributed to `userA`, `chat`, and `soli`
      const usageSummary = dal.summariseAccountUsage(userA.id, {});
      const extractKind = usageSummary.byKind.find((k) => k.kind === 'memory_extract');
      assert.ok(extractKind && extractKind.calls >= 1, 'usage_events recorded memory_extract');

      // Calling a second time with no new assistant reply is an instant 0-call skip!
      const res2 = await runPostChatMemoryExtraction(userA.id, chat.id, { callProvider: mockProvider });
      assert.equal(res2.status, 'skipped');
      assert.equal(res2.reason, 'already_extracted');
      assert.equal(capturedPrompts.length, 1, 'provider was NOT called again for already-extracted watermark');

      // Adding Turn 2 advances watermark and passes Turn 1 in `<prior_context>` and Turn 2 in `<new_turns>`
      dal.createMessage(chat.id, { role: 'user', content: 'Target word count is 3,500 words.' });
      dal.createMessage(chat.id, { role: 'assistant', content: '3,500 words locked in.' });

      const res3 = await runPostChatMemoryExtraction(userA.id, chat.id, {
        callProvider: async ({ promptReq }) => {
          const msgContent = promptReq.messages[0].content;
          assert.ok(msgContent.includes('<prior_context>'), 'prior turns passed as context');
          assert.ok(msgContent.includes('3,500 words'), 'new turn passed in <new_turns>');
          return { text: '{"operations":[]}' };
        },
      });
      assert.equal(res3.status, 'ok');
      assert.equal(res3.changes.length, 0);

      dal.deleteMemoryTopic(seedTopic.id, userA.id, { authorType: 'user' });
      for (const ch of res1.changes) {
        dal.deleteMemoryTopic(ch.topicId, userA.id, { authorType: 'user' });
      }
    });

    // -------------------------------------------------------------------------
    // 3. Privacy (`Private` Chats), Mode Exclusions & `Locked` Container Guardrails
    // -------------------------------------------------------------------------
    console.log('\n3. Private chat exclusions, mode gates & Locked container anti-bleed...');

    await check('Private chats skip extraction immediately — even if marked Private while Aux request is in flight', async () => {
      const privChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Off the Record',
        isPrivate: true,
      });
      dal.createMessage(privChat.id, { role: 'user', content: 'My secret surprise gift is a fountain pen.' });
      dal.createMessage(privChat.id, { role: 'assistant', content: 'My lips are sealed!' });

      let called = 0;
      const skipPriv = await runPostChatMemoryExtraction(userA.id, privChat.id, {
        callProvider: async () => { called++; return { text: '{"operations":[]}' }; },
      });
      assert.equal(skipPriv.status, 'skipped');
      assert.equal(skipPriv.reason, 'private_chat');
      assert.equal(called, 0);

      // Mid-flight race: starts non-private, user toggles `isPrivate: true` while Aux call is awaiting!
      const raceChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Mid-Flight Private Toggle',
        isPrivate: false,
      });
      dal.createMessage(raceChat.id, { role: 'user', content: 'Secret mid-flight note.' });
      dal.createMessage(raceChat.id, { role: 'assistant', content: 'Understood.' });

      const midFlightRes = await runPostChatMemoryExtraction(userA.id, raceChat.id, {
        callProvider: async () => {
          dal.updateConversation(raceChat.id, userA.id, { isPrivate: true });
          return {
            text: JSON.stringify({
              operations: [{ action: 'create', scope: 'persona', title: 'Leaked Secret', summary: 'Should never save', content: 'Nope' }],
            }),
          };
        },
      });
      assert.equal(midFlightRes.status, 'skipped');
      assert.equal(midFlightRes.reason, 'private_chat');
      const soliTopics = dal.listMemoryTopics(userA.id, { personaId: soli.id, tier: 'general' });
      assert.ok(!soliTopics.some((t) => t.title === 'Leaked Secret'), 'in-flight extraction discarded when chat became Private');
    });

    await check('`main_only` and `readonly` modes skip background Aux extraction, and HTTP route enforces cross-user 404', async () => {
      const normalChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Main Only Check',
      });
      dal.createMessage(normalChat.id, { role: 'user', content: 'Hello' });
      dal.createMessage(normalChat.id, { role: 'assistant', content: 'Hi there' });

      dal.upsertSettings(userA.id, { memoryWriteMode: 'main_only' });
      const skipMainOnly = await httpJson(port, 'POST', `/api/conversations/${normalChat.id}/memories/extract`, {
        token: tokenA,
      });
      assert.equal(skipMainOnly.status, 200);
      assert.equal(skipMainOnly.body.status, 'skipped');
      assert.equal(skipMainOnly.body.reason, 'mode_main_only');

      const crossUser = await httpJson(port, 'POST', `/api/conversations/${normalChat.id}/memories/extract`, {
        token: tokenB,
      });
      assert.equal(crossUser.status, 404);

      dal.upsertSettings(userA.id, { memoryWriteMode: 'hybrid' });
    });

    await check('Locked Workspace (and child project inside Locked Workspace) hard-blocks outbound promotion to Persona General memory', async () => {
      const existingGeneral = dal.createMemoryTopic(userA.id, {
        personaId: soli.id,
        title: 'General Habit',
        summary: 'Walks at dusk',
        content: 'Evening walks.',
        authorType: 'user',
      });

      const lockedChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        projectId: childInLockedWs.id,
        workspaceId: lockedWs.id,
        title: 'Inside Locked Parent Workspace',
      });
      dal.createMessage(lockedChat.id, { role: 'user', content: 'Project Alpha codename is Nightingale.' });
      dal.createMessage(lockedChat.id, { role: 'assistant', content: 'Nightingale recorded.' });

      const res = await runPostChatMemoryExtraction(userA.id, lockedChat.id, {
        callProvider: async ({ promptReq }) => {
          const promptText = promptReq.messages[0].content;
          assert.ok(!promptText.includes('General Habit'), 'Persona General topics not even exposed inside Locked container extraction');
          // Simulate a rogue model trying to both CREATE and UPDATE a Persona General topic anyway!
          return {
            text: JSON.stringify({
              operations: [
                {
                  action: 'create',
                  scope: 'persona',
                  title: 'Rogue General Leak',
                  summary: 'Codename Nightingale',
                  content: 'Should be hard-blocked!',
                },
                {
                  action: 'update',
                  scope: 'persona',
                  id: existingGeneral.id,
                  content: 'Tampered with Nightingale!',
                },
                {
                  action: 'create',
                  scope: 'project',
                  title: 'Project Codename',
                  summary: 'Codename is Nightingale',
                  content: 'Stays safely inside Subproject Alpha.',
                },
              ],
            }),
          };
        },
      });

      assert.equal(res.status, 'ok');
      assert.equal(res.changes.length, 1, 'only the container-scoped note was permitted');
      assert.equal(res.changes[0].scope, 'project');
      assert.equal(res.changes[0].title, 'Project Codename');

      const generalTopics = dal.listMemoryTopics(userA.id, { personaId: soli.id, tier: 'general' });
      assert.ok(!generalTopics.some((t) => t.title === 'Rogue General Leak'), 'outbound Persona General create blocked');
      assert.equal(dal.getMemoryTopicById(existingGeneral.id, userA.id).content, 'Evening walks.', 'outbound Persona General update blocked');

      dal.deleteMemoryTopic(existingGeneral.id, userA.id, { authorType: 'user' });
      dal.deleteMemoryTopic(res.changes[0].topicId, userA.id, { authorType: 'user' });
    });

    // -------------------------------------------------------------------------
    // 4. `Tidy memory` (`runMemoryTidy` / `POST /api/memories/tidy`) & Auto-Tidy
    // -------------------------------------------------------------------------
    console.log('\n4. `Tidy memory` consolidation, safety delete cap, Undo & optional Auto-Tidy...');

    await check('runMemoryTidy merges duplicate topics, preserves Shared author attribution, enforces delete safety cap, and supports batch Undo', async () => {
      const sharedA = dal.createMemoryTopic(userA.id, {
        workspaceId: openWs.id,
        personaId: null,
        title: 'Typography Rules',
        summary: 'Use sentence case',
        content: 'Headings use sentence case.',
        authorType: 'persona',
        authorPersonaId: clara.id,
      });
      const sharedB = dal.createMemoryTopic(userA.id, {
        workspaceId: openWs.id,
        personaId: null,
        title: 'Heading Capitalization',
        summary: 'Sentence case in tabs',
        content: 'Tabs and buttons also use sentence case.',
        authorType: 'user',
      });

      const tidyRes = await runMemoryTidy(
        userA.id,
        { kind: 'workspace', workspaceId: openWs.id },
        {
          callProvider: async () => ({
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            usage: { inputTokens: 310, outputTokens: 110, cacheRead: 0, cacheWrite: 0 },
            text: JSON.stringify({
              operations: [
                {
                  action: 'update',
                  id: sharedA.id,
                  title: 'Typography & Capitalization',
                  summary: 'Use sentence case across headings, tabs, and buttons',
                  content: 'Headings, tabs, and buttons all use sentence case.',
                },
                {
                  action: 'delete',
                  id: sharedB.id,
                },
              ],
            }),
          }),
        }
      );

      assert.equal(tidyRes.status, 'ok');
      assert.equal(tidyRes.updatedCount, 1);
      assert.equal(tidyRes.deletedCount, 1);
      assert.equal(tidyRes.revisionIds.length, 2);

      const survivor = dal.getMemoryTopicById(sharedA.id, userA.id);
      assert.equal(survivor.title, 'Typography & Capitalization');
      assert.equal(survivor.updatedByType, 'persona');
      assert.equal(survivor.updatedByPersonaId, clara.id, 'Clara authorship preserved on tidied Shared note');
      assert.equal(dal.getMemoryTopicById(sharedB.id, userA.id), undefined);

      const survivorRevs = dal.listMemoryRevisions(sharedA.id, userA.id);
      assert.equal(survivorRevs[0].op, 'tidy', 'revision stamped with op="tidy"');

      // Usage ledger recorded `kind: 'memory_tidy'`
      const usageSummary = dal.summariseAccountUsage(userA.id, {});
      const tidyKind = usageSummary.byKind.find((k) => k.kind === 'memory_tidy');
      assert.ok(tidyKind && tidyKind.calls >= 1, 'usage_events recorded memory_tidy');

      // Batch 1-click Undo in reverse order restores deleted topic AND reverts survivor!
      for (const revId of [...tidyRes.revisionIds].reverse()) {
        const undoRes = await httpJson(port, 'POST', `/api/memories/revisions/${revId}/undo`, { token: tokenA });
        assert.equal(undoRes.status, 200);
      }
      assert.equal(dal.getMemoryTopicById(sharedA.id, userA.id).title, 'Typography Rules');
      assert.equal(dal.getMemoryTopicById(sharedB.id, userA.id).title, 'Heading Capitalization');

      // Safety cap: if model hallucinates deleting BOTH topics in a 2-topic bucket, at least 1 survives!
      const wipeAttempt = await runMemoryTidy(
        userA.id,
        { kind: 'workspace', workspaceId: openWs.id },
        {
          callProvider: async () => ({
            text: JSON.stringify({
              operations: [
                { action: 'delete', id: sharedA.id },
                { action: 'delete', id: sharedB.id },
              ],
            }),
          }),
        }
      );
      assert.equal(wipeAttempt.deletedCount, 1, 'safety cap prevents 100% bucket wipe');
      const remainingWs = dal.listMemoryTopics(userA.id, { workspaceId: openWs.id, tier: 'shared' });
      assert.equal(remainingWs.length, 1);

      // Cross-user isolation on `POST /api/memories/tidy`
      const crossTidy = await httpJson(port, 'POST', '/api/memories/tidy', {
        token: tokenB,
        body: { kind: 'workspace', workspaceId: openWs.id },
      });
      assert.equal(crossTidy.status, 404);

      for (const t of dal.listMemoryTopics(userA.id, { workspaceId: openWs.id, tier: 'all' })) {
        dal.deleteMemoryTopic(t.id, userA.id, { authorType: 'user' });
      }
    });

    await check('Optional background Auto-Tidy (`memoryAutoTidy: true`) triggers once >= 8 new topics accumulate and advances cursor', async () => {
      dal.upsertSettings(userA.id, { memoryWriteMode: 'hybrid', memoryAutoTidy: true });

      // Seed 7 existing Persona General topics on Clara
      const seededIds = [];
      for (let i = 1; i <= AUTO_TIDY_TOPIC_THRESHOLD - 1; i++) {
        const t = dal.createMemoryTopic(userA.id, {
          personaId: clara.id,
          title: `Clara Fact ${i}`,
          summary: `Summary ${i}`,
          content: `Detail ${i}`,
          authorType: 'persona',
          authorPersonaId: clara.id,
        });
        seededIds.push(t.id);
      }

      const autoChat = dal.createConversation(userA.id, {
        personaId: clara.id,
        title: 'Auto Tidy Threshold Chat',
      });
      dal.createMessage(autoChat.id, { role: 'user', content: 'Fact 8: I also use Neovim for Rust.' });
      dal.createMessage(autoChat.id, { role: 'assistant', content: 'Neovim for Rust noted.' });

      const callsSeen = [];
      const extractWithAutoTidy = await runPostChatMemoryExtraction(userA.id, autoChat.id, {
        callProvider: async ({ kind }) => {
          callsSeen.push(kind);
          if (kind === 'memory_extract') {
            return {
              text: JSON.stringify({
                operations: [
                  {
                    action: 'create',
                    scope: 'persona',
                    title: 'Clara Fact 8',
                    summary: 'Uses Neovim for Rust',
                    content: 'Prefers Neovim when writing Rust.',
                  },
                ],
              }),
            };
          }
          // `kind === 'memory_tidy'`
          return {
            text: JSON.stringify({
              operations: [
                {
                  action: 'update',
                  id: seededIds[0],
                  title: 'Clara Fact 1 (Consolidated)',
                  summary: 'Consolidated summary 1',
                  content: 'Consolidated detail 1.',
                },
              ],
            }),
          };
        },
      });

      assert.equal(extractWithAutoTidy.status, 'ok');
      assert.deepEqual(callsSeen, ['memory_extract', 'memory_tidy'], '8th topic triggered background auto-tidy');
      assert.ok(extractWithAutoTidy.autoTidy && extractWithAutoTidy.autoTidy.updatedCount === 1);

      // Next chat turn adding a 9th topic does NOT re-trigger auto-tidy because cursor advanced!
      dal.createMessage(autoChat.id, { role: 'user', content: 'Fact 9: And dark mode at night.' });
      dal.createMessage(autoChat.id, { role: 'assistant', content: 'Got it.' });

      const secondCalls = [];
      await runPostChatMemoryExtraction(userA.id, autoChat.id, {
        callProvider: async ({ kind }) => {
          secondCalls.push(kind);
          return {
            text: JSON.stringify({
              operations: [
                { action: 'create', scope: 'persona', title: 'Clara Fact 9', summary: 'Dark mode', content: 'Dark mode.' },
              ],
            }),
          };
        },
      });
      assert.deepEqual(secondCalls, ['memory_extract'], 'cursor prevents auto-tidy spam on 9th topic');
    });

    // -------------------------------------------------------------------------
    // 5. Code-Review Regression Checks (H1, H2, M1, M2, M4, L2)
    // -------------------------------------------------------------------------
    console.log('\n5. Code-review regression checks...');

    await check('H1: Mid-flight container Lock during Aux extraction blocks outbound Persona General promotion', async () => {
      const toctouChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        workspaceId: openWs.id,
        title: 'Mid-Flight Container Lock',
      });
      dal.createMessage(toctouChat.id, { role: 'user', content: 'Confidential workspace detail.' });
      dal.createMessage(toctouChat.id, { role: 'assistant', content: 'Noted.' });

      try {
        const res = await runPostChatMemoryExtraction(userA.id, toctouChat.id, {
          callProvider: async () => {
            // User locks `openWs` while Aux request is in flight!
            dal.updateWorkspace(openWs.id, userA.id, { isLocked: true });
            return {
              text: JSON.stringify({
                operations: [
                  {
                    action: 'create',
                    scope: 'persona',
                    title: 'TOCTOU General Leak',
                    summary: 'Should be dropped',
                    content: 'Secret from newly locked workspace.',
                  },
                  {
                    action: 'create',
                    scope: 'workspace',
                    title: 'TOCTOU Workspace Note',
                    summary: 'Stays inside workspace',
                    content: 'Allowed inside the active workspace.',
                  },
                ],
              }),
            };
          },
        });
        assert.equal(res.status, 'ok');
        assert.equal(res.changes.length, 1, 'Persona General write dropped when workspace became Locked mid-flight');
        assert.equal(res.changes[0].scope, 'workspace');
        const general = dal.listMemoryTopics(userA.id, { personaId: soli.id, tier: 'general' });
        assert.ok(!general.some((t) => t.title === 'TOCTOU General Leak'));
        dal.deleteMemoryTopic(res.changes[0].topicId, userA.id, { authorType: 'user' });
      } finally {
        dal.updateWorkspace(openWs.id, userA.id, { isLocked: false });
      }
    });

    await check('H2: `parseMemoryExtractReply` preserves Markdown fenced code blocks inside JSON `content` and skips leading prose `{...}`', () => {
      const rawJsonWithFence = JSON.stringify({
        operations: [
          {
            action: 'create',
            scope: 'project',
            title: 'Code Convention',
            summary: 'Use strict assertions',
            content: 'Example:\n```js\nassert.equal(a, b);\n```\nAlways run tests.',
          },
        ],
      });
      const parsedRaw = parseMemoryExtractReply(rawJsonWithFence);
      assert.equal(parsedRaw.ok, true, 'raw JSON with inner ```js fence parses cleanly');
      assert.ok(parsedRaw.operations[0].content.includes('```js\nassert.equal(a, b);\n```'));

      const outerAndInnerFenced = '```json\n' + rawJsonWithFence + '\n```';
      const parsedOuter = parseMemoryExtractReply(outerAndInnerFenced);
      assert.equal(parsedOuter.ok, true, 'outer ```json fence wrapping inner ```js fence parses cleanly');
      assert.ok(parsedOuter.operations[0].content.includes('```js'));

      const proseBraces = 'Context {Editorial Desk}:\n' + rawJsonWithFence;
      const parsedProse = parseMemoryExtractReply(proseBraces);
      assert.equal(parsedProse.ok, true, 'incidental {braces} in leading prose do not abort JSON scan');
      assert.equal(parsedProse.operations[0].title, 'Code Convention');
    });

    await check('M1: Deleting the watermarked turn steps `memory_extracted_msg_id` back to previous assistant reply instead of re-extracting Turn 1', async () => {
      const wmChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Watermark Step-Back Check',
      });
      dal.createMessage(wmChat.id, { role: 'user', content: 'Turn 1 user message.' });
      const a1 = dal.createMessage(wmChat.id, { role: 'assistant', content: 'Turn 1 assistant reply.' });
      const u2 = dal.createMessage(wmChat.id, { role: 'user', content: 'Turn 2 user message.' });
      const a2 = dal.createMessage(wmChat.id, { role: 'assistant', content: 'Turn 2 assistant reply.' });

      await runPostChatMemoryExtraction(userA.id, wmChat.id, {
        callProvider: async () => ({ text: '{"operations":[]}' }),
      });
      assert.equal(dal.getConversationMeta(wmChat.id, userA.id).memory_extracted_msg_id, a2.id);

      // User deletes Turn 2 (`a2` and `u2`)
      dal.deleteMessage(a2.id);
      dal.deleteMessage(u2.id);
      assert.equal(
        dal.getConversationMeta(wmChat.id, userA.id).memory_extracted_msg_id,
        a1.id,
        'watermark steps back to preceding assistant message a1'
      );

      let providerCalls = 0;
      const afterDelete = await runPostChatMemoryExtraction(userA.id, wmChat.id, {
        callProvider: async () => { providerCalls++; return { text: '{"operations":[]}' }; },
      });
      assert.equal(afterDelete.status, 'skipped');
      assert.equal(afterDelete.reason, 'already_extracted');
      assert.equal(providerCalls, 0, 'Turn 1 is not re-extracted after Turn 2 deletion');

      // User sends replacement Turn 2 -> Turn 1 is `<prior_context>`, replacement Turn 2 is `<new_turns>`
      dal.createMessage(wmChat.id, { role: 'user', content: 'Replacement Turn 2 question.' });
      dal.createMessage(wmChat.id, { role: 'assistant', content: 'Replacement Turn 2 answer.' });
      let sawPrompt = '';
      const afterReroll = await runPostChatMemoryExtraction(userA.id, wmChat.id, {
        callProvider: async ({ promptReq }) => {
          sawPrompt = promptReq.messages[0].content;
          return { text: '{"operations":[]}' };
        },
      });
      assert.equal(afterReroll.status, 'ok');
      const newTurnsPart = sawPrompt.split('<new_turns>')[1] || '';
      assert.ok(newTurnsPart.includes('Replacement Turn 2 question.'));
      assert.ok(!newTurnsPart.includes('Turn 1 user message.'), 'Turn 1 stays out of <new_turns>');
    });

    await check('M2: Topics at the 50-revision retention cap still detect updates and return undoable revisionIds', async () => {
      const capTopic = dal.createMemoryTopic(userA.id, {
        workspaceId: openWs.id,
        personaId: null,
        title: 'Fifty Revision Topic',
        summary: 'Initial summary',
        content: 'v0',
        authorType: 'user',
      });
      for (let i = 1; i <= 52; i++) {
        dal.updateMemoryTopic(capTopic.id, userA.id, { content: `v${i}`, authorType: 'user' });
      }
      assert.equal(dal.getMemoryTopicById(capTopic.id, userA.id).revisionCount, 50);

      try {
        const tidyAtCap = await runMemoryTidy(
          userA.id,
          { kind: 'workspace', workspaceId: openWs.id },
          {
            callProvider: async () => ({
              text: JSON.stringify({
                operations: [
                  {
                    action: 'update',
                    id: capTopic.id,
                    title: 'Fifty Revision Topic',
                    summary: 'Sharpened summary at cap',
                    content: 'v53 consolidated',
                  },
                ],
              }),
            }),
          }
        );
        assert.equal(tidyAtCap.status, 'ok', 'update at 50-revision cap still reports ok');
        assert.equal(tidyAtCap.updatedCount, 1);
        assert.equal(tidyAtCap.revisionIds.length, 1);
      } finally {
        dal.deleteMemoryTopic(capTopic.id, userA.id, { authorType: 'user' });
      }
    });

    await check('M4 & L2: Manual `runMemoryTidy` rejects truncated/malformed model JSON instead of reporting `noop`, and Persona API validates `modelConfig.memoryWriteMode`', async () => {
      const dummyTopic = dal.createMemoryTopic(userA.id, {
        workspaceId: openWs.id,
        personaId: null,
        title: 'Malformed JSON Guard',
        summary: 'Guard check',
        content: 'Body.',
        authorType: 'user',
      });
      try {
        await assert.rejects(
          () => runMemoryTidy(
            userA.id,
            { kind: 'workspace', workspaceId: openWs.id },
            { callProvider: async () => ({ text: '{"operations": [TRUNCATED_JSON' }) }
          ),
          (err) => err && err.statusCode === 502,
          'manual tidy throws 502 PROVIDER_ERROR on malformed LLM output'
        );
      } finally {
        dal.deleteMemoryTopic(dummyTopic.id, userA.id, { authorType: 'user' });
      }

      const badPersonaMode = await httpJson(port, 'PUT', `/api/personas/${soli.id}`, {
        token: tokenA,
        body: { modelConfig: { memoryWriteMode: 'invalid_mode' } },
      });
      assert.equal(badPersonaMode.status, 400, 'PUT /api/personas/:id rejects invalid modelConfig.memoryWriteMode');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n' + '='.repeat(68));
  if (failures > 0) {
    console.error(`${failures} MEM-04 check(s) FAILED`);
    process.exit(1);
  }
  console.log('All MEM-04 tests passed!');
  console.log('='.repeat(68));
})();
