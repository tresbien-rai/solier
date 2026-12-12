/**
 * Unit tests for client-side text filename resolution & extension allow-list (CF-03).
 * Also verifies parity with server/src/config.js acceptedExtensions (minus .pdf).
 *
 * Run with: node tests/file-names.test.js
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
    TEXT_FILE_EXTENSIONS,
    extractExtension,
    resolveNewTextFilename,
} from '../js/util/file-names.js';

const require = createRequire(import.meta.url);
const serverConfig = require('../server/src/config.js');

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log(`  ✓ ${label}`);
    } catch (err) {
        console.error(`  ✗ ${label}\n    ${err.message}`);
        failures++;
    }
}

console.log('File names unit tests (CF-03)');

check('matches server config acceptedExtensions (excluding .pdf)', () => {
    const serverTextExts = new Set(
        serverConfig.projectFiles.acceptedExtensions.filter((ext) => ext !== '.pdf')
    );
    const missingInClient = [...serverTextExts].filter((e) => !TEXT_FILE_EXTENSIONS.has(e));
    const extraInClient = [...TEXT_FILE_EXTENSIONS].filter((e) => !serverTextExts.has(e));
    assert.deepEqual(missingInClient, [], `Missing in client: ${missingInClient.join(', ')}`);
    assert.deepEqual(extraInClient, [], `Extra in client: ${extraInClient.join(', ')}`);
});

check('defaults bare filenames to .txt', () => {
    const res = resolveNewTextFilename('outline');
    assert.equal(res.ok, true);
    assert.equal(res.resolved, 'outline.txt');
    assert.equal(res.ext, '.txt');
    assert.equal(res.appendedDefault, true);
});

check('preserves explicit allowed extensions without appending .txt', () => {
    const res = resolveNewTextFilename('chapter-1.md');
    assert.equal(res.ok, true);
    assert.equal(res.resolved, 'chapter-1.md');
    assert.equal(res.ext, '.md');
    assert.equal(res.appendedDefault, false);
});

check('handles non-ASCII filenames cleanly', () => {
    const res = resolveNewTextFilename('메모');
    assert.equal(res.ok, true);
    assert.equal(res.resolved, '메모.txt');
    assert.equal(res.appendedDefault, true);
});

check('rejects unsupported extensions like .pdf and .exe', () => {
    const pdf = resolveNewTextFilename('report.pdf');
    assert.equal(pdf.ok, false);
    assert.match(pdf.reason, /\.pdf/);

    const exe = resolveNewTextFilename('run.exe');
    assert.equal(exe.ok, false);
    assert.match(exe.reason, /\.exe/);
});

check('rejects path separators, traversal, trailing dot, and leading-dot-only names', () => {
    assert.equal(resolveNewTextFilename('dir/file.txt').ok, false);
    assert.equal(resolveNewTextFilename('a\\b.txt').ok, false);
    assert.equal(resolveNewTextFilename('../secret.txt').ok, false);
    assert.equal(resolveNewTextFilename('draft.').ok, false);
    assert.equal(resolveNewTextFilename('.env').ok, false);
    assert.equal(extractExtension('.env'), '');
});

check('rejects case-insensitive duplicates against existingNames (both explicit and defaulted)', () => {
    const dupExplicit = resolveNewTextFilename('NOTES.MD', { existingNames: ['notes.md'] });
    assert.equal(dupExplicit.ok, false);
    assert.match(dupExplicit.reason, /already exists/i);

    const dupDefaulted = resolveNewTextFilename('Outline', { existingNames: ['outline.txt'] });
    assert.equal(dupDefaulted.ok, false);
    assert.match(dupDefaulted.reason, /already exists/i);
});

check('handles empty input without showing an error', () => {
    const res = resolveNewTextFilename('   ');
    assert.equal(res.ok, false);
    assert.equal(res.empty, true);
    assert.equal(res.appendedDefault, true);
    assert.equal(res.reason, '');
});

if (failures > 0) {
    console.error(`\n${failures} test(s) failed`);
    process.exit(1);
}
console.log('\nAll file-names tests passed!');
