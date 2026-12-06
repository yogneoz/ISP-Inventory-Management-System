/**
 * URL state for a register's applied filter scope.
 *
 * A register the operator has narrowed (branch, period, voucher family, search)
 * is a finding worth keeping: an auditor should be able to send the P&L or the
 * Day Book for one branch and one period as a link, and a refresh must come
 * back to the same rows instead of resetting to today. The state lives in the
 * query string through these helpers, mirroring `accessFilterUrl`:
 *
 *   - reading is total — an unknown or malformed value falls back to "no
 *     filter", never to something the screen cannot render;
 *   - writing uses `replaceState`, because a filter is not a navigation and
 *     must not fill the Back stack;
 *   - unrelated params are preserved, so a screen can own several links.
 *
 * Only what the screen actually applied belongs here. A draft the operator is
 * still editing (a half-typed date, a search box not yet committed) stays in
 * component state, so a shared URL never reopens on a filter that was never
 * run.
 */

export const REPORT_BRANCH_PARAM = 'branch';
export const REPORT_FROM_PARAM = 'from';
export const REPORT_TO_PARAM = 'to';
export const REPORT_TYPE_PARAM = 'type';
export const REPORT_QUERY_PARAM = 'q';

export interface ReportFilterUrlState {
  /** Branch the rows were read for; empty means the screen's own default. */
  branchId: string;
  /** Period start, AD ISO; empty means from inception. */
  fromDate: string;
  /** Period end, AD ISO; empty means the screen's own default (today). */
  toDate: string;
  /** Voucher family / document type, when the screen filters by one. */
  sourceType: string;
  /** Committed search term. */
  query: string;
}

/** A canonical AD ISO day. Anything else is not a date we can send. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const textOrEmpty = (value: string | null): string => (value || '').trim();

const dateOrEmpty = (value: string | null): string => {
  const next = textOrEmpty(value);
  return ISO_DATE.test(next) ? next : '';
};

/** Reads a register's scope out of a query string (missing params = empty). */
export function readReportFilterUrl(search: string): ReportFilterUrlState {
  const params = new URLSearchParams(search);
  return {
    branchId: textOrEmpty(params.get(REPORT_BRANCH_PARAM)),
    fromDate: dateOrEmpty(params.get(REPORT_FROM_PARAM)),
    toDate: dateOrEmpty(params.get(REPORT_TO_PARAM)),
    sourceType: textOrEmpty(params.get(REPORT_TYPE_PARAM)),
    query: textOrEmpty(params.get(REPORT_QUERY_PARAM)),
  };
}

/**
 * The query string these filters should produce. Empty values are DELETED, so
 * a cleared filter does not leave `?from=` in a copied link, and params owned
 * by other screens survive untouched.
 */
export function reportFilterSearch(state: ReportFilterUrlState, currentSearch = ''): string {
  const params = new URLSearchParams(currentSearch);
  const set = (key: string, value: string) => {
    if (value) params.set(key, value);
    else params.delete(key);
  };
  set(REPORT_BRANCH_PARAM, textOrEmpty(state.branchId));
  set(REPORT_FROM_PARAM, dateOrEmpty(state.fromDate));
  set(REPORT_TO_PARAM, dateOrEmpty(state.toDate));
  set(REPORT_TYPE_PARAM, textOrEmpty(state.sourceType));
  set(REPORT_QUERY_PARAM, textOrEmpty(state.query));
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Mirrors the APPLIED scope into the address bar. Never called while a date is
 * being edited or a search is still being typed — see the module note.
 */
export function syncReportFilterUrl(state: ReportFilterUrlState): void {
  if (typeof window === 'undefined') return;
  try {
    const next = `${window.location.pathname}${reportFilterSearch(state, window.location.search)}${window.location.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) window.history.replaceState(null, '', next);
  } catch {
    // History can be unavailable in an embedded/sandboxed context. The
    // in-memory filters still work; only the shareable URL is lost.
  }
}

/** The two fields a branch is matched on: its id, and the code people write. */
export interface BranchKey {
  id: string;
  code: string;
}

/**
 * Resolves a `branch` param to the branch id the registers key on.
 *
 * A link is often written by hand ("KTM"), while every read wants the id. An
 * unknown value returns '' so the screen keeps its own default instead of
 * asking the server for a branch that does not exist.
 */
export function resolveBranchParam(value: string, branches: readonly BranchKey[]): string {
  const term = (value || '').trim();
  if (!term) return "";
  if (branches.some((branch) => branch.id === term)) return term;
  const lower = term.toLowerCase();
  return branches.find((branch) => branch.code.toLowerCase() === lower)?.id || "";
}
