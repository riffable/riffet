import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, HttpError } from '@/lib/api';
import {
  invalidateMissingPreviewableFiles,
  markFileNotPreviewable,
  observePreviewableFilePath,
  resetPreviewableFileCache,
} from './usePreviewableFile';

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe('usePreviewableFile', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPreviewableFileCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetPreviewableFileCache();
  });

  it('coalesces concurrent mentions into one batch, keeps missing files unclickable, and resolves suffix hits', async () => {
    const spy = vi.spyOn(api, 'resolveFiles').mockResolvedValue({
      resolved: {
        'SettingsScreen.kt': 'apps/mobile/SettingsScreen.kt',
        'audit-02-chat.jpg': null,
      },
    });

    const settingsValues: Array<string | undefined> = [];
    const missingValues: Array<string | undefined> = [];
    const stop1 = observePreviewableFilePath('proj-1', 'SettingsScreen.kt', (v) => settingsValues.push(v));
    const stop2 = observePreviewableFilePath('proj-1', 'audit-02-chat.jpg', (v) => missingValues.push(v));

    // Before server responds, neither path exposes clickable styling.
    expect(settingsValues).toEqual([undefined]);
    expect(missingValues).toEqual([undefined]);

    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('proj-1', ['SettingsScreen.kt', 'audit-02-chat.jpg']);
    expect(settingsValues.at(-1)).toBe('apps/mobile/SettingsScreen.kt');
    expect(missingValues.at(-1)).toBeUndefined();

    stop1();
    stop2();
  });

  it('isolates cache entries by projectId and drops affordance immediately on markFileNotPreviewable', async () => {
    vi.spyOn(api, 'resolveFiles').mockImplementation(async (projectId) => ({
      resolved: projectId === 'proj-a' ? { 'README.md': 'README.md' } : { 'README.md': null },
    }));

    let a: string | undefined;
    let b: string | undefined;
    const stopA = observePreviewableFilePath('proj-a', 'README.md', (v) => { a = v; });
    const stopB = observePreviewableFilePath('proj-b', 'README.md', (v) => { b = v; });

    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(a).toBe('README.md');
    expect(b).toBeUndefined();

    markFileNotPreviewable('proj-a', 'README.md');
    expect(a).toBeUndefined();

    stopA();
    stopB();
  });

  it('invalidates shorthand mentions whose resolved path fails preview', async () => {
    vi.spyOn(api, 'resolveFiles').mockResolvedValue({
      resolved: { 'SettingsScreen.kt': 'apps/mobile/SettingsScreen.kt' },
    });

    let value: string | undefined;
    const stop = observePreviewableFilePath('proj-1', 'SettingsScreen.kt', (v) => { value = v; });
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(value).toBe('apps/mobile/SettingsScreen.kt');

    markFileNotPreviewable('proj-1', 'apps/mobile/SettingsScreen.kt');
    expect(value).toBeUndefined();
    stop();
  });

  it('re-checks previously missing files when invalidateMissingPreviewableFiles is called', async () => {
    let created = false;
    const spy = vi.spyOn(api, 'resolveFiles').mockImplementation(async () => ({
      resolved: { 'new-file.ts': created ? 'src/new-file.ts' : null },
    }));

    let value: string | undefined;
    const stop = observePreviewableFilePath('proj-1', 'new-file.ts', (v) => { value = v; });
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(value).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);

    created = true;
    invalidateMissingPreviewableFiles('proj-1');
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(value).toBe('src/new-file.ts');
    expect(spy).toHaveBeenCalledTimes(2);

    stop();
  });

  it('falls back to direct paths when an older linked server lacks /file/resolve (404 without AppError code)', async () => {
    vi.spyOn(api, 'resolveFiles').mockRejectedValue(new HttpError(404, 'Not Found'));

    let value: string | undefined;
    const stop = observePreviewableFilePath('old-server-proj', 'src/app.ts', (v) => { value = v; });
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(value).toBe('src/app.ts');

    stop();
  });
});
