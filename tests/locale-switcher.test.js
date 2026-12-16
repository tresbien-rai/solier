/**
 * 10-Language Switcher & Canonical Fallback Derivation Tests (Slice 2)
 *
 * Run with: node tests/locale-switcher.test.js
 */

import assert from 'node:assert/strict';
import {
    localeShortCode,
    formatClientAliases,
    getPersonaBaseLocale,
    getPersonaCanonicalField,
    getPersonaLocalizedField,
    getPersonaFilledLocales,
    setPersonaLocalizedField,
    getUserBaseLocale,
    getUserCanonicalField,
    getUserLocalizedField,
    getUserFilledLocales,
    setUserLocalizedField,
} from '../js/components/locale-switcher.js';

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

console.log('10-Language Switcher unit tests:');

check('localeShortCode returns compact fixed badge codes', () => {
    assert.equal(localeShortCode('en'), 'EN');
    assert.equal(localeShortCode('zh-Hans'), 'ZH-S');
    assert.equal(localeShortCode('zh-Hant'), 'ZH-T');
    assert.equal(localeShortCode('pt-BR'), 'PT');
});

check('formatClientAliases deduplicates canonical and formats parenthetical aliases', () => {
    assert.equal(formatClientAliases('Soli', {}), 'Soli');
    assert.equal(
        formatClientAliases('Miyagawa Satsuki', {
            en: { name: 'Miyagawa Satsuki' },
            ja: { name: '宮川咲月' },
            ko: { name: '미야가와 사츠키' },
        }, 'name'),
        'Miyagawa Satsuki (미야가와 사츠키, 宮川咲月)',
    );
    assert.equal(
        formatClientAliases('Jordan Taylor', {
            _base: 'en',
            en: 'Jordan Taylor',
            ko: '조던 테일러',
        }),
        'Jordan Taylor (조던 테일러)',
    );
});

check('Persona 10-language derivation seeds _base from first-authored language and preserves legacy canonicals', () => {
    // Legacy persona with canonical English fields and no localizedMeta yet
    const legacy = { name: 'Clara', roleLabel: 'Archivist', tagline: 'Keeper of notes', profile: { fullName: 'Dr. Clara Vance' } };
    assert.equal(getPersonaBaseLocale(legacy), 'en');
    assert.equal(getPersonaLocalizedField(legacy, 'name', 'en'), 'Clara');
    assert.equal(getPersonaLocalizedField(legacy, 'name', 'ja'), '');
    assert.equal(getPersonaLocalizedField(legacy, 'fullName', 'en'), 'Dr. Clara Vance');

    // Adding Japanese translation materializes en and keeps Clara as canonical
    setPersonaLocalizedField(legacy, 'name', 'ja', 'クララ');
    assert.equal(getPersonaCanonicalField(legacy, 'name'), 'Clara');
    assert.equal(getPersonaLocalizedField(legacy, 'name', 'en'), 'Clara');
    assert.equal(getPersonaLocalizedField(legacy, 'name', 'ja'), 'クララ');
    assert.equal(getPersonaFilledLocales(legacy, 'name').length, 2);

    // Fresh persona authored first in Japanese
    const fresh = { name: '', localizedMeta: {}, profile: {} };
    setPersonaLocalizedField(fresh, 'name', 'ja', '宮川咲月');
    assert.equal(getPersonaBaseLocale(fresh), 'ja');
    assert.equal(fresh.name, '宮川咲月');
    setPersonaLocalizedField(fresh, 'fullName', 'ja', '宮川 咲月');
    setPersonaLocalizedField(fresh, 'fullName', 'en', 'Miyagawa Satsuki');
    // Primary (_base = ja) remains canonical fallback, while English is stored in localizedMeta.en
    assert.equal(fresh.profile.fullName, '宮川 咲月');
    assert.equal(getPersonaLocalizedField(fresh, 'fullName', 'en'), 'Miyagawa Satsuki');
});

check('User Profile 10-language derivation handles preferredName and fullName independently', () => {
    const profile = { preferredName: '', localizedNames: {}, localizedFullNames: {}, details: {} };
    setUserLocalizedField(profile, 'preferredName', 'ko', '민수');
    assert.equal(getUserBaseLocale(profile, 'preferredName'), 'ko');
    assert.equal(profile.preferredName, '민수');

    setUserLocalizedField(profile, 'preferredName', 'en', 'Minsu');
    assert.equal(profile.preferredName, '민수');
    assert.equal(getUserFilledLocales(profile, 'preferredName').length, 2);

    // Clearing primary falls back cleanly to English
    setUserLocalizedField(profile, 'preferredName', 'ko', '');
    assert.equal(getUserCanonicalField(profile, 'preferredName'), 'Minsu');

    setUserLocalizedField(profile, 'fullName', 'en', 'Minsu Kim');
    setUserLocalizedField(profile, 'fullName', 'ko', '김민수');
    assert.equal(profile.details.fullName, 'Minsu Kim');
    assert.equal(getUserLocalizedField(profile, 'fullName', 'ko'), '김민수');
});

if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
}
console.log('All locale-switcher checks passed');
