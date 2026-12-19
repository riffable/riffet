import { describe, expect, it } from 'vitest';
import { catalogEntry, catalogParams, catalogSelection, paramKind, paramsFromOptions, parseSelection, resolveCatalogSelection } from './model-selection';
import type { ModelInfo } from './index';

const effortOption = (overrides: Record<string, unknown> = {}) => ({
  id: 'effort',
  name: 'Reasoning effort',
  category: 'thought_level',
  type: 'select',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
  ...overrides,
});

describe('paramsFromOptions', () => {
  it('keeps a normal effort ladder', () => {
    const params = paramsFromOptions([effortOption()]);
    expect(params).toHaveLength(1);
    expect(paramKind(params[0]!)).toBe('effort');
    expect(params[0]!.value).toBe('high');
  });

  it('keeps a single fixed effort so the catalog default stays visible', () => {
    const params = paramsFromOptions([
      effortOption({ options: [{ value: 'high', name: 'High' }] }),
    ]);
    expect(params).toHaveLength(1);
    expect(params[0]).toMatchObject({
      id: 'effort',
      value: 'high',
      options: [{ value: 'high', label: 'High' }],
    });
    expect(paramKind(params[0]!)).toBe('effort');
  });

  it('drops single-choice non-effort selects', () => {
    const params = paramsFromOptions([
      {
        id: 'fast',
        name: 'Fast',
        category: 'model_config',
        type: 'select',
        currentValue: 'false',
        options: [{ value: 'false', name: 'Off' }],
      },
    ]);
    expect(paramsFromOptions([
      {
        id: 'fast',
        name: 'Fast',
        category: 'model_config',
        type: 'select',
        currentValue: 'false',
        options: [{ value: 'false', name: 'Off' }],
      },
    ])).toEqual([]);
  });
});

describe('resolveCatalogSelection', () => {
  const antigravityEntry = (prefix = ''): ModelInfo => {
    const id = `${prefix}gemini-4-neon`;
    const levels = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'xhigh' },
    ];
    return {
      value: id,
      name: 'Gemini 4 Neon',
      configOptions: [{
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: levels,
      }],
      nativeVariants: levels.map(({ value, name }) => ({ value: `${id}-${value}`, name: `Gemini 4 Neon (${name})` })),
      aliases: levels.map(({ value }) => `${id}-${value}`),
    };
  };

  it('preserves native variant effort when variant ids also appear in aliases', () => {
    const catalog = [antigravityEntry()];
    const resolved = resolveCatalogSelection(catalog, 'gemini-4-neon-xhigh');
    const parsed = parseSelection(resolved);
    expect(parsed.model).toBe('gemini-4-neon');
    expect(parsed.params.effort).toBe('xhigh');
    expect(catalogEntry(catalog, 'gemini-4-neon-xhigh')?.value).toBe('gemini-4-neon');
    expect(catalogParams(catalog, parsed.model, parsed.params)[0]?.value).toBe('xhigh');
    expect(catalogSelection(catalog, parsed.model, parsed.params)).toBe('gemini-4-neon-xhigh');
  });

  it('preserves discussion-qualified native variant effort and round-trips cleanly', () => {
    const catalog = [antigravityEntry('antigravity:p1:')];
    const resolved = resolveCatalogSelection(catalog, 'antigravity:p1:gemini-4-neon-xhigh');
    const parsed = parseSelection(resolved);
    expect(parsed.model).toBe('antigravity:p1:gemini-4-neon');
    expect(parsed.params.effort).toBe('xhigh');
    expect(catalogParams(catalog, parsed.model, parsed.params)[0]?.value).toBe('xhigh');
    expect(catalogSelection(catalog, parsed.model, { ...parsed.params, effort: 'high' }, 'effort'))
      .toBe('antigravity:p1:gemini-4-neon-high');
  });
});
