import { describe, expect, it } from 'vitest';
import { paramKind, paramsFromOptions } from './model-selection';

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
    expect(params).toEqual([]);
  });
});
