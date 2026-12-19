/**
 * Short-lived response cache for report reads (GET requests).
 *
 * The keep-mounted tab container keeps every opened screen mounted, but ~59
 * screens call `useActivationKey` and re-run their fetch effect on every
 * switch-back. Reports and statements are read-only and change only when a
 * mutation lands, so a 30-second response cache at the shared HTTP layer stops
 * those redundant requests without editing every screen's effect.
 *
 * Safety rules:
 *  - ONLY report endpoints are cached (`isReportEndpoint`). Auth, bootstrap,
 *    local bootstrap slices, sync/version, settings and ordinary master lists
 *    keep the existing behaviour.
 *  - The cache key is the full request identity (see `http.ts`): URL including
 *    query + user id + role + branch scope + fiscal year. Scope setters clear
 *    the cache when any of those change.
 *  - Any data mutation (non-GET request) clears the cache, as does every SSE
 *    invalidation, `refreshAllData` and an explicit Refresh button. UI
 *    preference writes (`/api/preferences`, overview card order) move no
 *    figure and are exempt. Clearing too much costs one refetch; keeping stale
 *    financial data is a bug.
 *  - A generation guard stops a GET that was already in flight when a mutation
 *    landed from writing pre-mutation data back into the cache.
 *
 * No DOM and no React: the module is unit-testable under node:test.
 */

/** Default freshness window for a cached report read. */
export const REPORT_CACHE_TTL_MS = 30_000;

const entries = new Map<string, { value: unknown; expiresAt: number }>();
let generation = 0;

/**
 * Path prefixes whose GET responses are report reads. Anything else is never
 * cached here. Keep this list narrow.
 */
const REPORT_PATH_PREFIXES = [
  '/api/accounting', // statements, registers, budgets, analysis, VAA registers
  '/api/reports', // financial summary and report helpers
  '/api/hr/reports', // workforce and payroll reports
  '/api/stock-valuation',
  '/api/stock-movements',
  '/api/damaged-stock',
  '/api/stock-audit',
  '/api/transaction-logs',
  '/api/fixed-assets/overview',
  '/api/shipments/overview',
  '/api/serial-log/register',
  '/api/consumables/register',
  '/api/analysis',
];

function endpointPath(endpoint: string): string {
  const withoutOrigin = endpoint.startsWith('http')
    ? endpoint.replace(/^https?:\/\/[^/]+/i, '')
    : endpoint;
  const q = withoutOrigin.indexOf('?');
  const path = q >= 0 ? withoutOrigin.slice(0, q) : withoutOrigin;
  return path.replace(/^\/+/, '/');
}

/** UI-only preference writes: they move no ledger, stock or report figure. */
const UI_PREFERENCE_WRITE_PATHS = ['/api/preferences', '/api/company-overview/card-order'];

/** True when a non-GET request only saves a caller-visible UI preference. */
export function isUiPreferenceWrite(endpoint: string): boolean {
  return UI_PREFERENCE_WRITE_PATHS.includes(endpointPath(endpoint));
}

/** True when a GET to this endpoint is a report/statement read. */
export function isReportEndpoint(endpoint: string): boolean {
  const path = endpointPath(endpoint);
  return REPORT_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Read a cached report body. `hit` is false for missing or expired entries. */
export function getCachedReport<T>(key: string, now = Date.now()): { hit: boolean; value?: T } {
  const entry = entries.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return { hit: false };
  }
  return { hit: true, value: entry.value as T };
}

/**
 * Store a report body. Pass `requestGeneration` captured before the request
 * started; a stale in-flight response (generation changed by a mutation) is
 * dropped instead of being cached.
 */
export function setCachedReport(
  key: string,
  value: unknown,
  ttlMs: number = REPORT_CACHE_TTL_MS,
  requestGeneration: number = generation,
  now = Date.now()
): void {
  if (requestGeneration !== generation) return;
  entries.set(key, { value, expiresAt: now + Math.max(0, ttlMs) });
}

/** Incrementing token used to reject in-flight responses that crossed an invalidation. */
export function getReportCacheGeneration(): number {
  return generation;
}

/**
 * Invalidate report entries. `domains` is accepted for callers that already
 * have SSE domain names; the cache is cleared in full on every invalidation so
 * a domain that touches a shared report (for example a stock write that moves
 * financial summary and valuation) can never leave a stale number behind.
 */
export function invalidateReportCache(_domains?: readonly string[]): void {
  generation += 1;
  entries.clear();
}

/** Alias used by logout/scope changes; same semantics as invalidateReportCache. */
export function clearReportCache(): void {
  invalidateReportCache();
}

/** Test/debug helper: current entry count. */
export function reportCacheSize(): number {
  return entries.size;
}
