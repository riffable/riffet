import { describe, expect, it } from 'vitest';
import { effortConfigOption } from './catalog.js';

describe('effortConfigOption', () => {
  it('maps the published ladder and keeps the declared default as current', () => {
    expect(effortConfigOption({
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Light reasoning' },
        { reasoningEffort: 'high' },
      ],
      defaultReasoningEffort: 'high',
    })).toEqual({
      id: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Light reasoning' },
        { value: 'high', name: 'High' },
      ],
    });
  });

  it('shows the fixed default when the ladder is empty (TRAE Seed-Code family)', () => {
    expect(effortConfigOption({
      supportedReasoningEfforts: [],
      defaultReasoningEffort: 'high',
    })).toEqual({
      id: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }],
    });
  });

  it('omits effort when neither a ladder nor a default is declared', () => {
    expect(effortConfigOption({ supportedReasoningEfforts: [] })).toBeUndefined();
    expect(effortConfigOption({})).toBeUndefined();
  });
});
