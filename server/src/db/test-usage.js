/**
 * Usage Measurement Test (U-01, docs/design/USAGE_MEASUREMENT_DESIGN.md)
 *
 * Covers the normalisers (including the Gemini thinking-sum trap), the
 * null-vs-zero distinction on thinking_tokens, per-round recording through the
 * real tool loop, and that a usage-write failure never costs the user a turn.
 *
 * Run with: node src/db/test-usage.js
 */

const assert = require('node:assert');
const { getDb, closeDb } = require('./connection');
const dal = require('./dal');
const anthropic = require('../providers/anthropic');
const gemini = require('../providers/gemini');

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
  console.log('Usage Measurement Test (U-01)');
  console.log('='.repeat(60));

  const db = getDb();
  let userId;

  try {
    const user = dal.createUser({ googleId: `usage-test-${Date.now()}`, email: 'usage@test.local' });
    userId = user.id;
    const conv = dal.createConversation(userId, { title: 'usage' });

    // -----------------------------------------------------------------------
    console.log('\n1. Anthropic normaliser...');

    await check('maps the four token classes', () => {
      const u = anthropic.extractUsage({ usage: {
        input_tokens: 2466, output_tokens: 51,
        cache_read_input_tokens: 1800, cache_creation_input_tokens: 640,
      } });
      assert.strictEqual(u.inputTokens, 2466);
      assert.strictEqual(u.outputTokens, 51);
      assert.strictEqual(u.cacheRead, 1800);
      assert.strictEqual(u.cacheWrite, 640);
    });

    await check('thinkingTokens is NULL, not 0 — "not reported" is not "none"', () => {
      const u = anthropic.extractUsage({ usage: { input_tokens: 10, output_tokens: 5 } });
      assert.strictEqual(u.thinkingTokens, null);
    });

    await check('a response with no usage yields null, not a row of zeroes', () => {
      assert.strictEqual(anthropic.extractUsage({}), null);
      assert.strictEqual(anthropic.extractUsage(null), null);
    });

    // -----------------------------------------------------------------------
    console.log('\n2. Gemini normaliser — the thinking-sum trap...');

    await check('outputTokens SUMS candidates + thoughts', () => {
      // Anthropic's output_tokens already includes thinking; Gemini's
      // candidatesTokenCount excludes it. Without the sum, every Gemini turn
      // with thinking on under-reports, by a margin that grows with level.
      const u = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 311, candidatesTokenCount: 1, thoughtsTokenCount: 190,
      } });
      assert.strictEqual(u.outputTokens, 191, 'must be 1 + 190, not 1');
      assert.strictEqual(u.inputTokens, 311);
    });

    await check('thinkingTokens keeps the split visible', () => {
      const u = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 190,
      } });
      assert.strictEqual(u.thinkingTokens, 190);
    });

    await check('thinking off → 0, and output is unchanged', () => {
      const u = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 10, candidatesTokenCount: 7,
      } });
      assert.strictEqual(u.outputTokens, 7);
      assert.strictEqual(u.thinkingTokens, 0);
    });

    await check('cachedContentTokenCount maps to cacheRead; no cache-write equivalent', () => {
      const u = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 80,
      } });
      assert.strictEqual(u.cacheRead, 80);
      assert.strictEqual(u.cacheWrite, 0);
    });

    // -----------------------------------------------------------------------
    console.log('\n3. Both normalisers agree on what "output" means...');

    await check('same billed output, reported differently, normalises the same', () => {
      // 191 billed output tokens, of which 190 were thinking.
      const a = anthropic.extractUsage({ usage: { input_tokens: 1, output_tokens: 191 } });
      const g = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 1, candidatesTokenCount: 1, thoughtsTokenCount: 190,
      } });
      assert.strictEqual(a.outputTokens, g.outputTokens,
        'a cross-provider total is meaningless unless these agree');
    });

    // -----------------------------------------------------------------------
    console.log('\n4. Storage...');

    await check('a row round-trips, and raw is kept verbatim', () => {
      const raw = { input_tokens: 5, output_tokens: 2, service_tier: 'standard' };
      const row = dal.addUsageEvent({
        conversationId: conv.id, turn: 1, round: 0,
        provider: 'anthropic', model: 'claude-opus-4-20250514',
        ...anthropic.extractUsage({ usage: raw }),
      });
      assert.strictEqual(row.input_tokens, 5);
      assert.strictEqual(row.round, 0);
      assert.strictEqual(row.aborted, 0);
      // `raw` exists so a field we never normalised (service_tier here) is still
      // answerable later without new capture and a wait for fresh traffic.
      assert.strictEqual(JSON.parse(row.raw).service_tier, 'standard');
    });

    await check('thinking_tokens persists NULL rather than collapsing to 0', () => {
      const rows = dal.listUsageEvents(conv.id);
      assert.strictEqual(rows[0].thinking_tokens, null);
    });

    await check('rounds are ordered and distinguishable', () => {
      for (const r of [1, 2]) {
        dal.addUsageEvent({
          conversationId: conv.id, turn: 1, round: r,
          provider: 'anthropic', model: 'claude-opus-4-20250514',
          inputTokens: 2000 + r, outputTokens: 10,
        });
      }
      const rows = dal.listUsageEvents(conv.id);
      assert.strictEqual(rows.length, 3);
      assert.deepStrictEqual(rows.map((r) => r.round), [0, 1, 2]);
    });

    await check('markTurnAborted flags every round of that turn', () => {
      const n = dal.markTurnAborted(conv.id, 1);
      assert.strictEqual(n, 3);
      assert.ok(dal.listUsageEvents(conv.id).every((r) => r.aborted === 1));
    });

    await check('markTurnAborted is a no-op without a conversation or turn', () => {
      assert.strictEqual(dal.markTurnAborted(null, 1), 0);
      assert.strictEqual(dal.markTurnAborted(conv.id, null), 0);
    });

    await check('deleting the conversation unlinks conversation_id while keeping account-wide usage (U-06)', () => {
      const other = dal.createConversation(userId, { title: 'doomed' });
      const created = dal.addUsageEvent({
        conversationId: other.id, turn: 1, round: 0,
        provider: 'google', model: 'gemini-3.1-pro-preview', inputTokens: 9,
      });
      assert.strictEqual(dal.listUsageEvents(other.id).length, 1);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(other.id);
      assert.strictEqual(dal.listUsageEvents(other.id).length, 0);
      const retained = db.prepare('SELECT * FROM usage_events WHERE id = ?').get(created.id);
      assert.ok(retained, 'historical billed row must survive chat deletion');
      assert.strictEqual(retained.user_id, userId);
      assert.strictEqual(retained.conversation_id, null);
      db.prepare('DELETE FROM usage_events WHERE id = ?').run(created.id);
    });

    // -----------------------------------------------------------------------
    console.log('\n5. A usage-write failure never costs the user their turn...');

    await check('a throwing addUsageEvent is swallowed, and the turn still returns', async () => {
      const real = dal.addUsageEvent;
      dal.addUsageEvent = () => { throw new Error('disk on fire'); };
      try {
        // Drive the REAL loop through the real capture path with a provider
        // stub that returns a final answer immediately.
        const { _runToolLoop } = require('../routes/chat');
        const stub = {
          chatRaw: async () => ({ usage: { input_tokens: 1, output_tokens: 1 }, content: [] }),
          extractUsage: anthropic.extractUsage,
          extractToolCalls: () => null,
          formatChatResult: () => ({ text: 'done', model: 'm' }),
        };
        const out = await _runToolLoop({
          providerModule: stub, provider: 'anthropic', apiKey: 'k',
          params: { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] },
          toolContext: { conversationId: conv.id, turnOrdinal: 2, userId },
        });
        assert.strictEqual(out.result.text, 'done', 'the turn must survive the write failure');
      } finally {
        dal.addUsageEvent = real;
      }
    });

    // -----------------------------------------------------------------------
    console.log('\n6. Review findings (D1–D3)...');

    await check('D2: inputTokens means UNCACHED input on BOTH providers', () => {
      // Anthropic's input_tokens excludes cached tokens; Gemini's
      // promptTokenCount includes them. Unadjusted, `input + cacheRead` would
      // double-count on one side only — the identical request reading 2005 vs
      // 4005. Both must describe the same 2,005-token prompt.
      const a = anthropic.extractUsage({ usage: {
        input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2000,
      } });
      const g = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 2005, candidatesTokenCount: 1, cachedContentTokenCount: 2000,
      } });
      assert.strictEqual(a.inputTokens, 5);
      assert.strictEqual(g.inputTokens, 5, 'promptTokenCount must have cached subtracted');
      assert.strictEqual(a.inputTokens + a.cacheRead, g.inputTokens + g.cacheRead,
        'the classes must be addable to the same prompt size on both providers');
    });

    await check('D2: the subtraction is inert while nothing is cached', () => {
      const g = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 311, candidatesTokenCount: 1,
      } });
      assert.strictEqual(g.inputTokens, 311, 'no cache field → unchanged');
    });

    await check('D2: a provider reporting cached > prompt cannot go negative', () => {
      const g = gemini.extractUsage({ usageMetadata: {
        promptTokenCount: 10, candidatesTokenCount: 1, cachedContentTokenCount: 99,
      } });
      assert.strictEqual(g.inputTokens, 0);
    });

    await check('D1: an abort noticed between rounds still flags the turn', async () => {
      const { _runToolLoop } = require('../routes/chat');
      const conv2 = dal.createConversation(userId, { title: 'abort between rounds' });
      const ac = new AbortController();
      let call = 0;
      const stub = {
        // Round 0 returns a tool call; the executor "runs" and the user stops
        // mid-tool — no in-flight fetch to reject, so the AbortError catch
        // never fires and only the between-rounds guard can flag this.
        chatRaw: async () => {
          call++;
          return { usage: { input_tokens: 100, output_tokens: 5 }, content: [] };
        },
        extractUsage: anthropic.extractUsage,
        extractToolCalls: () => (call === 1
          ? { calls: [{ id: 't1', name: 'noop', input: {} }], rawAssistantMessage: { role: 'assistant', content: [] } }
          : null),
        buildToolResultMessage: () => ({ role: 'user', content: [] }),
        formatChatResult: () => ({ text: 'done', model: 'm' }),
      };
      const out = await _runToolLoop({
        providerModule: stub, provider: 'anthropic', apiKey: 'k',
        params: { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        toolContext: { conversationId: conv2.id, turnOrdinal: 1, userId },
        signal: ac.signal,
        onEvent: () => { ac.abort(); },   // stop while the tool is running
      });
      assert.strictEqual(out.aborted, true);
      const rows = dal.listUsageEvents(conv2.id);
      assert.ok(rows.length > 0, 'round 0 completed and must be recorded');
      assert.ok(rows.every((r) => r.aborted === 1),
        'a stopped turn must not be presented as a completed one');
      db.prepare('DELETE FROM conversations WHERE id = ?').run(conv2.id);
    });

    await check('D3: the interrupted round is recorded from partialUsage, flagged partial', async () => {
      const { _runToolLoop } = require('../routes/chat');
      const conv3 = dal.createConversation(userId, { title: 'partial round' });
      const stub = {
        chatRaw: async () => {
          // What a provider does now: attach what it latched, then propagate.
          const err = new Error('aborted');
          err.name = 'AbortError';
          err.partialUsage = anthropic.extractUsage({ usage: { input_tokens: 2466, output_tokens: 12 } });
          throw err;
        },
        extractUsage: anthropic.extractUsage,
        extractToolCalls: () => null,
        formatChatResult: () => ({ text: '', model: 'm' }),
      };
      const out = await _runToolLoop({
        providerModule: stub, provider: 'anthropic', apiKey: 'k',
        params: { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        toolContext: { conversationId: conv3.id, turnOrdinal: 1, userId },
      });
      assert.strictEqual(out.aborted, true);
      const rows = dal.listUsageEvents(conv3.id);
      assert.strictEqual(rows.length, 1, 'the interrupted round must not be dropped');
      assert.strictEqual(rows[0].input_tokens, 2466, 'input is exact even on an abort');
      assert.strictEqual(rows[0].output_partial, 1, 'output is a floor, not a total');
      assert.strictEqual(rows[0].aborted, 1);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(conv3.id);
    });

    await check('D3: an abort with nothing latched records no row, and still flags', async () => {
      const { _runToolLoop } = require('../routes/chat');
      const conv4 = dal.createConversation(userId, { title: 'no partial' });
      const stub = {
        chatRaw: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; },
        extractUsage: anthropic.extractUsage,
        extractToolCalls: () => null,
        formatChatResult: () => ({ text: '', model: 'm' }),
      };
      const out = await _runToolLoop({
        providerModule: stub, provider: 'anthropic', apiKey: 'k',
        params: { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        toolContext: { conversationId: conv4.id, turnOrdinal: 1, userId },
      });
      assert.strictEqual(out.aborted, true);
      // No usage means no row — a row of zeroes would be a claim we can't make.
      assert.strictEqual(dal.listUsageEvents(conv4.id).length, 0);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(conv4.id);
    });

    // -----------------------------------------------------------------------
    console.log('\n7. U-03 rollup...');

    const rollupConv = dal.createConversation(userId, { title: 'rollup' });
    const ev = (turn, round, model, over) => dal.addUsageEvent({
      conversationId: rollupConv.id, turn, round,
      provider: model.startsWith('gemini') ? 'google' : 'anthropic', model,
      inputTokens: 100, outputTokens: 10, ...over,
    });

    await check('rounds, turns and total are all returned — not a choice', () => {
      ev(1, 0, 'claude-opus-4'); ev(1, 1, 'claude-opus-4'); ev(1, 2, 'claude-opus-4');
      ev(2, 0, 'claude-opus-4');
      const s = dal.summariseUsage(rollupConv.id);
      assert.strictEqual(s.rounds.length, 4);
      assert.strictEqual(s.turns.length, 2);
      assert.strictEqual(s.turns[0].rounds, 3, 'the 3-round turn keeps its round count');
      assert.strictEqual(s.total.rounds, 4);
      assert.strictEqual(s.total.turns, 2);
    });

    await check('a model switch mid-conversation is NEVER summed into one figure', () => {
      // The load-bearing rule: without a money column, a total is only useful
      // if a rate can be applied to it, and the quick-switch makes changing
      // model one click. A cross-model sum is a number nobody can price.
      ev(3, 0, 'gemini-3.1-pro-preview', { inputTokens: 500, outputTokens: 50 });
      const s = dal.summariseUsage(rollupConv.id);
      const t3 = s.turns.find((t) => t.turn === 3);
      assert.strictEqual(t3.byModel.length, 1);
      assert.strictEqual(t3.byModel[0].provider, 'google');
      assert.strictEqual(s.total.byModel.length, 2, 'two models must stay two entries');
      const names = s.total.byModel.map((m) => m.model).sort();
      assert.deepStrictEqual(names, ['claude-opus-4', 'gemini-3.1-pro-preview']);
      const opus = s.total.byModel.find((m) => m.model === 'claude-opus-4');
      assert.strictEqual(opus.inputTokens, 400, '4 rounds x 100, and not a token of the Gemini one');
    });

    await check('a turn spanning two models splits within that turn', () => {
      ev(4, 0, 'claude-opus-4'); ev(4, 1, 'gemini-3.1-pro-preview');
      const t4 = dal.summariseUsage(rollupConv.id).turns.find((t) => t.turn === 4);
      assert.strictEqual(t4.rounds, 2);
      assert.strictEqual(t4.byModel.length, 2, 'one turn, two models, two priceable figures');
    });

    await check('thinkingTokens stays null unless some provider reported it', () => {
      const s = dal.summariseUsage(rollupConv.id);
      const opus = s.total.byModel.find((m) => m.model === 'claude-opus-4');
      assert.strictEqual(opus.thinkingTokens, null,
        'Anthropic never reports it apart — 0 would be a claim we cannot make');
    });

    await check('thinkingTokens sums where it IS reported', () => {
      ev(5, 0, 'gemini-3.1-pro-preview', { thinkingTokens: 190 });
      ev(5, 1, 'gemini-3.1-pro-preview', { thinkingTokens: 10 });
      const t5 = dal.summariseUsage(rollupConv.id).turns.find((t) => t.turn === 5);
      assert.strictEqual(t5.byModel[0].thinkingTokens, 200);
    });

    await check('outputPartial propagates up so a floor is never shown as a total', () => {
      ev(6, 0, 'claude-opus-4');
      ev(6, 1, 'claude-opus-4', { outputPartial: true });
      const s = dal.summariseUsage(rollupConv.id);
      const t6 = s.turns.find((t) => t.turn === 6);
      assert.strictEqual(t6.outputPartial, true, 'one partial round makes the turn a floor');
      assert.strictEqual(s.total.outputPartial, true, '...and the conversation total too');
      const clean = s.turns.find((t) => t.turn === 1);
      assert.strictEqual(clean.outputPartial, false, 'unaffected turns stay exact');
    });

    await check('an aborted turn is labelled, not hidden', () => {
      dal.markTurnAborted(rollupConv.id, 2);
      const s = dal.summariseUsage(rollupConv.id);
      assert.strictEqual(s.turns.find((t) => t.turn === 2).aborted, true);
      assert.strictEqual(s.turns.find((t) => t.turn === 1).aborted, false);
    });

    await check('a conversation with no usage rolls up to empty, not to zeroes', () => {
      const empty = dal.createConversation(userId, { title: 'empty' });
      const s = dal.summariseUsage(empty.id);
      assert.deepStrictEqual(s.rounds, []);
      assert.deepStrictEqual(s.turns, []);
      assert.strictEqual(s.total.byModel.length, 0);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(empty.id);
    });

    await check('aborted reaches the total and byModel, not just the turn', () => {
      const s = dal.summariseUsage(rollupConv.id);
      assert.strictEqual(s.total.aborted, true, 'a caller must not have to walk turns to learn this');
      const opus = s.total.byModel.find((m) => m.model === 'claude-opus-4');
      assert.strictEqual(opus.aborted, true, 'symmetric with outputPartial, which was already there');
    });

    await check('rounds ship one naming convention and no raw blob', () => {
      const r = dal.summariseUsage(rollupConv.id).rounds[0];
      assert.ok('inputTokens' in r, 'camelCase, matching turns and total');
      assert.ok(!('input_tokens' in r), 'not two conventions in one response');
      assert.ok(!('raw' in r), 'raw exists for later questions in the DB, not on every read');
      assert.strictEqual(typeof r.aborted, 'boolean', 'flags are booleans, not 0/1');
    });

    db.prepare('DELETE FROM conversations WHERE id = ?').run(rollupConv.id);

    await check('a provider name containing a slash cannot merge two models', () => {
      // ('openrouter','x/y') and ('openrouter/x','y') both join to
      // "openrouter/x/y" — one entry, labelled with whichever arrived first,
      // and a cross-model total is exactly what the grouping exists to prevent.
      const c = dal.createConversation(userId, { title: 'key collision' });
      dal.addUsageEvent({ conversationId: c.id, turn: 1, round: 0, provider: 'openrouter', model: 'x/y', inputTokens: 99 });
      dal.addUsageEvent({ conversationId: c.id, turn: 1, round: 1, provider: 'openrouter/x', model: 'y', inputTokens: 1000 });
      const s = dal.summariseUsage(c.id);
      assert.strictEqual(s.total.byModel.length, 2, 'two distinct providers stay two entries');
      db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id);
    });

    await check('null-turn rows do not collapse into one pseudo-turn and expose their background kind (U-09)', () => {
      // Unreachable in U-03, reachable since AX-02 / U-06: auto-title and
      // expression passes record `turn: null` with explicit `kind`.
      const c = dal.createConversation(userId, { title: 'null turns' });
      dal.addUsageEvent({ conversationId: c.id, round: 0, kind: 'title', provider: 'anthropic', model: 'm', inputTokens: 10 });
      dal.addUsageEvent({ conversationId: c.id, round: 0, kind: 'expression', provider: 'anthropic', model: 'm', inputTokens: 20, outputPartial: true });
      dal.addUsageEvent({ conversationId: c.id, turn: 1, round: 0, kind: 'chat', provider: 'anthropic', model: 'm', inputTokens: 30 });
      const s = dal.summariseUsage(c.id);
      assert.strictEqual(s.turns.length, 3, 'two null-turn sends + one numbered turn stay separate');
      assert.strictEqual(s.turns.filter((t) => t.outputPartial).length, 1,
        'one send being a floor must not contaminate the other');
      assert.strictEqual(s.turns[0].kind, 'title');
      assert.strictEqual(s.turns[1].kind, 'expression');
      assert.strictEqual(s.turns[2].kind, 'chat');
      db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id);
    });

    // -----------------------------------------------------------------------
    console.log('\n8. U-06 account-wide ledger, multimodal capture & GET /api/usage...');

    const ledgerUser = dal.createUser({ googleId: `ledger-u06-${Date.now()}`, email: 'ledger@test.local' });
    const otherUser = dal.createUser({ googleId: `other-u06-${Date.now()}`, email: 'other@test.local' });

    try {
      await check('Gemini extractUsage & geminiUsageWatcher capture image modality tokens and generated image counts', () => {
        const { geminiUsageWatcher } = require('../providers/usageWatcher');
        const g = gemini.extractUsage({
          usageMetadata: {
            promptTokenCount: 500,
            cachedContentTokenCount: 100,
            candidatesTokenCount: 1200,
            thoughtsTokenCount: 40,
            promptTokensDetails: [
              { modality: 'TEXT', tokenCount: 150 },
              { modality: 'IMAGE', tokenCount: 350 },
            ],
            cacheTokensDetails: [
              { modality: 'IMAGE', tokenCount: 50 },
            ],
            candidatesTokensDetails: [
              { modality: 'TEXT', tokenCount: 80 },
              { modality: 'IMAGE', tokenCount: 1120 },
            ],
          },
          candidates: [{
            content: {
              parts: [
                { text: 'Here is your sketch.' },
                { inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } },
              ],
            },
          }],
        });
        assert.strictEqual(g.inputTokens, 400, '500 - 100 cached');
        assert.strictEqual(g.outputTokens, 1240, '1200 + 40 thoughts');
        assert.strictEqual(g.imageInputTokens, 300, '350 prompt image - 50 cached image');
        assert.strictEqual(g.imageOutputTokens, 1120);
        assert.strictEqual(g.imagesGenerated, 1);

        const watcher = geminiUsageWatcher();
        watcher.push(
          'data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"YWJj"}}]}}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":1120,"candidatesTokensDetails":[{"modality":"IMAGE","tokenCount":1120}]}}\r\n\r\n'
        );
        assert.strictEqual(watcher.imagesGenerated(), 1);
        const streamed = gemini.extractUsage({
          usageMetadata: watcher.usage(),
          imagesGenerated: watcher.imagesGenerated(),
        });
        assert.strictEqual(streamed.imageOutputTokens, 1120);
        assert.strictEqual(streamed.imagesGenerated, 1);

        // Thought/draft inline images (`thought: true`) must not inflate imagesGenerated
        const withDraft = gemini.extractUsage({
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1120 },
          candidates: [{
            content: {
              parts: [
                { thought: true, inlineData: { mimeType: 'image/png', data: 'ZHJhZnQ=' } },
                { inlineData: { mimeType: 'image/png', data: 'ZmluYWw=' } },
              ],
            },
          }],
        });
        assert.strictEqual(withDraft.imagesGenerated, 1, 'thought image parts excluded from imagesGenerated');
      });

      await check('addUsageEvent preserves billed row with conversation_id=NULL when conversation was deleted mid-flight', () => {
        const row = dal.addUsageEvent({
          userId: ledgerUser.id,
          conversationId: 'deleted-mid-flight-convo-id',
          personaId: 'deleted-mid-flight-persona-id',
          kind: 'unknown_future_kind_typo',
          turn: 1,
          round: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          inputTokens: 42,
          outputTokens: 7,
          thinkingTokens: -3,
        });
        assert.strictEqual(row.user_id, ledgerUser.id);
        assert.strictEqual(row.conversation_id, null);
        assert.strictEqual(row.persona_id, null);
        assert.strictEqual(row.kind, 'background', 'unrecognized non-empty kind falls back safely to background');
        assert.strictEqual(row.thinking_tokens, 0, 'negative thinkingTokens clamped to 0 while null stays null');
        db.prepare('DELETE FROM usage_events WHERE id = ?').run(row.id);
      });

      await check('non-streaming Gemini POST /api/chat records exact usageMetadata tokens (not reshaped result.usage zeroes)', async () => {
        const express = require('express');
        const cookieParser = require('cookie-parser');
        const http = require('node:http');
        const { chatRouter } = require('../routes/chat');
        const { errorHandler } = require('../middleware/errorHandler');
        const { generateToken } = require('../middleware/authenticate');
        const { encrypt } = require('../utils/encryption');

        const nonStreamUser = dal.createUser({ googleId: `ns-gem-${Date.now()}`, email: 'nsgem@test.local' });
        const nsPersona = dal.ensureStarterPersona(nonStreamUser.id);
        dal.upsertApiKey(nonStreamUser.id, 'google', encrypt('fake-google-key'));
        // Disable scratchpad so POST /api/chat exercises the toolless non-streaming branch
        const nsConv = dal.createConversation(nonStreamUser.id, { personaId: nsPersona.id, title: 'Toolless Non-Stream' });
        dal.updateConversation(nsConv.id, nonStreamUser.id, { scratchpadEnabled: false, toolsEnabled: false });

        const app = express();
        app.use(express.json());
        app.use(cookieParser());
        app.use('/api/chat', require('../middleware/authenticate').authenticate, chatRouter);
        app.use(errorHandler);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        const token = generateToken({ userId: nonStreamUser.id, email: nonStreamUser.email, displayName: 'NS' });

        const realFetch = global.fetch;
        global.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: { parts: [{ text: 'Hello from Gemini' }] },
              finishReason: 'STOP',
            }],
            usageMetadata: {
              promptTokenCount: 310,
              cachedContentTokenCount: 60,
              candidatesTokenCount: 25,
              thoughtsTokenCount: 15,
            },
          }),
        });

        try {
          const payload = JSON.stringify({
            provider: 'google',
            model: 'gemini-2.5-flash',
            conversationId: nsConv.id,
            messages: [{ role: 'user', content: 'Hi' }],
          });
          const resp = await new Promise((resolve, reject) => {
            const req = http.request({
              hostname: '127.0.0.1',
              port,
              path: '/api/chat',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                Cookie: `token=${token}`,
              },
            }, (res) => {
              let body = '';
              res.on('data', (c) => { body += c; });
              res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
            });
            req.on('error', reject);
            req.write(payload);
            req.end();
          });

          assert.strictEqual(resp.status, 200);
          assert.strictEqual(resp.body.meta.usage.inputTokens, 250, '310 - 60 cached');
          assert.strictEqual(resp.body.meta.usage.outputTokens, 40, '25 + 15 thoughts');
          assert.strictEqual(resp.body.meta.usage.cacheReadTokens, 60);

          const recorded = dal.listUsageEvents(nsConv.id);
          assert.strictEqual(recorded.length, 1);
          assert.strictEqual(recorded[0].input_tokens, 250);
          assert.strictEqual(recorded[0].output_tokens, 40);
          assert.strictEqual(recorded[0].cache_read, 60);
          assert.strictEqual(recorded[0].thinking_tokens, 15);
          assert.strictEqual(recorded[0].kind, 'chat');
        } finally {
          global.fetch = realFetch;
          await new Promise((resolve) => server.close(resolve));
          db.prepare('DELETE FROM users WHERE id = ?').run(nonStreamUser.id);
        }
      });

      await check('chatless background calls, deleted chats, activities, and timezone day buckets roll up cleanly', () => {
        const persona = dal.createPersona(ledgerUser.id, { name: 'Soli' });
        const chat1 = dal.createConversation(ledgerUser.id, { personaId: persona.id, title: 'Morning Chat' });
        // 2026-12-20T05:30:00Z -> 2026-12-19 in America/Los_Angeles (UTC-8), 2026-12-20 in Asia/Seoul (UTC+9)
        // 2026-12-20T14:00:00Z -> 2026-12-20 in both America/Los_Angeles (06:00) and Asia/Seoul (23:00)
        const tsBoundary = Date.UTC(2026, 11, 20, 5, 30, 0);
        const tsLater = Date.UTC(2026, 11, 20, 14, 0, 0);

        dal.addUsageEvent({
          userId: ledgerUser.id,
          conversationId: chat1.id,
          personaId: persona.id,
          kind: 'chat',
          turn: 1,
          round: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          inputTokens: 1000,
          outputTokens: 250,
          cacheRead: 800,
          webSearchRequests: 1,
          createdAt: tsBoundary,
        });

        dal.addUsageEvent({
          userId: ledgerUser.id,
          conversationId: chat1.id,
          personaId: persona.id,
          kind: 'title',
          turn: null,
          round: 0,
          provider: 'google',
          model: 'gemini-2.5-flash',
          inputTokens: 120,
          outputTokens: 8,
          createdAt: tsBoundary + 1000,
        });

        // Chatless background call (e.g., Persona Calling card or Tidy memory)
        dal.addUsageEvent({
          userId: ledgerUser.id,
          conversationId: null,
          personaId: persona.id,
          kind: 'persona_card',
          turn: null,
          round: 0,
          provider: 'google',
          model: 'gemini-2.5-flash',
          inputTokens: 300,
          outputTokens: 45,
          createdAt: tsLater,
        });

        // Image generation tool call
        dal.addUsageEvent({
          userId: ledgerUser.id,
          conversationId: chat1.id,
          personaId: persona.id,
          kind: 'image_gen',
          turn: 1,
          round: 0,
          provider: 'openai',
          model: 'gpt-image-1.5',
          inputTokens: 60,
          outputTokens: 4160,
          imageInputTokens: 40,
          imageOutputTokens: 4160,
          imagesGenerated: 1,
          createdAt: tsLater + 1000,
        });

        // Another user's row — must never bleed into ledgerUser's summary
        dal.addUsageEvent({
          userId: otherUser.id,
          conversationId: null,
          kind: 'persona_card',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          inputTokens: 99999,
          outputTokens: 9999,
          createdAt: tsLater,
        });

        // Delete chat1 via CLEAR CHATS — historical usage MUST remain in account summary
        dal.clearUserConversations(ledgerUser.id);
        assert.strictEqual(dal.getConversationsByUser(ledgerUser.id).length, 0);

        const laSummary = dal.summariseAccountUsage(ledgerUser.id, { timeZone: 'America/Los_Angeles' });
        assert.strictEqual(laSummary.total.calls, 4, 'all 4 calls survive chat deletion and exclude otherUser');
        assert.strictEqual(laSummary.byProvider.length, 3);
        assert.deepStrictEqual(
          laSummary.byActivity.map((a) => [a.activity, a.calls]),
          [['chats', 1], ['background', 2], ['tools', 1]]
        );
        assert.deepStrictEqual(laSummary.byDay.map((d) => d.date), ['2026-12-19', '2026-12-20']);
        assert.strictEqual(laSummary.byDay[0].calls, 2, '05:30Z lands on Dec 19 in Los Angeles');
        assert.strictEqual(laSummary.byDay[1].calls, 2);

        const seoulSummary = dal.summariseAccountUsage(ledgerUser.id, { timeZone: 'Asia/Seoul' });
        assert.deepStrictEqual(seoulSummary.byDay.map((d) => d.date), ['2026-12-20']);
        assert.strictEqual(seoulSummary.byDay[0].calls, 4, 'both timestamps land on Dec 20 in Seoul (UTC+9)');

        // Half-open [fromMs, toMs) window excludes rows < fromMs and >= toMs
        const windowSummary = dal.summariseAccountUsage(ledgerUser.id, {
          fromMs: tsLater,
          toMs: tsLater + 1000,
        });
        assert.strictEqual(windowSummary.total.calls, 1);
        assert.strictEqual(windowSummary.byKind[0].kind, 'persona_card');
      });

      await check('GET /api/usage enforces auth scoping, filters, and parameter validation, and resetUserAccount wipes ledger', async () => {
        const express = require('express');
        const cookieParser = require('cookie-parser');
        const http = require('node:http');
        const usageRoutes = require('../routes/usage');
        const { errorHandler } = require('../middleware/errorHandler');
        const { generateToken } = require('../middleware/authenticate');

        const app = express();
        app.use(cookieParser());
        app.use('/api/usage', usageRoutes);
        app.use(errorHandler);

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        const token = generateToken({ userId: ledgerUser.id, email: ledgerUser.email, displayName: 'Ledger' });

        const getJson = (path, authCookie = true) => new Promise((resolve, reject) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'GET',
            headers: authCookie ? { Cookie: `token=${token}` } : {},
          }, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
              try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
              catch (e) { reject(e); }
            });
          });
          req.on('error', reject);
          req.end();
        });

        try {
          const unauth = await getJson('/api/usage', false);
          assert.strictEqual(unauth.status, 401);

          const okAll = await getJson('/api/usage?tz=America%2FLos_Angeles');
          assert.strictEqual(okAll.status, 200);
          assert.strictEqual(okAll.body.total.calls, 4);

          const okOpenai = await getJson('/api/usage?provider=openai');
          assert.strictEqual(okOpenai.status, 200);
          assert.strictEqual(okOpenai.body.total.calls, 1);
          assert.strictEqual(okOpenai.body.total.byModel[0].imagesGenerated, 1);
          assert.strictEqual(okOpenai.body.total.byModel[0].imageOutputTokens, 4160);

          const badTz = await getJson('/api/usage?tz=Mars%2FOlympus_Mons');
          assert.strictEqual(badTz.status, 400);

          const badRange = await getJson('/api/usage?from=2000&to=1000');
          assert.strictEqual(badRange.status, 400);

          const badTs = await getJson('/api/usage?from=notanumber');
          assert.strictEqual(badTs.status, 400);
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }

        // Factory reset MUST wipe the account's usage ledger clean
        dal.resetUserAccount(ledgerUser.id, { keepApiKeys: true });
        assert.strictEqual(dal.summariseAccountUsage(ledgerUser.id).total.calls, 0);
      });
    } finally {
      try { db.prepare('DELETE FROM users WHERE id = ?').run(ledgerUser.id); } catch { /* noop */ }
      try { db.prepare('DELETE FROM users WHERE id = ?').run(otherUser.id); } catch { /* noop */ }
    }

    console.log('');
    if (failures > 0) {
      console.error(`${failures} usage test(s) FAILED`);
      process.exitCode = 1;
    } else {
      console.log('='.repeat(60));
      console.log('All usage measurement tests passed!');
      console.log('='.repeat(60));
    }
  } finally {
    if (userId) {
      try { db.prepare('DELETE FROM users WHERE id = ?').run(userId); } catch { /* noop */ }
    }
    closeDb();
  }
})();
