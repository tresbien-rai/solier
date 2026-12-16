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
      _base: 'ko',
      ko: { name: ' 솔리 ', fullName: ' 미야가와 사츠키 ', roleLabel: ' 동반자 ', tagline: '   ' },
      ja: { name: 'ソリ' },
      xx: { name: 'Ignored' },
      fr: { name: 123, roleLabel: '' },
    }),
    {
      _base: 'ko',
      ko: { name: '솔리', fullName: '미야가와 사츠키', roleLabel: '동반자' },
      ja: { name: 'ソリ' },
    }
  );
  assert.deepStrictEqual(normalizeLocalizedMeta({ _base: 'xx', ja: { name: 'ソリ' } }), {
    ja: { name: 'ソリ' },
  });
});

check('validateLocalizedMeta enforces supported locales, types, and field lengths', () => {
  assert.deepStrictEqual(validateLocalizedMeta(undefined), {});
  assert.deepStrictEqual(
    validateLocalizedMeta({
      _base: 'ko',
      ko: { name: ' 솔리 ', fullName: ' 미야가와 사츠키 ', tagline: '  창가의 의자  ' },
      fr: { name: '' },
    }),
    { _base: 'ko', ko: { name: '솔리', fullName: '미야가와 사츠키', tagline: '창가의 의자' } }
  );
  assert.throws(() => validateLocalizedMeta(['bad']), /object/i);
  assert.throws(() => validateLocalizedMeta({ _base: 'xx' }), /Unsupported _base locale/);
  assert.throws(() => validateLocalizedMeta({ xx: { name: 'Nope' } }), /Unsupported locale/);
  assert.throws(() => validateLocalizedMeta({ ko: { name: 42 } }), /must be a string/);
  assert.throws(() => validateLocalizedMeta({ ko: { name: 'a'.repeat(61) } }), /60 characters/);
  assert.throws(() => validateLocalizedMeta({ ko: { fullName: 'a'.repeat(81) } }), /80 characters/);
  assert.throws(() => validateLocalizedMeta({ ko: { roleLabel: 'a'.repeat(25) } }), /24 characters/);
  assert.throws(() => validateLocalizedMeta({ ko: { tagline: 'a'.repeat(81) } }), /80 characters/);
});

check('normalizeLocalizedNames and validateLocalizedNames behave symmetrically', () => {
  assert.deepStrictEqual(
    normalizeLocalizedNames({ _base: 'ko', ko: ' 민수 ', en: '', unknown: 'X', ja: 99 }),
    { _base: 'ko', ko: '민수' }
  );
  assert.deepStrictEqual(
    validateLocalizedNames({ _base: 'ko', ko: ' 민수 ', ja: ' ミンス ' }),
    { _base: 'ko', ko: '민수', ja: 'ミンス' }
  );
  assert.throws(() => validateLocalizedNames('bad'), /object/i);
  assert.throws(() => validateLocalizedNames({ _base: 'tlh' }), /Unsupported _base locale/);
  assert.throws(() => validateLocalizedNames({ tlh: 'Qapla' }), /Unsupported locale/);
  assert.throws(() => validateLocalizedNames({ ko: 'a'.repeat(61) }), /60 characters/);
});

check('formatNameWithAliases emits deterministic deduplicated alias parenthetical', () => {
  assert.strictEqual(formatNameWithAliases('Soli', {}), 'Soli');
  assert.strictEqual(
    formatNameWithAliases('Soli', {
      _base: 'en',
      'zh-Hans': { name: '索莉' },
      'zh-Hant': { name: '索莉' }, // duplicate of zh-Hans -> deduplicated
      en: { name: 'soli' },       // case-insensitive match of canonical -> skipped
      ja: { name: 'ソリ' },
      ko: { name: '솔리' },
    }),
    'Soli (솔리, ソリ, 索莉)'
  );
  assert.strictEqual(
    formatNameWithAliases('', { ko: '민수', ja: 'ミンス' }),
    '민수, ミンス'
  );
  assert.strictEqual(
    formatNameWithAliases('Miyagawa Satsuki', {
      ja: { fullName: '宮川咲月' },
      ko: { fullName: '미야가와 사츠키' },
    }, 'fullName'),
    'Miyagawa Satsuki (미야가와 사츠키, 宮川咲月)'
  );
});

check('resolveUserName, hasProfileData, and profileTextLength include localizedNames & localizedFullNames', () => {
  const p = normalizeProfile({
    preferredName: '',
    localizedNames: { _base: 'ko', ko: '민수', ja: 'ミンス' },
    localizedFullNames: { _base: 'ko', ko: '김민수' },
    sections: [],
  });
  assert.strictEqual(hasProfileData(p), true);
  assert.strictEqual(hasProfileData(normalizeProfile({ localizedNames: { _base: 'ko' } })), false);
  assert.strictEqual(resolveUserName(p, 'Minsu'), 'Minsu (민수, ミンス)');
  assert.strictEqual(
    resolveUserName({ preferredName: 'Alex', localizedNames: { ko: '알렉스' } }, 'Ignored'),
    'Alex (알렉스)'
  );
  const validated = validateProfile({
    preferredName: 'Alex',
    localizedNames: { _base: 'en', ko: ' 알렉스 ' },
    localizedFullNames: { ko: ' 김알렉스 ' },
    sections: [],
  });
  assert.deepStrictEqual(validated.localizedNames, { _base: 'en', ko: '알렉스' });
  assert.deepStrictEqual(validated.localizedFullNames, { ko: '김알렉스' });
  assert.strictEqual(profileTextLength(validated), 'Alex'.length + '알렉스'.length + '김알렉스'.length);
});

console.log('');
if (failures > 0) {
  console.error(`${failures} localized-names test(s) FAILED`);
  process.exit(1);
}
console.log('='.repeat(60));
console.log('All localized-names tests passed!');
console.log('='.repeat(60));
