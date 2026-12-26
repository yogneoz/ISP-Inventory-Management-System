import type { User } from '../../types';
import {
  REPORT_CACHE_TTL_MS,
  clearReportCache,
  getCachedReport,
  getReportCacheGeneration,
  invalidateReportCache,
  isReportEndpoint,
  isUiPreferenceWrite,
  setCachedReport,
} from '../../utils/reportCache';

// ---------------------------------------------------------------------------
// Shared HTTP internals
//
// Extracted verbatim from the former monolithic api.ts so each domain module
// (auth, inventory, procurement, ...) can own its endpoints while the request
// pipeline — auth headers, fiscal-year context, GET deduplication, 401
// handling — stays in exactly one place.
// ---------------------------------------------------------------------------

export const API_BASE = (((import.meta as any).env?.VITE_API_BASE_URL as string) || '').replace(/\/$/, '');

let currentUserContext: User | null = null;
let currentFiscalYearId: string | null = null;
/** The branch the shell is looking at ('ALL' for a global scope). */
let currentBranchId: string | null = null;
let authToken: string | null = typeof localStorage !== 'undefined' ? localStorage.getItem('inventory_auth_token') : null;

export const setAuthToken = (token: string | null) => {
  if (authToken !== token) clearReportCache();
  authToken = token;
};

/** The token requests are signed with right now (null when signed out). */
export const getAuthToken = () => authToken;

export const setUserContext = (user: User | null) => {
  const previous = currentUserContext;
  currentUserContext = user;
  if (
    (previous?.id ?? '') !== (user?.id ?? '') ||
    (previous?.role ?? '') !== (user?.role ?? '') ||
    (previous?.branchId ?? '') !== (user?.branchId ?? '')
  ) {
    clearReportCache();
  }
};

export const setFiscalYearContext = (fiscalYearId: string | null) => {
  if ((currentFiscalYearId ?? '') !== (fiscalYearId ?? '')) clearReportCache();
  currentFiscalYearId = fiscalYearId;
};

/**
 * Mirror the shell's branch scope into the request layer (ScopeContext owns
 * the value; this module cannot read a React context).
 */
export const setActiveBranchContext = (branchId: string | null) => {
  if ((currentBranchId ?? '') !== (branchId ?? '')) clearReportCache();
  currentBranchId = branchId;
};

/** Auth and fiscal-year headers shared by JSON and binary requests. */
export function apiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  if (currentFiscalYearId) headers['x-fiscal-year-id'] = currentFiscalYearId;
  return headers;
}

/**
 * The branch a directory read must be scoped to, or null for a truly global
 * read.
 *
 * The server's branch guard (`enforceBranchAccess`) answers **403** to a
 * branch-scoped GET that does not name one of the account's branches — an
 * omitted `branchId` is not treated as "all my branches" on these paths. So a
 * request builder cannot simply leave the parameter off: a branch account
 * would get a refusal that looks like an empty picker. Prefer the shell's
 * current branch; fall back to the account's own branch when the shell is
 * still on 'ALL' (e.g. before the first scope effect runs). A global role with
 * a global scope returns null, which the server treats as every branch.
 */
export function getActiveBranchId(): string | null {
  if (currentBranchId && currentBranchId !== 'ALL') return currentBranchId;
  const role = currentUserContext?.role;
  if (role && role !== 'SUPER_ADMIN' && role !== 'HEAD_OFFICE_ADMIN') {
    return currentUserContext?.branchId || null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Toast contract
//
// Every failed request carries a ready-to-render toast payload on its Error
// (`error.toast`), and mutations additionally broadcast it so the global
// <ToastHost/> can render it. Without this a rejection that no caller catches
// dies as an unhandled promise rejection and the UI silently does nothing —
// exactly the damage-tagging bug found in the 2026-10-10 walkthrough (the
// form neither saved nor explained why).
//
// Broadcast scope is deliberate:
//   - 401 is NOT toasted: the expired-session flow owns that message
//     (inventory_auth_expired → App forces logout).
//   - GETs are NOT toasted: they are background refreshes/polls whose failure
//     state the app already surfaces elsewhere, and toasting them would spam
//     a toast every poll while the database is down.
// ---------------------------------------------------------------------------
export const API_TOAST_EVENT = 'inventory_api_toast';

/** Tab-navigation request emitted by toast actions; App validates the target
 *  against the signed-in user's permissions before switching. */
export const NAVIGATE_TAB_EVENT = 'inventory_navigate_tab';

/**
 * Tabs that can actually repair an unseeded BS calendar, by role. The BS
 * Calendar Utility is Super-Admin-only in the sidebar; a Head Office Admin
 * reaches the same seeder on the Nepali Fiscal Management screen (the server
 * permits both roles to seed). Roles absent here cannot seed, so their toast
 * stays informational.
 */
export const BS_SEEDING_TAB_BY_ROLE: Record<string, string | undefined> = {
  SUPER_ADMIN: 'bs-calendar',
  HEAD_OFFICE_ADMIN: 'nepali-fiscal',
};

export function requestTabNavigation(
  tab: string,
  focus?: { partyId?: string; partyLabel?: string }
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(NAVIGATE_TAB_EVENT, {
      detail: { tab, partyId: focus?.partyId, partyLabel: focus?.partyLabel },
    })
  );
}

export interface ApiToastAction {
  /** Button label, e.g. 'Open BS Calendar Utility'. */
  label: string;
  /** App tab the button navigates to (validated by App before switching). */
  tab: string;
}

export interface ApiToastIntent {
  message: string;
  status?: number;
  /** Optional fix-it action rendered as a button in the toast. */
  action?: ApiToastAction;
  /** Auto-dismiss delay; actionable toasts get longer so the button is
   *  actually reachable (default in ToastHost). */
  dismissAfterMs?: number;
}

// In-flight promise cache to deduplicate simultaneous duplicate requests.
// The key is the FULL request identity the server scopes a body by: the
// signed-in user, the branch, the URL — and the fiscal year, which travels
// only as the `x-fiscal-year-id` header. Without the FY in the key, a GET
// issued right after a fiscal-year switch joins the still-in-flight
// pre-switch request and renders the old year's rows.
const inFlightRequests = new Map<string, Promise<any>>();

/**
 * How long a request may hang before it is abandoned.
 *
 * There was no bound at all: a stalled server left every spinner turning
 * forever, and because identical GETs join the in-flight promise, a stuck call
 * kept every later request for the same URL stuck with it. Two minutes is far
 * above the slowest legitimate call (a bulk import or a PDF render) and far
 * below "the operator gives up and reloads".
 */
const REQUEST_TIMEOUT_MS = 120_000;

export interface FetchJsonConfig {
  /**
   * Skip the global mutation-error toast. For callers that render the refusal
   * themselves in a persistent dialog — otherwise the operator reads the same
   * sentence twice, in two places, and one of them disappears on a timer.
   */
  silent?: boolean;
  /**
   * Report-response cache control for GET requests. Default: cache reported
   * endpoints for REPORT_CACHE_TTL_MS. `false` bypasses the cache; a number
   * sets the TTL in milliseconds for this request.
   */
  reportCache?: boolean | number;
}

export async function fetchJson<T>(endpoint: string, options?: RequestInit, config?: FetchJsonConfig): Promise<T> {
  const isGet = !options?.method || options.method === 'GET';
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`;
  const cacheKey = `${isGet ? 'GET' : 'MUT'}:${url}:${currentUserContext?.id || ''}:${currentUserContext?.branchId || ''}:${currentFiscalYearId || ''}`;

  // Report GETs are cached for a short TTL at this shared layer so the many
  // keep-mounted report screens do not refetch on every tab switch-back. The
  // key carries the full request identity (URL/query, user, role, branch, FY);
  // see utils/reportCache.ts for the safety rules.
  const reportCacheEnabled = isGet && config?.reportCache !== false && isReportEndpoint(url);
  const reportCacheTtlMs =
    typeof config?.reportCache === 'number' ? config.reportCache : REPORT_CACHE_TTL_MS;
  const reportCacheKey = reportCacheEnabled
    ? `${cacheKey}:${currentBranchId || ''}:${currentUserContext?.role || ''}:${
        options?.headers ? JSON.stringify(options.headers) : ''
      }`
    : null;
  if (reportCacheKey) {
    const cached = getCachedReport<T>(reportCacheKey);
    if (cached.hit) return cached.value as T;
  }
  // Captured before the request: if a mutation invalidates the cache while
  // this GET is in flight, the response is not allowed to repopulate it.
  const requestGeneration = getReportCacheGeneration();

  if (isGet && inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey)! as Promise<T>;
  }

  const userHeaders = apiHeaders();
  // Which session this request speaks for. A later 401 only means "signed
  // out" if the app has not already moved to a different token.
  const issuedWithToken = authToken;

  const promise = (async () => {
    try {
      // A caller-supplied signal owns its own lifetime; otherwise every request
      // gets the hang guard above.
      const controller = options?.signal ? null : new AbortController();
      const timer = controller
        ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        : 0;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: {
            'Content-Type': 'application/json',
            ...userHeaders,
            ...options?.headers,
          },
          ...options,
          signal: options?.signal ?? controller!.signal,
        });
      } catch (err) {
        if (controller?.signal.aborted) {
          throw new Error(
            'The server did not respond in time. Check the connection and try again.'
          );
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({ message: res.statusText }));
        const error = new Error(errorBody.message || `Request failed with status ${res.status}`);
        // Attach status code for 401 detection
        (error as any).status = res.status;
        // Throttle context, so screens can warn BEFORE the cutoff and count a
        // block down instead of guessing: every auth admission reports how many
        // attempts remain, and a 429 carries Retry-After.
        const retryAfterHeader = res.headers.get('retry-after');
        const remainingHeader = res.headers.get('x-auth-attempts-remaining');
        (error as any).retryAfterSec =
          retryAfterHeader !== null ? Number(retryAfterHeader) : errorBody?.retryAfterSec;
        (error as any).attemptsRemaining =
          remainingHeader !== null ? Number(remainingHeader) : errorBody?.attemptsRemaining;
        // ...and the parsed body, because some refusals carry a machine-readable
        // reason a caller has to act on rather than just display:
        // noCurrentFiscalYear (409 bootstrap → offer the fiscal-year screen),
        // fiscalYearNotFound (400), bsDateMissing (400). Without this the
        // structured reason is lost at the boundary and callers are left
        // pattern-matching prose.
        (error as any).body = errorBody;
        // Toast intent (see the contract above): attach it to every failure,
        // broadcast it for failed mutations.
        const toastIntent: ApiToastIntent = { message: error.message, status: res.status };
        // Unseeded BS date: the server answers 400 bsDateMissing with a
        // machine-readable reason (bsDateReason: gap vs past the end of the
        // calendar). When the signed-in user can seed, give the toast a button
        // that opens that screen — telling an administrator to "contact your
        // system administrator for BS month seeding" is a dead end.
        if (errorBody?.bsDateMissing === true) {
          const seedingTab = BS_SEEDING_TAB_BY_ROLE[currentUserContext?.role || ''];
          if (seedingTab) {
            toastIntent.action = { label: 'Open BS Calendar Utility', tab: seedingTab };
            toastIntent.dismissAfterMs = 15_000;
          }
        }
        (error as any).toast = toastIntent;
        // Dispatch auth expiration event on 401 so App can force logout.
        // Only when the 401 belongs to the session still in use: a password
        // change retires the old token and hands back a new one, and the old
        // token's in-flight refusals must not sign the new session out.
        if (res.status === 401) {
          if (authToken === issuedWithToken) {
            window.dispatchEvent(new CustomEvent('inventory_auth_expired', { detail: { message: error.message } }));
          }
        } else if (!isGet && typeof window !== 'undefined' && !config?.silent) {
          window.dispatchEvent(new CustomEvent(API_TOAST_EVENT, { detail: toastIntent }));
        }
        throw error;
      }
      // Any successful data mutation can move report figures, so clear the
      // report cache directly here. UI preference writes move no figure.
      if (!isGet && !isUiPreferenceWrite(url)) invalidateReportCache();
      // 204 No Content carries nothing to parse. Calling res.json() on it
      // throws, which turned a successful call into a rejection every caller
      // had to swallow (POST /api/customer-devices/exchange/refusal).
      if (res.status === 204) return undefined as T;
      const narrationWarning = res.headers.get('x-narration-warning');
      if (narrationWarning && !isGet && typeof window !== 'undefined') {
        let warningMessage = narrationWarning;
        try {
          warningMessage = decodeURIComponent(narrationWarning);
        } catch {
          // Keep the raw header text when it is not URI-encoded.
        }
        if (warningMessage) {
          const warningToast: ApiToastIntent = {
            message: `Narration warning: ${warningMessage}`,
            dismissAfterMs: 12000,
          };
          window.dispatchEvent(new CustomEvent(API_TOAST_EVENT, { detail: warningToast }));
        }
      }
      const body = await res.json();
      if (reportCacheKey) {
        setCachedReport(reportCacheKey, body, reportCacheTtlMs, requestGeneration);
      }
      return body as T;
    } finally {
      if (isGet) {
        inFlightRequests.delete(cacheKey);
      }
    }
  })();

  if (isGet) {
    inFlightRequests.set(cacheKey, promise);
  }

  return promise;
}
