export { DEFAULT_PERMISSIONS_MATRIX };
import { UserRole, User, Branch, FiscalYear } from '../types';
import { DEFAULT_PERMISSIONS_MATRIX } from './permissionMatrixData';

// In-memory copy of the server's permission matrix. Filled ONLY by
// applyServerMatrix() (bootstrap payload or a confirmed PUT /api/permissions) —
// there is deliberately no setter and no browser-storage fallback.
let serverMatrixCache: Record<string, Record<string, boolean>> | null = null;

/**
 * The signed-in account's RESOLVED operation set (`GET /api/permissions/me`):
 * the role matrix with this one user's grants and denies applied. It is keyed
 * by the server-returned role so it can never answer for a different role —
 * screens pass `currentUser.role`, and a call naming another role falls back to
 * the role matrix, as before.
 *
 * Cleared on sign-out and at the start of a profile switch. This is display
 * state only: the server resolves and enforces the same rules per request, so
 * a tampered cache can hide a tab but cannot open an API.
 */
let effectivePermissionsCache: { role: string; operations: Set<string> } | null = null;

export const CAN_SEE_ALL_BRANCHES_ROLES = new Set([
  'SUPER_ADMIN',
  'INVENTORY_MANAGER',
  'HEAD_OFFICE_ADMIN',
]);

export const canUserSeeAllBranches = (user: User | null | undefined): boolean => {
  if (!user) return false;
  return CAN_SEE_ALL_BRANCHES_ROLES.has(user.role);
};

/**
 * The server's global-scope account shape (`allowedBranchScope` in
 * server/src/middleware/branchScope.ts): Super Admin, Head Office Admin, or a
 * signed branchId of 'ALL'. Only these may pick the consolidated ALL view or a
 * branch they are not assigned to; an INVENTORY_MANAGER signed to one branch is
 * still branch-scoped even though `canUserSeeAllBranches` lists the role for
 * display purposes.
 */
export const hasGlobalBranchScope = (user: User | null | undefined): boolean => {
  if (!user) return false;
  return user.role === 'SUPER_ADMIN' || user.role === 'HEAD_OFFICE_ADMIN' || user.branchId === 'ALL';
};

export const getAllowedBranchIds = (user: User | null | undefined, branches: Branch[]): string[] => {
  if (!user) return [];
  if (canUserSeeAllBranches(user)) {
    return branches.map((b) => b.id);
  }
  if (user.allowedBranchIds && user.allowedBranchIds.length > 0) {
    return user.allowedBranchIds;
  }
  if (user.branchId && user.branchId !== 'ALL') {
    return [user.branchId];
  }
  return branches.length > 0 ? [branches[0].id] : [];
};

export const getAllowedBranches = (user: User | null | undefined, branches: Branch[]): Branch[] => {
  if (!user) return [];
  if (canUserSeeAllBranches(user)) {
    return branches;
  }
  const allowedIds = getAllowedBranchIds(user, branches);
  return branches.filter((b) => allowedIds.includes(b.id));
};

/** Roles the server lets read the serial register (GET /api/serial-log). */
export const SERIAL_REGISTER_ROLES = new Set<string>([
  'SUPER_ADMIN',
  'HEAD_OFFICE_ADMIN',
  'INVENTORY_MANAGER',
  'BRANCH_MANAGER',
  'FRONT_DESK',
  'AUDITOR',
  'PROCUREMENT_OFFICER',
  'FIELD_TECHNICIAN',
]);

/**
 * Whether this role may read the serial register.
 *
 * GET /api/serial-log is gated by `requireRole`, not by a matrix operation, so
 * this mirrors that list rather than the operation matrix: the Sell-to-Customer
 * serial gate App loads for every session must not ask for a list the server
 * refuses, which only costs a 403 and a Retry the operator cannot act on.
 */
export const canReadSerialRegister = (role?: string | null): boolean =>
  typeof role === 'string' && SERIAL_REGISTER_ROLES.has(role);

/**
 * The view scope a branch selection may switch to.
 *
 * Mirrors `enforceBranchAccess` rather than the display-oriented
 * `canUserSeeAllBranches`: a global account (Super Admin, Head Office Admin,
 * or a signed branchId of 'ALL') may pick any branch and the consolidated
 * ALL view; every other account may pick only its own branch plus the
 * explicitly assigned ones. A stale or forged value falls back to the primary
 * branch instead of becoming a scope the server will refuse.
 */
export const resolveBranchSelection = (
  user: User | null | undefined,
  branches: Branch[],
  requested: string
): string => {
  if (!user) return requested;
  const primary =
    user.branchId && user.branchId !== 'ALL' ? user.branchId : '';
  if (requested === 'ALL') return hasGlobalBranchScope(user) ? 'ALL' : primary || branches[0]?.id || '';
  if (hasGlobalBranchScope(user)) return requested;
  const scoped = getScopedBranches(user, branches).map((branch) => branch.id);
  if (scoped.includes(requested)) return requested;
  return primary || scoped[0] || '';
};

/**
 * Branches a screen may OFFER for selection, mirroring the server's branch
 * contract (`allowedBranchScope` in server/src/middleware/branchScope.ts):
 * Super Admin, Head Office Admin and a signed `branchId` of 'ALL' are global;
 * every other account is limited to its own branch plus its explicitly allowed
 * ones.
 *
 * Deliberately stricter than canUserSeeAllBranches, which treats every
 * INVENTORY_MANAGER as global for display: the server only treats one as global
 * when the signed branch is 'ALL'. Offering the extra branches would present
 * options whose submissions the server refuses.
 */
export const getScopedBranches = (user: User | null | undefined, branches: Branch[]): Branch[] => {
  if (!user) return [];
  if (hasGlobalBranchScope(user)) return branches;
  const ids = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
  return branches.filter((b) => ids.has(b.id));
};

/**
 * The permission matrix is SERVER DATA (permission_matrix table, served by
 * GET /api/bootstrap and GET/PUT /api/permissions) and is never read from or
 * written to browser storage: a localStorage copy could be edited by anyone
 * with devtools and would silently disappear — or worse, resurface stale —
 * when browser history/cookies are cleared.
 *
 * Before bootstrap lands, `serverMatrixCache` is null and the compiled
 * defaults are used for that first paint; every authoritative read after
 * bootstrap comes from the server.
 */
export const getPermissionsMatrix = (): Record<string, Record<string, boolean>> => {
  if (serverMatrixCache && Object.keys(serverMatrixCache).length > 0) {
    return serverMatrixCache;
  }
  return DEFAULT_PERMISSIONS_MATRIX;
};

/**
 * Applies a matrix the server has confirmed (bootstrap payload or a
 * successful PUT /api/permissions) and notifies the app so every
 * `isOperationAllowed` consumer re-evaluates.
 */
export const applyServerMatrix = (matrix: Record<string, Record<string, boolean>>): void => {
  serverMatrixCache = matrix;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('inventory_permissions_updated'));
  }
};

/**
 * Applies the signed-in account's effective set. `null` (or a missing role)
 * clears it, returning every gate to the role matrix. The role is required so
 * an effective grant for a Branch Manager cannot leak into a check made for
 * another role in the same tab.
 */
export const applyEffectivePermissions = (
  operations: readonly string[] | null,
  role?: string | null
): void => {
  if (!operations || !role) {
    effectivePermissionsCache = null;
    return;
  }
  effectivePermissionsCache = {
    role,
    operations: new Set(operations.filter((operation) => typeof operation === 'string' && operation.length > 0)),
  };
};

/** The resolved set for the current session, or null when it has not loaded. */
export const getEffectivePermissions = (): ReadonlySet<string> | null =>
  effectivePermissionsCache ? effectivePermissionsCache.operations : null;

export const isOperationAllowed = (
  opId: string,
  userRole?: UserRole | string | null,
  allowBranchProcurement?: boolean,
  allowWarehouseTransfer?: boolean
): boolean => {
  if (!userRole) return false;

  if (
    allowBranchProcurement === false &&
    (opId === 'po-create' || opId === 'po-receive' || opId === 'inv-create' || opId === 'inv-pay')
  ) {
    return false;
  }

  if (allowWarehouseTransfer === false && (opId === 'wh-restrict-transfer' || opId === 'branch-transfer-create')) {
    return false;
  }

  if (userRole === 'SUPER_ADMIN') {
    return true;
  }

  // The effective set is the server's answer for THIS account, so it is used
  // only when the caller is asking about the role it was resolved for. Without
  // that guard, one user's exception could be displayed as another user's in a
  // shared render (the server would still refuse the request).
  if (effectivePermissionsCache && effectivePermissionsCache.role === userRole) {
    return effectivePermissionsCache.operations.has(opId);
  }

  const matrix = getPermissionsMatrix();
  const opMap = matrix[opId] || DEFAULT_PERMISSIONS_MATRIX[opId];
  if (!opMap) return false;

  return Boolean(opMap[userRole as string]);
};

export const canUserSwitchProfiles = (
  user: User | null | undefined,
  rootUser: User | null | undefined = null
): boolean => {
  const effectiveUser = rootUser || user;
  if (!effectiveUser) return false;
  if (effectiveUser.canSwitchUser !== undefined) {
    return Boolean(effectiveUser.canSwitchUser);
  }
  return isOperationAllowed('auth-switch-user', effectiveUser.role);
};

export const canUserDisposeDamagedStock = (user: User | null | undefined): boolean => {
  if (!user) return false;
  return isOperationAllowed('stock-disposal-writeoff', user.role);
};

export function filterFiscalYears(fiscalYears: FiscalYear[]): FiscalYear[] {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  return fiscalYears.filter((fy) => {
    if (fy.isClosed) return true;
    if (fy.isCurrent) return true;
    // A year that has STARTED belongs in the switcher even when it is still
    // open: an ended-but-unclosed year is exactly the one an operator needs to
    // open in order to close it. Only an open year that has not begun is
    // hidden, so the list never advertises a period with no possible entries.
    if (fy.startDateAD) return todayStr >= fy.startDateAD;
    return false;
  });
}
