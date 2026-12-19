/**
 * Short-lived server response cache for financial summaries and statements.
 *
 * Correctness is tied to the shared write version that also drives the
 * bootstrap ETag. Every successful data write advances the version, so old
 * entries become unreachable on every worker. The local worker clears its map
 * at the same time, before the async shared increment finishes, to close the
 * same-worker race. The key binds the version, caller scope, full query
 * (branch, fiscal year, window, calendar/date-mode selectors) and an optional
 * date-mode header. TTL bounds memory and any stale entry left by an
 * out-of-band write or a failed shared increment.
 *
 * Disabled under NODE_ENV=test unless REPORT_RESPONSE_CACHE_TESTS=1, so API
 * suites that edit the database directly do not observe cross-request cache.
 */
import { createHash } from 'node:crypto';
import type { Request, Response, RequestHandler } from 'express';
import { adoptSharedStateVersion } from './bootstrapVersion';

export const REPORT_RESPONSE_CACHE_TTL_MS = 15_000;
export const REPORT_RESPONSE_CACHE_MAX_ENTRIES = 500;

interface CacheEntry {
  body: unknown;
  expiresAt: number;
}

const entries = new Map<string, CacheEntry>();

export function clearReportResponseCache(): void {
  entries.clear();
}

export function reportResponseCacheSize(): number {
  return entries.size;
}

function cacheEnabled(): boolean {
  if (process.env.REPORT_RESPONSE_CACHE === 'off') return false;
  return process.env.NODE_ENV !== 'test' || process.env.REPORT_RESPONSE_CACHE_TESTS === '1';
}

function scopeFingerprint(req: Request): string {
  const user: any = (req as any).user || {};
  const allowed = Array.isArray(user.allowedBranchIds)
    ? [...user.allowedBranchIds].map(String).sort()
    : [];
  return JSON.stringify({
    id: user.id ?? '',
    email: user.email ?? '',
    role: user.role ?? '',
    branchId: user.branchId ?? '',
    allowedBranchIds: allowed,
    apiKeyId: user.apiKeyId ?? user.partnerId ?? '',
  });
}

export function reportResponseCacheKey(req: Request, version: number | string): string {
  const url = req.originalUrl || req.url || '';
  const dateModeHeader = String(req.headers['x-date-mode'] || '');
  return createHash('sha256')
    .update(`${version}|${scopeFingerprint(req)}|${dateModeHeader}|${url}`)
    .digest('hex');
}

function pruneExpired(now: number): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
}

export function getCachedReportResponse(key: string, now = Date.now()): { body: unknown } | undefined {
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return undefined;
  }
  return { body: entry.body };
}

export function setCachedReportResponse(key: string, body: unknown, now = Date.now()): void {
  pruneExpired(now);
  if (!entries.has(key) && entries.size >= REPORT_RESPONSE_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(key, { body, expiresAt: now + REPORT_RESPONSE_CACHE_TTL_MS });
}

/**
 * Route middleware. Put it after the permission guard and before a read
 * handler. It caches only a 200 JSON response; errors and non-2xx replies pass
 * through unchanged.
 */
export function reportResponseCache(): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' || !cacheEnabled()) {
      next();
      return;
    }
    void (async () => {
      const version = await adoptSharedStateVersion();
      if (res.headersSent || res.writableEnded) return;
      const key = reportResponseCacheKey(req, version);
      const cached = getCachedReportResponse(key);
      if (cached) {
        res.setHeader('X-Report-Cache', 'hit');
        res.status(200).json(cached.body);
        return;
      }
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        if (res.statusCode === 200) setCachedReportResponse(key, body);
        return originalJson(body);
      }) as Response['json'];
      next();
    })().catch(next);
  };
}
