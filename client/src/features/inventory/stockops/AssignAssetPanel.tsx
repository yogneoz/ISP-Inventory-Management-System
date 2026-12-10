import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStockOperationsCtx } from './StockOperationsContext';
import { DeviceSerialInput } from '../../../components/common/DeviceSerialInput';
import { CustomerPicker } from '../../../components/common/CustomerPicker';
import { LocationPicker } from '../../../components/common/LocationPicker';
import {
  Asset,
  Product,
} from '../../../types';
import type { AssignBinLine } from './StockOperationsContext';

const DEPRECIATION_METHOD_LABELS: Record<string, string> = {
  STRAIGHT_LINE: 'Straight line',
  DECLINING_BALANCE: 'Declining balance',
  WRITTEN_DOWN_VALUE: 'Written down value',
};

const depreciationNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

/**
 * The depreciation profile the panel sends when it capitalises a SKU. It
 * mirrors the server's precedence (the product master first, then the
 * historical STRAIGHT_LINE / 15% default) so the caption below each line shows
 * exactly the values the fixed_assets row will carry.
 */
function depreciationProfileOf(product?: {
  depreciationMethod?: string | null;
  depreciationRate?: number | null;
  usefulLifeYears?: number | null;
  salvageValuePercent?: number | null;
}): {
  method: 'STRAIGHT_LINE' | 'DECLINING_BALANCE' | 'WRITTEN_DOWN_VALUE';
  rate: number;
  usefulLifeYears: number | null;
  salvageValuePercent: number | null;
} {
  const method =
    product?.depreciationMethod && DEPRECIATION_METHOD_LABELS[product.depreciationMethod]
      ? (product.depreciationMethod as 'STRAIGHT_LINE' | 'DECLINING_BALANCE' | 'WRITTEN_DOWN_VALUE')
      : 'STRAIGHT_LINE';
  return {
    method,
    rate: depreciationNumber(product?.depreciationRate) ?? 15,
    usefulLifeYears: depreciationNumber(product?.usefulLifeYears),
    salvageValuePercent: depreciationNumber(product?.salvageValuePercent),
  };
}

/** One readable line: the method, rate, life and salvage that will apply. */
function depreciationSummary(product?: Parameters<typeof depreciationProfileOf>[0]): string {
  const profile = depreciationProfileOf(product);
  const parts = [`${DEPRECIATION_METHOD_LABELS[profile.method]} ${profile.rate}% a year`];
  if (profile.usefulLifeYears !== null) parts.push(`${profile.usefulLifeYears}-year life`);
  if (profile.salvageValuePercent !== null) parts.push(`${profile.salvageValuePercent}% salvage`);
  return parts.join(' \u00b7 ');
}
import { api } from '../../../services/api';
import { ensureBSDayForAD, BS_SEEDING_MENU_PATH } from '../../../utils/nepaliCalendar';
import { FormCard } from '../../../components/common/FormCard';
import { formatNPR } from '../../../utils/nprFormat';
import { indexOnHandByProduct } from '../../../utils/stockIndex';
import { isFixedAssetProduct } from '../../../utils/productGroupBehavior';
import {
  warrantyCoveredDefault,
  warrantyEndFieldError,
  warrantyEndFor,
} from '../../../utils/warrantyCapture';
import {
  Trash2,
  X,
  Search,
  Barcode,
  ChevronDown,
  Wrench,
  RotateCcw,
} from 'lucide-react';

/**
 * AssignAssetPanel - tab panel extracted VERBATIM from StockOperations.tsx
 * (StockOperations decomposition: commit 1 moved the JSX verbatim; commit 2
 * relocated this panel's state, effects and handlers here as well). The
 * panel renders the exact conditional block the host used to render inline;
 * everything it does not own comes from the StockOperations context.
 */
export const AssignAssetPanel: React.FC = () => {
  const { activeTab, allowedBranches, alertDialog, availableAssetsError, availableAssetsTruncated, availableStockAssets, ensureBsDateAvailable, locations, onRefreshData, onUpdateAssetStatus, products, serialRegister, stock, userBranchId } = useStockOperationsCtx();

  const [, setIsBarcodeScannerOpen] = useState(false);

  const [assignBranchId, setAssignBranchId] = useState<string>(userBranchId);
  // On-hand per product for the deployment branch, indexed once (finding 1).
  // The product picker and every bin line used to `stock.filter(...)` the whole
  // branch stock array on each render; this is one pass per stock/branch change
  // and an O(1) read after it. Sum semantics match the old reduce.
  const onHandByProduct = useMemo(
    () => indexOnHandByProduct(stock || [], assignBranchId),
    [stock, assignBranchId]
  );
  const onHandFor = (productId: string) => onHandByProduct.get(productId) ?? 0;
  const [assignItems, setAssignItems] = useState<AssignBinLine[]>([]);
  // Dispatch-to-technician pickers: the branch roster (employee-stock-view, the
  // same list the custody panel uses) and the branch's own visits.
  const [custodyEmployees, setCustodyEmployees] = useState<{ id: string; name: string; employee_code: string }[]>([]);
  const [branchWorkOrders, setBranchWorkOrders] = useState<any[]>([]);

  const loadDispatchPickers = useCallback(() => {
    api
      .getCustodyEmployees()
      .then((rows) => setCustodyEmployees(Array.isArray(rows) ? rows : []))
      .catch(() => setCustodyEmployees([]));
    api
      .getFieldWorkOrders({ branchId: assignBranchId })
      .then((rows) => setBranchWorkOrders(Array.isArray(rows) ? rows : []))
      .catch(() => setBranchWorkOrders([]));
  }, [assignBranchId]);

  useEffect(() => {
    loadDispatchPickers();
  }, [loadDispatchPickers]);
  const [assignProductSearch, setAssignProductSearch] = useState<string>('');
  const [isAssignProductDropdownOpen, setIsAssignProductDropdownOpen] = useState<boolean>(false);
  const assignProductDropdownRef = useRef<HTMLDivElement | null>(null);
  // IN_STOCK serial-pair validation reads the HOST's serial register cache
  // (context), which is the single mount-once fetch for this screen — the
  // register is the authority now that the purchase bill writes it
  // transactionally (serial-register audit, Slice 1).

  // Catalog candidates: groups with FIXED_ASSET behaviour plus ONU/Router/STB
  // hardware (which is deployed as an asset from stock).
  const assignableCatalogProducts = useMemo(
    () =>
      products.filter(
        (p) =>
          isFixedAssetProduct(p) ||
          (p?.category || '').toLowerCase().includes('router') ||
          (p?.category || '').toLowerCase().includes('onu') ||
          (p?.category || '').toLowerCase().includes('stb') ||
          (p?.category || '').toLowerCase().includes('equipment') ||
          (p?.name || '').toLowerCase().includes('onu') ||
          (p?.name || '').toLowerCase().includes('router')
      ),
    [products]
  );

  const assetIsSerializedProduct = (p: Product): boolean =>
    p.requiresSerialTracking !== false && p.trackingType !== 'QUANTITY_ONLY';

  const filteredAssignProducts = useMemo(() => {
    const q = assignProductSearch.trim().toLowerCase();
    if (!q) return assignableCatalogProducts;
    return assignableCatalogProducts.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.category || '').toLowerCase().includes(q)
    );
  }, [assignableCatalogProducts, assignProductSearch]);

  // Close the product dropdown on outside click.
  useEffect(() => {
    if (!isAssignProductDropdownOpen) return;
    const onDown = (e: MouseEvent) => {
      if (assignProductDropdownRef.current && !assignProductDropdownRef.current.contains(e.target as Node)) {
        setIsAssignProductDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [isAssignProductDropdownOpen]);

  // 4. Submit Assign Fixed Asset
  // --- Asset deployment bin handlers (multi-line form) ---
  const todaySellerStart = () => new Date().toISOString().split('T')[0];

  const handleAddAssignAssetToBin = (asset: Asset) => {
    const startAD = todaySellerStart();
    setAssignItems((prev) => [
      ...prev,
      {
        id: `asg-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        kind: 'ASSET' as const,
        assetId: asset.id,
        productName: asset.name,
        sku: asset.tagNumber,
        unit: 'Pcs',
        quantity: 1,
        isSerialized: false,
        deviceSerial: '',
        ponSerial: '',
        macAddress: '',
        usedAtType: 'FIELD' as const,
        sellerWarrantyEndDateAD: warrantyEndFor(startAD, 12),
        sellerWarrantyTouched: false,
        sellerWarrantyCovered: true,
        remarks: '',
      },
    ]);
    setAssignProductSearch('');
    setIsAssignProductDropdownOpen(false);
  };

  const handleAddAssignProductToBin = (prod: Product) => {
    const serialized = assetIsSerializedProduct(prod);
    const startAD = todaySellerStart();
    setAssignItems((prev) => [
      ...prev,
      {
        id: `asg-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        kind: 'PRODUCT' as const,
        productId: prod.id,
        productName: prod.name,
        sku: prod.sku,
        unit: prod.unit,
        quantity: 1,
        isSerialized: serialized,
        // Empty on purpose: a deployment must PICK a real IN_STOCK unit, never
        // carry a generated serial (serial-input plan, Slice D).
        deviceSerial: '',
        ponSerial: '',
        macAddress: '',
        usedAtType: 'FIELD' as const,
        sellerWarrantyEndDateAD: warrantyEndFor(startAD, prod.sellerWarrantyMonths),
        sellerWarrantyTouched: false,
        sellerWarrantyCovered: warrantyCoveredDefault(prod.sellerWarrantyMonths),
        remarks: '',
      },
    ]);
    setAssignProductSearch('');
    setIsAssignProductDropdownOpen(false);
  };

  const handleUpdateAssignItem = (id: string, updates: Partial<AssignBinLine>) => {
    setAssignItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const next = { ...item, ...updates };
        // A serialized line holds exactly one device identity, so it can never
        // consume N units with one serial (serial-input plan, Slice F).
        if (next.kind === 'PRODUCT' && next.isSerialized) next.quantity = 1;
        return next;
      })
    );
  };

  const handleRemoveAssignItem = (id: string) => {
    setAssignItems((prev) => prev.filter((i) => i.id !== id));
  };

  const handleResetAssignForm = () => {
    setAssignItems([]);
    setAssignProductSearch('');
    setAssignBranchId(userBranchId);
  };

  // 4. Submit Assign Fixed Asset (multi-bin deployment)
  const handleSubmitAssignAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensureBsDateAvailable()) return;
    if (assignItems.length === 0) {
      alertDialog('Add at least one asset/product line to the deployment bin.');
      return;
    }
    const todayAD = new Date().toISOString().split('T')[0];
    // BS dates are mandatory: resolve today's BS date from the synced seeded
    // calendar and block the deployment when it has no exact record (never
    // send an empty or estimated BS date).
    const todayBS = ensureBSDayForAD(todayAD);
    if (!todayBS) {
      alertDialog(`BS date is not available for ${todayAD}. Please contact your system administrator for BS month seeding — ${BS_SEEDING_MENU_PATH}.`);
      return;
    }

    // Availability is checked PER PRODUCT across the whole bin: two lines of
    // the same product must not each fit inside the same branch balance.
    const requestedByProduct = new Map<string, { quantity: number; name: string }>();
    for (const item of assignItems) {
      if (item.kind !== 'PRODUCT' || !item.productId) continue;
      const entry = requestedByProduct.get(item.productId) || { quantity: 0, name: item.productName };
      entry.quantity += item.quantity;
      requestedByProduct.set(item.productId, entry);
    }
    for (const [productId, requested] of requestedByProduct) {
      const availableAssetStock = stock.find((entry) => entry.productId === productId && entry.branchId === assignBranchId);
      if (!availableAssetStock || availableAssetStock.quantityOnHand < requested.quantity) {
        alertDialog(`Cannot assign "${requested.name}": requested ${requested.quantity} unit(s) but only ${availableAssetStock?.quantityOnHand || 0} available at the selected branch.`);
        return;
      }
    }

    for (const item of assignItems) {
      if (item.usedAtType === 'POP' && !item.usedAtLocationId) {
        alertDialog(`Line "${item.productName}": select a POP / Network Location.`);
        return;
      }
      if (item.usedAtType === 'CUSTOMER' && !item.usedAtCustomerId) {
        alertDialog(`Line "${item.productName}": select a Customer.`);
        return;
      }
      // A dispatch names the person who will hold the unit and the visit that
      // carries the customer: without both, the install has nothing to prove.
      if (item.usedAtType === 'EMPLOYEE' && !item.usedAtEmployeeId) {
        alertDialog(`Line "${item.productName}": select the technician who will hold the unit.`);
        return;
      }
      if (item.usedAtType === 'EMPLOYEE' && !item.usedAtWorkOrderId) {
        alertDialog(
          `Line "${item.productName}": select the work order that carries the customer — the unit is installed against that visit.`
        );
        return;
      }
      // WTY-5: the customer promise is required unless the operator turned it
      // off for this unit — never silently derived at save.
      if (item.usedAtType === 'CUSTOMER') {
        const warrantyError = warrantyEndFieldError(
          todayAD,
          item.sellerWarrantyEndDateAD,
          'Seller warranty expiry',
          item.sellerWarrantyCovered
        );
        if (warrantyError) {
          alertDialog(`Line "${item.productName}": ${warrantyError}`);
          return;
        }
      }
      if (item.kind === 'PRODUCT' && item.isSerialized) {
        if (item.quantity !== 1) {
          alertDialog(`Line "${item.productName}": a serialized unit deploys one serial per line — set quantity to 1 and add another line for the next device.`);
          return;
        }
        // IN_STOCK identity lives in the serial_log register (branch stock
        // intake). The DEVICE SERIAL alone identifies the unit; PON/MAC are
        // resolved from the register row. VOL-4b removed the customer-device
        // fallback: a serial the register does not know is not a unit this
        // branch holds, and the server gate enforces the same rule.
        const key = (item.deviceSerial || '').trim().toUpperCase();
        const inStockInSerialLog = key
          ? serialRegister.some(
              (log) =>
                (log.deviceSerial || '').trim().toUpperCase() === key &&
                log.branchId === assignBranchId &&
                log.status === 'IN_STOCK' &&
                (!log.productId || log.productId === item.productId)
            )
          : false;
        if (!inStockInSerialLog) {
          alertDialog(
            `Line "${item.productName}": Device Serial ${item.deviceSerial || '(blank)'} must be an IN_STOCK unit of this branch in the serial register.`
          );
          return;
        }
      }
    }

    const createdTags: string[] = [];

    // Deploy one bin line. A refusal from the server is thrown unchanged, and
    // the loop below reports it: the operator must see the server's own words
    // (a dispatch PATCH names the technician/visit it refuses), never a form
    // that simply sits there after a rejected promise.
    const deployAssignLine = async (item: AssignBinLine) => {
      if (item.kind === 'PRODUCT') {
        const prodMeta = products.find((p) => p.id === item.productId);
        const depreciation = depreciationProfileOf(prodMeta);
        for (let unitIdx = 0; unitIdx < item.quantity; unitIdx++) {
          const unitTag = `FA-${item.sku.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10)}-${Math.floor(1000 + Math.random() * 9000)}`;
          // A serialized bin line holds ONE serial pair, so only the first unit
          // carries the device identity; further units of the same line are
          // quantity-only assets. Sending the same serial for every unit used
          // to register N assets against one physical device.
          const unitIdentity = unitIdx === 0;
          await api.createAsset({
            tagNumber: unitTag,
            name: item.productName,
            category: prodMeta?.category || 'IT Equipment',
            branchId: assignBranchId,
            acquisitionDateAD: todayAD,
            acquisitionDateBS: todayBS,
            acquisitionCost: prodMeta?.costPrice || 0,
            depreciationMethod: depreciation.method,
            depreciationRatePercent: depreciation.rate,
            usefulLifeYears: depreciation.usefulLifeYears ?? undefined,
            salvageValuePercent: depreciation.salvageValuePercent ?? undefined,
            productId: item.productId,
            status:
              item.usedAtType === 'EMPLOYEE'
                ? 'IN_USE'
                : item.usedAtType === 'CUSTOMER'
                  ? 'ASSIGNED_TO_CUSTOMER'
                  : 'ASSIGNED_TO_LOCATION',
            assignedType:
              item.usedAtType === 'EMPLOYEE' ? 'EMPLOYEE' : item.usedAtType === 'CUSTOMER' ? 'CUSTOMER' : 'LOCATION',
            assignedCustomerId: item.usedAtType === 'CUSTOMER' ? item.usedAtCustomerId : undefined,
            assignedCustomerName: item.usedAtType === 'CUSTOMER' ? item.usedAtCustomerName : undefined,
            assignedLocationId:
              item.usedAtType === 'POP' || item.usedAtType === 'FIELD' ? item.usedAtLocationId : undefined,
            assignedLocationName:
              item.usedAtType === 'POP' || item.usedAtType === 'FIELD' ? item.usedAtLocationName : undefined,
            // The customer warranty starts at installation, so a technician
            // dispatch carries no assignment date at all.
            assignedEmployeeId: item.usedAtType === 'EMPLOYEE' ? item.usedAtEmployeeId : undefined,
            assignedEmployeeName: item.usedAtType === 'EMPLOYEE' ? item.usedAtEmployeeName : undefined,
            assignedWorkOrderId: item.usedAtType === 'EMPLOYEE' ? item.usedAtWorkOrderId : undefined,
            assignmentDateAD: item.usedAtType === 'EMPLOYEE' ? undefined : todayAD,
            assignmentDateBS: item.usedAtType === 'EMPLOYEE' ? undefined : todayBS,
            assignmentNotes: item.remarks,
            deployFromStock: true,
            deviceSerial: unitIdentity ? (item.deviceSerial || undefined) : undefined,
            // PON/MAC are customer_device_records columns: the deploy endpoint
            // creates that rental-CPE row itself, inside the same transaction
            // as the stock deduction and the serial flip, so no second request
            // can leave the two registers disagreeing.
            devicePonSerial: unitIdentity ? (item.ponSerial || undefined) : undefined,
            deviceMacAddress: unitIdentity ? (item.macAddress || undefined) : undefined,
            sellerWarrantyEndDateAD:
              item.usedAtType === 'CUSTOMER' && item.sellerWarrantyCovered !== false
                ? item.sellerWarrantyEndDateAD || undefined
                : undefined,
            sellerWarrantyCovered: item.usedAtType === 'CUSTOMER' ? item.sellerWarrantyCovered : undefined,
          });
          createdTags.push(unitTag);
        }
      } else if (item.kind === 'ASSET' && item.assetId && onUpdateAssetStatus) {
        const ledgerAsset = availableStockAssets.find((x) => x.id === item.assetId);
        if (item.usedAtType === 'CUSTOMER') {
          // The picker stored the directory row on the item when it was chosen;
          // there is no client-side customer array to look the id up in.
          const custObj = item.usedAtCustomer;
          await onUpdateAssetStatus(item.assetId, {
            status: 'ASSIGNED_TO_CUSTOMER',
            assignedType: 'CUSTOMER',
            assignedCustomerId: item.usedAtCustomerId,
            assignedCustomerName: item.usedAtCustomerName,
            assignmentDateAD: todayAD,
            assignmentDateBS: todayBS,
            assignmentNotes: item.remarks,
          });
          // Only register a customer device when a REAL device serial exists —
          // manufacturing one here is exactly the invented identity the
          // serial-input plan removes.
          const cpeSerial = item.deviceSerial || ledgerAsset?.deviceSerial || '';
          if (custObj && cpeSerial) {
            await api.createCustomerDevice({
              customerId: custObj.id,
              customerName: custObj.customerName,
              customerCode: custObj.customerId,
              contactPhone: custObj.contactNumber || '9800000000',
              installationAddress: custObj.address || 'Nepal',
              branchId: ledgerAsset?.branchId || assignBranchId,
              productName: ledgerAsset?.name || item.productName,
              deviceSerial: cpeSerial,
              ponSerial: item.ponSerial || '',
              macAddress: item.macAddress || undefined,
              status: 'RENTAL',
              issuedDateAD: todayAD,
              issuedDateBS: todayBS,
              sellerWarrantyEndDateAD:
                item.sellerWarrantyCovered !== false
                  ? item.sellerWarrantyEndDateAD || undefined
                  : undefined,
              sellerWarrantyCovered: item.sellerWarrantyCovered,
              notes: `[FIXED ASSET CPE - Tag: ${ledgerAsset?.tagNumber}] ${item.remarks}`,
            });
          }
        } else if (item.usedAtType === 'EMPLOYEE') {
          // An existing ledger unit dispatched to a technician: the PATCH moves
          // its serial into that person's custody in the same transaction, and
          // leaves the assignment date empty so no warranty starts early.
          await onUpdateAssetStatus(item.assetId, {
            status: 'IN_USE',
            assignedType: 'EMPLOYEE',
            assignedEmployeeId: item.usedAtEmployeeId,
            assignedEmployeeName: item.usedAtEmployeeName,
            assignedWorkOrderId: item.usedAtWorkOrderId,
            assignmentNotes: item.remarks,
          });
        } else {
          await onUpdateAssetStatus(item.assetId, {
            status: 'ASSIGNED_TO_LOCATION',
            assignedType: 'LOCATION',
            assignedLocationId: item.usedAtLocationId,
            assignedLocationName: item.usedAtLocationName,
            assignmentDateAD: todayAD,
            assignmentDateBS: todayBS,
            assignmentNotes: item.remarks,
          });
        }
        createdTags.push(ledgerAsset?.tagNumber || item.sku);
      }
    };

    for (const item of assignItems) {
      try {
        await deployAssignLine(item);
      } catch (error: any) {
        // Show the refusal instead of swallowing it, name the line it stopped
        // at, and keep the bin (the operator corrects the line and resubmits).
        // No success banner, and the refresh re-reads the register so the screen
        // shows exactly what committed — an earlier bin line, or this line's
        // stock movement, may already have been recorded before the refusal.
        const reason =
          String(error?.message || '').trim() || 'The server refused this deployment line.';
        alertDialog(
          `Deployment stopped at "${item.productName}": ${reason}` +
            (createdTags.length
              ? ` Already recorded before the refusal: ${createdTags.join(', ')}.`
              : ' Nothing was recorded.')
        );
        await onRefreshData?.();
        return;
      }
    }

    alertDialog(`Deployment complete — ${assignItems.length} bin line(s) processed. Tags: ${createdTags.join(', ')}`);
    handleResetAssignForm();
    // Refresh every tab in place instead of reloading the whole page.
    await onRefreshData?.();
  };

  return (
    <>
      {activeTab === 'ASSIGN_ASSET' && (
        <FormCard className="space-y-4">
          {/* Form header */}
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-serif font-bold text-base flex items-center gap-2 text-slate-900 dark:text-white">
                <Wrench className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>Assign Fixed Asset</span>
              </h3>
              <p className="text-[11px] mt-0.5 text-slate-500 dark:text-slate-400">
                Search a fixed-asset product or ledger asset, set its destination (POP / Customer) per line, add it to the bin — repeat for multi-item deployments, then record all at once.
              </p>
            </div>
            <span className="shrink-0 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-200 border border-indigo-200 dark:border-indigo-800">
              Asset Deployment
            </span>
          </div>

          <form onSubmit={handleSubmitAssignAsset} className="space-y-4 text-xs">
            {/* Row 1: stock source + search-to-bin (multi-line form) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
              <div className="lg:col-span-4">
                <label className="block font-bold mb-1">Fulfilling Branch (stock source) *</label>
                <select
                  value={assignBranchId}
                  onChange={(e) => setAssignBranchId(e.target.value)}
                  className="w-full rounded-xl border px-3 py-1.5 h-9 bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  {allowedBranches.map((b) => (
                    <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
                  ))}
                </select>
              </div>

              <div className="relative sm:col-span-2 lg:col-span-8" ref={assignProductDropdownRef}>
                <label className="block font-bold mb-1">Scan Barcode or Search Asset / Product to Add to Bin *</label>
                <div className="relative w-full flex items-center">
                  <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    id="assign-product-search-input"
                    value={assignProductSearch}
                    onFocus={() => setIsAssignProductDropdownOpen(true)}
                    onChange={(e) => {
                      setAssignProductSearch(e.target.value);
                      setIsAssignProductDropdownOpen(true);
                    }}
                    placeholder="Search fixed asset product or asset tag, then press Enter / pick from list..."
                    className="w-full rounded-xl border pl-9 pr-8 h-9 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  {assignProductSearch ? (
                    <button
                      type="button"
                      onClick={() => {
                        setAssignProductSearch('');
                        setIsAssignProductDropdownOpen(true);
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-full cursor-pointer text-slate-400 hover:text-slate-600 hover:bg-slate-200 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800"
                      title="Clear search"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setIsAssignProductDropdownOpen((prev) => !prev)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 cursor-pointer text-slate-400 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {/* Floating dropdown: picking a row ADDS it to the bin */}
                {isAssignProductDropdownOpen && (
                  <div className="absolute z-50 left-0 right-0 top-full mt-1 max-h-72 overflow-y-auto rounded-xl border shadow-xl divide-y border-slate-200 bg-white divide-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:divide-slate-800">
                    <div className="px-2.5 py-1.5">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Existing Assets in Ledger (assigns that unit, tag stays)</div>
                      {availableAssetsError ? (
                        <div className="p-2 text-[11px] text-rose-600 dark:text-rose-400 text-center">Could not load the assignable assets: {availableAssetsError}</div>
                      ) : availableStockAssets.length === 0 ? (
                        <div className="p-2 text-[11px] text-slate-400 text-center">No unassigned ledger assets.</div>
                      ) : (
                        <div className="max-h-32 overflow-y-auto space-y-0.5">
                          {availableStockAssets
                            .filter((a) => !assignProductSearch || a.name.toLowerCase().includes(assignProductSearch.toLowerCase()) || a.tagNumber.toLowerCase().includes(assignProductSearch.toLowerCase()))
                            .slice(0, 20)
                            .map((a) => (
                              <button
                                key={a.id}
                                type="button"
                                onClick={() => handleAddAssignAssetToBin(a)}
                                className="w-full text-left p-2 rounded-lg hover:bg-indigo-50 dark:hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-between"
                              >
                                <div className="min-w-0 pr-2">
                                  <div className="font-semibold text-xs truncate text-slate-900 dark:text-white">
                                    {a.name} <span className="font-mono text-[10px] text-slate-500">Tag: {a.tagNumber}</span>
                                  </div>
                                  <div className="text-[10px] text-slate-500">{a.category} | {formatNPR(a.acquisitionCost)}</div>
                                </div>
                                <span className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 shrink-0">+ Add to bin</span>
                              </button>
                            ))}
                        </div>
                      )}
                      {availableAssetsTruncated && (
                        <p className="px-2 pb-1 text-[10px] text-amber-600 dark:text-amber-400">
                          Showing the first {availableStockAssets.length.toLocaleString('en-IN')} assignable assets — refine the search in the Fixed Asset Register to reach the rest.
                        </p>
                      )}
                    </div>

                    <div className="px-2.5 py-1.5">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Catalog Products (new asset(s) created from branch stock)</div>
                      {filteredAssignProducts.length === 0 ? (
                        <div className="p-2 text-[11px] text-slate-400 text-center">No matching catalog product.</div>
                      ) : (
                        <div className="max-h-32 overflow-y-auto space-y-0.5">
                          {filteredAssignProducts.slice(0, 20).map((p) => {
                            const onHand = onHandFor(p.id);
                            return (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => handleAddAssignProductToBin(p)}
                                className="w-full text-left p-2 rounded-lg hover:bg-indigo-50 dark:hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-between"
                              >
                                <div className="min-w-0 pr-2">
                                  <div className="font-semibold text-xs truncate text-slate-900 dark:text-white">
                                    {p.name} <span className="font-mono text-[10px] text-slate-500">[{p.sku}]</span>
                                  </div>
                                  <div className="text-[10px] text-slate-500">{p.productGroup || 'Product'} | {p.category}{assetIsSerializedProduct(p) ? ' | serialized' : ''}</div>
                                </div>
                                <span className={`text-[10px] font-bold font-mono shrink-0 ${onHand > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`}>
                                  {onHand} in stock
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Deployment Bin: multi-line, per-line destination/serials/remarks */}
            <div className="space-y-3">
              <div className="flex items-center justify-between pt-1">
                <label className="block font-bold">Deployment Bin Lines ({assignItems.length}) *</label>
                <span className="text-[10px] text-slate-400">Each line keeps its own destination, serial identity & remarks</span>
              </div>

              {assignItems.length === 0 ? (
                <div className="p-8 rounded-xl border border-dashed border-slate-300 dark:border-slate-800 text-center text-slate-400">
                  <Wrench className="h-8 w-8 mx-auto mb-2 text-slate-300 dark:text-slate-700" />
                  <p>No assets in the deployment bin yet.</p>
                  <p className="text-[11px] mt-1">Search above and pick a ledger asset or catalog product to add a line.</p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {assignItems.map((item, idx) => {
                    const onHand = item.kind === 'PRODUCT' ? onHandFor(item.productId ?? '') : null;
                    return (
                      <div key={item.id} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 space-y-2.5">
                        {/* Line header: identity + remove */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-2 min-w-0">
                            <span className="text-slate-400">{idx + 1}.</span>
                            <span className="truncate">{item.productName}</span>
                            <span className="font-mono text-[10px] font-semibold text-slate-500">[{item.sku}]</span>
                            <span className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded-md shrink-0 ${item.kind === 'PRODUCT' ? 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'}`}>
                              {item.kind === 'PRODUCT' ? 'NEW FROM STOCK' : 'LEDGER ASSET'}
                            </span>
                            {item.kind === 'PRODUCT' && onHand !== null && (
                              <span className={`text-[10px] font-mono shrink-0 ${onHand >= item.quantity ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>
                                {onHand} in stock
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveAssignItem(item.id)}
                            className="text-rose-500 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 cursor-pointer p-1 shrink-0"
                            title="Remove this bin line"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>

                        {/* The asset inherits this profile from the product master;
                            showing it here means the operator sees the numbers the
                            capitalised row will actually carry. */}
                        {item.kind === 'PRODUCT' && (
                          <p className="text-[10px] text-slate-500 dark:text-slate-400">
                            Depreciation: {depreciationSummary(products.find((p) => p.id === item.productId))}
                          </p>
                        )}

                        {/* Line fields: Qty (serialized locked) + destination + per-line remarks */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2">
                          <div className="lg:col-span-2">
                            <label className="block font-bold text-[10px] text-slate-500 mb-1">
                              Qty *
                              {item.isSerialized && <span className="ml-1 font-normal normal-case text-slate-400">(serialized)</span>}
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={999}
                              value={item.quantity}
                              disabled={item.isSerialized}
                              onChange={(e) => handleUpdateAssignItem(item.id, { quantity: Math.max(1, Math.min(999, Number(e.target.value) || 1)) })}
                              className="w-full rounded-xl border px-2.5 py-1.5 h-9 font-mono font-bold text-center bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed"
                            />
                          </div>

                          <div className="lg:col-span-3">
                            <label className="block font-bold text-[10px] text-slate-500 mb-1">Deploy To *</label>
                            <select
                              value={item.usedAtType}
                              onChange={(e) => {
                                const t = e.target.value as AssignBinLine['usedAtType'];
                                handleUpdateAssignItem(item.id, {
                                  usedAtType: t,
                                  usedAtLocationId: t === 'POP' ? item.usedAtLocationId : undefined,
                                  usedAtLocationName: t === 'POP' ? item.usedAtLocationName : undefined,
                                  usedAtCustomerId: t === 'CUSTOMER' ? item.usedAtCustomerId : undefined,
                                  usedAtCustomerName: t === 'CUSTOMER' ? item.usedAtCustomerName : undefined,
                                  usedAtCustomer: t === 'CUSTOMER' ? item.usedAtCustomer : undefined,
                                  usedAtEmployeeId: t === 'EMPLOYEE' ? item.usedAtEmployeeId : undefined,
                                  usedAtEmployeeName: t === 'EMPLOYEE' ? item.usedAtEmployeeName : undefined,
                                  usedAtWorkOrderId: t === 'EMPLOYEE' ? item.usedAtWorkOrderId : undefined,
                                  usedAtWorkOrderNo: t === 'EMPLOYEE' ? item.usedAtWorkOrderNo : undefined,
                                  sellerWarrantyEndDateAD: t === 'CUSTOMER'
                                    ? item.sellerWarrantyEndDateAD || warrantyEndFor(todaySellerStart(), 12)
                                    : item.sellerWarrantyEndDateAD,
                                  sellerWarrantyCovered: t === 'CUSTOMER'
                                    ? item.sellerWarrantyCovered !== false
                                    : item.sellerWarrantyCovered,
                                });
                              }}
                              className="w-full rounded-xl border px-2.5 py-1.5 h-9 text-[11px] font-bold bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            >
                              <option value="FIELD">Field / General Asset</option>
                              <option value="POP">POP / Network Site</option>
                              <option value="EMPLOYEE">Technician / Fiber Team</option>
                              <option value="CUSTOMER">Customer / Rental CPE</option>
                            </select>
                          </div>

                          {item.usedAtType === 'POP' && (
                            <div className="lg:col-span-4">
                              <label className="block font-bold text-[10px] text-slate-500 mb-1">POP / Network Location *</label>
                              <LocationPicker
                                value={
                                  item.usedAtLocationId
                                    ? { id: item.usedAtLocationId, label: item.usedAtLocationName || '' }
                                    : null
                                }
                                onSelect={(location) =>
                                  handleUpdateAssignItem(item.id, {
                                    usedAtLocationId: location?.id,
                                    usedAtLocationName: location?.name,
                                  })
                                }
                                locations={locations}
                                placeholder="Search POP or network node…"
                                inputClassName="h-9 text-[11px]"
                                ariaLabel={`POP or network location for ${item.productName}`}
                              />
                            </div>
                          )}

                          {item.usedAtType === 'EMPLOYEE' && (
                            <>
                              <div className="lg:col-span-2">
                                <label className="block font-bold text-[10px] text-slate-500 mb-1">Technician *</label>
                                <select
                                  value={item.usedAtEmployeeId || ''}
                                  onChange={(e) => {
                                    const chosen = custodyEmployees.find((person) => person.id === e.target.value);
                                    handleUpdateAssignItem(item.id, {
                                      usedAtEmployeeId: chosen?.id,
                                      usedAtEmployeeName: chosen?.name,
                                    });
                                  }}
                                  className="w-full rounded-xl border px-2.5 py-1.5 h-9 text-[11px] font-bold bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                                >
                                  <option value="">Select technician…</option>
                                  {custodyEmployees.map((person) => (
                                    <option key={person.id} value={person.id}>
                                      {person.name} ({person.employee_code})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="lg:col-span-2">
                                <label className="block font-bold text-[10px] text-slate-500 mb-1">Work order (customer) *</label>
                                <select
                                  value={item.usedAtWorkOrderId || ''}
                                  onChange={(e) => {
                                    const order = branchWorkOrders.find((row) => row.id === e.target.value);
                                    handleUpdateAssignItem(item.id, {
                                      usedAtWorkOrderId: order?.id,
                                      usedAtWorkOrderNo: order?.work_order_no,
                                    });
                                  }}
                                  className="w-full rounded-xl border px-2.5 py-1.5 h-9 text-[11px] font-bold bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                                >
                                  <option value="">Select visit…</option>
                                  {branchWorkOrders
                                    .filter(
                                      (order) =>
                                        ['OPEN', 'ASSIGNED'].includes(String(order.status)) &&
                                        (!item.usedAtEmployeeId ||
                                          !order.technician_id ||
                                          String(order.technician_id) === String(item.usedAtEmployeeId))
                                    )
                                    .map((order) => (
                                      <option key={order.id} value={order.id}>
                                        {order.work_order_no} · {order.customer_name || order.customer_id} · {order.scheduled_date_ad}
                                      </option>
                                    ))}
                                </select>
                              </div>
                            </>
                          )}

                          {item.usedAtType === 'CUSTOMER' && (
                            <div className="lg:col-span-4">
                              <label className="block font-bold text-[10px] text-slate-500 mb-1">Customer *</label>
                              <CustomerPicker
                                value={
                                  item.usedAtCustomerId
                                    ? { id: item.usedAtCustomerId, label: item.usedAtCustomerName || '' }
                                    : null
                                }
                                onSelect={(customer) =>
                                  handleUpdateAssignItem(item.id, {
                                    usedAtCustomerId: customer?.id,
                                    usedAtCustomerName: customer
                                      ? `${customer.customerName} (${customer.customerId})`
                                      : undefined,
                                    usedAtCustomer: customer || undefined,
                                  })
                                }
                                search={api.searchCustomers}
                                placeholder="Search name, code, phone…"
                                inputClassName="h-9 text-[11px]"
                                ariaLabel={`Customer for ${item.productName}`}
                              />
                            </div>
                          )}

                          <div className={`${item.usedAtType === 'FIELD' ? 'lg:col-span-7' : 'lg:col-span-3'}`}>
                            <label className="block font-bold text-[10px] text-slate-500 mb-1">Remarks</label>
                            <input
                              type="text"
                              value={item.remarks}
                              onChange={(e) => handleUpdateAssignItem(item.id, { remarks: e.target.value })}
                              placeholder="e.g. Installed at POP rack 2 / rented to customer..."
                              className="w-full rounded-xl border px-2.5 py-1.5 h-9 text-[11px] bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>

                        {/* WTY-5: the customer promise travels with a rental/issued line. */}
                        {item.usedAtType === 'CUSTOMER' && (
                          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/60 px-2.5 py-2 dark:border-indigo-900 dark:bg-indigo-950/30">
                            <label className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-indigo-700 dark:text-indigo-300 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={item.sellerWarrantyCovered !== false}
                                onChange={(e) => {
                                  const covered = e.target.checked;
                                  handleUpdateAssignItem(item.id, {
                                    sellerWarrantyCovered: covered,
                                    sellerWarrantyEndDateAD: covered
                                      ? item.sellerWarrantyEndDateAD || warrantyEndFor(todaySellerStart(), 12)
                                      : '',
                                    sellerWarrantyTouched: !covered,
                                  });
                                }}
                                className="h-3.5 w-3.5 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
                              />
                              Sellers warranty covered
                            </label>
                            {item.sellerWarrantyCovered !== false ? (
                              <>
                                <label className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                                  Expires
                                </label>
                                <input
                                  type="date"
                                  value={item.sellerWarrantyEndDateAD || ''}
                                  onChange={(e) =>
                                    handleUpdateAssignItem(item.id, {
                                      sellerWarrantyEndDateAD: e.target.value,
                                      sellerWarrantyTouched: true,
                                    })
                                  }
                                  className="rounded-lg border px-2 py-1 text-[11px] font-mono font-bold border-indigo-200 bg-white text-indigo-900 dark:border-indigo-800 dark:bg-slate-900 dark:text-indigo-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                                />
                              </>
                            ) : (
                              <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                No warranty given
                              </span>
                            )}
                            <span className="w-full text-[10px] text-slate-500 dark:text-slate-400">
                              {item.sellerWarrantyCovered !== false
                                ? 'Told to the customer at issue; prefilled from the product’s seller term.'
                                : 'The customer-device register will show “No warranty” for this unit.'}
                            </span>
                          </div>
                        )}

                        {/* Serial identity verification (serialized PRODUCT lines only) */}
                        {item.kind === 'PRODUCT' && item.isSerialized && (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-0.5">
                            <div className="sm:col-span-2">
                              <label className="block font-bold text-[10px] text-slate-500 mb-1">
                                Device Serial (SN) * <span className="font-normal normal-case">— PON &amp; MAC fill from the register</span>
                              </label>
                              <DeviceSerialInput
                                value={{ deviceSerial: item.deviceSerial, ponSerial: item.ponSerial, macAddress: item.macAddress }}
                                onChange={(next) => handleUpdateAssignItem(item.id, {
                                  deviceSerial: next.deviceSerial,
                                  ponSerial: next.ponSerial || '',
                                  macAddress: next.macAddress || '',
                                })}
                                register={serialRegister}
                                branchId={assignBranchId}
                                productId={item.productId}
                                productName={item.productName}
                              />
                            </div>
                            <div className="flex items-end">
                              <button type="button" onClick={() => setIsBarcodeScannerOpen(true)} className="w-full px-3 py-1.5 h-9 rounded-xl border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 font-bold hover:bg-indigo-100 dark:hover:bg-indigo-900/40 cursor-pointer flex items-center justify-center gap-1.5">
                                <Barcode className="h-3.5 w-3.5" />
                                <span>Scan Serial</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={handleResetAssignForm}
                className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-bold hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer flex items-center gap-1.5 transition-all"
              >
                <RotateCcw className="h-4 w-4" />
                <span>Reset / Cancel Form</span>
              </button>

              <button
                type="submit"
                className="flex-1 py-3 rounded-xl font-bold text-xs text-white bg-indigo-600 hover:bg-indigo-500 shadow-md transition-all cursor-pointer flex items-center justify-center gap-2"
              >
                <Wrench className="h-4 w-4" />
                <span>Record {assignItems.length > 1 ? `${assignItems.length}-Item ` : ''}Asset Deployment & Register Asset(s)</span>
              </button>
            </div>
          </form>
        </FormCard>
      )}
    </>
  );
};
