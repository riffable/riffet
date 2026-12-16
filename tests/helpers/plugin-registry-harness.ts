// Shared pure helpers for the registry split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include). Temp-directory tracking stays per test file: each
// registry*.test.ts owns its own `directories` array and afterEach teardown, so no mutable
// state is shared across files.
import { vi } from 'vitest';
import type { Contributions, Plugin, PluginManifest } from '@riffet/plugin-api';
import type { PluginRegistry } from '../../apps/server/src/plugins/registry.js';

export function plugin(manifest: Partial<PluginManifest> & { id: PluginManifest['id'] }, options: { detect?: () => Promise<boolean>; contributions?: Contributions } = {}) {
  const activate = vi.fn(() => options.contributions ?? { modelSources: [{ id: manifest.id.replace('.', '-'), label: 'Source', backends: ['codex'] as const, resolve: () => ({}), catalog: async () => [] }] });
  const value: Plugin = { manifest: { vendor: 'Acme', name: manifest.id, apiVersion: 1, defaultEnabled: 'auto', ...manifest }, activate, ...(options.detect ? { detect: options.detect } : {}) };
  return { value, activate };
}

export function custom(id: PluginManifest['id'], activate: Plugin['activate'], manifest: Partial<PluginManifest> = {}): Plugin {
  return { manifest: { vendor: 'Acme', name: id, apiVersion: 1, defaultEnabled: true, ...manifest, id }, activate };
}

export const source = (id: string) => ({ id, label: id, backends: ['codex'] as const, resolve: () => ({}), catalog: async () => [] });

export const byId = async (registry: PluginRegistry, id: string) => (await registry.descriptors()).find(item => item.id === id)!;
