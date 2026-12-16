// Shared recorded inputs for router tests. No network, key or mutable registry cache.
import { readFileSync } from 'node:fs';
import type { Registry } from '../src/mcp/types.ts';

export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
export const load = <T = any>(name: string): T => JSON.parse(fixture(name)) as T;
export const NOW = Date.parse('2026-12-16T00:50:00Z');

export function registryFixture(): Registry {
  const raw = load('route/registry.json');
  return { built: raw.built, sources: raw.sources, byId: new Map(raw.sources.map((s: any) => [s.id, s])), index: async () => [] };
}
