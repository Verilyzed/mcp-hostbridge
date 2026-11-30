import { useCallback, useState } from 'react';

/**
 * Per-viewer conveniences (fold state, filters, sort, notification opt-in) in
 * localStorage. Storage can be missing or throw (private windows, blocked site
 * data); the UI then simply starts from the defaults every time.
 */
const PREFIX = 'hostbridge:';

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage unavailable: keep it in memory only */
  }
}

/** useState that survives a reload. */
export function useStored<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => load(key, initial));
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const v = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        save(key, v);
        return v;
      });
    },
    [key],
  );
  return [value, set];
}
