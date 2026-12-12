/** A request that got no answer (offline, or the page unloading mid-request): it's retried, not a fault. */
export const noAnswer = (e: unknown) =>
  !navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(String((e as { message?: unknown })?.message ?? e));

/** Log a failure: as a warning when the request got no answer, else as an error. */
export const report = (what: string, e: unknown) => (noAnswer(e) ? console.warn : console.error)(what, e);
