/**
 * Account Danger Zone & Starter Persona (Soli Option 2) Tests
 *
 * Covers:
 *   1. ensureStarterPersona(userId): auto-seeds Soli on empty/legacy accounts
 *      without disrupting existing custom personas, and is idempotent.
 *   2. deletePersona(id, userId) & DELETE /api/personas/:id: refuses deleting
 *      starter Soli even when custom personas exist; allows deleting non-starter
 *      personas.
 *   3. resetStarterPersona(id, userId) & POST /api/personas/:id/reset: restores
 *      DEFAULT_STARTER_PERSONA defaults while preserving existing conversations;
 *      returns 400/undefined for non-starter personas.
 *   4. clearUserConversations(userId) & POST /api/account/clear-chats: wipes
 *      conversations & messages while keeping personas, API keys, workspaces,
 *      and projects intact; rejects missing/wrong typed phrase with 400.
 *   5. resetUserAccount(userId, { keepApiKeys }) & POST /api/account/reset:
 *      wipes conversations, custom personas, workspaces, and projects, re-seeds
 *      starter Soli, honors keepApiKeys: true vs false; rejects wrong phrase.
 *   6. deleteUser(userId) & DELETE /api/account: deletes user + cascades all
 *      owned data, clears auth cookie, and rejects wrong phrase with 400.
 *
 * Run with: node src/routes/test-account-and-soli.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-account-soli-'));
process.env.DB_PATH = path.join(tempDir, 'test.db');

const express = require('express');
const cookieParser = require('cookie-parser');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { DEFAULT_STARTER_PERSONA } = require('../db/starterDefaults');
const { generateToken } = require('../middleware/authenticate');
const { errorHandler } = require('../middleware/errorHandler');
const personaRoutes = require('./personas');
const accountRoutes = require('./account');
const { avatarServingRouter } = require('./avatars');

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
  console.log('Account Danger Zone & Starter Soli Tests');
  console.log('='.repeat(60));

  getDb();

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/personas', personaRoutes);
  app.use('/api/account', accountRoutes);
  app.use('/api/avatars', avatarServingRouter);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    // ------------------------------------------------------------------
    // 1. Auto-seeding starter Soli & delete protection
    // ------------------------------------------------------------------
    console.log('\n1. Starter persona auto-seeding & deletion protection...');
    const legacyUser = dal.createUser({
      googleId: 'legacy-google-1',
      email: 'legacy@example.com',
      displayName: 'Legacy User',
    });
    const customOnly = dal.createPersona(legacyUser.id, {
      name: 'Custom Scholar',
      systemPrompt: 'You are a custom persona.',
      modelConfig: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    });
    assert.equal(customOnly.is_starter, 0);

    const legacyToken = generateToken({
      userId: legacyUser.id,
      email: legacyUser.email,
      displayName: legacyUser.display_name,
    });

    await check('ensureStarterPersona adds Soli alongside existing custom personas', () => {
      const seeded = dal.ensureStarterPersona(legacyUser.id);
      assert.ok(seeded);
      assert.equal(seeded.name, DEFAULT_STARTER_PERSONA.name);
      assert.equal(seeded.is_starter, 1);

      const again = dal.ensureStarterPersona(legacyUser.id);
      assert.equal(again.id, seeded.id);

      const all = dal.getPersonasByUser(legacyUser.id);
      assert.equal(all.length, 2);
      assert.ok(all.some((p) => p.id === customOnly.id && p.is_starter === 0));
      assert.ok(all.some((p) => p.id === seeded.id && p.is_starter === 1));
    });

    await check('GET /api/personas returns isStarter flag and auto-seeds empty account', async () => {
      const emptyUser = dal.createUser({
        googleId: 'empty-google-1',
        email: 'empty@example.com',
        displayName: 'Empty User',
      });
      const emptyToken = generateToken({
        userId: emptyUser.id,
        email: emptyUser.email,
        displayName: emptyUser.display_name,
      });

      const res = await httpJson(port, 'GET', '/api/personas', { token: emptyToken });
      assert.equal(res.status, 200);
      assert.equal(res.body.length, 1);
      assert.equal(res.body[0].name, DEFAULT_STARTER_PERSONA.name);
      assert.equal(res.body[0].isStarter, true);
    });

    const soliPersona = dal.ensureStarterPersona(legacyUser.id);

    await check('DAL and DELETE /api/personas/:id block deleting starter Soli even when custom persona exists', async () => {
      assert.throws(() => dal.deletePersona(soliPersona.id, legacyUser.id), /cannot be deleted/i);

      const delSoli = await httpJson(port, 'DELETE', `/api/personas/${soliPersona.id}`, { token: legacyToken });
      assert.equal(delSoli.status, 400);
      assert.ok(dal.getPersonaById(soliPersona.id, legacyUser.id));

      const delCustom = await httpJson(port, 'DELETE', `/api/personas/${customOnly.id}`, { token: legacyToken });
      assert.equal(delCustom.status, 200);
      assert.equal(dal.getPersonaById(customOnly.id, legacyUser.id), undefined);
    });

    // ------------------------------------------------------------------
    // 2. Starter reset preserves chats while restoring defaults
    // ------------------------------------------------------------------
    console.log('\n2. Reset starter persona to defaults...');
    await check('POST /api/personas/:id/reset restores defaults and preserves linked conversations', async () => {
      dal.updatePersona(soliPersona.id, legacyUser.id, {
        name: 'Custom Soli',
        tagline: 'Edited tagline',
        roleLabel: 'Edited Role',
        systemPrompt: 'Custom prompt override',
        sections: { personality: 'Overridden section' },
        traits: { warmth: 1 },
        profile: { birthday: '2026-01-01' },
        avatarFilename: 'soli.png',
        modelConfig: { mode: 'fixed', provider: 'openai', model: 'gpt-5' },
      });

      const convo = dal.createConversation(legacyUser.id, {
        personaId: soliPersona.id,
        title: 'Keep Me Safe',
      });
      dal.createMessage(convo.id, { role: 'user', content: 'Hello Soli' });

      const resetRes = await httpJson(port, 'POST', `/api/personas/${soliPersona.id}/reset`, {
        token: legacyToken,
      });
      assert.equal(resetRes.status, 200);
      assert.equal(resetRes.body.name, DEFAULT_STARTER_PERSONA.name);
      assert.equal(resetRes.body.tagline, DEFAULT_STARTER_PERSONA.tagline);
      assert.equal(resetRes.body.systemPrompt, DEFAULT_STARTER_PERSONA.systemPrompt);
      assert.equal(resetRes.body.isStarter, true);
      assert.equal(resetRes.body.avatarFilename, DEFAULT_STARTER_PERSONA.avatarFilename);
      assert.deepEqual(resetRes.body.sections, DEFAULT_STARTER_PERSONA.sections);
      assert.deepEqual(resetRes.body.profile, DEFAULT_STARTER_PERSONA.profile);
      assert.deepEqual(resetRes.body.traits, DEFAULT_STARTER_PERSONA.traits);
      assert.deepEqual(resetRes.body.expressions, DEFAULT_STARTER_PERSONA.expressions);
      assert.deepEqual(resetRes.body.modelConfig, DEFAULT_STARTER_PERSONA.modelConfig);

      // Verify builtin:soli/* serving endpoints deliver real WebP bytes and block traversal
      const avRes = await httpJson(port, 'GET', `/api/avatars/${soliPersona.id}/avatar`, {
        token: legacyToken,
      });
      assert.equal(avRes.status, 200);
      assert.match(String(avRes.headers['content-type'] || ''), /image\/webp/);

      const workRes = await httpJson(port, 'GET', `/api/avatars/${soliPersona.id}/expressions/working`, {
        token: legacyToken,
      });
      assert.equal(workRes.status, 200);
      assert.match(String(workRes.headers['content-type'] || ''), /image\/webp/);

      dal.updatePersona(soliPersona.id, legacyUser.id, {
        avatarFilename: 'builtin:../../server/.env',
      });
      const badBuiltinRes = await httpJson(port, 'GET', `/api/avatars/${soliPersona.id}/avatar`, {
        token: legacyToken,
      });
      assert.equal(badBuiltinRes.status, 404);
      dal.resetStarterPersona(soliPersona.id, legacyUser.id);

      const keptConvo = dal.getConversationById(convo.id, legacyUser.id);
      assert.ok(keptConvo);
      const keptMsgs = dal.getMessagesByConversation(convo.id, legacyUser.id);
      assert.equal(keptMsgs.length, 1);

      const helperPersona = dal.createPersona(legacyUser.id, { name: 'NonStarter' });
      assert.equal(dal.resetStarterPersona(helperPersona.id, legacyUser.id), undefined);
      const nonStarterRes = await httpJson(port, 'POST', `/api/personas/${helperPersona.id}/reset`, {
        token: legacyToken,
      });
      assert.equal(nonStarterRes.status, 400);
    });

    // ------------------------------------------------------------------
    // 3. Danger Zone: Clear Chats, Factory Reset, Delete Account
    // ------------------------------------------------------------------
    console.log('\n3. Account Danger Zone endpoints & DAL cascades...');
    const dzUser = dal.createUser({
      googleId: 'dz-google-1',
      email: 'dangerzone@example.com',
      displayName: 'Danger Tester',
    });
    const dzSoli = dal.ensureStarterPersona(dzUser.id);
    const dzCustom = dal.createPersona(dzUser.id, { name: 'Sidekick', systemPrompt: 'Custom' });
    const dzWs = dal.createWorkspace(dzUser.id, { name: 'Research' });
    const dzProj = dal.createProject(dzUser.id, { workspaceId: dzWs.id, name: 'Paper' });
    dal.upsertApiKey(dzUser.id, 'openai', 'enc-openai-key');
    const dzConvo = dal.createConversation(dzUser.id, {
      personaId: dzCustom.id,
      title: 'To Be Cleared',
      workspaceId: dzWs.id,
      projectId: dzProj.id,
    });
    dal.createMessage(dzConvo.id, { role: 'user', content: 'Temp message' });

    const fs = require('fs');
    const path = require('path');
    const { AVATARS_DIR, userAvatarFilename } = require('./avatars');
    const dzUserAvatar = userAvatarFilename(dzUser.id, '.png');
    dal.setUserProfileAvatar(dzUser.id, dzUserAvatar);
    fs.mkdirSync(AVATARS_DIR, { recursive: true });
    const dzUserAvatarPath = path.join(AVATARS_DIR, dzUserAvatar);
    fs.writeFileSync(dzUserAvatarPath, 'png');

    const dzToken = generateToken({
      userId: dzUser.id,
      email: dzUser.email,
      displayName: dzUser.display_name,
    });

    await check('POST /api/account/clear-chats validates confirmation phrase and keeps non-chat data', async () => {
      const bad = await httpJson(port, 'POST', '/api/account/clear-chats', {
        token: dzToken,
        body: { confirm: 'CLEAR' },
      });
      assert.equal(bad.status, 400);
      assert.equal(dal.getConversationsByUser(dzUser.id).length, 1);

      const ok = await httpJson(port, 'POST', '/api/account/clear-chats', {
        token: dzToken,
        body: { confirm: 'clear chats' },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.cleared, true);
      assert.equal(dal.getConversationsByUser(dzUser.id).length, 0);
      assert.equal(dal.getPersonasByUser(dzUser.id).length, 2);
      assert.equal(dal.listWorkspacesByUser(dzUser.id).length, 1);
      assert.equal(dal.listProjectsByUser(dzUser.id).length, 1);
      assert.ok(dal.getApiKey(dzUser.id, 'openai'));
      assert.ok(dzSoli.id);
    });

    await check('POST /api/account/reset honors keepApiKeys true vs false and re-seeds Soli', async () => {
      dal.createConversation(dzUser.id, { personaId: dzCustom.id, title: 'Before Reset' });

      const bad = await httpJson(port, 'POST', '/api/account/reset', {
        token: dzToken,
        body: { confirm: 'NOPE' },
      });
      assert.equal(bad.status, 400);

      const resetKeep = await httpJson(port, 'POST', '/api/account/reset', {
        token: dzToken,
        body: { confirm: 'RESET', keepApiKeys: true },
      });
      assert.equal(resetKeep.status, 200);
      assert.equal(resetKeep.body.keepApiKeys, true);
      assert.equal(dal.getConversationsByUser(dzUser.id).length, 0);
      assert.equal(dal.listWorkspacesByUser(dzUser.id).length, 0);
      assert.equal(dal.listProjectsByUser(dzUser.id).length, 0);
      assert.ok(dal.getApiKey(dzUser.id, 'openai'));
      const afterKeepPersonas = dal.getPersonasByUser(dzUser.id);
      assert.equal(afterKeepPersonas.length, 1);
      assert.equal(afterKeepPersonas[0].is_starter, 1);
      assert.equal(afterKeepPersonas[0].name, DEFAULT_STARTER_PERSONA.name);

      const resetWipe = await httpJson(port, 'POST', '/api/account/reset', {
        token: dzToken,
        body: { confirm: 'RESET', keepApiKeys: false },
      });
      assert.equal(resetWipe.status, 200);
      assert.equal(resetWipe.body.keepApiKeys, false);
      assert.equal(dal.getApiKey(dzUser.id, 'openai'), undefined);
      assert.equal(dal.getPersonasByUser(dzUser.id).length, 1);
      assert.equal(fs.existsSync(dzUserAvatarPath), false);
    });

    await check('DELETE /api/account validates phrase, deletes user cascade, and clears auth cookie', async () => {
      const bad = await httpJson(port, 'DELETE', '/api/account', {
        token: dzToken,
        body: { confirm: 'REMOVE' },
      });
      assert.equal(bad.status, 400);
      assert.ok(dal.findUserById(dzUser.id));

      const del = await httpJson(port, 'DELETE', '/api/account', {
        token: dzToken,
        body: { confirm: 'delete' },
      });
      assert.equal(del.status, 200);
      assert.equal(del.body.deleted, true);
      assert.equal(dal.findUserById(dzUser.id), undefined);
      assert.equal(dal.getPersonasByUser(dzUser.id).length, 0);
      const setCookies = del.headers['set-cookie'] || [];
      assert.ok(setCookies.some((c) => c.startsWith('token=;')));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignore cleanup error on Windows if lock lingers */ }
  }

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.error(`${failures} test(s) failed`);
    process.exit(1);
  }
  console.log('All account & starter Soli tests passed');
  console.log('='.repeat(60));
})();
