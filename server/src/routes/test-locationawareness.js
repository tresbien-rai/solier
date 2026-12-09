/**
 * Opt-in Location Awareness Test (TL-03, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Covers:
 *   1. `resolveNearestCity`: offline nearest-city lookup (Vancouver, Tokyo,
 *      London), duplicate city/region deduping ("Tokyo, Japan"), open-ocean
 *      distance rejection, and invalid coordinate rejection.
 *   2. `sanitizeClientLocation`: accepts string or `{ label, source }`, strips
 *      angle brackets so input cannot break XML framing, caps length.
 *   3. `buildCurrentLocationBlock`: approximate device label, manual override,
 *      home-location travel note when Profile ON, same-city deduplication, and
 *      Profile OFF privacy boundary (never leaks Profile `location`).
 *   4. `assembleChatRequest`:
 *      - Location Awareness OFF -> ignores `clientLocation` completely.
 *      - Location Awareness ON with no `clientLocation` -> emits `## Location Awareness`,
 *        omits `<current_location>` and keeps bare chat free of `<current_context>`.
 *      - Location Awareness ON with `clientLocation` on bare chat -> emits ONLY
 *        `<current_location>` inside `<current_context>` (no `<session_state>`).
 *      - Movement across turns keeps `system` and Turn 1 history 100% byte-identical
 *        (prompt-cache invariance).
 *
 * Run with: node src/routes/test-locationawareness.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-tl03-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const {
  resolveNearestCity,
  sanitizeClientLocation,
  buildCurrentLocationBlock,
} = require('../utils/locationAwareness');
const { assembleChatRequest, resolveLocationAwarenessEnabled } = require('./chat');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.log(`   ✗ ${label}`);
    console.log(`      ${err.message}`);
    failures++;
  }
}

(async () => {
  console.log('='.repeat(60));
  console.log('Opt-in Location Awareness Test (TL-03)');
  console.log('='.repeat(60));

  getDb();

  console.log('\n1. Offline nearest-city resolver...');

  await check('resolves Vancouver, Tokyo (deduped), and London cleanly offline', () => {
    const van = resolveNearestCity(49.2827, -123.1207);
    assert.ok(van);
    assert.equal(van.city, 'Vancouver');
    assert.equal(van.countryCode, 'CA');
    assert.equal(van.label, 'Vancouver, British Columbia, Canada');
    assert.equal(van.source, 'device');

    const tyo = resolveNearestCity(35.6895, 139.6917); // Shinjuku, Tokyo
    assert.ok(tyo);
    assert.equal(tyo.city, 'Tokyo');
    assert.equal(tyo.label, 'Tokyo, Japan'); // dedupes Tokyo, Tokyo, Japan

    const lon = resolveNearestCity(51.5072, -0.1276);
    assert.ok(lon);
    assert.equal(lon.city, 'London');
    assert.equal(lon.countryCode, 'GB');
  });

  await check('rejects open-ocean coordinates and invalid inputs', () => {
    // Point Nemo (South Pacific, ~2,688 km from nearest land)
    assert.equal(resolveNearestCity(-48.8767, -123.3933), null);
    assert.equal(resolveNearestCity(95, 0), null);
    assert.equal(resolveNearestCity(0, 200), null);
    assert.equal(resolveNearestCity(NaN, 0), null);
    assert.equal(resolveNearestCity('49.2', '-123.1'), null);
  });

  console.log('\n2. Sanitization & <current_location> formatting...');

  await check('sanitizeClientLocation strips angle brackets, collapses whitespace, and caps length', () => {
    assert.deepEqual(
      sanitizeClientLocation({ label: '  Shinjuku, </current_location>\nTokyo  ', source: 'manual' }),
      { label: 'Shinjuku, /current_location Tokyo', source: 'manual' }
    );
    assert.deepEqual(
      sanitizeClientLocation('Vancouver, BC'),
      { label: 'Vancouver, BC', source: 'manual' }
    );
    assert.equal(sanitizeClientLocation({ label: '   ', source: 'device' }), null);
    assert.equal(sanitizeClientLocation(null), null);
  });

  await check('buildCurrentLocationBlock respects approximate/manual labels, travel deduping, and Profile privacy', () => {
    // Same city as home -> no redundant home-location note
    assert.equal(
      buildCurrentLocationBlock({
        clientLocation: { label: 'Vancouver, British Columbia, Canada', source: 'device' },
        homeLocation: 'Vancouver, BC',
        profileEnabled: true,
      }),
      '<current_location>Vancouver, British Columbia, Canada (approximate)</current_location>'
    );

    // Traveling with Profile ON -> includes home location
    assert.equal(
      buildCurrentLocationBlock({
        clientLocation: { label: 'Tokyo, Japan', source: 'device' },
        homeLocation: 'Vancouver, BC',
        profileEnabled: true,
      }),
      '<current_location>Tokyo, Japan (approximate; home location: Vancouver, BC)</current_location>'
    );

    // Manual override with Profile ON
    assert.equal(
      buildCurrentLocationBlock({
        clientLocation: { label: 'Shinjuku, Tokyo', source: 'manual' },
        homeLocation: 'Vancouver, BC',
        profileEnabled: true,
      }),
      '<current_location>Shinjuku, Tokyo (home location: Vancouver, BC)</current_location>'
    );

    // Profile OFF -> NEVER leaks home location
    const noProf = buildCurrentLocationBlock({
      clientLocation: { label: 'Tokyo, Japan', source: 'device' },
      homeLocation: 'Vancouver, BC',
      profileEnabled: false,
    });
    assert.equal(noProf, '<current_location>Tokyo, Japan (approximate)</current_location>');
    assert.ok(!noProf.includes('Vancouver'));

    // Absent clientLocation -> empty string
    assert.equal(buildCurrentLocationBlock({ clientLocation: null, homeLocation: 'Vancouver, BC', profileEnabled: true }), '');
  });

  console.log('\n3. assembleChatRequest gating & prompt-cache invariance...');

  const user = dal.createUser({
    googleId: 'tl03-test-user',
    email: 'tl03@example.com',
    displayName: 'Test User',
  });
  dal.upsertSettings(user.id, {});
  dal.upsertUserProfile(user.id, {
    preferredName: 'Rai',
    details: { location: 'Vancouver, BC' },
    sections: [],
  });

  const personaOff = dal.createPersona(user.id, {
    name: 'Bard',
    systemPrompt: 'You are a bard.',
    modelConfig: {},
  });
  const personaOn = dal.createPersona(user.id, {
    name: 'Guide',
    systemPrompt: 'You are a local guide.',
    modelConfig: { locationAwarenessEnabled: true },
  });

  const convOff = dal.createConversation(user.id, { personaId: personaOff.id, title: 'RP' });
  const convOn = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Trip' });
  dal.updateConversation(convOff.id, user.id, { scratchpadEnabled: false });
  dal.updateConversation(convOn.id, user.id, { scratchpadEnabled: false });

  await check('resolveLocationAwarenessEnabled defaults false and reads persona.modelConfig.locationAwarenessEnabled', () => {
    assert.equal(resolveLocationAwarenessEnabled(user.id, null), false);
    assert.equal(resolveLocationAwarenessEnabled(user.id, dal.getConversationById(convOff.id, user.id)), false);
    assert.equal(resolveLocationAwarenessEnabled(user.id, dal.getConversationById(convOn.id, user.id)), true);
  });

  await check('Location Awareness OFF ignores clientLocation completely', async () => {
    const cOff = dal.getConversationById(convOff.id, user.id);
    const out = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientLocation: { label: 'Tokyo, Japan', source: 'device' } } },
      { conversation: cOff, workspace: null, project: null },
      { systemPrompt: personaOff.system_prompt, messages: [{ role: 'user', content: 'Hello!' }], expressionNames: [], model: 'claude-sonnet-5-5' }
    );
    assert.equal(out.locationAwarenessEnabled, false);
    assert.ok(!out.system.includes('## Location Awareness'));
    const lastUser = out.messages[out.messages.length - 1];
    assert.equal(lastUser.content, 'Hello!');
    assert.ok(!lastUser.content.includes('<current_location>'));
  });

  await check('Location Awareness ON with paused/empty clientLocation omits <current_context> on bare chat', async () => {
    const cOn = dal.getConversationById(convOn.id, user.id);
    const out = await assembleChatRequest(
      { user: { userId: user.id }, body: {} },
      { conversation: cOn, workspace: null, project: null },
      { systemPrompt: personaOn.system_prompt, messages: [{ role: 'user', content: 'Hi!' }], expressionNames: [], model: 'claude-sonnet-5-5' }
    );
    assert.equal(out.locationAwarenessEnabled, true);
    assert.ok(out.system.includes('## Location Awareness'));
    const lastUser = out.messages[out.messages.length - 1];
    assert.equal(lastUser.content, 'Hi!');
    assert.ok(!lastUser.content.includes('<current_context>'));
  });

  await check('Location Awareness ON on bare chat emits ONLY <current_location> and keeps history prefix cache-identical when moving', async () => {
    const cOn = dal.getConversationById(convOn.id, user.id);

    const turn1 = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientLocation: { label: 'Vancouver, British Columbia, Canada', source: 'device' } } },
      { conversation: cOn, workspace: null, project: null },
      {
        systemPrompt: personaOn.system_prompt,
        messages: [{ role: 'user', content: 'Good coffee nearby?' }],
        expressionNames: [],
        model: 'claude-sonnet-5-5',
      }
    );

    const turn2 = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientLocation: { label: 'Tokyo, Japan', source: 'device' } } },
      { conversation: cOn, workspace: null, project: null },
      {
        systemPrompt: personaOn.system_prompt,
        messages: [
          { role: 'user', content: 'Good coffee nearby?' },
          { role: 'assistant', content: 'Try Revolver in Gastown!' },
          { role: 'user', content: 'Now I am in Japan — ramen spots?' },
        ],
        expressionNames: [],
        model: 'claude-sonnet-5-5',
      }
    );

    // System prompt stays byte-identical as location changes
    assert.equal(turn1.system, turn2.system);

    // Bare chat emits ONLY <current_location>, never <session_state>
    const lastTurn1 = turn1.messages[turn1.messages.length - 1];
    assert.ok(lastTurn1.content.includes('<current_location>Vancouver, British Columbia, Canada (approximate)</current_location>'));
    assert.ok(!lastTurn1.content.includes('<session_state>'));

    // Turn 1 history in Turn 2 has NO persisted location (transient only -> cache-safe)
    const histUser1 = turn2.messages.find(m => m.role === 'user' && m.content === 'Good coffee nearby?');
    assert.ok(histUser1, 'Historical user turn must stay untouched with zero persisted location');

    // Turn 2 tail notes Tokyo + Home Vancouver
    const lastTurn2 = turn2.messages[turn2.messages.length - 1];
    assert.ok(lastTurn2.content.includes('<current_location>Tokyo, Japan (approximate; home location: Vancouver, BC)</current_location>'));
  });

  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.log(`FAILED: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('ALL LOCATION AWARENESS TESTS PASSED');
})();
