export const importTimingKey = "__lightning_import_timing__";

/** The post-transform probes are inert outside collection (e.g. dynamic imports in tests). */
export function startImportTiming() {
  const key = importTimingKey;
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const starts = new Map<string, number>();
  const durations = new Map<string, number>();
  function mark(id: string, start: boolean) {
    const now = performance.now();
    if (start) starts.set(id, now);
    else {
      const from = starts.get(id);
      if (from !== undefined) durations.set(id, now - from);
      starts.delete(id);
    }
  }
  Object.defineProperty(globalThis, key, { configurable: true, value: mark });
  return () => {
    // Include a partial measurement if evaluation threw before the closing probe.
    for (const id of starts.keys()) mark(id, false);
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
    return [...durations];
  };
}
