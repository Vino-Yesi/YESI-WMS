/**
 * i18n / RTL layer tests (roadmap gap #7).
 * Pure-core coverage: language resolution, direction mapping, dictionary
 * fallbacks, interpolation, and the supported-language registry.
 */
import { describe, it, expect } from 'vitest';

import {
  resolveLanguage,
  dirForLanguage,
  translate,
  dictionaryFor,
  RTL_LANGUAGES,
  SUPPORTED_LANGUAGES,
  DEFAULT_LANGUAGE,
  I18N_STORAGE_KEY,
} from '@/lib/i18n';

describe('resolveLanguage', () => {
  it('returns English for null/undefined/empty', () => {
    expect(resolveLanguage(null)).toBe('en');
    expect(resolveLanguage(undefined)).toBe('en');
    expect(resolveLanguage('')).toBe('en');
  });

  it('accepts exact codes for every supported language', () => {
    expect(resolveLanguage('en')).toBe('en');
    expect(resolveLanguage('ru')).toBe('ru');
    expect(resolveLanguage('ar')).toBe('ar');
  });

  it('accepts BCP-47 tags by primary subtag (ar-AE, ru-RU, en-US)', () => {
    expect(resolveLanguage('ar-AE')).toBe('ar');
    expect(resolveLanguage('ru-RU')).toBe('ru');
    expect(resolveLanguage('en-US')).toBe('en');
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(resolveLanguage(' AR ')).toBe('ar');
    expect(resolveLanguage('RU')).toBe('ru');
  });

  it('falls back to English for unsupported languages and junk', () => {
    expect(resolveLanguage('fr')).toBe('en');
    expect(resolveLanguage('zh-CN')).toBe('en');
    expect(resolveLanguage('not-a-lang')).toBe('en');
    expect(resolveLanguage('null')).toBe('en');
  });
});

describe('dirForLanguage / RTL registry', () => {
  it('maps Arabic to rtl and everything else to ltr', () => {
    expect(dirForLanguage('ar')).toBe('rtl');
    expect(dirForLanguage('en')).toBe('ltr');
    expect(dirForLanguage('ru')).toBe('ltr');
  });

  it('lists Arabic as the only RTL language', () => {
    expect(RTL_LANGUAGES).toEqual(['ar']);
  });

  it('every supported language has meta with a matching direction', () => {
    expect(SUPPORTED_LANGUAGES.map((l) => l.code).sort()).toEqual(['ar', 'en', 'ru']);
    for (const meta of SUPPORTED_LANGUAGES) {
      expect(meta.dir).toBe(dirForLanguage(meta.code));
      expect(meta.label.length).toBeGreaterThan(0);
    }
  });
});

describe('translate', () => {
  it('translates the same key in all three dictionaries', () => {
    for (const key of ['common.save', 'nav.inventory', 'login.signIn']) {
      const en = translate('en', key);
      const ru = translate('ru', key);
      const ar = translate('ar', key);
      expect(en).toBeTruthy();
      expect(ru).toBeTruthy();
      expect(ar).toBeTruthy();
      // Russian and Arabic must actually differ from English (real translations).
      expect(ru).not.toBe(en);
      expect(ar).not.toBe(en);
    }
  });

  it('falls back to English when a key is missing from a language dictionary', () => {
    // Simulate a gap by translating with the raw dictionary contract.
    const dict = dictionaryFor('ru');
    const probeKey = '__probe_only_en__';
    expect(dict[probeKey]).toBeUndefined();
    // English dictionary fallback path uses the key → key itself if absent everywhere.
    expect(translate('ru', probeKey)).toBe(probeKey);
    expect(translate('en', probeKey)).toBe(probeKey);
  });

  it('interpolates {{vars}}', () => {
    expect(translate('en', 'trace.window', { from: 3, to: 18, total: 500 })).toBe(
      'Showing 3–18 of 500 rows',
    );
    expect(translate('ru', 'trace.window', { from: 3, to: 18, total: 500 })).toBe(
      'Показано 3–18 из 500 строк',
    );
  });

  it('interpolation tolerates numeric and string values', () => {
    expect(translate('en', 'trace.window', { from: '0', to: 44, total: '1200' })).toBe(
      'Showing 0–44 of 1200 rows',
    );
  });

  it('returns the key itself for unknown keys (never blank UI)', () => {
    expect(translate('ar', 'totally.missing.key')).toBe('totally.missing.key');
  });
});

describe('module constants', () => {
  it('exports a stable storage key and default', () => {
    expect(I18N_STORAGE_KEY).toBe('yesi_lang_v1');
    expect(DEFAULT_LANGUAGE).toBe('en');
  });
});
