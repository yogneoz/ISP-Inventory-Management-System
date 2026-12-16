/**
 * Admin controller — HTTP orchestration for the admin domain.
 * Routes forward here; every handler returns a promise whose rejection is
 * forwarded to the central error middleware by the route forwarder.
 * Response bodies and status codes are preserved verbatim from the
 * original route handlers.
 */
import { businessDateAD } from '../../../shared/businessDate';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { pgPool, hydrateOperationalData, setDataVersion, getDataVersion, sseClients, users, getPgConnected, setCompanyProfile, companyProfile, logAuditEvent, branches, setBranches, withReplaced, withAppended, validateRole, hashPassword, setUsers, assetRegister, transactionLogs, inventoryStock, inMemoryBsCalendarYears, withTransaction, withConnection, buildBsDayRecordsForYear, setInMemoryBsCalendarYears, generateInMemoryBsDayRecords, inMemoryBsDayRecords, setDocNumberConfigs, docNumberConfigs, fiscalYears, setFiscalYears, withSorted, verifySuperAdminCredentials, getUserFromReq, findBsDayRecordForAdDate, NEPALI_MONTHS_EN_SERVER, NEPALI_MONTHS_NP_SERVER, DAYS_OF_WEEK_EN_SERVER, DAYS_OF_WEEK_NP_SERVER, DEFAULT_BS_YEARS_SERVER, hydrateBsCalendarFromDb, setInMemoryBsDayRecords, broadcastChange } from '../app';
import { rememberSessionVersion, revokeSessionVersion } from '../state/sessionVersion';
import {
  getCompanyCalendarSettings,
  isValidTimeZone,
  normalizeCalendarMode,
} from '../config/companyCalendar';
import { invalidateBsMonthDimension } from '../models/bsPeriod.repo';
import { auditBsCalendar, applyBsCalendarFixes } from '../services/bsCalendarIntegrity.service';
import { backfillSerialLog } from '../services/serialBackfill.service';
import {
  parseBsLabel,
  isStandardNepaliFiscalPeriod,
  bsYearsSpannedBy,
} from '../utils/fiscalYear';
import {
  isPatroYear,
  provisionalSeedNote,
  resolveSeedConfig as seedResolveSeedConfig,
} from '../services/bsCalendarSeed.service';
import { Branch, Asset, DocumentNumberConfig, CompanyProfile, User } from '../../../client/src/types';
import { calculateFixedAssetValues } from '../../../client/src/utils/depreciation';
import {
  DEMO_DATA_TABLES,
  demoDataDeleteSql,
  DEMO_FY_BALANCE_DELETE_SQL,
  DEMO_BALANCE_PURGE_ON_SQL,
  DEMO_BALANCE_PURGE_OFF_SQL,
  DEMO_FY_REFERENCE_COUNT_SQL,
  DEMO_FY_VENDOR_OB_COUNT_SQL,
  DEMO_FY_IDS_SELECT_SQL,
  DEMO_FY_DELETE_SQL,
  DEMO_FY_RELINK_DAY_RECORDS_SQL,
  COMPANY_PROFILE_UPSERT_SQL,
  companyProfileUpsertParams,
  HAS_BUSINESS_TRANSACTIONS_SQL,
  BRANCH_SELECT_SQL,
  BRANCH_DEFAULT_COST_CENTER_SQL,
  BRANCH_UPSERT_SQL,
  branchUpsertParams,
  BRANCH_UPDATE_SQL,
  branchUpdateParams,
  BRANCH_DELETE_SQL,
  USER_BY_ID_SQL,
  USER_INSERT_TEMP_PASSWORD_SQL,
  USER_LINKED_EMPLOYEE_SQL,
  USER_UPDATE_SQL,
  userUpdateParams,
  USER_DELETE_SQL,
  USER_RESET_PASSWORD_SQL,
  ASSET_RECALC_SELECT_SQL,
  ASSET_RECALC_UPDATE_SQL,
  LIVE_STOCK_RECALC_SQL,
  LEDGER_BALANCE_SELECT_SQL,
  LEDGER_BALANCE_UPDATE_SQL,
  ledgerBalanceUpdateParams,
  BS_CALENDAR_YEARS_SELECT_SQL,
  BS_CALENDAR_YEAR_UPSERT_SQL,
  BS_CALENDAR_YEAR_SET_START_SQL,
  BS_DAY_RECORDS_DELETE_BY_YEARS_SQL,
  BS_DAY_RECORD_UPSERT_SQL,
  BS_DAY_RECORD_UPSERT_WITH_FY_SQL,
  BS_MONTHS_REBUILD_SQL,
  bsDayRecordParams,
  buildBsDayRecordsQuery,
  COLUMN_EXISTS_SQL,
  FISCAL_YEAR_LINK_TARGETS,
  buildFiscalYearLinkRepairSql,
  DOC_NUMBER_CONFIGS_SELECT_SQL,
  DOC_NUMBER_CONFIG_BY_ID_SQL,
  DOC_NUMBER_CONFIG_UPSERT_SQL,
  DOC_NUMBER_CONFIG_INSERT_SQL,
  DOC_NUMBER_CONFIG_DETAILS_UPDATE_SQL,
  docNumberConfigUpsertParams,
  DOC_NUMBER_CONFIG_INCREMENT_SQL,
  DOC_NUMBER_CONFIG_CLAIM_SQL,
  FY_LIST_SQL,
  FY_OVERLAP_CHECK_SQL,
  FY_INSERT_SQL,
  fiscalYearInsertParams,
  FY_SET_CURRENT_CLEAR_SQL,
  FY_SET_CURRENT_SQL,
  FY_CURRENT_COUNT_SQL,
  FY_SINGLE_CURRENT_CONSTRAINT,
  FY_REOPEN_SQL,
  FY_FIND_FOR_INIT_SQL,
  FY_NEXT_AFTER_SQL,
  FY_FIND_FOR_DELETE_SQL,
  FY_DELETE_SQL,
  FY_OPENING_STOCK_COUNTS_SQL,
  FY_OPENING_STOCK_INIT_SQL,
  fiscalYearOpeningStockInitParams,
  FY_REFERENCE_TABLES,
  fiscalYearReferenceCountSql,
} from '../models/admin.repo';
import { replayLedgerBalances, LedgerReplayRow } from '../models/txnLogRows';
import { ApiError } from '../errors/ApiError';
import { closeFiscalYear } from '../services/accountingClosing.service';
/** Forwarded from admin.routes.ts (post_clearDemoData). */
export async function post_clearDemoData(req: any, res: Response): Promise<any> {
try {
    const removed: Record<string, number> = {};
    let demoFySkipped = 0;
    let demoFyDeleted = 0;
    let dayRecordsRelinked = 0;

    // Fiscal years are cleared LAST and differently from the flag-delete
    // tables: the Nepali BS calendar (bs_day_records) must survive untouched,
    // and opening-balance tables reference fiscal_years with ON DELETE
    // CASCADE, so a demo FY with such rows must not be deleted silently.
    for (const table of DEMO_DATA_TABLES) {
      if (table === 'fiscal_years') continue;
      const result = await pgPool.query(demoDataDeleteSql(table));
      removed[table] = result.rowCount || 0;
    }

    // Demo fiscal-year clear (is_demo = TRUE master rows only). Per FY:
    //  1. Abort that FY if real opening-balance rows (CASCADE target) exist.
    //  2. Delete the FY — bs_day_records.fiscal_year_id is ON DELETE SET NULL,
    //     so the Nepali calendar day rows are preserved with a nulled link.
    //  3. Re-link the preserved bs_day_records to any surviving fiscal year
    //     covering their AD date (inside the same transaction).
    if (getPgConnected()) {
      await withTransaction(async (client) => {
        const fyIds = await client.query(DEMO_FY_IDS_SELECT_SQL);
        for (const row of fyIds.rows) {
          const fyId = String(row.id);
          const osRes = await client.query(DEMO_FY_REFERENCE_COUNT_SQL, [fyId]);
          const obRes = await client.query(DEMO_FY_VENDOR_OB_COUNT_SQL, [fyId]);
          if ((osRes.rows[0]?.count || 0) > 0 || (obRes.rows[0]?.count || 0) > 0) {
            demoFySkipped += 1;
            continue;
          }
          // The snapshot is immutable for a real close. This transaction
          // deletes only rows owned by a demo fiscal year that is already
          // being removed, then immediately restores the default.
          await client.query(DEMO_BALANCE_PURGE_ON_SQL);
          const balanceRes = await client.query(DEMO_FY_BALANCE_DELETE_SQL, [fyId]);
          await client.query(DEMO_BALANCE_PURGE_OFF_SQL);
          removed['fiscal_year_balances'] =
            (removed['fiscal_year_balances'] || 0) + (balanceRes.rowCount || 0);
          const delRes = await client.query(DEMO_FY_DELETE_SQL, [fyId]);
          demoFyDeleted += delRes.rowCount || 0;
        }
        const relink = await client.query(DEMO_FY_RELINK_DAY_RECORDS_SQL);
        dayRecordsRelinked = relink.rowCount || 0;
      });
    }
    removed['fiscal_years'] = demoFyDeleted;

    // Re-hydrate the runtime caches so memory matches the database again.
    await withConnection((client) => hydrateOperationalData(client));

    setDataVersion(getDataVersion() + 1);
    sseClients.forEach((client) => {
      try {
        client.write(`data: ${JSON.stringify({ type: 'DEMO_DATA_CLEARED', dataVersion: getDataVersion(), timestamp: new Date().toISOString() })}\n\n`);
      } catch (_e) {}
    });

    const totalRemoved = Object.values(removed).reduce((a, b) => a + b, 0);
    const fyNote = demoFySkipped > 0
      ? ` ${demoFySkipped} demo fiscal year(s) were kept because real opening-balance rows reference them.`
      : '';
    return res.json({
      message: `Demo data only removed (${totalRemoved} rows where is_demo = TRUE). Real data, users, and branches are intact.${fyNote} The Nepali BS calendar is preserved (${dayRecordsRelinked} day record link(s) refreshed).`,
      removedRows: removed,
      totalRemoved,
      demoFiscalYearsDeleted: demoFyDeleted,
      demoFiscalYearsSkipped: demoFySkipped,
      bsDayRecordsRelinked: dayRecordsRelinked,
      userCount: users.length,
      superAdminCount: users.filter((u) => u.role === 'SUPER_ADMIN').length,
    });
  } catch (err: any) {
    console.error('Error clearing demo data:', err);
    res.status(500).json({ message: 'Failed to clear demo data: ' + (err?.message || err) });
    return;
  }

}

/** Forwarded from admin.routes.ts (get_companyProfile). */
/** Forwarded from admin.routes.ts (put_companyProfile). */
export async function put_companyProfile(req: any, res: Response): Promise<any> {
try {
    const next = { ...companyProfile, ...req.body } as CompanyProfile;

    // Reporting-calendar half of the save. `business_time_zone` is display and
    // export only, but it is immutable once the ledger has rows: business dates
    // are anchored to the zone they were posted in, so a silent move would make
    // the same instant carry two business dates (docs/dual-date-reporting-plan.md
    // §6). The other two settings may change at any time.
    //
    // Every refusal here carries a typed `code`: the settings card says what is
    // wrong and shows the code, instead of paraphrasing prose
    // (client/src/utils/reportingRefusal.ts is the one mapping).
    if (next.dualDateEnabled !== undefined && typeof next.dualDateEnabled !== 'boolean') {
      res.status(400).json({
        message: 'dualDateEnabled must be true or false.',
        code: 'INVALID_DUAL_DATE_FLAG',
      });
      return;
    }
    if (next.defaultCalendar !== undefined) {
      const mode = normalizeCalendarMode(next.defaultCalendar);
      if (!mode) {
        res.status(400).json({
          message: "defaultCalendar must be 'BS' or 'AD'.",
          code: 'INVALID_CALENDAR',
        });
        return;
      }
      next.defaultCalendar = mode;
    }
    if (next.businessTimeZone !== undefined) {
      if (!isValidTimeZone(next.businessTimeZone)) {
        res.status(400).json({
          message: `businessTimeZone "${next.businessTimeZone}" is not a known IANA time zone (for example Asia/Kathmandu, UTC or Europe/London).`,
          code: 'INVALID_TIME_ZONE',
        });
        return;
      }
      next.businessTimeZone = String(next.businessTimeZone).trim();
    }
    // The two calendar settings have to agree. An AD-only tenant has no BS
    // calendar to default into, so this pair is refused rather than silently
    // rewritten — a save that reports success while storing something else is
    // exactly what the operator cannot see.
    const currentCalendar = getCompanyCalendarSettings();
    const nextDual =
      next.dualDateEnabled === undefined ? currentCalendar.dualDateEnabled : next.dualDateEnabled;
    const nextDefault =
      next.defaultCalendar === undefined ? currentCalendar.defaultCalendar : next.defaultCalendar;
    if (!nextDual && nextDefault === 'BS') {
      res.status(400).json({
        message:
          'defaultCalendar cannot stay BS while dualDateEnabled is false: an AD-only tenant has no BS calendar. ' +
          'Send dualDateEnabled: false with defaultCalendar: "AD".',
        code: 'CALENDAR_REQUIRES_DUAL_DATES',
      });
      return;
    }
    const zoneError = await businessTimeZoneChangeError(next);
    if (zoneError) {
      res.status(zoneError.status).json({ message: zoneError.message, code: zoneError.code });
      return;
    }

    setCompanyProfile(next);
    if (!companyProfile.id) companyProfile.id = 'COMP-001';

    if (getPgConnected()) {
      await pgPool.query(COMPANY_PROFILE_UPSERT_SQL, companyProfileUpsertParams(companyProfile as CompanyProfile));
    }
    await logAuditEvent(req, 'UPDATE_COMPANY_PROFILE', 'MASTER_DATA', `Updated Company Master Details: ${companyProfile.name}`);
    setDataVersion(getDataVersion() + 1);
    res.json(companyProfile);
  } catch (err: any) {
    console.error('Error updating company profile:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/**
 * Refuse a business-time-zone change once the install has business
 * transactions. The database enforces the same rule in
 * `trg_company_business_time_zone_immutable`; this check exists so the operator
 * gets a 409 with the two zone names instead of a raw constraint violation.
 */
async function businessTimeZoneChangeError(
  next: CompanyProfile
): Promise<{ status: number; message: string; code: string } | null> {
  const currentZone = getCompanyCalendarSettings().businessTimeZone;
  const nextZone = next.businessTimeZone ? String(next.businessTimeZone).trim() : currentZone;
  if (nextZone === currentZone || !getPgConnected()) return null;
  const row = (await pgPool.query(HAS_BUSINESS_TRANSACTIONS_SQL)).rows[0];
  if (row?.hasTransactions !== true) return null;
  return {
    status: 409,
    code: 'TIME_ZONE_LOCKED',
    message:
      `businessTimeZone cannot change from ${currentZone} to ${nextZone}: this install already has ledger or business transactions, ` +
      'and business dates are anchored to the zone they were posted in. The setting stays editable until the first transaction is posted.',
  };
}

async function branchDefaultCostCenterError(defaultCostCenterId: unknown, branchId: string): Promise<string | null> {
  const id = typeof defaultCostCenterId === 'string' ? defaultCostCenterId.trim() : '';
  if (!id || !getPgConnected()) return null;
  const row = (await pgPool.query(BRANCH_DEFAULT_COST_CENTER_SQL, [id, branchId])).rows[0];
  return row
    ? null
    : 'The branch default cost centre must be an active centre for this branch (or a shared centre).';
}

/** Forwarded from admin.routes.ts (get_branches). */
export async function get_branches(req: any, res: Response): Promise<any> {
if (getPgConnected()) {
    try {
      const r = await pgPool.query(BRANCH_SELECT_SQL);
      res.json(r.rows);
      return;
    } catch (err) {
      console.error('Error querying branches from DB:', err);
    }
  }
  res.json(branches);

}

/** Forwarded from admin.routes.ts (post_branches). */
export async function post_branches(req: any, res: Response): Promise<any> {
try {
    const newBranch: Branch = {
      id: req.body.id || `br-${Date.now()}`,
      code: req.body.code || `BR-${Math.floor(100 + Math.random() * 900)}`,
      name: req.body.name || 'New Branch',
      location: req.body.location || 'Nepal',
      phone: req.body.phone || '',
      isHeadquarters: Boolean(req.body.isHeadquarters),
      active: req.body.active !== false,
      allowProcurement: req.body.allowProcurement !== false,
      allowWarehouseTransfer: req.body.allowWarehouseTransfer !== false,
      defaultCostCenterId:
        typeof req.body.defaultCostCenterId === 'string' && req.body.defaultCostCenterId.trim()
          ? req.body.defaultCostCenterId.trim()
          : null,
    };
    const costCenterError = await branchDefaultCostCenterError(
      newBranch.defaultCostCenterId,
      newBranch.id
    );
    if (costCenterError) return res.status(400).json({ message: costCenterError });
    const idx = branches.findIndex((b) => b.id === newBranch.id);
    setBranches(idx >= 0 ? withReplaced(branches, idx, newBranch) : withAppended(branches, newBranch));

    if (getPgConnected()) {
      await pgPool.query(BRANCH_UPSERT_SQL, branchUpsertParams(newBranch as Branch));
    }
    await logAuditEvent(req, 'CREATE_BRANCH', 'MASTER_DATA', `Created new branch ${newBranch.name} (${newBranch.code || newBranch.id})`);
    res.status(201).json(newBranch);
  } catch (err: any) {
    console.error('Error creating branch:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (put_Id). */
export async function put_Id(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const idx = branches.findIndex((b) => b.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Branch not found' });
    const costCenterError = await branchDefaultCostCenterError(req.body.defaultCostCenterId, id);
    if (costCenterError) return res.status(400).json({ message: costCenterError });
    setBranches(withReplaced(branches, idx, { ...branches[idx], ...req.body }));
    const b = branches[idx];

    if (getPgConnected()) {
      await pgPool.query(BRANCH_UPDATE_SQL, branchUpdateParams({ ...branches[idx], ...req.body, id }));
    }
    await logAuditEvent(req, 'UPDATE_BRANCH', 'MASTER_DATA', `Updated branch details for ${b.name} (${b.id})`);
    res.json(b);
  } catch (err: any) {
    console.error('Error updating branch:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (delete_Id). */
export async function delete_Id(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const br = branches.find((b) => b.id === id);
    setBranches(branches.filter((b) => b.id !== id));

    if (getPgConnected()) {
      await pgPool.query(BRANCH_DELETE_SQL, [id]);
    }
    await logAuditEvent(req, 'DELETE_BRANCH', 'MASTER_DATA', `Deleted branch ${br?.name || id}`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting branch:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (get_users). */
/** Staff logins are created with HR Self Service and may only hold staff roles. */
const STAFF_LOGIN_ROLES = new Set([
  'HR_SELF_SERVICE',
  'HR_MANAGER',
  'HR_OFFICER',
  'BRANCH_MANAGER',
  'INVENTORY_MANAGER',
  'ACCOUNTANT',
  'PROCUREMENT_OFFICER',
  'FIELD_TECHNICIAN',
  'FRONT_DESK',
  'AUDITOR',
]);

const ADMINISTRATOR_ROLES = new Set(['SUPER_ADMIN', 'HEAD_OFFICE_ADMIN']);

/** Returns the employee linked to a login. A null result means a system account. */
async function linkedEmployeeOf(userId: string): Promise<{ id: string; employeeCode: string } | null> {
  if (!getPgConnected()) return null;
  const row = (await pgPool.query(USER_LINKED_EMPLOYEE_SQL, [userId])).rows[0];
  return row || null;
}

/** Forwarded from admin.routes.ts (post_users). */
export async function post_users(req: any, res: Response): Promise<any> {
try {
    const actorRole = String((req as any).user?.role || '');
    if (actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can create a system account.' });
    }
    let role: string;
    try {
      role = validateRole(req.body?.role);
    } catch (err: any) {
      return res.status(400).json({ message: err?.message || 'Choose a valid role.' });
    }
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name || !email) {
      return res.status(400).json({ message: 'Name and e-mail are required.' });
    }
    const id = req.body?.id || `usr-${crypto.randomUUID()}`;
    const branchId = typeof req.body?.branchId === 'string' ? req.body.branchId.trim() : '';
    if (!branchId) {
      return res.status(400).json({ message: 'A primary branch is required for a system account.' });
    }
    const allowedBranchIds = Array.isArray(req.body?.allowedBranchIds)
      ? req.body.allowedBranchIds.filter((value: unknown) => typeof value === 'string' && value.trim())
      : [];
    if (allowedBranchIds.length === 0) {
      return res.status(400).json({ message: 'Choose at least one allowed branch for a system account.' });
    }
    const temporaryPassword = crypto.randomBytes(12).toString('base64url').slice(0, 14);
    let newUser: any;
    try {
      if (getPgConnected()) {
        newUser = (
          await pgPool.query(USER_INSERT_TEMP_PASSWORD_SQL, [
            id,
            email,
            hashPassword(temporaryPassword),
            name,
            role,
            branchId,
            allowedBranchIds,
          ])
        ).rows[0];
      }
    } catch (err: any) {
      if (err?.code === '23505') {
        return res.status(409).json({ message: `A login already exists for ${email}.` });
      }
      throw err;
    }
    if (!newUser) {
      newUser = {
        id,
        email,
        name,
        role,
        branchId,
        allowedBranchIds,
        canSwitchUser: false,
        mustChangePassword: true,
        status: 'active',
      };
    }
    const idx = users.findIndex((u) => u.id === newUser.id || u.email === newUser.email);
    setUsers(idx >= 0 ? withReplaced(users, idx, newUser as User) : withAppended(users, newUser as User));
    await rememberSessionVersion(newUser as User);
    await logAuditEvent(req, 'CREATE_USER', 'AUTH', `Created system account ${name} (${email}) - Role: ${role}`);
    res.status(201).json({ ...newUser, temporaryPassword });
  } catch (err: any) {
    console.error('Error creating system account:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (put_Id2). */
export async function put_Id2(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const actorRole = String((req as any).user?.role || '');
    const idx = users.findIndex((u) => u.id === id);
    let existing: any = idx !== -1 ? users[idx] : null;
    if (!existing && getPgConnected()) {
      const r = await pgPool.query(USER_BY_ID_SQL, [id]);
      if (r.rows.length > 0) existing = r.rows[0];
    }
    if (!existing) return res.status(404).json({ message: 'User not found' });

    const existingRole = existing.role;
    const linkedEmployee = await linkedEmployeeOf(id);
    const isStaffAccount = Boolean(linkedEmployee || existing.employeeId);
    if (!isStaffAccount && actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can change a system account.' });
    }
    let role: string;
    try {
      role = req.body.role !== undefined ? validateRole(req.body.role) : existingRole;
    } catch (err: any) {
      return res.status(400).json({ message: err?.message || 'Choose a valid role.' });
    }
    if (ADMINISTRATOR_ROLES.has(existingRole) && actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can change an administrator account.' });
    }
    if (isStaffAccount) {
      if (
        req.body.name !== undefined &&
        String(req.body.name).trim() !== String(existing.name || '').trim()
      ) {
        return res.status(400).json({
          message: 'The employee record owns the name of a staff login. Change it on the employee record.',
        });
      }
      if (
        req.body.email !== undefined &&
        String(req.body.email).trim().toLowerCase() !== String(existing.email || '').toLowerCase()
      ) {
        return res.status(400).json({
          message: 'The employee record owns the e-mail of a staff login. Change it on the employee record.',
        });
      }
      if (!STAFF_LOGIN_ROLES.has(role) && role !== existingRole) {
        return res.status(400).json({
          message: 'Staff accounts can only hold staff roles. Create a system account for an administrator login.',
        });
      }
      if (actorRole !== 'SUPER_ADMIN' && actorRole !== 'HEAD_OFFICE_ADMIN') {
        if (role !== 'HR_SELF_SERVICE' || existingRole !== 'HR_SELF_SERVICE') {
          return res.status(403).json({
            message: 'Only a Super Admin or Sub Super Admin can assign staff roles. An HR Manager may assign HR Self Service only.',
          });
        }
      }
    }
    const updatedUser = {
      ...existing,
      ...req.body,
      id,
      name: isStaffAccount
        ? existing.name
        : req.body.name !== undefined
          ? req.body.name
          : existing.name,
      email: isStaffAccount
        ? existing.email
        : req.body.email !== undefined
          ? String(req.body.email).trim().toLowerCase()
          : existing.email,
      role,
      branchId: req.body.branchId !== undefined ? req.body.branchId : existing.branchId,
      allowedBranchIds:
        req.body.allowedBranchIds !== undefined ? req.body.allowedBranchIds : existing.allowedBranchIds,
      canSwitchUser:
        req.body.canSwitchUser !== undefined ? req.body.canSwitchUser : existing.canSwitchUser,
    };
    if (req.body.password) updatedUser.password = hashPassword(String(req.body.password));
    if (idx !== -1) setUsers(withReplaced(users, idx, updatedUser));

    if (getPgConnected()) {
      await pgPool.query(USER_UPDATE_SQL, userUpdateParams(updatedUser as User, req.body.password ? updatedUser.password : null));
    }
    await rememberSessionVersion(updatedUser as User);
    await logAuditEvent(req, 'UPDATE_USER', 'AUTH', `Updated user account ${updatedUser.name} (${updatedUser.email})`);
    const { password: _, ...userWithoutPass } = updatedUser;
    res.json(userWithoutPass);
  } catch (err: any) {
    console.error('Error updating user:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (delete_Id2). */
export async function delete_Id2(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const actorRole = String((req as any).user?.role || '');
    const idx = users.findIndex((u) => u.id === id);
    let existing: any = idx !== -1 ? users[idx] : null;
    if (!existing && getPgConnected()) {
      const r = await pgPool.query(USER_BY_ID_SQL, [id]);
      if (r.rows.length > 0) existing = r.rows[0];
    }
    if (!existing) return res.status(404).json({ message: 'User not found' });
    const linkedEmployee = await linkedEmployeeOf(id);
    if (linkedEmployee) {
      return res.status(409).json({
        message: `This is the login for employee ${linkedEmployee.employeeCode}. Staff accounts cannot be deleted. Deactivate the employee or complete offboarding instead.`,
      });
    }
    if (actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can delete a system account.' });
    }
    let deletedEmail = existing.email || '';
    let deletedName = existing.name || '';
    if (idx !== -1) {
      setUsers(users.filter((_, i) => i !== idx));
    }
    if (getPgConnected()) {
      const r = await pgPool.query(USER_DELETE_SQL, [id]);
      if (r.rows.length > 0) {
        deletedEmail = r.rows[0].email;
        deletedName = r.rows[0].name;
      }
    }
    await revokeSessionVersion(id);
    await logAuditEvent(req, 'DELETE_USER', 'AUTH', `Deleted system account ${deletedName || id} (${deletedEmail || id})`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting user:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (post_resetPassword). */
export async function post_resetPassword(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const { newPassword } = req.body;
    if (!newPassword || newPassword.trim().length < 3) {
      res.status(400).json({ message: 'New password must be at least 3 characters long.' });
      return;
    }
    const actorRole = String((req as any).user?.role || '');
    const userIdx = users.findIndex((u) => u.id === id);
    let existing: any = userIdx !== -1 ? users[userIdx] : null;
    if (!existing && getPgConnected()) {
      const r = await pgPool.query(USER_BY_ID_SQL, [id]);
      if (r.rows.length > 0) existing = r.rows[0];
    }
    if (!existing) return res.status(404).json({ message: 'User not found' });
    const linkedEmployee = await linkedEmployeeOf(id);
    if (!linkedEmployee && actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can reset the password of a system account.' });
    }
    if (ADMINISTRATOR_ROLES.has(existing.role) && actorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ message: 'Only a Super Admin can reset an administrator password.' });
    }

    if (userIdx !== -1) {
      users[userIdx].password = hashPassword(newPassword.trim());
    }

    let targetEmail = existing.email || id;
    let targetName = existing.name || id;

    if (getPgConnected()) {
      const r = await pgPool.query(USER_RESET_PASSWORD_SQL, [hashPassword(newPassword.trim()), id]);
      if (r.rows.length > 0) {
        targetEmail = r.rows[0].email;
        targetName = r.rows[0].name;
      }
    }
    if (userIdx !== -1) await rememberSessionVersion(users[userIdx]);
    else await revokeSessionVersion(id);
    await logAuditEvent(req, 'RESET_USER_PASSWORD', 'AUTH', `Password reset for user account ${targetName} (${targetEmail})`);

    const userWithoutPass = userIdx !== -1 ? (({ password, ...rest }) => rest)(users[userIdx]) : { id, email: targetEmail, name: targetName };
    res.json({
      success: true,
      message: `Password for ${targetName} (${targetEmail}) has been successfully updated.`,
      user: userWithoutPass,
    });
  } catch (err: any) {
    console.error('Error resetting user password:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (post_fixedAssets). */
export async function post_fixedAssets(req: any, res: Response): Promise<any> {
try {
    const asOfDateAD = businessDateAD();
    let assetsToUpdate = assetRegister;
    if (getPgConnected()) {
      const result = await pgPool.query(ASSET_RECALC_SELECT_SQL);
      assetsToUpdate = result.rows as Asset[];
    }

    for (const asset of assetsToUpdate) {
      const values = calculateFixedAssetValues({ ...asset, asOfDateAD });
      asset.accumulatedDepreciation = values.accumulatedDepreciation;
      asset.netBookValue = values.netBookValue;
      if (getPgConnected()) {
        await pgPool.query(ASSET_RECALC_UPDATE_SQL, [values.accumulatedDepreciation, values.netBookValue, asset.id]);
      }
    }
    await logAuditEvent(req, 'RECALCULATE_FIXED_ASSETS', 'SYSTEM', `Recalculated ${assetsToUpdate.length} fixed asset record(s) as of ${asOfDateAD}.`);
    res.json({ updated: assetsToUpdate.length, message: `Recalculated ${assetsToUpdate.length} fixed asset record(s) as of ${asOfDateAD}.` });
  } catch (error: any) {
    console.error('Error recalculating fixed assets:', error);
    res.status(500).json({ message: `Unable to recalculate fixed assets: ${error.message}` });
  }

}

/** Forwarded from admin.routes.ts (post_liveStock). */
export async function post_liveStock(req: any, res: Response): Promise<any> {
try {
    const latestByStock = new Map<string, { quantityAfter: number; timestampAD: string }>();
    transactionLogs
      .filter((log) => log.changeType !== 'DAMAGE')
      .forEach((log) => {
        const key = `${log.productId}:${log.branchId}`;
        const previous = latestByStock.get(key);
        if (!previous || String(log.timestampAD) > previous.timestampAD) {
          latestByStock.set(key, { quantityAfter: Number(log.quantityAfter) || 0, timestampAD: String(log.timestampAD) });
        }
      });

    let updated = 0;
    if (getPgConnected()) {
      const result = await pgPool.query(LIVE_STOCK_RECALC_SQL);
      updated = result.rowCount || 0;
    } else {
      inventoryStock.forEach((stock) => {
        const latest = latestByStock.get(`${stock.productId}:${stock.branchId}`);
        if (latest) {
          stock.quantityOnHand = Math.max(0, latest.quantityAfter);
          stock.lastUpdated = new Date().toISOString();
          updated += 1;
        }
      });
    }
    await logAuditEvent(req, 'RECALCULATE_LIVE_STOCK', 'SYSTEM', `Recalculated ${updated} live stock balance(s) from the latest non-damage transaction.`);
    res.json({ updated, message: `Recalculated ${updated} live stock balance(s) from transaction history.` });
  } catch (error: any) {
    console.error('Error recalculating live stock:', error);
    res.status(500).json({ message: `Unable to recalculate live stock: ${error.message}` });
  }

}

/**
 * Forwarded from admin.routes.ts (post_ledgerBalances).
 *
 * Backfills true quantity_before / quantity_after on every movement-ledger row
 * by replaying the signed quantity_changed delta per (product, branch) in
 * chronological order. Historical rows were written with placeholder balances
 * (before = 0, after = |changed|), which the ledger UI rendered as a fake
 * "Qty Before" of 0; because quantity_changed is a faithful delta for every
 * change_type (see replayLedgerBalances for the pool routing), the true
 * balances are fully recoverable. The pass is idempotent — replaying an
 * already-correct ledger reproduces the same values — and it runs entirely
 * from the row deltas, so it is correct even for rows whose absolute balances
 * are wrong. Guarded to PostgreSQL: there is no persistent ledger to repair in
 * demo mode, and the in-memory mirror rows already carry true balances.
 */
export async function post_ledgerBalances(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) {
    return res.json({ updated: 0, message: 'PostgreSQL is unavailable — the in-memory ledger already carries true balances, nothing to backfill.' });
  }
  try {
    const select = await pgPool.query(LEDGER_BALANCE_SELECT_SQL);
    const rows = (select.rows || []) as LedgerReplayRow[];
    const { updates, skipped } = replayLedgerBalances(rows);

    let updated = 0;
    if (updates.length > 0) {
      await withTransaction(async (client) => {
        for (const update of updates) {
          const result = await client.query(LEDGER_BALANCE_UPDATE_SQL, ledgerBalanceUpdateParams(update));
          updated += result.rowCount || 0;
        }
      });
    }

    await logAuditEvent(req, 'BACKFILL_LEDGER_BALANCES', 'SYSTEM', `Reconstructed before/after balances for ${updated} movement-ledger row(s) by replaying signed deltas${skipped ? ` (${skipped} row(s) skipped: no product/branch)` : ''}.`);
    res.json({ updated, skipped, message: `Reconstructed true before/after balances for ${updated} movement-ledger row(s).${skipped ? ` ${skipped} row(s) skipped (no product/branch to group under).` : ''} Idempotent — safe to re-run.` });
  } catch (error: any) {
    console.error('Error backfilling ledger balances:', error);
    res.status(500).json({ message: `Unable to backfill ledger balances: ${error.message}` });
  }
}

/**
 * Forwarded from admin.routes.ts (post_serialRegisterBackfill).
 *
 * SER-2 / D3: the serial register used to converge on every boot. That hid
 * unregistered legacy units (a restart silently created their rows) and let a
 * boot-time pass rewrite statuses nobody asked it to touch. The pass is now
 * this explicit SUPER_ADMIN action, idempotent and reporting what it changed;
 * boot only logs a pointer here. PostgreSQL is required because the legacy
 * sources are documents, not the in-memory mirror.
 */
export async function post_serialRegisterBackfill(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) {
    return res.status(503).json({
      message: 'PostgreSQL is unavailable — the serial register can only be reconciled from the stored documents while the database is connected.',
    });
  }
  try {
    const result = await backfillSerialLog(pgPool);
    await logAuditEvent(
      req,
      'BACKFILL_SERIAL_REGISTER',
      'INVENTORY_AUDIT',
      `Serial register reconcile: ${result.converged} unique serial(s) resolved, ${result.inserted} inserted, ${result.upgraded} upgraded, ${result.skipped} skipped (stale reference or changed during the pass).`
    );
    res.json({
      ...result,
      message:
        result.converged === 0
          ? 'No legacy serial sources were found; the register is unchanged.'
          : `Reconciled ${result.converged} unique serial(s): ${result.inserted} inserted, ${result.upgraded} upgraded` +
            (result.skipped > 0 ? `, ${result.skipped} skipped (stale reference or changed during the pass).` : '.') +
            ' Idempotent — safe to re-run.',
    });
  } catch (error: any) {
    console.error('Error reconciling the serial register:', error);
    res.status(500).json({ message: `Unable to reconcile the serial register: ${error.message}` });
  }
}

/** Forwarded from admin.routes.ts (post_bsDayRecords). */
export async function post_bsDayRecords(req: any, res: Response): Promise<any> {
try {
    let pgSynced = false;
    let regeneratedRecords = 0;
    let sourceYears = inMemoryBsCalendarYears;

    if (getPgConnected()) {
      const cfgRes = await pgPool.query(BS_CALENDAR_YEARS_SELECT_SQL);
      if (cfgRes.rows.length > 0) sourceYears = cfgRes.rows;

      await withTransaction(async (client) => {
        // Delete stale rows for every configured year, then rebuild from config.
        const yearList = sourceYears.map((y: any) => Number(y.yearBS));
        await client.query(BS_DAY_RECORDS_DELETE_BY_YEARS_SQL, [yearList]);

        let count = 0;
        for (const y of sourceYears) {
          const yearBS = Number(y.yearBS);
          const daysInMonths = Array.isArray(y.daysInMonths) && y.daysInMonths.length === 12
            ? y.daysInMonths
            : y.daysInMonths;
          const records = buildBsDayRecordsForYear(yearBS, daysInMonths, String(y.startAD));
          for (const rec of records) {
            await client.query(BS_DAY_RECORD_UPSERT_WITH_FY_SQL, bsDayRecordParams(rec));
          }
          count += records.length;
        }
        regeneratedRecords = count;
      });
      await pgPool.query(BS_MONTHS_REBUILD_SQL);
      invalidateBsMonthDimension();
      pgSynced = true;
    }

    // Refresh the in-memory fallback cache with the same config.
    const memMap = new Map<number, { yearBS: number; daysInMonths: number[]; startAD: string }>();
    for (const m of inMemoryBsCalendarYears) memMap.set(m.yearBS, m);
    setInMemoryBsCalendarYears(Array.from(memMap.values()).sort((a, b) => a.yearBS - b.yearBS));
    generateInMemoryBsDayRecords();
    if (regeneratedRecords === 0) {
      regeneratedRecords = inMemoryBsDayRecords.length;
    }

    await logAuditEvent(req, 'RECALCULATE_BS_DAY_RECORDS', 'SYSTEM', `Regenerated ${regeneratedRecords} BS day-by-day lookup record(s) from configured calendar years.`);
    res.json({
      success: true,
      pgSynced,
      years: sourceYears.length,
      regeneratedRecords,
      message: pgSynced
        ? `Rebuilt ${regeneratedRecords} BS day-by-day lookup record(s) across ${sourceYears.length} configured year(s) from the calendar configuration.`
        : `Rebuilt ${regeneratedRecords} BS day-by-day lookup record(s) in the in-memory calendar only — PostgreSQL was unreachable.`,
    });
  } catch (error: any) {
    console.error('Error rebuilding BS day records:', error);
    res.status(500).json({ message: `Unable to rebuild BS day records: ${error.message}` });
  }

}

/** Forwarded from admin.routes.ts (post_fiscalYearLinks). */
export async function post_fiscalYearLinks(req: any, res: Response): Promise<any> {
try {
    if (!getPgConnected()) {
      res.status(503).json({ message: 'PostgreSQL is required for fiscal-year link repair.' });
      return;
    }

    const results: Record<string, number> = {};
    let totalFixed = 0;

    await withTransaction(async (client) => {
      for (const entry of FISCAL_YEAR_LINK_TARGETS) {
        // Only attempt when the column exists (older schemas may not have it).
        const colCheck = await client.query(COLUMN_EXISTS_SQL, [entry.table, entry.column]);
        if (colCheck.rowCount === 0) {
          results[entry.table] = 0;
          continue;
        }

        const result = await client.query(buildFiscalYearLinkRepairSql(entry));
        results[entry.table] = result.rowCount || 0;
        totalFixed += results[entry.table];
      }
    });

    await logAuditEvent(
      req,
      'REPAIR_FISCAL_YEAR_LINKS',
      'FISCAL_YEAR',
      `Repaired fiscal-year links: ${totalFixed} row(s) re-linked across ${Object.values(results).filter((n) => n > 0).length} table(s).`
    );
    res.json({
      success: true,
      totalFixed,
      perTable: results,
      message: `Repaired ${totalFixed} fiscal-year link(s) across the database.`,
    });
  } catch (error: any) {
    console.error('Error repairing fiscal-year links:', error);
    res.status(500).json({ message: `Unable to repair fiscal-year links: ${error.message}` });
  }

}

/** Forwarded from admin.routes.ts (get_documentNumberConfigs). */
export async function get_documentNumberConfigs(req: any, res: Response): Promise<any> {
try {
    const result = await pgPool.query(DOC_NUMBER_CONFIGS_SELECT_SQL);
    if (result.rows.length > 0) {
      setDocNumberConfigs(result.rows);
      res.json(result.rows);
      return;
    }
  } catch (e: any) {
    if (e?.code !== 'ECONNREFUSED' && !e?.message?.includes('ECONNREFUSED')) {
      console.warn('PostgreSQL document_number_configs read notice:', e.message);
    }
  }
  res.json(docNumberConfigs);

}

/** Forwarded from admin.routes.ts (put_Id3). */
/** Forwarded from admin.routes.ts (put_documentNumberConfigs). */
export async function put_documentNumberConfigs(req: any, res: Response): Promise<any> {
const configs: DocumentNumberConfig[] = req.body;
  if (Array.isArray(configs)) {
    for (const cfg of configs) {
      try {
        await pgPool.query(DOC_NUMBER_CONFIG_UPSERT_SQL, docNumberConfigUpsertParams(cfg));
      } catch (e: any) {
        console.error(`PostgreSQL bulk update document_number_configs failed for ${cfg.id}:`, e?.message || e);
      }
    }
    setDocNumberConfigs(configs);
  }
  // Sync-audit improvement #2: other tabs' cached doc-number configs must
  // not go stale after a bulk renumber-config edit. MASTER_DATA has no
  // dedicated client state beyond these configs, so it is the domain the
  // full-refresh path already treats as "re-pull master slices".
  if (Array.isArray(configs)) {
    broadcastChange({ type: 'DOC_NUMBER_UPDATED', entity: 'MASTER_DATA' });
  }
  res.json(docNumberConfigs);

}

function docNumberConfigCode(value: unknown): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,19}$/.test(code)) {
    throw new ApiError(
      400,
      'A document-type id is required: 1–20 letters, digits, hyphens or underscores.'
    );
  }
  return code;
}

function documentNumberConfigFields(body: Record<string, any>) {
  const documentType = String(body.documentType ?? '').trim().slice(0, 150);
  if (!documentType) throw new ApiError(400, 'A document-type name is required.');
  const prefix = String(body.prefix ?? '').trim().toUpperCase().slice(0, 50);
  if (!prefix) throw new ApiError(400, 'A document-type prefix is required.');
  const notes = String(body.notes ?? '').trim().slice(0, 500);
  return { documentType, prefix, notes };
}

/** POST /api/document-number-configs — create one numbering series. */
export async function post_documentNumberConfig(req: any, res: Response): Promise<any> {
  const id = docNumberConfigCode(req.body?.id);
  const fields = documentNumberConfigFields(req.body || {});
  if (getPgConnected()) {
    const existing = await pgPool.query(DOC_NUMBER_CONFIG_BY_ID_SQL, [id]);
    if (existing.rows[0]) throw new ApiError(409, `Document type '${id}' already exists.`);
    await pgPool.query(DOC_NUMBER_CONFIG_INSERT_SQL, [id, fields.documentType, fields.prefix, fields.notes]);
  } else if (docNumberConfigs.some((cfg) => cfg.id === id)) {
    throw new ApiError(409, `Document type '${id}' already exists.`);
  }
  const row = getPgConnected()
    ? (await pgPool.query(DOC_NUMBER_CONFIG_BY_ID_SQL, [id])).rows[0]
    : {
        id,
        documentType: fields.documentType,
        prefix: fields.prefix,
        suffix: '',
        minDigits: 4,
        startingNumber: 1,
        nextNumber: 1,
        resetEveryFiscalYear: true,
        notes: fields.notes,
      };
  setDocNumberConfigs(
    [...docNumberConfigs.filter((cfg) => cfg.id !== id), row].sort((a, b) => a.id.localeCompare(b.id))
  );
  broadcastChange({ type: 'DOC_NUMBER_UPDATED', entity: 'MASTER_DATA' });
  await logAuditEvent(
    req,
    'CREATE_DOCUMENT_NUMBER_CONFIG',
    'MASTER_DATA',
    `Created document type ${id} (${fields.prefix})`
  );
  return res.status(201).json(row);
}

/** PATCH /api/document-number-configs/:id — edit label/prefix without resetting the counter. */
export async function patch_documentNumberConfig(req: any, res: Response): Promise<any> {
  const id = docNumberConfigCode(req.params?.id);
  const fields = documentNumberConfigFields(req.body || {});
  const existing = getPgConnected()
    ? (await pgPool.query(DOC_NUMBER_CONFIG_BY_ID_SQL, [id])).rows[0]
    : docNumberConfigs.find((cfg) => cfg.id === id);
  if (!existing) throw new ApiError(404, 'Document type not found.');
  if (getPgConnected()) {
    await pgPool.query(DOC_NUMBER_CONFIG_DETAILS_UPDATE_SQL, [
      fields.documentType,
      fields.prefix,
      fields.notes,
      id,
    ]);
  }
  const row = getPgConnected()
    ? (await pgPool.query(DOC_NUMBER_CONFIG_BY_ID_SQL, [id])).rows[0]
    : { ...existing, ...fields };
  setDocNumberConfigs(docNumberConfigs.map((cfg) => (cfg.id === id ? row : cfg)));
  broadcastChange({ type: 'DOC_NUMBER_UPDATED', entity: 'MASTER_DATA' });
  await logAuditEvent(
    req,
    'UPDATE_DOCUMENT_NUMBER_CONFIG',
    'MASTER_DATA',
    `Updated document type ${id} (${fields.prefix})`
  );
  return res.json(row);
}

/** Forwarded from admin.routes.ts (post_generateNext). */
export async function post_generateNext(req: any, res: Response): Promise<any> {
const { docTypeId, autoIncrement } = req.body;

  // C2 pattern: claim the sequence atomically from the DB counter
  // (UPDATE ... next_number = next_number + 1 RETURNING) so two concurrent
  // preview/increment requests can never observe the same number. A read-only
  // preview (autoIncrement === false) reads the counter without claiming it.
  // Any DB failure or missing configuration is a refusal — never a random or
  // legacy fallback number.
  let config: any;
  if (autoIncrement !== false) {
    let claimed: any;
    try {
      claimed = await pgPool.query(DOC_NUMBER_CONFIG_CLAIM_SQL, [docTypeId]);
    } catch (e: any) {
      console.error('PostgreSQL atomic claim document_number_config failed:', docTypeId, e?.message || e);
      throw new ApiError(503, `Document number sequence ${docTypeId} is unavailable; no number was issued.`);
    }
    const row = claimed.rows[0];
    if (!row) {
      throw new ApiError(404, `Document number sequence ${docTypeId} is not configured; no number was issued.`);
    }
    const seqNum = Number(row.next_number_before);
    if (!Number.isInteger(seqNum) || seqNum <= 0) {
      throw new ApiError(503, `Document number sequence ${docTypeId} returned no legal number; no number was issued.`);
    }
    const paddedNum = String(seqNum).padStart(Number(row.min_digits) || 4, '0');
    const idx = docNumberConfigs.findIndex((c) => c.id === docTypeId);
    if (idx !== -1) docNumberConfigs[idx].nextNumber = Number(row.next_number_after);
    return res.json({ documentNumber: `${row.prefix || ''}${paddedNum}${row.suffix || ''}`, seqNum });
  }

  try {
    const dbRes = await pgPool.query(DOC_NUMBER_CONFIG_BY_ID_SQL, [docTypeId]);
    config = dbRes.rows[0] || docNumberConfigs.find((c) => c.id === docTypeId);
  } catch (e: any) {
    throw new ApiError(503, `Document number sequence ${docTypeId} is unavailable; no number was issued.`);
  }
  if (!config) {
    throw new ApiError(404, `Document number sequence ${docTypeId} is not configured; no number was issued.`);
  }

  const seqNum = Number(config.nextNumber);
  if (!Number.isInteger(seqNum) || seqNum <= 0) {
    throw new ApiError(503, `Document number sequence ${docTypeId} returned no legal number; no number was issued.`);
  }
  const paddedNum = String(seqNum).padStart(config.minDigits || 4, '0');
  res.json({ documentNumber: `${config.prefix || ''}${paddedNum}${config.suffix || ''}`, seqNum });

}

/** Forwarded from admin.routes.ts (post_resetCounter). */
export async function post_resetCounter(req: any, res: Response): Promise<any> {
const { docTypeId, newStartNumber } = req.body;
  const idx = docNumberConfigs.findIndex((c) => c.id === docTypeId);
  const startNum = newStartNumber !== undefined ? Number(newStartNumber) : (idx !== -1 ? docNumberConfigs[idx].startingNumber : 1);

  if (!Number.isInteger(startNum) || startNum <= 0) {
    throw new ApiError(400, 'The reset counter must be a positive whole number.');
  }
  let updated: any;
  try {
    updated = await pgPool.query(DOC_NUMBER_CONFIG_INCREMENT_SQL, [startNum, docTypeId]);
  } catch (e: any) {
    console.error('PostgreSQL reset counter document_number_config failed:', docTypeId, e?.message || e);
    throw new ApiError(503, `Document number sequence ${docTypeId} could not be reset; nothing changed.`);
  }
  if (!updated.rowCount) {
    throw new ApiError(404, `Document number sequence ${docTypeId} is not configured; nothing changed.`);
  }

  if (idx !== -1) {
    docNumberConfigs[idx].nextNumber = startNum;
  }

  res.json({ status: 'ok', docTypeId, nextNumber: startNum });

}

/** Forwarded from admin.routes.ts (get_fiscalYears). */
export async function get_fiscalYears(req: any, res: Response): Promise<any> {
try {
    const result = await pgPool.query(FY_LIST_SQL);
    if (result.rows.length > 0) {
      res.json(result.rows);
      return;
    }
  } catch (e: any) {
    if (e?.code !== 'ECONNREFUSED' && !e?.message?.includes('ECONNREFUSED')) {
      console.warn('PostgreSQL fiscal_years read notice:', e.message);
    }
  }
  res.json(fiscalYears);

}

/** Forwarded from admin.routes.ts (post_fiscalYears). */
export async function post_fiscalYears(req: any, res: Response): Promise<any> {
const { code, startDateAD, endDateAD, startDateBS, endDateBS } = req.body || {};

  if (![code, startDateAD, endDateAD, startDateBS, endDateBS].every((v) => typeof v === 'string' && v.trim())) {
    res.status(400).json({ message: 'Fiscal year code and all BS/AD period dates are required.' });
    return;
  }
  if (Number.isNaN(Date.parse(startDateAD)) || Number.isNaN(Date.parse(endDateAD)) || startDateAD > endDateAD) {
    res.status(400).json({ message: 'Enter a valid AD period with an end date on or after the start date.' });
    return;
  }

  const cleanCode = code.trim();
  // BS dates are mandatory and server-authoritative where the calendar is
  // seeded: derive the period's BS dates from bs_day_records for the AD
  // boundaries; the client's values only apply for unseeded boundary days
  // (e.g. a future FY start beyond the seeded calendar).
  //
  // A label that is not a BS date at all is refused here rather than stored: on
  // a fresh install (demo data cleared, calendar not yet extended) these fields
  // are hand-typed, and an unparseable label used to be persisted verbatim and
  // then be impossible to tell apart from a calendar-derived one.
  const typedStartBS = startDateBS.trim();
  const typedEndBS = endDateBS.trim();
  if (!parseBsLabel(typedStartBS) || !parseBsLabel(typedEndBS)) {
    return res.status(400).json({
      message: 'BS dates must be written as YYYY-MM-DD (e.g. the BS year you are opening, then -04-01 for Shrawan 1).',
    });
  }

  const startDay = await findBsDayRecordForAdDate(String(startDateAD).split('T')[0]);
  const endDay = await findBsDayRecordForAdDate(String(endDateAD).split('T')[0]);
  const startFromCalendar = Boolean(startDay.found && startDay.record?.bsDate);
  const endFromCalendar = Boolean(endDay.found && endDay.record?.bsDate);
  const resolvedStartBS = startFromCalendar ? `${startDay.record!.bsDate} BS` : typedStartBS;
  const resolvedEndBS = endFromCalendar ? `${endDay.record!.bsDate} BS` : typedEndBS;

  // "Provisional" is the honest answer to "is this label verified?": a label
  // the calendar produced for a year whose Baishakh 1 was itself derived (or a
  // label the operator typed because no day record exists) has not been checked
  // against the published patro. Storing that fact on the year is what lets the
  // wizard say so now and the integrity audit clear it later, instead of a
  // label silently looking verified because it happens to be well-formed.
  const unverifiedYears: number[] = [];
  try {
    const yearRows = (await pgPool.query(BS_CALENDAR_YEARS_SELECT_SQL)).rows as Array<{
      yearBS: number;
      startAdSource?: string | null;
      isProvisional?: boolean | null;
    }>;
    const flags = new Map(yearRows.map((row) => [Number(row.yearBS), row]));
    for (const yearBS of bsYearsSpannedBy(resolvedStartBS, resolvedEndBS)) {
      const flag = flags.get(yearBS);
      if (!flag || flag.isProvisional === true || flag.startAdSource === 'estimated') {
        unverifiedYears.push(yearBS);
      }
    }
  } catch (_err) {
    // The calendar itself was just read for the boundary days; an unreadable
    // year table means the labels cannot be vouched for, so nothing is marked
    // verified on a guess.
    unverifiedYears.push(...bsYearsSpannedBy(resolvedStartBS, resolvedEndBS));
  }
  const missingDayRecords = [
    startFromCalendar ? null : String(startDateAD).split('T')[0],
    endFromCalendar ? null : String(endDateAD).split('T')[0],
  ].filter((value): value is string => Boolean(value));
  const provisionalReasons: string[] = [];
  if (missingDayRecords.length > 0) {
    provisionalReasons.push(
      `no BS day record for ${missingDayRecords.join(' and ')}, so the BS labels were taken from what you typed`
    );
  }
  if (unverifiedYears.length > 0) {
    provisionalReasons.push(
      `BS ${unverifiedYears.join(', ')} ${unverifiedYears.length === 1 ? 'is' : 'are'} not verified against the published patro`
    );
  }
  const isProvisional = provisionalReasons.length > 0;
  const conventionOk = isStandardNepaliFiscalPeriod(resolvedStartBS, resolvedEndBS);
  const periodWarning =
    conventionOk === false
      ? 'Nepali fiscal years run Shrawan 1 to Ashadh end; this period does not. It can still be created, but reports will label a non-standard period.'
      : null;
  try {
    // Prevent overlapping fiscal periods so every AD date belongs to exactly one
    // fiscal year (the assign_fiscal_year_id_from_date trigger relies on this).
    const overlapCheck = await pgPool.query(
      FY_OVERLAP_CHECK_SQL,
      [startDateAD, endDateAD]
    );
    if (overlapCheck.rows[0]) {
      return res.status(409).json({
        message: `The new period overlaps with FY ${overlapCheck.rows[0].code}. Adjust the dates so every day belongs to exactly one fiscal year.`,
      });
    }

    const id = `fy-${crypto.randomUUID()}`;
    const result = await pgPool.query(
      FY_INSERT_SQL,
      fiscalYearInsertParams({ id, code: cleanCode, startDateAD, endDateAD, startDateBS: resolvedStartBS, endDateBS: resolvedEndBS, isProvisional })
    );
    const newFiscalYear = result.rows[0];
    // First-year case: the insert leaves is_current = FALSE, so a database with
    // fiscal years but none active keeps refusing every bootstrap (409 "no
    // fiscal year is flagged as current") until somebody finds Set Active. That
    // is exactly the state a fresh install lands in after its first Add Fiscal
    // Year, and the state a demo-data clear leaves behind. The year just created
    // is the only candidate, so it becomes the active one: creating a year when
    // nothing is current IS choosing the active year. An existing choice is
    // never overridden.
    const currentCount = await pgPool.query(FY_CURRENT_COUNT_SQL);
    if (Number(currentCount.rows[0]?.count || 0) === 0) {
      const promoted = await pgPool.query(FY_SET_CURRENT_SQL, [id]);
      if (promoted.rowCount) newFiscalYear.isCurrent = true;
    }
    setFiscalYears(withSorted(
      withAppended(fiscalYears, newFiscalYear),
      (a, b) => String(b.startDateAD).localeCompare(String(a.startDateAD))
    ));
    await logAuditEvent(
      req,
      'CREATE_FISCAL_YEAR',
      'FISCAL_YEAR',
      `Created fiscal year ${newFiscalYear.code}${newFiscalYear.isCurrent ? ' and flagged it current (no active year existed)' : ''}${isProvisional ? ` — BS labels provisional: ${provisionalReasons.join('; ')}` : ''}`
    );
    // The row itself is the client's FiscalYear; the verdict travels alongside it
    // so the wizard can say "provisional, and here is why" without a second call.
    res.status(201).json({
      ...newFiscalYear,
      bsLabelsFromCalendar: { start: startFromCalendar, end: endFromCalendar },
      provisionalReason: isProvisional ? provisionalReasons.join('; ') : null,
      periodWarning,
    });
    return;
  } catch (error: any) {
    if (error?.code === '23505') {
      // Two unique indexes can raise 23505 here; they mean different things and
      // the operator must not be told the wrong one.
      if (error?.constraint === FY_SINGLE_CURRENT_CONSTRAINT) {
        return res.status(409).json({
          message: 'Another fiscal year was flagged active at the same moment. Reload and check which year is active.',
        });
      }
      return res.status(409).json({ message: 'That fiscal year code already exists.' });
    }
    console.error('Error creating fiscal year:', error);
    res.status(500).json({ message: `Unable to create fiscal year: ${error.message}` });
    return;
  }

}

/** Forwarded from admin.routes.ts (post_setCurrent). */
export async function post_setCurrent(req: any, res: Response): Promise<any> {
const { id } = req.params;
  try {
    // One transaction: clear the old flag first, then set the new one, so the
    // uq_fiscal_years_single_current index can never be violated mid-flight.
    await withTransaction(async (client) => {
      await client.query(FY_SET_CURRENT_CLEAR_SQL);
      const result = await client.query(FY_SET_CURRENT_SQL, [id]);
      if (!result.rowCount) {
        const error: any = new Error('Fiscal year not found.');
        error.statusCode = 404;
        throw error;
      }
    });
  } catch (e: any) {
    if (e?.statusCode) return res.status(e.statusCode).json({ message: e.message });
    console.warn('PostgreSQL set-current fiscal year notice:', e.message);
  }

  fiscalYears.forEach((fy) => {
    fy.isCurrent = fy.id === id;
  });
  res.json(fiscalYears);

}

/** Forwarded from admin.routes.ts (put_Id4). */
/**
 * Forwarded from admin.routes.ts (post_close). Closing a year now also posts
 * each branch's P&L residue to retained earnings, inside one transaction with
 * the is_closed flag, so the balance sheet and the trial balance stay coherent.
 * The response body is still the fiscal-year row this route has always returned.
 */
export async function post_close(req: any, res: Response): Promise<any> {
const { id } = req.params;
  const authCheck = await verifySuperAdminCredentials(req.body?.adminEmail, req.body?.adminPassword);
  if (!authCheck.ok) return res.status(403).json({ message: authCheck.message });
  try {
    const closed = await withTransaction(async (client) => {
      const result = await closeFiscalYear(client, {
        fiscalYearId: id,
        actor: authCheck.email || null,
      });
      return result;
    });
    const fiscalYear = closed.fiscalYear;
    if (!fiscalYear) return res.status(404).json({ message: 'Fiscal year not found.' });

    const index = fiscalYears.findIndex((item) => item.id === id);
    if (index >= 0) setFiscalYears(withReplaced(fiscalYears, index, fiscalYear));
    await logAuditEvent(
      req,
      'CLOSE_FISCAL_YEAR',
      'FISCAL_YEAR',
      `Closed and locked fiscal year ${fiscalYear.code} with ${closed.journalCount} year-end journal(s) (authorized by ${authCheck.email})`
    );
    res.json(fiscalYear);
    return;
  } catch (error: any) {
    if (error instanceof ApiError) {
      res.status(error.status).json({ message: error.message });
      return;
    }
    console.error('Error closing fiscal year:', error);
    res.status(500).json({ message: `Unable to close fiscal year: ${error.message}` });
    return;
  }

}

/** Forwarded from admin.routes.ts (post_reopen). */
export async function post_reopen(req: any, res: Response): Promise<any> {
const { id } = req.params;
  const authCheck = await verifySuperAdminCredentials(req.body?.adminEmail, req.body?.adminPassword);
  if (!authCheck.ok) return res.status(403).json({ message: authCheck.message });
  try {
    const result = await pgPool.query(FY_REOPEN_SQL, [id]);
    const fiscalYear = result.rows[0];
    if (!fiscalYear) return res.status(404).json({ message: 'Fiscal year not found.' });
    const index = fiscalYears.findIndex((item) => item.id === id);
    if (index >= 0) setFiscalYears(withReplaced(fiscalYears, index, fiscalYear));
    await logAuditEvent(req, 'REOPEN_FISCAL_YEAR', 'FISCAL_YEAR', `Reopened fiscal year ${fiscalYear.code} (authorized by ${authCheck.email})`);
    res.json(fiscalYear);
    return;
  } catch (error: any) {
    console.error('Error reopening fiscal year:', error);
    res.status(500).json({ message: `Unable to reopen fiscal year: ${error.message}` });
    return;
  }

}

/** Forwarded from admin.routes.ts (post_initializeOpeningStock). */
export async function post_initializeOpeningStock(req: any, res: Response): Promise<any> {
const { id } = req.params;
  try {
    const result = await withTransaction(async (client) => {
      const sourceResult = await client.query(FY_FIND_FOR_INIT_SQL, [id]);
      const sourceFiscalYear = sourceResult.rows[0];
      if (!sourceFiscalYear) {
        const error: any = new Error('Source fiscal year not found.');
        error.statusCode = 404;
        throw error;
      }
      if (!sourceFiscalYear.is_closed) {
        const error: any = new Error('Close and lock the source fiscal year before creating opening stock.');
        error.statusCode = 400;
        throw error;
      }

      const targetResult = await client.query(FY_NEXT_AFTER_SQL, [sourceFiscalYear.end_date_ad]);
      const targetFiscalYear = targetResult.rows[0];
      if (!targetFiscalYear) {
        const error: any = new Error('Create the next fiscal year before initializing its opening stock.');
        error.statusCode = 400;
        throw error;
      }

      // Enterprise rule: rows that were manually adjusted after the original close
      // (source_type = 'MANUAL_ADJUSTMENT') are posted, corrected opening balances and
      // must survive a re-initialization. Only closing-generated rows get refreshed.
      const existingRes = await client.query(FY_OPENING_STOCK_COUNTS_SQL, [targetFiscalYear.id]);
      const manualRowsPreserved = existingRes.rows[0]?.manual || 0;

      const inserted = await client.query(
        FY_OPENING_STOCK_INIT_SQL,
        fiscalYearOpeningStockInitParams(targetFiscalYear.id, sourceFiscalYear.code, getUserFromReq(req).email || 'system')
      );
      return { targetFiscalYear, recordsCreated: inserted.rowCount || 0, manualRowsPreserved };
    });

    await logAuditEvent(
      req,
      'INITIALIZE_FISCAL_OPENING_STOCK',
      'FISCAL_YEAR',
      `Initialized ${result.recordsCreated} opening-stock records for ${result.targetFiscalYear.code}${
        result.manualRowsPreserved ? `; ${result.manualRowsPreserved} manual adjustment row(s) preserved` : ''
      }`
    );
    res.json(result);
    return;
  } catch (error: any) {
    if (error?.statusCode) return res.status(error.statusCode).json({ message: error.message });
    console.error('Error initializing fiscal-year opening stock:', error);
    res.status(500).json({ message: `Unable to initialize fiscal-year opening stock: ${error.message}` });
    return;
  }

}

/** Forwarded from admin.routes.ts (delete_Id3). */
export async function delete_Id3(req: any, res: Response): Promise<any> {
const { id } = req.params;

  try {
    const result = await withTransaction(async (client) => {
      const fiscalYearResult = await client.query(FY_FIND_FOR_DELETE_SQL, [id]);
      const fiscalYear = fiscalYearResult.rows[0];

      if (!fiscalYear) {
        const error: any = new Error('Fiscal year not found.');
        error.statusCode = 404;
        throw error;
      }

      if (fiscalYear.isCurrent) {
        const error: any = new Error('The active fiscal year cannot be deleted. Set another fiscal year as active first.');
        error.statusCode = 400;
        throw error;
      }

      // Safety guard: a fiscal year that already carries ANY business records
      // (invoices, stock operations, opening balances, audit/transaction logs,
      // device records, etc.) must never be deleted. Only a completely empty
      // period created by mistake can be removed. bs_day_records are excluded:
      // they are auto-generated calendar reference rows (FK ON DELETE SET NULL)
      // that exist for every period, not business records belonging to the FY.
      const tableCounts: Array<{ label: string; count: number }> = [];

      for (const [table, label] of FY_REFERENCE_TABLES) {
        try {
          const countResult = await client.query(fiscalYearReferenceCountSql(table), [id]);
          const count = Number(countResult.rows[0]?.count || 0);
          if (count > 0) tableCounts.push({ label, count });
        } catch (countError: any) {
          // The table may not exist in older deployments — skip it rather than
          // failing the whole deletion check.
          if (countError?.code !== '42P01') throw countError;
        }
      }

      if (tableCounts.length > 0) {
        const summary = tableCounts.map((t) => `${t.label} (${t.count})`).join(', ');
        const error: any = new Error(
          `Fiscal year ${fiscalYear.code} cannot be deleted because it already contains records: ${summary}. Only a fiscal year with no records can be removed.`
        );
        error.statusCode = 400;
        throw error;
      }

      await client.query(FY_DELETE_SQL, [id]);
      return fiscalYear;
    });

    setFiscalYears(fiscalYears.filter((fiscalYear) => fiscalYear.id !== id));
    await logAuditEvent(req, 'DELETE_FISCAL_YEAR', 'FISCAL_YEAR', `Deleted fiscal year ${result.code} (no records existed)`);
    res.json({ message: `Fiscal year ${result.code} deleted successfully.`, id });
    return;
  } catch (error: any) {
    if (error?.statusCode) {
      res.status(error.statusCode).json({ message: error.message });
      return;
    }
    console.error('Error deleting fiscal year:', error);
    res.status(500).json({ message: `Unable to delete fiscal year: ${error.message}` });
    return;
  }

}

/** Forwarded from admin.routes.ts (get_years). */
export async function get_years(req: any, res: Response): Promise<any> {
try {
    const result = await pgPool.query(BS_CALENDAR_YEARS_SELECT_SQL);
    if (result.rows.length > 0) {
      res.json(result.rows);
      return;
    }
  } catch (_err) {
    // Silently fall back to inMemoryBsCalendarYears if PostgreSQL is unreachable
  }
  res.json(inMemoryBsCalendarYears);

}

/** Forwarded from admin.routes.ts (get_day). */
export async function get_day(req: any, res: Response): Promise<any> {
try {
    const adDate = String(req.query.adDate || '');
    const result = await findBsDayRecordForAdDate(adDate);
    if (result.found) {
      res.json({ found: true, source: result.source, record: result.record });
      return;
    }
    return res.json({
      found: false,
      source: result.source,
      adDate: adDate.split('T')[0] || null,
      message: 'BS date is not available. Please contact your system administrator for BS month seeding.',
    });
  } catch (err: any) {
    console.error('Error looking up BS day record:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from admin.routes.ts (get_days). */
export async function get_days(req: any, res: Response): Promise<any> {
const { yearBS, monthBS, search } = req.query;
  try {
    const { sql: querySql, params } = buildBsDayRecordsQuery(yearBS, monthBS, search);

    const result = await pgPool.query(querySql, params);
    if (result.rows.length > 0) {
      res.json(result.rows);
      return;
    }
  } catch (_err) {
    // Silently fall back to in-memory records below
  }

  // Database query result handling
  let filtered = [...inMemoryBsDayRecords];
  if (yearBS && yearBS !== 'ALL') {
    const targetYr = parseInt(yearBS as string, 10);
    filtered = filtered.filter((r) => r.bsYear === targetYr);
  }
  if (monthBS && monthBS !== 'ALL') {
    const targetMo = parseInt(monthBS as string, 10);
    filtered = filtered.filter((r) => r.bsMonth === targetMo);
  }
  if (search && typeof search === 'string' && search.trim()) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.adDate.toLowerCase().includes(q) ||
        r.bsDate.toLowerCase().includes(q) ||
        r.bsMonthName.toLowerCase().includes(q) ||
        r.dayOfWeekName.toLowerCase().includes(q) ||
        r.fiscalYear.toLowerCase().includes(q)
    );
  }

  res.json(filtered.slice(0, 500));

}

/**
 * The seeding RULES (start derivation + provenance, and the provisional note)
 * live in services/bsCalendarSeed.service.ts so they are unit-testable without
 * HTTP or a database; this controller only wires them to the endpoints.
 */
const resolveSeedConfig = (yearBS: number, daysInMonths: number[], customStartAD?: string) =>
  seedResolveSeedConfig(yearBS, daysInMonths, customStartAD, inMemoryBsCalendarYears);

/**
 * Integrity audit / repair (the shared engine also backs `npm run
 * audit:bs-dates` and the Calendar Health panel). Findings only ever name
 * derivable corrections; applying never guesses a value.
 */
export async function get_integrity(req: any, res: Response): Promise<any> {
  try {
    const report = await auditBsCalendar(pgPool);
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ message: `Unable to audit the BS calendar: ${err.message}` });
  }
}

export async function post_integrityApply(req: any, res: Response): Promise<any> {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id: unknown) => String(id)) : undefined;
  try {
    const result = await withTransaction(async (client) => applyBsCalendarFixes(client, ids));
    // The calendar (or the fiscal years derived from it) changed: every open
    // client must re-read bs_calendar_years instead of keeping a stale mirror.
    if (result.applied.length > 0) {
      await pgPool.query(BS_MONTHS_REBUILD_SQL);
      invalidateBsMonthDimension();
      await hydrateDynamicState();
      broadcastChange({ type: 'BS_CALENDAR_UPDATED', entity: 'MASTER_DATA' });
      await logAuditEvent(
        req,
        'BS_CALENDAR_INTEGRITY_APPLY',
        'MASTER_DATA',
        `BS calendar integrity repair applied ${result.applied.length} fix(es): ${result.applied
          .map((a) => a.kind)
          .join(', ')}`
      );
    }
    res.json({
      success: true,
      applied: result.applied,
      skipped: result.skipped,
      report: result.report,
      message:
        result.applied.length === 0
          ? 'No derivable findings were selected — nothing needed writing.'
          : `Applied ${result.applied.length} calendar correction(s); ${result.report.summary.fixable} fixable finding(s) remain.`,
    });
  } catch (err: any) {
    res.status(500).json({ message: `Unable to apply calendar corrections: ${err.message}` });
  }
}

/** Re-reads the calendar caches after a repair so the running server serves
 *  the corrected data immediately (the same hydration the boot path uses). */
async function hydrateDynamicState(): Promise<void> {
  try {
    await hydrateBsCalendarFromDb(pgPool);
    generateInMemoryBsDayRecords();
  } catch (err: any) {
    console.warn('BS calendar cache refresh after repair failed:', err?.message || err);
  }
}

export async function post_seed(req: any, res: Response): Promise<any> {
const { yearBS, daysInMonths, customStartAD, onlyIfNew } = req.body;
  if (!yearBS || !Array.isArray(daysInMonths) || daysInMonths.length !== 12) {
    res.status(400).json({ message: 'Must provide yearBS and 12-element daysInMonths array' });
    return;
  }

  const seedConfig = resolveSeedConfig(yearBS, daysInMonths, customStartAD);
  const startAD = seedConfig.startAD;

  // Check if year already exists if onlyIfNew flag is set
  const existingIdx = inMemoryBsCalendarYears.findIndex((y) => y.yearBS === yearBS);
  if (onlyIfNew && existingIdx >= 0) {
    return res.json({
      success: true,
      skipped: true,
      pgSynced: true,
      message: `BS Year ${yearBS} already exists in database. Skipped overwrite because 'onlyIfNew' was specified.`,
    });
  }

  // PostgreSQL is the authoritative store for the calendar: write there first.
  // The in-memory store below is only a fallback cache for when PostgreSQL is
  // unreachable, so it is refreshed after the database write attempt.
  let pgSynced = false;
  try {
    await pgPool.query(BS_CALENDAR_YEAR_UPSERT_SQL, [
      yearBS,
      daysInMonths,
      startAD,
      seedConfig.startAdSource,
      seedConfig.isProvisional,
    ]);

    let runningDate = new Date(startAD);
    for (let monthIdx = 0; monthIdx < 12; monthIdx++) {
      const monthBS = monthIdx + 1;
      const daysInMonth = daysInMonths[monthIdx] || 30;

      for (let dayBS = 1; dayBS <= daysInMonth; dayBS++) {
        const adDateStr = runningDate.toISOString().split('T')[0];
        const dayOfWeekIndex = runningDate.getUTCDay();

        const padMonth = monthBS < 10 ? `0${monthBS}` : `${monthBS}`;
        const padDay = dayBS < 10 ? `0${dayBS}` : `${dayBS}`;
        const bsDateStr = `${yearBS}-${padMonth}-${padDay}`;

        let startYear = yearBS;
        if (monthBS < 4) startYear = yearBS - 1;
        const fyCode = `${startYear}-${String(startYear + 1).slice(-2)}`;

        let qtr = 'Q4';
        if (monthBS >= 4 && monthBS <= 6) qtr = 'Q1';
        else if (monthBS >= 7 && monthBS <= 9) qtr = 'Q2';
        else if (monthBS >= 10 && monthBS <= 12) qtr = 'Q3';

        await pgPool.query(
          BS_DAY_RECORD_UPSERT_SQL,
          [
            adDateStr,
            bsDateStr,
            yearBS,
            monthBS,
            NEPALI_MONTHS_EN_SERVER[monthIdx],
            NEPALI_MONTHS_NP_SERVER[monthIdx],
            dayBS,
            DAYS_OF_WEEK_EN_SERVER[dayOfWeekIndex],
            DAYS_OF_WEEK_NP_SERVER[dayOfWeekIndex],
            fyCode,
            qtr,
            dayOfWeekIndex === 6
          ]
        );

        runningDate.setDate(runningDate.getDate() + 1);
      }
    }
    await pgPool.query(BS_MONTHS_REBUILD_SQL);
    invalidateBsMonthDimension();
    pgSynced = true;
  } catch (_err) {
    // PostgreSQL is unreachable; continue with the in-memory fallback cache only
  }

  if (existingIdx >= 0) {
    inMemoryBsCalendarYears[existingIdx] = { yearBS, daysInMonths, startAD };
  } else {
    inMemoryBsCalendarYears.push({ yearBS, daysInMonths, startAD });
    inMemoryBsCalendarYears.sort((a, b) => a.yearBS - b.yearBS);
  }
  generateInMemoryBsDayRecords();

  // Every open client converts dates with this calendar, so it must re-read
  // it rather than keep a mirror that would block dates the server accepts.
  broadcastChange({ type: 'BS_CALENDAR_UPDATED', entity: 'MASTER_DATA' });

  res.json({
    success: true,
    pgSynced,
    isProvisional: seedConfig.isProvisional,
    startAdSource: seedConfig.startAdSource,
    message: (pgSynced
      ? `Successfully seeded BS Year ${yearBS} and regenerated calendar day-by-day lookup table in PostgreSQL (bs_day_records)!`
      : `Seeded BS Year ${yearBS} in the in-memory calendar only — PostgreSQL was unreachable, so bs_day_records was not updated. Re-run the seed after the database is back.`) +
      provisionalSeedNote(yearBS, seedConfig),
  });

}

/** Forwarded from admin.routes.ts (post_seedBulk). */
export async function post_seedBulk(req: any, res: Response): Promise<any> {
const { years, onlyIfNew } = req.body;
  if (!Array.isArray(years) || years.length === 0) {
    res.status(400).json({ success: false, message: 'Must provide non-empty years array' });
    return;
  }

  let pgSynced = false;
  let seededCount = 0;
  const skippedYears: number[] = [];
  const errors: string[] = [];
  // Years the bundled patro data does not verify (see resolveSeedConfig): they
  // are seeded, flagged, and named in the response so nobody reads a guess as
  // the published calendar.
  const provisionalYearsSeeded: number[] = [];

  try {
    for (const item of years) {
      const { yearBS, daysInMonths, customStartAD } = item;
      if (!yearBS || !Array.isArray(daysInMonths) || daysInMonths.length !== 12) {
        errors.push(`Year ${yearBS}: invalid payload`);
        continue;
      }

      const seedConfig = resolveSeedConfig(yearBS, daysInMonths, customStartAD);
      const startAD = seedConfig.startAD;
      if (seedConfig.isProvisional) provisionalYearsSeeded.push(yearBS);

      const existingIdx = inMemoryBsCalendarYears.findIndex((y) => y.yearBS === yearBS);
      if (onlyIfNew && existingIdx >= 0) {
        skippedYears.push(yearBS);
        continue;
      }

      await pgPool.query(BS_CALENDAR_YEAR_UPSERT_SQL, [
        yearBS,
        daysInMonths,
        startAD,
        seedConfig.startAdSource,
        seedConfig.isProvisional,
      ]);

      let runningDate = new Date(startAD);
      for (let monthIdx = 0; monthIdx < 12; monthIdx++) {
        const monthBS = monthIdx + 1;
        const daysInMonth = daysInMonths[monthIdx] || 30;

        for (let dayBS = 1; dayBS <= daysInMonth; dayBS++) {
          const adDateStr = runningDate.toISOString().split('T')[0];
          const dayOfWeekIndex = runningDate.getUTCDay();

          const padMonth = monthBS < 10 ? `0${monthBS}` : `${monthBS}`;
          const padDay = dayBS < 10 ? `0${dayBS}` : `${dayBS}`;
          const bsDateStr = `${yearBS}-${padMonth}-${padDay}`;

          let startYear = yearBS;
          if (monthBS < 4) startYear = yearBS - 1;
          const fyCode = `${startYear}-${String(startYear + 1).slice(-2)}`;

          let qtr = 'Q4';
          if (monthBS >= 4 && monthBS <= 6) qtr = 'Q1';
          else if (monthBS >= 7 && monthBS <= 9) qtr = 'Q2';
          else if (monthBS >= 10 && monthBS <= 12) qtr = 'Q3';

          await pgPool.query(
            BS_DAY_RECORD_UPSERT_SQL,
            [
              adDateStr,
              bsDateStr,
              yearBS,
              monthBS,
              NEPALI_MONTHS_EN_SERVER[monthIdx],
              NEPALI_MONTHS_NP_SERVER[monthIdx],
              dayBS,
              DAYS_OF_WEEK_EN_SERVER[dayOfWeekIndex],
              DAYS_OF_WEEK_NP_SERVER[dayOfWeekIndex],
              fyCode,
              qtr,
              dayOfWeekIndex === 6
            ]
          );

          runningDate.setDate(runningDate.getDate() + 1);
        }
      }

      if (existingIdx >= 0) {
        inMemoryBsCalendarYears[existingIdx] = { yearBS, daysInMonths, startAD };
      } else {
        inMemoryBsCalendarYears.push({ yearBS, daysInMonths, startAD });
      }
      seededCount++;
    }

    inMemoryBsCalendarYears.sort((a, b) => a.yearBS - b.yearBS);
    generateInMemoryBsDayRecords();
    await pgPool.query(BS_MONTHS_REBUILD_SQL);
    invalidateBsMonthDimension();
    pgSynced = true;
  } catch (_err) {
    // PostgreSQL is unreachable; in-memory fallback only
  }

  if (seededCount > 0) {
    // Every open client converts dates with this calendar — tell it to re-read.
    broadcastChange({ type: 'BS_CALENDAR_UPDATED', entity: 'MASTER_DATA' });
  }

  const provisionalNote =
    provisionalYearsSeeded.length > 0
      ? ` Marked PROVISIONAL (the bundled patro data does not verify them): BS ${provisionalYearsSeeded.join(', ')} — confirm each against the published patro.`
      : '';
  res.json({
    success: true,
    pgSynced,
    seededCount,
    skippedYears,
    provisionalYears: provisionalYearsSeeded,
    message:
      (pgSynced
        ? `Successfully seeded ${seededCount} BS year(s) and regenerated calendar day-by-day lookup table in PostgreSQL (bs_day_records)!${skippedYears.length ? ` Skipped ${skippedYears.length} existing year(s): ${skippedYears.join(', ')}` : ''}`
        : `Seeded ${seededCount} BS year(s) in the in-memory calendar only — PostgreSQL was unreachable. Re-run when database is back.${skippedYears.length ? ` Skipped ${skippedYears.length} existing year(s): ${skippedYears.join(', ')}` : ''}`) +
      provisionalNote,
  });

}

/** Forwarded from admin.routes.ts (put_YearBS). */
export async function put_YearBS(req: any, res: Response): Promise<any> {
const yearBS = parseInt(req.params.yearBS as string, 10);
  const { daysInMonths, startAD, recalculateNextStartAD = true } = req.body;

  const existingIdx = inMemoryBsCalendarYears.findIndex((y) => y.yearBS === yearBS);
  if (existingIdx < 0) {
    return res.status(404).json({
      success: false,
      message: `BS Year ${yearBS} does not exist. Use the seed endpoint to create it first.`,
    });
  }

  if (daysInMonths !== undefined && (!Array.isArray(daysInMonths) || daysInMonths.length !== 12)) {
    res.status(400).json({ success: false, message: 'daysInMonths must be a 12-element month length array.' });
    return;
  }
  if (daysInMonths !== undefined && daysInMonths.some((d: number) => isNaN(d) || d < 28 || d > 32)) {
    res.status(400).json({ success: false, message: 'Each month day count must be between 28 and 32.' });
    return;
  }
  if (startAD !== undefined && isNaN(new Date(startAD).getTime())) {
    res.status(400).json({ success: false, message: `Invalid startAD value: ${startAD}` });
    return;
  }

  // Provenance: supplying a start date means the operator read Baisakh 1 off
  // the patro, and an explicit startSource overrides that judgement (the
  // "confirm against patro" action sends 'patro'; an import of estimated data
  // sends 'estimated'). A year the bundled patro does not cover stays
  // provisional whatever the source says.
  const existingSource =
    (inMemoryBsCalendarYears[existingIdx] as any).startAdSource === 'estimated' ? 'estimated' : 'patro';
  const requestedSource: 'patro' | 'estimated' =
    req.body?.startSource === 'estimated'
      ? 'estimated'
      : req.body?.startSource === 'patro' || startAD !== undefined
      ? 'patro'
      : existingSource;
  const newConfig: { yearBS: number; daysInMonths: number[]; startAD: string; startAdSource: 'patro' | 'estimated'; isProvisional: boolean } = {
    yearBS,
    daysInMonths: daysInMonths !== undefined ? daysInMonths : [...inMemoryBsCalendarYears[existingIdx].daysInMonths],
    startAD: startAD !== undefined ? startAD : inMemoryBsCalendarYears[existingIdx].startAD,
    startAdSource: requestedSource,
    isProvisional: requestedSource === 'estimated' || !isPatroYear(yearBS),
  };

  // Compute the end AD date of the edited year with its new config, both the
  // original (before edit) and the updated version. The difference is the
  // delta that must be applied to every subsequent seeded year so intervening
  // real-world dates stay correct even when some BS years are not seeded.
  const totalDaysOf = (days: number[]) => days.reduce((sum: number, d: number) => sum + (d || 30), 0);
  const originalStart = new Date(inMemoryBsCalendarYears[existingIdx].startAD);
  const originalEnd = new Date(originalStart);
  originalEnd.setDate(originalEnd.getDate() + totalDaysOf(inMemoryBsCalendarYears[existingIdx].daysInMonths));

  const newStart = new Date(newConfig.startAD);
  const newEnd = new Date(newStart);
  newEnd.setDate(newEnd.getDate() + totalDaysOf(newConfig.daysInMonths));

  const deltaDays = Math.round((newEnd.getTime() - originalEnd.getTime()) / 86400000);

  // The set of years whose day records must be regenerated. The edited year is
  // always included; every subsequent seeded year is shifted by deltaDays and
  // regenerated when recalculateNextStartAD is true.
  const affectedYears: { yearBS: number; daysInMonths: number[]; startAD: string }[] = [];
  affectedYears.push({ ...newConfig });

  const sortedYears = inMemoryBsCalendarYears
    .map((y) => ({ yearBS: y.yearBS, daysInMonths: [...y.daysInMonths], startAD: y.startAD }))
    .sort((a, b) => a.yearBS - b.yearBS);

  if (recalculateNextStartAD && deltaDays !== 0) {
    const originalMap = new Map<number, { yearBS: number; daysInMonths: number[]; startAD: string }>();
    for (const y of sortedYears) originalMap.set(y.yearBS, y);

    // Shift every seeded year AFTER the edited one by deltaDays. Using the
    // previously seeded start_ad + delta preserves any intentional gaps
    // between non-consecutive seeded years instead of collapsing them.
    for (const y of sortedYears) {
      if (y.yearBS <= yearBS) continue;

      const orig = originalMap.get(y.yearBS)!;
      const shiftedStart = new Date(orig.startAD);
      shiftedStart.setDate(shiftedStart.getDate() + deltaDays);
      const shiftedStartStr = shiftedStart.toISOString().split('T')[0];

      affectedYears.push({ ...y, startAD: shiftedStartStr });
    }
  }
  // When the edit does not change the edited year's total length
  // (deltaDays === 0) no subsequent year's AD mapping changes, so only the
  // edited year's day records are regenerated. When recalculateNextStartAD is
  // false, the caller explicitly opted out of touching later years.

  if (affectedYears.length === 0) {
    res.status(400).json({ success: false, message: `No change requested for BS Year ${yearBS}.` });
    return;
  }

  let pgSynced = false;
  try {
    // One real transaction on a single pooled connection (withTransaction).
    // The previous pool-level BEGIN/COMMIT spanned separate connections per
    // query, so the calendar rewrite was never actually atomic.
    await withTransaction(async (client) => {
      // 1. Upsert the edited year's config.
      await client.query(BS_CALENDAR_YEAR_UPSERT_SQL, [
        newConfig.yearBS,
        newConfig.daysInMonths,
        newConfig.startAD,
        newConfig.startAdSource,
        newConfig.isProvisional,
      ]);

      // 2. Rewrite the subsequent years' start_ad when the running calendar
      //    requires it (keeps bs_calendar_years config consistent with the
      //    regenerated day records).
      for (const y of affectedYears) {
        if (y.yearBS === yearBS) continue;
        const dbIdx = inMemoryBsCalendarYears.findIndex((m) => m.yearBS === y.yearBS);
        if (dbIdx < 0) continue;
        const prevConfig = inMemoryBsCalendarYears[dbIdx];
        if (prevConfig.startAD !== y.startAD) {
          await client.query(BS_CALENDAR_YEAR_SET_START_SQL, [y.yearBS, y.startAD]);
        }
      }

      // 3. Delete stale day records for every affected year, then regenerate.
      const affectedNumList = affectedYears.map((y) => y.yearBS);
      await client.query(BS_DAY_RECORDS_DELETE_BY_YEARS_SQL, [affectedNumList]);

      for (const y of affectedYears) {
        const records = buildBsDayRecordsForYear(y.yearBS, y.daysInMonths, y.startAD);
        for (const rec of records) {
          await client.query(BS_DAY_RECORD_UPSERT_SQL, bsDayRecordParams(rec));
        }
      }
    });
    pgSynced = true;
  } catch (err: any) {
    console.error('BS calendar update transaction failed:', err?.message || err);
  }

  // 4. Refresh the in-memory fallback cache with the same config + records.
  const memMap = new Map<number, { yearBS: number; daysInMonths: number[]; startAD: string }>();
  for (const m of inMemoryBsCalendarYears) memMap.set(m.yearBS, m);
  for (const y of affectedYears) {
    memMap.set(y.yearBS, { yearBS: y.yearBS, daysInMonths: y.daysInMonths, startAD: y.startAD });
  }
  setInMemoryBsCalendarYears(Array.from(memMap.values()).sort((a, b) => a.yearBS - b.yearBS));
  generateInMemoryBsDayRecords();

  const regenCount = affectedYears.reduce((sum, y) => {
    return sum + y.daysInMonths.reduce((m, d) => m + d, 0);
  }, 0);

  // The AD<->BS mapping every screen converts with just changed.
  broadcastChange({ type: 'BS_CALENDAR_UPDATED', entity: 'MASTER_DATA' });

  res.json({
    success: true,
    pgSynced,
    affectedYears: affectedYears.map((y) => y.yearBS),
    regeneratedRecords: regenCount,
    isProvisional: newConfig.isProvisional,
    startAdSource: newConfig.startAdSource,
    message:
      (pgSynced
        ? `BS Year ${yearBS} updated. Regenerated ${regenCount} day records across BS year(s): ${affectedYears.map((y) => y.yearBS).join(', ')}. Subsequent year start dates were recomputed for calendar continuity.`
        : `BS Year ${yearBS} updated in the in-memory calendar only — PostgreSQL was unreachable, so bs_day_records was not updated. Re-run when database is back.`) +
      provisionalSeedNote(yearBS, newConfig),
  });

}

/** Forwarded from admin.routes.ts (post_syncRange). */
export async function post_syncRange(req: any, res: Response): Promise<any> {
const { dayRecords } = req.body;
  if (!Array.isArray(dayRecords) || dayRecords.length === 0) {
    res.status(400).json({ success: false, message: 'No day records provided to write to SQL database.' });
    return;
  }

  // PostgreSQL is the authoritative store: write there first, then refresh the
  // in-memory fallback cache with the same records.
  let pgSynced = false;
  try {
    for (const rec of dayRecords) {
      await pgPool.query(BS_DAY_RECORD_UPSERT_SQL, bsDayRecordParams(rec));
    }
    await pgPool.query(BS_MONTHS_REBUILD_SQL);
    invalidateBsMonthDimension();
    pgSynced = true;
  } catch (_err) {
    // PostgreSQL is unreachable; continue with the in-memory fallback cache only
  }

  const recordMap = new Map<string, any>();
  for (const r of inMemoryBsDayRecords) {
    recordMap.set(r.adDate, r);
  }
  for (const r of dayRecords) {
    recordMap.set(r.adDate, r);
  }
  setInMemoryBsDayRecords(Array.from(recordMap.values()));

  const insertedCount = dayRecords.length;
  res.json({
    success: true,
    pgSynced,
    count: insertedCount,
    message: pgSynced
      ? `Successfully written & updated ${insertedCount} daily conversion records in PostgreSQL bs_day_records table!`
      : `Kept ${insertedCount} daily conversion records in the in-memory calendar only — PostgreSQL was unreachable, so bs_day_records was not updated.`,
  });

}

/** Forwarded from admin.routes.ts (get_companyProfile2). */
/** Forwarded from admin.routes.ts (put_companyProfile2). */
