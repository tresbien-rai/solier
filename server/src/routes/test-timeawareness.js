/**
 * Time Awareness Test (TL-01 + TL-02, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Covers:
 *   1. Timestamp formatting: compact 24h weekday + short TZ, midnight `00:xx`,
 *      DST awareness, invalid TZ -> UTC fallback.
 *   2. `<current_time>` & Profile privacy boundary (normal, traveling with
 *      Profile ON, traveling with Profile OFF, missing clientTimeZone).
 *   3. `messages.timezone` persistence in DAL + immutability on `updateMessage`.
 *   4. `assembleChatRequest`:
 *      - Time Awareness OFF -> zero timestamps, zero `<current_time>`, zero `## Time Awareness`.
 *      - Bare chat with Time Awareness ON -> `<current_context>` has ONLY `<current_time>` (no `<session_state>`).
 *      - Multi-turn travel + legacy NULL timezone rows -> historical user turns
 *        remain 100% byte-identical across turns and across travel (cache invariant),
 *        assistant turns stay unstamped, multimodal content arrays stamp cleanly.
 *
 * Run with: node src/routes/test-timeawareness.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-tl-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const {
  normalizeTimeZone,
  formatMessageTimestamp,
  buildCurrentTimeBlock,
  stampUserMessages,
} = require('../utils/timeAwareness');
const { assembleChatRequest, resolveTimeAwarenessEnabled } = require('./chat');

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
  console.log('Time Awareness Test (TL-01 + TL-02)');
  console.log('='.repeat(60));

  getDb();

  console.log('\n1. Formatting & normalization...');

  await check('normalizeTimeZone accepts valid IANA zones and rejects invalid/overlong values', () => {
    assert.equal(normalizeTimeZone('America/Vancouver'), 'America/Vancouver');
    assert.equal(normalizeTimeZone('  Asia/Tokyo  '), 'Asia/Tokyo');
    assert.equal(normalizeTimeZone('Mars/Olympus_Mons'), null);
    assert.equal(normalizeTimeZone(''), null);
    assert.equal(normalizeTimeZone(null), null);
    assert.equal(normalizeTimeZone('A'.repeat(101)), null);
  });

  await check('formatMessageTimestamp produces compact 24h weekday + short TZ and handles midnight', () => {
    // 2026-12-09T22:38:00Z = Wed 2026-12-09 14:38 PST in America/Vancouver
    const t1 = Date.UTC(2026, 11, 9, 22, 38, 0);
    const s1 = formatMessageTimestamp(t1, 'America/Vancouver');
    assert.match(s1, /^\[Wed 2026-12-09 14:38 (PST|GMT-8)\]$/);

    // 2026-12-10T08:05:00Z = Thu 2026-12-10 00:05 PST (never 24:05)
    const midnight = Date.UTC(2026, 11, 10, 8, 5, 0);
    const sMid = formatMessageTimestamp(midnight, 'America/Vancouver');
    assert.match(sMid, /^\[Thu 2026-12-10 00:05 (PST|GMT-8)\]$/);

    // Invalid timezone falls back to UTC
    const sUtc = formatMessageTimestamp(t1, 'Invalid/Zone');
    assert.equal(sUtc, '[Wed 2026-12-09 22:38 UTC]');
  });

  console.log('\n2. <current_time> & Profile privacy boundary...');

  await check('same device and home TZ emits single-zone <current_time>', () => {
    const t = Date.UTC(2026, 11, 9, 22, 38, 0);
    const block = buildCurrentTimeBlock({
      nowMs: t,
      clientTimeZone: 'America/Vancouver',
      homeTimeZone: 'America/Vancouver',
      profileEnabled: true,
    });
    assert.ok(block.startsWith('<current_time>Wed 2026-12-09 14:38 '));
    assert.ok(block.endsWith('(America/Vancouver)</current_time>'));
    assert.ok(!block.includes('home time zone'));
  });

  await check('traveling with Profile ON notes home time zone', () => {
    const t = Date.UTC(2026, 11, 9, 22, 38, 0); // 2026-12-10 07:38 in Tokyo
    const block = buildCurrentTimeBlock({
      nowMs: t,
      clientTimeZone: 'Asia/Tokyo',
      homeTimeZone: 'America/Vancouver',
      profileEnabled: true,
    });
    assert.ok(block.includes('Thu 2026-12-10 07:38'));
    assert.ok(block.includes('(Asia/Tokyo; home time zone: America/Vancouver)'));
  });

  await check('Profile OFF never leaks Profile home time zone (even when traveling or missing clientTimeZone)', () => {
    const t = Date.UTC(2026, 11, 9, 22, 38, 0);
    const travelingOff = buildCurrentTimeBlock({
      nowMs: t,
      clientTimeZone: 'Asia/Tokyo',
      homeTimeZone: 'America/Vancouver',
      profileEnabled: false,
    });
    assert.ok(travelingOff.includes('(Asia/Tokyo)'));
    assert.ok(!travelingOff.includes('America/Vancouver'));

    const noClientOff = buildCurrentTimeBlock({
      nowMs: t,
      clientTimeZone: null,
      homeTimeZone: 'America/Vancouver',
      profileEnabled: false,
    });
    assert.ok(noClientOff.includes('(UTC)'));
    assert.ok(!noClientOff.includes('America/Vancouver'));
  });

  console.log('\n3. DAL persistence, resolution & assembleChatRequest...');

  const user = dal.createUser({
    googleId: 'tl-test-user',
    email: 'tl@example.com',
    displayName: 'Test User',
  });
  dal.upsertSettings(user.id, {});
  dal.upsertUserProfile(user.id, {
    preferredName: 'Rai',
    details: { timezone: 'America/Vancouver' },
    sections: [],
  });

  const personaOff = dal.createPersona(user.id, {
    name: 'Bard',
    systemPrompt: 'You are a medieval bard.',
    modelConfig: {},
  });
  const personaOn = dal.createPersona(user.id, {
    name: 'Soli',
    systemPrompt: 'You are Soli.',
    modelConfig: { timeAwarenessEnabled: true },
  });
  const personaNoProfile = dal.createPersona(user.id, {
    name: 'Scout',
    systemPrompt: 'You are Scout.',
    modelConfig: { timeAwarenessEnabled: true, profileEnabled: false },
  });

  const convOff = dal.createConversation(user.id, { personaId: personaOff.id, title: 'RP' });
  const convOn = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Daily' });
  const convNoProf = dal.createConversation(user.id, { personaId: personaNoProfile.id, title: 'Private' });
  // Turn off scratchpad on convOn to test bare-chat behavior cleanly
  dal.updateConversation(convOn.id, user.id, { scratchpadEnabled: false });
  dal.updateConversation(convOff.id, user.id, { scratchpadEnabled: false });
  dal.updateConversation(convNoProf.id, user.id, { scratchpadEnabled: false });

  await check('resolveTimeAwarenessEnabled defaults false and reads persona.modelConfig.timeAwarenessEnabled', () => {
    const cOff = dal.getConversationById(convOff.id, user.id);
    const cOn = dal.getConversationById(convOn.id, user.id);
    assert.equal(resolveTimeAwarenessEnabled(user.id, null), false);
    assert.equal(resolveTimeAwarenessEnabled(user.id, cOff), false);
    assert.equal(resolveTimeAwarenessEnabled(user.id, cOn), true);
  });

  await check('messages.timezone persists valid zones, drops invalid, and survives updateMessage', () => {
    const m1 = dal.createMessage(convOn.id, { role: 'user', content: 'Morning!', timezone: 'America/Vancouver' });
    const mBad = dal.createMessage(convOff.id, { role: 'user', content: 'Hark!', timezone: 'Not/Real' });
    assert.equal(m1.timezone, 'America/Vancouver');
    assert.equal(mBad.timezone, null);

    const edited = dal.updateMessage(m1.id, { content: 'Good morning!' });
    assert.equal(edited.timezone, 'America/Vancouver');
    assert.equal(edited.created_at, m1.created_at);
  });

  await check('Time Awareness OFF emits no ## Time Awareness, no <current_time>, and no timestamps', async () => {
    const cOff = dal.getConversationById(convOff.id, user.id);
    const req = { user: { userId: user.id }, body: { clientTimeZone: 'America/Vancouver' } };
    const out = await assembleChatRequest(req, { conversation: cOff, workspace: null, project: null }, {
      systemPrompt: personaOff.system_prompt,
      messages: [{ role: 'user', content: 'Hark!' }],
      expressionNames: [],
      model: 'claude-sonnet-5-5',
      nowMs: Date.UTC(2026, 11, 9, 22, 38, 0),
    });
    assert.equal(out.timeAwarenessEnabled, false);
    assert.ok(!out.system.includes('## Time Awareness'));
    const lastUser = out.messages[out.messages.length - 1];
    assert.equal(lastUser.content, 'Hark!');
    assert.ok(!lastUser.content.includes('<current_time>'));
  });

  await check('bare chat with Time Awareness ON emits ONLY <current_time> inside <current_context> (no <session_state>)', async () => {
    const cOn = dal.getConversationById(convOn.id, user.id);
    const rows = dal.getMessagesByConversation(convOn.id, user.id);
    const m1 = rows[0];
    // Pin a known created_at for deterministic assertion
    const t1 = Date.UTC(2026, 11, 9, 22, 38, 0);
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(t1, m1.id);

    const req = { user: { userId: user.id }, body: { clientTimeZone: 'America/Vancouver' } };
    const out = await assembleChatRequest(req, { conversation: cOn, workspace: null, project: null }, {
      systemPrompt: personaOn.system_prompt,
      messages: [{ id: m1.id, role: 'user', content: 'Good morning!' }],
      expressionNames: [],
      model: 'claude-sonnet-5-5',
      nowMs: t1,
    });

    assert.equal(out.timeAwarenessEnabled, true);
    assert.ok(out.system.includes('## Time Awareness'));
    const lastUser = out.messages[out.messages.length - 1];
    assert.ok(lastUser.content.includes('<current_context>'));
    assert.ok(lastUser.content.includes('<current_time>Wed 2026-12-09 14:38 '));
    assert.ok(!lastUser.content.includes('<session_state>'), 'bare chat must not drag in <session_state>');
    assert.ok(lastUser.content.includes(']\nGood morning!'));
  });

  await check('multi-turn travel preserves byte-identical historical user timestamps & system prompt (cache invariance)', async () => {
    const cOn = dal.getConversationById(convOn.id, user.id);
    const t1 = Date.UTC(2026, 11, 9, 22, 38, 0); // Wed 14:38 PST
    const t2 = Date.UTC(2026, 11, 11, 1, 15, 0); // Fri 10:15 JST in Tokyo
    const t3 = Date.UTC(2026, 11, 12, 9, 0, 0);  // Sat 09:00 GMT in London

    const m1 = dal.getMessagesByConversation(convOn.id, user.id)[0];
    const a1 = dal.createMessage(convOn.id, { role: 'assistant', content: 'Hey there!' });
    const m2 = dal.createMessage(convOn.id, { role: 'user', content: 'Just landed in Tokyo.', timezone: 'Asia/Tokyo' });
    const a2 = dal.createMessage(convOn.id, { role: 'assistant', content: 'Welcome to Tokyo!' });
    const m3 = dal.createMessage(convOn.id, { role: 'user', content: 'Now in London.', timezone: 'Europe/London' });

    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(t1, m1.id);
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(t2, m2.id);
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(t3, m3.id);

    const turn2 = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientTimeZone: 'Asia/Tokyo' } },
      { conversation: cOn, workspace: null, project: null },
      {
        systemPrompt: personaOn.system_prompt,
        messages: [
          { id: m1.id, role: 'user', content: 'Good morning!' },
          { id: a1.id, role: 'assistant', content: 'Hey there!' },
          { id: m2.id, role: 'user', content: 'Just landed in Tokyo.' },
        ],
        expressionNames: [],
        model: 'claude-sonnet-5-5',
        nowMs: t2,
      }
    );

    const turn3 = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientTimeZone: 'Europe/London' } },
      { conversation: cOn, workspace: null, project: null },
      {
        systemPrompt: personaOn.system_prompt,
        messages: [
          { id: m1.id, role: 'user', content: 'Good morning!' },
          { id: a1.id, role: 'assistant', content: 'Hey there!' },
          { id: m2.id, role: 'user', content: 'Just landed in Tokyo.' },
          { id: a2.id, role: 'assistant', content: 'Welcome to Tokyo!' },
          { id: m3.id, role: 'user', content: 'Now in London.' },
        ],
        expressionNames: [],
        model: 'claude-sonnet-5-5',
        nowMs: t3,
      }
    );

    // System prompt stays byte-identical across turns and travel
    assert.equal(turn2.system, turn3.system);

    // Find Turn 1 user message + assistant message in assembled messages (skip leading profile/ack pair)
    const u1Turn2 = turn2.messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Good morning!'));
    const u1Turn3 = turn3.messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Good morning!'));
    assert.equal(u1Turn2.content, u1Turn3.content, 'Turn 1 user message must be byte-identical across travel');
    assert.match(u1Turn3.content, /^\[Wed 2026-12-09 14:38 (PST|GMT-8)\]\nGood morning!$/);

    // Assistant message is NOT stamped
    const a1Turn3 = turn3.messages.find(m => m.role === 'assistant' && m.content === 'Hey there!');
    assert.ok(a1Turn3, 'Assistant message must remain unstamped');

    // Turn 2 user message stays permanently stamped in Tokyo time even when Turn 3 is sent from London
    const u2Turn3 = turn3.messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Just landed in Tokyo.'));
    assert.match(u2Turn3.content, /^\[Fri 2026-12-11 10:15 (JST|GMT\+9)\]\nJust landed in Tokyo\.$/);

    // Turn 3 volatile <current_time> reflects London + home Vancouver
    const u3Turn3 = turn3.messages[turn3.messages.length - 1];
    assert.ok(u3Turn3.content.includes('(Europe/London; home time zone: America/Vancouver)'));
  });

  await check('legacy NULL timezone row uses UTC when Profile is OFF (never leaks Home TZ or drifts on travel)', async () => {
    const cNoProf = dal.getConversationById(convNoProf.id, user.id);
    const tLegacy = Date.UTC(2026, 11, 9, 22, 38, 0);
    const mLegacy = dal.createMessage(convNoProf.id, { role: 'user', content: 'Old message', timezone: null });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(tLegacy, mLegacy.id);

    const out = await assembleChatRequest(
      { user: { userId: user.id }, body: { clientTimeZone: 'Asia/Tokyo' } },
      { conversation: cNoProf, workspace: null, project: null },
      {
        systemPrompt: personaNoProfile.system_prompt,
        messages: [{ id: mLegacy.id, role: 'user', content: 'Old message' }],
        expressionNames: [],
        model: 'claude-sonnet-5-5',
        nowMs: tLegacy,
      }
    );

    const lastUser = out.messages[out.messages.length - 1];
    assert.ok(lastUser.content.includes('[Wed 2026-12-09 22:38 UTC]\nOld message'));
    assert.ok(!lastUser.content.includes('America/Vancouver'), 'Profile OFF must never leak Home TZ');
  });

  await check('stampUserMessages prepends cleanly on multimodal array content without mutating input', () => {
    const orig = [{
      role: 'user',
      content: [
        { type: 'image', source: { media_type: 'image/png', data: 'abc' } },
        { type: 'text', text: 'What is this?' },
      ],
    }];
    const t = Date.UTC(2026, 11, 9, 22, 38, 0);
    const stamped = stampUserMessages(orig, [{ role: 'user', created_at: t, timezone: 'UTC' }]);
    assert.equal(orig[0].content[1].text, 'What is this?', 'input must not be mutated');
    assert.equal(stamped[0].content[1].text, '[Wed 2026-12-09 22:38 UTC]\nWhat is this?');
  });

  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.log(`FAILED: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('ALL TIME AWARENESS TESTS PASSED');
})();
