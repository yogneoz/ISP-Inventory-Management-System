import React, { useEffect, useMemo, useState } from 'react';
import { Category, InventoryStock, Product, ProductGroup, UnitOfMeasure, User } from '../../types';
import { isOperationAllowed } from '../../utils/permissions';
import { exportToCSV } from '../../utils/exportUtils';
import { indexOnHandByProduct } from '../../utils/stockIndex';
import { formatNPR } from '../../utils/nprFormat';
import { getDefaultTaxRate } from '../../utils/taxConfig';
import { warrantyTermError } from '../../../../shared/warrantyTerm';
import {
  activeProductGroups,
  behaviorOf,
  getProductGroups,
  productGroupBadgeClass,
  productGroupBadgeIcon,
  setProductGroups,
} from '../../utils/productGroupBehavior';
import { PageHeader } from '../../components/common/PageHeader';
import { useDialog } from '../../components/common/DialogProvider';
import { useActivationKey } from '../../components/common/KeepMounted';
import { ModalPanel } from '../../components/common/ModalPanel';
import { api } from '../../services/api';
import {
  getProductPriceHistory,
  type ProductPriceHistoryEntry,
} from '../../services/api/inventory';
import {
  Package,
  Plus,
  Search,
  Edit2,
  Trash2,
  Filter,
  X,
  Barcode,
  Layers,
  CheckCircle2,
  Printer,
  TrendingDown,
  Wrench,
  Download,
  FileSpreadsheet,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  History,
} from 'lucide-react';
import { useBootstrapData } from '../../contexts/AppProviders';

const CODE39_MAP: Record<string, string> = {
  '0': '10100110110', '1': '11010010101', '2': '10110010101', '3': '11011001010', '4': '10100110101',
  '5': '11010011010', '6': '10110011010', '7': '10100101101', '8': '11010010110', '9': '10110010110',
  'A': '11010100101', 'B': '10110100101', 'C': '11011010010', 'D': '10101100101', 'E': '11010110010',
  'F': '10110110010', 'G': '10100101101', 'H': '11010010101', 'I': '10110010101', 'J': '10101101001',
  'K': '11010101001', 'L': '10110101001', 'M': '11011010100', 'N': '10101101001', 'O': '11010110100',
  'P': '10110110100', 'Q': '10100110101', 'R': '11010011010', 'S': '10110011010', 'T': '10101101100',
  'U': '11001010101', 'V': '10011010101', 'W': '11001101010', 'X': '10010110101', 'Y': '11001011010',
  'Z': '10011011010', '-': '10010101101', '.': '11001010110', ' ': '10011010110', '*': '10010110110',
  '$': '10010010010', '/': '10010010100', '+': '10010100100', '%': '10100100100',
};

export const Code39BarcodeSVG: React.FC<{
  code: string;
  height?: number;
  barWidth?: number;
  showText?: boolean;
}> = ({ code, height = 45, barWidth = 1.8, showText = true }) => {
  const cleanCode = (code || 'ADP001').toUpperCase().replace(/[^0-9A-Z\-.\s$/+%]/g, '') || 'ADP001';
  const fullText = `*${cleanCode}*`;

  let patternString = '';
  for (let i = 0; i < fullText.length; i++) {
    const char = fullText[i];
    patternString += (CODE39_MAP[char] || CODE39_MAP['*']) + '0';
  }

  const svgWidth = Math.max(120, patternString.length * barWidth);

  return (
    <div className="inline-flex flex-col items-center select-none">
      <svg
        width={svgWidth}
        height={height}
        viewBox={`0 0 ${svgWidth} ${height}`}
        className="bg-white p-1 rounded border border-slate-200"
        shapeRendering="crispEdges"
      >
        {patternString.split('').map((bit, idx) =>
          bit === '1' ? (
            <rect
              key={idx}
              x={idx * barWidth}
              y={0}
              width={barWidth}
              height={height}
              fill="#000000"
            />
          ) : null
        )}
      </svg>
      {showText && (
        <span className="font-mono font-extrabold text-[11px] tracking-widest text-slate-900 mt-1">
          {cleanCode}
        </span>
      )}
    </div>
  );
};

interface ProductManagementProps {
  currentUser?: User | null;
  selectedBranchId?: string;
  onCreateProduct: (prod: Omit<Product, 'id'>) => Promise<void>;
  onUpdateProduct: (id: string, prod: Partial<Product>) => Promise<void>;
  onDeleteProduct: (id: string) => Promise<void>;
  searchQuery: string;
  mode?: 'product-master' | 'all-stock';
}

export const ProductManagement: React.FC<ProductManagementProps> = ({
  currentUser,
  selectedBranchId = 'ALL',
  onCreateProduct,
  onUpdateProduct,
  onDeleteProduct,
  searchQuery,
  mode = 'product-master',
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { stock } = useBootstrapData();
  const { alert: alertDialog } = useDialog();
  const [filterCategory, setFilterCategory] = useState<string>('ALL');
  const [filterProductGroup, setFilterProductGroup] = useState<string>('ALL');
  const [localSearch, setLocalSearch] = useState<string>('');
  const [showZeroStock, setShowZeroStock] = useState<boolean>(mode === 'product-master');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);

  // Barcode Printing State
  const [printingProduct, setPrintingProduct] = useState<Product | null>(null);
  const [historyProduct, setHistoryProduct] = useState<Product | null>(null);
  const [priceHistory, setPriceHistory] = useState<ProductPriceHistoryEntry[]>([]);
  const [priceHistoryLoading, setPriceHistoryLoading] = useState(false);
  const [priceHistoryError, setPriceHistoryError] = useState('');
  const [labelCopies, setLabelCopies] = useState<number>(1);
  const [showPriceOnLabel, setShowPriceOnLabel] = useState<boolean>(true);
  const [showConsumablesBanner, setShowConsumablesBanner] = useState<boolean>(true);

  // Bulk Barcode Printing State (A4 Paper Size PDF)
  const [isBulkBarcodeModalOpen, setIsBulkBarcodeModalOpen] = useState<boolean>(false);
  const [bulkScope, setBulkScope] = useState<'FILTERED' | 'ALL' | 'IN_STOCK'>('FILTERED');
  const [bulkQtyMode, setBulkQtyMode] = useState<'ONE_PER_SKU' | 'STOCK_QTY' | 'CUSTOM'>('ONE_PER_SKU');
  const [bulkCustomCopies, setBulkCustomCopies] = useState<number>(1);
  const [bulkColumns, setBulkColumns] = useState<number>(3);
  const [bulkShowPrice, setBulkShowPrice] = useState<boolean>(true);
  const [bulkShowCategory, setBulkShowCategory] = useState<boolean>(true);

  // Product form state (creates/edits each row on the server)
  const [sku, setSku] = useState<string>('');
  const [barcode, setBarcode] = useState<string>('');
  const [name, setName] = useState<string>('');
  const [category, setCategory] = useState<string>('');
  // Product group NAME from product_groups master data — behaviour is resolved
  // from the group, never from a hard-coded literal.
  const [productGroup, setProductGroup] = useState<string>('');
  const [unit, setUnit] = useState<Product['unit']>('Pcs');
  const [costPrice, setCostPrice] = useState<number>(0);
  const [sellingPrice, setSellingPrice] = useState<number>(0);
  const [taxRate, setTaxRate] = useState<number>(() => getDefaultTaxRate());
  const [taxCategory, setTaxCategory] = useState<'TELECOM_SERVICE' | 'STANDARD_VAT' | 'EXEMPT'>('STANDARD_VAT');
  const [minReorderLevel, setMinReorderLevel] = useState<number>(10);
  const [requiresSerialTracking, setRequiresSerialTracking] = useState<boolean>(true);
  const [description, setDescription] = useState<string>('');
  const [depreciationMethod, setDepreciationMethod] = useState<'STRAIGHT_LINE' | 'DECLINING_BALANCE' | 'WRITTEN_DOWN_VALUE'>('STRAIGHT_LINE');
  const [depreciationRate, setDepreciationRate] = useState<number>(15);
  const [usefulLifeYears, setUsefulLifeYears] = useState<number>(5);
  const [salvageValuePercent, setSalvageValuePercent] = useState<number>(10);
  // WTY-1 defaults: used to prefill a new coverage only. 0 = no warranty.
  const [vendorWarrantyMonths, setVendorWarrantyMonths] = useState<number>(12);
  const [sellerWarrantyMonths, setSellerWarrantyMonths] = useState<number>(12);
  const [warrantyError, setWarrantyError] = useState<string>('');
  // A save the API refused (duplicate item code, a permission the role
  // lacks) keeps the form open with the reason beside the fields.
  const [saveError, setSaveError] = useState<string>('');

  // Server-driven catalog and category options (never bootstrap slices)
  const [catalog, setCatalog] = useState<Product[]>([]);
  const [masterCategories, setMasterCategories] = useState<Category[]>([]);
  // Options for the form's two master-data selects, loaded with the catalog.
  const [groupOptions, setGroupOptions] = useState<ProductGroup[]>([]);
  const [unitOptions, setUnitOptions] = useState<UnitOfMeasure[]>([]);
  const [catalogLoadError, setCatalogLoadError] = useState('');
  // Bumped after this screen's own create/edit/delete and by Retry. The list is
  // server-owned, so a save must re-read it instead of leaving the new row out
  // until the next branch switch.
  const [catalogVersion, setCatalogVersion] = useState(0);

  // Keep-mounted tabs are never remounted: refetch when this tab becomes
  // visible again. `mode` is the App tab key for both mounts ('all-stock',
  // 'product-master'), so each instance tracks its own activation.
  const activationKey = useActivationKey(mode);

  // Categories fetched from the database table: never fall back to a
  // client-computed list of every product's category (which also leaked
  // missing categories as hard-coded strings into the component).
  const [categoryOptions, setCategoryOptions] = useState<string[]>(['ALL']);
  const [categories, setCategories] = useState<string[]>(['ALL']);
  // The category FILTER list carries the 'ALL' sentinel; the product form must
  // never offer it as a real category (a product saved with category 'ALL' was
  // invisible to every category filter, and the server invented 'General').
  const availableCategories = categories.filter((cat) => Boolean(cat) && cat !== 'ALL');

  // Master-data options for the form. Falls back to the built-in groups until
  // the fetch lands, so the select is never empty on a first paint.
  const allGroups = groupOptions.length > 0 ? groupOptions : getProductGroups();
  const activeGroups = allGroups.filter((group) => group.active);
  const behaviorShortLabel = (value: ReturnType<typeof behaviorOf>): string =>
    value === 'STOCK_ITEM' ? 'sellable' : value === 'CONSUMABLE' ? 'consumable' : 'depreciating asset';

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const [cat = [], prod = [], groups = [], uoms = []] = await Promise.all([
          api.getCategories(),
          api.getProducts({
            branchId: selectedBranchId !== 'ALL' ? selectedBranchId : undefined,
          }),
          api.getProductGroups(),
          api.getUoms(),
        ]);

        if (!cancelled) {
          setCatalog(Array.isArray(prod) ? prod : (prod as { data?: Product[] }).data || []);
          setMasterCategories(cat || []);
          setGroupOptions(Array.isArray(groups) ? groups : []);
          // Keep the app-wide name → behaviour lookup fresh: a group created or
          // renamed on the management screen lands here on the next load too.
          setProductGroups(groups);
          setUnitOptions(Array.isArray(uoms) ? uoms : []);
          setCatalogLoadError('');
        }
      } catch (err: any) {
        // Keep the last loaded rows; the banner says they may be stale.
        if (!cancelled) setCatalogLoadError(err?.message || 'Could not load the product catalog.');
      }
    };

    load();
    return () => {
      cancelled = true;
    };
  }, [selectedBranchId, catalogVersion, activationKey]);

  // Derived from the categories the catalog fetch above already loaded — this
  // effect cannot fail on its own, so it carries no error flag (DF-11). The
  // fetch failure is reported once, through catalogLoadError.
  useEffect(() => {
    const cats = masterCategories.map((c) => c.name).filter(Boolean);
    setCategoryOptions(['ALL', ...Array.from(new Set(cats))].sort());
    setCategories(['ALL', ...cats].sort());
  }, [masterCategories]);

  const effectiveSearch = localSearch || searchQuery;

  // Total stock on hand per product, indexed once per stock or branch change
  // (finding 1). This used to be `stock.filter(...)` per product inside the
  // catalog filter below, so every render scanned the whole stock array once per
  // product — O(products × stock). The index is one O(stock) pass and every row,
  // total, bulk-label count and CSV cell reads it in O(1).
  //
  // The SUM is deliberate: the old code added every row of a matching product
  // together (all branches, or the one selected), where `stockOnHandAt` answers
  // a single (product, branch) pair.
  const onHandByProduct = useMemo(
    () => indexOnHandByProduct(stock || [], selectedBranchId === 'ALL' ? undefined : selectedBranchId),
    [stock, selectedBranchId]
  );
  const getProductStockQty = (prodId: string) => onHandByProduct.get(prodId) ?? 0;

  const filteredProducts = catalog.filter((p) => {
    const matchesCat = filterCategory === 'ALL' || p.category === filterCategory;
    const matchesGroup = filterProductGroup === 'ALL' || (p.productGroup || '') === filterProductGroup;
    const matchesSearch =
      !effectiveSearch ||
      (p?.name || '').toLowerCase().includes((effectiveSearch || '').toLowerCase()) ||
      (p?.sku || '').toLowerCase().includes((effectiveSearch || '').toLowerCase()) ||
      (p?.barcode || '').toLowerCase().includes((effectiveSearch || '').toLowerCase());

    const totalQty = getProductStockQty(p.id);
    const matchesStockFilter = showZeroStock || totalQty > 0;

    return matchesCat && matchesGroup && matchesSearch && matchesStockFilter;
  });

  const handleExportStockCSV = () => {
    const isAllStock = mode === 'all-stock';
    const reportTitle = isAllStock
      ? 'All Available Stock Inventory Matrix'
      : 'Product Master Catalog Directory';
    const filename = isAllStock ? 'All_Available_Stock_Matrix' : 'Product_Master_Catalog';

    const columns = [
      { key: 'sku', label: 'Item Code' },
      { key: 'barcode', label: 'Barcode' },
      { key: 'name', label: 'Product Name' },
      { key: 'productGroup', label: 'Product Group', formatter: (val: string) => val || '—' },
      { key: 'category', label: 'Category' },
      {
        key: 'trackingType',
        label: 'Tracking Mode',
        formatter: (_: any, row: Product) => (row.requiresSerialTracking !== false ? 'Serial / MAC / PON' : 'Quantity Only'),
      },
      { key: 'stockQty', label: 'Available Stock', formatter: (_: any, row: Product) => getProductStockQty(row.id) },
      { key: 'unit', label: 'Unit (UoM)' },
      { key: 'costPrice', label: 'Cost Price (NPR)', formatter: (val: number) => val || 0 },
      { key: 'sellingPrice', label: 'Selling Price (NPR)', formatter: (val: number) => val || 0 },
      { key: 'taxRate', label: 'VAT Rate (%)', formatter: (val: number) => `${val || 0}%` },
      {
        key: 'costValuation',
        label: 'Cost Valuation (NPR)',
        formatter: (_: any, row: Product) => getProductStockQty(row.id) * (row.costPrice || 0),
      },
      {
        key: 'sellingValuation',
        label: 'Selling Valuation (NPR)',
        formatter: (_: any, row: Product) => getProductStockQty(row.id) * (row.sellingPrice || 0),
      },
      { key: 'minReorderLevel', label: 'Reorder Level' },
      { key: 'description', label: 'Description', formatter: (val: string) => val || '-' },
    ];

    exportToCSV({
      filename,
      reportTitle,
      branchName: selectedBranchId && selectedBranchId !== 'ALL' ? `Branch ID: ${selectedBranchId}` : 'All Branches (Consolidated)',
      generatedBy: currentUser?.name ? `${currentUser.name} (${currentUser.role})` : currentUser?.email || 'System User',
      data: filteredProducts,
      columns,
    });
  };

  const canEditProduct = isOperationAllowed('prod-edit', currentUser?.role);

  const openCreateModal = () => {
    if (!canEditProduct) {
      alertDialog('Permission Denied: Only Super Admin and Inventory Manager can create new products.');
      return;
    }
    setEditingProduct(null);
    setSku('');
    setBarcode('');
    setName('');
    setCategory('');
    setProductGroup(activeProductGroups()[0]?.name || '');
    setUnit(unitOptions[0]?.symbol || 'Pcs');
    setCostPrice(1000);
    setSellingPrice(1300);
    setTaxRate(getDefaultTaxRate());
    setMinReorderLevel(10);
    setRequiresSerialTracking(true);
    setDescription('');
    setDepreciationMethod('STRAIGHT_LINE');
    setDepreciationRate(15);
    setUsefulLifeYears(5);
    setSalvageValuePercent(10);
    setVendorWarrantyMonths(12);
    setSellerWarrantyMonths(12);
    setWarrantyError('');
    setSaveError('');
    setIsModalOpen(true);
  };

  const openPriceHistory = (p: Product) => {
    setHistoryProduct(p);
    setPriceHistory([]);
    setPriceHistoryError('');
    setPriceHistoryLoading(true);
    void getProductPriceHistory(p.id)
      .then((rows) => setPriceHistory(rows))
      .catch((err: any) => setPriceHistoryError(err?.message || 'Failed to load the price history.'))
      .finally(() => setPriceHistoryLoading(false));
  };

  const openEditModal = (p: Product) => {
    if (!canEditProduct) {
      alertDialog('Permission Denied: Only Super Admin and Inventory Manager can edit product master records.');
      return;
    }
    setEditingProduct(p);
    setSku(p.sku);
    setBarcode(p.barcode || '');
    setName(p.name);
    setCategory(p.category || '');
    setProductGroup(p.productGroup || activeProductGroups()[0]?.name || '');
    setUnit(p.unit);
    setCostPrice(p.costPrice);
    setSellingPrice(p.sellingPrice);
    setTaxRate(p.taxRate);
    setTaxCategory(p.taxCategory || 'STANDARD_VAT');
    setMinReorderLevel(p.minReorderLevel);
    setRequiresSerialTracking(p.requiresSerialTracking !== false);
    setDescription(p.description || '');
    setDepreciationMethod(p.depreciationMethod || 'STRAIGHT_LINE');
    setDepreciationRate(p.depreciationRate ?? 15);
    setUsefulLifeYears(p.usefulLifeYears ?? 5);
    setSalvageValuePercent(p.salvageValuePercent ?? 10);
    setVendorWarrantyMonths(p.vendorWarrantyMonths ?? 12);
    setSellerWarrantyMonths(p.sellerWarrantyMonths ?? 12);
    setWarrantyError('');
    setSaveError('');
    setIsModalOpen(true);
  };

  const openPrintBarcodeModal = (p: Product) => {
    setPrintingProduct(p);
    setLabelCopies(1);
    setShowPriceOnLabel(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    // Same rule as the API: a term is whole months in 0..120. Reject before the
    // request so the operator sees which block is wrong, and so an invalid
    // value can never reach (or silently fall back to 12 in) the database.
    const vendorTermError = warrantyTermError(vendorWarrantyMonths);
    const sellerTermError = warrantyTermError(sellerWarrantyMonths);
    if (vendorTermError || sellerTermError) {
      setWarrantyError(
        vendorTermError
          ? `Suppliers warranty: ${vendorTermError}`
          : `Sellers warranty: ${sellerTermError}`
      );
      return;
    }
    setWarrantyError('');

    const payload: Partial<Product> = {
      sku,
      barcode: barcode.trim() || null,
      name,
      category,
      productGroup,
      unit,
      costPrice: Number(costPrice),
      sellingPrice: Number(sellingPrice),
      taxRate: Number(taxRate),
      taxCategory,
      minReorderLevel: Number(minReorderLevel),
      requiresSerialTracking,
      trackingType: (requiresSerialTracking ? 'SERIAL_MAC_PON' : 'QUANTITY_ONLY') as 'SERIAL_MAC_PON' | 'QUANTITY_ONLY',
      description,
      vendorWarrantyMonths: Number(vendorWarrantyMonths),
      sellerWarrantyMonths: Number(sellerWarrantyMonths),
      ...(behaviorOf(productGroup) === 'FIXED_ASSET'
        ? {
            depreciationMethod,
            depreciationRate: Number(depreciationRate),
            usefulLifeYears: Number(usefulLifeYears),
            salvageValuePercent: Number(salvageValuePercent),
          }
        : {
            depreciationMethod: undefined,
            depreciationRate: undefined,
            usefulLifeYears: undefined,
            salvageValuePercent: undefined,
          }),
    };

    // A refused save is not an unhandled rejection: the operator keeps the
    // form and the reason (the API has also toasted it), rather than a modal
    // that silently refuses to close.
    setSaveError('');
    try {
      if (editingProduct) {
        await onUpdateProduct(editingProduct.id, payload);
      } else {
        await onCreateProduct(payload as Omit<Product, 'id'>);
      }
    } catch (err: any) {
      setSaveError(err?.message || 'The product could not be saved.');
      return;
    }
    // Re-read this tab's catalog so the saved row (or its edit) is visible
    // immediately, without waiting for a branch switch or tab re-activation.
    setCatalogVersion((version) => version + 1);
    setIsModalOpen(false);
  };

  const handleDeleteProduct = async (product: Product) => {
    try {
      await onDeleteProduct(product.id);
      setCatalogVersion((version) => version + 1);
    } catch (err: any) {
      alertDialog(`Delete Failed: ${err?.message || 'Could not delete the product.'}`);
    }
  };

  const getBulkLabelsList = () => {
    let sourceProducts = filteredProducts;
    if (bulkScope === 'ALL') {
      sourceProducts = catalog;
    } else if (bulkScope === 'IN_STOCK') {
      sourceProducts = catalog.filter((p) => getProductStockQty(p.id) > 0);
    }

    const labels: Array<{ product: Product; copyIdx: number }> = [];
    for (const prod of sourceProducts) {
      let count = 1;
      if (bulkQtyMode === 'STOCK_QTY') {
        count = Math.max(1, getProductStockQty(prod.id));
      } else if (bulkQtyMode === 'CUSTOM') {
        count = Math.max(1, Math.min(50, bulkCustomCopies));
      }
      for (let c = 0; c < count; c++) {
        labels.push({ product: prod, copyIdx: c });
      }
    }
    return labels;
  };

  const bulkLabels = getBulkLabelsList();

  return (
    <div className="space-y-4">
      <style>{`
        @media print {
          @page {
            size: A4 portrait;
            margin: 0;
          }
          body * {
            visibility: hidden !important;
          }
          #barcode-print-area, #barcode-print-area *,
          #bulk-barcode-a4-area, #bulk-barcode-a4-area * {
            visibility: visible !important;
          }
          #barcode-print-area, #bulk-barcode-a4-area {
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 100% !important;
            background: white !important;
            color: black !important;
          }
          .barcode-card-item {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
        }
      `}</style>
      {/* Header bar */}
      <PageHeader
        title={mode === 'product-master' ? 'Product Master Page' : 'All Available Stock Inventory'}
        description={
          mode === 'product-master'
            ? 'Product item specification: Item Code, Barcode, Fixed Asset Depreciation settings, Category, UoM, Pricing, VAT %, and Reorder levels.'
            : 'Live multi-branch inventory stock overview: on-hand balances, warehouse locations, and zero-stock filters.'
        }
        icon={<Package className="h-5 w-5 text-indigo-500 dark:text-indigo-400" />}
        actions={
          <>
            <button
              type="button"
              onClick={handleExportStockCSV}
              className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/80 border border-emerald-300 dark:border-emerald-700/60 cursor-pointer shadow-xs transition-all"
              title="Export full stock matrix with uniform BS date YYYY-MM-DD"
            >
              <Download className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <FileSpreadsheet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <span>Export Stock CSV (BS Date)</span>
            </button>

            <button
              type="button"
              onClick={() => setIsBulkBarcodeModalOpen(true)}
              className="flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 cursor-pointer shadow-xs transition-all"
              title="Print All Item Barcodes formatted in A4 Sheet PDF Grid (Code 39 format)"
            >
              <Printer className="h-4 w-4 text-indigo-500 dark:text-indigo-400" />
              <Barcode className="h-4 w-4 text-emerald-500 dark:text-emerald-400" />
              <span>Print All Barcodes (A4 PDF)</span>
            </button>

            {(() => {
              const canEditProd = isOperationAllowed('prod-edit', currentUser?.role);
              if (!canEditProd) return null;

              return (
                <button
                  title="Create a new product item"
                  onClick={openCreateModal}
                  className="flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 cursor-pointer shadow-md transition-all"
                >
                  <Plus className="h-4 w-4" />
                  <span>Add New Product Item</span>
                </button>
              );
            })()}
          </>
        }
      />

      {/* Consumable Products vs Fixed Assets Guidance & Advisory Banner */}
      {showConsumablesBanner && (
        <div className={`p-3.5 rounded-2xl border transition-all bg-amber-50/90 border-amber-200 text-amber-900 dark:bg-amber-950/20 dark:border-amber-800/40 dark:text-amber-200`}>
          <div className="flex items-start justify-between gap-3">
            <div className="flex gap-2.5">
              <div className="p-2 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 shrink-0">
                <Wrench className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                    Consumables Management Guide (Splitters, Protection Sleeves, Couplers, Fast Connectors)
                  </h3>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-200 dark:bg-amber-900 text-amber-900 dark:text-amber-100">
                    Operational Standard
                  </span>
                </div>
                <p className="text-xs mt-1 leading-relaxed opacity-90">
                  <strong>Are Splitters, Protection Sleeves, Couplers Fixed Assets? NO.</strong> Small field materials are high-turnover <strong>Consumable Items</strong>. Treating a 10-rupee sleeve or 200-rupee coupler as a Fixed Asset creates unnecessary asset registers and depreciation overhead.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-2.5 text-[11px]">
                  <div className={`p-2 rounded-lg border bg-white/80 border-amber-200/80 dark:bg-slate-900/80 dark:border-slate-800`}>
                    <span className="font-bold text-amber-600 dark:text-amber-400">🛠️ Consumable Item</span>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">Splitters, Sleeves, Couplers, Patch Cords, Fast Connectors. Tracked by <strong>Quantity Only</strong>, issued to field technicians/jobs as direct operational expense.</p>
                  </div>
                  <div className={`p-2 rounded-lg border bg-white/80 border-amber-200/80 dark:bg-slate-900/80 dark:border-slate-800`}>
                    <span className="font-bold text-sky-600 dark:text-sky-400">📦 Product Item</span>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">ONUs, Dual-Band Routers, CPEs, Equipment for resale or customer installation. Tracked by <strong>Serial/MAC/PON</strong>.</p>
                  </div>
                  <div className={`p-2 rounded-lg border bg-white/80 border-amber-200/80 dark:bg-slate-900/80 dark:border-slate-800`}>
                    <span className="font-bold text-purple-600 dark:text-purple-400">🏢 Fixed Asset</span>
                    <p className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">OLT Mainframes, Splicer Machines, Servers, Generators, Vehicles. Capitalized, tagged (`AST-XXX`), and depreciated over useful life.</p>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowConsumablesBanner(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 cursor-pointer transition-colors"
                title="Dismiss guide"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Filter and Search controls */}
      <div className={`flex-none flex flex-col md:flex-row items-center justify-between gap-2 p-2 rounded-xl border shadow-2xs bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
        <div className="relative w-full md:w-80 lg:w-96 shrink-0">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={localSearch}
            onChange={(e) => setLocalSearch(e.target.value)}
            placeholder="Scan Barcode or Search Product Code (ADP001) / Name:"
            className={`w-full rounded-lg border pl-8 pr-2.5 py-1 text-xs focus:outline-none focus:border-indigo-500 bg-slate-50 border-slate-200 text-slate-800 placeholder-slate-400 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200 dark:placeholder-slate-500`}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
          <button
            type="button"
            onClick={() => setShowZeroStock(!showZeroStock)}
            className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold border transition-all cursor-pointer ${showZeroStock
              ? 'bg-amber-50 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-600/40 hover:bg-amber-100'
              : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-600/40 hover:bg-emerald-100'
              }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>
              {showZeroStock ? 'All Stock List' : 'Available Stock (>0)'}
            </span>
            {!showZeroStock && (filteredProducts.length === 0 ? catalog.length : 0) > 0 && (
              <span className="rounded-full bg-emerald-200 dark:bg-emerald-900/90 text-emerald-800 dark:text-emerald-200 px-1.5 py-0.2 text-[10px] font-bold">
                {catalog.filter((p) => getProductStockQty(p.id) === 0).length} Zero-Qty Hidden
              </span>
            )}
          </button>

          <Filter className="h-3.5 w-3.5 text-slate-400 ml-1" />
          <span className={`text-[11px] font-semibold text-slate-500 dark:text-slate-400`}>Group:</span>
          <select
            value={filterProductGroup}
            onChange={(e) => setFilterProductGroup(e.target.value)}
            className={`rounded-lg border px-2 py-1 text-xs font-medium focus:outline-none focus:border-indigo-500 cursor-pointer bg-slate-50 border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200`}
          >
            <option value="ALL" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">All Groups</option>
            {allGroups.map((group) => (
              <option key={group.id} value={group.name} className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">
                {group.name} ({behaviorShortLabel(group.behavior)})
              </option>
            ))}
          </select>

          <span className={`text-[11px] font-semibold text-slate-500 dark:text-slate-400`}>Category:</span>
          <select
            value={filterCategory}
            onChange={(e) => setFilterCategory(e.target.value)}
            className={`rounded-lg border px-2 py-1 text-xs font-medium focus:outline-none focus:border-indigo-500 cursor-pointer bg-slate-50 border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200`}
          >
            {categoryOptions.map((cat) => (
              <option key={cat} value={cat} className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">
                {cat}
              </option>
            ))}
          </select>
        </div>
      </div>

      {catalogLoadError && (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2.5 text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="text-xs font-bold">Could not load the product catalog</p>
              <p className="text-[11px] leading-5">
                {catalogLoadError}
                {catalog.length > 0 ? ' Showing the last loaded catalog — it may be out of date.' : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setCatalogVersion((version) => version + 1)}
            className="flex items-center gap-1.5 rounded-lg border border-rose-300 px-2.5 py-1 text-[11px] font-bold hover:bg-rose-100 dark:border-rose-500/40 dark:hover:bg-rose-900/40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      )}

      {/* Products Table */}
      <div className={`flex flex-col rounded-xl border shadow-md overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
        <div className="bg-white dark:bg-[#0f1218] overflow-auto relative">
          <table className="w-full text-left text-xs border-collapse">
            <thead className={`sticky top-0 z-20 font-bold text-[10px] tracking-wider border-b shadow-2xs bg-slate-100 text-slate-700 border-slate-200 dark:bg-[#12161f] dark:text-slate-400 dark:border-slate-800`}>
              <tr>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Product Code / Barcode</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Product Details</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Product Group</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Depreciation (Fixed Asset)</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Category</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">Tracking Mode</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">Available Stock</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit">Unit</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-right">Cost Price (NPR)</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-right">Selling Price (NPR)</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">VAT Rate</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-right">Min Reorder</th>
                <th className="px-2.5 py-1.5 sticky top-0 bg-inherit text-center">Actions</th>
              </tr>
            </thead>
            <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
              {filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={13} className="p-6 text-center text-slate-500 text-xs">
                    {catalogLoadError
                      ? 'The product catalog could not be loaded — use Retry above.'
                      : 'No matching available stock items found. Toggle "Available Stock (>0)" to view all stock items including zero-stock products.'}
                  </td>
                </tr>
              ) : (
                filteredProducts.map((p) => {
                  const qtyOnHand = getProductStockQty(p.id);
                  const grp = p.productGroup || activeGroups[0]?.name || 'Unassigned';
                  const grpBehavior = behaviorOf(p.productGroup);
                  return (
                    <tr key={p.id} className={`transition-colors hover:bg-slate-200 dark:hover:bg-slate-800/40`}>
                      <td className="px-2.5 py-1.5">
                        <div className="font-mono font-bold text-indigo-600 dark:text-indigo-400 flex items-center gap-1">
                          <span>{p.sku}</span>
                        </div>
                        <div className="text-[10px] text-slate-500 font-mono flex items-center gap-1 mt-0.5">
                          <Barcode className="h-3 w-3 text-slate-400" />
                          <span>{p.barcode || '—'}</span>
                        </div>
                      </td>
                      <td className="px-2.5 py-1.5">
                        <div className={`font-bold text-xs text-slate-900 dark:text-white`}>{p.name}</div>
                        {p.description && (
                          <div className={`text-[10px] line-clamp-1 text-slate-500 dark:text-slate-400`}>{p.description}</div>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${productGroupBadgeClass(grpBehavior)}`}>
                          {productGroupBadgeIcon(grpBehavior)} {grp}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5">
                        {grpBehavior === 'FIXED_ASSET' ? (
                          <div className="flex flex-col text-[10px]">
                            <span className="font-bold text-purple-700 dark:text-purple-300">
                              {p.depreciationMethod === 'WRITTEN_DOWN_VALUE'
                                ? 'WDV'
                                : p.depreciationMethod === 'DECLINING_BALANCE'
                                  ? 'Declining'
                                  : 'SLM'}{' '}
                              @ {p.depreciationRate ?? 15}%/yr
                            </span>
                            <span className="text-slate-500 text-[10px]">
                              {p.usefulLifeYears ?? 5} yrs life • {p.salvageValuePercent ?? 10}% salvage
                            </span>
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-400 italic">—</span>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5">
                        <span className={`rounded-md px-2 py-0.5 text-[10px] font-medium border bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-800`}>
                          {p.category}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        {p.requiresSerialTracking !== false ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 dark:bg-indigo-950/80 px-2 py-0.5 text-[10px] font-bold text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                            <Barcode className="h-3 w-3" />
                            Serial/MAC/PON
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800/80 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                            <Layers className="h-3 w-3" />
                            Qty Only (Bulk)
                          </span>
                        )}
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.2 text-[10px] font-mono font-extrabold border ${qtyOnHand > p.minReorderLevel
                            ? 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-500/30'
                            : qtyOnHand > 0
                              ? 'bg-amber-50 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-500/30'
                              : 'bg-rose-50 dark:bg-rose-950/80 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-500/30'
                            }`}
                        >
                          {qtyOnHand} {p.unit}
                        </span>
                      </td>
                      <td className={`px-2.5 py-1.5 font-medium text-slate-600 dark:text-slate-400`}>{p.unit}</td>
                      <td className={`px-2.5 py-1.5 text-right font-mono font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap`}>
                        {formatNPR(p.costPrice)}
                      </td>
                      <td className={`px-2.5 py-1.5 text-right font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap`}>
                        {formatNPR(p.sellingPrice)}
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <span className="rounded bg-emerald-50 dark:bg-emerald-950/60 px-1.5 py-0.2 text-[10px] font-bold text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-500/20">
                          {p.taxRate}%
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-semibold text-rose-600 dark:text-rose-400">
                        {p.minReorderLevel} {p.unit}
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <div className="flex items-center justify-center gap-1">
                          <button
                            onClick={() => openPrintBarcodeModal(p)}
                            title="Print Barcode Label for Product Code"
                            className="p-1.5 text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 rounded transition-colors cursor-pointer"
                          >
                            <Printer className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => openPriceHistory(p)}
                            title="Price history"
                            className="p-1.5 text-slate-400 hover:text-sky-600 dark:hover:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/30 rounded transition-colors cursor-pointer"
                          >
                            <History className="h-3.5 w-3.5" />
                          </button>
                          {canEditProduct && (
                            <>
                              <button
                                onClick={() => openEditModal(p)}
                                title="Edit Product Specification"
                                className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition-colors cursor-pointer"
                              >
                                <Edit2 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => { void handleDeleteProduct(p); }}
                                title="Delete Product"
                                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded transition-colors cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Print Barcode Modal */}
      {printingProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs overflow-y-auto">
          <ModalPanel
            label="Print Product Code Barcode Label"
            onClose={() => setPrintingProduct(null)}
            className={`w-full max-w-lg rounded-2xl shadow-2xl border overflow-hidden my-8 bg-white border-slate-200 text-slate-800 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-200`}
          >
            <div id="barcode-print-area">
              <div className={`p-4 border-b flex items-center justify-between border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 print:hidden`}>
                <div className="flex items-center gap-2">
                  <Printer className={`h-5 w-5 text-indigo-500 dark:text-indigo-400`} />
                  <h3 className="font-bold text-sm">Print Product Code Barcode Label</h3>
                </div>
                <button
                  onClick={() => setPrintingProduct(null)}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-lg cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div className="text-xs space-y-1 print:hidden">
                  <div className="font-bold text-sm text-indigo-600 dark:text-indigo-400">
                    Item Code: {printingProduct.sku}
                  </div>
                  <div className="font-semibold text-slate-800 dark:text-slate-200">
                    {printingProduct.name}
                  </div>
                  <div className="text-slate-500 text-[11px]">
                    Category: {printingProduct.category} | Group: {printingProduct.productGroup || '—'}
                  </div>
                </div>

                {/* Print Controls */}
                <div className="grid grid-cols-2 gap-3 p-3 rounded-xl border bg-slate-50 dark:bg-slate-900/50 border-slate-200 dark:border-slate-800 print:hidden">
                  <div>
                    <label className="block text-[11px] font-semibold mb-1 opacity-80">
                      Label Copies
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={labelCopies}
                      onChange={(e) => setLabelCopies(Math.max(1, Math.min(100, Number(e.target.value))))}
                      className={`w-full rounded-lg border px-2.5 py-1.5 text-xs font-mono focus:outline-none border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                    />
                  </div>
                  <div className="flex items-center pt-5">
                    <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showPriceOnLabel}
                        onChange={(e) => setShowPriceOnLabel(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-indigo-500"
                      />
                      Include Price on Label
                    </label>
                  </div>
                </div>

                {/* Printable Labels Container */}
                <div className="border rounded-xl p-4 bg-slate-100 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 flex flex-wrap gap-4 justify-center max-h-80 overflow-y-auto">
                  {Array.from({ length: labelCopies }).map((_, i) => (
                    <div
                      key={i}
                      className="w-56 p-3 bg-white text-slate-900 rounded-lg border border-slate-300 shadow-sm flex flex-col items-center text-center print:break-inside-avoid print:shadow-none print:border-black"
                    >
                      <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 line-clamp-1 w-full">
                        {printingProduct.category}
                      </div>
                      <div className="text-xs font-bold text-slate-900 line-clamp-1 w-full my-0.5">
                        {printingProduct.name}
                      </div>

                      <div className="my-1.5">
                        <Code39BarcodeSVG
                          code={printingProduct.sku || printingProduct.barcode || ''}
                          height={45}
                          barWidth={1.8}
                          showText={true}
                        />
                      </div>

                      {showPriceOnLabel && (
                        <div className="text-xs font-mono font-extrabold text-slate-900 mt-0.5">
                          {formatNPR(printingProduct.sellingPrice)}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className={`p-4 border-t flex items-center justify-between border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 print:hidden`}>
                <button
                  type="button"
                  onClick={() => setPrintingProduct(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border cursor-pointer border-slate-300 hover:bg-slate-200 dark:border-slate-700 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs shadow-md transition-all cursor-pointer"
                >
                  <Printer className="h-4 w-4" />
                  <span>Print Barcode Label{labelCopies > 1 ? 's' : ''}</span>
                </button>
              </div>
            </div>
          </ModalPanel>
        </div>
      )}

      {historyProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
          <ModalPanel
            label={`Price history — ${historyProduct.name}`}
            onClose={() => setHistoryProduct(null)}
            className="w-full max-w-2xl rounded-2xl shadow-2xl border overflow-hidden my-8 bg-white border-slate-200 text-slate-700 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-300"
          >
            <div className="flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50">
              <div>
                <h3 className="font-bold text-sm text-slate-900 dark:text-white">Price history</h3>
                <p className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  {historyProduct.sku} · {historyProduct.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryProduct(null)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="bg-white dark:bg-[#0f1218] max-h-[60vh] overflow-y-auto p-4">
              {priceHistoryLoading ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">Loading price history…</p>
              ) : priceHistoryError ? (
                <p className="text-xs text-rose-600 dark:text-rose-400">{priceHistoryError}</p>
              ) : priceHistory.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No price change has been recorded for this product yet.
                </p>
              ) : (
                <table className="w-full text-xs">
                  <thead className="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="px-2 py-1.5 text-left">Changed at</th>
                      <th className="px-2 py-1.5 text-left">Field</th>
                      <th className="px-2 py-1.5 text-right">From</th>
                      <th className="px-2 py-1.5 text-right">To</th>
                      <th className="px-2 py-1.5 text-left">By</th>
                    </tr>
                  </thead>
                  <tbody>
                    {priceHistory.map((entry) => (
                      <tr key={entry.id} className="border-t border-slate-100 dark:border-slate-800">
                        <td className="px-2 py-1.5 font-mono">{entry.changedAt.slice(0, 19).replace('T', ' ')}</td>
                        <td className="px-2 py-1.5">
                          {entry.field === 'COST_PRICE' ? 'Cost price' : 'Selling price'}
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono">{formatNPR(entry.oldValue)}</td>
                        <td className="px-2 py-1.5 text-right font-mono">{formatNPR(entry.newValue)}</td>
                        <td className="px-2 py-1.5">{entry.changedBy || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </ModalPanel>
        </div>
      )}

      {/* Product Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
          <ModalPanel
            label={editingProduct ? 'Edit Product Item' : 'Create New Product Item'}
            onClose={() => setIsModalOpen(false)}
            className={`w-full max-w-lg rounded-2xl shadow-2xl border overflow-hidden my-8 bg-white border-slate-200 text-slate-700 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-300`}
          >
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50`}>
              <h3 className={`font-bold text-sm text-slate-900 dark:text-white`}>
                {editingProduct ? 'Edit Product Item' : 'Create New Product Item'}
              </h3>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold opacity-80 mb-1">
                    Item Code
                  </label>
                  <input
                    type="text"
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                    placeholder="Blank = next code, e.g. CPE-000123"
                    title="Leave blank to assign the next item code for this product group. Every change is audited."
                    className="w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  />
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Optional on create, editable later; changes are audited.
                  </p>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold opacity-80 mb-1">
                    Barcode (optional)
                  </label>
                  <input
                    type="text"
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    placeholder="e.g. 890102938104"
                    title="Optional vendor barcode. The scanner matches this or the item code."
                    className="w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  />
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Never copied from the item code.
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold mb-1 opacity-80">
                  Product Name
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. 0 DB ADAPTAR-FA or Dell Latitude Laptop"
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Product Group
                  </label>
                  <select
                    required
                    value={productGroup}
                    onChange={(e) => {
                      const val = e.target.value;
                      setProductGroup(val);
                      // Conveniences key off behaviour, not the group's name, so
                      // a custom group gets the same defaults.
                      const behavior = behaviorOf(val);
                      if (behavior === 'FIXED_ASSET') {
                        setMinReorderLevel(0);
                      } else if (behavior === 'CONSUMABLE') {
                        setMinReorderLevel(20);
                        setRequiresSerialTracking(false);
                      }
                    }}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  >
                    {!productGroup ? <option value="" disabled>Select a product group…</option> : null}
                    {activeGroups.map((group) => (
                      <option key={group.id} value={group.name}>
                        {group.name} ({behaviorShortLabel(group.behavior)})
                      </option>
                    ))}
                    {productGroup && !activeGroups.some((group) => group.name === productGroup) ? (
                      <option value={productGroup}>{productGroup} (retired)</option>
                    ) : null}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Category
                  </label>
                  <select
                    required
                    value={category}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCategory(val);
                      if ((val || '').toLowerCase().includes('asset') || (val || '').toLowerCase().includes('fixed')) {
                        setMinReorderLevel(0);
                      }
                    }}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer border-slate-300 bg-slate-50 dark:border-slate-700 dark:bg-slate-900 ${category ? 'text-slate-900 dark:text-slate-200' : 'text-slate-400 dark:text-slate-500'}`}
                  >
                    <option value="" disabled>Select a category…</option>
                    {availableCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                    {category && !availableCategories.includes(category) ? (
                      <option value={category}>{category} (not in category list)</option>
                    ) : null}
                  </select>
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Categories are managed under Category Management.
                  </p>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Unit
                  </label>
                  <select
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  >
                    {/* Units are master data (UoM Management), never a hard-coded
                        list — a unit added there is offered here immediately. */}
                    {unitOptions.length === 0 ? <option value={unit}>{unit}</option> : null}
                    {unitOptions.map((uom) => (
                      <option key={uom.id} value={uom.symbol}>
                        {uom.symbol} ({uom.name})
                      </option>
                    ))}
                    {unit && !unitOptions.some((uom) => uom.symbol === unit) ? (
                      <option value={unit}>{unit} (not in UoM list)</option>
                    ) : null}
                  </select>
                </div>
              </div>

              {/* Fixed Asset Depreciation Configuration Block */}
              {behaviorOf(productGroup) === 'FIXED_ASSET' && (
                <div className={`p-3 rounded-xl border space-y-2.5 bg-purple-50/70 border-purple-200 dark:bg-purple-950/20 dark:border-purple-800/40`}>
                  <div className="flex items-center gap-1.5 text-purple-700 dark:text-purple-300 text-xs font-bold">
                    <TrendingDown className="h-4 w-4" />
                    <span>Fixed Asset Depreciation Settings</span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Depreciation Method
                      </label>
                      <select
                        value={depreciationMethod}
                        onChange={(e) => setDepreciationMethod(e.target.value as any)}
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-purple-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                      >
                        <option value="STRAIGHT_LINE">Straight Line Method (SLM)</option>
                        <option value="DECLINING_BALANCE">Declining Balance Method</option>
                        <option value="WRITTEN_DOWN_VALUE">Written Down Value (WDV)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Annual Depreciation Rate (%)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={depreciationRate}
                        onChange={(e) => setDepreciationRate(Number(e.target.value))}
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-purple-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Useful Life (Years)
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={usefulLifeYears}
                        onChange={(e) => setUsefulLifeYears(Number(e.target.value))}
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-purple-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Salvage Value (%)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={salvageValuePercent}
                        onChange={(e) => setSalvageValuePercent(Number(e.target.value))}
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-purple-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* WTY-1 warranty defaults: prefill only, never retroactive. */}
              <div className={`p-3 rounded-xl border space-y-2.5 bg-sky-50/70 border-sky-200 dark:bg-sky-950/20 dark:border-sky-800/40`}>
                <div className="flex items-center gap-1.5 text-sky-700 dark:text-sky-300 text-xs font-bold">
                  <ShieldCheck className="h-4 w-4" />
                  <span>Warranty Defaults</span>
                </div>
                <p className="text-[10px] leading-relaxed text-sky-800/80 dark:text-sky-300/80">
                  Used only to prefill the expiry when this product is purchased, sold or issued. Existing coverage keeps its own dates. 0 = no warranty.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold mb-1 opacity-80">Suppliers warranty (months)</label>
                    <input
                      type="number"
                      aria-label="Suppliers warranty months"
                      min={0}
                      max={120}
                      step={1}
                      value={vendorWarrantyMonths}
                      onChange={(e) => { setVendorWarrantyMonths(Number(e.target.value)); setWarrantyError(''); }}
                      onInvalid={(e) => {
                        e.preventDefault();
                        setWarrantyError(`Suppliers warranty: ${warrantyTermError(Number(e.currentTarget.value)) || 'enter a whole number of months.'}`);
                      }}
                      className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-sky-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold mb-1 opacity-80">Sellers warranty (months)</label>
                    <input
                      type="number"
                      aria-label="Sellers warranty months"
                      min={0}
                      max={120}
                      step={1}
                      value={sellerWarrantyMonths}
                      onChange={(e) => { setSellerWarrantyMonths(Number(e.target.value)); setWarrantyError(''); }}
                      onInvalid={(e) => {
                        e.preventDefault();
                        setWarrantyError(`Sellers warranty: ${warrantyTermError(Number(e.currentTarget.value)) || 'enter a whole number of months.'}`);
                      }}
                      className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-sky-500 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                    />
                  </div>
                </div>
                {warrantyError && (
                  <p role="alert" className="text-[10px] font-semibold text-red-600 dark:text-red-400">
                    {warrantyError}
                  </p>
                )}
              </div>

              {/* Pricing & Tax Block */}
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Cost Price (NPR)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={costPrice}
                    onChange={(e) => setCostPrice(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Selling Price (NPR)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={sellingPrice}
                    onChange={(e) => setSellingPrice(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    VAT Rate (%)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={taxRate}
                    onChange={(e) => setTaxRate(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  />
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Company default: {getDefaultTaxRate()}% (Company Profile). Enter 0 for a VAT-exempt item.
                  </p>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Tax category
                  </label>
                  <select
                    value={taxCategory}
                    onChange={(e) => setTaxCategory(e.target.value as typeof taxCategory)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  >
                    <option value="TELECOM_SERVICE">Telecom service — 10% TSC + VAT</option>
                    <option value="STANDARD_VAT">Standard VAT — VAT only</option>
                    <option value="EXEMPT">Exempt — no tax</option>
                  </select>
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    TSC applies to end-user telecom service only. Purchases stay VAT-only.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Min Reorder Level
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={minReorderLevel}
                    onChange={(e) => setMinReorderLevel(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold mb-1 opacity-80">
                    Requires Serial Tracking
                  </label>
                  <select
                    value={requiresSerialTracking ? 'true' : 'false'}
                    onChange={(e) => setRequiresSerialTracking(e.target.value === 'true')}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                  >
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    Serial/MAC/PON units are tracked individually; quantity-only units are not.
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold mb-1 opacity-80">
                  Description
                </label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500 border-slate-300 bg-slate-50 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200`}
                />
              </div>

              {saveError && (
                <div
                  role="alert"
                  className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-[11px] font-semibold text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300"
                >
                  {saveError}
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={false}
                  className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-md transition-all cursor-pointer disabled:opacity-50"
                >
                  {editingProduct ? 'Update Product' : 'Create Product'}
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
      {/* Bulk A4 Barcode Printing Modal */}
      {isBulkBarcodeModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs overflow-y-auto">
          <ModalPanel
            label="Print Item Barcodes (A4 Sheet PDF Format — Code 39)"
            onClose={() => setIsBulkBarcodeModalOpen(false)}
            className={`w-full max-w-5xl rounded-2xl shadow-2xl border overflow-hidden my-6 bg-white border-slate-200 text-slate-800 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-200`}
          >
            <div id="bulk-barcode-a4-area">
              {/* Modal Header */}
              <div className={`p-4 border-b flex items-center justify-between border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 print:hidden`}>
                <div className="flex items-center gap-2">
                  <Printer className={`h-5 w-5 text-indigo-500 dark:text-indigo-400`} />
                  <Barcode className={`h-5 w-5 text-emerald-500 dark:text-emerald-400`} />
                  <h3 className="font-bold text-sm">
                    Print Item Barcodes (A4 Sheet PDF Format — Code 39)
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setIsBulkBarcodeModalOpen(false)}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-lg cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                {/* Configuration controls */}
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3 p-3.5 rounded-xl border bg-slate-50 dark:bg-slate-900/60 border-slate-200 dark:border-slate-800 text-xs print:hidden">
                  <div>
                    <label className="block font-bold mb-1 opacity-80">1. Product Scope</label>
                    <select
                      value={bulkScope}
                      onChange={(e) => setBulkScope(e.target.value as any)}
                      className={`w-full rounded-lg border px-2.5 py-1.5 font-semibold focus:outline-none bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-200`}
                    >
                      <option value="FILTERED">Current Filtered List ({filteredProducts.length} items)</option>
                      <option value="ALL">Entire Product Catalog ({catalog.length} items)</option>
                      <option value="IN_STOCK">Available Stock (&gt;0 Qty Only)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold mb-1 opacity-80">2. Copies per Item</label>
                    <select
                      value={bulkQtyMode}
                      onChange={(e) => setBulkQtyMode(e.target.value as any)}
                      className={`w-full rounded-lg border px-2.5 py-1.5 font-semibold focus:outline-none bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-200`}
                    >
                      <option value="ONE_PER_SKU">1 Label per Item Code (Catalog Sheet)</option>
                      <option value="STOCK_QTY">Match Inventory Stock Qty</option>
                      <option value="CUSTOM">Custom Copies per Item Code</option>
                    </select>
                    {bulkQtyMode === 'CUSTOM' && (
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={bulkCustomCopies}
                        onChange={(e) => setBulkCustomCopies(Math.max(1, Math.min(50, Number(e.target.value))))}
                        className={`w-full mt-1 rounded-lg border px-2 py-1 font-mono text-xs bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-white`}
                      />
                    )}
                  </div>

                  <div>
                    <label className="block font-bold mb-1 opacity-80">3. A4 Grid Density</label>
                    <select
                      value={bulkColumns}
                      onChange={(e) => setBulkColumns(Number(e.target.value))}
                      className={`w-full rounded-lg border px-2.5 py-1.5 font-semibold focus:outline-none bg-white border-slate-300 text-slate-900 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-200`}
                    >
                      <option value={3}>3 Columns (24 Labels / Page) — Standard</option>
                      <option value={4}>4 Columns (40 Labels / Page) — Compact</option>
                    </select>
                  </div>

                  <div className="flex flex-col justify-center space-y-1.5 pt-1">
                    <label className="flex items-center gap-2 font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={bulkShowPrice}
                        onChange={(e) => setBulkShowPrice(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-indigo-500"
                      />
                      <span>Show Selling Price (NPR)</span>
                    </label>
                    <label className="flex items-center gap-2 font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={bulkShowCategory}
                        onChange={(e) => setBulkShowCategory(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-indigo-500"
                      />
                      <span>Show Category / Group</span>
                    </label>
                  </div>
                </div>

                {/* Summary Banner */}
                <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 text-xs text-indigo-900 dark:text-indigo-200 font-semibold print:hidden">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    <span>
                      Total Barcode Labels: <strong>{bulkLabels.length} labels</strong>
                    </span>
                  </div>
                  <span className="text-[11px] opacity-80">
                    A4 Portrait Page Layout (Code 39 Format) • Fits ~{Math.ceil(bulkLabels.length / (bulkColumns * 8))} Page(s)
                  </span>
                </div>

                {/* Printable A4 Sheet Preview Area */}
                <div className="max-h-[60vh] overflow-y-auto p-4 bg-slate-200 dark:bg-slate-950/80 rounded-xl border border-slate-300 dark:border-slate-800">
                  {bulkLabels.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      No matching products found for the selected scope.
                    </div>
                  ) : (
                    <div
                      className={`w-full bg-white text-slate-900 p-4 shadow-xl border border-slate-300 rounded-sm grid gap-3 ${
                        bulkColumns === 4 ? 'grid-cols-4' : 'grid-cols-3'
                      }`}
                    >
                      {bulkLabels.map((lbl, idx) => (
                        <div
                          key={`${lbl.product.id}-${lbl.copyIdx}-${idx}`}
                          className="barcode-card-item p-2.5 bg-white text-slate-900 border border-slate-300 rounded flex flex-col items-center text-center justify-between min-h-[110px] select-none print:shadow-none print:border-black"
                        >
                          {bulkShowCategory && (
                            <div className="w-full text-[10px] font-extrabold uppercase tracking-wider text-slate-500 truncate">
                              {lbl.product.category} • {lbl.product.productGroup || '—'}
                            </div>
                          )}

                          <div className="w-full text-[11px] font-bold text-slate-900 line-clamp-1 my-0.5">
                            {lbl.product.name}
                          </div>

                          {/* Code 39 Barcode Vector SVG */}
                          <div className="my-1 flex justify-center w-full">
                            <Code39BarcodeSVG
                              code={lbl.product.sku || lbl.product.barcode || ''}
                              height={bulkColumns === 4 ? 36 : 42}
                              barWidth={bulkColumns === 4 ? 1.5 : 1.7}
                              showText={true}
                            />
                          </div>

                          <div className="w-full flex items-center justify-between text-[10px] font-mono text-slate-700 pt-0.5 border-t border-slate-200 mt-0.5">
                            <span className="font-bold text-indigo-700">{lbl.product.sku}</span>
                            {bulkShowPrice && (
                              <span className="font-extrabold text-slate-900">
                                {formatNPR(lbl.product.sellingPrice)}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Modal Footer */}
              <div className={`p-4 border-t flex items-center justify-between border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 print:hidden`}>
                <button
                  type="button"
                  onClick={() => setIsBulkBarcodeModalOpen(false)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border cursor-pointer border-slate-300 hover:bg-slate-200 dark:border-slate-700 dark:hover:bg-slate-800`}
                >
                  Cancel
                </button>

                <div className="flex items-center gap-3">
                  <span className="text-[11px] text-slate-400">
                    Destination: Default PDF Printer / Save as PDF
                  </span>
                  <button
                    type="button"
                    disabled={bulkLabels.length === 0}
                    onClick={() => window.print()}
                    className="flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold text-xs shadow-md transition-all cursor-pointer"
                  >
                    <Printer className="h-4 w-4" />
                    <span>Print A4 Sheet / Save as PDF ({bulkLabels.length} Labels)</span>
                  </button>
                </div>
              </div>
            </div>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
