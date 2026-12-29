/**
 * MEM-01 Integration & Unit Tests
 *
 * Covers:
 *   1. Schema & Migration 036 columns + defaults:
 *      `personas.calling_card`, `conversations.is_private`,
 *      `workspaces.is_locked`, `projects.is_locked`.
 *   2. Locked Host Persona per Conversation (MEMORY_SYSTEM_DESIGN.md D4):
 *      - `PUT /api/conversations/:id` rejects changing `personaId` to a
 *        different persona with `400 VALIDATION_ERROR` (`conversationPersonaLocked`)
 *        while allowing idempotent same-`personaId` updates.
 *      - Deleting a custom persona deletes its personal unfiled chats while
 *        preserving shared Workspace & Project threads (`personaId === null`).
 *   3. `Private` Conversation Flag (`conversations.is_private`, D4):
 *      - `POST /api/conversations` + `PUT /api/conversations/:id` + `GET`
 *        round-trip `isPrivate: true/false` and reject non-boolean `isPrivate` (`400`).
 *   4. `Locked` Workspaces & Projects (`workspaces.is_locked`, `projects.is_locked`, D6):
 *      - `POST` / `PUT` / `GET` `/api/workspaces` and `/api/projects` (plus
 *        `GET /api/workspaces/:id/projects`) round-trip `isLocked: true/false`
 *        and reject non-boolean `isLocked` (`400`).
 *   5. Persona Calling Cards (`personas.calling_card`, D5):
 *      - Prompt helpers (`buildCallingCardRequest`, `sanitizeCallingCardReply`,
 *        `buildServerCallingCardFallback`).
 *      - `POST` / `PUT` `/api/personas`, validation cap (`1200` chars),
 *        starter Soli `POST /api/personas/:id/reset`, and `.solier` bundle
 *        `POST /api/personas/import` round-trip.
 *      - `POST /api/personas/:id/calling-card` 400 guards (no Aux model, no Aux
 *        key, empty persona) + real provider wire-shape stub saving sanitized
 *        `callingCard` and logging `usage_events` with `kind: 'persona_card'`.
 *
 * Run with: node src/routes/test-mem01.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-mem01-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { encrypt } = require('../utils/encryption');
const { authenticate, generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');
const anthropic = require('../providers/anthropic');
const {
  CALLING_CARD_MAX,
  buildCallingCardRequest,
  sanitizeCallingCardReply,
  buildServerCallingCardFallback,
} = require('../prompts/callingCard');

const personaRoutes = require('./personas');
const conversationRoutes = require('./conversations');
const { chatRouter } = require('./chat');
const workspaceRoutes = require('./workspaces');
const projectRoutes = require('./projects');
const usageRoutes = require('./usage');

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
  console.log('='.repeat(60));
  console.log('MEM-01 Tests: Host Lock, Private Chats, Locked Containers & Calling Cards');
  console.log('='.repeat(60));

  const db = getDb();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/personas', personaRoutes);
  app.use('/api/conversations', conversationRoutes);
  app.use('/api/chat', authenticate, chatRouter);
  app.use('/api/workspaces', workspaceRoutes);
  app.use('/api/projects', projectRoutes);
  app.use('/api/usage', usageRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const user = dal.createUser({
      googleId: 'mem01-google-user',
      email: 'mem01@example.com',
      displayName: 'MEM-01 Tester',
    });
    const token = generateToken({
      userId: user.id,
      email: user.email,
      displayName: user.display_name,
    });
    const starterSoli = dal.ensureStarterPersona(user.id);

    // ------------------------------------------------------------------
    // 1. Schema columns & Calling Card prompt helper unit checks
    // ------------------------------------------------------------------
    console.log('\n1. Schema columns & Calling Card helpers...');

    await check('schema has calling_card, is_private, and is_locked columns', () => {
      const personaCols = db.prepare('PRAGMA table_info(personas)').all().map((c) => c.name);
      const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
      const wsCols = db.prepare('PRAGMA table_info(workspaces)').all().map((c) => c.name);
      const projCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);

      assert.ok(personaCols.includes('calling_card'));
      assert.ok(convCols.includes('is_private'));
      assert.ok(wsCols.includes('is_locked'));
      assert.ok(projCols.includes('is_locked'));
    });

    await check('sanitizeCallingCardReply strips fences, Calling card: preamble, outer quotes, and enforces cap', () => {
      assert.equal(
        sanitizeCallingCardReply('```text\n**Calling card:** "Clara is a brisk book historian who loves marginalia."\n```'),
        'Clara is a brisk book historian who loves marginalia.'
      );
      assert.equal(
        sanitizeCallingCardReply('“Warm archivist.\n\nNotices recurring themes.”'),
        'Warm archivist. Notices recurring themes.'
      );
      const overlong = sanitizeCallingCardReply('Word '.repeat(400), 120);
      assert.ok(overlong.length <= 121);
      assert.ok(overlong.endsWith('…'));
    });

    await check('buildCallingCardRequest returns null on empty persona and builds dossier otherwise', () => {
      assert.equal(buildCallingCardRequest({ name: 'Blank Only' }), null);
      const req = buildCallingCardRequest({
        name: 'Clara',
        roleLabel: 'Historian',
        profile: { fullName: 'Clara Vance', role: 'Book historian' },
        sections: { personality: 'Dry wit.' },
      });
      assert.ok(req);
      assert.ok(req.messages[0].content.includes('Name: Clara'));
      assert.ok(req.messages[0].content.includes('Clara Vance'));
      assert.ok(req.messages[0].content.includes('Dry wit.'));
    });

    await check('buildServerCallingCardFallback excludes Appearance and meta systemPrompt', () => {
      const fb = buildServerCallingCardFallback({
        roleLabel: 'Editor',
        tagline: 'Sharp essay reader',
        profile: {
          fullName: 'Julian',
          appearance: 'Tall with spectacles',
        },
        traits: { personality: [{ id: 'direct_feedback' }] },
        sections: { personality: 'Prefers plain verbs.' },
        system_prompt: 'Always respond in JSON.',
      });
      assert.ok(fb.includes('Editor — Sharp essay reader'));
      assert.ok(fb.includes('Full name: Julian'));
      assert.ok(!fb.includes('spectacles'));
      assert.ok(!fb.includes('JSON'));
      assert.ok(fb.includes('Personality: Direct feedback. Prefers plain verbs.'));
    });

    // ------------------------------------------------------------------
    // 2. Locked Workspaces & Projects
    // ------------------------------------------------------------------
    console.log('\n2. Locked Workspaces & Projects...');

    let wsId = null;
    let projId = null;

    await check('POST / PUT / GET /api/workspaces round-trips isLocked and rejects non-boolean', async () => {
      const badCreate = await httpJson(port, 'POST', '/api/workspaces', {
        token,
        body: { name: 'Bad WS', isLocked: 'yes' },
      });
      assert.equal(badCreate.status, 400);

      const created = await httpJson(port, 'POST', '/api/workspaces', {
        token,
        body: { name: 'Secret Study', isLocked: true },
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.isLocked, true);
      wsId = created.body.id;

      const unlocked = await httpJson(port, 'PUT', `/api/workspaces/${wsId}`, {
        token,
        body: { isLocked: false },
      });
      assert.equal(unlocked.status, 200);
      assert.equal(unlocked.body.isLocked, false);

      const relocked = await httpJson(port, 'PUT', `/api/workspaces/${wsId}`, {
        token,
        body: { isLocked: true },
      });
      assert.equal(relocked.status, 200);
      assert.equal(relocked.body.isLocked, true);

      const badPut = await httpJson(port, 'PUT', `/api/workspaces/${wsId}`, {
        token,
        body: { isLocked: 1 },
      });
      assert.equal(badPut.status, 400);
    });

    await check('POST / PUT / GET /api/projects (and nested workspace projects) round-trips isLocked', async () => {
      const created = await httpJson(port, 'POST', '/api/projects', {
        token,
        body: { name: 'Draft Novel', workspaceId: wsId },
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.isLocked, false);
      projId = created.body.id;

      const locked = await httpJson(port, 'PUT', `/api/projects/${projId}`, {
        token,
        body: { isLocked: true },
      });
      assert.equal(locked.status, 200);
      assert.equal(locked.body.isLocked, true);

      const nested = await httpJson(port, 'GET', `/api/workspaces/${wsId}/projects`, { token });
      assert.equal(nested.status, 200);
      assert.equal(nested.body[0].isLocked, true);

      const badPut = await httpJson(port, 'PUT', `/api/projects/${projId}`, {
        token,
        body: { isLocked: 'true' },
      });
      assert.equal(badPut.status, 400);
    });

    // ------------------------------------------------------------------
    // 3. Private Conversations & Locked Host Persona
    // ------------------------------------------------------------------
    console.log('\n3. Private Conversations & Locked Host Persona...');

    const scholarRes = await httpJson(port, 'POST', '/api/personas', {
      token,
      body: {
        name: 'Clara',
        roleLabel: 'Historian',
        tagline: 'Archival researcher',
        callingCard: 'Meticulous book historian.',
        sections: { personality: 'Calm and thorough.' },
      },
    });
    assert.equal(scholarRes.status, 201);
    const clara = scholarRes.body;

    await check('POST / PUT / GET /api/conversations round-trips isPrivate and rejects non-boolean', async () => {
      const badCreate = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Bad Private', personaId: starterSoli.id, isPrivate: 1 },
      });
      assert.equal(badCreate.status, 400);

      const created = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Off-the-record Chat', personaId: starterSoli.id, isPrivate: true },
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.isPrivate, true);

      const toggledOff = await httpJson(port, 'PUT', `/api/conversations/${created.body.id}`, {
        token,
        body: { isPrivate: false },
      });
      assert.equal(toggledOff.status, 200);
      assert.equal(toggledOff.body.isPrivate, false);

      const badUpdate = await httpJson(port, 'PUT', `/api/conversations/${created.body.id}`, {
        token,
        body: { isPrivate: 'no' },
      });
      assert.equal(badUpdate.status, 400);
    });

    await check('PUT /api/conversations/:id locks host personaId after creation (rejects reassignment, allows same ID)', async () => {
      const convRes = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Host Lock Thread', personaId: starterSoli.id },
      });
      assert.equal(convRes.status, 201);
      const convId = convRes.body.id;

      // Idempotent write with same personaId succeeds
      const sameHost = await httpJson(port, 'PUT', `/api/conversations/${convId}`, {
        token,
        body: { title: 'Host Lock Thread Renamed', personaId: starterSoli.id },
      });
      assert.equal(sameHost.status, 200);
      assert.equal(sameHost.body.personaId, starterSoli.id);

      // Reassigning to another persona is rejected with 400 + conversationPersonaLocked
      const switchHost = await httpJson(port, 'PUT', `/api/conversations/${convId}`, {
        token,
        body: { personaId: clara.id },
      });
      assert.equal(switchHost.status, 400);
      assert.equal(switchHost.body.error.i18nKey, 'errors.server.conversationPersonaLocked');

      // Clearing personaId to null via PUT is also rejected
      const clearHost = await httpJson(port, 'PUT', `/api/conversations/${convId}`, {
        token,
        body: { personaId: null },
      });
      assert.equal(clearHost.status, 400);
      assert.equal(clearHost.body.error.i18nKey, 'errors.server.conversationPersonaLocked');
    });

    await check('DELETE /api/personas/:id deletes unfiled personal chats while preserving shared Workspace & Project chats', async () => {
      const tempPersonaRes = await httpJson(port, 'POST', '/api/personas', {
        token,
        body: { name: 'Temp Guest' },
      });
      assert.equal(tempPersonaRes.status, 201);
      const tempPersonaId = tempPersonaRes.body.id;

      const unfiledRes = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Personal Unfiled Chat', personaId: tempPersonaId },
      });
      const wsChatRes = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Shared Workspace Chat', personaId: tempPersonaId, workspaceId: wsId },
      });
      const projChatRes = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { title: 'Shared Project Chat', personaId: tempPersonaId, projectId: projId },
      });
      assert.equal(unfiledRes.status, 201);
      assert.equal(wsChatRes.status, 201);
      assert.equal(projChatRes.status, 201);

      const wsMsgSeed = await httpJson(port, 'POST', `/api/conversations/${wsChatRes.body.id}/messages`, {
        token,
        body: { role: 'user', content: 'Hello before deletion' },
      });
      assert.equal(wsMsgSeed.status, 201);
      const seededMsgId = wsMsgSeed.body.id;

      const delRes = await httpJson(port, 'DELETE', `/api/personas/${tempPersonaId}`, { token });
      assert.equal(delRes.status, 200);

      // Personal unfiled chat is deleted
      const getUnfiled = await httpJson(port, 'GET', `/api/conversations/${unfiledRes.body.id}`, { token });
      assert.equal(getUnfiled.status, 404);

      // Shared Workspace and Project chats survive with personaId === null
      const getWsChat = await httpJson(port, 'GET', `/api/conversations/${wsChatRes.body.id}`, { token });
      assert.equal(getWsChat.status, 200);
      assert.equal(getWsChat.body.personaId, null);

      const getProjChat = await httpJson(port, 'GET', `/api/conversations/${projChatRes.body.id}`, { token });
      assert.equal(getProjChat.status, 200);
      assert.equal(getProjChat.body.personaId, null);

      // Orphaned shared chats become read-only archives: message mutations & /api/chat reject with 400
      const postMsgArchived = await httpJson(port, 'POST', `/api/conversations/${wsChatRes.body.id}/messages`, {
        token,
        body: { role: 'user', content: 'Cannot append to archive' },
      });
      assert.equal(postMsgArchived.status, 400);
      assert.equal(postMsgArchived.body.error.i18nKey, 'errors.server.conversationArchivedNoPersona');

      const putMsgArchived = await httpJson(port, 'PUT', `/api/conversations/${wsChatRes.body.id}/messages/${seededMsgId}`, {
        token,
        body: { content: 'Cannot edit archive' },
      });
      assert.equal(putMsgArchived.status, 400);
      assert.equal(putMsgArchived.body.error.i18nKey, 'errors.server.conversationArchivedNoPersona');

      const delMsgArchived = await httpJson(port, 'DELETE', `/api/conversations/${wsChatRes.body.id}/messages/${seededMsgId}`, {
        token,
      });
      assert.equal(delMsgArchived.status, 400);
      assert.equal(delMsgArchived.body.error.i18nKey, 'errors.server.conversationArchivedNoPersona');

      dal.upsertApiKey(user.id, 'anthropic', encrypt('sk-ant-test-key'));
      try {
        const chatSendArchived = await httpJson(port, 'POST', '/api/chat', {
          token,
          body: {
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            conversationId: wsChatRes.body.id,
            messages: [{ role: 'user', content: 'Hello' }],
          },
        });
        assert.equal(chatSendArchived.status, 400);
        assert.equal(chatSendArchived.body.error.i18nKey, 'errors.server.conversationArchivedNoPersona');

        const chatStreamArchived = await httpJson(port, 'POST', '/api/chat/stream', {
          token,
          body: {
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            conversationId: wsChatRes.body.id,
            messages: [{ role: 'user', content: 'Hello' }],
          },
        });
        assert.equal(chatStreamArchived.status, 400);
        assert.equal(chatStreamArchived.body.error.i18nKey, 'errors.server.conversationArchivedNoPersona');
      } finally {
        dal.deleteApiKey(user.id, 'anthropic');
      }

      // Metadata organization (rename / pin / private) still succeeds on read-only archives
      const renameArchive = await httpJson(port, 'PUT', `/api/conversations/${wsChatRes.body.id}`, {
        token,
        body: { title: 'Archived Workspace Chat', pinned: true, isPrivate: true },
      });
      assert.equal(renameArchive.status, 200);
      assert.equal(renameArchive.body.title, 'Archived Workspace Chat');
      assert.equal(renameArchive.body.isPrivate, true);
    });

    // ------------------------------------------------------------------
    // 4. Persona Calling Cards CRUD, Bundle Import, Reset & Aux Generation
    // ------------------------------------------------------------------
    console.log('\n4. Persona Calling Cards CRUD, Bundle & Aux Generation...');

    await check('callingCard validates length cap, round-trips on PUT/import, and clears on starter reset', async () => {
      assert.equal(clara.callingCard, 'Meticulous book historian.');

      const tooLong = await httpJson(port, 'PUT', `/api/personas/${clara.id}`, {
        token,
        body: { callingCard: 'x'.repeat(CALLING_CARD_MAX + 1) },
      });
      assert.equal(tooLong.status, 400);

      // Bundle import preserves callingCard
      const imported = await httpJson(port, 'POST', '/api/personas/import', {
        token,
        body: {
          format: 'solier.bundle',
          version: 1,
          kind: 'persona',
          persona: {
            name: 'Imported Colleague',
            roleLabel: 'Reviewer',
            callingCard: 'Careful code and prose reviewer.',
            expressions: {},
          },
          images: {},
        },
      });
      assert.equal(imported.status, 201);
      assert.equal(imported.body.callingCard, 'Careful code and prose reviewer.');

      // Starter Soli reset clears custom callingCard back to ''
      const customSoli = await httpJson(port, 'PUT', `/api/personas/${starterSoli.id}`, {
        token,
        body: { callingCard: 'Custom Soli override.' },
      });
      assert.equal(customSoli.status, 200);
      assert.equal(customSoli.body.callingCard, 'Custom Soli override.');

      const resetSoli = await httpJson(port, 'POST', `/api/personas/${starterSoli.id}/reset`, { token });
      assert.equal(resetSoli.status, 200);
      assert.equal(resetSoli.body.callingCard, '');
    });

    await check('POST /api/personas/:id/calling-card enforces Aux model, API key, and non-empty persona guards', async () => {
      // 1. No Aux model configured yet
      const noAux = await httpJson(port, 'POST', `/api/personas/${clara.id}/calling-card`, {
        token,
        body: {},
      });
      assert.equal(noAux.status, 400);
      assert.equal(noAux.body.error.i18nKey, 'errors.server.callingCardNoAuxModel');

      // 2. Aux model set, but no API key stored for provider
      dal.upsertSettings(user.id, {
        auxModel: { provider: 'anthropic', model: 'claude-haiku-4-5' },
      });
      const noKey = await httpJson(port, 'POST', `/api/personas/${clara.id}/calling-card`, {
        token,
        body: {},
      });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.body.error.i18nKey, 'errors.server.callingCardNoAuxKey');

      // 3. API key stored, but persona is completely empty (only a name)
      dal.upsertApiKey(user.id, 'anthropic', encrypt('sk-ant-test-dummy-key-123456'));
      const blankPersonaRes = await httpJson(port, 'POST', '/api/personas', {
        token,
        body: { name: 'Empty Shell' },
      });
      assert.equal(blankPersonaRes.status, 201);

      const emptyErr = await httpJson(port, 'POST', `/api/personas/${blankPersonaRes.body.id}/calling-card`, {
        token,
        body: {},
      });
      assert.equal(emptyErr.status, 400);
      assert.equal(emptyErr.body.error.i18nKey, 'errors.server.callingCardEmptyPersona');
    });

    await check('POST /api/personas/:id/calling-card distills via Aux, saves callingCard, and logs persona_card usage', async () => {
      const origChatRaw = anthropic.chatRaw;
      let capturedCall = null;
      anthropic.chatRaw = async (apiKey, opts) => {
        capturedCall = { apiKey, opts };
        return {
          id: 'msg_test_calling_card',
          type: 'message',
          role: 'assistant',
          model: opts.model,
          content: [
            {
              type: 'text',
              text: 'Calling card: "Clara is a calm archival historian who helps trace primary sources and structure long essays with dry wit."',
            },
          ],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 420,
            output_tokens: 34,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      };

      try {
        const genRes = await httpJson(port, 'POST', `/api/personas/${clara.id}/calling-card`, {
          token,
          body: {
            name: 'Clara',
            roleLabel: 'Historian',
            tagline: 'Archival researcher',
            assembledPrompt: '## Profile\n- Full name: Clara Vance\n\n## Personality\nCalm and thorough.\n\n## General guidance\nNever use bullet lists.',
          },
        });
        assert.equal(genRes.status, 200);
        assert.equal(
          genRes.body.callingCard,
          'Clara is a calm archival historian who helps trace primary sources and structure long essays with dry wit.'
        );
        assert.equal(genRes.body.persona.callingCard, genRes.body.callingCard);

        // Verify prompt passed to Aux
        assert.ok(capturedCall);
        assert.equal(capturedCall.apiKey, 'sk-ant-test-dummy-key-123456');
        assert.equal(capturedCall.opts.model, 'claude-haiku-4-5');
        assert.ok(capturedCall.opts.messages[0].content.includes('Clara Vance'));

        // Persisted in DB
        const storedPersona = dal.getPersonaById(clara.id, user.id);
        assert.equal(storedPersona.calling_card, genRes.body.callingCard);

        // Usage ledger recorded `kind: 'persona_card'` with userId + personaId + null conversationId
        const usageEvents = db
          .prepare('SELECT * FROM usage_events WHERE user_id = ? AND kind = ?')
          .all(user.id, 'persona_card');
        assert.equal(usageEvents.length, 1);
        assert.equal(usageEvents[0].persona_id, clara.id);
        assert.equal(usageEvents[0].conversation_id, null);
        assert.equal(usageEvents[0].provider, 'anthropic');
        assert.equal(usageEvents[0].model, 'claude-haiku-4-5');
        assert.equal(usageEvents[0].input_tokens, 420);
        assert.equal(usageEvents[0].output_tokens, 34);

        // Account Usage endpoint aggregates `persona_card` under `byKind` and `background` activity
        const usageRes = await httpJson(port, 'GET', '/api/usage', { token });
        assert.equal(usageRes.status, 200);
        const cardKind = (usageRes.body.byKind || []).find((k) => k.kind === 'persona_card');
        assert.ok(cardKind, 'GET /api/usage byKind should report persona_card');
        assert.equal(cardKind.calls, 1);
        const bgActivity = (usageRes.body.byActivity || []).find((a) => a.activity === 'background');
        assert.ok(bgActivity, 'GET /api/usage byActivity should roll persona_card into background');
        assert.equal(bgActivity.calls, 1);
      } finally {
        anthropic.chatRaw = origChatRaw;
      }
    });

    // ------------------------------------------------------------------
    // 5. Retired Personas (Soft-Delete), Restore & Permanent IDs
    // ------------------------------------------------------------------
    console.log('\n5. Retired Personas (Soft-Delete), Restore & Permanent IDs...');

    await check('retire soft-deletes without orphaning chats, blocks new/mutating chat turns while retired, restores with same ID, and bundle import preserves free UUIDs', async () => {
      // Starter Soli cannot be retired
      const retireSoli = await httpJson(port, 'POST', `/api/personas/${starterSoli.id}/retire`, { token });
      assert.equal(retireSoli.status, 400);
      assert.equal(retireSoli.body.error.i18nKey, 'errors.server.soliCannotRetire');

      // Create a colleague Nora with 1 personal unfiled chat + 1 message
      const noraRes = await httpJson(port, 'POST', '/api/personas', {
        token,
        body: { name: 'Nora Sterling', roleLabel: 'Editor' },
      });
      assert.equal(noraRes.status, 201);
      const noraId = noraRes.body.id;

      const noraChatRes = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { personaId: noraId, title: 'Nora Personal Notes' },
      });
      assert.equal(noraChatRes.status, 201);
      const noraMsgRes = await httpJson(port, 'POST', `/api/conversations/${noraChatRes.body.id}/messages`, {
        token,
        body: { role: 'user', content: 'Draft chapter 1' },
      });
      assert.equal(noraMsgRes.status, 201);

      // Retire Nora
      const retiredRes = await httpJson(port, 'POST', `/api/personas/${noraId}/retire`, { token });
      assert.equal(retiredRes.status, 200);
      assert.equal(retiredRes.body.id, noraId);
      assert.equal(typeof retiredRes.body.retiredAt, 'number');

      // Active roster excludes Nora while full list still includes her with retiredAt
      assert.equal(dal.getActivePersonasByUser(user.id).some((p) => p.id === noraId), false);
      const allList = await httpJson(port, 'GET', '/api/personas', { token });
      assert.equal(allList.status, 200);
      assert.equal(allList.body.find((p) => p.id === noraId)?.retiredAt, retiredRes.body.retiredAt);

      // Nora's personal unfiled chat survived intact with her permanent personaId
      const noraChatWhileRetired = await httpJson(port, 'GET', `/api/conversations/${noraChatRes.body.id}`, { token });
      assert.equal(noraChatWhileRetired.status, 200);
      assert.equal(noraChatWhileRetired.body.personaId, noraId);

      // Cannot start a new chat with a retired persona
      const newWithRetired = await httpJson(port, 'POST', '/api/conversations', {
        token,
        body: { personaId: noraId, title: 'Blocked While Retired' },
      });
      assert.equal(newWithRetired.status, 400);
      assert.equal(newWithRetired.body.error.i18nKey, 'errors.server.personaRetiredCannotStartChat');

      // Existing chat is read-only while retired (blocks message append/edit/delete and /api/chat)
      const appendWhileRetired = await httpJson(port, 'POST', `/api/conversations/${noraChatRes.body.id}/messages`, {
        token,
        body: { role: 'user', content: 'Blocked append' },
      });
      assert.equal(appendWhileRetired.status, 400);
      assert.equal(appendWhileRetired.body.error.i18nKey, 'errors.server.conversationReadOnlyPersonaRetired');

      dal.upsertApiKey(user.id, 'anthropic', encrypt('sk-ant-test-key'));
      try {
        const chatWhileRetired = await httpJson(port, 'POST', '/api/chat', {
          token,
          body: {
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            conversationId: noraChatRes.body.id,
            messages: [{ role: 'user', content: 'Hello Nora' }],
          },
        });
        assert.equal(chatWhileRetired.status, 400);
        assert.equal(chatWhileRetired.body.error.i18nKey, 'errors.server.conversationReadOnlyPersonaRetired');
      } finally {
        dal.deleteApiKey(user.id, 'anthropic');
      }

      // Restore Nora -> exact same permanent ID, active again, existing chat immediately writable!
      const restoredRes = await httpJson(port, 'POST', `/api/personas/${noraId}/restore`, { token });
      assert.equal(restoredRes.status, 200);
      assert.equal(restoredRes.body.id, noraId);
      assert.equal(restoredRes.body.retiredAt, null);
      assert.equal(dal.getActivePersonasByUser(user.id).some((p) => p.id === noraId), true);

      const appendAfterRestore = await httpJson(port, 'POST', `/api/conversations/${noraChatRes.body.id}/messages`, {
        token,
        body: { role: 'assistant', content: 'Ready for chapter 2!' },
      });
      assert.equal(appendAfterRestore.status, 201);

      // Duplicate import while noraId is still in DB safely mints a fresh UUID
      const dupImport = await httpJson(port, 'POST', '/api/personas/import', {
        token,
        body: {
          format: 'solier.bundle',
          version: 1,
          kind: 'persona',
          persona: { id: noraId, name: 'Nora Copy', expressions: {} },
        },
      });
      assert.equal(dupImport.status, 201);
      assert.notEqual(dupImport.body.id, noraId);

      // Permanently retire Nora, then re-import bundle carrying noraId -> preserves exact permanent UUID!
      const permDel = await httpJson(port, 'DELETE', `/api/personas/${noraId}`, { token });
      assert.equal(permDel.status, 200);

      const reimportedNora = await httpJson(port, 'POST', '/api/personas/import', {
        token,
        body: {
          format: 'solier.bundle',
          version: 1,
          kind: 'persona',
          persona: { id: noraId, name: 'Nora Sterling', expressions: {} },
        },
      });
      assert.equal(reimportedNora.status, 201);
      assert.equal(reimportedNora.body.id, noraId);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.error(`${failures} MEM-01 check(s) FAILED`);
    process.exit(1);
  }
  console.log('All MEM-01 checks passed!');
  console.log('='.repeat(60) + '\n');
})();
