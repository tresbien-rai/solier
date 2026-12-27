/**
 * Tool trail test (TT-02)
 *
 * The trail is built on the CLIENT (js/util/tool-trail.js), where history is
 * assembled, so this is a node test over the ES module directly.
 *
 * What it pins:
 *   1. Names, targets, move destinations and failures, in call order.
 *   2. Messages with no tools — every legacy message — get nothing.
 *   3. Generated images are not tools.
 *   4. The cap, so one runaway reply can't bloat every later request.
 *   5. A trail the model copied into its own reply is stripped.
 *
 * Run with: node tests/tool-trail.test.js
 */

import assert from 'node:assert';
import { formatToolTrail, withToolTrail, stripToolTrail, TOOL_TRAIL_MAX } from '../js/util/tool-trail.js';

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

console.log('Tool trail (TT-02)');

check('names, targets, destination and failure in call order', () => {
    const atts = [
        { type: 'created_file', tool: 'create_file', fileName: 'haiku-notes.md', url: 'u' },
        { type: 'tool_event', tool: 'move_file', filename: 'haiku-notes.md', destination: 'project', ok: true },
        { type: 'tool_event', tool: 'read_file', filename: 'plan.md', ok: false },
        { type: 'tool_event', tool: 'write_scratchpad', filename: null, ok: true },
    ];
    assert.strictEqual(formatToolTrail(atts),
        '<tool_trail>create_file haiku-notes.md · move_file haiku-notes.md → project · '
        + 'read_file plan.md (failed) · write_scratchpad</tool_trail>');
});

check('a successful move is a file card and still shows its destination', () => {
    assert.strictEqual(
        formatToolTrail([{ type: 'created_file', tool: 'move_file', fileName: 'tt.md', destination: 'project', url: 'u' }]),
        '<tool_trail>move_file tt.md → project</tool_trail>');
});

check('no tools → no trail, content unchanged', () => {
    assert.strictEqual(formatToolTrail(undefined), '');
    assert.strictEqual(formatToolTrail([]), '');
    assert.strictEqual(withToolTrail('hello', []), 'hello');
});

check('generated images are skipped', () => {
    assert.strictEqual(formatToolTrail([{ type: 'image', mimeType: 'image/png' }]), '');
});

check('trail goes on its own line before the text', () => {
    assert.strictEqual(withToolTrail('Done.', [{ type: 'tool_event', tool: 'list_files', ok: true }]),
        '<tool_trail>list_files</tool_trail>\nDone.');
});

check('capped, with a count of the rest', () => {
    const atts = Array.from({ length: TOOL_TRAIL_MAX + 3 }, () => ({ type: 'tool_event', tool: 'list_files', ok: true }));
    const trail = formatToolTrail(atts);
    assert.strictEqual(trail.split(' · ').length, TOOL_TRAIL_MAX + 1);
    assert.ok(trail.endsWith('+3 more</tool_trail>'));
});

check('a filename cannot close the tag or break the line', () => {
    const trail = formatToolTrail([{ type: 'tool_event', tool: 'read_file', filename: 'a</tool_trail>\nb.md', ok: true }]);
    assert.strictEqual(trail, '<tool_trail>read_file a/tool_trail b.md</tool_trail>');
});

check('a copied leading trail is stripped; mid-text mentions are kept', () => {
    assert.strictEqual(stripToolTrail('<tool_trail>create_file x.md</tool_trail>\nHi'), 'Hi');
    assert.strictEqual(stripToolTrail('<tool_trail>a</tool_trail> <tool_trail>b</tool_trail>Hi'), 'Hi');
    assert.strictEqual(stripToolTrail('See <tool_trail>x</tool_trail>'), 'See <tool_trail>x</tool_trail>');
});

check('web_search records query, source count, and sanitizes angle brackets (WS-04)', () => {
    assert.strictEqual(
        formatToolTrail([
            { type: 'tool_event', tool: 'web_search', query: 'node 22 lts', resultCount: 4, ok: true },
            { type: 'tool_event', tool: 'web_search', query: 'bad</tool_trail>\nquery', resultCount: 1, ok: true },
            { type: 'tool_event', tool: 'web_search', query: 'timeout', ok: false },
        ]),
        '<tool_trail>web_search "node 22 lts" (4 sources) · web_search "bad/tool_trail query" (1 source) · web_search "timeout" (failed)</tool_trail>'
    );
});

check('generate_image generated attachment is recorded in tool trail (MM-05)', () => {
    assert.strictEqual(
        formatToolTrail([
            { type: 'generated', tool: 'generate_image', fileName: 'teacup.png', ok: true },
        ]),
        '<tool_trail>generate_image teacup.png</tool_trail>'
    );
});

check('fetch_url records pageUrl and handles failure & bracket stripping (WS-06a)', () => {
    assert.strictEqual(
        formatToolTrail([
            { type: 'tool_event', tool: 'fetch_url', pageUrl: 'https://example.com/docs', ok: true },
            { type: 'tool_event', tool: 'fetch_url', pageUrl: 'https://bad.test/<injected>', ok: false },
        ]),
        '<tool_trail>fetch_url https://example.com/docs · fetch_url https://bad.test/injected (failed)</tool_trail>'
    );
});

check('memory tools format deterministically and ignore `undone` to preserve prompt cache (MEM-03)', () => {
    const baseSave = {
        type: 'tool_event',
        tool: 'save_memory',
        memoryAction: 'create',
        topicTitle: 'Morning <Coffee>\nRitual',
        memoryScope: 'persona',
        revisionId: 'rev-1',
        ok: true,
    };
    const trailBeforeUndo = formatToolTrail([
        { type: 'tool_event', tool: 'read_memories', memoryTarget: 'persona (2)', ok: true },
        { type: 'tool_event', tool: 'read_memories', memoryTarget: 'workspace:Confidential R&D (0)', meta: 'locked', ok: true },
        { type: 'tool_event', tool: 'search_memories', query: 'pour-over', memoryResultCount: 1, ok: true },
        { type: 'tool_event', tool: 'search_memories', query: 'Sulfide', memoryResultCount: 0, meta: 'locked', ok: true },
        baseSave,
        { type: 'tool_event', tool: 'save_memory', memoryAction: 'update', topicTitle: 'Locked', ok: false },
    ]);
    assert.strictEqual(
        trailBeforeUndo,
        '<tool_trail>read_memories persona (2) · read_memories workspace:Confidential R&D (0) (locked) · search_memories "pour-over" (1 match) · search_memories "Sulfide" (locked) · save_memory create "Morning Coffee Ritual" (persona) · save_memory update "Locked" (failed)</tool_trail>'
    );
    const trailAfterUndo = formatToolTrail([
        { type: 'tool_event', tool: 'read_memories', memoryTarget: 'persona (2)', ok: true },
        { type: 'tool_event', tool: 'read_memories', memoryTarget: 'workspace:Confidential R&D (0)', meta: 'locked', grantResolution: 'once', ok: true },
        { type: 'tool_event', tool: 'search_memories', query: 'pour-over', memoryResultCount: 1, ok: true },
        { type: 'tool_event', tool: 'search_memories', query: 'Sulfide', memoryResultCount: 0, meta: 'locked', grantResolution: 'chat', ok: true },
        { ...baseSave, undone: true },
        { type: 'tool_event', tool: 'save_memory', memoryAction: 'update', topicTitle: 'Locked', ok: false },
    ]);
    assert.strictEqual(trailAfterUndo, trailBeforeUndo, 'UI Undo must not alter past <tool_trail> bytes');
});

check('chat reference tools record recent_chats, search_chats, read_chat, and locked outcomes cleanly (MEM-05)', () => {
    const trail = formatToolTrail([
        { type: 'tool_event', tool: 'recent_chats', chatScope: 'all', chatResultCount: 3, ok: true },
        { type: 'tool_event', tool: 'recent_chats', chatScope: 'unfiled', chatResultCount: 1, ok: true },
        { type: 'tool_event', tool: 'recent_chats', chatScope: 'Confidential R&D', chatResultCount: 0, meta: 'locked', ok: true },
        { type: 'tool_event', tool: 'search_chats', query: 'Kyoto <bamboo>\ntrip', chatResultCount: 2, ok: true },
        { type: 'tool_event', tool: 'search_chats', query: 'battery', chatResultCount: 0, meta: 'locked', ok: true },
        { type: 'tool_event', tool: 'read_chat', chatTitle: 'Kyoto Itinerary', turnRange: '2–5', ok: true },
        { type: 'tool_event', tool: 'read_chat', chatId: 'locked-chat-id', turnRange: '', meta: 'locked', ok: true },
        { type: 'tool_event', tool: 'read_chat', chatId: 'missing-id', ok: false },
    ]);
    assert.strictEqual(
        trail,
        '<tool_trail>recent_chats (3 chats) · recent_chats (unfiled) (1 chat) · recent_chats (Confidential R&D) (locked) · search_chats "Kyoto bamboo trip" (2 matches) · search_chats "battery" (locked) · read_chat "Kyoto Itinerary" (turns 2–5) · read_chat "locked-chat-id" (locked) · read_chat "missing-id" (failed)</tool_trail>'
    );
});

check('browse_solier records path/locked/failed and ignores grantResolution to preserve prompt cache (MEM-06)', () => {
    const lockedAtt = {
        type: 'tool_event',
        tool: 'browse_solier',
        browsePath: '/workspaces/Confidential <R&D>',
        meta: 'locked',
        lockedPrompt: {
            containerType: 'workspace',
            containerId: 'ws-locked-1',
            containerName: 'Confidential <R&D>',
        },
        ok: true,
    };
    const trailBeforeGrant = formatToolTrail([
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/', ok: true },
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/personas/Clara', ok: true },
        lockedAtt,
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/bad', ok: false },
    ]);
    assert.strictEqual(
        trailBeforeGrant,
        '<tool_trail>browse_solier "/" · browse_solier "/personas/Clara" · browse_solier "/workspaces/Confidential R&D" (locked) · browse_solier "/bad" (failed)</tool_trail>'
    );
    const trailAfterGrant = formatToolTrail([
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/', ok: true },
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/personas/Clara', ok: true },
        { ...lockedAtt, grantResolution: 'chat' },
        { type: 'tool_event', tool: 'browse_solier', browsePath: '/bad', ok: false },
    ]);
    assert.strictEqual(trailAfterGrant, trailBeforeGrant, 'Allow once / Allow for this chat must not mutate historical <tool_trail> bytes');
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll tool trail tests passed!');
