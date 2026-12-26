/**
 * MEM-02 Integration & Unit Tests — Tiered Memory Library, FTS5, Revisions & APIs
 *
 * Covers:
 *   1. 3-Tier Scoping (`general`, `shared`, `personal`), slug deduplication,
 *      `memoryCount` / `noteCount` badges, validation guards, and cross-user isolation.
 *   2. Subjective author attribution (`user`, `persona`, `former`), author filters,
 *      sort modes (`recent`, `title`, `author`, `relevance`), and container Shared <-> Personal toggling.
 *   3. Multilingual search:
 *      - English words, prefixes, hyphens, and FTS5 operator-injection safety (`memory_topics_fts` `unicode61`)
 *      - >= 3-char Korean, Japanese, and Chinese phrases (`memory_topics_trigram`)
 *      - 1–2 char Korean (`솔리`), Japanese (`ソリ`, `京都`), and Chinese (`嘉瑞`) terms (`LIKE` fallback)
 *      - `LIKE` wildcard escaping (`100%`, `snake_case`)
 *   4. Revision snapshots, unified diffs, `POST /api/memories/:id/restore` (`snapshot` & `before`),
 *      and 1-click `POST /api/memories/revisions/:revId/undo` across `create`, `update`, and `delete`
 *      (confirming FTS5 re-indexes resurrected topics).
 *   5. Lifecycle cascades:
 *      - `deletePersona` cascades Tier 1 + Tier 3 while preserving Tier 2 Shared notes (`updatedByPersonaId = null`)
 *      - `deleteProject`, `deleteWorkspace`, and `resetUserAccount` clean topics, revisions, and FTS5 indexes.
 *
 * Run with: node src/routes/test-mem02.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-mem02-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');

const personaRoutes = require('./personas');
const workspaceRoutes = require('./workspaces');
const projectRoutes = require('./projects');
const memoriesRoutes = require('./memories');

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
  console.log('='.repeat(64));
  console.log('MEM-02 Tests: Tiered Memory Library, Multilingual FTS5 & Revisions');
  console.log('='.repeat(64));

  const db = getDb();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/personas', personaRoutes);
  app.use('/api/workspaces', workspaceRoutes);
  app.use('/api/projects', projectRoutes);
  app.use('/api/memories', memoriesRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const port = server.address().port;

  try {
    const userA = dal.createUser({
      googleId: 'google-mem02-a',
      email: 'mem02a@example.com',
      displayName: 'User A',
    });
    const userB = dal.createUser({
      googleId: 'google-mem02-b',
      email: 'mem02b@example.com',
      displayName: 'User B',
    });
    const tokenA = generateToken({ userId: userA.id, email: userA.email, displayName: userA.display_name });
    const tokenB = generateToken({ userId: userB.id, email: userB.email, displayName: userB.display_name });

    const soli = dal.ensureStarterPersona(userA.id);
    const clara = dal.createPersona(userA.id, { name: 'Clara', roleLabel: 'Editor' });
    const otherUserPersona = dal.ensureStarterPersona(userB.id);

    const ws = dal.createWorkspace(userA.id, { name: 'Autumn Issue', instructions: 'Print quarterly' });
    const proj = dal.createProject(userA.id, { workspaceId: ws.id, name: 'Kyoto Craft Feature' });

    // -------------------------------------------------------------------------
    // 1. 3-Tier Scoping, Slug Deduplication, Counts & Validation
    // -------------------------------------------------------------------------
    console.log('\n1. 3-Tier scoping, slug deduplication, counts & validation');

    let soliGen1;
    let soliGen2;
    let wsSharedUser;
    let wsPersonalClara;
    let projSharedSoli;

    await check('POST /api/memories creates Tier 1 Persona General memory and deduplicates slugs', async () => {
      const r1 = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: {
          personaId: soli.id,
          title: 'Morning coffee & rhythm',
          summary: 'Ethiopian pour-over café around 8:30 AM;\nno long checklists before 10 AM.',
          content: '- Prefers Ethiopian pour-over café.\n- Save deep critiques for late afternoon.',
        },
      });
      assert.equal(r1.status, 201);
      soliGen1 = r1.body.topic;
      assert.equal(soliGen1.tier, 'general');
      assert.equal(soliGen1.slug, 'morning-coffee-rhythm');
      assert.ok(!soliGen1.summary.includes('\n'), 'summary is normalized to a single line');
      assert.equal(soliGen1.createdByType, 'user');
      assert.equal(soliGen1.updatedByType, 'user');
      assert.equal(soliGen1.revisionCount, 1);

      const r2 = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: {
          personaId: soli.id,
          title: 'Morning coffee & rhythm',
          content: '- Second distinct card with colliding title.',
        },
      });
      assert.equal(r2.status, 201);
      soliGen2 = r2.body.topic;
      assert.equal(soliGen2.slug, 'morning-coffee-rhythm-2');
      assert.equal(soliGen2.summary, 'Second distinct card with colliding title.');
    });

    await check('POST /api/memories creates Tier 2 Shared and Tier 3 Personal container notes', async () => {
      const rShared = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: {
          workspaceId: ws.id,
          title: 'House style sheet',
          summary: 'US English, sentence case, 100% literal precision, snake_case tokens.',
          content: '- Headings use sentence case.\n- Keep 100% accuracy on snake_case identifiers.',
        },
      });
      assert.equal(rShared.status, 201);
      wsSharedUser = rShared.body.topic;
      assert.equal(wsSharedUser.tier, 'shared');
      assert.equal(wsSharedUser.containerKind, 'workspace');
      assert.equal(wsSharedUser.personaId, null);

      const rPersonal = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: {
          workspaceId: ws.id,
          personaId: clara.id,
          title: 'Archival fact-check queue',
          summary: 'Verify 1928 exhibition dates.',
          content: '- Check primary scan in Files.',
        },
      });
      assert.equal(rPersonal.status, 201);
      wsPersonalClara = rPersonal.body.topic;
      assert.equal(wsPersonalClara.tier, 'personal');
      assert.equal(wsPersonalClara.personaId, clara.id);

      // Seed persona-authored notes via DAL (simulating MEM-03/MEM-04 persona/Aux writes)
      projSharedSoli = dal.createMemoryTopic(userA.id, {
        projectId: proj.id,
        title: '京都特集の表記ルール',
        summary: 'Modified Hepburn romanization; 嘉瑞工房の和紙データ.',
        content: '- 京都市内の地名は長音マクロン付き。\n- ソリエの読書メモと嘉瑞工房の取材記録を参照。',
        authorType: 'persona',
        authorPersonaId: soli.id,
      });
      assert.equal(projSharedSoli.tier, 'shared');
      assert.equal(projSharedSoli.containerKind, 'project');
      assert.equal(projSharedSoli.workspaceId, null, 'project notes bind strictly to project_id');
      assert.equal(projSharedSoli.parentWorkspaceId, ws.id);
      assert.equal(projSharedSoli.updatedByType, 'persona');
      assert.equal(projSharedSoli.updatedByPersonaId, soli.id);
    });

    await check('Personas, Workspaces, and Projects endpoints report live memoryCount / noteCount', async () => {
      const pRes = await httpJson(port, 'GET', '/api/personas', { token: tokenA });
      assert.equal(pRes.status, 200);
      const soliRow = pRes.body.find((p) => p.id === soli.id);
      const claraRow = pRes.body.find((p) => p.id === clara.id);
      assert.equal(soliRow.memoryCount, 2);
      assert.equal(claraRow.memoryCount, 1);

      const wsRes = await httpJson(port, 'GET', '/api/workspaces', { token: tokenA });
      assert.equal(wsRes.status, 200);
      const wsRow = wsRes.body.find((w) => w.id === ws.id);
      assert.equal(wsRow.noteCount, 2);

      const prRes = await httpJson(port, 'GET', '/api/projects', { token: tokenA });
      assert.equal(prRes.status, 200);
      const prRow = prRes.body.find((p) => p.id === proj.id);
      assert.equal(prRow.noteCount, 1);

      const nestedPrRes = await httpJson(port, 'GET', `/api/workspaces/${ws.id}/projects`, { token: tokenA });
      assert.equal(nestedPrRes.status, 200);
      assert.equal(nestedPrRes.body.find((p) => p.id === proj.id).noteCount, 1);
    });

    await check('Tier isolation & cross-user security boundaries hold across all endpoints', async () => {
      // Clara cannot see Soli's General memories
      const claraList = await httpJson(port, 'GET', `/api/memories?personaId=${clara.id}`, { token: tokenA });
      assert.equal(claraList.status, 200);
      assert.equal(claraList.body.topics.length, 1);
      assert.equal(claraList.body.topics[0].id, wsPersonalClara.id);

      const claraGeneralOnly = await httpJson(port, 'GET', `/api/memories?personaId=${clara.id}&tier=general`, { token: tokenA });
      assert.equal(claraGeneralOnly.body.topics.length, 0);
      assert.equal(claraGeneralOnly.body.meta.counts.personal, 1);

      // Validation errors
      const noScope = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: { title: 'Orphan' },
      });
      assert.equal(noScope.status, 400);

      const bothContainers = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: { workspaceId: ws.id, projectId: proj.id, title: 'Ambiguous' },
      });
      assert.equal(bothContainers.status, 400);

      const emptyTitle = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: { personaId: soli.id, title: '   ' },
      });
      assert.equal(emptyTitle.status, 400);

      const stripGeneralOwner = await httpJson(port, 'PUT', `/api/memories/${soliGen1.id}`, {
        token: tokenA,
        body: { personaId: null },
      });
      assert.equal(stripGeneralOwner.status, 400);

      // User B cannot access User A's topics or containers
      const stealRead = await httpJson(port, 'GET', `/api/memories/${soliGen1.id}`, { token: tokenB });
      assert.equal(stealRead.status, 404);

      const stealList = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}`, { token: tokenB });
      assert.equal(stealList.status, 404);

      const stealCreate = await httpJson(port, 'POST', '/api/memories', {
        token: tokenB,
        body: { personaId: soli.id, title: 'Injected' },
      });
      assert.equal(stealCreate.status, 404);

      const foreignOwner = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: { personaId: otherUserPersona.id, title: 'Cross-user persona' },
      });
      assert.equal(foreignOwner.status, 404);
    });

    // -------------------------------------------------------------------------
    // 2. Multilingual Search (unicode61 + trigram + 1–2 char CJK LIKE fallback)
    // -------------------------------------------------------------------------
    console.log('\n2. Multilingual FTS5 (unicode61 + trigram) & 1–2 char CJK LIKE fallback');

    const koreanTopic = dal.createMemoryTopic(userA.id, {
      personaId: soli.id,
      title: '한국어 대화 톤과 솔리와의 약속',
      summary: '한국어로 대화할 때는 자연스러운 해요체를 선호함.',
      content: '- 번역투를 피하고 솔리와의 아침 인사에서는 짧은 안부를 건넨다.',
      authorType: 'persona',
      authorPersonaId: soli.id,
    });

    await check('English prefix, hyphenated + diacritic query, and FTS5 special-character queries work safely', async () => {
      const r1 = await httpJson(port, 'GET', `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('pour-over ethiop')}`, {
        token: tokenA,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.topics.length, 1);
      assert.equal(r1.body.topics[0].id, soliGen1.id);

      // `unicode61 remove_diacritics 2` must match hyphenated `pour-over` + unaccented `cafe` + `8:30`
      const rDiacriticHyphen = await httpJson(
        port,
        'GET',
        `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('pour-over cafe 8:30')}`,
        { token: tokenA }
      );
      assert.equal(rDiacriticHyphen.status, 200);
      assert.equal(rDiacriticHyphen.body.topics.length, 1);
      assert.equal(rDiacriticHyphen.body.topics[0].id, soliGen1.id);

      // Hostile FTS5 operator syntax must never throw 500
      const hostile = await httpJson(port, 'GET', `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('AND OR NOT "unclosed* (coffee):')}`, {
        token: tokenA,
      });
      assert.equal(hostile.status, 200);
    });

    await check('>= 3-char Korean, Japanese, and Chinese phrases match via FTS5 trigram', async () => {
      const ko3 = await httpJson(port, 'GET', `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('한국어로 대화할')}`, {
        token: tokenA,
      });
      assert.equal(ko3.status, 200);
      assert.equal(ko3.body.topics.length, 1);
      assert.equal(ko3.body.topics[0].id, koreanTopic.id);

      const ja4 = await httpJson(port, 'GET', `/api/memories?projectId=${proj.id}&q=${encodeURIComponent('京都特集')}`, {
        token: tokenA,
      });
      assert.equal(ja4.status, 200);
      assert.equal(ja4.body.topics.length, 1);
      assert.equal(ja4.body.topics[0].id, projSharedSoli.id);

      const zh4 = await httpJson(port, 'GET', `/api/memories?projectId=${proj.id}&q=${encodeURIComponent('嘉瑞工房')}`, {
        token: tokenA,
      });
      assert.equal(zh4.status, 200);
      assert.equal(zh4.body.topics.length, 1);
      assert.equal(zh4.body.topics[0].id, projSharedSoli.id);
    });

    await check('1–2 char CJK queries (솔리, ソリ, 嘉瑞) match inside unspaced words via parameterized LIKE fallback', async () => {
      // Notice "솔리" is inside "솔리와의" (attached Korean particle -와의), which unicode61 alone cannot segment!
      const ko2 = await httpJson(port, 'GET', `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('솔리')}`, {
        token: tokenA,
      });
      assert.equal(ko2.status, 200);
      assert.equal(ko2.body.topics.length, 1);
      assert.equal(ko2.body.topics[0].id, koreanTopic.id);

      const ja2 = await httpJson(port, 'GET', `/api/memories?projectId=${proj.id}&q=${encodeURIComponent('ソリ')}`, {
        token: tokenA,
      });
      assert.equal(ja2.status, 200);
      assert.equal(ja2.body.topics.length, 1);
      assert.equal(ja2.body.topics[0].id, projSharedSoli.id);

      const zh2 = await httpJson(port, 'GET', `/api/memories?projectId=${proj.id}&q=${encodeURIComponent('嘉瑞')}`, {
        token: tokenA,
      });
      assert.equal(zh2.status, 200);
      assert.equal(zh2.body.topics.length, 1);
      assert.equal(zh2.body.topics[0].id, projSharedSoli.id);
    });

    await check('LIKE fallback escapes % and _ wildcards literally', async () => {
      const pctMatch = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}&q=${encodeURIComponent('%')}`, {
        token: tokenA,
      });
      assert.equal(pctMatch.status, 200);
      // Only `wsSharedUser` contains a literal `%` ("100%"); `wsPersonalClara` does not!
      assert.equal(pctMatch.body.topics.length, 1);
      assert.equal(pctMatch.body.topics[0].id, wsSharedUser.id);
    });

    // -------------------------------------------------------------------------
    // 3. Author Filtering, Sorting & Container Shared <-> Personal Toggle
    // -------------------------------------------------------------------------
    console.log('\n3. Author filtering, sorting & Shared <-> Personal toggle');

    const wsSharedClara = dal.createMemoryTopic(userA.id, {
      workspaceId: ws.id,
      title: ' Galley proof deadline',
      summary: 'Lock proofs by Jan 14.',
      content: '- No structural edits after Jan 14.',
      authorType: 'persona',
      authorPersonaId: clara.id,
    });

    await check('Author filter and sort modes filter and order container notes accurately', async () => {
      const onlyUser = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}&author=user`, {
        token: tokenA,
      });
      assert.equal(onlyUser.status, 200);
      assert.ok(onlyUser.body.topics.every((t) => t.updatedByType === 'user'));

      const onlyClara = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}&author=persona:${clara.id}`, {
        token: tokenA,
      });
      assert.equal(onlyClara.status, 200);
      assert.equal(onlyClara.body.topics.length, 1);
      assert.equal(onlyClara.body.topics[0].id, wsSharedClara.id);

      const byTitle = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}&sort=title`, {
        token: tokenA,
      });
      const titles = byTitle.body.topics.map((t) => t.title);
      assert.deepEqual(titles, [...titles].sort((a, b) => a.localeCompare(b)));
    });

    await check('Container note can toggle between Shared and Personal and restore/undo visibility changes', async () => {
      const toPersonal = await httpJson(port, 'PUT', `/api/memories/${wsSharedUser.id}`, {
        token: tokenA,
        body: { personaId: soli.id },
      });
      assert.equal(toPersonal.status, 200);
      assert.equal(toPersonal.body.topic.tier, 'personal');
      assert.equal(toPersonal.body.topic.personaId, soli.id);

      const visRevs = await httpJson(port, 'GET', `/api/memories/${wsSharedUser.id}/revisions`, { token: tokenA });
      assert.equal(visRevs.status, 200);
      const personalRev = visRevs.body.revisions[0];

      // 1-click Undo of Shared -> Personal must revert back to Shared (`personaId === null`)
      const undoVis = await httpJson(port, 'POST', `/api/memories/revisions/${personalRev.id}/undo`, {
        token: tokenA,
      });
      assert.equal(undoVis.status, 200);
      assert.equal(undoVis.body.topic.tier, 'shared');
      assert.equal(undoVis.body.topic.personaId, null);

      // Restoring `personalRev` snapshot must restore Personal (`personaId === soli.id`)
      const restorePersonal = await httpJson(port, 'POST', `/api/memories/${wsSharedUser.id}/restore`, {
        token: tokenA,
        body: { revisionId: personalRev.id, target: 'snapshot' },
      });
      assert.equal(restorePersonal.status, 200);
      assert.equal(restorePersonal.body.topic.tier, 'personal');
      assert.equal(restorePersonal.body.topic.personaId, soli.id);

      const backToShared = await httpJson(port, 'PUT', `/api/memories/${wsSharedUser.id}`, {
        token: tokenA,
        body: { personaId: null },
      });
      assert.equal(backToShared.status, 200);
      assert.equal(backToShared.body.topic.tier, 'shared');
      assert.equal(backToShared.body.topic.personaId, null);
    });

    // -------------------------------------------------------------------------
    // 4. Revision Snapshots, Unified Diffs, Restore & 1-Click Undo
    // -------------------------------------------------------------------------
    console.log('\n4. Revisions, diffs, version restore & 1-click Undo');

    await check('Editing, restoring snapshot/before, and 1-click Undo work across create/update/delete', async () => {
      // Edit `soliGen1`
      const editRes = await httpJson(port, 'PUT', `/api/memories/${soliGen1.id}`, {
        token: tokenA,
        body: {
          title: 'Morning pour-over & quiet hours',
          summary: 'Ethiopian pour-over at 8:30 AM; deep reviews after 4 PM.',
          content: '- Ethiopian pour-over at 8:30 AM.\n- Deep architectural reviews after 4 PM.',
        },
      });
      assert.equal(editRes.status, 200);
      assert.equal(editRes.body.topic.revisionCount, 2);

      const detailRes = await httpJson(port, 'GET', `/api/memories/${soliGen1.id}`, { token: tokenA });
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.body.revisions.length, 2);
      const [latestRev, initialRev] = detailRes.body.revisions;
      assert.equal(latestRev.op, 'update');
      assert.ok(latestRev.diff.includes('-Title: Morning coffee & rhythm'));
      assert.ok(latestRev.diff.includes('+Title: Morning pour-over & quiet hours'));
      assert.equal(initialRev.op, 'create');

      // Restore older snapshot (`initialRev`)
      const restoreRes = await httpJson(port, 'POST', `/api/memories/${soliGen1.id}/restore`, {
        token: tokenA,
        body: { revisionId: initialRev.id, target: 'snapshot' },
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.body.topic.title, 'Morning coffee & rhythm');
      assert.equal(restoreRes.body.revisions[0].op, 'restore');

      // Undo the restore via 1-click undo endpoint -> returns to 'Morning pour-over & quiet hours'
      const undoRestore = await httpJson(
        port,
        'POST',
        `/api/memories/revisions/${restoreRes.body.revisions[0].id}/undo`,
        { token: tokenA }
      );
      assert.equal(undoRestore.status, 200);
      assert.equal(undoRestore.body.topic.title, 'Morning pour-over & quiet hours');

      // Delete `soliGen2`, verify gone from FTS5, then 1-click Undo the delete revision and verify FTS5 finds it again!
      const delRes = await httpJson(port, 'DELETE', `/api/memories/${soliGen2.id}`, { token: tokenA });
      assert.equal(delRes.status, 200);
      assert.ok(delRes.body.revisionId);

      const searchWhileDeleted = await httpJson(
        port,
        'GET',
        `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('colliding')}`,
        { token: tokenA }
      );
      assert.equal(searchWhileDeleted.body.topics.length, 0);

      const undoDelete = await httpJson(
        port,
        'POST',
        `/api/memories/revisions/${delRes.body.revisionId}/undo`,
        { token: tokenA }
      );
      assert.equal(undoDelete.status, 200);
      assert.equal(undoDelete.body.action, 'restored');
      assert.equal(undoDelete.body.topic.id, soliGen2.id);

      const searchAfterUndo = await httpJson(
        port,
        'GET',
        `/api/memories?personaId=${soli.id}&q=${encodeURIComponent('colliding')}`,
        { token: tokenA }
      );
      assert.equal(searchAfterUndo.body.topics.length, 1);

      // 1-click Undo of a `create` revision deletes the newly created topic
      const tempCreate = await httpJson(port, 'POST', '/api/memories', {
        token: tokenA,
        body: { personaId: soli.id, title: 'Accidental memory', summary: 'Should be undone' },
      });
      const tempRevs = await httpJson(port, 'GET', `/api/memories/${tempCreate.body.topic.id}/revisions`, { token: tokenA });
      const undoCreate = await httpJson(
        port,
        'POST',
        `/api/memories/revisions/${tempRevs.body.revisions[0].id}/undo`,
        { token: tokenA }
      );
      assert.equal(undoCreate.status, 200);
      assert.equal(undoCreate.body.action, 'deleted');
      const checkGone = await httpJson(port, 'GET', `/api/memories/${tempCreate.body.topic.id}`, { token: tokenA });
      assert.equal(checkGone.status, 404);
    });

    // -------------------------------------------------------------------------
    // 5. Cascade & Lifecycle Rules
    // -------------------------------------------------------------------------
    console.log('\n5. Lifecycle cascades (deletePersona, deleteProject, deleteWorkspace, resetUserAccount)');

    await check('Deleting custom persona Clara cascades her General & Personal notes while preserving her Shared workspace notes as former persona', async () => {
      const claraGen = dal.createMemoryTopic(userA.id, {
        personaId: clara.id,
        title: 'Clara private memory',
        summary: 'Only Clara owns this.',
      });

      // Delete a Tier-3 Personal note for Clara BEFORE deleting Clara, then ensure Undoing that delete
      // AFTER Clara is deleted refuses (400) rather than silently promoting it to a Shared workspace note!
      const claraPersonalPreDel = dal.createMemoryTopic(userA.id, {
        personaId: clara.id,
        workspaceId: ws.id,
        title: 'Clara secret workspace scratch',
        summary: 'Private to Clara inside workspace.',
      });
      const preDelRes = await httpJson(port, 'DELETE', `/api/memories/${claraPersonalPreDel.id}`, { token: tokenA });
      assert.equal(preDelRes.status, 200);
      assert.ok(preDelRes.body.revisionId);

      const deleted = dal.deletePersona(clara.id, userA.id);
      assert.equal(deleted, true);

      const undoOrphanPersonal = await httpJson(
        port,
        'POST',
        `/api/memories/revisions/${preDelRes.body.revisionId}/undo`,
        { token: tokenA }
      );
      assert.equal(undoOrphanPersonal.status, 400, 'Must not promote orphaned Tier-3 personal note to Shared');
      assert.equal(dal.getMemoryTopicById(claraPersonalPreDel.id, userA.id), undefined);

      assert.equal(dal.getMemoryTopicById(claraGen.id, userA.id), undefined, 'Clara General memory cascaded');
      assert.equal(dal.getMemoryTopicById(wsPersonalClara.id, userA.id), undefined, 'Clara Personal note cascaded');

      // Shared workspace note authored by Clara MUST survive with `updatedByPersonaId === null`
      const survivingShared = dal.getMemoryTopicById(wsSharedClara.id, userA.id);
      assert.ok(survivingShared, 'Clara-authored Shared workspace note survives');
      assert.equal(survivingShared.tier, 'shared');
      assert.equal(survivingShared.updatedByType, 'persona');
      assert.equal(survivingShared.updatedByPersonaId, null);

      const formerFilter = await httpJson(port, 'GET', `/api/memories?workspaceId=${ws.id}&author=former`, {
        token: tokenA,
      });
      assert.equal(formerFilter.status, 200);
      assert.equal(formerFilter.body.topics.length, 1);
      assert.equal(formerFilter.body.topics[0].id, wsSharedClara.id);
    });

    await check('Deleting Project, Workspace, and resetting account clean topics, revisions, and FTS5 indexes', async () => {
      assert.equal(dal.deleteProject(proj.id, userA.id), true);
      assert.equal(dal.getMemoryTopicById(projSharedSoli.id, userA.id), undefined);
      assert.ok(dal.getMemoryTopicById(wsSharedUser.id, userA.id), 'Parent workspace note unaffected by project delete');

      assert.equal(dal.deleteWorkspace(ws.id, userA.id), true);
      assert.equal(dal.getMemoryTopicById(wsSharedUser.id, userA.id), undefined);

      // Soli's General memories still exist until account reset
      assert.ok(dal.listMemoryTopics(userA.id).length >= 3);

      dal.resetUserAccount(userA.id);
      assert.equal(dal.listMemoryTopics(userA.id).length, 0);
      const remRevs = db.prepare('SELECT COUNT(*) AS c FROM memory_revisions WHERE user_id = ?').get(userA.id).c;
      const remFts = db.prepare('SELECT COUNT(*) AS c FROM memory_topics_fts').get().c;
      const remTri = db.prepare('SELECT COUNT(*) AS c FROM memory_topics_trigram').get().c;
      assert.equal(remRevs, 0);
      assert.equal(remFts, 0);
      assert.equal(remTri, 0);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignore Windows EBUSY on temp cleanup */ }
  }

  console.log('\n' + '='.repeat(64));
  if (failures === 0) {
    console.log('All MEM-02 tests passed!');
    console.log('='.repeat(64) + '\n');
  } else {
    console.error(`${failures} MEM-02 test(s) FAILED`);
    console.log('='.repeat(64) + '\n');
    process.exit(1);
  }
})();
