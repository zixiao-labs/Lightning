/** Framework deadlines must use the host clock even inside vi.useFakeTimers(). */
export const realSetTimeout = globalThis.setTimeout.bind(globalThis);
export const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
