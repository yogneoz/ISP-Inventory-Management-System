/**
 * Admin routes — extracted verbatim from server.ts by
 * scripts/split_routes2.mjs. Registration order is preserved by
 * server.ts calling registerAdminRoutes(app) at the original
 * position of this domain's first route.
 */
import type { Express } from 'express';
import { post_clearDemoData, put_companyProfile, get_branches, post_branches, put_Id, delete_Id, post_users, put_Id2, delete_Id2, post_resetPassword, post_fixedAssets, post_liveStock, post_ledgerBalances, post_serialRegisterBackfill, post_bsDayRecords, post_fiscalYearLinks, get_documentNumberConfigs, put_documentNumberConfigs, post_documentNumberConfig, patch_documentNumberConfig, post_generateNext, post_resetCounter, get_fiscalYears, post_fiscalYears, post_setCurrent, post_close, post_reopen, post_initializeOpeningStock, delete_Id3, get_years, get_day, get_days, get_integrity, post_integrityApply, post_seed, post_seedBulk, put_YearBS, post_syncRange } from '../controllers/admin.controller';
import { requirePermission, requireRole } from '../app';
import { performanceSnapshot } from '../observability/metrics';
import { DAYS_OF_WEEK_EN_SERVER, DAYS_OF_WEEK_NP_SERVER, NEPALI_MONTHS_EN_SERVER, NEPALI_MONTHS_NP_SERVER, hydrateOperationalData, pgPool } from '../app';
import type { Asset, Branch, DocumentNumberConfig } from '../../../client/src/types';
import { get_apiKeys, post_apiKeys, post_rotateApiKey, delete_apiKey, get_apiKeyLogs } from '../controllers/apiKeys.controller';
import { get_v1Devices, post_v1DeviceRevoke } from '../controllers/mobile.controller';

export function registerAdminRoutes(app: Express) {
// Process-local capacity signal for operators. Aggregate only: no SQL bind
// parameters, request bodies or customer data are exposed.
app.get('/api/admin/performance', requirePermission('admin-audit'), (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(performanceSnapshot());
});

// API creator (Round 14 Part C). Gated on `admin-api-keys`, held by SUPER_ADMIN
// and the Sub Super Admin role; every response is private/no-store and the
// secret appears only in create/rotate responses.
app.get('/api/admin/api-keys', requirePermission('admin-api-keys'), async (req, res, next) => { get_apiKeys(req as any, res as any).catch(next); });

// Mobile device custody: IT lists the phones a person is using and takes a lost
// or shared one out of service. A revoked device is refused at login and
// reported by /api/v1/sync/pull as `revokedDevice`, so the app can wipe itself.
app.get('/api/admin/mobile-devices', requireRole('SUPER_ADMIN'), async (req, res, next) => { get_v1Devices(req as any, res as any).catch(next); });
app.post('/api/admin/mobile-devices/:deviceId/revoke', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_v1DeviceRevoke(req as any, res as any).catch(next); });

app.post('/api/admin/api-keys', requirePermission('admin-api-keys'), async (req, res, next) => { post_apiKeys(req as any, res as any).catch(next); });

app.get('/api/admin/api-keys/:id/logs', requirePermission('admin-api-keys'), async (req, res, next) => { get_apiKeyLogs(req as any, res as any).catch(next); });

app.post('/api/admin/api-keys/:id/rotate', requirePermission('admin-api-keys'), async (req, res, next) => { post_rotateApiKey(req as any, res as any).catch(next); });

app.delete('/api/admin/api-keys/:id', requirePermission('admin-api-keys'), async (req, res, next) => { delete_apiKey(req as any, res as any).catch(next); });


app.post('/api/admin/clear-demo-data', async (req, res, next) => { post_clearDemoData(req as any, res as any).catch(next); });

// The company profile carries the reporting calendar, the currency and the
// letterhead. Editing it is the same administrative act as editing branches —
// the Company Setup screen has always gated its Save on `admin-branches`, and
// the route now enforces what the UI claims (it was open to any signed-in
// account before dual-date Phase 4).
app.put('/api/company-profile', requirePermission('admin-branches'), async (req, res, next) => { put_companyProfile(req as any, res as any).catch(next); });

app.get('/api/branches', async (req, res, next) => { get_branches(req as any, res as any).catch(next); });

app.post('/api/branches', requirePermission('admin-branches'), async (req, res, next) => { post_branches(req as any, res as any).catch(next); });

app.put('/api/branches/:id', requirePermission('admin-branches'), async (req, res, next) => { put_Id(req as any, res as any).catch(next); });

app.delete('/api/branches/:id', requirePermission('admin-branches'), async (req, res, next) => { delete_Id(req as any, res as any).catch(next); });

app.post('/api/users', requirePermission('admin-users'), async (req, res, next) => { post_users(req as any, res as any).catch(next); });

app.put('/api/users/:id', requirePermission('admin-users'), async (req, res, next) => { put_Id2(req as any, res as any).catch(next); });

app.delete('/api/users/:id', requirePermission('admin-users'), async (req, res, next) => { delete_Id2(req as any, res as any).catch(next); });

// Resetting someone else's password is an administrative act: without this
// gate any signed-in account could take over another login, including a
// super-admin's. Own-password changes go through PUT /api/auth/profile, which
// asks for the current password.
app.post('/api/users/:id/reset-password', requirePermission('admin-users'), async (req, res, next) => { post_resetPassword(req as any, res as any).catch(next); });

app.post('/api/admin/recalculate/fixed-assets', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_fixedAssets(req as any, res as any).catch(next); });

app.post('/api/admin/recalculate/live-stock', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_liveStock(req as any, res as any).catch(next); });

app.post('/api/admin/recalculate/ledger-balances', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_ledgerBalances(req as any, res as any).catch(next); });

app.post('/api/admin/recalculate/serial-register', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_serialRegisterBackfill(req as any, res as any).catch(next); });

app.post('/api/admin/recalculate/bs-day-records', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_bsDayRecords(req as any, res as any).catch(next); });

app.post('/api/admin/repair/fiscal-year-links', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_fiscalYearLinks(req as any, res as any).catch(next); });

app.get('/api/document-number-configs', requirePermission('admin-fiscal'), async (req, res, next) => { get_documentNumberConfigs(req as any, res as any).catch(next); });

app.put('/api/document-number-configs', requirePermission('admin-fiscal'), async (req, res, next) => { put_documentNumberConfigs(req as any, res as any).catch(next); });

app.post('/api/document-number-configs', requirePermission('admin-fiscal'), async (req, res, next) => { post_documentNumberConfig(req as any, res as any).catch(next); });

app.patch('/api/document-number-configs/:id', requirePermission('admin-fiscal'), async (req, res, next) => { patch_documentNumberConfig(req as any, res as any).catch(next); });

app.post('/api/document-number-configs/generate-next', requirePermission('admin-fiscal'), async (req, res, next) => { post_generateNext(req as any, res as any).catch(next); });

app.post('/api/document-number-configs/reset-counter', requirePermission('admin-fiscal'), async (req, res, next) => { post_resetCounter(req as any, res as any).catch(next); });

app.get('/api/fiscal-years', async (req, res, next) => { get_fiscalYears(req as any, res as any).catch(next); });

app.post('/api/fiscal-years', requireRole('SUPER_ADMIN'), requirePermission('admin-fiscal'), async (req, res, next) => { post_fiscalYears(req as any, res as any).catch(next); });

app.post('/api/fiscal-years/:id/set-current', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_setCurrent(req as any, res as any).catch(next); });

app.post('/api/fiscal-years/:id/close', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_close(req as any, res as any).catch(next); });

app.post('/api/fiscal-years/:id/reopen', requireRole('SUPER_ADMIN'), async (req, res, next) => { post_reopen(req as any, res as any).catch(next); });

app.post('/api/fiscal-years/:id/initialize-opening-stock', requireRole('SUPER_ADMIN', 'INVENTORY_MANAGER'), async (req, res, next) => { post_initializeOpeningStock(req as any, res as any).catch(next); });

app.delete('/api/fiscal-years/:id', requireRole('SUPER_ADMIN'), requirePermission('admin-fiscal'), async (req, res, next) => { delete_Id3(req as any, res as any).catch(next); });

app.get('/api/bs-calendar/years', async (req, res, next) => { get_years(req as any, res as any).catch(next); });

app.get('/api/bs-calendar/day', async (req, res, next) => { get_day(req as any, res as any).catch(next); });

app.get('/api/bs-calendar/days', async (req, res, next) => { get_days(req as any, res as any).catch(next); });

// Integrity audit + repair of the stored BS calendar. Same role rule as every
// other /bs-calendar/ route (SUPER_ADMIN | HEAD_OFFICE_ADMIN, enforced by
// enforceOperationalPermissions), and both handlers are read/report-first:
// apply only ever writes values the audit can DERIVE (see the service header).
app.get('/api/bs-calendar/integrity', async (req, res, next) => { get_integrity(req as any, res as any).catch(next); });

app.post('/api/bs-calendar/integrity/apply', async (req, res, next) => { post_integrityApply(req as any, res as any).catch(next); });

app.post('/api/bs-calendar/seed', async (req, res, next) => { post_seed(req as any, res as any).catch(next); });

app.post('/api/bs-calendar/seed-bulk', async (req, res, next) => { post_seedBulk(req as any, res as any).catch(next); });

app.put('/api/bs-calendar/years/:yearBS', async (req, res, next) => { put_YearBS(req as any, res as any).catch(next); });

app.post('/api/bs-calendar/sync-range', async (req, res, next) => { post_syncRange(req as any, res as any).catch(next); });

}
