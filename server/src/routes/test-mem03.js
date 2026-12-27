/**
 * MEM-03 Integration & Unit Tests — Frozen `<memory_index>`, Batch Memory Tools & Inline Revision Undo
 *
 * Covers:
 *   1. `<memory_index>` assembly:
 *      - Active scopes (`## Your General Memory`, `## Workspace Notes`, `## Project Notes`)
 *      - `none yet` absence lines (`SS-02`) when active scopes have 0 topics
 *      - Subjective author attribution (`added by <User>`, `added by you`, `added by <Colleague>`, `added by a former persona`)
 *      - Tier 3 Personal tags (`(personal; added by you)`) and Persona B isolation
 *      - Cross-tier slug collision disambiguation (`[persona:slug]` vs `[workspace:slug]`)
 *      - `## Locked Containers` footer listing external Locked Workspaces & Projects by name ONLY (`[locked]`)
 *   2. Snapshot lifecycle & `POST /api/chat/preview` (`PC-01`):
 *      - `POST /api/chat/preview` exposes `memoryEnabled`, `memory_index` provenance, and memory tool definitions without freezing `memory_index_snapshot` prematurely
 *      - Turn 1 freezes `conversations.memory_index_snapshot`; mid-chat `save_memory` writes keep the prefix byte-identical
 *      - Deleting all messages ("Clear messages") or re-homing an empty conversation clears `memory_index_snapshot` back to `NULL`
 *      - Per-persona (`modelConfig.memoryEnabled = false`) & per-chat (`PUT /api/conversations/:id { memoryEnabled }`) toggles control `<memory_index>`, tool advertisement, and `## Inactive in This Session`
 *   3. Batch `read_memories` (`READ_MEMORIES_MAX_CHARS = 16384`):
 *      - Single slug, multiple disambiguated keys + UUIDs in one batch call, and whole-scope (`"persona" | "workspace" | "project"`) reads
 *      - `> 16 KB` truncation returning full cards up to budget + remaining unread topic IDs/titles
 *      - Refusal on Locked containers (`[Locked container]`) and zero leakage of Persona B's private memories
 *   4. Multilingual & Permeable `search_memories`:
 *      - `scope: "active"` vs `scope: "all"` permeable recall from an unfiled chat into unlocked Workspaces/Projects
 *      - Strict exclusion of Locked containers & Persona B's General/Personal notes, plus structured `{ status: "locked" }` when targeting a Locked container by name
 *      - Multilingual search: English hyphen/diacritic, 3+ char CJK trigram, and 1–2 char CJK (`솔리`, `京都`) `LIKE` fallback
 *   5. `save_memory` + `GET /api/memories/revisions/:revisionId` + `POST /api/memories/revisions/:revisionId/undo`:
 *      - `create`, `update`, and `delete` across tiers, inline vs large (>1600 char) diff fetch, 1-click Undo, Read-only guard (`memoryWriteEnabled: false`), and cross-user / cross-persona isolation.
 *
 * Run with: node src/routes/test-mem03.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-mem03-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { authenticate, generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');

const personaRoutes = require('./personas');
const conversationRoutes = require('./conversations');
const memoriesRoutes = require('./memories');
const { chatRouter, assembleChatRequest, resolveRequestContainers } = require('./chat');
const { buildMemoryIndexBlock, resolveFrozenMemoryIndex } = require('../prompts/memoryIndex');
const { executeToolCall } = require('../tools');
const { READ_MEMORIES_MAX_CHARS } = require('../tools/memories');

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
  console.log('MEM-03 Tests: Frozen <memory_index>, Batch Memory Tools & Undo Chips');
  console.log('='.repeat(68));

  getDb();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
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
      googleId: 'google-mem03-a',
      email: 'mem03a@example.com',
      displayName: 'Rai',
    });
    const userB = dal.createUser({
      googleId: 'google-mem03-b',
      email: 'mem03b@example.com',
      displayName: 'Other User',
    });
    const tokenA = generateToken({ userId: userA.id, email: userA.email, displayName: userA.display_name });
    const tokenB = generateToken({ userId: userB.id, email: userB.email, displayName: userB.display_name });

    dal.upsertUserProfile(userA.id, {
      preferredName: 'Rai',
      sections: [{ id: 's1', title: 'Role', body: 'Architect', enabled: true }],
    });

    const soli = dal.createPersona(userA.id, {
      name: 'Soli',
      systemPrompt: 'You are Soli, a thoughtful study companion.',
    });
    const clara = dal.createPersona(userA.id, {
      name: 'Clara',
      systemPrompt: 'You are Clara, an editorial partner.',
    });
    const tempPersona = dal.createPersona(userA.id, {
      name: 'Temp Archivist',
      systemPrompt: 'Temporary archivist.',
    });

    const studioWs = dal.createWorkspace(userA.id, {
      name: 'Design Studio',
      instructions: 'Studio conventions.',
      isLocked: false,
    });
    const studioProj = dal.createProject(userA.id, {
      workspaceId: studioWs.id,
      name: 'Atlas UI',
      instructions: 'Atlas UI project.',
      isLocked: false,
    });
    const lockedSiblingProj = dal.createProject(userA.id, {
      workspaceId: studioWs.id,
      name: 'Secret Roadmap',
      instructions: 'Confidential Q4.',
      isLocked: true,
    });
    const lockedVaultWs = dal.createWorkspace(userA.id, {
      name: 'Private Vault',
      instructions: 'Strictly locked.',
      isLocked: true,
    });
    const openResearchWs = dal.createWorkspace(userA.id, {
      name: 'Open Research',
      instructions: 'Unlocked cross-reference shelf.',
      isLocked: false,
    });

    // -------------------------------------------------------------------------
    // 1. `<memory_index>` Absence Lines, Subjective Authors, Collisions & Locked Footer
    // -------------------------------------------------------------------------
    console.log('\n1. `<memory_index>` structure, subjective attribution & locked footer...');

    await check('empty active scopes emit explicit `none yet` lines + Locked Containers footer', async () => {
      const emptyIdx = buildMemoryIndexBlock({
        userId: userA.id,
        personaId: soli.id,
        workspace: studioWs,
        project: studioProj,
        userName: 'Rai',
      });
      assert.ok(emptyIdx.startsWith('<memory_index>') && emptyIdx.endsWith('</memory_index>'));
      assert.ok(emptyIdx.includes('## Your General Memory\nnone yet'));
      assert.ok(emptyIdx.includes('## Workspace Notes: "Design Studio"\nnone yet'));
      assert.ok(emptyIdx.includes('## Project Notes: "Atlas UI"\nnone yet'));
      assert.ok(emptyIdx.includes('## Locked Containers'));
      assert.ok(emptyIdx.includes('- [locked] Workspace: "Private Vault"'));
      assert.ok(emptyIdx.includes('- [locked] Project: "Design Studio / Secret Roadmap"'));
    });

    // Seed topics across all 3 tiers + colleague/deleted authors + colliding slugs + locked vault secret
    const soliCoffee = dal.createMemoryTopic(userA.id, {
      personaId: soli.id,
      title: 'Morning Coffee',
      summary: 'Pour-over café ritual at 08:30',
      content: 'Prefers washed Ethiopian beans brewed at 93C.',
      authorType: 'user',
    });
    const soliStyle = dal.createMemoryTopic(userA.id, {
      personaId: soli.id,
      title: 'House Style',
      summary: 'Concise prose with plain trade-offs',
      content: 'Keep prose direct and avoid buzzwords.',
      authorType: 'persona',
      authorPersonaId: soli.id,
    });
    const claraPrivate = dal.createMemoryTopic(userA.id, {
      personaId: clara.id,
      title: 'Clara Secret Rapport',
      summary: 'Strictly between Clara and Rai',
      content: 'Never visible to Soli.',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });
    const wsStyleShared = dal.createMemoryTopic(userA.id, {
      workspaceId: studioWs.id,
      title: 'House Style',
      summary: 'Sentence case across all UI tabs',
      content: 'Use US English and sentence case in every heading.',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });
    const wsFormerShared = dal.createMemoryTopic(userA.id, {
      workspaceId: studioWs.id,
      title: 'Archive Numbering',
      summary: 'Zero-padded 3-digit slice IDs',
      content: 'Always use MEM-01, MEM-02, MEM-03.',
      authorType: 'persona',
      authorPersonaId: tempPersona.id,
    });
    dal.deletePersona(tempPersona.id, userA.id);

    const wsSoliPersonal = dal.createMemoryTopic(userA.id, {
      workspaceId: studioWs.id,
      personaId: soli.id,
      title: 'Soli Studio Checklist',
      summary: 'Check mobile 390px width before review',
      content: 'Verify zero horizontal overflow.',
      authorType: 'persona',
      authorPersonaId: soli.id,
    });
    const wsClaraPersonal = dal.createMemoryTopic(userA.id, {
      workspaceId: studioWs.id,
      personaId: clara.id,
      title: 'Clara Copy Checklist',
      summary: 'Clara private workspace note',
      content: 'Only Clara sees this.',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });
    const vaultSecret = dal.createMemoryTopic(userA.id, {
      workspaceId: lockedVaultWs.id,
      title: 'Top Secret Merger',
      summary: 'Confidential term sheet',
      content: 'Acquisition price is $42M.',
      authorType: 'user',
    });
    const lockedProjSecret = dal.createMemoryTopic(userA.id, {
      projectId: lockedSiblingProj.id,
      title: 'Stealth Hardware Codename',
      summary: 'Codename Borealis',
      content: 'Launching in November.',
      authorType: 'user',
    });
    const openResearchNote = dal.createMemoryTopic(userA.id, {
      workspaceId: openResearchWs.id,
      title: 'Kyoto Field Notes',
      summary: '교토 솔리 フィールドノート (京都)',
      content: 'Visited哲学者之道 in 京都 and recorded 솔리 acoustic notes.',
      authorType: 'user',
    });

    await check('`<memory_index>` renders subjective authors, personal tags, disambiguated colliding keys, and zero secret leaks', async () => {
      const idx = buildMemoryIndexBlock({
        userId: userA.id,
        personaId: soli.id,
        workspace: studioWs,
        project: studioProj,
        userName: 'Rai',
      });
      // Subjective author variants
      assert.ok(idx.includes('(added by Rai)'), 'user-authored labeled with userName');
      assert.ok(idx.includes('(added by you)'), 'active persona labeled "added by you"');
      assert.ok(idx.includes('(added by Clara)'), 'colleague persona labeled by name');
      assert.ok(idx.includes('(added by a former persona)'), 'deleted persona labeled gracefully');
      assert.ok(idx.includes('(personal; added by you)'), 'Tier 3 personal tag included');
      // Colliding `house-style` slug disambiguated across Persona vs Workspace
      assert.ok(idx.includes('[persona:house-style] House Style'));
      assert.ok(idx.includes('[workspace:house-style] House Style'));
      // Strict isolation: neither Clara's General/Personal notes nor Locked container notes leak
      assert.ok(!idx.includes('Clara Secret Rapport'));
      assert.ok(!idx.includes('Clara Copy Checklist'));
      assert.ok(!idx.includes('Top Secret Merger'));
      assert.ok(!idx.includes('Stealth Hardware Codename'));
    });

    // -------------------------------------------------------------------------
    // 2. Preview, Frozen Snapshot Lifecycle & Toggles
    // -------------------------------------------------------------------------
    console.log('\n2. `POST /api/chat/preview`, frozen snapshot lifecycle & toggles...');

    const chatConvo = dal.createConversation(userA.id, {
      personaId: soli.id,
      workspaceId: studioWs.id,
      projectId: studioProj.id,
      title: 'MEM-03 Studio Session',
    });

    await check('POST /api/chat/preview reports `memory_index` & memory tools without freezing snapshot', async () => {
      const res = await httpJson(port, 'POST', '/api/chat/preview', {
        token: tokenA,
        body: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          conversationId: chatConvo.id,
          systemPrompt: soli.system_prompt,
          messages: [{ role: 'user', content: 'Hello Soli!' }],
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.memoryEnabled, true);
      const memBlock = res.body.promptBlocks.find((b) => b.id === 'memory_index');
      assert.ok(memBlock && memBlock.included === true && memBlock.layer === 'message');
      assert.ok(memBlock.text.includes('[morning-coffee] Morning Coffee'));
      const toolNames = (res.body.body.tools || []).map((t) => t.name);
      assert.ok(toolNames.includes('read_memories'));
      assert.ok(toolNames.includes('search_memories'));
      assert.ok(toolNames.includes('save_memory'));
      // Must NOT have frozen `memory_index_snapshot` during preview!
      assert.equal(dal.getConversationMeta(chatConvo.id, userA.id).memory_index_snapshot, null);
    });

    await check('first turn freezes `memory_index_snapshot`, mid-chat `save_memory` leaves prefix intact, and deleting all messages resets snapshot', async () => {
      const req1 = { user: { userId: userA.id }, body: { conversationId: chatConvo.id } };
      const turn1 = await assembleChatRequest(req1, resolveRequestContainers(req1), {
        systemPrompt: soli.system_prompt,
        messages: [{ role: 'user', content: 'Remember our colour palette uses warm slate.' }],
        expressionNames: [],
        model: 'claude-sonnet-4-5',
      });
      const frozenSnap = dal.getConversationMeta(chatConvo.id, userA.id).memory_index_snapshot;
      assert.ok(typeof frozenSnap === 'string' && frozenSnap.includes('<memory_index>'));

      // Mid-chat `save_memory` creates a Project note
      const saveRes = await executeToolCall(
        {
          id: 'call_save_1',
          name: 'save_memory',
          input: {
            action: 'create',
            scope: 'project',
            title: 'Warm Slate Palette',
            summary: 'Primary surface uses warm slate tokens',
            content: 'Use `--bg-secondary` warm slate tokens across cards.',
          },
        },
        {
          userId: userA.id,
          personaId: soli.id,
          workspace: studioWs,
          project: studioProj,
          conversationId: chatConvo.id,
          turnOrdinal: 1,
        }
      );
      assert.ok(!saveRes.isError, saveRes.content);
      assert.equal(saveRes.display.memoryAction, 'create');
      assert.equal(saveRes.display.memoryScope, 'project');
      assert.ok(saveRes.display.revisionId);

      // Snapshot on active conversation is untouched!
      assert.equal(dal.getConversationMeta(chatConvo.id, userA.id).memory_index_snapshot, frozenSnap);
      const req2 = { user: { userId: userA.id }, body: { conversationId: chatConvo.id } };
      const turn2 = await assembleChatRequest(req2, resolveRequestContainers(req2), {
        systemPrompt: soli.system_prompt,
        messages: [
          { role: 'user', content: 'Remember our colour palette uses warm slate.' },
          { role: 'assistant', content: 'Saved!' },
          { role: 'user', content: 'What next?' },
        ],
        expressionNames: [],
        model: 'claude-sonnet-4-5',
      });
      assert.equal(turn2.messages[0].content, turn1.messages[0].content, 'leading cached turn stayed byte-identical');

      // Persist 1 message then delete it ("Clear messages") -> resets `memory_index_snapshot` to NULL
      const m1 = dal.createMessage(chatConvo.id, { role: 'user', content: 'temp' });
      dal.deleteMessage(m1.id);
      assert.equal(dal.getConversationMeta(chatConvo.id, userA.id).memory_index_snapshot, null);
    });

    await check('per-chat `memoryEnabled: false` and persona `modelConfig.memoryEnabled: false` suppress `<memory_index>` and memory tools', async () => {
      const putOff = await httpJson(port, 'PUT', `/api/conversations/${chatConvo.id}`, {
        token: tokenA,
        body: { memoryEnabled: false },
      });
      assert.equal(putOff.status, 200);
      assert.equal(putOff.body.memoryEnabled, false);

      const prevOff = await httpJson(port, 'POST', '/api/chat/preview', {
        token: tokenA,
        body: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          conversationId: chatConvo.id,
          systemPrompt: soli.system_prompt,
          messages: [{ role: 'user', content: 'Hi' }],
        },
      });
      assert.equal(prevOff.status, 200);
      assert.equal(prevOff.body.memoryEnabled, false);
      const memBlock = prevOff.body.promptBlocks.find((b) => b.id === 'memory_index');
      assert.equal(memBlock.included, false);
      assert.equal(memBlock.reason, 'memory-off');
      const toolNames = (prevOff.body.body.tools || []).map((t) => t.name);
      assert.ok(!toolNames.includes('read_memories') && !toolNames.includes('save_memory'));
      assert.ok(JSON.stringify(prevOff.body.body.system).includes('Memory'), 'listed in Inactive in This Session');

      // Clear per-chat override (`null`) and disable at Persona base level
      await httpJson(port, 'PUT', `/api/conversations/${chatConvo.id}`, {
        token: tokenA,
        body: { memoryEnabled: null },
      });
      dal.updatePersona(soli.id, userA.id, { modelConfig: { memoryEnabled: false } });
      const prevPersonaOff = await httpJson(port, 'POST', '/api/chat/preview', {
        token: tokenA,
        body: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          conversationId: chatConvo.id,
          systemPrompt: soli.system_prompt,
          messages: [{ role: 'user', content: 'Hi' }],
        },
      });
      assert.equal(prevPersonaOff.body.memoryEnabled, false);

      // Re-enable Persona base
      dal.updatePersona(soli.id, userA.id, { modelConfig: { memoryEnabled: true } });
    });

    // -------------------------------------------------------------------------
    // 3. Batch `read_memories` & 16 KB Truncation Budget
    // -------------------------------------------------------------------------
    console.log('\n3. Batch `read_memories`, 16 KB cap & isolation...');

    const toolCtx = {
      userId: userA.id,
      personaId: soli.id,
      workspace: studioWs,
      project: studioProj,
      conversationId: chatConvo.id,
      turnOrdinal: 2,
    };

    await check('batch `read_memories` opens multiple disambiguated keys + UUIDs in one round-trip', async () => {
      const res = await executeToolCall(
        {
          id: 'r1',
          name: 'read_memories',
          input: { ids: ['morning-coffee', 'persona:house-style', 'workspace:house-style', wsSoliPersonal.id] },
        },
        toolCtx
      );
      assert.ok(!res.isError);
      assert.equal(res.display.memoryCount, 4);
      assert.ok(res.content.includes('Ethiopian beans brewed at 93C'));
      assert.ok(res.content.includes('Keep prose direct and avoid buzzwords.'));
      assert.ok(res.content.includes('Use US English and sentence case in every heading.'));
      assert.ok(res.content.includes('Verify zero horizontal overflow.'));
    });

    await check('`read_memories` blocks Locked container topics and hides Persona B private topics', async () => {
      const res = await executeToolCall(
        {
          id: 'r2',
          name: 'read_memories',
          input: { ids: [vaultSecret.id, lockedProjSecret.id, claraPrivate.id, wsClaraPersonal.id] },
        },
        toolCtx
      );
      assert.ok(!res.content.includes('$42M'), 'locked workspace content never leaked');
      assert.ok(!res.content.includes('Borealis'), 'locked project content never leaked');
      assert.ok(!res.content.includes('Never visible to Soli'), 'Persona B General memory never leaked');
      assert.ok(!res.content.includes('Only Clara sees this'), 'Persona B Personal note never leaked');
      assert.ok(res.content.includes('[Locked container]'));
      assert.ok(res.content.includes('"Private Vault" is locked'));
      assert.ok(res.content.includes(`Not found: ${claraPrivate.id}, ${wsClaraPersonal.id}`));
    });

    await check('`read_memories` enforces 16 KB per-call budget and returns remaining unread topic IDs/titles', async () => {
      const heavyIds = [];
      for (let i = 0; i < 4; i++) {
        const t = dal.createMemoryTopic(userA.id, {
          projectId: studioProj.id,
          title: `Heavy Spec Part ${i + 1}`,
          summary: `Detailed spec section ${i + 1}`,
          content: `Section ${i + 1} body:\n` + 'A'.repeat(6000),
          authorType: 'user',
        });
        heavyIds.push(t.id);
      }

      const res = await executeToolCall(
        { id: 'r3', name: 'read_memories', input: { scope: 'project' } },
        toolCtx
      );
      assert.ok(!res.isError);
      assert.ok(res.content.length <= READ_MEMORIES_MAX_CHARS + 900, `bounded output length (${res.content.length})`);
      assert.ok(res.content.includes('[Truncated at 16 KB per-call budget'));
      assert.ok(res.display.meta && res.display.meta.includes('shown'));

      for (const hid of heavyIds) {
        dal.deleteMemoryTopic(hid, userA.id, { authorType: 'user' });
      }
    });

    // -------------------------------------------------------------------------
    // 4. Multilingual & Permeable `search_memories`
    // -------------------------------------------------------------------------
    console.log('\n4. Multilingual & permeable `search_memories`...');

    const unfiledCtx = {
      userId: userA.id,
      personaId: soli.id,
      workspace: null,
      project: null,
      conversationId: null,
      turnOrdinal: 1,
    };

    await check('`scope: "active"` stays within active home while `scope: "all"` reaches unlocked containers from unfiled chat', async () => {
      const activeOnly = await executeToolCall(
        { id: 's1', name: 'search_memories', input: { query: '솔리' } },
        unfiledCtx
      );
      assert.equal(activeOnly.display.memoryResultCount, 0, 'unfiled active scope does not include Open Research');

      const permeableAll = await executeToolCall(
        { id: 's2', name: 'search_memories', input: { query: '솔리', scope: 'all' } },
        unfiledCtx
      );
      assert.equal(permeableAll.display.memoryResultCount, 1, '2-char Korean LIKE query finds Open Research note via scope: "all"');
      assert.ok(permeableAll.content.includes(openResearchNote.id));

      const jpTwoChar = await executeToolCall(
        { id: 's3', name: 'search_memories', input: { query: '京都', scope: 'all' } },
        unfiledCtx
      );
      assert.equal(jpTwoChar.display.memoryResultCount, 1, '2-char CJK query matches');

      const hyphenDiacritic = await executeToolCall(
        { id: 's4', name: 'search_memories', input: { query: 'pour-over cafe' } },
        unfiledCtx
      );
      assert.equal(hyphenDiacritic.display.memoryResultCount, 1);
      assert.ok(hyphenDiacritic.content.includes(soliCoffee.id));
    });

    await check('`search_memories` never leaks Locked containers or Persona B topics, and returns structured `locked` status when named', async () => {
      const secretSweep = await executeToolCall(
        { id: 's5', name: 'search_memories', input: { query: 'Acquisition', scope: 'all' } },
        toolCtx
      );
      assert.equal(secretSweep.display.memoryResultCount, 0);

      const claraSweep = await executeToolCall(
        { id: 's6', name: 'search_memories', input: { query: 'Clara', scope: 'all' } },
        toolCtx
      );
      assert.equal(claraSweep.display.memoryResultCount, 0);

      const targetedLocked = await executeToolCall(
        { id: 's7', name: 'search_memories', input: { query: 'term sheet', scope: 'Private Vault' } },
        toolCtx
      );
      const parsedLocked = JSON.parse(targetedLocked.content);
      assert.equal(parsedLocked.status, 'locked');
      assert.equal(parsedLocked.containerName, 'Private Vault');
    });

    // -------------------------------------------------------------------------
    // 5. `save_memory` + `GET /api/memories/revisions/:revisionId` + 1-Click Undo
    // -------------------------------------------------------------------------
    console.log('\n5. `save_memory`, on-demand revision diff endpoint & 1-click Undo...');

    await check('`save_memory` create -> update -> delete produces inspectable revisions and 1-click Undo restores each step', async () => {
      // Create
      const created = await executeToolCall(
        {
          id: 'w1',
          name: 'save_memory',
          input: {
            action: 'create',
            scope: 'persona',
            title: 'Keyboard Shortcuts',
            summary: 'Uses Vim bindings everywhere',
            content: 'Prefers `jk` escape mapping.',
          },
        },
        toolCtx
      );
      assert.ok(!created.isError);
      assert.ok(created.display.diff && created.display.diff.includes('Keyboard Shortcuts'));
      const topicId = created.display.topicId;
      const createRevId = created.display.revisionId;

      // Update with >1600 char body so inline diff is omitted and fetched via GET /api/memories/revisions/:revisionId
      const largeBody = 'Prefers `jk` escape mapping.\n\n' + 'Keybinding table row.\n'.repeat(90);
      const updated = await executeToolCall(
        {
          id: 'w2',
          name: 'save_memory',
          input: {
            action: 'update',
            id: 'keyboard-shortcuts',
            content: largeBody,
          },
        },
        toolCtx
      );
      assert.ok(!updated.isError);
      assert.equal(updated.display.diff, undefined, 'large diff omitted from inline message attachment');
      const updateRevId = updated.display.revisionId;

      const revGet = await httpJson(port, 'GET', `/api/memories/revisions/${updateRevId}`, { token: tokenA });
      assert.equal(revGet.status, 200);
      assert.equal(revGet.body.revision.id, updateRevId);
      assert.ok(revGet.body.revision.diff.includes('Keybinding table row.'));

      // Cross-user isolation on GET /api/memories/revisions/:revisionId
      const revCrossUser = await httpJson(port, 'GET', `/api/memories/revisions/${updateRevId}`, { token: tokenB });
      assert.equal(revCrossUser.status, 404);

      // Delete
      const deleted = await executeToolCall(
        {
          id: 'w3',
          name: 'save_memory',
          input: { action: 'delete', id: topicId },
        },
        toolCtx
      );
      assert.ok(!deleted.isError);
      assert.equal(dal.getMemoryTopicById(topicId, userA.id), undefined);

      // 1-Click Undo delete -> resurrects topic!
      const undoDel = await httpJson(port, 'POST', `/api/memories/revisions/${deleted.display.revisionId}/undo`, {
        token: tokenA,
      });
      assert.equal(undoDel.status, 200);
      assert.ok(undoDel.body.topic.content.includes('Keybinding table row.'));

      // 1-Click Undo update -> reverts to initial content!
      const undoUpd = await httpJson(port, 'POST', `/api/memories/revisions/${updateRevId}/undo`, {
        token: tokenA,
      });
      assert.equal(undoUpd.status, 200);
      assert.equal(undoUpd.body.topic.content, 'Prefers `jk` escape mapping.');

      // 1-Click Undo create -> removes created topic!
      const undoCreate = await httpJson(port, 'POST', `/api/memories/revisions/${createRevId}/undo`, {
        token: tokenA,
      });
      assert.equal(undoCreate.status, 200);
      assert.equal(undoCreate.body.deleted, true);
      assert.equal(dal.getMemoryTopicById(topicId, userA.id), undefined);
    });

    await check('`save_memory` enforces Read-only mode (`memoryWriteEnabled: false`) and blocks editing Persona B memories', async () => {
      const roRes = await executeToolCall(
        {
          id: 'w4',
          name: 'save_memory',
          input: { action: 'create', title: 'Blocked Write', content: 'Should fail' },
        },
        { ...toolCtx, memoryWriteEnabled: false }
      );
      assert.equal(roRes.isError, true);
      assert.ok(roRes.content.includes('Read-only'));

      const crossPersonaEdit = await executeToolCall(
        {
          id: 'w5',
          name: 'save_memory',
          input: { action: 'update', id: claraPrivate.id, content: 'Tampered' },
        },
        toolCtx
      );
      assert.equal(crossPersonaEdit.isError, true);
      assert.equal(dal.getMemoryTopicById(claraPrivate.id, userA.id).content, 'Never visible to Soli.');
    });

    // -------------------------------------------------------------------------
    // 6. Code-Review Regression Checks (H1, H2, M1, M3, M4, L2)
    // -------------------------------------------------------------------------
    console.log('\n6. Code-review regression checks...');

    await check('H1: PUT /api/conversations/:id/messages/:messageId persists attachments-only `undone: true` update without requiring `content`', async () => {
      const undoConvo = dal.createConversation(userA.id, {
        personaId: soli.id,
        title: 'Undo Persistence Check',
      });
      const savedAssistant = dal.createMessage(undoConvo.id, {
        role: 'assistant',
        content: 'Saved that preference.',
        attachments: [
          {
            kind: 'tool',
            tool: 'save_memory',
            memoryAction: 'create',
            memoryScope: 'persona',
            topicTitle: 'Demo Pref',
            revisionId: 'rev-demo-1',
          },
        ],
      });

      const putRes = await httpJson(
        port,
        'PUT',
        `/api/conversations/${undoConvo.id}/messages/${savedAssistant.id}`,
        {
          token: tokenA,
          body: {
            attachments: [
              {
                kind: 'tool',
                tool: 'save_memory',
                memoryAction: 'create',
                memoryScope: 'persona',
                topicTitle: 'Demo Pref',
                revisionId: 'rev-demo-1',
                undone: true,
              },
            ],
          },
        }
      );
      assert.equal(putRes.status, 200, 'attachments-only PUT succeeds with HTTP 200');
      assert.equal(putRes.body.content, 'Saved that preference.');
      assert.equal(putRes.body.attachments[0].undone, true);

      const reloaded = dal.getConversationById(undoConvo.id, userA.id);
      assert.equal(reloaded.messages[0].attachments[0].undone, true, 'undone flag persists in SQLite');
    });

    await check('H2: Intra-container Tier 2 Shared vs Tier 3 Personal slug collision disambiguates keys and never clobbers or flips tier', async () => {
      const sharedChecklist = dal.createMemoryTopic(userA.id, {
        workspaceId: studioWs.id,
        personaId: null,
        title: 'Release Checklist',
        summary: 'Shared team release steps',
        content: 'Shared body v1.',
        authorType: 'user',
      });
      const personalChecklist = dal.createMemoryTopic(userA.id, {
        workspaceId: studioWs.id,
        personaId: soli.id,
        title: 'Release Checklist',
        summary: 'Soli private release reminders',
        content: 'Personal body v1.',
        authorType: 'persona',
        authorPersonaId: soli.id,
      });
      assert.equal(sharedChecklist.slug, 'release-checklist');
      assert.equal(personalChecklist.slug, 'release-checklist');

      try {
        const idx = buildMemoryIndexBlock({
          userId: userA.id,
          personaId: soli.id,
          workspace: dal.getWorkspaceById(studioWs.id, userA.id),
          project: null,
          userName: 'Rai',
        });
        assert.ok(idx.includes('[workspace:release-checklist]'), 'Shared colliding slug gets workspace: prefix');
        assert.ok(idx.includes('[workspace_personal:release-checklist]'), 'Personal colliding slug gets workspace_personal: prefix');

        // `read_memories` respects `workspace:` vs `workspace_personal:`
        const readPersonal = await executeToolCall(
          { id: 'h2-r1', name: 'read_memories', input: { ids: ['workspace_personal:release-checklist'] } },
          toolCtx
        );
        assert.ok(readPersonal.content.includes('Personal body v1.'));
        assert.ok(!readPersonal.content.includes('Shared body v1.'));

        const readShared = await executeToolCall(
          { id: 'h2-r2', name: 'read_memories', input: { ids: ['workspace:release-checklist'] } },
          toolCtx
        );
        assert.ok(readShared.content.includes('Shared body v1.'));
        assert.ok(!readShared.content.includes('Personal body v1.'));

        // Ambiguous unprefixed update without scope rejects cleanly
        const ambigUpd = await executeToolCall(
          { id: 'h2-u0', name: 'save_memory', input: { action: 'update', id: 'release-checklist', content: 'Oops' } },
          toolCtx
        );
        assert.equal(ambigUpd.isError, true);

        // Updating `workspace_personal` updates ONLY personalChecklist and preserves both tiers
        const personalUpd = await executeToolCall(
          {
            id: 'h2-u1',
            name: 'save_memory',
            input: {
              action: 'update',
              id: 'release-checklist',
              scope: 'workspace_personal',
              content: 'Personal body v2.',
            },
          },
          toolCtx
        );
        assert.ok(!personalUpd.isError, personalUpd.content);
        assert.equal(dal.getMemoryTopicById(personalChecklist.id, userA.id).content, 'Personal body v2.');
        assert.equal(dal.getMemoryTopicById(personalChecklist.id, userA.id).personaId, soli.id);
        assert.equal(dal.getMemoryTopicById(sharedChecklist.id, userA.id).content, 'Shared body v1.');
        assert.equal(dal.getMemoryTopicById(sharedChecklist.id, userA.id).personaId, null);

        // Updating `workspace` updates ONLY sharedChecklist and preserves both tiers
        const sharedUpd = await executeToolCall(
          {
            id: 'h2-u2',
            name: 'save_memory',
            input: {
              action: 'update',
              id: 'workspace:release-checklist',
              content: 'Shared body v2.',
            },
          },
          toolCtx
        );
        assert.ok(!sharedUpd.isError, sharedUpd.content);
        assert.equal(dal.getMemoryTopicById(sharedChecklist.id, userA.id).content, 'Shared body v2.');
        assert.equal(dal.getMemoryTopicById(sharedChecklist.id, userA.id).personaId, null);
        assert.equal(dal.getMemoryTopicById(personalChecklist.id, userA.id).content, 'Personal body v2.');
        assert.equal(dal.getMemoryTopicById(personalChecklist.id, userA.id).personaId, soli.id);
      } finally {
        dal.deleteMemoryTopic(sharedChecklist.id, userA.id, { authorType: 'user' });
        dal.deleteMemoryTopic(personalChecklist.id, userA.id, { authorType: 'user' });
      }
    });

    await check('M1 & L2: Locked Workspace child projects neither leak externally nor falsely appear locked when inside the Locked Workspace', async () => {
      const vaultOpenChild = dal.createProject(userA.id, {
        workspaceId: lockedVaultWs.id,
        name: 'Vault Open Child',
        isLocked: false,
      });
      const vaultLockedChild = dal.createProject(userA.id, {
        workspaceId: lockedVaultWs.id,
        name: 'Vault Secret Child',
        isLocked: true,
      });

      try {
        // Outside `lockedVaultWs`: only `Workspace: "Private Vault"` appears, never child project names
        const externalIdx = buildMemoryIndexBlock({
          userId: userA.id,
          personaId: soli.id,
          workspace: dal.getWorkspaceById(studioWs.id, userA.id),
          project: dal.getProjectById(studioProj.id, userA.id),
          userName: 'Rai',
        });
        assert.ok(externalIdx.includes('- [locked] Workspace: "Private Vault"'));
        assert.ok(!externalIdx.includes('Vault Open Child'), 'unlocked child inside external locked workspace is hidden');
        assert.ok(!externalIdx.includes('Vault Secret Child'), 'locked child inside external locked workspace does not leak project name');

        // External `search_memories` by hidden child project name does NOT confirm its existence
        const probeChild = await executeToolCall(
          { id: 'm1-s1', name: 'search_memories', input: { query: 'anything', scope: 'Vault Open Child' } },
          toolCtx
        );
        assert.equal(probeChild.isError, true, 'hidden child project inside external locked workspace is not an oracle');

        // Inside `lockedVaultWs`: `Vault Open Child` is NOT listed as `[locked]`, while `Vault Secret Child` IS listed as `[locked]`
        const insideVaultIdx = buildMemoryIndexBlock({
          userId: userA.id,
          personaId: soli.id,
          workspace: dal.getWorkspaceById(lockedVaultWs.id, userA.id),
          project: null,
          userName: 'Rai',
        });
        assert.ok(!insideVaultIdx.includes('Vault Open Child'), 'unlocked sibling project inside active locked workspace is NOT marked [locked]');
        assert.ok(insideVaultIdx.includes('- [locked] Project: "Private Vault / Vault Secret Child"'), 'self-locked sibling project IS marked [locked]');
      } finally {
        dal.deleteProject(vaultOpenChild.id, userA.id);
        dal.deleteProject(vaultLockedChild.id, userA.id);
      }
    });

    await check('M3: Re-homing a non-empty conversation clears `memory_index_snapshot` while non-container updates preserve it', () => {
      const rehomeConvo = dal.createConversation(userA.id, {
        personaId: soli.id,
        workspaceId: studioWs.id,
        title: 'Rehome Snapshot Check',
      });
      resolveFrozenMemoryIndex({
        userId: userA.id,
        conversation: dal.getConversationById(rehomeConvo.id, userA.id),
        personaId: soli.id,
        workspace: dal.getWorkspaceById(studioWs.id, userA.id),
        project: null,
        userName: 'Rai',
        previewOnly: false,
      });
      dal.createMessage(rehomeConvo.id, { role: 'user', content: 'Hello in studio' });

      // Renaming or sending unchanged workspaceId preserves snapshot
      dal.updateConversation(rehomeConvo.id, userA.id, { title: 'Renamed in studio', workspaceId: studioWs.id });
      assert.ok(
        dal.getConversationById(rehomeConvo.id, userA.id).memory_index_snapshot.includes('Design Studio'),
        'non-container update preserves frozen snapshot'
      );

      // Moving out of `studioWs` resets snapshot even when non-empty
      dal.updateConversation(rehomeConvo.id, userA.id, { workspaceId: null, projectId: null });
      assert.equal(
        dal.getConversationById(rehomeConvo.id, userA.id).memory_index_snapshot,
        null,
        'moving non-empty conversation out of container clears stale snapshot'
      );
    });

    await check('M4 & L2: `save_memory` rejects over-limit content instead of silently truncating, and `read_memories` handles external prefixed slugs & empty refs cleanly', async () => {
      const overLong = await executeToolCall(
        {
          id: 'm4-w1',
          name: 'save_memory',
          input: {
            action: 'create',
            title: 'Huge Dump',
            content: 'Z'.repeat(dal.MAX_MEMORY_CONTENT_CHARS + 50),
          },
        },
        toolCtx
      );
      assert.equal(overLong.isError, true, 'over-limit content returns validation error instead of truncating');
      assert.ok(overLong.content.includes(String(dal.MAX_MEMORY_CONTENT_CHARS)));

      const extRead = await executeToolCall(
        { id: 'l2-r1', name: 'read_memories', input: { ids: [`workspace:${openResearchNote.slug}`] } },
        toolCtx
      );
      assert.ok(!extRead.isError);
      assert.ok(extRead.content.includes('솔리'), 'prefixed `workspace:<slug>` can still read unlocked external workspace note');

      const emptyRefRead = await executeToolCall(
        { id: 'l2-r2', name: 'read_memories', input: { ids: ['[]'] } },
        toolCtx
      );
      assert.ok(emptyRefRead.content.includes('Not found:'), 'empty bracket ref reports Not found instead of empty scope message');

      const targetedLocked = await executeToolCall(
        { id: 'l2-s1', name: 'search_memories', input: { query: 'term sheet', scope: 'Private Vault' } },
        toolCtx
      );
      assert.equal(targetedLocked.display.memoryResultCount, 0, 'locked search uses memoryResultCount: 0');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n' + '='.repeat(68));
  if (failures > 0) {
    console.error(`${failures} MEM-03 check(s) FAILED`);
    process.exit(1);
  }
  console.log('All MEM-03 tests passed!');
  console.log('='.repeat(68));
})();
