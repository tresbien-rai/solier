/**
 * Expression & Pose Vocabulary Library unit tests (UIP-16).
 *
 * Verifies every entry in `EXPRESSION_LIBRARY` satisfies all five expression-name
 * validators across client and server, never collides with reserved UI slots,
 * has unique IDs and non-empty emojis, and filters cleanly by ID, group, or keyword.
 *
 * Run with: node tests/expression-library.test.js
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
    EXPRESSION_LIBRARY,
    EXPRESSION_LIBRARY_COUNT,
    findLibraryExpression,
    filterExpressionLibrary,
} from '../js/expression-library.js';
import { CONFIG } from '../js/config.js';

const require = createRequire(import.meta.url);
const { RESERVED_EXPRESSIONS, sanitizeExpressionNames } = require('../server/src/prompts/tessera.js');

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

console.log('Expression Vocabulary Library (UIP-16)');

check('1. library contains 60+ unique valid lowercase expression & pose IDs across 7 groups', () => {
    assert.strictEqual(EXPRESSION_LIBRARY.length, 7);
    assert.ok(EXPRESSION_LIBRARY_COUNT >= 60, `expected >= 60 items, got ${EXPRESSION_LIBRARY_COUNT}`);

    const seen = new Set();
    for (const group of EXPRESSION_LIBRARY) {
        assert.ok(group.id && group.name && group.nameKey);
        assert.ok(Array.isArray(group.items) && group.items.length > 0);
        for (const item of group.items) {
            assert.match(item.id, /^[a-z0-9][a-z0-9_-]{0,30}$/, `invalid charset on ${item.id}`);
            assert.ok(!RESERVED_EXPRESSIONS.has(item.id), `reserved id ${item.id} must not appear in library`);
            assert.notStrictEqual(item.id, CONFIG.generatingExpression);
            assert.ok(!seen.has(item.id), `duplicate expression id: ${item.id}`);
            seen.add(item.id);
            assert.ok(typeof item.emoji === 'string' && item.emoji.trim().length > 0, `missing emoji on ${item.id}`);
        }
    }
    assert.strictEqual(seen.size, EXPRESSION_LIBRARY_COUNT);
});

check('2. starter custom-persona emotions and Soli moods all exist in the library, plus poses like sipping-tea', () => {
    for (const name of Object.keys(CONFIG.defaultExpressions)) {
        if (name === CONFIG.generatingExpression) continue;
        assert.ok(findLibraryExpression(name), `default starter mood "${name}" should be in library`);
    }
    assert.strictEqual(findLibraryExpression('sipping-tea')?.item.emoji, '🍵');
    assert.strictEqual(findLibraryExpression('ADJUSTING-GLASSES')?.item.id, 'adjusting-glasses');
    assert.strictEqual(findLibraryExpression('nonexistent-pose'), null);
});

check('3. filterExpressionLibrary matches IDs, keywords, and group labels cleanly', () => {
    const all = filterExpressionLibrary('');
    assert.strictEqual(all.length, 7);

    const tea = filterExpressionLibrary('coffee');
    assert.strictEqual(tea.length, 1);
    assert.ok(tea[0].items.some((i) => i.id === 'sipping-tea'));

    const mugAndSmug = filterExpressionLibrary('mug');
    assert.strictEqual(mugAndSmug.length, 2);

    const posesGroup = filterExpressionLibrary('Poses & actions');
    assert.strictEqual(posesGroup.length, 1);
    assert.strictEqual(posesGroup[0].id, 'poses');

    const none = filterExpressionLibrary('zzzz-no-such-mood');
    assert.strictEqual(none.length, 0);
});

check('4. server sanitizeExpressionNames accepts up to 48 expressions without truncating at 24', () => {
    const sample36 = EXPRESSION_LIBRARY.flatMap((g) => g.items.map((i) => i.id)).slice(0, 36);
    const sanitized = sanitizeExpressionNames(sample36);
    assert.strictEqual(sanitized.length, 36);
});

if (failures > 0) {
    console.error(`${failures} check(s) FAILED`);
    process.exit(1);
}
console.log('All expression library tests passed!');
