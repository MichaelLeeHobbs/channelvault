/**
 * For tests and hooks, since hooks run the CLI too. Windows CI runners stall: one held a test that starts
 * no process, and normally takes under 0.3 s, for 15.7 s, and others past 20 s (issue #85).
 */
export const TIME_LIMIT_MS = 60_000;
