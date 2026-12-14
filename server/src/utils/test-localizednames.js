/**
 * Unit tests for multilingual persona & user localized names (localizedNames.js)
 * and their prompt/profile integration.
 *
 * Run: node src/utils/test-localizednames.js
 */

const assert = require('node:assert');
const {
  normalizeLocalizedMeta,
  validateLocalizedMeta,
  normalizeLocalizedNames,
  validateLocalizedNames,
  formatNameWithAliases,
} = require('./localizedNames');
const { resolveUserName, hasProfileData } = require('../prompts/profile');
const { normalizeProfile, validateProfile, profileTextLength } = require('./userProfile');

let failures = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${label}`);
    console.error(`     ${err.message}`);
  }
}

console.log('='.repeat(60));
console.log('Localized Names Test');
console.log('='.repeat(60));

check('normalizeLocalizedMeta tolerates garbage and strips empty/unknown entries', () => {
  assert.deepStrictEqual(normalizeLocalizedMeta(null), {});
  assert.deepStrictEqual(normalizeLocalizedMeta(['ko']), {});
  assert.deepStrictEqual(
    normalizeLocalizedMeta({
      ko: { name: ' 솔리 ', roleLabel: ' 동반자 ', tagline: '   ' },
      ja: { name: 'ソリ' },
      xx: { name: 'Ignored' },
      fr: { name: 123, roleLabel: '' },
    }),
    {
      ko: { name: '솔리', roleLabel: '동반자' },
      ja: { name: 'ソリ' },
    }
  );
});

check('validateLocalizedMeta enforces supported locales, types, and field lengths', () => {
  assert.deepStrictEqual(validateLocalizedMeta(undefined), {});
  assert.deepStrictEqual(
    validateLocalizedMeta({
      ko: { name: ' 솔리 ', tagline: '  창가의 의자  ' },
      fr: { name: '' },
    }),
    { ko: { name: '솔리', tagline: '창가의 의자' } }
  );
  assert.throws(() => validateLocalizedMeta(['bad']), /object/i);
  assert.throws(() => validateLocalizedMeta({ xx: { name: 'Nope' } }), /Unsupported locale/);
  assert.throws(() => validateLocalizedMeta({ ko: { name: 42 } }), /must be a string/);
  assert.throws(() => validateLocalizedMeta({ ko: { name: 'a'.repeat(61) } }), /60 characters/);
  assert.throws(() => validateLocalizedMeta({ ko: { roleLabel: 'a'.repeat(25) } }), /24 characters/);
  assert.throws(() => validateLocalizedMeta({ ko: { tagline: 'a'.repeat(81) } }), /80 characters/);
});

check('normalizeLocalizedNames and validateLocalizedNames behave symmetrically', () => {
  assert.deepStrictEqual(
    normalizeLocalizedNames({ ko: ' 민수 ', en: '', unknown: 'X', ja: 99 }),
    { ko: '민수' }
  );
  assert.deepStrictEqual(
    validateLocalizedNames({ ko: ' 민수 ', ja: ' ミンス ' }),
    { ko: '민수', ja: 'ミンス' }
  );
  assert.throws(() => validateLocalizedNames('bad'), /object/i);
  assert.throws(() => validateLocalizedNames({ tlh: 'Qapla' }), /Unsupported locale/);
  assert.throws(() => validateLocalizedNames({ ko: 'a'.repeat(61) }), /60 characters/);
});

check('formatNameWithAliases emits deterministic deduplicated alias parenthetical', () => {
  assert.strictEqual(formatNameWithAliases('Soli', {}), 'Soli');
  assert.strictEqual(
    formatNameWithAliases('Soli', {
      'zh-Hans': { name: '索莉' },
      'zh-Hant': { name: '索莉' }, // duplicate of zh-Hans -> deduplicated
      en: { name: 'soli' },       // case-insensitive match of canonical -> skipped
      ja: { name: 'ソリ' },
      ko: { name: '솔리' },
    }),
    'Soli (also known as 솔리 / ソリ / 索莉)'
  );
  assert.strictEqual(
    formatNameWithAliases('', { ko: '민수', ja: 'ミンス' }),
    '민수 / ミンス'
  );
});

check('resolveUserName, hasProfileData, and profileTextLength include localizedNames', () => {
  const p = normalizeProfile({
    preferredName: '',
    localizedNames: { ko: '민수', ja: 'ミンス' },
    sections: [],
  });
  assert.strictEqual(hasProfileData(p), true);
  assert.strictEqual(resolveUserName(p, 'Minsu'), 'Minsu (also known as 민수 / ミンス)');
  assert.strictEqual(
    resolveUserName({ preferredName: 'Alex', localizedNames: { ko: '알렉스' } }, 'Ignored'),
    'Alex (also known as 알렉스)'
  );
  const validated = validateProfile({
    preferredName: 'Alex',
    localizedNames: { ko: ' 알렉스 ' },
    sections: [],
  });
  assert.deepStrictEqual(validated.localizedNames, { ko: '알렉스' });
  assert.strictEqual(profileTextLength(validated), 'Alex'.length + '알렉스'.length);
});

console.log('');
if (failures > 0) {
  console.error(`${failures} localized-names test(s) FAILED`);
  process.exit(1);
}
console.log('='.repeat(60));
console.log('All localized-names tests passed!');
console.log('='.repeat(60));
