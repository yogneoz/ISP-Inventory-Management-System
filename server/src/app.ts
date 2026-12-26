/**
 * app.ts — composition root + backward-compatible facade.
 *
 * Backlog item #6 (app.ts extraction): the 3,386-line monolith has been
 * decomposed into focused modules. This file keeps two jobs:
 *
 *  1. Composition root — binds the shared runtime state to the audit logger,
 *     SSE, doc numbering, boot module and route registration (the only place
 *     that knows all of them).
 *  2. Facade — re-exports every symbol that routes/controllers/middleware
 *     historically imported from '../app', so ZERO call sites changed.
 *
 * New code should import from the owning module, not from here:
 *   - shared state, accessors: ./state/runtimeState
 *   - transactions:            ./db/transactions
 *   - SSE:                     ./realtime/sse
 *   - audit:                   ./services/audit.service
 *   - doc numbers:             ./utils/docNumber, ./services/serverDocNumber
 *   - fiscal helpers:          ./utils/fiscalYear
 *   - trading summary:         ./utils/trading
 *   - schema/boot:             ./boot/dbBoot
 *   - role/permission core:    ./controllers/permissions.core
 *   - serial edit handler:     ./services/serialEdit.handler
 *   - super-admin re-auth:     ./services/superAdminAuth.service
 *   - vendor-payments SQL:     ./models/procurement.repo
 */
import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { intFromEnv, sizeFromEnv } from './utils/envGuard';
import dotenv from 'dotenv';

dotenv.config();

import type { SharedStateAccessors } from './sharedState';
import { pgPool, realPoolInstance, ensurePostgresConnection, setIsPgConnected, readRouterStatus } from '../db';
import { runWithReadContext } from './db/readRouting';
import { runWithSerialActor, serialActorOf } from './services/serialActor';
import { runWithNarrationWarnings } from './services/narrationTemplate.service';
import {
  withPrepended, withAppended, withReplaced, withSorted, mutable,
} from './utils/copyHelpers';
import {
  NEPALI_MONTHS_EN_SERVER, NEPALI_MONTHS_NP_SERVER, DAYS_OF_WEEK_EN_SERVER, DAYS_OF_WEEK_NP_SERVER,
  DEFAULT_BS_YEARS_SERVER, inMemoryBsCalendarYears, inMemoryBsDayRecords,
  setInMemoryBsCalendarYears, setInMemoryBsDayRecords, generateInMemoryBsDayRecords,
  detectDateTypeMismatch, findBsDayRecordForAdDate, hydrateBsCalendarFromDb, buildBsDayRecordsForYear,
} from './config/bsCalendar';
import {
  INITIAL_COMPANY_PROFILE, INITIAL_DOCUMENT_NUMBER_CONFIGS, INITIAL_MASTER_UOM,
  INITIAL_MASTER_LOCATIONS, INITIAL_MASTER_BRANCHES, INITIAL_MASTER_FISCAL_YEARS,
  INITIAL_MASTER_SUPPLIERS,
} from './config/seedData';
import { hashPassword, verifyPassword, issueAuthToken, getUserFromReq, verifyAuthToken } from './middleware/auth';
import {
  authenticateUser, requireAuth, requirePostgres, enforceFiscalYearWriteAccess,
  requireRole, enforceOperationalPermissions, enforceBranchAccess, requirePermission, requirePermissionAny,
} from './middleware';
import { apiKeyAuth } from './middleware/apiKeyAuth';
import { fetchFiscalYears, fetchOperationalData, fetchOpeningStock, parseSerialHistory } from './models/bootstrap.repo';
import { errorHandler } from './errors/errorHandler';
import { bumpStateVersionOnWrite } from './middleware/stateVersion';
import { ApiError } from './errors/ApiError';
import { VENDOR_PAYMENT_SELECT } from './models/procurement.repo';

import { registerSyncRoutes } from './routes/sync.routes';
import { registerMobileRoutes } from './routes/mobile.routes';
import { registerPartnerRoutes } from './routes/partner.routes';
import { requireSseAuth } from './middleware/sseAuth';
import { sseConnectionLimit } from './middleware/sseRateLimit';
import { registerPermissionsRoutes } from './routes/permissions.routes';
import { registerSettingsRoutes } from './routes/settings.routes';
import { registerBootstrapRoutes } from './routes/bootstrap.routes';
import { registerMiscRoutes } from './routes/misc.routes';
import { registerAdminRoutes } from './routes/admin.routes';
import { registerAuthRoutes } from './routes/auth.routes';
import { registerMasterdataRoutes } from './routes/masterdata.routes';
import { registerInventoryRoutes } from './routes/inventory.routes';
import { registerWarrantyRoutes } from './routes/warranty.routes';
import { registerFieldWorkOrderRoutes } from './routes/fieldWorkOrders.routes';
import { registerEmployeeStockRoutes } from './routes/employeeStock.routes';
import { registerProcurementRoutes } from './routes/procurement.routes';
import { registerSalesRoutes } from './routes/sales.routes';
import { registerShipmentsRoutes } from './routes/shipments.routes';
import { registerReportsRoutes } from './routes/reports.routes';
import { registerAccountingRoutes } from './routes/accounting.routes';
import { registerPayrollRoutes } from './routes/payroll.routes';
import { registerHrRoutes } from './routes/hr.routes';
import { registerLeftoverFiscalRoutes } from './routes/fiscal.routes';
import { setLogAuditEvent } from './routes/fiscal.auditAccess';
import { httpMetricsMiddleware } from './observability/httpMetrics';

// Extracted modules (see header comment for the full map).
export {
  companyProfile, docNumberConfigs, users, suppliers, uomList, locationRecords,
  branches, fiscalYears, products, categories, productGroups, inventoryStock, assetRegister,
  customerDeviceRecords, customerMasterRecords, purchaseOrders, purchaseInvoices,
  salesInvoices, purchaseReturns, salesReturns,
  shipments, stockOperations, auditTrail, transactionLogs, vendorPayments,
  customerPayments,
  approvalRequests, damageRecords, serialLogs, activeUser, permissionMatrix, userPermissionOverrides,
  userPermissionSetGrants,
  setCompanyProfile, setDocNumberConfigs, setUsers, setSuppliers, setUomList,
  setLocationRecords, setBranches, setFiscalYears, setProducts, setCategories,
  setProductGroups,
  setInventoryStock, setAssetRegister, setPurchaseOrders, setPurchaseInvoices,
  setSalesInvoices, setPurchaseReturns, setSalesReturns,
  setShipments, setStockOperations, setAuditTrail, setTransactionLogs,
  setCustomerDeviceRecords, setCustomerMasterRecords,
  setVendorPayments, setCustomerPayments, setApprovalRequests, setDamageRecords, setSerialLogs,
  setPermissionMatrix, setUserPermissionOverrides, setUserPermissionSetGrants, setActiveUser, setPgConnected, getPgConnected,
  getActiveUser, getDataVersion, setDataVersion, CACHE_LOADS,
  hydrateOperationalData,
} from './state/runtimeState';
export { withTransaction, withConnection } from './db/transactions';
import { transactionRetryMetrics } from './db/transactionMetrics';
export { sseClients, broadcastChange } from './realtime/sse';
export { logAuditEvent } from './services/audit.service';
export { normalizeDocTypeCode, padSequence, issueNextDocNumber, resolveDocumentNumber, retireDocumentNumber } from './utils/docNumber';
export { generateNextDocNumberForServer } from './services/serverDocNumber';
export { toCalendarDate, pickCurrentFiscalYear, selectBootstrapFiscalYear } from './utils/fiscalYear';
export { computeTradingFromOps } from './utils/trading';
export { syncDatabaseAndIndexes } from './boot/dbBoot';
export { VALID_ROLES, validateRole, requireStockOperationPermission } from './controllers/permissions.core';
export { handleUpdateSerials, runSerialEditCapture } from './services/serialEdit.handler';
export { verifySuperAdminCredentials } from './services/superAdminAuth.service';

import { getFiscalYearCodeForDate as _getFYCode, getFiscalYearIdForDate as _getFYId } from './utils/fiscalYear';
import { fiscalYears } from './state/runtimeState';

export {
  ApiError,
  withPrepended, withAppended, withReplaced, withSorted, mutable,
  hashPassword, verifyPassword, issueAuthToken, getUserFromReq, verifyAuthToken,
  authenticateUser, requireAuth, requirePostgres, enforceFiscalYearWriteAccess,
  requireRole, enforceOperationalPermissions, enforceBranchAccess, requirePermission, requirePermissionAny,
  INITIAL_COMPANY_PROFILE, INITIAL_DOCUMENT_NUMBER_CONFIGS, INITIAL_MASTER_UOM,
  INITIAL_MASTER_LOCATIONS, INITIAL_MASTER_BRANCHES, INITIAL_MASTER_FISCAL_YEARS,
  INITIAL_MASTER_SUPPLIERS,
  NEPALI_MONTHS_EN_SERVER, NEPALI_MONTHS_NP_SERVER, DAYS_OF_WEEK_EN_SERVER,
  DAYS_OF_WEEK_NP_SERVER, DEFAULT_BS_YEARS_SERVER, inMemoryBsCalendarYears,
  inMemoryBsDayRecords, setInMemoryBsCalendarYears, setInMemoryBsDayRecords,
  generateInMemoryBsDayRecords, detectDateTypeMismatch, findBsDayRecordForAdDate,
  hydrateBsCalendarFromDb, buildBsDayRecordsForYear,
  // Re-exported for server/routes/*.routes.ts (they import shared runtime
  // symbols from this module rather than from each other).
  pgPool, realPoolInstance, ensurePostgresConnection, setIsPgConnected,
  fetchFiscalYears, fetchOperationalData, fetchOpeningStock, parseSerialHistory,
  VENDOR_PAYMENT_SELECT,
};

// PORT must be a positive integer. A bare `|| '3000'` fallback is not
// enough: ambient environments can export PORT=0 (or empty/garbage), which
// parseInt happily accepts and app.listen(0) then binds an ephemeral port.
// intFromEnv enforces a strict whole-string integer in [1, 65535] and falls
// back with a warning, so the server is always reachable (backlog #4).
export const PORT = intFromEnv('PORT', 3000, { min: 1, max: 65535 });

// Fiscal-year helpers that read the live fiscalYears cache.
export function getFiscalYearCodeForDate(dateValue: any): string {
  return _getFYCode(dateValue, fiscalYears);
}
export function getFiscalYearIdForDate(dateValue: any): string | null {
  return _getFYId(dateValue, fiscalYears);
}

// Resolves an existing supplier master row by vendor name, creating one on the
// fly for invoice-driven payments when no supplierId was supplied.
export function providerSupplierIdFromName(name: string): string | undefined {
  const clean = String(name || '').trim();
  if (!clean) return undefined;
  const matched = stateSuppliers.find((s) => s.name.toLowerCase() === clean.toLowerCase()) ||
    stateSuppliers.find((s) => s.name.toLowerCase().includes(clean.toLowerCase()));
  return matched?.id;
}
import { suppliers as stateSuppliers } from './state/runtimeState';

// Late-bound alias for route modules that must not import app.ts (import-cycle
// avoidance). fiscal.routes.ts reads the audit logger through this shim.
import { logAuditEvent } from './services/audit.service';
setLogAuditEvent(logAuditEvent);

// Compile-time conformance: every accessor must match SharedStateAccessors.
import {
  setUsers as _sUsers, setSuppliers as _sSuppliers, setUomList as _sUom,
  setLocationRecords as _sLoc, setBranches as _sBranches, setFiscalYears as _sFY,
  setProducts as _sProducts, setCategories as _sCats, setInventoryStock as _sStock,
  setAssetRegister as _sAssets, setCustomerDeviceRecords as _sCDR,
  setCustomerMasterRecords as _sCMR, setPurchaseOrders as _sPO,
  setPurchaseInvoices as _sPI, setShipments as _sShip, setStockOperations as _sOps,
  setAuditTrail as _sAudit, setTransactionLogs as _sTxn, setApprovalRequests as _sAppr,
  setDamageRecords as _sDmg, setSerialLogs as _sSerial, setVendorPayments as _sVP,
  setDocNumberConfigs as _sDocCfg, setPermissionMatrix as _sPerm,
  setCompanyProfile as _sProfile, setPgConnected as _sPg, setActiveUser as _sActive,
  getPgConnected as _gPg, getActiveUser as _gActive, getDataVersion as _gVer,
  setDataVersion as _sVer,
} from './state/runtimeState';

const sharedStateAccessors: SharedStateAccessors = {
  setUsers: _sUsers, setSuppliers: _sSuppliers, setUomList: _sUom, setLocationRecords: _sLoc,
  setBranches: _sBranches, setFiscalYears: _sFY, setProducts: _sProducts, setCategories: _sCats,
  setInventoryStock: _sStock, setAssetRegister: _sAssets, setCustomerDeviceRecords: _sCDR,
  setCustomerMasterRecords: _sCMR, setPurchaseOrders: _sPO, setPurchaseInvoices: _sPI,
  setShipments: _sShip, setStockOperations: _sOps, setAuditTrail: _sAudit,
  setTransactionLogs: _sTxn, setApprovalRequests: _sAppr, setDamageRecords: _sDmg,
  setSerialLogs: _sSerial, setVendorPayments: _sVP, setDocNumberConfigs: _sDocCfg,
  setPermissionMatrix: _sPerm, setCompanyProfile: _sProfile, setPgConnected: _sPg,
  setActiveUser: _sActive, getPgConnected: _gPg, getActiveUser: _gActive,
  getDataVersion: _gVer, setDataVersion: _sVer,
};
export { sharedStateAccessors };

// ---------------------------------------------------------------------------
// Express app factory (middleware pipeline unchanged).
// ---------------------------------------------------------------------------
export function createApp(): express.Express {
  const app = express();

  // Measure before any router so every API request, including rejected auth
  // requests and unmatched routes, contributes to the latency snapshot.
  app.use(httpMetricsMiddleware);

  // SCALE-3: every request gets a read-routing context. The first write it runs
  // (through the primary pool or an explicit transaction) marks it, and from
  // then on its replica-eligible reads go to the primary so it can see its own
  // write. Outside a request the context is absent and replica reads are allowed.
  app.use((_req, _res, next) => runWithReadContext(next));

  // TRUST_PROXY (documented in .env.example). Behind a reverse proxy every
  // request otherwise appears to arrive from the proxy's own IP, so req.ip
  // would collapse ALL clients into one bucket — which matters here because
  // req.ip is the key for the login rate limiter (buildRateLimitKey) and the
  // per-IP SSE connection cap. Off by default (direct LAN deployment, the
  // current topology); set TRUST_PROXY=true only when a proxy is in front.
  // Anything other than "1"/"true" leaves it off (fail-safe: never trust
  // client-supplied X-Forwarded-For unless explicitly told to).
  if (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', true);
  }

  // Security headers (audit backlog #2). Helmet's defaults set CSP,
  // X-Content-Type-Options, X-Frame-Options, etc. CSP's default-src 'self'
  // is safe for the JSON API surface; the Vite-built client is served
  // separately (or via a reverse proxy). HSTS is DISABLED because this app
  // serves plain HTTP on the company's own LAN server — an HSTS header on an
  // http:// response is ignored by browsers and misleading; when TLS is
  // introduced (e.g. a reverse proxy), re-enable hsts or add the header at
  // the proxy.
  // CSP applies in production AND in tests (NODE_ENV=test exercises the
  // production security posture); only the DEV server skips it, because
  // Vite's dev middleware injects inline module scripts (react-refresh
  // preamble, /@vite/client) and opens an HMR websocket — all rejected by
  // script-src 'self', which made the page load BLANK under `npm run dev`.
  const isDevServer = process.env.NODE_ENV === 'development';
  app.use(
    helmet({
      contentSecurityPolicy: isDevServer
        ? false
        : {
            directives: {
              ...helmet.contentSecurityPolicy.getDefaultDirectives(),
              'upgrade-insecure-requests': null, // allow plain-HTTP on the LAN
            },
          },
      strictTransportSecurity: false,
    })
  );

  // Large JSON payloads (bootstrap, customer pages, financial reports) are the
  // dominant egress at 500 concurrent users. Compress only bodies above 1 KiB
  // and leave the long-lived SSE stream uncompressed.
  app.use(
    compression({
      threshold: 1024,
      filter: (req, res) => req.path !== '/api/sync/stream' && compression.filter(req, res),
    })
  );

  // JSON body limit (audit backlog #2): honor JSON_BODY_LIMIT when set
  // (e.g. '25mb' for large PO/invoice item payloads), default 1mb —
  // express's default — otherwise. Rejects oversized bodies with 413.
  // sizeFromEnv rejects garbage ('25 b', 'abc', '0mb') with a warning
  // instead of producing a NaN/zero limit (backlog #4).
  const jsonBodyLimit = sizeFromEnv('JSON_BODY_LIMIT', '1mb', { minBytes: 1024 });
  // Proof-of-work captures travel as base64 JSON: a 2 MiB photo is ~2.8 MB on
  // the wire, so the evidence routes carry their own ceiling. The validator in
  // workOrderEvidence.service still enforces the real 2 MiB limit — without
  // this the generic parser answered 413 for anything above ~750 KiB, so the
  // documented ceiling was unreachable.
  const evidenceBodyLimit = sizeFromEnv('EVIDENCE_BODY_LIMIT', '4mb', { minBytes: 1024 * 1024 });
  app.use(
    ['/api/v1/workplace/jobs/:id/evidence', '/api/field-work-orders/:id/evidence'],
    express.json({ limit: evidenceBodyLimit })
  );
  app.use(express.json({ limit: jsonBodyLimit }));

  // Health & Control Plane Endpoints FIRST before any other routes or middleware
  app.get('/api/health', (req, res) => {
    // Retry counters ride along with the liveness check: this endpoint stays
    // reachable when PostgreSQL is down, which is exactly when monitoring
    // needs to see contention. They are counts only — no request data. The
    // read-routing block (SCALE-3) shows which target served the last
    // replica-eligible read and the lag it measured, so a fallback to the
    // primary is visible during an incident instead of silent.
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      transactionRetries: transactionRetryMetrics(),
      readRouting: readRouterStatus(),
    });
  });

  // Global Backend Authentication Middleware for all API routes
  app.use('/api', authenticateUser);
  // Partner API keys resolve to a synthetic principal before any auth check,
  // so the RBAC, branch and fiscal-year guards below run on a key unchanged.
  app.use('/api', apiKeyAuth);
  // The person behind every serial movement this request makes. The entry
  // builders read it (services/serialActor.ts) and the register's drill-down
  // prints it as "Action By"; a request with no principal records nothing.
  app.use('/api', (req, _res, next) => runWithSerialActor(serialActorOf((req as any).user), next));
  // A posting flow that skips a narration template for its default text
  // reports why in this response header before the body is sent.
  app.use('/api', (_req, res, next) =>
    runWithNarrationWarnings((warnings) => {
      res.setHeader('X-Narration-Warning', encodeURIComponent(warnings.join(' | ')));
    }, next)
  );

  app.use('/api', (req, res, next) => {
    const publicRoutes = new Set([
      '/auth/setup-status',
      '/auth/setup-superadmin',
      '/auth/forgot-password',
      '/auth/login',
      // The mobile client signs in and rotates its refresh token without a
      // bearer token; both handlers authenticate against the users table /
      // the stored refresh hash, so they are public in the same sense login is.
      '/v1/auth/login',
      '/v1/auth/refresh',
      '/v1/auth/logout',
      '/db/status',
      '/health',
    ]);
    if (publicRoutes.has(req.path)) return next();
    // The sync routes are NOT public (audit backlog #2): they carry their own
    // SSE-capable auth that also accepts the token as a query parameter, since
    // EventSource cannot send headers. The stream additionally gets a
    // per-IP concurrent-connection cap (each open stream holds a socket, an
    // sseClients entry and a keep-alive timer).
    if (req.path === '/sync/stream') {
      return sseConnectionLimit(req, res, () => requireSseAuth(req, res, next));
    }
    if (req.path.startsWith('/sync/')) return requireSseAuth(req, res, next);
    return requireAuth(req, res, next);
  });
  app.use('/api', requirePostgres);
  // OPS-2: the one post-write bump point for the bootstrap payload version.
  app.use('/api', bumpStateVersionOnWrite);
  app.use('/api', enforceFiscalYearWriteAccess);
  app.use('/api', enforceOperationalPermissions);
  app.use('/api', enforceBranchAccess);

  // Every PG-connected list/detail read goes back to PostgreSQL through a
  // bounded repository query. There is no full-cache refresh on the write path.

  return app;
}

export function registerAllRoutes(expressApp: express.Express) {
  registerLeftoverFiscalRoutes(expressApp);
  registerSyncRoutes(expressApp);
  registerPermissionsRoutes(expressApp);
  registerSettingsRoutes(expressApp);
  registerBootstrapRoutes(expressApp);
  registerMiscRoutes(expressApp);
  registerAdminRoutes(expressApp);
  registerAuthRoutes(expressApp);
  registerMasterdataRoutes(expressApp);
  registerInventoryRoutes(expressApp);
  registerWarrantyRoutes(expressApp);
  registerFieldWorkOrderRoutes(expressApp);
  registerEmployeeStockRoutes(expressApp);
  registerProcurementRoutes(expressApp);
  registerSalesRoutes(expressApp);
  registerShipmentsRoutes(expressApp);
  registerReportsRoutes(expressApp);
  registerAccountingRoutes(expressApp);
  registerPayrollRoutes(expressApp);
  registerHrRoutes(expressApp);
  // The mobile client and the external partner surface are registered after the
  // domain routes so their paths never shadow an existing endpoint, and before
  // the error handler so their throws are mapped like every other route.
  registerMobileRoutes(expressApp);
  registerPartnerRoutes(expressApp);

  // Central structured-error handler must be registered LAST so every route's
  // thrown ApiError is converted to a standard JSON response.
  expressApp.use(errorHandler);
}
