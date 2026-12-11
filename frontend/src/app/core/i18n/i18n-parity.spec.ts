import { describe, expect, it } from 'vitest';
import en from '../../../../public/i18n/en.json';
import es from '../../../../public/i18n/es.json';

type TranslationTree = Record<string, unknown>;

function flattenKeys(tree: TranslationTree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return value !== null && typeof value === 'object'
      ? flattenKeys(value as TranslationTree, path)
      : [path];
  });
}

/** RF-010: es/en must expose exactly the same translation keys. */
describe('i18n catalogs', () => {
  const esKeys = flattenKeys(es as TranslationTree);
  const enKeys = new Set(flattenKeys(en as TranslationTree));
  const esKeySet = new Set(esKeys);

  it('has no keys missing in en.json', () => {
    expect(esKeys.filter((key) => !enKeys.has(key))).toEqual([]);
  });

  it('has no extra keys in en.json', () => {
    expect([...enKeys].filter((key) => !esKeySet.has(key))).toEqual([]);
  });
});
