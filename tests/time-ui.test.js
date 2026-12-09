/**
 * Client Time Awareness & Timestamp UI Test (TL-01 / TL-02)
 *
 * Covers `js/util/time.js` and the assistant timestamp-echo strip guard wired
 * through `js/util/expression-tags.js`.
 *
 * Run with: node tests/time-ui.test.js
 */

import assert from 'node:assert/strict';
import { stripLeadingTimestamp, formatMessageTimeDisplay } from '../js/util/time.js';
import { stripExpressionTag, filterStreamingExpressionTags } from '../js/util/expression-tags.js';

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

console.log('Time Awareness UI helpers (TL-01 / TL-02)');

check('stripLeadingTimestamp removes echoed leading stamps and preserves mid-text', () => {
    assert.equal(stripLeadingTimestamp('[Wed 2026-12-09 14:38 PST]\nHello!'), 'Hello!');
    assert.equal(stripLeadingTimestamp('[Wed 2026-12-09 14:38 GMT-8] [Thu 2026-12-10 07:38 JST] Hi'), 'Hi');
    assert.equal(stripLeadingTimestamp('Meeting at [Wed 2026-12-09 14:38 PST] works.'), 'Meeting at [Wed 2026-12-09 14:38 PST] works.');
});

check('stripExpressionTag and streaming filter strip echoed timestamp + expression + tool_trail together', () => {
    const raw = '[expression: happy]\n<tool_trail>web_search "weather"</tool_trail>\n[Wed 2026-12-09 14:38 PST]\nLooks sunny!';
    assert.equal(stripExpressionTag(raw), 'Looks sunny!');
    const streamed = filterStreamingExpressionTags(raw);
    assert.equal(streamed.expression, 'happy');
    assert.equal(streamed.display, 'Looks sunny!');
});

check('formatMessageTimeDisplay formats same-day, same-year, and prior-year labels cleanly', () => {
    const now = Date.UTC(2026, 11, 9, 23, 0, 0);      // Dec 9, 2026 15:00 PST
    const sameDay = Date.UTC(2026, 11, 9, 22, 38, 0); // Dec 9, 2026 14:38 PST
    const earlierYear = Date.UTC(2026, 9, 4, 18, 15, 0);
    const prevYear = Date.UTC(2025, 11, 9, 22, 38, 0);

    const d1 = formatMessageTimeDisplay(sameDay, { nowMs: now, viewerTimeZone: 'America/Vancouver', locale: 'en-US' });
    assert.ok(d1 && d1.label.includes('2:38'));
    assert.ok(!d1.label.includes('Dec'), 'same-day label omits month/day');
    assert.ok(d1.full.includes('Dec 9, 2026'));
    assert.equal(d1.iso, new Date(sameDay).toISOString());

    const d2 = formatMessageTimeDisplay(earlierYear, { nowMs: now, viewerTimeZone: 'America/Vancouver', locale: 'en-US' });
    assert.ok(d2.label.includes('Oct'));
    assert.ok(!d2.label.includes('2026'));

    const d3 = formatMessageTimeDisplay(prevYear, { nowMs: now, viewerTimeZone: 'America/Vancouver', locale: 'en-US' });
    assert.ok(d3.label.includes('2025'));
});

check('formatMessageTimeDisplay notes original timezone in hover tooltip when traveling', () => {
    const t = Date.UTC(2026, 11, 9, 22, 38, 0);
    const d = formatMessageTimeDisplay(t, {
        nowMs: t,
        viewerTimeZone: 'America/Vancouver',
        messageTimeZone: 'Asia/Tokyo',
        locale: 'en-US',
    });
    assert.ok(d.full.includes('sent in Asia/Tokyo'));

    const same = formatMessageTimeDisplay(t, {
        nowMs: t,
        viewerTimeZone: 'America/Vancouver',
        messageTimeZone: 'America/Vancouver',
        locale: 'en-US',
    });
    assert.ok(!same.full.includes('sent in'));
});

check('formatMessageTimeDisplay returns null for invalid/missing timestamps', () => {
    assert.equal(formatMessageTimeDisplay(null), null);
    assert.equal(formatMessageTimeDisplay(undefined), null);
    assert.equal(formatMessageTimeDisplay(0), null);
    assert.equal(formatMessageTimeDisplay(NaN), null);
});

if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
}
console.log('\nAll time UI helper tests passed!');
