/**
 * Live tool-run progress summarization tests (UIP-10).
 *
 * Run with: node tests/tool-progress.test.js
 */

import assert from 'node:assert/strict';
import { describeToolStep, summarizeToolRun } from '../js/chat/tool-progress.js';

let passed = 0;
function check(name, fn) {
    fn();
    console.log(`   ✓ ${name}`);
    passed++;
}

console.log('Tool progress (UIP-10)');

check('single completed file read summarizes directly with verb and filename', () => {
    const res = summarizeToolRun([{ type: 'tool_event', tool: 'read_file', filename: 'notes.md', ok: true }]);
    assert.equal(res.mode, 'single');
    assert.equal(res.step.doneVerb, 'Read');
    assert.equal(res.step.target, 'notes.md');
    assert.equal(res.step.category, 'files');
    assert.equal(res.failedCount, 0);
});

check('single web_search quotes query and surfaces source count', () => {
    const step = describeToolStep({ tool: 'web_search', query: 'Kyoto foliage 2026', resultCount: 4, ok: true });
    assert.equal(step.category, 'search');
    assert.equal(step.activeVerb, 'Searching');
    assert.equal(step.doneVerb, 'Searched');
    assert.equal(step.target, '"Kyoto foliage 2026"');
    assert.equal(step.meta, '4 sources');
});

check('running web_search without query does not duplicate "the web"', () => {
    const res = summarizeToolRun([{ tool: 'web_search', status: 'running' }]);
    assert.equal(res.mode, 'running');
    assert.equal(res.activeStep.activeVerb, 'Searching');
    assert.equal(res.activeStep.target, 'the web');
    assert.equal(`${res.activeStep.activeVerb} ${res.activeStep.target}`, 'Searching the web');
});

check('running step switches summary into live running mode with step index', () => {
    const res = summarizeToolRun([
        { tool: 'read_file', filename: 'a.md', ok: true, status: 'done' },
        { tool: 'edit_file', filename: 'b.md', status: 'running' },
    ]);
    assert.equal(res.mode, 'running');
    assert.equal(res.activeIndex, 1);
    assert.equal(res.total, 2);
    assert.equal(res.activeStep.activeVerb, 'Editing');
    assert.equal(res.activeStep.target, 'b.md');
    assert.equal(res.activeStep.meta, 'running…');
});

check('long multi-category chains collapse into compact category counts', () => {
    const res = summarizeToolRun([
        { tool: 'web_search', query: 'q1', ok: true },
        { tool: 'web_search', query: 'q2', ok: true },
        { tool: 'list_files', ok: true },
        { tool: 'read_file', filename: 'a.md', ok: true },
        { tool: 'edit_file', filename: 'b.md', ok: true },
        { tool: 'write_scratchpad', ok: true },
        { type: 'created_file', tool: 'create_file', fileName: 'out.md', sizeBytes: 2048 },
    ]);
    assert.equal(res.mode, 'categories');
    assert.deepEqual(res.chips, [
        { category: 'search', label: '2 searches' },
        { category: 'files', label: '4 file actions' },
        { category: 'scratchpad', label: 'Scratchpad' },
    ]);
    assert.equal(res.failedCount, 0);
});

check('failures are counted and marked cleanly', () => {
    const res = summarizeToolRun([
        { tool: 'read_file', filename: 'missing.csv', ok: false },
        { tool: 'list_files', ok: true },
    ]);
    assert.equal(res.mode, 'categories');
    assert.equal(res.failedCount, 1);
    assert.equal(describeToolStep({ tool: 'read_file', filename: 'missing.csv', ok: false }).meta, 'failed');
});

check('move_file includes destination arrow and created_file reports size', () => {
    const moved = describeToolStep({ type: 'created_file', tool: 'move_file', fileName: 'draft.md', destination: 'project', sizeBytes: 1536 });
    assert.equal(moved.doneVerb, 'Moved');
    assert.equal(moved.target, 'draft.md → project');
    assert.equal(moved.meta, '1.5 KB');
});

check('generate_image reports image category, verb, and size meta (MM-05)', () => {
    const step = describeToolStep({ tool: 'generate_image', filename: 'teacup.png', sizeBytes: 204800, ok: true });
    assert.equal(step.category, 'image');
    assert.equal(step.activeVerb, 'Generating');
    assert.equal(step.doneVerb, 'Generated');
    assert.equal(step.target, 'teacup.png');
    assert.equal(step.meta, '200 KB');
});

check('fetch_url formats page host/path, fetch chip, and running/done verbs (WS-06a)', () => {
    const running = describeToolStep({ tool: 'fetch_url', pageUrl: 'https://www.example.com/docs/getting-started', status: 'running' });
    assert.equal(running.category, 'fetch');
    assert.equal(running.activeVerb, 'Fetching');
    assert.equal(running.doneVerb, 'Fetched');
    assert.equal(running.target, 'example.com/docs/getting-started');
    assert.equal(running.mono, false);
    assert.equal(running.meta, 'running…');

    const done = describeToolStep({ tool: 'fetch_url', pageUrl: 'https://example.com/docs', sizeBytes: 4096, ok: true });
    assert.equal(done.meta, '4 KB');

    const multi = summarizeToolRun([
        { tool: 'web_search', query: 'solier docs', ok: true, resultCount: 3 },
        { tool: 'fetch_url', pageUrl: 'https://example.com/docs', ok: true, sizeBytes: 4096 },
    ]);
    assert.equal(multi.mode, 'categories');
    assert.deepEqual(multi.chips, [
        { category: 'search', label: '1 search' },
        { category: 'fetch', label: '1 page' },
    ]);
});

console.log(`\nAll ${passed} tool progress tests passed!\n`);
