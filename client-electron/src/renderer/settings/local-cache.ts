// The Settings → Servers cache row's view of the local cache
// (LocalCache.size / clear). The cache package implements it (the cache
// lives next to the network process) and installs it with
// provideLocalCache() in the renderer entry, for every window:
//
//   provideLocalCache({ size: () => net.call.cacheSize(), clear: () => net.call.cacheClear() });
//
// Until then the row shows "Local cache" with no size and Clear Cache is disabled.

import { signal } from '@preact/signals';

export interface LocalCacheApi {
  /** Bytes on disk under <settings>/cache. */
  size(): Promise<number>;
  /** Empties it (memory and disk); sessions load from their servers again. */
  clear(): Promise<void>;
}

export const localCache = signal<LocalCacheApi | null>(null);

export function provideLocalCache(api: LocalCacheApi): void {
  localCache.value = api;
}

/** ByteCountFormatter (.file style): decimal units, "Zero KB" for nothing. */
export function formatBytes(n: number, locale = 'en-US'): string {
  if (n <= 0) return 'Zero KB';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  if (i === 0) return `${n} ${n === 1 ? 'byte' : 'bytes'}`;
  const digits = i === 1 ? 0 : v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toLocaleString(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 })} ${units[i]}`;
}
