import React, { useEffect, useMemo, useState } from 'react';
import {
  FiscalYear,
  FinancialSummary,
  Product,
  InventoryStock,
  PurchaseInvoice,
  PurchaseOrder,
  Shipment,
  ApprovalRequest,
  User,
  CompanyProfile,
} from '../../types';
import { filterFiscalYears } from '../../utils/permissions';
import { FiscalYearSelect } from '../../components/common/FiscalYearSelect';
import { useDialog } from '../../components/common/DialogProvider';
import { LoadStateNotice } from '../../components/common/LoadStateNotice';
import { useActivationKey, useDeferredKey, useTabActive } from '../../components/common/KeepMounted';
import { api } from '../../services/api';
import { useFixedAssetOverview } from '../../services/useFixedAssetOverview';
import type { OpeningReadinessResponse } from '../../services/api/accounting';
import type { NavTab } from '../../components/layout/Sidebar';
import {
  Lock,
  Unlock,
  CheckCircle2,
  AlertTriangle,
  Calendar,
  Sparkles,
  ShieldCheck,
  ArrowRight,
  ArrowLeft,
  FileCheck2,
  Building2,
  Calculator,
  Scale,
  KeyRound,
  Download,
  Award,
  Wallet,
  CalendarDays,
  Info,
  Trash2,
  Package,
  Landmark,
  TrendingDown,
} from 'lucide-react';
import { TablePagination, useClientPagination } from '../../components/common/TablePagination';
import { KpiStrip } from '../../components/common/KpiStrip';
import { linkButton } from '../../components/common/styleConstants';
import { useBootstrapData } from '../../contexts/AppProviders';

interface FiscalYearClosingWizardProps {
  fiscalYears: FiscalYear[];
  onSetCurrentFiscalYear: (id: string) => Promise<void>;
  onCloseFiscalYear: (id: string, credentials: { adminEmail: string; adminPassword: string }) => Promise<void>;
  onReopenFiscalYear: (id: string, credentials: { adminEmail: string; adminPassword: string }) => Promise<void>;
  onCreateFiscalYear?: (input: {
    code: string;
    startDateAD: string;
    endDateAD: string;
    startDateBS: string;
    endDateBS: string;
  }) => Promise<FiscalYear>;
  onDeleteFiscalYear?: (id: string) => Promise<{ message: string; id: string }>;
  onInitializeOpeningStock: (
    id: string
  ) => Promise<{ targetFiscalYear: FiscalYear; recordsCreated: number; manualRowsPreserved?: number }>;
  onRollForwardVendorOpenings: (
    id: string
  ) => Promise<{ targetFiscalYear: FiscalYear; recordsCreated: number; manualRowsPreserved?: number }>;
  dateMode: 'BS' | 'AD';
  /** ASSET-1: bumped by App when fixed assets change. */
  refreshToken?: number;
  /** Header branch whose purchase documents the diagnostics read. */
  branchId?: string;
  /** Bumped by App on procurement/shipment events and manual refreshes. */
  sseRefreshKey?: number;
  currentUser: User | null;
  onRefreshData?: () => Promise<void>;
  /** Globally selected fiscal year id (app-wide scope). */
  selectedFiscalYearId?: string;
  /** Update the global fiscal-year view when the user changes it here. */
  onSelectFiscalYear?: (fiscalYearId: string) => void;
  /** Navigate to a different tab in the app (used for diagnostic links). */
  onNavigateTab?: (tab: NavTab) => void;
}

export const FiscalYearClosingWizard: React.FC<FiscalYearClosingWizardProps> = ({
  fiscalYears,
  onSetCurrentFiscalYear,
  onCloseFiscalYear,
  onReopenFiscalYear,
  onCreateFiscalYear,
  onDeleteFiscalYear,
  onInitializeOpeningStock,
  onRollForwardVendorOpenings,
  dateMode,
  refreshToken: rawRefreshToken = 0,
  branchId,
  sseRefreshKey: rawSseRefreshKey,
  currentUser,
  onRefreshData,
  selectedFiscalYearId,
  onSelectFiscalYear,
  onNavigateTab,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { approvalRequests, companyProfile, financialSummary, products, stock } = useBootstrapData();
  const refreshToken = useDeferredKey('fiscal-year-closing', rawRefreshToken);
  const sseRefreshKey = useDeferredKey('fiscal-year-closing', rawSseRefreshKey);
  const { confirm: confirmDialog } = useDialog();
  const defaultFiscalYear: FiscalYear | undefined = fiscalYears.find((fy) => fy.isCurrent) || fiscalYears[0];
  const [selectedFyId, setSelectedFyId] = useState<string>(defaultFiscalYear?.id || '');
  const currentFy: FiscalYear | undefined = fiscalYears.find((fy) => fy.id === selectedFyId) || defaultFiscalYear;
  const nextFiscalYear = useMemo(() => {
    if (!currentFy) return undefined;
    return [...fiscalYears]
      .filter((fy) => fy.id !== currentFy.id && String(fy.startDateAD) > String(currentFy.startDateAD))
      .sort((a, b) => String(a.startDateAD).localeCompare(String(b.startDateAD)))[0];
  }, [fiscalYears, currentFy]);
  const [openingReadiness, setOpeningReadiness] = useState<OpeningReadinessResponse | null>(null);
  const [openingReadinessLoading, setOpeningReadinessLoading] = useState(false);
  const [openingReadinessError, setOpeningReadinessError] = useState('');
  // ASSET-1: gross cost, annual depreciation and the missing-rate diagnostics
  // for the closing year, from the server overview (session branch scope).
  const assetOverview = useFixedAssetOverview({ asOf: currentFy?.endDateAD }, refreshToken);
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [isLocked, setIsLocked] = useState<boolean>(currentFy?.isClosed || false);
  const [adminEmail, setAdminEmail] = useState<string>(currentUser?.role === 'SUPER_ADMIN' ? currentUser.email : '');
  const [adminPassword, setAdminPassword] = useState<string>('');
  const [showUnlockAuth, setShowUnlockAuth] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');
  const [isProcessingStep, setIsProcessingStep] = useState<boolean>(false);
  const [step4Completed, setStep4Completed] = useState<boolean>(false);
  const [step5Completed, setStep5Completed] = useState<boolean>(false);

  // Nepali Fiscal Year Accounting Periods overview table (sorted newest first).
  const periodsSorted = useMemo(
    () => [...fiscalYears].sort((a, b) => String(b.startDateAD).localeCompare(String(a.startDateAD))),
    [fiscalYears]
  );
  const periodsPagination = useClientPagination(periodsSorted, 3, []);
  const [viewFiscalYearId, setViewFiscalYearId] = useState<string>('');
  const activePeriodFyId =
    viewFiscalYearId ||
    (selectedFiscalYearId && fiscalYears.some((f) => f.id === selectedFiscalYearId)
      ? selectedFiscalYearId
      : '') ||
    fiscalYears.find((f) => f.isCurrent)?.id ||
    periodsSorted[0]?.id ||
    '';

  // Period status helpers — mirror the wizard's live lock state.
  const isPeriodLocked = (fy: FiscalYear) => Boolean(fy.isClosed);
  const isPeriodActive = (fy: FiscalYear) => Boolean(fy.isCurrent);

  // Diagnostic ID → NavTab mapping for clickable "Go to" links
  const diagnosticNavMap: Record<string, NavTab> = {
    'unclosed-pos': 'purchase-list',        // Purchase Orders / Invoices
    'stock-reconciliation': 'physical-stock-audit', // Physical Stock Audit
    'asset-depreciation': 'fixed-assets',   // Fixed Asset Register
    'vat-register': 'vat-register',         // VAT Register
    'vat-return': 'vat-return',             // Monthly VAT Return
  };

  const [openingStockMessage, setOpeningStockMessage] = useState<string>('');
  const [vendorOpeningMessage, setVendorOpeningMessage] = useState<string>('');

  // Add-Fiscal-Year inline form state (only the current active period may be created before it).
  const [showAddFiscalYearForm, setShowAddFiscalYearForm] = useState<boolean>(false);
  const [newFyForm, setNewFyForm] = useState({
    code: '',
    startDateAD: '',
    endDateAD: '',
    startDateBS: '',
    endDateBS: '',
  });
  const [fyFormError, setFyFormError] = useState<string>('');
  const [fyFormSuccess, setFyFormSuccess] = useState<string>('');
  // Row-level delete error surfaced per fiscal year.
  const [fyDeleteError, setFyDeleteError] = useState<string>('');
  const isSuperAdmin = currentUser?.role === 'SUPER_ADMIN';

  const now = new Date();
  const todayAD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const isClosingEligible = Boolean(currentFy?.endDateAD && currentFy.endDateAD < todayAD);

  // The diagnostics and the closing VAT total read the purchase documents of
  // the fiscal year being closed — not the header FY's bootstrap slice. This
  // scoped read is loaded only while the wizard is the visible tab, re-reads
  // on every re-activation and on procurement/shipment events, and keeps the
  // last loaded documents for THIS FY on a failure (with a retry) instead of
  // reporting a fresh year as empty.
  const [closeDocuments, setCloseDocuments] = useState<{
    fiscalYearId: string;
    purchaseOrders: PurchaseOrder[];
    purchaseInvoices: PurchaseInvoice[];
    shipments: Shipment[];
    loading: boolean;
    error: string;
  }>({
    fiscalYearId: '',
    purchaseOrders: [],
    purchaseInvoices: [],
    shipments: [],
    loading: false,
    error: '',
  });
  const [documentsRetryKey, setDocumentsRetryKey] = useState(0);
  const isTabActive = useTabActive('fiscal-year-closing');
  const activationKey = useActivationKey('fiscal-year-closing');
  const documentsMatch = Boolean(currentFy && closeDocuments.fiscalYearId === currentFy.id);
  const purchaseOrders = documentsMatch ? closeDocuments.purchaseOrders : [];
  const purchaseInvoices = documentsMatch
    ? closeDocuments.purchaseInvoices.filter((inv) => inv.status !== 'CANCELLED')
    : [];
  const shipments = documentsMatch ? closeDocuments.shipments : [];
  const documentsReady = documentsMatch && !closeDocuments.loading && !closeDocuments.error;

  useEffect(() => {
    if (!isTabActive || !currentFy?.startDateAD || !currentFy?.endDateAD) return;
    const fiscalYearId = currentFy.id;
    let cancelled = false;
    setCloseDocuments((prev) =>
      prev.fiscalYearId === fiscalYearId
        ? { ...prev, loading: true, error: '' }
        : {
            fiscalYearId,
            purchaseOrders: [],
            purchaseInvoices: [],
            shipments: [],
            loading: true,
            error: '',
          }
    );
    const scope = {
      branchId,
      dateFromAD: currentFy.startDateAD,
      dateToAD: currentFy.endDateAD,
    };
    (async () => {
      try {
        const [poResponse, piResponse, shipmentRows] = await Promise.all([
          api.getPurchaseOrders({ ...scope, all: true }),
          api.getPurchaseInvoices({ ...scope, all: true }),
          // Only in-flight transfers can block a close, so the read is
          // status-filtered and therefore bounded — the year's whole dispatch
          // history no longer has to fit in one response (VOL-3).
          api.getShipments({ ...scope, status: 'DISPATCHED,IN_TRANSIT,DISCREPANCY' }),
        ]);
        if (cancelled) return;
        setCloseDocuments({
          fiscalYearId,
          purchaseOrders: Array.isArray(poResponse) ? poResponse : poResponse.data,
          purchaseInvoices: Array.isArray(piResponse) ? piResponse : piResponse.data,
          shipments: Array.isArray(shipmentRows) ? shipmentRows : [],
          loading: false,
          error: '',
        });
      } catch (err: any) {
        if (cancelled) return;
        setCloseDocuments((prev) => ({
          ...prev,
          fiscalYearId,
          loading: false,
          error:
            err?.message ||
            'Could not load this fiscal year\'s purchase documents from the database.',
        }));
      }
    })();
    return () => {
      cancelled = true;
    };
    // The selected FY can differ from the header's, so its AD range is the scope.
  }, [isTabActive, currentFy?.id, currentFy?.startDateAD, currentFy?.endDateAD, branchId, activationKey, sseRefreshKey, documentsRetryKey]);

  useEffect(() => {
    if (!isTabActive || !nextFiscalYear?.id) {
      setOpeningReadiness(null);
      setOpeningReadinessError('');
      setOpeningReadinessLoading(false);
      return;
    }
    let cancelled = false;
    setOpeningReadinessLoading(true);
    setOpeningReadinessError('');
    void api.getOpeningReadiness(nextFiscalYear.id, branchId && branchId !== 'ALL' ? branchId : undefined)
      .then((result) => {
        if (!cancelled) setOpeningReadiness(result);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setOpeningReadiness(null);
        setOpeningReadinessError(err?.message || 'Opening-balance readiness could not be checked.');
      })
      .finally(() => {
        if (!cancelled) setOpeningReadinessLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isTabActive, nextFiscalYear?.id, branchId, activationKey, sseRefreshKey]);

  useEffect(() => {
    if (!currentFy && defaultFiscalYear) setSelectedFyId(defaultFiscalYear.id);
  }, [currentFy, defaultFiscalYear]);

  // Keep the wizard in sync with the app-wide fiscal-year view (header /
  // other fiscal-year pages) whenever the user changes it elsewhere.
  useEffect(() => {
    if (selectedFiscalYearId && fiscalYears.some((f) => f.id === selectedFiscalYearId) && selectedFiscalYearId !== selectedFyId) {
      setSelectedFyId(selectedFiscalYearId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFiscalYearId, fiscalYears]);

  useEffect(() => {
    setIsLocked(currentFy?.isClosed || false);
    setCurrentStep(1);
    setAdminEmail(currentUser?.role === 'SUPER_ADMIN' ? currentUser.email : '');
    setAdminPassword('');
    setShowUnlockAuth(false);
    setAuthError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFy?.id, currentFy?.isClosed]);

  // Financial Metrics for the Closing Year
  const closingMetrics = useMemo(() => {
    let inventoryValue = 0;
    stock.forEach((s) => {
      const prod = products.find((p) => p.id === s.productId);
      if (prod) {
        inventoryValue += s.quantityOnHand * (prod.costPrice || 0);
      }
    });

    // ASSET-1: the server overview computes these with the same 15% statutory
    // fallback over every asset; the wizard no longer walks the whole table.
    const fixedAssetValue = assetOverview.overview?.totals.acquisitionCost ?? 0;
    const annualDepreciation = assetOverview.overview?.closing.annualDepreciation ?? 0;

    let vatInputTax = 0;
    const fStart = currentFy?.startDateAD;
    const fEnd = currentFy?.endDateAD;
    purchaseInvoices.forEach((inv) => {
      const day = String(inv.invoiceDateAD || '').slice(0, 10);
      if (fStart && fEnd && day >= fStart && day <= fEnd) {
        // PostgreSQL NUMERIC arrives as a string; coerce or two VAT rows
        // concatenate ("02925.0016250.00") instead of adding.
        vatInputTax += Number(inv.vatAmount) || 0;
      }
    });

    return {
      inventoryValue,
      fixedAssetValue,
      annualDepreciation,
      netAssetValue: fixedAssetValue - annualDepreciation,
      vatInputTax,
      // Do not manufacture accounting entries during close. Sales revenue and
      // COGS come from posted customer sales (STOCK_OUT operations via the
      // financial summary); operating expenses are zero until an expense
      // ledger exists.
      totalSalesRevenue: financialSummary.totalSalesRevenue || 0,
      totalCOGS: financialSummary.totalCostOfGoodsSold || 0,
      totalExpenses: 0,
    };
  }, [stock, products, assetOverview.overview, purchaseInvoices, financialSummary, currentFy]);

  // ---- STEP 1 PRE-CLOSING DIAGNOSTICS (live, data-driven) ----
  // Every check is computed from real DB-backed records passed into the
  // wizard, scoped to the selected closing fiscal year via its AD range.
  const preCloseDiagnostics = useMemo(() => {
    if (!currentFy) return [];
    const fyCode = `FY ${currentFy.code}`;
    // Never report a year as "Ready" from an empty array: until the scoped
    // document read for this FY lands, every purchase-based check is unknown.
    if (!documentsReady) {
      return [
        {
          id: 'fy-documents',
          title: 'Fiscal-Year Purchase Documents',
          status: (closeDocuments.error ? 'critical' : 'warning') as 'warning' | 'critical',
          badge: closeDocuments.error ? 'Unavailable' : 'Loading',
          detail: closeDocuments.error
            ? `Could not verify purchase orders, vendor bills and shipments for ${fyCode}. ${closeDocuments.error}`
            : `Loading purchase orders, vendor bills and shipments for ${fyCode}…`,
        },
      ];
    }
    const fyStart = currentFy.startDateAD;
    const fyEnd = currentFy.endDateAD;
    const inFy = (d?: string | null) => {
      if (!d) return false;
      const day = String(d).slice(0, 10);
      return day >= fyStart && day <= fyEnd;
    };

    // 1) Unclosed Purchase Orders + inbound shipments still in flight.
    const fyPos = (purchaseOrders || []).filter((po) => inFy(po.orderDateAD));
    const openStatuses = ['DRAFT', 'APPROVED', 'SENT', 'IN_PROGRESS'];
    const openPos = fyPos.filter((po) => openStatuses.includes(po.status));
    const fyShipments = (shipments || []).filter((s) => inFy(s.dispatchDateAD));
    const openShipments = fyShipments.filter(
      (s) => s.status === 'DISPATCHED' || s.status === 'IN_TRANSIT'
    );
    const openRefs = [
      ...openPos.map((po) => po.poNumber),
      ...openShipments.map((s) => s.trackingCode),
    ];
    const unclosedBlocking = openRefs.length > 0;
    const poDiagnostic = {
      id: 'unclosed-pos',
      title: 'Unclosed Purchase Orders',
      status: (unclosedBlocking ? 'critical' : 'ready') as 'ready' | 'warning' | 'critical',
      badge: unclosedBlocking ? `${openRefs.length} Open` : 'Ready',
      detail: unclosedBlocking
        ? `${openRefs.length} inbound document(s) still open in ${fyCode}: ${openRefs
            .slice(0, 4)
            .join(', ')}${openRefs.length > 4 ? '…' : ''}. Fully receive or cancel before closing.`
        : `${fyPos.length} purchase order(s); every transfer in ${fyCode} is received or cancelled.`,
    };

    // 2) Physical stock count reconciliation (audit batches).
    // Scope by fiscal_year_id when the payload carries it (DB column is now
    // returned by bootstrap); otherwise fall back to the request date range.
    // Bootstrap also used to return `requestedAtAd` — accept both casings.
    const fyAudits = (approvalRequests || []).filter((r) => {
      if (r.type !== 'STOCK_AUDIT_RECONCILIATION') return false;
      if ((r as any).fiscalYearId) return (r as any).fiscalYearId === currentFy.id;
      return inFy((r as any).requestedAtAD ?? (r as any).requestedAtAd);
    });
    const pendingAudits = fyAudits.filter((r) => r.status === 'PENDING');
    const pendingAuditRefs = pendingAudits.map(
      (r) => (r as any).auditData?.auditRefNumber || r.deviceSerial || r.requestNumber
    );
    const stockReconDiagnostic = {
      id: 'stock-reconciliation',
      title: 'Physical Stock Count Reconciliation',
      status: (pendingAudits.length ? 'critical' : 'ready') as 'ready' | 'warning' | 'critical',
      badge: pendingAudits.length ? `${pendingAudits.length} Pending` : 'Reconciled',
      detail: pendingAudits.length
        ? `${pendingAudits.length} audit batch(es) awaiting reconciliation approval in ${fyCode} (${pendingAuditRefs
            .slice(0, 3)
            .join(', ')}${pendingAuditRefs.length > 3 ? '…' : ''}). Approve them in Physical Stock Audit before closing.`
        : `${fyAudits.length} audit batch(es) in ${fyCode} are reconciled — physical counts match the ledger.`,
    };

    // 3) Fixed asset depreciation ledger. ASSET-1: active count and the
    // missing-rate tags come from the server's closing summary.
    const assetClosing = assetOverview.overview?.closing;
    const activeCount = assetClosing?.activeCount ?? 0;
    const missingRateCount = assetClosing?.missingRateCount ?? 0;
    const missingRateTags = assetClosing?.missingRateTags ?? [];
    const depreciationAmount = assetClosing?.annualDepreciation ?? 0;
    const assetDiagnostic = {
      id: 'asset-depreciation',
      title: 'Fixed Asset Depreciation Ledger',
      status: (activeCount === 0
        ? 'warning'
        : missingRateCount
        ? 'critical'
        : 'ready') as 'ready' | 'warning' | 'critical',
      badge:
        activeCount === 0
          ? 'No Assets'
          : missingRateCount
          ? `${missingRateCount} Missing Rate`
          : 'Ready to Post',
      detail:
        activeCount === 0
          ? `No active fixed assets are registered — the depreciation journal will be skipped. Confirm this is expected before closing ${fyCode}.`
          : missingRateCount
          ? `${missingRateCount} asset(s) missing a valid depreciation rate (${missingRateTags.join(
              ', '
            )}${missingRateCount > 3 ? '…' : ''}). Fix them in the Fixed Asset Register.`
          : `Annual depreciation NPR ${depreciationAmount.toLocaleString()} computed for ${activeCount} active fixed asset(s) using statutory rates.`,
    };

    // 4) Purchase VAT register (input tax) — output tax is on the sales side.
    const fyInvoices = (purchaseInvoices || []).filter((inv) => inFy(inv.invoiceDateAD));
    const vatInputTax = fyInvoices.reduce((sum, inv) => sum + (Number(inv.vatAmount) || 0), 0);
    const salesRevenue = financialSummary?.totalSalesRevenue || 0;
    const vatDiagnostic = {
      id: 'vat-register',
      title: 'Purchase VAT Register (Input Tax)',
      status: (fyInvoices.length === 0 ? 'warning' : 'ready') as 'ready' | 'warning' | 'critical',
      badge: fyInvoices.length === 0 ? 'No Input VAT' : 'Reconciled',
      detail:
        fyInvoices.length === 0
          ? `No purchase invoices are posted in ${fyCode} — the VAT input register is empty for Ashadh end.`
          : `Total VAT Input Tax NPR ${vatInputTax.toLocaleString()} across ${fyInvoices.length} purchase invoice(s) in ${fyCode}; reference sales revenue NPR ${salesRevenue.toLocaleString()}.`,
    };

    const openingIncomplete = Boolean(openingReadiness && !openingReadiness.ready);
    const missingBranches = openingIncomplete
      ? (openingReadiness?.branches || []).filter((branch) => branch.missing.length > 0)
      : [];
    const openingDiagnostic = {
      id: 'opening-readiness',
      title: nextFiscalYear ? `Opening Balances Readiness — FY ${nextFiscalYear.code}` : 'Opening Balances Readiness',
      status: (!nextFiscalYear ? 'ready' : openingReadinessError || openingIncomplete ? 'warning' : 'ready') as
        | 'ready'
        | 'warning'
        | 'critical',
      badge: !nextFiscalYear
        ? 'No Next Year'
        : openingReadinessLoading && !openingReadiness
        ? 'Checking…'
        : openingReadinessError
        ? 'Check Failed'
        : openingIncomplete
        ? `${openingReadiness?.missingCount ?? 0} Missing`
        : 'Ready',
      detail: !nextFiscalYear
        ? 'No later fiscal year exists yet. Create the next year and save its opening balances before closing this one.'
        : openingReadinessError
        ? `Could not check opening balances for FY ${nextFiscalYear.code}: ${openingReadinessError}`
        : openingReadinessLoading && !openingReadiness
        ? `Checking opening balances for FY ${nextFiscalYear.code}…`
        : openingIncomplete
        ? `${missingBranches
            .slice(0, 5)
            .map((branch) => `${branch.branchName}: ${branch.missing.join(', ')}`)
            .join('; ')}${missingBranches.length > 5 ? '; …' : ''}. Save the missing openings before closing ${fyCode}.`
        : openingReadiness
        ? `All opening-balance registers (GL, customer, stock, vendor) exist for FY ${nextFiscalYear.code}.`
        : `Checking opening balances for FY ${nextFiscalYear.code}…`,
    };

    return [poDiagnostic, stockReconDiagnostic, assetDiagnostic, vatDiagnostic, openingDiagnostic];
  }, [
    currentFy,
    documentsReady,
    closeDocuments.error,
    purchaseOrders,
    shipments,
    approvalRequests,
    assetOverview.overview,
    purchaseInvoices,
    financialSummary,
    nextFiscalYear,
    openingReadiness,
    openingReadinessLoading,
    openingReadinessError,
  ]);

  const diagnosticCounts = useMemo(() => {
    const counts = { ready: 0, warning: 0, critical: 0 };
    preCloseDiagnostics.forEach((d) => {
      counts[d.status] += 1;
    });
    return counts;
  }, [preCloseDiagnostics]);

  // Steps definition
  const wizardSteps = [
    { number: 1, title: 'Pre-Closing Audit & Diagnostics', icon: FileCheck2 },
    { number: 2, title: 'Asset Depreciation & Stock Valuation Lock', icon: Calculator },
    { number: 3, title: 'Financial Summary & Surplus Estimate', icon: Scale },
    { number: 4, title: 'Opening Balances Roll-Forward', icon: Building2 },
    { number: 5, title: 'Close Vendor Ledgers', icon: Wallet },
    { number: 6, title: 'Lock Period & Closing Snapshot', icon: ShieldCheck },
  ];

  const handleNextStep = () => {
    // Block navigation from Step 1 if critical issues exist, or while this
    // fiscal year's purchase documents are still loading/failed (closing on
    // an unverified ledger is exactly the risk the diagnostics exist for).
    if (currentStep === 1 && (!documentsReady || diagnosticCounts.critical > 0)) {
      // The blocking message in Step 1 already tells the user what's wrong
      return;
    }
    if (currentStep < 6) {
      setCurrentStep((prev) => prev + 1);
    }
  };

  const handlePrevStep = () => {
    if (currentStep > 1) {
      setCurrentStep((prev) => prev - 1);
    }
  };

  const handleAuthorizeLock = async () => {
    setAuthError('');
    if (!currentFy || !isClosingEligible) {
      setAuthError(`Fiscal year ${currentFy?.code || ''} cannot be closed until after its AD end date (${currentFy?.endDateAD || 'not configured'}).`);
      return;
    }
    if (!adminEmail.trim() || !adminPassword) {
      setAuthError('Please enter the Super Admin email address and password to authorize this closing.');
      return;
    }

    setIsProcessingStep(true);
    try {
      await onCloseFiscalYear(currentFy.id, { adminEmail: adminEmail.trim(), adminPassword });
      setIsLocked(true);
      setAdminPassword('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to close the fiscal year.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleUnlockPeriod = async () => {
    setAuthError('');
    if (!adminEmail.trim() || !adminPassword) {
      setAuthError('Please enter the Super Admin email address and password to unlock the period.');
      return;
    }
    setIsProcessingStep(true);
    try {
      if (!currentFy) return;
      await onReopenFiscalYear(currentFy.id, { adminEmail: adminEmail.trim(), adminPassword });
      setIsLocked(false);
      setShowUnlockAuth(false);
      setAdminPassword('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to unlock the fiscal year.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleInitializeOpeningStock = async () => {
    if (!currentFy) return;
    setOpeningStockMessage('');
    setIsProcessingStep(true);
    try {
      const result = await onInitializeOpeningStock(currentFy.id);
      setStep4Completed(true);
      const baseMessage = `${result.recordsCreated} opening-stock records prepared for FY ${result.targetFiscalYear.code}`;
      const preservedNote = result.manualRowsPreserved
        ? ` ${result.manualRowsPreserved} manually adjusted row(s) were preserved and not overwritten.`
        : '';
      setOpeningStockMessage(
        baseMessage +
          ' — every product × branch combination is included, with zero-quantity rows carried forward so no product or branch disappears from the new period.' +
          preservedNote
      );
    } catch (error) {
      setOpeningStockMessage(error instanceof Error ? error.message : 'Unable to initialize opening stock.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleRollForwardVendorOpenings = async () => {
    if (!currentFy) return;
    setVendorOpeningMessage('');
    setIsProcessingStep(true);
    try {
      const result = await onRollForwardVendorOpenings(currentFy.id);
      setStep5Completed(true);
      const baseMessage = `${result.recordsCreated} vendor opening-balance record(s) rolled forward to FY ${result.targetFiscalYear.code}`;
      const preservedNote = result.manualRowsPreserved
        ? ` ${result.manualRowsPreserved} manually adjusted row(s) were preserved and not overwritten.`
        : '';
      setVendorOpeningMessage(
        baseMessage +
          ' — each supplier × branch closing balance (invoices minus posted payments) is carried into the new period.' +
          preservedNote
      );
    } catch (error) {
      setVendorOpeningMessage(error instanceof Error ? error.message : 'Unable to close vendor ledgers.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleAddFiscalYearSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFyFormError('');
    setFyFormSuccess('');
    if (!onCreateFiscalYear) {
      setFyFormError('Adding fiscal years is not available for your account.');
      return;
    }
    const { code, startDateAD, endDateAD, startDateBS, endDateBS } = newFyForm;
    if (![code, startDateAD, endDateAD, startDateBS, endDateBS].every((v) => v.trim())) {
      setFyFormError('Please fill in the fiscal year code and all BS/AD period dates.');
      return;
    }
    if (Number.isNaN(Date.parse(startDateAD)) || Number.isNaN(Date.parse(endDateAD)) || startDateAD > endDateAD) {
      setFyFormError('Enter a valid AD period with an end date on or after the start date.');
      return;
    }
    setIsProcessingStep(true);
    try {
      const created = await onCreateFiscalYear({
        code: code.trim(),
        startDateAD,
        endDateAD,
        startDateBS: startDateBS.trim(),
        endDateBS: endDateBS.trim(),
      });
      setFyFormSuccess(`Fiscal year FY ${created.code} created successfully. It is marked Open and can be Set Active when it goes live.`);
      setNewFyForm({ code: '', startDateAD: '', endDateAD: '', startDateBS: '', endDateBS: '' });
      setShowAddFiscalYearForm(false);
      onSelectFiscalYear?.(created.id);
    } catch (error) {
      setFyFormError(error instanceof Error ? error.message : 'Unable to create fiscal year.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleDeleteFiscalYear = async (fy: FiscalYear) => {
    setFyDeleteError('');
    if (!onDeleteFiscalYear) {
      setFyDeleteError('Deleting fiscal years is not available for your account.');
      return;
    }
    const ok = await confirmDialog(`Delete fiscal year FY ${fy.code}?\n\nOnly a fiscal year with NO records attached can be deleted. This cannot be undone.`);
    if (!ok) return;

    setIsProcessingStep(true);
    try {
      await onDeleteFiscalYear(fy.id);
      if (selectedFyId === fy.id) {
        const remaining = fiscalYears.filter((x) => x.id !== fy.id);
        const nextFy = remaining.find((x) => x.isCurrent) || remaining[0];
        if (nextFy) {
          setSelectedFyId(nextFy.id);
          onSelectFiscalYear?.(nextFy.id);
        }
      }
    } catch (error) {
      setFyDeleteError(error instanceof Error ? error.message : 'Unable to delete fiscal year.');
    } finally {
      setIsProcessingStep(false);
    }
  };

  const handleDownloadClosingSnapshot = () => {
    const certText = `
=======${companyProfile?.name || 'INVENTORY MANAGEMENT SYSTEM'}=================================
       INVENTORY MANAGEMENT SYSTEM - FISCAL CLOSING
===================================================================
Fiscal Year Code: FY ${currentFy?.code || '2082/83'} BS
Nepali BS Period: ${currentFy?.startDateBS} to ${currentFy?.endDateBS}
Anno Domini AD:   ${currentFy?.startDateAD} to ${currentFy?.endDateAD}
Status:           CLOSED IN SYSTEM (management lock — not a statutory audit)
Closed By:        ${currentUser?.name || 'Administrator'} (${currentUser?.email})
Timestamp:        ${new Date().toISOString()}

-------------------------------------------------------------------
FINANCIAL & INVENTORY CLOSING SNAPSHOT (management figures — unaudited)
-------------------------------------------------------------------
Closing Stock Inventory Valuation:   NPR ${(closingMetrics.inventoryValue ?? 0).toLocaleString()}
Fixed Assets Gross Acquisition Cost: NPR ${(closingMetrics.fixedAssetValue ?? 0).toLocaleString()}
Calculated Annual Tax Depreciation:  NPR ${(closingMetrics.annualDepreciation ?? 0).toLocaleString()}
Net Fixed Asset Value Carrying:      NPR ${(closingMetrics.netAssetValue ?? 0).toLocaleString()}
VAT Input Tax (from purchase invoices): NPR ${(closingMetrics.vatInputTax ?? 0).toLocaleString()}
Posted Sales Revenue:                NPR ${(closingMetrics.totalSalesRevenue ?? 0).toLocaleString()}
-------------------------------------------------------------------
NOTE: Compiled from operational registers; this system has no general
ledger. Figures are unaudited and NOT approved for statutory/tax
filing. Consult a professional accountant for IRD submission.
===================================================================
`;

    const blob = new Blob([certText], { type: 'text/plain;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `Fiscal_Closing_Snapshot_FY_${currentFy?.code || '2082_83'}.txt`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="space-y-3">
      {/* HEADER BAR */}
      <div
        className={`p-3 rounded-2xl border flex flex-col md:flex-row items-start md:items-center justify-between gap-3 bg-white border-slate-200 text-slate-800 shadow-xs dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-100`}
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <div className="p-2.5 rounded-xl bg-indigo-600/10 text-indigo-500 border border-indigo-500/20">
              <Calendar className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-serif font-bold tracking-tight">
                  Fiscal Year End Closing & Lock Wizard
                </h2>
                <span className="px-2.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 dark:bg-indigo-950 dark:border-indigo-800 dark:text-indigo-300 font-mono text-xs font-bold">
                  FY {currentFy?.code} BS
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Guide for year-end inventory valuation, fixed asset depreciation, and period locking. For IRD/statutory filing, figures must be reviewed by a professional accountant.
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 self-end md:self-auto [&_button]:!h-8 [&_button]:!whitespace-nowrap [&_button]:!rounded-lg [&_button]:!px-2.5 [&_button]:!py-0 [&_button]:!text-xs">
          <label className="text-xs font-bold text-slate-600 dark:text-slate-300">
            Closing year
          </label>
          <FiscalYearSelect
            fiscalYears={filterFiscalYears(fiscalYears)}
            value={currentFy?.id || ''}
            onChange={(fyId) => {
              setSelectedFyId(fyId);
              onSelectFiscalYear?.(fyId);
            }}
            pageSize={3}
            showFyPrefix
            showStatus
            triggerClassName="rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-mono text-xs"
          />
          <div
            className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold border ${
              isLocked
                ? 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300 border-amber-300 dark:border-amber-700'
                : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700'
            }`}
          >
            {isLocked ? (
              <>
                <Lock className="h-4 w-4" />
                <span>Period Closed & Locked</span>
              </>
            ) : (
              <>
                <Unlock className="h-4 w-4" />
                <span>Period Open for Posting</span>
              </>
            )}
          </div>

          {isLocked && (
            <button
              type="button"
              onClick={() => {
                setShowUnlockAuth((prev) => !prev);
                setAuthError('');
              }}
              disabled={isProcessingStep}
              className="px-3 py-1.5 rounded-xl border border-slate-300 bg-white dark:border-slate-700 dark:bg-[#0f1218] hover:bg-slate-200 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-300 transition-colors cursor-pointer"
            >
              Unlock Period…
            </button>
          )}
        </div>
      </div>

      {!isClosingEligible && currentFy && !isLocked && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="font-bold">Closing unavailable:</span> FY {currentFy.code} ends on {currentFy.endDateAD}. It can only be closed after that date has passed.
        </div>
      )}

      {/* UNLOCK AUTHORIZATION PANEL — Super Admin re-authentication required */}
      {isLocked && showUnlockAuth && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200 space-y-3">
          <div className="flex items-center gap-2 font-bold">
            <KeyRound className="h-4 w-4" />
            <span>Super Admin Authorization Required to Unlock</span>
          </div>
          <p className="text-[11px] opacity-80">
            Unlocking a sealed fiscal period removes its compliance lock and re-opens it for backdated posting.
            Enter the Super Admin credentials to continue — verified server-side.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Super Admin Email</label>
              <input
                type="email"
                placeholder="superadmin@example.com"
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                className="px-3 py-1.5 text-xs rounded-xl border border-amber-300 dark:border-amber-500/40 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Password</label>
              <input
                type="password"
                placeholder="Enter password..."
                value={adminPassword}
                onChange={(e) => setAdminPassword(e.target.value)}
                className="px-3 py-1.5 text-xs rounded-xl border border-amber-300 dark:border-amber-500/40 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
            <button
              onClick={handleUnlockPeriod}
              disabled={isProcessingStep}
              className="px-4 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-bold transition-colors cursor-pointer"
            >
              {isProcessingStep ? 'Verifying…' : 'Confirm Unlock'}
            </button>
            <button
              onClick={() => {
                setShowUnlockAuth(false);
                setAuthError('');
              }}
              className="px-4 py-1.5 rounded-xl border border-amber-300 dark:border-amber-500/40 hover:bg-amber-100/60 dark:hover:bg-slate-800 font-semibold transition-colors cursor-pointer"
            >
              Cancel
            </button>
          </div>
          {authError && <p className="text-xs text-rose-500 dark:text-rose-300 font-semibold">{authError}</p>}
        </div>
      )}

      {/* STEPPER NAV BAR */}
      <div
        className={`p-3 rounded-2xl border bg-white border-slate-200 shadow-xs dark:bg-slate-900/60 dark:border-slate-800`}
      >
        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {wizardSteps.map((step) => {
            const isActive = currentStep === step.number;

            return (
              <button
                key={step.number}
                onClick={() => setCurrentStep(step.number)}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl transition-all cursor-pointer text-left ${isActive ? 'bg-indigo-600 text-white font-bold shadow-md' : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900 dark:bg-slate-800/40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'}`}
              >
                <div
                  className={`flex-shrink-0 w-6 h-6 rounded-lg flex items-center justify-center text-xs font-bold ${isActive ? 'bg-white text-indigo-700' : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300'}`}
                >
                  {step.number}
                </div>
                <div className="min-w-0 flex-1">
                  {/* Wrap, never clip: these six titles ARE the wizard's
                      navigation, and at 1440 they were ending in "…". */}
                  <p className="text-[11px] font-semibold leading-snug break-words">{step.title}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* WIZARD STEP CONTENT PANELS */}
      <div
        className={`p-4 rounded-2xl border min-h-[380px] flex flex-col justify-between space-y-6 bg-white border-slate-200 text-slate-800 shadow-xs dark:bg-slate-900/60 dark:border-slate-800 dark:text-slate-200`}
      >
        {/* The diagnostics, VAT total and closing snapshot read this FY's own
            purchase documents; a failed/loading read must not read as empty. */}
        <LoadStateNotice
          subject="this fiscal year's purchase documents"
          loading={closeDocuments.loading}
          error={closeDocuments.error}
          hasCachedRows={
            purchaseOrders.length > 0 || purchaseInvoices.length > 0 || shipments.length > 0
          }
          onRetry={() => setDocumentsRetryKey((key) => key + 1)}
          cachedNote=" Showing the last loaded documents for this fiscal year — close only after a successful reload."
          emptyNote=" The purchase diagnostics cannot be verified until this succeeds."
        />

        {/* STEP 1: PRE-CLOSING DIAGNOSTICS */}
        {currentStep === 1 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <FileCheck2 className="h-5 w-5 text-indigo-500" />
                <span>Step 1: System Pre-Closing Diagnostic Verification</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Live operational-readiness checks computed from the actual DB-backed ledgers for FY {currentFy?.code} BS.
              </p>
            </div>

            {diagnosticCounts.critical > 0 && (
              <div className="flex items-start gap-2 p-3 rounded-xl border border-rose-300/70 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-300 text-xs font-semibold">
                <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                <span>
                  {diagnosticCounts.critical} blocking issue(s) found. Resolve them before closing FY {currentFy?.code} BS.
                </span>
              </div>
            )}
            {diagnosticCounts.critical === 0 && diagnosticCounts.warning > 0 && (
              <div className="flex items-start gap-2 p-3 rounded-xl border border-amber-300/70 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200 text-xs font-semibold">
                <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                <span>
                  {diagnosticCounts.warning} warning(s) — review before closing FY {currentFy?.code} BS.
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {preCloseDiagnostics.map((diag) => {
                const isCritical = diag.status === 'critical';
                const isWarning = diag.status === 'warning';
                const navTarget = diagnosticNavMap[diag.id];
                return (
                  <div
                    key={diag.id}
                    className={`p-4 rounded-xl border space-y-2 ${
                      isCritical
                        ? 'border-rose-300 bg-rose-50/60 dark:border-rose-500/40 dark:bg-rose-950/30'
                        : isWarning
                        ? 'border-amber-300 bg-amber-50/60 dark:border-amber-500/40 dark:bg-amber-950/30'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-xs">{diag.title}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1 border ${
                          isCritical
                            ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30'
                            : isWarning
                            ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30'
                            : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                        }`}
                      >
                        {isCritical ? (
                          <AlertTriangle className="h-3 w-3" />
                        ) : isWarning ? (
                          <AlertTriangle className="h-3 w-3" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3" />
                        )}
                        {diag.badge}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">{diag.detail}</p>
                    {navTarget && onNavigateTab && (
                      <button
                        type="button"
                        onClick={() => onNavigateTab(navTarget)}
                        className={`mt-2 ${linkButton} text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer`}
                      >
                        <ArrowRight className="h-3 w-3" />
                        Go to {navTarget.replace(/-/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* STEP 2: ASSET DEPRECIATION & VALUATION LOCK */}
        {currentStep === 2 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Calculator className="h-5 w-5 text-indigo-500" />
                <span>Step 2: Stock Inventory Valuation & Fixed Asset Depreciation Lock</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Freeze ending inventory asset valuation and post fiscal year hardware depreciation.
              </p>
            </div>

            <KpiStrip
              items={[
                {
                  label: 'Closing Inventory Stock Value',
                  icon: <Package className="h-3.5 w-3.5" />,
                  tone: 'text-indigo-500 dark:text-indigo-400',
                  value: `NPR ${Math.round(Number(closingMetrics.inventoryValue) || 0).toLocaleString()}`,
                  hint: 'Evaluated at FIFO Cost Price',
                },
                {
                  label: 'Gross Fixed Asset Acquisition',
                  icon: <Landmark className="h-3.5 w-3.5" />,
                  tone: 'text-slate-500 dark:text-slate-400',
                  value: `NPR ${Math.round(Number(closingMetrics.fixedAssetValue) || 0).toLocaleString()}`,
                  hint: `${(assetOverview.overview?.total ?? 0).toLocaleString('en-IN')} Active Hardware Items`,
                },
                {
                  label: 'Calculated Year Depreciation',
                  icon: <TrendingDown className="h-3.5 w-3.5" />,
                  tone: 'text-amber-500 dark:text-amber-400',
                  value: `NPR ${Math.round(Number(closingMetrics.annualDepreciation) || 0).toLocaleString()}`,
                  hint: 'Income Tax Act Rates Applied',
                },
              ]}
            />
          </div>
        )}

        {/* STEP 3: TRIAL BALANCE & RETAINED EARNINGS */}
        {currentStep === 3 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Scale className="h-5 w-5 text-indigo-500" />
                <span>Step 3: Financial Summary &amp; Estimated Surplus Roll-Forward</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Review the year's stock movement, depreciation and an <strong>estimated</strong> trading
                surplus. This is a management estimate from operational registers — not a posted trial
                balance; no general-ledger retained-earnings transfer occurs.
              </p>
            </div>

            <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50 space-y-3 font-mono text-xs">
              <div className="flex justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-sans font-semibold text-slate-600 dark:text-slate-400">Posted Sales Revenue (customer product sales)</span>
                <span className="font-bold">NPR {(closingMetrics.totalSalesRevenue ?? 0).toLocaleString()}</span>
              </div>
              <div className="flex justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-sans font-semibold text-slate-600 dark:text-slate-400">Cost of Goods Sold (sold qty × cost price)</span>
                <span className="font-bold text-rose-500">-NPR {(closingMetrics.totalCOGS ?? 0).toLocaleString()}</span>
              </div>
              <div className="flex justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-sans font-semibold text-slate-600 dark:text-slate-400">Hardware Depreciation Expense (schedule)</span>
                <span className="font-bold text-rose-500">-NPR {(closingMetrics.annualDepreciation ?? 0).toLocaleString()}</span>
              </div>
              <div className="flex justify-between pt-1 text-sm font-extrabold font-sans">
                <span>Estimated Net Surplus (NOT a retained-earnings transfer)</span>
                <span className="text-emerald-500 font-mono">
                  NPR {(((closingMetrics.totalSalesRevenue || 0) - (closingMetrics.totalCOGS || 0) - (closingMetrics.annualDepreciation || 0))).toLocaleString()}
                </span>
              </div>
              <p className="font-sans text-[10px] text-amber-600 dark:text-amber-400 pt-2 border-t border-slate-200 dark:border-slate-800">
                ⚠ Sales revenue and COGS are real posted figures; depreciation is the schedule amount.
                Operating expenses are not posted (no expense journal), so this surplus is a management
                estimate — the system posts no general-ledger entries and records no retained-earnings
                transfer.
              </p>
            </div>
          </div>
        )}

        {/* STEP 4: OPENING BALANCE ROLL-FORWARD */}
        {currentStep === 4 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Building2 className="h-5 w-5 text-indigo-500" />
                <span>Step 4: Create & Initialize New Fiscal Year Opening Balances</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Automatically instantiate opening stock ledger for the fiscal period that follows FY {currentFy?.code} BS.
              </p>
            </div>

            <div className="p-4 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-700 dark:text-indigo-300 space-y-2">
              <p className="font-bold">Target Roll-forward Fiscal Period:</p>
              <div className="flex items-center justify-between font-mono font-semibold">
                <span>Closing FY: <strong>FY {currentFy?.code || '—'} BS</strong></span>
                <span>Closing Date: <strong>{currentFy?.endDateBS || '—'}</strong></span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Opening quantities for all {products.length} catalog products will be locked from Ashadh 31 closing counts.
              </p>
            </div>
            <button
              type="button"
              onClick={handleInitializeOpeningStock}
              disabled={!isLocked || isProcessingStep || step4Completed}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 text-white text-xs font-bold"
            >
              {step4Completed ? 'Opening Stock Initialized' : 'Pull Closing Stock into Next Fiscal Year'}
            </button>
            {openingStockMessage && <p className={`text-xs font-semibold ${step4Completed ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>{openingStockMessage}</p>}
          </div>
        )}

        {/* STEP 5: CLOSE VENDOR LEDGERS (ROLL-FORWARD ACCOUNTS PAYABLE) */}
        {currentStep === 5 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Wallet className="h-5 w-5 text-indigo-500" />
                <span>Step 5: Close Vendor Ledgers & Carry Opening Payables</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Close every supplier sub-ledger for FY {currentFy?.code} BS and carry the net closing balance
                (purchases minus payments) forward as the opening payable in the next fiscal year.
              </p>
            </div>

            <div className="p-4 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-700 dark:text-indigo-300 space-y-2">
              <p className="font-bold">Target Roll-forward Fiscal Period:</p>
              <div className="flex items-center justify-between font-mono font-semibold">
                <span>Closing FY: <strong>FY {currentFy?.code || '—'} BS</strong></span>
                <span>Closing Date: <strong>{currentFy?.endDateBS || '—'}</strong></span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Each supplier × branch closing balance is computed from billed purchase invoices minus posted
                payments within the fiscal period, plus any opening balance already carried into this year.
              </p>
            </div>

            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50 text-xs space-y-2">
              <div className="flex items-center justify-between font-mono">
                <span className="font-semibold text-slate-600 dark:text-slate-400">Total Accounts Payable (opening + invoices − payments)</span>
                <span className="font-bold text-amber-500">
                  NPR {(financialSummary?.totalAccountsPayable || 0).toLocaleString()}
                </span>
              </div>
              <div className="flex items-center justify-between font-mono">
                <span className="font-semibold text-slate-600 dark:text-slate-400">Payable sources</span>
                <span className="font-bold text-slate-700 dark:text-slate-200">{purchaseInvoices.length} purchase invoices</span>
              </div>
            </div>

            <button
              type="button"
              onClick={handleRollForwardVendorOpenings}
              disabled={!isLocked || isProcessingStep || step5Completed}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 text-white text-xs font-bold"
            >
              {step5Completed ? 'Vendor Ledgers Closed' : 'Close Vendor Ledgers & Carry Balances Forward'}
            </button>
            {vendorOpeningMessage && <p className={`text-xs font-semibold ${step5Completed ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>{vendorOpeningMessage}</p>}
          </div>
        )}

        {/* STEP 6: LOCK PERIOD & COMPLIANCE SEAL */}
        {currentStep === 6 && (
          <div className="space-y-5">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-indigo-500" />
                <span>Step 6: Lock Fiscal Period & Download Closing Snapshot</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Final authorization step to prevent backdated edits and download the closing
                snapshot (management figures — for statutory/tax filing, consult a professional accountant).
              </p>
            </div>

            {!isLocked ? (
              <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 space-y-4">
                <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400 font-bold text-xs">
                  <KeyRound className="h-4 w-4" />
                  <span>Super Admin Closing Authorization</span>
                </div>

                <div className="space-y-3">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Closing locks the fiscal period for all backdated posting. Authorization is verified server-side
                    against a Super Admin account — no local PIN is used.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                      Super Admin Email
                    </label>
                    <input
                      type="email"
                      placeholder="superadmin@example.com"
                      value={adminEmail}
                      onChange={(e) => setAdminEmail(e.target.value)}
                      className="w-full max-w-sm px-3 py-1.5 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                      Super Admin Password
                    </label>
                    <input
                      type="password"
                      placeholder="Enter Super Admin password..."
                      value={adminPassword}
                      onChange={(e) => setAdminPassword(e.target.value)}
                      className="w-full max-w-sm px-3 py-1.5 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                    {authError && <p className="text-xs text-rose-500 font-semibold mt-1">{authError}</p>}
                  </div>
                </div>

                <button
                  onClick={handleAuthorizeLock}
                  disabled={isProcessingStep || !isClosingEligible}
                  className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-600 to-amber-700 hover:from-amber-500 hover:to-amber-600 text-white font-bold text-xs shadow-md transition-all cursor-pointer flex items-center gap-2"
                >
                  <Lock className="h-4 w-4" />
                  <span>{isClosingEligible ? 'Authorize Year-End Closing & Lock Ledger' : 'Fiscal Year End Date Not Reached'}</span>
                </button>
              </div>
            ) : (
              <div className="p-5 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 space-y-4">
                <div className="flex items-center gap-2 text-sm font-bold">
                  <Award className="h-5 w-5 text-emerald-500" />
                  <span>Fiscal Year FY {currentFy?.code} BS Successfully Closed & Certified</span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  This fiscal period is officially sealed. No backdated inventory operations or invoices can be posted to this period without explicit administrator unlock.
                </p>

                <button
                  onClick={handleDownloadClosingSnapshot}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-md transition-all cursor-pointer flex items-center gap-2"
                >
                  <Download className="h-4 w-4" />
                  <span>Download Closing Snapshot (unaudited)</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* STEPPER BOTTOM NAVIGATION */}
        <div className="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 pt-4">
          <button
            onClick={handlePrevStep}
            disabled={currentStep === 1}
            className={`px-4 py-2 rounded-xl text-xs font-semibold border transition-all cursor-pointer flex items-center gap-1.5 ${
              currentStep === 1
                ? 'opacity-40 cursor-not-allowed border-slate-200 dark:border-slate-800 text-slate-400'
                : 'border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
            }`}
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Previous Step</span>
          </button>

          <span className="text-xs font-mono font-bold text-slate-400">
            Step {currentStep} of 6
          </span>

          <button
            onClick={handleNextStep}
            disabled={currentStep === 6 || (currentStep === 1 && (!documentsReady || diagnosticCounts.critical > 0))}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${currentStep === 6
                ? 'opacity-40 cursor-not-allowed bg-slate-300 dark:bg-slate-800 text-slate-500'
                : currentStep === 1 && (!documentsReady || diagnosticCounts.critical > 0)
                ? 'opacity-50 cursor-not-allowed bg-slate-300 dark:bg-slate-800 text-slate-500'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-md'
            }`}
          >
            <span>Next Step</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Nepali Fiscal Year Accounting Periods Overview & Status */}
      <div className={`rounded-2xl border p-4 shadow-xs bg-white border-slate-200 dark:bg-slate-900/60 dark:border-slate-800`}>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-3">
          <h3 className={`text-sm font-bold flex items-center gap-2 text-slate-800 dark:text-slate-200`}>
            <CalendarDays className="h-4 w-4 text-indigo-500" />
            <span>Nepali Fiscal Year Accounting Periods (<code className="text-amber-700 font-mono dark:text-amber-300 dark:font-mono">YYYY/YY</code>)</span>
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <div className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300`}>
              <CalendarDays className="h-3.5 w-3.5 text-indigo-500" />
              <FiscalYearSelect
                fiscalYears={periodsSorted}
                value={activePeriodFyId}
                onChange={(fyId) => {
                  setViewFiscalYearId(fyId);
                  onSelectFiscalYear?.(fyId);
                }}
                showFyPrefix={false}
                pageSize={3}
                title="Select fiscal year to inspect"
              />
            </div>
            {isSuperAdmin && onCreateFiscalYear && (
              <button
                type="button"
                onClick={() => {
                  setShowAddFiscalYearForm((prev) => !prev);
                  setFyFormError('');
                  setFyFormSuccess('');
                }}
                disabled={isProcessingStep}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold transition-colors cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Add Fiscal Year
              </button>
            )}
          </div>
        </div>

        {/* ADD NEW FISCAL YEAR INLINE FORM */}
        {isSuperAdmin && showAddFiscalYearForm && (
          <form
            onSubmit={handleAddFiscalYearSubmit}
            className="mb-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 p-4 rounded-2xl border border-emerald-300/60 bg-emerald-50/60 dark:border-emerald-500/30 dark:bg-emerald-950/30"
          >
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                FY Code (YYYY/YY)
              </label>
              <input
                type="text"
                placeholder="2084/85"
                value={newFyForm.code}
                onChange={(e) => setNewFyForm({ ...newFyForm, code: e.target.value })}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                BS Start (YYYY-MM-DD)
              </label>
              <input
                type="text"
                placeholder="2084-04-01"
                value={newFyForm.startDateBS}
                onChange={(e) => setNewFyForm({ ...newFyForm, startDateBS: e.target.value })}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                BS End (YYYY-MM-DD)
              </label>
              <input
                type="text"
                placeholder="2085-03-31"
                value={newFyForm.endDateBS}
                onChange={(e) => setNewFyForm({ ...newFyForm, endDateBS: e.target.value })}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                AD Start
              </label>
              <input
                type="date"
                value={newFyForm.startDateAD}
                onChange={(e) => setNewFyForm({ ...newFyForm, startDateAD: e.target.value })}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                AD End
              </label>
              <input
                type="date"
                value={newFyForm.endDateAD}
                onChange={(e) => setNewFyForm({ ...newFyForm, endDateAD: e.target.value })}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div className="flex items-end gap-2">
              <button
                type="submit"
                disabled={isProcessingStep}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold transition-colors cursor-pointer flex-1"
              >
                {isProcessingStep ? 'Creating…' : 'Create Year'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowAddFiscalYearForm(false);
                  setFyFormError('');
                  setFyFormSuccess('');
                }}
                className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
            {fyFormError && (
              <p className="lg:col-span-6 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1">
                <AlertTriangle className="h-3.5 w-3.5" /> {fyFormError}
              </p>
            )}
            {fyFormSuccess && (
              <p className="lg:col-span-6 text-xs font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                <CheckCircle2 className="h-3.5 w-3.5" /> {fyFormSuccess}
              </p>
            )}
          </form>
        )}
        {fyDeleteError && (
          <div className="mb-3 flex items-start gap-2 p-3 rounded-xl border border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-300 text-xs font-semibold">
            <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
            <span>{fyDeleteError}</span>
            <button
              type="button"
              onClick={() => setFyDeleteError('')}
              className="ml-auto text-rose-500 hover:text-rose-700 dark:text-rose-300 dark:hover:text-rose-100 font-bold cursor-pointer"
              aria-label="Dismiss error"
            >
              ×
            </button>
          </div>
        )}

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
          <table className="w-full min-w-[720px] text-left text-xs border-collapse">
            <thead className={`font-bold uppercase text-[10px] tracking-wider border-b bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-900/80 dark:text-slate-400 dark:border-slate-800`}>
              <tr>
                <th className="px-3 py-2">Fiscal Year</th>
                <th className="px-3 py-2">BS Period</th>
                <th className="px-3 py-2">AD Period</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">Closing State</th>
              </tr>
            </thead>
            <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
              {periodsPagination.pagedItems.map((fy) => {
                const locked = isPeriodLocked(fy);
                const active = isPeriodActive(fy);
                return (
                  <tr
                    key={fy.id}
                    className={`transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50 ${
                      fy.id === activePeriodFyId
                        ? 'bg-indigo-50/80 dark:bg-indigo-950/40'
                        : active
                        ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                        : ''
                    }`}
                  >
                    <td className="p-3 font-bold font-mono text-slate-900 dark:text-white">
                      FY {fy.code}
                      {fy.id === activePeriodFyId && (
                        <span className={`ml-2 text-[10px] font-bold uppercase px-1.5 py-0.5 rounded-md bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300`}>
                          Viewing
                        </span>
                      )}
                    </td>
                    <td className="p-3 font-mono text-slate-500 dark:text-slate-400">{fy.startDateBS} to {fy.endDateBS}</td>
                    <td className="p-3 font-mono text-slate-500 dark:text-slate-400">{fy.startDateAD} to {fy.endDateAD}</td>
                    <td className="p-3 font-bold text-slate-900 dark:text-white">
                      {active ? (
                        <span className={`inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400`}>
                          <CheckCircle2 className="h-3.5 w-3.5" /> Active
                        </span>
                      ) : locked ? (
                        <span className={`inline-flex items-center gap-1 text-amber-600 dark:text-amber-400`}>
                          <Lock className="h-3 w-3" /> Closed
                        </span>
                      ) : (
                        <span className={`text-emerald-600 dark:text-emerald-400`}>Open</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      <div className="flex justify-end items-center gap-2">
                        {!active && (
                          <button
                            type="button"
                            onClick={async () => {
                              if (await confirmDialog(`Set FY ${fy.code} as the active (current) fiscal year?`)) {
                                try {
                                  await onSetCurrentFiscalYear(fy.id);
                                } catch (_e) {
                                  /* refresh callback handled upstream */
                                }
                              }
                            }}
                            disabled={isProcessingStep}
                            className={`${linkButton} text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed`}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Set Active
                          </button>
                        )}
                        {locked ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedFyId(fy.id);
                              setShowUnlockAuth(true);
                              setAuthError('');
                            }}
                            disabled={isProcessingStep}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <Unlock className="h-3.5 w-3.5" /> Reopen
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedFyId(fy.id);
                              setCurrentStep(6);
                            }}
                            className={`inline-flex items-center gap-1 text-xs font-semibold hover:underline cursor-pointer ${
                              active
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-indigo-600 dark:text-indigo-400'
                            }`}
                          >
                            <Lock className="h-3.5 w-3.5" /> Close
                          </button>
                        )}
                        {isSuperAdmin &&
                          onDeleteFiscalYear &&
                          !active &&
                          !locked && (
                            <button
                              type="button"
                              onClick={() => handleDeleteFiscalYear(fy)}
                              disabled={isProcessingStep}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              title="Delete only if this fiscal year has no records attached"
                            >
                              <Trash2 className="h-3.5 w-3.5" /> Delete
                            </button>
                          )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <TablePagination
          page={periodsPagination.page}
          pageCount={periodsPagination.pageCount}
          totalItems={periodsPagination.totalItems}
          rangeStart={periodsPagination.rangeStart}
          rangeEnd={periodsPagination.rangeEnd}
          pageSize={periodsPagination.pageSize}
          onPageChange={periodsPagination.setPage}
          onPageSizeChange={periodsPagination.setPageSize}
          className="mt-1"
        />
        <p className="text-[11px] text-slate-400 mt-1 flex items-center gap-1">
          <Info className="h-3 w-3" />
          Status reflects the fiscal-year lock set by this wizard. Reopening a closed period removes its compliance seal.
        </p>
      </div>
    </div>
  );
};
