/**
 * Web Search Plumbing Test (WS-01, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Covers:
 *   1. `resolveWebSearchEnabled`: chat override (1/0) → persona default → off.
 *   2. `resolveWebSearchMode`: Anthropic native, OpenAI native, Gemini native vs
 *      Gemini Search Bridge when custom tools are active, and 'none' when off.
 *   3. `sanitizeWebSources`: http/https allowlist, deduplication, empty → null.
 *   4. Protected `<capabilities>`: emits `## Web Search` only when enabled,
 *      keeps system prompt cache-stable across turns.
 *   5. DAL persistence: `conversations.web_search_enabled`, `messages.sources`,
 *      and `usage_events.web_search_requests` rollup in `summariseUsage`.
 *
 * Uses an isolated temp SQLite database (never touches the dev DB).
 * Run with: node src/routes/test-websearch-plumbing.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-ws01-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const { resolveWebSearchEnabled, resolveWebSearchMode, assembleChatRequest } = require('./chat');
const { buildSystemPrompt } = require('../prompts/tessera');
const { sanitizeWebSources, sanitizeHttpUrl } = require('../utils/webSources');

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
  console.log('Web Search Plumbing Test (WS-01)');
  console.log('='.repeat(60));

  getDb();

  const user = dal.createUser({
    googleId: 'ws01-google',
    email: 'ws01@example.com',
    displayName: 'WS Tester',
  });
  const personaOff = dal.createPersona(user.id, {
    name: 'Quiet',
    systemPrompt: 'Quiet persona.',
    modelConfig: { toolsEnabled: false },
  });
  const personaOn = dal.createPersona(user.id, {
    name: 'Researcher',
    systemPrompt: 'Research persona.',
    modelConfig: { webSearchEnabled: true },
  });

  console.log('\n1. resolveWebSearchEnabled precedence (chat → persona → off)...');

  await check('defaults to false when conversation is null or persona does not opt in', () => {
    assert.equal(resolveWebSearchEnabled(user.id, null), false);
    const conv = dal.createConversation(user.id, { personaId: personaOff.id, title: 'Default off' });
    assert.equal(conv.web_search_enabled, null);
    assert.equal(resolveWebSearchEnabled(user.id, conv), false);
  });

  await check('inherits true from persona when conversation override is NULL', () => {
    const conv = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Inherit on' });
    assert.equal(resolveWebSearchEnabled(user.id, conv), true);
  });

  await check('conversation override 1 forces ON even when persona default is off', () => {
    const conv = dal.createConversation(user.id, { personaId: personaOff.id, title: 'Override on' });
    const updated = dal.updateConversation(conv.id, user.id, { webSearchEnabled: true });
    assert.equal(updated.web_search_enabled, 1);
    assert.equal(resolveWebSearchEnabled(user.id, updated), true);
  });

  await check('conversation override 0 forces OFF even when persona default is on', () => {
    const conv = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Override off' });
    const updated = dal.updateConversation(conv.id, user.id, { webSearchEnabled: false });
    assert.equal(updated.web_search_enabled, 0);
    assert.equal(resolveWebSearchEnabled(user.id, updated), false);
    // Clearing back to null resumes inheritance
    const cleared = dal.updateConversation(conv.id, user.id, { webSearchEnabled: null });
    assert.equal(cleared.web_search_enabled, null);
    assert.equal(resolveWebSearchEnabled(user.id, cleared), true);
  });

  console.log('\n2. resolveWebSearchMode across providers & custom tools...');

  await check('returns none when disabled', () => {
    assert.equal(resolveWebSearchMode('anthropic', false, false), 'none');
    assert.equal(resolveWebSearchMode('openai', false, true), 'none');
    assert.equal(resolveWebSearchMode('google', false, false), 'none');
  });

  await check('routes Anthropic and OpenAI to native regardless of custom tools', () => {
    assert.equal(resolveWebSearchMode('anthropic', true, false), 'anthropic_native');
    assert.equal(resolveWebSearchMode('anthropic', true, true), 'anthropic_native');
    assert.equal(resolveWebSearchMode('openai', true, false), 'openai_native');
    assert.equal(resolveWebSearchMode('openai', true, true), 'openai_native');
  });

  await check('routes Gemini to native for current-gen or no custom tools, and bridge for legacy custom tools', () => {
    assert.equal(resolveWebSearchMode('google', true, false), 'gemini_native');
    assert.equal(resolveWebSearchMode('google', true, true), 'gemini_bridge');
    assert.equal(resolveWebSearchMode('google', true, true, 'gemini-2.5-flash'), 'gemini_bridge');
    assert.equal(resolveWebSearchMode('google', true, true, 'gemini-4-neon'), 'gemini_native');
    assert.equal(resolveWebSearchMode('unknown', true, false), 'none');
  });

  console.log('\n3. sanitizeWebSources & messages.sources persistence...');

  await check('rejects non-http(s) URLs, deduplicates, and returns null when empty', () => {
    assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeHttpUrl('data:text/html,hi'), null);
    assert.equal(sanitizeWebSources({ queries: [], sources: [{ title: 'Bad', url: 'javascript:void(0)' }] }), null);

    const clean = sanitizeWebSources({
      queries: ['  solier architecture  ', 'Solier architecture'],
      sources: [
        { title: 'Wiki', url: 'https://en.wikipedia.org/wiki/Solar_(room)' },
        { title: 'Dup', url: 'https://en.wikipedia.org/wiki/Solar_(room)' },
        { title: 'XSS', url: 'javascript:alert(1)' },
        { title: '', url: 'https://www.britannica.com/topic/solar' },
      ],
    });
    assert.deepEqual(clean.queries, ['solier architecture']);
    assert.equal(clean.sources.length, 2);
    assert.equal(clean.sources[0].title, 'Wiki');
    assert.equal(clean.sources[1].title, 'britannica.com');
  });

  await check('persists and reloads sanitised sources on messages', () => {
    const conv = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Sources chat' });
    const msg = dal.createMessage(conv.id, {
      role: 'assistant',
      content: 'Found it.',
      sources: {
        queries: ['kyoto foliage'],
        sources: [
          { title: 'Japan Guide', url: 'https://www.japan-guide.com/e/e2014.html' },
          { title: 'Evil', url: 'javascript:alert(1)' },
        ],
      },
    });
    assert.equal(msg.sources.queries[0], 'kyoto foliage');
    assert.equal(msg.sources.sources.length, 1);
    assert.equal(msg.sources.sources[0].url, 'https://www.japan-guide.com/e/e2014.html');

    const reloaded = dal.getMessagesByConversation(conv.id, user.id);
    assert.equal(reloaded[0].sources.sources.length, 1);
  });

  console.log('\n4. <capabilities> Web Search section & prompt cache invariance...');

  await check('emits ## Web Search only when webSearchEnabled is true', () => {
    const sysOff = buildSystemPrompt('Hello.', [], { webSearchEnabled: false });
    const sysOn = buildSystemPrompt('Hello.', [], { webSearchEnabled: true });
    assert.ok(!sysOff.includes('## Web Search'), 'absent when off');
    assert.ok(sysOn.includes('## Web Search'), 'present when on');
    assert.ok(sysOn.includes('<capabilities>'), 'wrapped inside protected <capabilities>');
  });

  await check('assembleChatRequest keeps system prompt byte-identical across turns with web search on', async () => {
    const conv = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Cache test' });
    const req = { user: { userId: user.id }, body: { conversationId: conv.id } };
    const containers = { conversation: conv, workspace: null, project: null };
    const r1 = await assembleChatRequest(req, containers, {
      systemPrompt: 'Research persona.',
      messages: [{ role: 'user', content: 'Turn 1' }],
      expressionNames: [],
      model: 'gpt-6.2-sol',
    });
    const r2 = await assembleChatRequest(req, containers, {
      systemPrompt: 'Research persona.',
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Turn 2' },
      ],
      expressionNames: [],
      model: 'gpt-6.2-sol',
    });
    assert.equal(r1.webSearchEnabled, true);
    assert.ok(r1.system.includes('## Web Search'));
    assert.equal(r1.system, r2.system, 'system prefix must stay byte-identical');
  });

  console.log('\n5. usage_events.web_search_requests rollup...');

  await check('records and sums webSearchRequests per (provider, model)', () => {
    const conv = dal.createConversation(user.id, { personaId: personaOn.id, title: 'Usage chat' });
    dal.addUsageEvent({
      conversationId: conv.id, turn: 1, round: 0,
      provider: 'anthropic', model: 'claude-sonnet-5-5',
      inputTokens: 100, outputTokens: 50, webSearchRequests: 2,
    });
    dal.addUsageEvent({
      conversationId: conv.id, turn: 2, round: 0,
      provider: 'anthropic', model: 'claude-sonnet-5-5',
      inputTokens: 120, outputTokens: 60, webSearchRequests: 1,
    });
    const summary = dal.summariseUsage(conv.id);
    assert.equal(summary.rounds[0].webSearchRequests, 2);
    assert.equal(summary.total.byModel[0].webSearchRequests, 3);
  });

  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log('\n' + '='.repeat(60));
  console.log(failures === 0 ? 'All WS-01 web search plumbing tests passed!' : `${failures} assertion(s) FAILED`);
  console.log('='.repeat(60) + '\n');
  process.exit(failures === 0 ? 0 : 1);
})();
