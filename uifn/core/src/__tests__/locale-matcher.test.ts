import { describe, expect, it } from 'vitest';
import { createLocaleMatcher } from '../algorithms';

describe('createLocaleMatcher', () => {
  it('matches accented labels by prefix and substring without counting marks as characters', () => {
    const fr = createLocaleMatcher('fr');
    expect(fr.startsWith('Réglages', 'reg')).toBe(true);
    expect(fr.startsWith('Réglages', 'RÉG')).toBe(true);
    expect(fr.startsWith('Reglages', 'rég')).toBe(true);
    expect(fr.includes('Ouvrir les réglages', 'regl')).toBe(true);
    expect(fr.includes('Ouvrir les réglages', 'églag')).toBe(true);
    expect(fr.startsWith('Réglages', 'rex')).toBe(false);

    const en = createLocaleMatcher('en');
    expect(en.startsWith('Caféine', 'cafei')).toBe(true);
    expect(en.includes('Caféine', 'cafei')).toBe(true);
    expect(en.includes('Decaféiné', 'feine')).toBe(true);
    expect(en.startsWith('Café', 'cafe')).toBe(true);
    expect(en.startsWith('Café', 'café')).toBe(true);
    expect(en.includes('Café', 'fé')).toBe(true);
    expect(en.startsWith('Café', 'cafes')).toBe(false);
  });

  it('keeps matching partial input in scripts whose marks or jamo follow a base character', () => {
    // A Devanagari consonant typed before its vowel sign still prefixes the syllable.
    expect(createLocaleMatcher('hi').startsWith('किताब', 'क')).toBe(true);
    expect(createLocaleMatcher('hi').startsWith('किताब', 'कि')).toBe(true);
    expect(createLocaleMatcher('hi').startsWith('कीमत', 'कि')).toBe(false);
    // NFKD splits a Hangul syllable into jamo, so a leading consonant prefixes it.
    expect(createLocaleMatcher('ko').startsWith('한국', 'ㅎ')).toBe(true);
    expect(createLocaleMatcher('ko').startsWith('한국', '하')).toBe(true);
    // Several marks on one consonant: a prefix that stops after the first still matches.
    expect(createLocaleMatcher('hi').startsWith('हिंदी', 'हि')).toBe(true);
    expect(createLocaleMatcher('bn').startsWith('কোথায়', 'কে')).toBe(true);
    expect(createLocaleMatcher('bn').includes('কোথায়', 'কে')).toBe(true);
    expect(createLocaleMatcher('ta').startsWith('கொண்டு', 'கெ')).toBe(true);
    // A query that starts with a mark still finds it inside a word.
    expect(createLocaleMatcher('hi').includes('किताब', '\u093F')).toBe(true);
  });

  it('keeps collator-equal matches whose lengths differ', () => {
    expect(createLocaleMatcher('de').startsWith('Straße', 'strasse')).toBe(true);
    expect(createLocaleMatcher('en').startsWith('2', '02')).toBe(true);
  });

  it('does not let a different accent match a letter the locale treats as distinct', () => {
    expect(createLocaleMatcher('sv').startsWith('Öl', 'ó')).toBe(false);
    expect(createLocaleMatcher('es').startsWith('Ñandú', 'ń')).toBe(false);
    expect(createLocaleMatcher('sv').startsWith('Öl', 'ö')).toBe(true);
  });

  it('treats an empty query as a match and a longer query as a miss', () => {
    const matcher = createLocaleMatcher('en');
    expect(matcher.startsWith('Café', '')).toBe(true);
    expect(matcher.includes('', '')).toBe(true);
    expect(matcher.includes('Ca', 'café')).toBe(false);
    expect(matcher.startsWith('', 'a')).toBe(false);
    expect(matcher.includes('Ca', 'cafe')).toBe(false);
  });
});
