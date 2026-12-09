import type { NativeBackendProfile, NativeProfileContinuation } from '@contracts';
import { describe, expect, it } from 'vitest';
import { sessionProviders } from './nativeComposerControls';

describe('sessionProviders', () => {
  const defaultProfile: NativeBackendProfile = { id: 'default', name: 'Cursor CLI', backendId: 'cursor' };
  const tmatesProfile: NativeBackendProfile = { id: 'tmates', name: 'tmates', backendId: 'cursor' };
  const currentModels = [{ id: 'tmates\u0000gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }];

  it('excludes the active profile and duplicate continuations while keeping settings order', () => {
    const continuations: NativeProfileContinuation[] = [
      { profile: tmatesProfile, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] },
      { profile: defaultProfile, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] },
      { profile: defaultProfile, models: [{ value: 'gpt-6-sol', name: 'GPT-6 Sol', configOptions: [] }] },
    ];
    const result = sessionProviders('tmates', 'tmates', currentModels, continuations, [defaultProfile, tmatesProfile]);
    expect(result?.map((entry) => entry.id)).toEqual(['default', 'tmates']);
    expect(result?.[0]?.models.map((model) => model.id)).toEqual(['default\u0000gemini-4-hydrogen']);
  });

  it('returns undefined when no other continuations remain after filtering', () => {
    const continuations: NativeProfileContinuation[] = [
      { profile: tmatesProfile, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] },
    ];
    expect(sessionProviders('tmates', 'tmates', currentModels, continuations, [defaultProfile, tmatesProfile])).toBeUndefined();
  });
});
