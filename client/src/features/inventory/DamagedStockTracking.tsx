import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Product, Branch, InventoryStock, User, StockOperation } from '../../types';
import { NavTab } from '../../components/layout/Sidebar';
import { api } from '../../services/api';
import type { DamagedStockRow } from '../../services/api/inventory';
import { canUserDisposeDamagedStock, isOperationAllowed } from '../../utils/permissions';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { ensureBSDayForAD, getNepaliFiscalYear, BS_SEEDING_MENU_PATH } from '../../utils/nepaliCalendar';
import { useActivationKey } from '../../components/common/KeepMounted';
import { useBsCalendarGate } from '../../utils/bsCalendarGate';
import { localTodayAD } from '../../utils/localDate';
import { parseLineQuantity } from '../../utils/lineQuantity';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { periodSelectionParams } from '../../utils/periodSelection';
import { linkButton } from '../../components/common/styleConstants';
import { ModalPanel } from '../../components/common/ModalPanel';
import {
  AlertTriangle,
  Building2,
  Edit,
  CheckCircle2,
  X,
  Truck,
  RefreshCw,
  AlertOctagon,
  ShieldAlert,
  Flame,
  Trash2,
  DollarSign,
  HelpCircle,
  Scale,
  Receipt,
  ShieldCheck,
  Layers,
  Lock,
  Download,
  Undo2,
} from 'lucide-react';
import { useClientPagination, TablePagination } from '../../components/common/TablePagination';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import { indexStockByProductBranch, stockRowAt } from '../../utils/stockIndex';
import { useDialog } from '../../components/common/DialogProvider';
import { useDarkMode } from '../../contexts/DarkModeContext';
import { useBootstrapData } from '../../contexts/AppProviders';

interface DamagedStockTrackingProps {
  currentUser?: User | null;
  selectedBranchId: string;
  /** Global calendar mode from the header toggle (BS Nepali picker / AD native picker). */
  dateMode?: 'BS' | 'AD';
  onUpdateStockLevel?: (stockId: string, newQty: number, reason: string, damagedQty?: number, changeType?: string) => Promise<void>;
  onCreateOperation?: (op: Partial<StockOperation>) => Promise<void>;
  /** App's reverse handler — refreshes bootstrap and slices in place (DF-12). */
  onReverseStockOperation?: (id: string, reason?: string) => Promise<void>;
  onNavigateTab?: (tab: NavTab) => void;
}

/**
 * Damaged stock as of ONE resolved period window.
 *
 * The window is resolved on the server (`GET /api/damaged-stock/register`,
 * `resolveStatementWindow(..., 'TRIAL_BALANCE')`), which also computes each
 * product/branch pair's usable and damaged quantity at the window end from the
 * authoritative stock baseline minus later movements, plus the units identified
 * and disposed INSIDE the window from `damage_records`. A BS month, quarter or
 * fiscal year therefore moves the FIGURES, not just a client-side date filter
 * (docs/dual-date-reporting-plan.md §8).
 *
 * The adjust / dispose / reverse actions still act on TODAY's stock row from
 * the bootstrap slice: a window figure describes a past day and must never be
 * written back as the current balance.
 */
export const DamagedStockTracking: React.FC<DamagedStockTrackingProps> = ({
  currentUser,
  selectedBranchId,
  dateMode = 'BS',
  onUpdateStockLevel,
  onCreateOperation,
  onReverseStockOperation,
  onNavigateTab,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, damageRecords, products, stock } = useBootstrapData();
  const { isDarkMode } = useDarkMode();
  const { alert: alertDialog, prompt: promptDialog } = useDialog();
  // Modal State for adjusting local damaged count
  const [editingStock, setEditingStock] = useState<{
    stockItem: InventoryStock;
    product: Product;
    branch: Branch;
  } | null>(null);

  const [newDamagedQty, setNewDamagedQty] = useState<number>(0);
  const [reason, setReason] = useState<string>('Damaged stock balance verification');

  // Modal State for Damaged Stock Disposal & Financial Write-Off
  const [disposalStock, setDisposalStock] = useState<{
    stockItem: InventoryStock;
    product: Product;
    branch: Branch;
  } | null>(null);

  const [disposalQty, setDisposalQty] = useState<number>(1);
  const [disposalMethod, setDisposalMethod] = useState<'SCRAP_DESTRUCTION' | 'SALVAGE_EWASTE' | 'VENDOR_RMA' | 'INSURANCE_CLAIM'>('SCRAP_DESTRUCTION');
  const [salvageRecoveryAmount, setSalvageRecoveryAmount] = useState<number>(0);
  const [glAccountCode, setGlAccountCode] = useState<string>('GL-5120 (Loss on Inventory Scrap & Write-off)');
  const [disposalNotes, setDisposalNotes] = useState<string>('Physical scrap destruction approved by Quality Auditor');
  const [isSubmittingDisposal, setIsSubmittingDisposal] = useState<boolean>(false);

  // ---------------------------------------------------------------------------
  // BS Calendar Gate: stock operations are only allowed when today's AD date
  // has a seeded Nepali (BS) day record in bs_day_records. Missing months are
  // seeded/updated by the admin from Administration & Governance -> BS Calendar Utility.
  // ---------------------------------------------------------------------------
  // Shared gate (DF-10): checks the LOCAL date, re-runs when this tab is
  // re-activated or App signals a BS calendar change, and shows a checking
  // state instead of a stale verdict.
  const damagedStockActivationKey = useActivationKey('damaged-stock');
  const {
    status: bsDateStatus,
    checkedFor: bsDateCheckedFor,
    recheck: checkBsDateAvailability,
  } = useBsCalendarGate(damagedStockActivationKey);

  const ensureBsDateAvailable = (): boolean => {
    if (bsDateStatus === 'missing') {
      alertDialog(
        'BS date is not available. Stock operations are locked.\n\n' +
          `Today (${bsDateCheckedFor}) has no Nepali (BS) date record in the BS calendar database (bs_day_records).\n` +
          'Please contact your system administrator for BS month seeding.\n\n' +
          `Admin path: ${BS_SEEDING_MENU_PATH} -> Seed / Update BS month.`
      );
      return false;
    }
    return true;
  };

  // Guide State
  const [showWriteOffGuide, setShowWriteOffGuide] = useState<boolean>(false);

  // ---------------------------------------------------------------------------
  // Damage Reversal (wrong product marked damaged): pick the originating
  // DAMAGE stock operation behind a damaged cell and reverse it. Uses the
  // existing guarded endpoint (Super Admin / Inventory Manager only).
  // ---------------------------------------------------------------------------
  const [reversalCell, setReversalCell] = useState<{ product: Product; branch: Branch } | null>(null);
  const [isReversing, setIsReversing] = useState(false);

  const canReverseDamage =
    currentUser?.role === 'SUPER_ADMIN' || currentUser?.role === 'INVENTORY_MANAGER';

  const activeDamageOpsFor = (productId: string, branchId: string): Array<{
    damageReference: string; notes?: string | null; quantityDamaged: number; totalCost: number; damageDateAD: string; damageDateBS?: string; approvedBy?: string | null;
  }> =>
    damageRecords
      .filter(
        (dr) =>
          dr.productId === productId &&
          dr.branchId === branchId &&
          (dr.status === 'IDENTIFIED' || dr.status === 'UNDER_REVIEW') &&
          dr.damageReference
      )
      .map((dr) => ({
        damageReference: dr.damageReference,
        notes: dr.notes,
        quantityDamaged: Number(dr.quantityDamaged) || 0,
        totalCost: Number(dr.totalCost) || 0,
        damageDateAD: dr.damageDateAD,
        damageDateBS: dr.damageDateBS,
        approvedBy: dr.approvedBy,
      }))
      // One damage record per (op, product) — the reference embeds the op ref.
      .filter((rec, idx, arr) => arr.findIndex((r) => r.damageReference === rec.damageReference) === idx);

  const handleReverseDamageRecord = async (damageReference: string) => {
    if (!ensureBsDateAvailable()) return;
    const opRef = damageReference.replace(/-[^-]+$/, '');
    const reason = await promptDialog(
      `Reverse damage record ${damageReference} (operation ${opRef})?\n\n` +
        `Units will be restored to available stock, quarantined serials will be returned to IN_STOCK, ` +
        `and the record will be marked CANCELLED.\n\n` +
        `Enter the reason for reversal (required, audit-trailed):`
    );
    if (reason === null) return;
    if (!reason.trim()) {
      alertDialog('Reversal aborted — a reason is required as a safeguard.');
      return;
    }
    setIsReversing(true);
    try {
      // Resolve the stock operation id from the damage reference.
      const ops = (await api.getStockOperations()) as StockOperation[];
      const op = (ops || []).find((o: StockOperation) =>
        o.type === 'DAMAGE' && damageReference.startsWith(`${o.referenceNumber}-`)
      );
      if (!op) {
        alertDialog(`No matching DAMAGE operation found for ${damageReference}.`);
        return;
      }
      // App's handler does the reversal AND the refresh, so no full reload.
      if (onReverseStockOperation) {
        await onReverseStockOperation(op.id, reason.trim());
      } else {
        await api.reverseStockOperation(op.id, reason.trim(), currentUser);
      }
      alertDialog(`✓ Damage record ${damageReference} reversed. Units and serials restored to available stock.`);
      setReversalCell(null);
    } catch (err: any) {
      alertDialog(`Reversal failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setIsReversing(false);
    }
  };

  const [showZeroDamaged, setShowZeroDamaged] = useState(false);
  const [localSearch, setLocalSearch] = useState('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  const [filterCategory, setFilterCategory] = useState('ALL');
  const [activeBranchId, setActiveBranchId] = useState<string>(selectedBranchId);

  // The header fiscal year opens the register; BsPeriodPicker replaces it with
  // one canonical BS month/quarter/year; a typed range clears the preset.
  const period = useRegisterPeriodFilter();
  const windowParams = period.selection
    ? periodSelectionParams(period.selection)
    : { from: period.from || undefined, to: period.to || undefined };
  const hasPeriod = Boolean(period.selection || (period.from && period.to));
  const selectionKey = period.selection ? JSON.stringify(period.selection) : '';

  const [rows, setRows] = useState<DamagedStockRow[]>([]);
  const [windowLabel, setWindowLabel] = useState<string>('');
  const [capped, setCapped] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    setActiveBranchId(selectedBranchId);
  }, [selectedBranchId]);

  // Nothing is read until both window bounds exist.
  useEffect(() => {
    if (period.scopePending || !hasPeriod) {
      setRows([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    api.getDamagedStockRegister({
      ...windowParams,
      branchId: activeBranchId !== 'ALL' ? activeBranchId : undefined,
    })
      .then((payload) => {
        if (cancelled) return;
        setRows(Array.isArray(payload?.rows) ? payload.rows : []);
        setCapped(Boolean(payload?.capped));
        setWindowLabel(String((payload?.window as any)?.label || ''));
      })
      .catch((err: any) => {
        if (cancelled) return;
        setRows([]);
        setCapped(false);
        setError(err?.message || 'The damaged stock matrix could not be read.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // windowParams is derived from the period, so the period keys are the deps.
    // The activation key re-runs the read when the tab is re-activated.
  }, [activeBranchId, period.from, period.to, selectionKey, period.scopePending, hasPeriod, retryKey, damagedStockActivationKey]);

  const categories = Array.from(new Set(products.map((p) => p.category)));

  const activeBranches = useMemo(
    () => (activeBranchId === 'ALL' ? branches : branches.filter((b) => b.id === activeBranchId)),
    [activeBranchId, branches]
  );

  // STOCK-1: one index per stock array; the per-pair reads below are O(1).
  // These rows are TODAY's balances and feed the action modals only.
  const stockIndex = useMemo(() => indexStockByProductBranch(stock), [stock]);

  const rowsByProduct = useMemo(() => {
    const map = new Map<string, DamagedStockRow[]>();
    rows.forEach((row) => {
      const list = map.get(row.productId);
      if (list) list.push(row);
      else map.set(row.productId, [row]);
    });
    return map;
  }, [rows]);

  // The matrix: one product row, one cell per visible branch, every figure from
  // the server's window read.
  const productsWithDamaged = useMemo(() => products.map((prod) => {
    const pairRows = rowsByProduct.get(prod.id) || [];
    const branchData = activeBranches.map((b) => {
      const row = pairRows.find((candidate) => candidate.branchId === b.id);
      return {
        branch: b,
        damagedQty: Number(row?.damagedOnHandQty || 0),
        usableQty: Number(row?.usableQty || 0),
        identifiedQty: Number(row?.identifiedQty || 0),
        disposedQty: Number(row?.disposedQty || 0),
        openRecords: Number(row?.openRecords || 0),
        // The action buttons act on today's stock, never on a window figure.
        liveStock: stockRowAt(stockIndex, prod.id, b.id) || null,
      };
    });
    const totalDamagedQty = branchData.reduce((sum, bd) => sum + Number(bd.damagedQty), 0);
    const totalUsableQty = branchData.reduce((sum, bd) => sum + Number(bd.usableQty), 0);
    const totalIdentifiedQty = branchData.reduce((sum, bd) => sum + Number(bd.identifiedQty), 0);
    const totalDisposedQty = branchData.reduce((sum, bd) => sum + Number(bd.disposedQty), 0);

    const totalLossValuation = totalDamagedQty * (prod.costPrice || 0);

    return { prod, branchData, totalDamagedQty, totalUsableQty, totalIdentifiedQty, totalDisposedQty, totalLossValuation };
  }), [products, activeBranches, rowsByProduct, stockIndex]);

  const filterVisibleProducts = (searchTerm: string) => productsWithDamaged
    .filter(({ prod, totalDamagedQty }) => {
      const matchesDamagedFilter = showZeroDamaged || totalDamagedQty > 0;
      const matchesCat = filterCategory === 'ALL' || prod.category === filterCategory;
      const query = searchTerm.trim().toLowerCase();
      const matchesSearch =
        !query ||
        (prod?.name || '').toLowerCase().includes(query) ||
        (prod?.sku || '').toLowerCase().includes(query) ||
        (prod?.barcode || '').toLowerCase().includes(query) ||
        (prod?.category || '').toLowerCase().includes(query);

      return matchesDamagedFilter && matchesCat && matchesSearch;
    });
  const visibleProducts = filterVisibleProducts(localSearch);

  // Summary metrics
  const displayProductsFor = (searchTerm: string) =>
    (filterCategory !== 'ALL' || searchTerm.trim()) ? filterVisibleProducts(searchTerm) : productsWithDamaged;
  const displayProducts = displayProductsFor(localSearch);

  const damagedPagination = useClientPagination(visibleProducts, 20, [
    filterCategory,
    localSearch,
    period.from,
    period.to,
    selectionKey,
  ]);
  const grandTotalDamagedUnits = displayProducts.reduce((sum, item) => sum + item.totalDamagedQty, 0);
  const grandTotalLossValuation = displayProducts.reduce((sum, item) => sum + item.totalLossValuation, 0);
  const affectedSKUsCount = displayProducts.filter((item) => item.totalDamagedQty > 0).length;

  const handleExportDamagedStockReport = () => {
    // Dynamic branch damaged qty columns
    const dynamicCols = activeBranches.flatMap((b) => [
      {
        key: `branch_damaged_${b.id}`,
        label: `${b.name} (Damaged Qty)`,
        formatter: (_: any, item: (typeof displayProducts)[0]) => {
          const bd = item.branchData.find((x) => x.branch.id === b.id);
          return bd ? bd.damagedQty : 0;
        },
      },
      {
        key: `branch_usable_${b.id}`,
        label: `${b.name} (Usable Stock)`,
        formatter: (_: any, item: (typeof displayProducts)[0]) => {
          const bd = item.branchData.find((x) => x.branch.id === b.id);
          return bd ? bd.usableQty : 0;
        },
      },
    ]);

    const columns = [
      { key: 'sku', label: 'SKU Code', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.sku },
      { key: 'barcode', label: 'Barcode', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.barcode },
      { key: 'name', label: 'Product Name', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.name },
      { key: 'category', label: 'Category', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.category },
      { key: 'unit', label: 'Unit', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.unit },
      { key: 'costPrice', label: 'Unit Cost Price (NPR)', formatter: (_: any, item: (typeof displayProducts)[0]) => item.prod.costPrice || 0 },
      { key: 'totalUsableQty', label: 'Total Usable Stock', formatter: (_: any, item: (typeof displayProducts)[0]) => item.totalUsableQty },
      { key: 'totalDamagedQty', label: 'Total Damaged Qty', formatter: (_: any, item: (typeof displayProducts)[0]) => item.totalDamagedQty },
      { key: 'totalIdentifiedQty', label: 'Identified In Window', formatter: (_: any, item: (typeof displayProducts)[0]) => item.totalIdentifiedQty },
      { key: 'totalDisposedQty', label: 'Disposed In Window', formatter: (_: any, item: (typeof displayProducts)[0]) => item.totalDisposedQty },
      { key: 'totalLossValuation', label: 'Total Loss Valuation (NPR)', formatter: (_: any, item: (typeof displayProducts)[0]) => item.totalLossValuation },
      {
        key: 'quarantineStatus',
        label: 'Loss Risk Status',
        formatter: (_: any, item: (typeof displayProducts)[0]) => (item.totalDamagedQty > 0 ? 'QUARANTINE / LOSS WRITE-OFF NEEDED' : 'NORMAL (NO DAMAGE)'),
      },
      ...dynamicCols,
      { key: 'window', label: 'Window', formatter: () => windowLabel },
    ];

    const branchName =
      activeBranchId === 'ALL'
        ? 'All Branches (Consolidated)'
        : branches.find((b) => b.id === activeBranchId)?.name || `Branch ${activeBranchId}`;

    exportToCSV({
      filename: 'Damaged_Stock_Matrix_Report',
      reportTitle: 'Damaged Stock Matrix & Financial Loss Valuation Report',
      branchName,
      generatedBy: currentUser?.name ? `${currentUser.name} (${currentUser.role})` : currentUser?.email || 'System User',
      data: displayProductsFor(searchDraftRef.current ?? localSearch),
      columns,
    });
  };

  // Permission checks
  const canDispose = canUserDisposeDamagedStock(currentUser);
  const canAdjustDamageCount = isOperationAllowed('branch-damage-mark', currentUser?.role);

  const openDamagedStockEdit = (s: InventoryStock, p: Product, b: Branch) => {
    if (!canAdjustDamageCount) {
      alertDialog('Permission Denied: Only Stock Manager / Super Admin can adjust damaged stock count in Damage Stock Matrix.');
      return;
    }
    setEditingStock({ stockItem: s, product: p, branch: b });
    setNewDamagedQty(s.damagedQty || 0);
    setReason('Damaged Stock Balance Adjustment');
  };

  const openDisposalModal = (s: InventoryStock, p: Product, b: Branch) => {
    if (!canDispose) {
      alertDialog('Permission Denied: Stock disposal and financial write-off operations are restricted to Inventory Manager and Super Admin users.');
      return;
    }
    const maxQty = s.damagedQty || 1;
    setDisposalStock({ stockItem: s, product: p, branch: b });
    setDisposalQty(Math.min(maxQty, 1));
    setDisposalMethod('SCRAP_DESTRUCTION');
    setSalvageRecoveryAmount(0);
    setGlAccountCode('GL-5120 (Loss on Inventory Scrap & Write-off)');
    setDisposalNotes('Physical scrap destruction certificate approved by Inventory Quality Auditor');
  };

  const handleDamagedSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensureBsDateAvailable()) return;
    if (!editingStock || !onUpdateStockLevel) return;

    const oldDam = editingStock.stockItem.damagedQty || 0;
    const damDiff = newDamagedQty - oldDam;
    const currentUsable = editingStock.stockItem.quantityOnHand;
    const calculatedNewUsable = Math.max(0, currentUsable - damDiff);

    await onUpdateStockLevel(
      editingStock.stockItem.id,
      calculatedNewUsable,
      `Damaged Stock adjusted from ${oldDam} to ${newDamagedQty}: ${reason}`,
      newDamagedQty,
      'DAMAGE'
    );
    setEditingStock(null);
  };

  const handleDisposalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensureBsDateAvailable()) return;
    if (!disposalStock) return;
    if (!canDispose) {
      alertDialog('Permission Denied: Stock disposal and financial write-off operations are restricted to Inventory Manager and Super Admin users.');
      return;
    }

    setIsSubmittingDisposal(true);
    try {
      const grossCost = disposalQty * disposalStock.product.costPrice;
      const salvageVal = Math.min(grossCost, Math.max(0, Number(salvageRecoveryAmount) || 0));
      const netLoss = Math.max(0, grossCost - salvageVal);

      // Date integrity: keep the AD date as the canonical value and derive the
      // BS date from the seeded calendar (never a hardcoded literal).
      const disposalDateAD = localTodayAD();
      // BS dates are mandatory: resolve from the synced seeded calendar and
      // block the write-off when it has no exact record (never send ''/hardcode).
      const disposalDateBS = ensureBSDayForAD(disposalDateAD);
      if (!disposalDateBS) {
        alertDialog(`BS date is not available for ${disposalDateAD}. Please contact your system administrator for BS month seeding — ${BS_SEEDING_MENU_PATH}.`);
        setIsSubmittingDisposal(false);
        return;
      }

      const opData: Partial<StockOperation> = {
        type: 'DISPOSAL',
        branchId: disposalStock.branch.id,
        branchName: disposalStock.branch.name,
        productId: disposalStock.product.id,
        productName: disposalStock.product.name,
        quantityChanged: -disposalQty,
        costPerUnit: disposalStock.product.costPrice,
        totalValue: grossCost,
        disposalMethod,
        salvageRecoveryAmount: salvageVal,
        netWriteOffLoss: netLoss,
        glAccountCode,
        reason: `[${disposalMethod}] ${disposalNotes} (Gross: ${formatNPR(grossCost ?? 0)}, Salvage: ${formatNPR(salvageVal ?? 0)}, Net Loss: ${formatNPR(netLoss ?? 0)})`,
        inspectorName: currentUser?.name || 'Inventory Quality Auditor',
        dateAD: disposalDateAD,
        dateBS: disposalDateBS,
        fiscalYear: getNepaliFiscalYear(disposalDateAD),
        status: 'LOGGED',
      };

      if (onCreateOperation) {
        await onCreateOperation(opData);
      } else {
        await api.createStockOperation(opData);
      }

      setDisposalStock(null);
    } catch (err) {
      console.error('Failed to execute disposal write-off', err);
      alertDialog('Failed to process stock disposal write-off. Please check inputs.');
    } finally {
      setIsSubmittingDisposal(false);
    }
  };

  // Find first available damaged stock item to dispose if clicking top header button
  const handleTopDisposalClick = () => {
    if (!canDispose) {
      alertDialog('Permission Denied: Stock disposal and financial write-off operations are restricted to Inventory Manager and Super Admin users.');
      return;
    }
    for (const prodItem of visibleProducts) {
      if (prodItem.totalDamagedQty > 0) {
        for (const bd of prodItem.branchData) {
          const s = bd.liveStock;
          if (s && s.damagedQty && s.damagedQty > 0) {
            openDisposalModal(s, prodItem.prod, bd.branch);
            return;
          }
        }
      }
    }
    alertDialog('No damaged stock items currently available in visible filter to dispose.');
  };

  return (
    <div className="space-y-3">
      {/* BS Calendar Gate Banner: blocks stock operations until today's BS date
          record exists. Only the resolved state renders — a "checking" banner
          here mounted and then vanished above the header, shifting the whole
          page as the screen opened. */}
      {bsDateStatus === 'missing' && (
        <div className={`p-3 rounded-2xl bg-red-500/10 border border-red-500/40 flex flex-col sm:flex-row sm:items-center justify-start gap-3 text-red-900 dark:text-red-200`}>
          <div className="flex items-start gap-3">
            <ShieldAlert className={`h-6 w-6 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5`} />
            <div>
              <p className="text-sm font-bold">
                BS date is not available. Please contact your system administrator for BS month seeding.
              </p>
              <p className="text-xs mt-1 opacity-90">
                Today ({bsDateCheckedFor}) has no Nepali (BS) date record in the BS calendar database (bs_day_records),
                so damaged stock adjustments and disposals are temporarily locked. Seed the missing BS month from
                <strong> {BS_SEEDING_MENU_PATH}</strong>, then re-check.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={checkBsDateAvailability}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition-colors cursor-pointer flex-shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Re-check BS Date
          </button>
        </div>
      )}

      {/* Role Restriction Alert Banner if user cannot dispose */}
      {!canDispose && (
        <div className={`p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-3 text-xs font-medium text-amber-900 dark:text-amber-200`}>
          <div className="flex items-center gap-2.5">
            <ShieldAlert className={`h-5 w-5 text-amber-500 dark:text-amber-400 flex-shrink-0`} />
            <span>
              <strong>Permission Control Active:</strong> Stock disposal & financial write-off functions are restricted exclusively to <strong>Inventory Manager</strong> and <strong>Super Admin</strong> roles. You are logged in as <span className={`underline font-bold text-amber-700 dark:text-amber-300`}>{currentUser?.role || 'Guest'}</span>.
            </span>
          </div>
          <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-amber-500/20 flex items-center gap-1 text-amber-700 dark:text-amber-300`}>
            <Lock className="h-3 w-3" />
            <span>Read-Only Audit Mode</span>
          </span>
        </div>
      )}

      {/* Header & Actions — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Damaged Stock Matrix & Branch Loss Tracking"
        description="Consolidated breakdown of damaged stock units, write-off accounting, and physical disposal workflows, as of the resolved period window."
        icon={<AlertTriangle className="h-5 w-5 text-amber-500" />}
        actions={
          <>
            <button
              type="button"
              onClick={handleExportDamagedStockReport}
              className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-bold border cursor-pointer shadow-xs transition-all text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border-emerald-300 dark:text-emerald-300 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/80 dark:border-emerald-700/60"
              title="Export the damaged stock matrix for the resolved window"
            >
              <Download className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Export Damage CSV (BS Date)</span>
            </button>

            <button
              onClick={() => setShowWriteOffGuide(!showWriteOffGuide)}
              className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold border transition-all cursor-pointer bg-white text-slate-700 border-slate-200 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-700"
            >
              <HelpCircle className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
              <span>Corporate Write-Off Guide</span>
            </button>

            <button
              onClick={handleTopDisposalClick}
              title={canDispose ? "Dispose & Write-Off Damaged Stock" : "Restricted: Requires Inventory Manager or Super Admin role"}
              className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-bold text-white shadow-md transition-all cursor-pointer ${
                canDispose
                  ? 'bg-rose-600 hover:bg-rose-500'
                  : 'bg-slate-500 dark:bg-slate-700 hover:bg-slate-600 opacity-80'
              }`}
            >
              <Flame className="h-3.5 w-3.5" />
              <span>Dispose & Write-Off Stock</span>
              {!canDispose && <Lock className="h-3 w-3 ml-0.5 text-amber-200" />}
            </button>

            {onNavigateTab && (
              <>
                <button
                  onClick={() => onNavigateTab('damage')}
                  className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold border transition-all cursor-pointer bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/60 dark:hover:bg-amber-900/60"
                >
                  <AlertOctagon className="h-3.5 w-3.5 text-amber-500" />
                  <span>Tag Damaged Stock</span>
                </button>

                <button
                  onClick={() => onNavigateTab('pullout')}
                  className="flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 text-xs font-semibold text-white hover:bg-indigo-500 shadow-md transition-all cursor-pointer"
                >
                  <Truck className="h-3.5 w-3.5" />
                  <span>Dispatch Pullout HQ</span>
                </button>
              </>
            )}
          </>
        }
      />

      {/* Corporate Write-Off Accounting Guide Banner */}
      {showWriteOffGuide && (
        <div className={`p-4 rounded-2xl border bg-indigo-50/70 border-indigo-200 text-slate-800 dark:bg-[#0f141f] dark:border-indigo-900/60 dark:text-slate-200`}>
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-2.5">
              <div className={`p-2 rounded-xl bg-indigo-600 dark:bg-indigo-500 text-white`}>
                <Scale className="h-5 w-5" />
              </div>
              <div>
                <h3 className={`font-bold text-sm text-indigo-950 dark:text-indigo-200`}>
                  How Enterprise Companies Handle Damaged Stock Disposal & Accounting Write-offs (GAAP / IFRS)
                </h3>
                <p className={`text-xs text-indigo-700 dark:text-indigo-300`}>
                  Standard Operating Procedures (SOP) for inventory impairment, write-offs, scrap recovery, and balance sheet adjustments.
                </p>
              </div>
            </div>
            <button
              onClick={() => setShowWriteOffGuide(false)}
              className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-4 text-xs">
            <div className={`p-3.5 rounded-xl border bg-white border-indigo-100 dark:bg-slate-900/80 dark:border-slate-800`}>
              <div className={`font-bold mb-1 flex items-center gap-1.5 text-rose-600 dark:text-rose-400`}>
                <Trash2 className="h-3.5 w-3.5" />
                <span>1. Scrap & Physical Destruction</span>
              </div>
              <p className={`text-[11px] leading-relaxed text-slate-500 dark:text-slate-400`}>
                When goods are beyond repair or obsolete (e.g., shattered fiber optics, burnt ONUs), they are physically destroyed. 100% of book value is debited as an <strong>Inventory Write-off Loss Expense</strong> (GL-5120).
              </p>
            </div>

            <div className={`p-3.5 rounded-xl border bg-white border-indigo-100 dark:bg-slate-900/80 dark:border-slate-800`}>
              <div className={`font-bold mb-1 flex items-center gap-1.5 text-amber-600 dark:text-amber-400`}>
                <DollarSign className="h-3.5 w-3.5" />
                <span>2. Salvage / E-Waste Recovery</span>
              </div>
              <p className={`text-[11px] leading-relaxed text-slate-500 dark:text-slate-400`}>
                Damaged copper cable or electronic housings sold to certified recyclers. Cash/Bank is debited for salvage income, offsetting the gross inventory write-off loss on the P&L statement.
              </p>
            </div>

            <div className={`p-3.5 rounded-xl border bg-white border-indigo-100 dark:bg-slate-900/80 dark:border-slate-800`}>
              <div className={`font-bold mb-1 flex items-center gap-1.5 text-blue-600 dark:text-blue-400`}>
                <Receipt className="h-3.5 w-3.5" />
                <span>3. Vendor RMA / Credit Note</span>
              </div>
              <p className={`text-[11px] leading-relaxed text-slate-500 dark:text-slate-400`}>
                Factory defects returned to OEM/vendor under warranty. A <strong>Vendor Credit Note</strong> or replacement stock is issued, transferring liability from inventory asset to vendor accounts payable.
              </p>
            </div>

            <div className={`p-3.5 rounded-xl border bg-white border-indigo-100 dark:bg-slate-900/80 dark:border-slate-800`}>
              <div className={`font-bold mb-1 flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400`}>
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>4. Insurance Loss Claim</span>
              </div>
              <p className={`text-[11px] leading-relaxed text-slate-500 dark:text-slate-400`}>
                Transit or disaster damage filed with commercial insurers. Loss is booked into <strong>Insurance Claims Receivable</strong> (GL-1350) pending insurer claim approval and settlement payout.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* KPI strip — one inline bar like the Organizational Chart, so the
          figures cost ~34 px instead of a three-card row. */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-[#12161f] dark:text-slate-400">
        {[
          {
            label: 'Total Damaged Units',
            value: `${(grandTotalDamagedUnits ?? 0).toLocaleString('en-IN')} Pcs`,
            hint: 'Damaged units on hand at the window end',
            icon: AlertTriangle,
            tone: 'text-amber-500 dark:text-amber-400',
          },
          {
            label: 'Total Damaged Valuation',
            value: formatNPR(grandTotalLossValuation ?? 0),
            hint: 'Estimated gross cost inventory impairment',
            icon: DollarSign,
            tone: 'text-rose-500 dark:text-rose-400',
          },
          {
            label: 'Affected Products',
            value: `${affectedSKUsCount} SKUs`,
            hint: 'Items requiring quality action or disposal',
            icon: Layers,
            tone: 'text-indigo-500 dark:text-indigo-400',
          },
        ].map((kpi) => {
          const Icon = kpi.icon;
          return (
            <span key={kpi.label} className="inline-flex items-center gap-1.5" title={`${kpi.label}: ${kpi.hint}`}>
              <Icon className={`h-3.5 w-3.5 ${kpi.tone}`} aria-hidden />
              <b className="font-mono text-xs text-slate-900 dark:text-white">{kpi.value}</b>
              <span>{kpi.label}</span>
            </span>
          );
        })}
      </div>

      {/* Filter & Search Card — shared inline card */}
      <FilterCard
        searchPlaceholder="Search product name, SKU..."
        searchValue={localSearch}
        onSearchApply={setLocalSearch}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={
          Boolean(localSearch) || filterCategory !== 'ALL' || showZeroDamaged || activeBranchId !== 'ALL' || !period.isDefault
        }
        onClearAll={() => {
          setLocalSearch('');
          setFilterCategory('ALL');
          setShowZeroDamaged(false);
          setActiveBranchId('ALL');
          period.clearToFiscalYear();
        }}
        filterChildren={
          <>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Category</label>
              <select
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
                className={`h-8 w-40 rounded-lg border bg-white px-2.5 text-xs text-slate-700 border-slate-300 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200 cursor-pointer`}
              >
                <option value="ALL">All Categories ({categories.length})</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Branch Location</label>
              <select
                value={activeBranchId}
                onChange={(e) => setActiveBranchId(e.target.value)}
                className={`h-8 w-40 rounded-lg border bg-white px-2.5 text-xs text-slate-700 border-slate-300 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200 cursor-pointer`}
              >
                <option value="ALL">All Branch Locations</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <div className="min-w-fit">
              <PeriodRangeField
                mode={dateMode}
                label="Damage window"
                startAriaLabel="Damage window from"
                endAriaLabel="Damage window to"
                requireEnd={false}
                from={period.draft.from}
                to={period.draft.to}
                onChange={(next) => {
                  period.setFrom(next.from);
                  period.setTo(next.to);
                }}
                onApply={period.apply}
                pending={period.pending}
              />
            </div>
            <div className="min-w-fit">
              <BsPeriodPicker
                enabled={period.dualDateEnabled}
                months={period.bsMonths}
                fiscalYear={period.bsFiscalYear}
                selection={period.pickerSelection}
                onSelect={period.selectBsPeriod}
              />
            </div>
            <label className="inline-flex h-8 items-center gap-2 text-xs font-semibold text-slate-500 cursor-pointer">
              <input
                type="checkbox"
                checked={showZeroDamaged}
                onChange={(e) => setShowZeroDamaged(e.target.checked)}
                className="rounded border-slate-300 text-amber-600 focus:ring-amber-500"
              />
              <span>Show SKUs with 0 Damaged</span>
            </label>
          </>
        }
      />

      {(windowLabel || loading || error || capped) && (
        <div className={`rounded-xl border px-3 py-2 text-[11px] font-medium ${error
          ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/10 dark:text-rose-300 dark:border-rose-500/30'
          : 'bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800'}`}>
          {error ? (
            <span>
              {error}{' '}
              <button
                onClick={() => setRetryKey((key) => key + 1)}
                className={`${linkButton} font-bold hover:underline cursor-pointer`}
              >
                Retry
              </button>
            </span>
          ) : (
            <span>
              {loading ? 'Reading the window…' : `Window: ${windowLabel || 'not resolved'}`}
              {capped ? ' — capped at the largest matrix the server returns in one read.' : ''}
            </span>
          )}
        </div>
      )}

      {/* MATRIX TABLE */}
      <div className={`rounded-2xl border shadow-xs overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
        <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 text-slate-500 border-b border-slate-200 dark:bg-slate-900/60 dark:text-slate-400 dark:border-b dark:border-slate-800">
                <th className="px-2.5 py-1.5 font-semibold">Product Name & Category</th>
                <th className="px-2.5 py-1.5 font-semibold">SKU / Barcode</th>
                <th className="px-2.5 py-1.5 font-semibold text-right">Unit Cost (NPR)</th>
                <th className="px-2.5 py-1.5 font-semibold text-center">Total Damaged</th>
                <th className="px-2.5 py-1.5 font-semibold text-center">Identified In Window</th>
                <th className="px-2.5 py-1.5 font-semibold text-center">Disposed In Window</th>
                <th className="px-2.5 py-1.5 font-semibold text-right">Estimated Loss</th>
                {activeBranches.map((b) => (
                  <th key={b.id} className="px-2.5 py-1.5 font-semibold text-center border-l border-slate-200 dark:border-slate-800">
                    <div className="flex items-center justify-center gap-1">
                      <Building2 className="h-3 w-3 text-indigo-500" />
                      <span>{b.name}</span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {visibleProducts.length === 0 ? (
                <tr>
                  <td colSpan={7 + activeBranches.length} className="p-8 text-center text-slate-400">
                    <CheckCircle2 className={`h-8 w-8 mx-auto mb-2 opacity-80 text-emerald-500 dark:text-emerald-400`} />
                    <div className="font-semibold text-sm">
                      {loading ? 'Reading the damaged stock for this window…' : 'No Damaged Stock Found'}
                    </div>
                    <div className="text-xs text-slate-500">
                      {loading
                        ? 'The matrix fills as soon as the server resolves the window.'
                        : 'All products in filtered selection are currently healthy with zero recorded damage.'}
                    </div>
                  </td>
                </tr>
              ) : (
                damagedPagination.pagedItems.map(({ prod, totalDamagedQty, totalIdentifiedQty, totalDisposedQty, totalLossValuation, branchData }) => (
                  <tr
                    key={prod.id}
                    className={`hover:bg-slate-500/5 transition-colors ${totalDamagedQty > 0 ? 'bg-amber-50/30 dark:bg-amber-950/10' : ''}`}
                  >
                    <td className="p-2.5 font-medium">
                      <div className={`font-bold text-slate-900 dark:text-white`}>
                        {prod.name}
                      </div>
                      <div className="text-[11px] text-slate-400">{prod.category} • {prod.unit}</div>
                    </td>
                    <td className="p-2.5 font-mono text-slate-500">
                      <div>{prod.sku}</div>
                      <div className="text-[10px] text-slate-400">{prod.barcode}</div>
                    </td>
                    <td className={`p-2.5 text-right font-mono text-slate-600 dark:text-slate-300`}>
                      {formatNPR(prod.costPrice ?? 0)}
                    </td>
                    <td className="p-2.5 text-center">
                      {totalDamagedQty > 0 ? (
                        <span className={`inline-flex items-center gap-1 font-bold font-mono bg-amber-500/10 px-2 py-0.5 rounded-md border border-amber-500/20 text-amber-600 dark:text-amber-400`}>
                          <AlertTriangle className="h-3 w-3" />
                          <span>{totalDamagedQty} {prod.unit}</span>
                        </span>
                      ) : (
                        <span className="text-slate-400 font-mono">0</span>
                      )}
                    </td>
                    <td className="p-2.5 text-center font-mono text-slate-600 dark:text-slate-300">{totalIdentifiedQty}</td>
                    <td className="p-2.5 text-center font-mono text-slate-600 dark:text-slate-300">{totalDisposedQty}</td>
                    <td className={`p-2.5 text-right font-mono font-bold text-rose-600 dark:text-rose-400`}>
                      {totalLossValuation > 0 ? formatNPR(totalLossValuation ?? 0) : '-'}
                    </td>

                    {/* Branch Cells */}
                    {branchData.map((bd) => {
                      const b = bd.branch;
                      const s = bd.liveStock;
                      const localDamaged = bd.damagedQty;

                      return (
                        <td
                          key={b.id}
                          className={`p-3 text-center border-l font-medium border-slate-200 dark:border-slate-800 ${localDamaged > 0 ? 'bg-amber-50/60 dark:bg-amber-950/20' : ''}`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <div className="flex flex-col items-start">
                              {localDamaged > 0 ? (
                                <span className={`inline-flex items-center gap-1 text-xs font-bold font-mono text-amber-600 dark:text-amber-400`}>
                                  <AlertTriangle className="h-3 w-3" />
                                  <span>{localDamaged} {prod.unit} damaged</span>
                                </span>
                              ) : (
                                <span className="text-xs text-slate-400 font-mono">0 damaged</span>
                              )}
                              <span className="text-[10px] text-slate-400">
                                ({bd.usableQty} usable)
                              </span>
                            </div>

                            <div className="flex items-center gap-1">
                              {localDamaged > 0 && s && (
                                <button
                                  onClick={() => openDisposalModal(s, prod, b)}
                                  title={canDispose ? "Dispose & Write-Off Damaged Stock" : "Restricted: Requires Inventory Manager or Super Admin role"}
                                  className={`p-1 rounded transition-colors cursor-pointer ${
                                    canDispose
                                      ? 'text-rose-500 hover:text-white hover:bg-rose-600 dark:hover:bg-rose-600'
                                      : 'text-slate-400 hover:text-amber-600 hover:bg-amber-100 dark:hover:bg-amber-950/80'
                                  }`}
                                >
                                  <Flame className="h-3.5 w-3.5" />
                                </button>
                              )}

                              {localDamaged > 0 && canReverseDamage && activeDamageOpsFor(prod.id, b.id).length > 0 && (
                                <button
                                  onClick={() => setReversalCell({ product: prod, branch: b })}
                                  title="Reverse a wrong damage entry (restores units & serials to stock)"
                                  className="p-1 rounded text-amber-500 hover:text-white hover:bg-amber-500 transition-colors cursor-pointer"
                                >
                                  <Undo2 className="h-3.5 w-3.5" />
                                </button>
                              )}

                              {canAdjustDamageCount && onUpdateStockLevel && s && (
                                <button
                                  onClick={() => openDamagedStockEdit(s, prod, b)}
                                  title="Adjust local damaged stock balance (Stock Manager)"
                                  className="p-1 rounded text-slate-400 hover:text-amber-500 hover:bg-amber-100 dark:hover:bg-amber-950/80 transition-colors cursor-pointer"
                                >
                                  <Edit className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <TablePagination
          page={damagedPagination.page}
          pageCount={damagedPagination.pageCount}
          totalItems={damagedPagination.totalItems}
          rangeStart={damagedPagination.rangeStart}
          rangeEnd={damagedPagination.rangeEnd}
          pageSize={damagedPagination.pageSize}
          onPageChange={damagedPagination.setPage}
          onPageSizeChange={damagedPagination.setPageSize}
          className="mt-1"
        />
      </div>

      {/* MODAL 1: EDIT LOCAL DAMAGED STOCK COUNT */}
      {editingStock && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <ModalPanel
            label="Adjust Damaged Stock Count"
            onClose={() => setEditingStock(null)}
            className={`w-full max-w-md rounded-2xl shadow-2xl border p-6 bg-white border-slate-200 text-slate-800 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-200`}
          >
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-amber-500" />
                <h3 className={`font-bold text-base text-slate-900 dark:text-white`}>
                  Adjust Damaged Stock Count
                </h3>
              </div>
              <button
                onClick={() => setEditingStock(null)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleDamagedSave} className="mt-4 space-y-4">
              <div>
                <label className="text-xs font-semibold text-slate-500">Product Item</label>
                <div className={`font-bold text-sm text-slate-900 dark:text-white`}>
                  {editingStock.product.name}
                </div>
                <div className={`text-xs font-mono text-indigo-500 dark:text-indigo-400`}>
                  SKU: {editingStock.product.sku} • Location: {editingStock.branch.name}
                </div>
              </div>

              {/* Stock Conservation Preview Box */}
              <div className={`p-3 rounded-xl border space-y-1.5 text-xs font-mono bg-slate-50 border-slate-200 dark:bg-slate-900/60 dark:border-slate-800`}>
                <div className="flex justify-between text-slate-500">
                  <span>Current Usable Stock:</span>
                  <span className={`font-bold text-slate-800 dark:text-slate-200`}>{editingStock.stockItem.quantityOnHand} {editingStock.product.unit}</span>
                </div>
                <div className="flex justify-between text-slate-500">
                  <span>Current Damaged Stock:</span>
                  <span className={`font-bold text-amber-600 dark:text-amber-400`}>{editingStock.stockItem.damagedQty || 0} {editingStock.product.unit}</span>
                </div>
                <div className="border-t border-slate-200 dark:border-slate-800 my-1 pt-1 flex justify-between font-bold">
                  <span className="text-indigo-600 dark:text-indigo-400">Calculated New Usable Stock:</span>
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {Math.max(0, editingStock.stockItem.quantityOnHand - (newDamagedQty - (editingStock.stockItem.damagedQty || 0)))} {editingStock.product.unit}
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">
                  Damaged Units Count ({editingStock.product.unit})
                </label>
                <input
                  type="number"
                  min="0"
                  value={newDamagedQty}
                  onChange={(e) => setNewDamagedQty(Math.max(0, Number(e.target.value)))}
                  className={`w-full rounded-xl border px-3 py-2 text-sm font-mono font-bold bg-slate-50 border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white`}
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">
                  Reason for Adjustment
                </label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g., Physical damage verification count"
                  className={`w-full rounded-xl border px-3 py-2 text-xs bg-slate-50 border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white`}
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingStock(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border border-slate-200 text-slate-600 hover:bg-slate-200 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 text-white hover:bg-amber-500 shadow-md transition-all cursor-pointer"
                >
                  Save Damaged Count
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}

      {/* MODAL 2: DAMAGED STOCK DISPOSAL & ACCOUNTING WRITE-OFF */}
      {disposalStock && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <ModalPanel
            label="Damaged Stock Disposal & Accounting Write-Off"
            onClose={() => setDisposalStock(null)}
            className={`w-full max-w-xl rounded-2xl shadow-2xl border p-6 max-h-[90vh] overflow-y-auto bg-white border-slate-200 text-slate-800 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-200`}
          >
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className={`p-2 rounded-xl text-white shadow-xs bg-rose-600 dark:bg-rose-500`}>
                  <Flame className="h-5 w-5" />
                </div>
                <div>
                  <h3 className={`font-bold text-base text-slate-900 dark:text-white`}>
                    Damaged Stock Disposal & Accounting Write-Off
                  </h3>
                  <p className="text-xs text-slate-400">
                    Permanently write off damaged stock from balance sheet & log disposal method
                  </p>
                </div>
              </div>
              <button
                onClick={() => setDisposalStock(null)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleDisposalSubmit} className="mt-4 space-y-4">
              {/* Target Item Overview Card */}
              <div className={`p-3.5 rounded-xl border flex justify-between items-center text-xs bg-slate-50 border-slate-200 dark:bg-slate-900/60 dark:border-slate-800`}>
                <div>
                  <div className={`font-bold text-sm text-slate-900 dark:text-white`}>
                    {disposalStock.product.name}
                  </div>
                  <div className="text-slate-500 font-mono mt-0.5">
                    SKU: {disposalStock.product.sku} • Location: <strong className="text-indigo-600 dark:text-indigo-400">{disposalStock.branch.name}</strong>
                  </div>
                </div>
                <div className="text-right font-mono">
                  <div className={`text-right font-mono text-amber-600 dark:text-amber-400 font-bold`}>
                    {disposalStock.stockItem.damagedQty || 0} {disposalStock.product.unit} Available Damaged
                  </div>
                  <div className="text-slate-400 text-[11px]">
                    Cost: {formatNPR(disposalStock.product.costPrice ?? 0)} / unit
                  </div>
                </div>
              </div>

              {/* Disposal Quantity Input */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 mb-1">
                    Quantity to Dispose / Write-Off ({disposalStock.product.unit})
                  </label>
                  <input
                    type="number"
                    min="1"
                    max={disposalStock.stockItem.damagedQty || 1}
                    value={disposalQty}
                    onChange={(e) => setDisposalQty(parseLineQuantity(e.target.value, 1, disposalStock.stockItem.damagedQty || 1))}
                    className={`w-full rounded-xl border px-3 py-2 text-sm font-mono font-bold bg-slate-50 border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white`}
                    required
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-500 mb-1">
                    General Ledger Expense Account
                  </label>
                  <select
                    value={glAccountCode}
                    onChange={(e) => setGlAccountCode(e.target.value)}
                    className={`w-full rounded-xl border px-3 py-2 text-xs font-mono bg-slate-50 border-slate-300 text-slate-800 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-200`}
                  >
                    <option value="GL-5120 (Loss on Inventory Scrap & Write-off)">
                      GL-5120 - Loss on Inventory Scrap & Write-off
                    </option>
                    <option value="GL-5125 (Obsolete Inventory Expense)">
                      GL-5125 - Obsolete Inventory Expense
                    </option>
                    <option value="GL-1350 (Insurance Loss Claims Receivable)">
                      GL-1350 - Insurance Claims Receivable
                    </option>
                    <option value="GL-2100 (Vendor RMA Receivable / AP Clearing)">
                      GL-2100 - Vendor RMA AP Clearing
                    </option>
                  </select>
                </div>
              </div>

              {/* Disposal Method Selector */}
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1.5">
                  Corporate Disposal Method & Accounting Category
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={() => { setDisposalMethod('SCRAP_DESTRUCTION'); setSalvageRecoveryAmount(0); }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      disposalMethod === 'SCRAP_DESTRUCTION'
                        ? `border-rose-500 bg-rose-500/10 text-rose-600 dark:text-rose-400 ring-1 ring-rose-500`
                        : (isDarkMode ? 'border-slate-800 bg-slate-900 text-slate-400' : 'border-slate-200 bg-slate-50 text-slate-600')
                    }`}
                  >
                    <Trash2 className={`h-4 w-4 mb-1 text-rose-500 dark:text-rose-400`} />
                    <div className="font-bold text-xs">Scrap & Destroy</div>
                    <div className="text-[10px] opacity-80 mt-0.5">100% Expense Loss</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDisposalMethod('SALVAGE_EWASTE')}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      disposalMethod === 'SALVAGE_EWASTE'
                        ? `border-amber-500 bg-amber-500/10 text-amber-600 dark:text-amber-400 ring-1 ring-amber-500`
                        : (isDarkMode ? 'border-slate-800 bg-slate-900 text-slate-400' : 'border-slate-200 bg-slate-50 text-slate-600')
                    }`}
                  >
                    <DollarSign className={`h-4 w-4 mb-1 text-amber-500 dark:text-amber-400`} />
                    <div className="font-bold text-xs">Salvage / Scrap</div>
                    <div className="text-[10px] opacity-80 mt-0.5">Partial Income</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => { setDisposalMethod('VENDOR_RMA'); setSalvageRecoveryAmount(0); }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      disposalMethod === 'VENDOR_RMA'
                        ? `border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400 ring-1 ring-blue-500`
                        : (isDarkMode ? 'border-slate-800 bg-slate-900 text-slate-400' : 'border-slate-200 bg-slate-50 text-slate-600')
                    }`}
                  >
                    <Receipt className={`h-4 w-4 mb-1 text-blue-500 dark:text-blue-400`} />
                    <div className="font-bold text-xs">Vendor RMA</div>
                    <div className="text-[10px] opacity-80 mt-0.5">Supplier Credit</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDisposalMethod('INSURANCE_CLAIM')}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      disposalMethod === 'INSURANCE_CLAIM'
                        ? `border-emerald-500 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 ring-1 ring-emerald-500`
                        : (isDarkMode ? 'border-slate-800 bg-slate-900 text-slate-400' : 'border-slate-200 bg-slate-50 text-slate-600')
                    }`}
                  >
                    <ShieldCheck className={`h-4 w-4 mb-1 text-emerald-500 dark:text-emerald-400`} />
                    <div className="font-bold text-xs">Insurance Claim</div>
                    <div className="text-[10px] opacity-80 mt-0.5">Loss Claim</div>
                  </button>
                </div>
              </div>

              {/* Salvage Recovery Field if Salvage or Insurance */}
              {(disposalMethod === 'SALVAGE_EWASTE' || disposalMethod === 'INSURANCE_CLAIM') && (
                <div>
                  <label className="block text-xs font-semibold text-slate-500 mb-1">
                    Salvage Revenue / Claim Recovery Amount (NPR)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={salvageRecoveryAmount}
                    onChange={(e) => setSalvageRecoveryAmount(Math.max(0, Number(e.target.value)))}
                    placeholder="Enter salvage sale revenue or expected insurance claim amount"
                    className={`w-full rounded-xl border px-3 py-2 text-sm font-mono font-bold bg-white border-slate-300 text-emerald-600 dark:bg-slate-900 dark:border-slate-700 dark:text-emerald-400`}
                  />
                </div>
              )}

              {/* Financial Write-Off Accounting Summary Card */}
              <div className="p-3.5 rounded-xl bg-slate-900 text-slate-200 border border-slate-800 space-y-2 text-xs font-mono">
                <div className="flex justify-between text-slate-400">
                  <span>Gross Inventory Cost Value ({disposalQty} × {formatNPR(disposalStock.product.costPrice ?? 0)}):</span>
                  <span className="font-bold text-slate-200">
                    {formatNPR(((disposalQty || 0) * (disposalStock.product.costPrice || 0)))}
                  </span>
                </div>
                <div className="flex justify-between text-slate-400">
                  <span>Salvage Recovery / Offsetting Income:</span>
                  <span className="font-bold text-emerald-400">
                    - {formatNPR(salvageRecoveryAmount || 0)}
                  </span>
                </div>
                <div className="border-t border-slate-800 pt-2 flex justify-between text-sm font-bold">
                  <span className="text-rose-400">Net Write-Off Loss Expense:</span>
                  <span className="text-rose-400">
                    {formatNPR(Math.max(0, (disposalQty * disposalStock.product.costPrice) - (salvageRecoveryAmount || 0)))}
                  </span>
                </div>
              </div>

              {/* Certificate / Audit Notes */}
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">
                  Disposal Certificate / Audit Notes
                </label>
                <textarea
                  rows={2}
                  value={disposalNotes}
                  onChange={(e) => setDisposalNotes(e.target.value)}
                  placeholder="Record physical disposal details, destruction certificate number, or recycler invoice..."
                  className={`w-full rounded-xl border px-3 py-2 text-xs bg-slate-50 border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white`}
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setDisposalStock(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border border-slate-200 text-slate-600 hover:bg-slate-200 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingDisposal}
                  className="px-5 py-2 rounded-xl text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 shadow-md transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Flame className="h-4 w-4" />
                  <span>{isSubmittingDisposal ? 'Executing Write-Off...' : 'Confirm Disposal & Write-Off'}</span>
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}

      {/* MODAL 3: REVERSE WRONG DAMAGE ENTRY */}
      {reversalCell && (() => {
        const ops = activeDamageOpsFor(reversalCell.product.id, reversalCell.branch.id);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
            <ModalPanel
              label="Reverse Wrong Damage Entry"
              onClose={() => { if (!isReversing) setReversalCell(null); }}
              className={`w-full max-w-lg rounded-2xl shadow-2xl border p-6 bg-white border-slate-200 text-slate-800 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-200`}
            >
              <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-2">
                  <Undo2 className="h-5 w-5 text-amber-500" />
                  <h3 className={`font-bold text-base text-slate-900 dark:text-white`}>
                    Reverse Wrong Damage Entry
                  </h3>
                </div>
                <button
                  onClick={() => setReversalCell(null)}
                  disabled={isReversing}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white cursor-pointer"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="mt-4 space-y-3">
                <div>
                  <label className="text-xs font-semibold text-slate-500">Product</label>
                  <div className="font-bold text-sm text-slate-900 dark:text-white">{reversalCell.product.name}</div>
                  <div className="text-xs text-slate-500">{reversalCell.branch.name} — {ops.length} reversible damage record(s)</div>
                </div>

                <div className="space-y-2 max-h-64 overflow-y-auto custom-scrollbar">
                  {ops.map((rec) => (
                    <div key={rec.damageReference} className={`p-3 rounded-xl border flex items-center justify-between gap-2 ${isDarkMode ? 'border-slate-800 bg-slate-900/60' : 'border-slate-200 bg-slate-50'}`}>
                      <div className="min-w-0">
                        <div className="font-mono font-bold text-[11px] text-rose-600 dark:text-rose-400 break-all">{rec.damageReference}</div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                          {rec.quantityDamaged} unit(s) · {formatNPR(rec.totalCost)} · {rec.damageDateAD}
                          {rec.approvedBy ? ` · by ${rec.approvedBy}` : ''}
                        </div>
                        {rec.notes && <div className="text-[10px] text-slate-400 truncate mt-0.5">{rec.notes}</div>}
                      </div>
                      <button
                        onClick={() => handleReverseDamageRecord(rec.damageReference)}
                        disabled={isReversing}
                        className="flex-shrink-0 px-3 py-1.5 rounded-lg text-[10px] font-bold bg-amber-500 text-white hover:bg-amber-600 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isReversing ? 'Reversing…' : 'Reverse & Restore'}
                      </button>
                    </div>
                  ))}
                </div>

                <p className="text-[10px] text-slate-400 leading-relaxed">
                  Reversing restores the units to available stock, returns quarantined serials to IN_STOCK in the Serial
                  Log Register, marks the damage record CANCELLED, and writes a DAMAGE_REVERSED entry to the movement
                  ledger. A reason is required and kept on the audit trail.
                </p>
              </div>
            </ModalPanel>
          </div>
        );
      })()}
    </div>
  );
};
