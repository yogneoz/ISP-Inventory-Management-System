import type { User } from '../types';

/** One clear message for a login that has no linked employee record. */
export const SELF_SERVICE_UNLINKED_MESSAGE =
  'No employee record is linked to this account. Ask HR to link your login.';

/**
 * Whether the account should see My Workplace.
 *
 * A login linked to an employee carries `employeeId` from the auth response.
 * A null value means the server checked and found no linked employee (a
 * system account such as Super Admin). Older stored sessions do not carry the
 * field yet, so they stay on the menu until the next sign-in refreshes them.
 */
export const hasLinkedEmployeeRecord = (user?: User | null): boolean => {
  if (!user) return false;
  if (user.employeeId === null || user.employeeCode === null) return false;
  return true;
};
