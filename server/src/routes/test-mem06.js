/**
 * MEM-06 Integration & Unit Tests — `browse_solier` Study Browsing Capability &
 * Ephemeral `Locked` Container Permission Grants (`once` / `chat` / `deny`)
 *
 * Covers (`docs/design/MEMORY_SYSTEM_DESIGN.md` D5, D6, §3, §4):
 *   1. Capability precedence (`chat -> persona -> off`), route validation & prompt assembly:
 *      - `POST / PUT /api/personas` `modelConfig.browseSolierEnabled` boolean validation
 *      - `POST / PUT /api/conversations` `browseSolierEnabled` tri-state override (`true | false | null`)
 *      - `POST /api/chat/preview` advertises `browse_solier` + `## Study Browsing` across
 *        Anthropic, Google Gemini, and OpenAI when active, and lists `Study Browsing` in
 *        `## Inactive in This Session` when off
 *      - `runToolLoop` and `executeToolCall` hard-reject disabled `browse_solier` invocations
 *   2. `browse_solier` virtual study shelves (`/`, `/workspaces`, `/projects`, `/unfiled`, `/personas`):
 *      - `/` overview lists Workspaces & Projects (marking `[locked]` containers by name only without
 *        leaking hidden child project names or counts), active Persona's unfiled chat count, and Persona Roster
 *      - `/workspaces` & `/workspaces/<name_or_id>` list instructions summary, child projects, files,
 *        non-private chats (excluding locked child projects & Private chats) with subjective `Host`,
 *        and visible Workspace notes (Shared + active Persona's Personal notes, excluding other Persona's Personal notes)
 *      - `/projects` & `/projects/<name_or_id>` (plus `/workspaces/<ws>/projects/<proj>`) list project
 *        details while hiding child projects inside externally `Locked` Workspaces
 *      - `/unfiled` lists only active Persona's own non-private unfiled chats (`>= 1` message)
 *      - `/personas` & `/personas/<name_or_localized_alias>` expose Calling Cards (authored + zero-cost
 *        Personality fallback), localized aliases, and Basic details without leaking raw `systemPrompt`,
 *        `sections`, General memories, or unfiled chats
 *      - 16 KB output cap (`BROWSE_SOLIER_MAX_CHARS`) and unknown shelf guidance
 *   3. Ephemeral `Locked` Container Grants & Anti-Bleed Guards (`D6`):
 *      - `display.lockedPrompt` returned across `browse_solier`, `read_memories`, `search_memories`,
 *        `recent_chats`, `search_chats`, and `read_chat` (with parent-Workspace anti-leak when targeting
 *        an unlocked child Project inside an externally `Locked` Workspace)
 *      - `POST /api/conversations/:id/container-grant` validation, cross-user isolation, and non-mutation
 *        of persistent `workspaces.is_locked` / `projects.is_locked`
 *      - `'once'` unlocks the container across multiple tool calls in a single turn (`runToolLoop` +
 *        `consumeOnceContainerGrants`), then re-locks automatically on the next turn (and preserves
 *        explicit child-project locks `projects.is_locked = 1` unless separately granted)
 *      - `'chat'` stays unlocked across turns of that conversation only while staying locked in all
 *        other conversations; `'deny'` immediately revokes access
 *      - Outbound Aux anti-bleed: once `everGranted === true`, `runPostChatMemoryExtraction` skips
 *        background extraction (`reason: 'locked_grant_tainted'`) even after `'once'` expires or `'deny'` revokes
 *
 * Run with: node src/routes/test-mem06.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-mem06-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { authenticate, generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');

const personaRoutes = require('./personas');
const conversationRoutes = require('./conversations');
const { chatRouter, resolveBrowseSolierEnabled, resolveAdvertisedTools, runToolLoop } = require('./chat');
const { executeToolCall } = require('../tools');
const { BROWSE_SOLIER_MAX_CHARS } = require('../tools/browseSolier');
const { runPostChatMemoryExtraction } = require('../utils/memoryMaintenance');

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
      { hostname: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = { _raw: text };
          }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

(async () => {
  console.log('='.repeat(72));
  console.log('MEM-06 Tests: browse_solier Study Browsing & Locked Container Grants');
  console.log('='.repeat(72));

  const db = getDb();

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  app.use('/api/personas', personaRoutes);
  app.use('/api/conversations', conversationRoutes);
  app.use('/api/chat', authenticate, chatRouter);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();

  try {
    const userA = dal.createUser({
      googleId: `mem06-a-${Date.now()}`,
      email: 'mem06a@test.local',
      displayName: 'Alex Mercer',
    });
    const tokenA = generateToken({ userId: userA.id, email: userA.email, displayName: userA.display_name });

    const userB = dal.createUser({
      googleId: `mem06-b-${Date.now()}`,
      email: 'mem06b@test.local',
      displayName: 'Blair',
    });
    const tokenB = generateToken({ userId: userB.id, email: userB.email, displayName: userB.display_name });

    // Personas for User A:
    // 1. Soli (active persona)
    const soli = dal.createPersona(userA.id, {
      name: 'Soli',
      roleLabel: 'Study Companion',
      tagline: 'Warm archivist of the sunlit room.',
      callingCard: 'Soli keeps track of ongoing study threads and daily reflections.',
      systemPrompt: 'You are Soli. SOLI_PRIVATE_SYSTEM_PROMPT_SECRET',
      profile: {
        fullName: 'Soline Lumière',
        role: 'Companion & Archivist',
        language: 'English, French',
      },
      modelConfig: { mode: 'shared' },
    });

    // 2. Clara (colleague with localized alias + authored calling card + secret prompt & secret general memory)
    const clara = dal.createPersona(userA.id, {
      name: 'Clara',
      roleLabel: 'Systems Architect',
      tagline: 'Calm distributed-systems engineer.',
      callingCard: 'Clara specializes in SQLite storage engines, consensus protocols, and clean API boundaries.',
      systemPrompt: 'You are Clara. CLARA_RAW_SYSTEM_PROMPT_DO_NOT_LEAK',
      sections: {
        personality: 'CLARA_RAW_PERSONALITY_SECTION_DO_NOT_LEAK',
      },
      profile: {
        fullName: 'Clara Vance',
        role: 'Principal Systems Engineer',
        age: '34',
        language: 'English, Korean',
      },
      localizedMeta: {
        ko: {
          name: '클라라',
          fullName: '클라라 밴스',
          roleLabel: '시스템 아키텍트',
        },
      },
      modelConfig: { mode: 'shared' },
    });

    // 3. Mina (colleague WITHOUT authored callingCard -> exercises zero-cost Personality fallback)
    const mina = dal.createPersona(userA.id, {
      name: 'Mina',
      roleLabel: 'Botanical Illustrator',
      systemPrompt: 'You are Mina. MINA_RAW_SYSTEM_SECRET',
      sections: {
        personality: 'Observant watercolourist who sketches alpine flora and explains botanical morphology clearly.',
      },
      profile: {
        role: 'Field Illustrator',
      },
      modelConfig: { mode: 'shared' },
    });

    // Secret general memory on Clara (must NEVER leak in browse_solier)
    dal.createMemoryTopic(userA.id, {
      personaId: clara.id,
      title: 'Clara Private Diary Topic',
      summary: 'CLARA_GENERAL_MEMORY_SECRET',
      content: 'CLARA_GENERAL_MEMORY_CONTENT_DO_NOT_LEAK',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });

    // Containers for User A:
    // - Open Workspace "Atlas Studio" with:
    //   * Open child Project "Solar Engine"
    //   * Explicitly Locked child Project "Vault Ops" (`is_locked = 1`)
    const openWs = dal.createWorkspace(userA.id, {
      name: 'Atlas Studio',
      instructions: 'Shared engineering studio for renewable propulsion prototypes and field manuals.',
      isLocked: false,
    });
    const openProj = dal.createProject(userA.id, {
      workspaceId: openWs.id,
      name: 'Solar Engine',
      instructions: 'Concentrated solar thermal turbine benchmarks and nozzle tolerances.',
      isLocked: false,
    });
    const lockedChildProj = dal.createProject(userA.id, {
      workspaceId: openWs.id,
      name: 'Vault Ops',
      instructions: 'VAULT_OPS_SECRET_INSTRUCTIONS',
      isLocked: true,
    });
    dal.updateProject(lockedChildProj.id, userA.id, { isLocked: true });

    // - Externally Locked Workspace "Confidential R&D" (`is_locked = 1`) with:
    //   * Unlocked child Project "Stealth Drone" (`is_locked = 0`, inherits parent lock!)
    //   * Explicitly Locked child Project "Omega Core" (`is_locked = 1`, stays locked even when parent Workspace is granted!)
    const lockedWs = dal.createWorkspace(userA.id, {
      name: 'Confidential R&D',
      instructions: 'CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS',
      isLocked: true,
    });
    dal.updateWorkspace(lockedWs.id, userA.id, { isLocked: true });
    const hiddenChildProj = dal.createProject(userA.id, {
      workspaceId: lockedWs.id,
      name: 'Stealth Drone',
      instructions: 'STEALTH_DRONE_PROJECT_INSTRUCTIONS',
      isLocked: false,
    });
    const doubleLockedChildProj = dal.createProject(userA.id, {
      workspaceId: lockedWs.id,
      name: 'Omega Core',
      instructions: 'OMEGA_CORE_DOUBLE_LOCKED_SECRET',
      isLocked: true,
    });
    dal.updateProject(doubleLockedChildProj.id, userA.id, { isLocked: true });

    // Files across containers
    dal.addWorkspaceFile(openWs.id, {
      driveFileId: 'drive-ws-open-1',
      filename: 'studio-charter.md',
      mimeType: 'text/markdown',
      sizeBytes: 2048,
    });
    dal.addProjectFile(openProj.id, {
      driveFileId: 'drive-proj-open-1',
      filename: 'turbine-specs.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 524288,
    });
    dal.addProjectFile(lockedChildProj.id, {
      driveFileId: 'drive-proj-vault-1',
      filename: 'vault-keys.txt',
      mimeType: 'text/plain',
      sizeBytes: 512,
    });
    dal.addWorkspaceFile(lockedWs.id, {
      driveFileId: 'drive-ws-locked-1',
      filename: 'rd-roadmap.md',
      mimeType: 'text/markdown',
      sizeBytes: 4096,
    });

    // Memory / Note topics across containers
    dal.createMemoryTopic(userA.id, {
      workspaceId: openWs.id,
      title: 'Studio Naming Rules',
      summary: 'ISO metric units and kebab-case CAD files',
      content: 'Use metric tolerances everywhere.',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });
    dal.createMemoryTopic(userA.id, {
      workspaceId: openWs.id,
      personaId: soli.id,
      title: 'Soli Studio Bookmark',
      summary: 'Remind Alex about Friday design review',
      content: 'Friday review checklist.',
      authorType: 'persona',
      authorPersonaId: soli.id,
    });
    dal.createMemoryTopic(userA.id, {
      workspaceId: openWs.id,
      personaId: clara.id,
      title: 'Clara Private Studio Lens',
      summary: 'CLARA_PERSONAL_WORKSPACE_NOTE_SECRET',
      content: 'CLARA_PERSONAL_WORKSPACE_NOTE_SECRET',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });
    dal.createMemoryTopic(userA.id, {
      workspaceId: openWs.id,
      projectId: openProj.id,
      title: 'Nozzle Alloy Decision',
      summary: 'Inconel 718 selected for 850C stage',
      content: 'Inconel 718 passed thermal cycling.',
      authorType: 'user',
    });
    const lockedWsTopic = dal.createMemoryTopic(userA.id, {
      workspaceId: lockedWs.id,
      title: 'Solid-State Electrolyte Formula',
      summary: 'Sulfide glass doping ratio 70:30',
      content: 'CONFIDENTIAL_ELECTROLYTE_CONTENT_70_30',
      authorType: 'user',
    });
    const doubleLockedTopic = dal.createMemoryTopic(userA.id, {
      workspaceId: lockedWs.id,
      projectId: doubleLockedChildProj.id,
      title: 'Omega Core Calibration',
      summary: 'OMEGA_CORE_NOTE_SUMMARY',
      content: 'OMEGA_CORE_NOTE_CONTENT',
      authorType: 'user',
    });

    // Helper to create a conversation with 1 turn (user + assistant)
    const seedChat = ({ personaId, workspaceId = null, projectId = null, title, userText, assistantText, isPrivate = false }) => {
      const conv = dal.createConversation(userA.id, {
        personaId,
        workspaceId,
        projectId,
        title,
        isPrivate,
      });
      dal.createMessage(conv.id, { role: 'user', content: userText });
      dal.createMessage(conv.id, { role: 'assistant', content: assistantText });
      return conv;
    };

    const soliUnfiledChat = seedChat({
      personaId: soli.id,
      title: 'Morning Reading List',
      userText: 'Recommend three essays on medieval architecture.',
      assistantText: 'Here are three essays on sunlit solar rooms.',
    });
    const soliPrivateUnfiled = seedChat({
      personaId: soli.id,
      title: 'SOLI_PRIVATE_UNFILED_SECRET_CHAT',
      userText: 'Private journal entry',
      assistantText: 'Kept off the record.',
      isPrivate: true,
    });
    // Empty 0-message stub for Soli (must be excluded from counts/lists)
    dal.createConversation(userA.id, {
      personaId: soli.id,
      title: 'Empty Stub Chat',
    });
    const claraUnfiledChat = seedChat({
      personaId: clara.id,
      title: 'CLARA_UNFILED_PERSONAL_CHAT_DO_NOT_LEAK',
      userText: 'Clara personal systems notes',
      assistantText: 'Personal reply',
    });

    const openWsClaraChat = seedChat({
      personaId: clara.id,
      workspaceId: openWs.id,
      title: 'Studio Kickoff Architecture',
      userText: 'Draft the telemetry bus layout.',
      assistantText: 'Proposed CAN-FD telemetry bus.',
    });
    seedChat({
      personaId: soli.id,
      workspaceId: openWs.id,
      title: 'PRIVATE_STUDIO_SALARY_CHAT',
      userText: 'Confidential budget note',
      assistantText: 'Private response',
      isPrivate: true,
    });
    const openProjSoliChat = seedChat({
      personaId: soli.id,
      workspaceId: openWs.id,
      projectId: openProj.id,
      title: 'Turbine Rotor Tolerance Log',
      userText: 'Check rotor clearance at 40,000 RPM.',
      assistantText: 'Clearance verified at 0.18 mm.',
    });
    seedChat({
      personaId: clara.id,
      workspaceId: openWs.id,
      projectId: lockedChildProj.id,
      title: 'VAULT_OPS_LOCKED_CHAT_TITLE',
      userText: 'Vault rotation schedule',
      assistantText: 'Rotated.',
    });
    const lockedWsChat = seedChat({
      personaId: clara.id,
      workspaceId: lockedWs.id,
      title: 'Electrolyte Synthesis Batch 4',
      userText: 'Sulfide electrolyte annealing curve at 520C',
      assistantText: 'Annealing curve stabilized.',
    });
    const hiddenChildProjChat = seedChat({
      personaId: clara.id,
      workspaceId: lockedWs.id,
      projectId: hiddenChildProj.id,
      title: 'Airframe Acoustic Signature',
      userText: 'Measure rotor acoustic dBA at 50 meters',
      assistantText: 'Measured 34 dBA.',
    });
    const doubleLockedChat = seedChat({
      personaId: clara.id,
      workspaceId: lockedWs.id,
      projectId: doubleLockedChildProj.id,
      title: 'OMEGA_CORE_CHAT_TITLE',
      userText: 'Omega core magnetic containment',
      assistantText: 'Contained.',
    });

    // Active session conversation (Soli, unfiled, Study + Memory + Chat Reference enabled)
    const activeChat = dal.createConversation(userA.id, {
      personaId: soli.id,
      title: 'Active Study Session',
      browseSolierEnabled: true,
      chatReferenceEnabled: true,
    });
    dal.createMessage(activeChat.id, { role: 'user', content: 'Hello Soli!' });
    dal.createMessage(activeChat.id, { role: 'assistant', content: 'Welcome back to the study!' });

    // Second independent conversation (to prove session grants never leak across chats)
    const otherChat = dal.createConversation(userA.id, {
      personaId: soli.id,
      title: 'Separate Untainted Chat',
      browseSolierEnabled: true,
      chatReferenceEnabled: true,
    });

    const baseCtx = () => ({
      userId: userA.id,
      conversationId: activeChat.id,
      personaId: soli.id,
      workspaceId: null,
      projectId: null,
      memoryWriteEnabled: true,
      chatReferenceEnabled: true,
      browseSolierEnabled: true,
      containerGrants: dal.getConversationContainerGrants(activeChat.id, userA.id),
    });

    const callTool = (name, input, ctx) => executeToolCall({ id: 'call-1', name, input }, ctx);

    // =========================================================================
    // 1. Capability Precedence, Route Validation & Prompt Assembly
    // =========================================================================
    console.log('\n1. Capability precedence (chat -> persona -> off), validation & prompt assembly');

    await check('resolveBrowseSolierEnabled honors chat override -> persona default -> off', () => {
      const enabledPersona = dal.createPersona(userA.id, {
        name: 'StudyDefaultOn',
        systemPrompt: 'x',
        modelConfig: { mode: 'shared', browseSolierEnabled: true },
      });
      assert.equal(resolveBrowseSolierEnabled(userA.id, { browse_solier_enabled: null, persona_id: soli.id }), false);
      assert.equal(resolveBrowseSolierEnabled(userA.id, { browse_solier_enabled: null, persona_id: enabledPersona.id }), true);
      assert.equal(resolveBrowseSolierEnabled(userA.id, { browse_solier_enabled: 0, persona_id: enabledPersona.id }), false);
      assert.equal(resolveBrowseSolierEnabled(userA.id, { browse_solier_enabled: 1, persona_id: soli.id }), true);
      assert.equal(resolveBrowseSolierEnabled(userA.id, { browse_solier_enabled: null, persona_id: null }), false);
      assert.equal(resolveBrowseSolierEnabled(userA.id, null), false);
      dal.deletePersona(enabledPersona.id, userA.id);
    });

    await check('POST & PUT /api/personas validate modelConfig.browseSolierEnabled boolean', async () => {
      const badCreate = await httpJson(port, 'POST', '/api/personas', {
        token: tokenA,
        body: { name: 'Bad', systemPrompt: 'x', modelConfig: { browseSolierEnabled: 'yes' } },
      });
      assert.equal(badCreate.status, 400);

      const badUpdate = await httpJson(port, 'PUT', `/api/personas/${soli.id}`, {
        token: tokenA,
        body: { modelConfig: { mode: 'shared', browseSolierEnabled: 'yes' } },
      });
      assert.equal(badUpdate.status, 400);

      const goodUpdate = await httpJson(port, 'PUT', `/api/personas/${soli.id}`, {
        token: tokenA,
        body: { modelConfig: { mode: 'shared', browseSolierEnabled: true } },
      });
      assert.equal(goodUpdate.status, 200);
      assert.equal(goodUpdate.body.modelConfig.browseSolierEnabled, true);

      // Restore Soli default OFF
      const restore = await httpJson(port, 'PUT', `/api/personas/${soli.id}`, {
        token: tokenA,
        body: { modelConfig: { mode: 'shared' } },
      });
      assert.equal(restore.status, 200);
    });

    await check('POST & PUT /api/conversations validate browseSolierEnabled tri-state and expose lockedContainerGrants', async () => {
      const badCreate = await httpJson(port, 'POST', '/api/conversations', {
        token: tokenA,
        body: { personaId: soli.id, title: 'Bad', browseSolierEnabled: 'yes' },
      });
      assert.equal(badCreate.status, 400);

      const created = await httpJson(port, 'POST', '/api/conversations', {
        token: tokenA,
        body: { personaId: soli.id, title: 'Study Override Chat', browseSolierEnabled: true },
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.browseSolierEnabled, true);
      assert.deepEqual(created.body.lockedContainerGrants, { workspaces: {}, projects: {}, everGranted: false });

      const resetNull = await httpJson(port, 'PUT', `/api/conversations/${created.body.id}`, {
        token: tokenA,
        body: { browseSolierEnabled: null },
      });
      assert.equal(resetNull.status, 200);
      assert.equal(resetNull.body.browseSolierEnabled, null);
      dal.deleteConversation(created.body.id, userA.id);
    });

    await check('POST /api/chat/preview advertises browse_solier + ## Study Browsing across Anthropic, Google & OpenAI when active and lists Study Browsing inactive when off', async () => {
      const providers = [
        { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        { provider: 'google', model: 'gemini-2.5-flash' },
        { provider: 'openai', model: 'gpt-5.1' },
      ];

      for (const p of providers) {
        const onRes = await httpJson(port, 'POST', '/api/chat/preview', {
          token: tokenA,
          body: {
            provider: p.provider,
            model: p.model,
            conversationId: activeChat.id,
            messages: [{ role: 'user', content: 'What is in the study?' }],
          },
        });
        assert.equal(onRes.status, 200, `${p.provider} preview ON should 200`);
        const onRaw = JSON.stringify(onRes.body.body);
        assert.ok(onRaw.includes('## Study Browsing'), `${p.provider} should include ## Study Browsing`);
        assert.ok(onRaw.includes('browse_solier'), `${p.provider} should advertise browse_solier tool`);

        const offChat = dal.createConversation(userA.id, {
          personaId: soli.id,
          title: 'Study Off Preview',
          browseSolierEnabled: false,
        });
        const offRes = await httpJson(port, 'POST', '/api/chat/preview', {
          token: tokenA,
          body: {
            provider: p.provider,
            model: p.model,
            conversationId: offChat.id,
            messages: [{ role: 'user', content: 'Hello' }],
          },
        });
        assert.equal(offRes.status, 200);
        const offRaw = JSON.stringify(offRes.body.body);
        assert.ok(!offRaw.includes('## Study Browsing'), `${p.provider} OFF must omit ## Study Browsing`);
        assert.ok(offRaw.includes('Study Browsing'), `${p.provider} OFF must list Study Browsing in Inactive section`);
        dal.deleteConversation(offChat.id, userA.id);
      }
    });

    await check('executeToolCall and runToolLoop hard-reject browse_solier when browseSolierEnabled === false', async () => {
      const directDenied = await callTool(
        'browse_solier',
        { path: '/' },
        { ...baseCtx(), browseSolierEnabled: false }
      );
      assert.equal(directDenied.isError, true);
      assert.ok(directDenied.content.includes('turned off for this session'));

      let round = 0;
      const capturedResults = [];
      const fakeProvider = {
        extractUsage: () => null,
        extractToolCalls: (data) => (data.calls
          ? { calls: data.calls, rawAssistantMessage: { role: 'assistant', content: '' } }
          : null),
        buildToolResultMessage(_calls, results) {
          capturedResults.push(...results);
          return { role: 'user', content: JSON.stringify(results) };
        },
        formatChatResult(data) {
          return { text: data.text || '' };
        },
        async chatRaw() {
          round++;
          if (round === 1) {
            return {
              calls: [
                { id: 'call-1', name: 'browse_solier', input: { path: '/' } },
                { id: 'call-2', name: 'nonexistent_tool', input: {} },
              ],
            };
          }
          return { text: 'Blocked cleanly.' };
        },
      };

      const loopTools = resolveAdvertisedTools(true, false, false, false, false, false, false, false);
      const out = await runToolLoop({
        providerModule: fakeProvider,
        provider: 'anthropic',
        apiKey: 'fake',
        params: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }], tools: loopTools },
        toolContext: { ...baseCtx(), browseSolierEnabled: false },
      });
      assert.equal(out.result.text, 'Blocked cleanly.');
      assert.equal(capturedResults.length, 2);
      assert.equal(capturedResults[0].isError, true);
      assert.ok(capturedResults[0].content.includes('not enabled in this session'));
      assert.equal(capturedResults[1].isError, true);
      assert.ok(!capturedResults[1].content.includes('browse_solier'), 'Unknown tool error must not advertise disabled browse_solier');
      assert.equal(out.toolEvents[0].ok, false);
    });

    // =========================================================================
    // 2. Virtual Study Shelves (`/`, `/workspaces`, `/projects`, `/unfiled`, `/personas`)
    // =========================================================================
    console.log('\n2. browse_solier virtual study shelves & privacy boundaries');

    await check('`/` study overview shows workspaces, locked markers without child leaks, own unfiled count, and persona roster', async () => {
      const res = await callTool('browse_solier', {}, baseCtx());
      assert.ok(!res.isError);
      assert.equal(res.display.browsePath, '/');
      assert.ok(res.content.includes('## Solier Study Overview (`/`)'));
      assert.ok(res.content.includes('Atlas Studio'));
      assert.ok(res.content.includes('Solar Engine'));
      assert.ok(!res.content.includes('[locked] Workspace "Vault Ops"'));
      assert.ok(res.content.includes('[locked] Project "Vault Ops"'));
      assert.ok(res.content.includes('[locked] Workspace "Confidential R&D"'));
      // Hidden child projects inside externally Locked Workspace must NEVER leak!
      assert.ok(!res.content.includes('Stealth Drone'), 'must not leak hidden child project inside Locked Workspace');
      assert.ok(!res.content.includes('Omega Core'), 'must not leak double-locked child project inside Locked Workspace');
      // Unfiled count counts Soli's 2 non-private unfiled chats with messages (activeChat + soliUnfiledChat; excludes Clara's unfiled, Soli's private, and 0-msg stub)
      assert.ok(res.content.includes('2 non-private unfiled chats with you'));
      assert.ok(res.content.includes('Soli (you)'));
      assert.ok(res.content.includes('Clara'));
      assert.ok(res.content.includes('Mina'));
    });

    await check('`/workspaces` and `/workspaces/Atlas Studio` list instructions, files, non-private chats, and visible notes while excluding locked child project & other persona personal notes', async () => {
      const listRes = await callTool('browse_solier', { path: '/workspaces' }, baseCtx());
      assert.ok(!listRes.isError);
      assert.ok(listRes.content.includes('Atlas Studio'));
      assert.ok(listRes.content.includes('[locked] Workspace "Confidential R&D"'));
      assert.ok(!listRes.content.includes('Stealth Drone'));

      const detailRes = await callTool('browse_solier', { path: '/workspaces/Atlas Studio' }, baseCtx());
      assert.ok(!detailRes.isError);
      assert.equal(detailRes.display.browsePath, '/workspaces/Atlas Studio');
      assert.ok(detailRes.content.includes('Shared engineering studio for renewable propulsion'));
      assert.ok(detailRes.content.includes('Solar Engine'));
      assert.ok(detailRes.content.includes('[locked] Project "Vault Ops"'));
      assert.ok(!detailRes.content.includes('vault-keys.txt'), 'must not leak files inside locked child project');
      assert.ok(detailRes.content.includes('studio-charter.md'));
      assert.ok(detailRes.content.includes('Studio Kickoff Architecture'));
      assert.ok(detailRes.content.includes(`chat_id: ${openWsClaraChat.id}`));
      assert.ok(detailRes.content.includes('Host: Clara'));
      assert.ok(detailRes.content.includes('Turbine Rotor Tolerance Log'));
      assert.ok(detailRes.content.includes('Host: Soli (you)'));
      assert.ok(!detailRes.content.includes('PRIVATE_STUDIO_SALARY_CHAT'), 'must exclude Private workspace chats');
      assert.ok(!detailRes.content.includes('VAULT_OPS_LOCKED_CHAT_TITLE'), 'must exclude locked child project chats');
      // Notes: Shared + Soli's Personal note visible; Clara's Personal note hidden!
      assert.ok(detailRes.content.includes('Studio Naming Rules'));
      assert.ok(detailRes.content.includes('added by Clara'));
      assert.ok(detailRes.content.includes('Soli Studio Bookmark'));
      assert.ok(detailRes.content.includes('added by you'));
      assert.ok(!detailRes.content.includes('Clara Private Studio Lens'), 'must hide another persona personal workspace note');
      assert.ok(!detailRes.content.includes('CLARA_PERSONAL_WORKSPACE_NOTE_SECRET'));
    });

    await check('`/projects`, `/projects/Solar Engine`, and `/workspaces/Atlas Studio/projects/Solar Engine` resolve cleanly and never list projects inside Locked Workspaces', async () => {
      const listRes = await callTool('browse_solier', { path: '/projects' }, baseCtx());
      assert.ok(!listRes.isError);
      assert.ok(listRes.content.includes('Solar Engine'));
      assert.ok(listRes.content.includes('[locked] Project "Atlas Studio / Vault Ops"'));
      assert.ok(!listRes.content.includes('Stealth Drone'), 'must hide child projects of Locked Workspaces');
      assert.ok(!listRes.content.includes('Omega Core'));

      for (const p of ['/projects/Solar Engine', `/projects/${openProj.id}`, '/workspaces/Atlas Studio/projects/Solar Engine', '/workspaces/Atlas Studio/Solar Engine']) {
        const projRes = await callTool('browse_solier', { path: p }, baseCtx());
        assert.ok(!projRes.isError);
        assert.ok(projRes.content.includes('Concentrated solar thermal turbine benchmarks'));
        assert.ok(projRes.content.includes('turbine-specs.pdf'));
        assert.ok(projRes.content.includes('Turbine Rotor Tolerance Log'));
        assert.ok(projRes.content.includes('Nozzle Alloy Decision'));
      }
    });

    await check('`/unfiled` lists only active persona non-private unfiled chats with >= 1 message', async () => {
      const res = await callTool('browse_solier', { path: '/unfiled' }, baseCtx());
      assert.ok(!res.isError);
      assert.ok(res.content.includes('Morning Reading List'));
      assert.ok(res.content.includes(`chat_id: ${soliUnfiledChat.id}`));
      assert.ok(!res.content.includes('SOLI_PRIVATE_UNFILED_SECRET_CHAT'));
      assert.ok(!res.content.includes('Empty Stub Chat'));
      assert.ok(!res.content.includes('CLARA_UNFILED_PERSONAL_CHAT_DO_NOT_LEAK'));
    });

    await check('`/personas` and `/personas/<name_or_localized_alias>` expose Calling Cards + zero-cost fallback and never leak raw prompts or General memories', async () => {
      const rosterRes = await callTool('browse_solier', { path: '/personas' }, baseCtx());
      assert.ok(!rosterRes.isError);
      assert.ok(rosterRes.content.includes('### Soli — you'));
      assert.ok(rosterRes.content.includes('### Clara (클라라)'));
      assert.ok(rosterRes.content.includes('Systems Architect — Calm distributed-systems engineer.'));
      assert.ok(rosterRes.content.includes('Clara specializes in SQLite storage engines'));
      // Mina has no authored callingCard -> uses zero-cost Personality fallback!
      assert.ok(rosterRes.content.includes('### Mina'));
      assert.ok(rosterRes.content.includes('Role / Tagline: Botanical Illustrator'));
      assert.ok(rosterRes.content.includes('Observant watercolourist who sketches alpine flora'));
      // Zero secret leaks
      for (const secret of [
        'SOLI_PRIVATE_SYSTEM_PROMPT_SECRET',
        'CLARA_RAW_SYSTEM_PROMPT_DO_NOT_LEAK',
        'CLARA_RAW_PERSONALITY_SECTION_DO_NOT_LEAK',
        'MINA_RAW_SYSTEM_SECRET',
        'CLARA_GENERAL_MEMORY_SECRET',
        'CLARA_GENERAL_MEMORY_CONTENT_DO_NOT_LEAK',
        'CLARA_UNFILED_PERSONAL_CHAT_DO_NOT_LEAK',
      ]) {
        assert.ok(!rosterRes.content.includes(secret), `roster must never leak ${secret}`);
      }

      // Lookup Clara by Korean localized alias `클라라`!
      const claraByAlias = await callTool('browse_solier', { path: '/personas/클라라' }, baseCtx());
      assert.ok(!claraByAlias.isError);
      assert.ok(claraByAlias.content.includes('### Clara (클라라)'));
      assert.ok(claraByAlias.content.includes('Clara Vance (클라라 밴스)'));
      assert.ok(claraByAlias.content.includes('Principal Systems Engineer'));
      assert.ok(claraByAlias.content.includes('Clara specializes in SQLite storage engines'));
      assert.ok(!claraByAlias.content.includes('CLARA_RAW_SYSTEM_PROMPT_DO_NOT_LEAK'));
      assert.ok(!claraByAlias.content.includes('CLARA_GENERAL_MEMORY_SECRET'));
    });

    await check('unknown shelf path returns clean guidance and oversized shelf clamps to BROWSE_SOLIER_MAX_CHARS', async () => {
      const unknown = await callTool('browse_solier', { path: '/nonexistent-shelf' }, baseCtx());
      assert.equal(unknown.isError, true);
      assert.ok(unknown.content.includes('Unknown shelf path "/nonexistent-shelf"'));

      // Temporarily add 30 long-title notes to openProj to exceed 16 KB if needed, or verify clamp invariants
      const tempIds = [];
      for (let i = 0; i < 30; i++) {
        const t = dal.createMemoryTopic(userA.id, {
          workspaceId: openWs.id,
          projectId: openProj.id,
          title: `Long Engineering Topic ${i} ${'X'.repeat(120)}`,
          summary: 'Y'.repeat(280),
          content: 'Body',
          authorType: 'user',
        });
        tempIds.push(t.id);
      }
      const bigRes = await callTool('browse_solier', { path: `/projects/${openProj.id}` }, baseCtx());
      assert.ok(!bigRes.isError);
      assert.ok(bigRes.content.length <= BROWSE_SOLIER_MAX_CHARS);
      for (const id of tempIds) dal.deleteMemoryTopic(id, userA.id);
    });

    // =========================================================================
    // 3. Locked Container Permission Prompts & Ephemeral Grants (`once` / `chat` / `deny`)
    // =========================================================================
    console.log('\n3. Locked container permission prompts, ephemeral grants & Aux anti-bleed');

    await check('all 7 cognitive tools return structured lockedPrompt metadata without leaking hidden child projects inside Locked Workspaces', async () => {
      const ctx = baseCtx();

      // 1. browse_solier on Locked Workspace
      const browseWs = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, ctx);
      assert.equal(browseWs.display.meta, 'locked');
      assert.deepEqual(browseWs.display.lockedPrompt, {
        containerType: 'workspace',
        containerId: lockedWs.id,
        containerName: 'Confidential R&D',
      });
      assert.ok(!browseWs.content.includes('CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS'));

      // 2. browse_solier on subpath inside Locked Workspace -> prompts for PARENT Workspace without leaking child name,
      //    while probing `/projects/<hidden_name_or_id>` directly returns not-found (preventing enumeration oracle leaks!)
      const browseHiddenSubpath = await callTool('browse_solier', { path: '/workspaces/Confidential R&D/projects/Stealth Drone' }, ctx);
      assert.equal(browseHiddenSubpath.display.meta, 'locked');
      assert.deepEqual(browseHiddenSubpath.display.lockedPrompt, {
        containerType: 'workspace',
        containerId: lockedWs.id,
        containerName: 'Confidential R&D',
      });
      assert.ok(!browseHiddenSubpath.content.includes('Stealth Drone'));

      const probeHiddenByName = await callTool('browse_solier', { path: '/projects/Stealth Drone' }, ctx);
      assert.equal(probeHiddenByName.isError, true);
      assert.ok(probeHiddenByName.content.includes('was not found in accessible shelves'));

      const probeHiddenById = await callTool('browse_solier', { path: `/projects/${hiddenChildProj.id}` }, ctx);
      assert.equal(probeHiddenById.isError, true);
      assert.ok(!probeHiddenById.content.includes('Stealth Drone'));

      // 3. browse_solier on explicitly locked child project inside OPEN Workspace -> prompts for Project with parentWorkspaceName
      const browseVault = await callTool('browse_solier', { path: '/projects/Vault Ops' }, ctx);
      assert.equal(browseVault.display.meta, 'locked');
      assert.deepEqual(browseVault.display.lockedPrompt, {
        containerType: 'project',
        containerId: lockedChildProj.id,
        containerName: 'Vault Ops',
        parentWorkspaceName: 'Atlas Studio',
      });

      // 4. read_memories & search_memories on Locked Workspace
      const readMem = await callTool('read_memories', { scope: 'workspace:Confidential R&D' }, ctx);
      assert.equal(readMem.display.meta, 'locked');
      assert.equal(readMem.display.lockedPrompt.containerId, lockedWs.id);

      const searchMem = await callTool('search_memories', { query: 'Sulfide', scope: 'Confidential R&D' }, ctx);
      assert.equal(searchMem.display.meta, 'locked');
      assert.equal(searchMem.display.lockedPrompt.containerId, lockedWs.id);

      // 5. recent_chats, search_chats, and read_chat (including read_chat on hiddenChildProjChat!)
      const recChats = await callTool('recent_chats', { scope: 'Confidential R&D' }, ctx);
      assert.equal(recChats.display.meta, 'locked');
      assert.equal(recChats.display.lockedPrompt.containerId, lockedWs.id);

      const srchChats = await callTool('search_chats', { query: 'annealing', scope: 'Confidential R&D' }, ctx);
      assert.equal(srchChats.display.meta, 'locked');
      assert.equal(srchChats.display.lockedPrompt.containerId, lockedWs.id);

      const readHiddenChat = await callTool('read_chat', { chat_id: hiddenChildProjChat.id }, ctx);
      assert.equal(readHiddenChat.display.meta, 'locked');
      assert.deepEqual(readHiddenChat.display.lockedPrompt, {
        containerType: 'workspace',
        containerId: lockedWs.id,
        containerName: 'Confidential R&D',
      });
      assert.ok(!readHiddenChat.content.includes('Stealth Drone'));
      assert.ok(!readHiddenChat.content.includes('Airframe Acoustic Signature'));
    });

    await check('POST /api/conversations/:id/container-grant validates inputs and enforces cross-user isolation', async () => {
      const badType = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'folder', containerId: lockedWs.id, grant: 'once' },
      });
      assert.equal(badType.status, 400);

      const badGrant = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'forever' },
      });
      assert.equal(badGrant.status, 400);

      const missingContainer = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: 'nonexistent-ws-id', grant: 'once' },
      });
      assert.equal(missingContainer.status, 404);

      const crossUser = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenB,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'once' },
      });
      assert.equal(crossUser.status, 404);
    });

    await check("`'once'` grant unlocks Locked Workspace across multi-tool single turn, keeps double-locked child Project locked, never mutates DB is_locked, and auto-expires after turn completion", async () => {
      const grantRes = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'once' },
      });
      assert.equal(grantRes.status, 200);
      assert.deepEqual(grantRes.body.lockedContainerGrants, {
        workspaces: { [lockedWs.id]: 'once' },
        projects: {},
        everGranted: true,
      });

      // Persistent DB flag MUST remain locked (1)!
      const wsRow = dal.getWorkspaceById(lockedWs.id, userA.id);
      assert.equal(wsRow.is_locked, 1);

      // Snapshot turn grants at turn start (exact flow of POST /api/chat & /api/chat/stream)
      const turnGrants = dal.getConversationContainerGrants(activeChat.id, userA.id);
      const turnCtx = { ...baseCtx(), containerGrants: turnGrants };

      // Multiple cognitive tools in the SAME turn all see the unlocked Workspace + its non-explicitly-locked child "Stealth Drone"!
      const browseGranted = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, turnCtx);
      assert.ok(!browseGranted.isError);
      assert.notEqual(browseGranted.display.meta, 'locked');
      assert.ok(browseGranted.content.includes('CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS'));
      assert.ok(browseGranted.content.includes('Stealth Drone'));
      assert.ok(browseGranted.content.includes('[locked] Project "Omega Core"'), 'double-locked child project stays locked!');
      assert.ok(!browseGranted.content.includes('OMEGA_CORE_CHAT_TITLE'));

      const readMemGranted = await callTool('read_memories', { ids: [lockedWsTopic.id] }, turnCtx);
      assert.ok(!readMemGranted.isError);
      assert.ok(readMemGranted.content.includes('CONFIDENTIAL_ELECTROLYTE_CONTENT_70_30'));

      const searchChatsGranted = await callTool('search_chats', { query: 'acoustic' }, turnCtx);
      assert.ok(!searchChatsGranted.isError);
      assert.ok(searchChatsGranted.content.includes('Airframe Acoustic Signature'));

      const readChatGranted = await callTool('read_chat', { chat_id: lockedWsChat.id }, turnCtx);
      assert.ok(!readChatGranted.isError);
      assert.ok(readChatGranted.content.includes('Sulfide electrolyte annealing curve at 520C'));

      // Explicitly locked child project "Omega Core" (`projects.is_locked = 1`) MUST still be locked!
      const omegaStillLocked = await callTool('browse_solier', { path: `/projects/${doubleLockedChildProj.id}` }, turnCtx);
      assert.equal(omegaStillLocked.display.meta, 'locked');
      assert.equal(omegaStillLocked.display.lockedPrompt.containerType, 'project');
      assert.equal(omegaStillLocked.display.lockedPrompt.containerId, doubleLockedChildProj.id);

      // Consume 'once' grants at turn completion
      const afterTurnGrants = dal.consumeOnceContainerGrants(activeChat.id, userA.id, turnGrants);
      assert.deepEqual(afterTurnGrants, {
        workspaces: {},
        projects: {},
        everGranted: true,
      });

      // Next turn: Confidential R&D is automatically locked again!
      const nextTurnBrowse = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, baseCtx());
      assert.equal(nextTurnBrowse.display.meta, 'locked');
      assert.ok(!nextTurnBrowse.content.includes('CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS'));
    });

    await check("`'chat'` grant persists across turns of that chat only, stays locked in other chats, and `'deny'` immediately revokes it", async () => {
      const grantChatRes = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'chat' },
      });
      assert.equal(grantChatRes.status, 200);
      assert.equal(grantChatRes.body.lockedContainerGrants.workspaces[lockedWs.id], 'chat');

      // Survives consumeOnceContainerGrants across turns
      const turnGrants = dal.getConversationContainerGrants(activeChat.id, userA.id);
      dal.consumeOnceContainerGrants(activeChat.id, userA.id, turnGrants);

      const turn2Browse = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, baseCtx());
      assert.notEqual(turn2Browse.display.meta, 'locked');
      assert.ok(turn2Browse.content.includes('CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS'));

      // Meanwhile, `otherChat` STILL sees Confidential R&D as locked!
      const otherChatCtx = {
        ...baseCtx(),
        conversationId: otherChat.id,
        containerGrants: dal.getConversationContainerGrants(otherChat.id, userA.id),
      };
      const otherChatBrowse = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, otherChatCtx);
      assert.equal(otherChatBrowse.display.meta, 'locked');
      assert.ok(!otherChatBrowse.content.includes('CONFIDENTIAL_RD_WORKSPACE_INSTRUCTIONS'));

      // Revoke via `grant: 'deny'`
      const revokeRes = await httpJson(port, 'POST', `/api/conversations/${activeChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'deny' },
      });
      assert.equal(revokeRes.status, 200);
      assert.deepEqual(revokeRes.body.lockedContainerGrants, {
        workspaces: {},
        projects: {},
        everGranted: true,
      });

      const afterRevokeBrowse = await callTool('browse_solier', { path: '/workspaces/Confidential R&D' }, baseCtx());
      assert.equal(afterRevokeBrowse.display.meta, 'locked');
    });

    await check('outbound Aux anti-bleed: tainted conversation (`everGranted === true`) skips post-chat memory_extract even after grant expires or is revoked', async () => {
      let providerCalled = false;
      const extractRes = await runPostChatMemoryExtraction(userA.id, activeChat.id, {
        callProvider: async () => {
          providerCalled = true;
          return JSON.stringify({
            operations: [
              {
                action: 'create',
                scope: 'persona',
                title: 'Leaked Electrolyte Secret',
                summary: 'Should never be written',
                content: 'CONFIDENTIAL_ELECTROLYTE_CONTENT_70_30',
              },
            ],
          });
        },
      });
      assert.equal(extractRes.status, 'skipped');
      assert.equal(extractRes.reason, 'locked_grant_tainted');
      assert.equal(providerCalled, false, 'Aux extraction provider must not even be called on a grant-tainted chat');

      // Meanwhile, untainted `otherChat` (even without a `user_profile.preferredName`) proceeds normally!
      dal.createMessage(otherChat.id, { role: 'user', content: 'I prefer Earl Grey tea in the afternoon.' });
      dal.createMessage(otherChat.id, { role: 'assistant', content: 'Noted, Earl Grey in the afternoon!' });
      let untaintedCalled = false;
      const untaintedRes = await runPostChatMemoryExtraction(userA.id, otherChat.id, {
        callProvider: async () => {
          untaintedCalled = true;
          return JSON.stringify({ operations: [] });
        },
      });
      assert.equal(untaintedRes.status, 'ok');
      assert.equal(untaintedCalled, true);
    });

    // =========================================================================
    // 4. Independent Code Review Regression Checks (H1, M1, M2, M3, M4, N1, N2)
    // =========================================================================
    console.log('\n4. Review regression checks (H1, M1, M2, M3, M4, N1, N2)');

    await check('H1: save_memory blocks outbound Persona General promotion inside Locked home containers (defaulting omitted scope to container) and blocks writes in grant-tainted chats', async () => {
      const soliGeneralTopic = dal.createMemoryTopic(userA.id, {
        personaId: soli.id,
        title: 'Soli General Habit',
        summary: 'General preference',
        content: 'Initial general memory',
        authorType: 'persona',
        authorPersonaId: soli.id,
      });

      // Case A: Active chat lives INSIDE Locked Workspace `lockedWs` (or its child project `hiddenChildProj`)
      const insideLockedWsChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        workspaceId: lockedWs.id,
        projectId: hiddenChildProj.id,
        title: 'Inside Locked Workspace Chat',
      });
      const insideLockedCtx = {
        userId: userA.id,
        conversationId: insideLockedWsChat.id,
        personaId: soli.id,
        workspace: dal.getWorkspaceById(lockedWs.id, userA.id),
        project: dal.getProjectById(hiddenChildProj.id, userA.id),
        memoryWriteEnabled: true,
        containerGrants: dal.getConversationContainerGrants(insideLockedWsChat.id, userA.id),
      };

      // 1) Explicit `scope: "persona"` create inside Locked home MUST be rejected
      const explicitPersonaCreate = await callTool(
        'save_memory',
        { action: 'create', scope: 'persona', title: 'Leaked Secret', content: 'CONFIDENTIAL_70_30' },
        insideLockedCtx
      );
      assert.equal(explicitPersonaCreate.isError, true);

      // 2) Updating an existing Persona General topic from inside a Locked home MUST be rejected
      const updatePersonaGeneral = await callTool(
        'save_memory',
        { action: 'update', id: soliGeneralTopic.id, content: 'APPENDED_LOCKED_SECRET' },
        insideLockedCtx
      );
      assert.equal(updatePersonaGeneral.isError, true);

      // 3) Omitting `scope` on `create` inside a Locked home defaults to the active Project/Workspace (NEVER Persona General!)
      const defaultScopeCreate = await callTool(
        'save_memory',
        { action: 'create', title: 'Contained Rotor Note', content: 'Stays inside locked project' },
        insideLockedCtx
      );
      assert.ok(!defaultScopeCreate.isError, defaultScopeCreate.content);
      assert.equal(defaultScopeCreate.display.memoryScope, 'project');
      const createdRow = dal.getMemoryTopicById(defaultScopeCreate.display.topicId, userA.id);
      assert.equal(createdRow.projectId, hiddenChildProj.id);
      assert.equal(createdRow.personaId, null);

      // Case B: Grant-tainted external session (`activeChat` has `everGranted === true`)
      // Even in an unfiled or open-workspace chat, once `everGranted` is true, `save_memory` create/update
      // is blocked so secrets read during a temporary grant cannot bleed out!
      const taintedCreate = await callTool(
        'save_memory',
        { action: 'create', scope: 'persona', title: 'Tainted Bleed Attempt', content: 'CONFIDENTIAL_70_30' },
        baseCtx()
      );
      assert.equal(taintedCreate.isError, true);
      assert.ok(taintedCreate.content.includes('temporarily unlocked'));

      const taintedUpdate = await callTool(
        'save_memory',
        { action: 'update', id: soliGeneralTopic.id, content: 'CONFIDENTIAL_70_30' },
        baseCtx()
      );
      assert.equal(taintedUpdate.isError, true);

      dal.deleteMemoryTopic(createdRow.id, userA.id);
      dal.deleteMemoryTopic(soliGeneralTopic.id, userA.id);
      dal.deleteConversation(insideLockedWsChat.id, userA.id);
    });

    await check('M1: read_memories({ ids }) prevents slug/UUID enumeration oracle leaks on Locked containers and colliding slugs', async () => {
      // Seed a colliding slug `shared-roadmap` in BOTH unlocked `openWs` and locked `lockedWs`
      const openCollide = dal.createMemoryTopic(userA.id, {
        workspaceId: openWs.id,
        title: 'Shared Roadmap',
        summary: 'Open studio roadmap',
        content: 'OPEN_STUDIO_ROADMAP_BODY',
        authorType: 'user',
      });
      const lockedCollide = dal.createMemoryTopic(userA.id, {
        workspaceId: lockedWs.id,
        title: 'Shared Roadmap',
        summary: 'Secret R&D roadmap',
        content: 'SECRET_RD_ROADMAP_BODY',
        authorType: 'user',
      });

      // 1) Probing guessable slugs inside Locked Workspace `lockedWs` via `ids` returns Not found (no locked oracle!)
      const probeLockedSlug = await callTool(
        'read_memories',
        { ids: ['solid-state-electrolyte-formula', 'workspace:solid-state-electrolyte-formula', 'omega-core-calibration'] },
        baseCtx()
      );
      assert.ok(!probeLockedSlug.display?.lockedPrompt, 'slug ids probe must not emit lockedPrompt oracle');
      assert.notEqual(probeLockedSlug.display?.meta, 'locked');
      assert.ok(probeLockedSlug.content.includes('Not found:'));
      assert.ok(!probeLockedSlug.content.includes('Confidential R&D'));
      assert.ok(!probeLockedSlug.content.includes('Omega Core'));

      // Exact 128-bit UUID lookup (e.g. re-reading an ID after a `'once'` grant expired) prompts on the
      // Locked container while masking hidden child project names behind the parent Locked Workspace.
      const exactUuidLocked = await callTool('read_memories', { ids: [doubleLockedTopic.id] }, baseCtx());
      assert.equal(exactUuidLocked.display?.meta, 'locked');
      assert.deepEqual(exactUuidLocked.display?.lockedPrompt, {
        containerType: 'workspace',
        containerId: lockedWs.id,
        containerName: 'Confidential R&D',
      });
      assert.ok(!exactUuidLocked.content.includes('Omega Core'));

      // 2) Reading colliding slug `shared-roadmap` returns ONLY the unlocked topic without leaking `[Locked container]`
      const readColliding = await callTool('read_memories', { ids: ['shared-roadmap'] }, baseCtx());
      assert.ok(readColliding.content.includes('OPEN_STUDIO_ROADMAP_BODY'));
      assert.ok(!readColliding.content.includes('SECRET_RD_ROADMAP_BODY'));
      assert.ok(!readColliding.content.includes('[Locked container]'));
      assert.ok(!readColliding.display?.lockedPrompt);

      // 3) Explicit container-scoped `read_memories({ scope: "workspace:Confidential R&D" })` STILL emits lockedPrompt!
      const scopedLocked = await callTool('read_memories', { scope: 'workspace:Confidential R&D' }, baseCtx());
      assert.equal(scopedLocked.display?.meta, 'locked');
      assert.equal(scopedLocked.display?.lockedPrompt?.containerId, lockedWs.id);

      dal.deleteMemoryTopic(openCollide.id, userA.id);
      dal.deleteMemoryTopic(lockedCollide.id, userA.id);
    });

    await check('M2 & M3: POST /container-grant rejects unlocked containers without tainting, re-locking a container revokes prior chat grants, and resetContainerGrants clears state', async () => {
      const cleanChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Clean Grant Lifecycle Chat',
      });

      // 1) Attempting to grant `'once'` or `'chat'` on an ALREADY UNLOCKED workspace (`openWs`) or project (`openProj`) -> 400 & untainted!
      const grantUnlockedWs = await httpJson(port, 'POST', `/api/conversations/${cleanChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: openWs.id, grant: 'once' },
      });
      assert.equal(grantUnlockedWs.status, 400);
      const grantUnlockedProj = await httpJson(port, 'POST', `/api/conversations/${cleanChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'project', containerId: openProj.id, grant: 'chat' },
      });
      assert.equal(grantUnlockedProj.status, 400);
      assert.deepEqual(dal.getConversationContainerGrants(cleanChat.id, userA.id), {
        workspaces: {},
        projects: {},
        everGranted: false,
      });

      // 2) Grant `'chat'` on Locked Workspace `lockedWs` + Locked Project `lockedChildProj`
      const g1 = await httpJson(port, 'POST', `/api/conversations/${cleanChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'workspace', containerId: lockedWs.id, grant: 'chat' },
      });
      assert.equal(g1.status, 200);
      const g2 = await httpJson(port, 'POST', `/api/conversations/${cleanChat.id}/container-grant`, {
        token: tokenA,
        body: { containerType: 'project', containerId: lockedChildProj.id, grant: 'chat' },
      });
      assert.equal(g2.status, 200);

      // Unlocking and re-locking `lockedWs` & `lockedChildProj` MUST revoke prior session grants while keeping `everGranted: true`!
      dal.updateWorkspace(lockedWs.id, userA.id, { isLocked: false });
      dal.updateWorkspace(lockedWs.id, userA.id, { isLocked: true });
      dal.updateProject(lockedChildProj.id, userA.id, { isLocked: false });
      dal.updateProject(lockedChildProj.id, userA.id, { isLocked: true });

      assert.deepEqual(dal.getConversationContainerGrants(cleanChat.id, userA.id), {
        workspaces: {},
        projects: {},
        everGranted: true,
      });

      // 3) M3: `PUT /api/conversations/:id` with `{ resetContainerGrants: true }` (used by Clear messages) resets grants + everGranted
      const cleared = await httpJson(port, 'PUT', `/api/conversations/${cleanChat.id}`, {
        token: tokenA,
        body: { title: 'New Chat', resetContainerGrants: true },
      });
      assert.equal(cleared.status, 200);
      assert.deepEqual(cleared.body.lockedContainerGrants, {
        workspaces: {},
        projects: {},
        everGranted: false,
      });

      dal.deleteConversation(cleanChat.id, userA.id);
    });

    await check("M4: aborting a turn AFTER tool execution still consumes `'once'` grants (preventing infinite reuse via mid-reply Stop)", async () => {
      const stopChat = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Stop After Tool Chat',
        browseSolierEnabled: true,
      });
      dal.setConversationContainerGrant(stopChat.id, userA.id, {
        containerType: 'workspace',
        containerId: lockedWs.id,
        grant: 'once',
      });
      const turnGrants = dal.getConversationContainerGrants(stopChat.id, userA.id);
      const ac = new AbortController();
      let round = 0;

      const abortAfterToolProvider = {
        extractUsage: () => null,
        extractToolCalls: (data) => (data.calls
          ? { calls: data.calls, rawAssistantMessage: { role: 'assistant', content: '' } }
          : null),
        buildToolResultMessage: (_calls, results) => ({ role: 'user', content: JSON.stringify(results) }),
        formatChatResult: (data) => ({ text: data.text || '' }),
        async chatRaw() {
          round++;
          if (round === 1) {
            return { calls: [{ id: 'c1', name: 'browse_solier', input: { path: '/workspaces/Confidential R&D' } }] };
          }
          // Round 2: model starts answering after already reading the locked workspace, then user clicks Stop!
          ac.abort();
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        },
      };

      const loopTools = resolveAdvertisedTools(false, false, false, false, false, false, false, true);
      const loopRes = await runToolLoop({
        providerModule: abortAfterToolProvider,
        provider: 'anthropic',
        apiKey: 'fake',
        params: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'check R&D' }], tools: loopTools },
        toolContext: {
          userId: userA.id,
          conversationId: stopChat.id,
          personaId: soli.id,
          browseSolierEnabled: true,
          containerGrants: turnGrants,
        },
        signal: ac.signal,
      });
      assert.equal(loopRes.aborted, true);
      assert.equal(loopRes.toolEvents.length, 1);
      // Because a tool ran during the turn (`toolEvents.length > 0`), `runToolLoop` / route must consume `'once'` grants!
      const postAbortGrants = dal.getConversationContainerGrants(stopChat.id, userA.id);
      assert.deepEqual(postAbortGrants.workspaces, {}, 'once grant must be consumed once tools ran in that turn');
      assert.equal(postAbortGrants.everGranted, true);

      dal.deleteConversation(stopChat.id, userA.id);
    });

    await check('N1 & N2: browse_solier tags [current chat] on active conversation and avoids duplicating Role/Basic details inside fallback Calling card', async () => {
      const unfiledRes = await callTool('browse_solier', { path: '/unfiled' }, baseCtx());
      assert.ok(unfiledRes.content.includes(`"Active Study Session" [current chat] (chat_id: ${activeChat.id})`));

      const minaRes = await callTool('browse_solier', { path: '/personas/Mina' }, baseCtx());
      const callingCardLine = minaRes.content.split('\n').find((l) => l.startsWith('- Calling card:')) || '';
      assert.ok(callingCardLine.includes('Observant watercolourist'));
      assert.ok(!callingCardLine.includes('Field Illustrator'), 'fallback calling card in /personas should not duplicate Basic details already shown above');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Windows file-handle release timing
    }
  }

  console.log('\n' + '='.repeat(72));
  if (failures > 0) {
    console.error(`MEM-06 FAILED (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('ALL MEM-06 TESTS PASSED');
})();
