/**
 * Saved-tab screen preloader.
 *
 * `React.lazy` starts the screen's chunk when the route first renders, which
 * means a reload paints the workspace's "Loading module..." fallback while the
 * chunk downloads. The boot splash is already on screen at that point, so the
 * app can start the saved tab's import BEFORE mounting React and let the splash
 * cover the download. The fallback then has nothing left to wait for.
 *
 * Keep this map in step with the lazy declarations in routes/lazyScreens.ts: it
 * is the same module path, just imported earlier. Eager screens (Dashboard)
 * need no entry because they are already in the startup graph.
 * tests/screenPreload.test.ts cross-checks the tabs.
 */
// One source for the saved-tab key: the routing hook reads it through here too.
export { ACTIVE_TAB_STORAGE_KEY } from './utils/tabStorage';

export type ScreenModuleLoader = () => Promise<unknown>;

// Tabs sharing one lazy screen share one loader, so the path is written once.
const loadPurchaseInvoices = () => import('./features/procurement/PurchaseInvoices');
const loadSalesInvoices = () => import('./features/sales/SalesInvoices');
const loadReturnsRegister = () => import('./features/sales/ReturnsRegister');
const loadShipments = () => import('./features/procurement/Shipments');
// Finding 7: these four screens left the startup graph, so their tabs join the
// preload map exactly like every other lazy screen.
const loadProductManagement = () => import('./features/inventory/ProductManagement');
const loadStockOperations = () => import('./features/inventory/StockOperations');
const loadPurchaseOrders = () => import('./features/procurement/PurchaseOrders');

export const SCREEN_PRELOADERS: Readonly<Record<string, ScreenModuleLoader>> = {
  'company-overview': () => import('./features/dashboard/CompanyOverview'),
  'all-stock': loadProductManagement,
  'product-master': loadProductManagement,
  'create-po': loadPurchaseOrders,
  'po-list': loadPurchaseOrders,
  'company-setup': () => import('./features/settings/CompanySetupManagement'),
  'create-transfer': loadStockOperations,
  'receive-branch-transfer': loadStockOperations,
  pullout: loadStockOperations,
  damage: loadStockOperations,
  'pullout-report': loadStockOperations,
  'damage-report': loadStockOperations,
  'assign-asset': loadStockOperations,
  'consumable-issue': loadStockOperations,
  'consumables-register': loadStockOperations,
  'device-exchange': loadStockOperations,
  approvals: () => import('./features/settings/ApprovalWorkflowCenter'),
  'opening-stock': () => import('./features/finance/OpeningStockManager'),
  'category-management': () => import('./features/inventory/CategoryManagement'),
  'product-group-management': () => import('./features/inventory/ProductGroupManagement'),
  'uom-management': () => import('./features/inventory/UomManagement'),
  'import-stock': () => import('./features/inventory/ImportStock'),
  'export-stock': () => import('./features/inventory/ExportStock'),
  'branch-stock': () => import('./features/inventory/BranchStockTracking'),
  'reorder-stock': () => import('./features/inventory/ReorderStockTracking'),
  'damaged-stock': () => import('./features/inventory/DamagedStockTracking'),
  'stock-valuation': () => import('./features/inventory/StockValuation'),
  'stock-ledger': () => import('./features/inventory/StockMovementLedger'),
  'physical-stock-audit': () => import('./features/inventory/PhysicalStockAudit'),
  'fixed-assets': () => import('./features/finance/FixedAssetRegister'),
  employees: () => import('./features/hr/EmployeeDirectory'),
  'hr-self-service': () => import('./features/hr/EmployeeSelfService'),
  'hr-self-stock': () => import('./features/hr/MyStock'),
  'hr-self-payslips': () => import('./features/hr/EmployeePayslips'),
  'hr-self-leave': () => import('./features/hr/EmployeeLeave'),
  'hr-self-attendance': () => import('./features/hr/EmployeeAttendance'),
  'hr-self-documents': () => import('./features/hr/EmployeeDocuments'),
  'hr-attendance': () => import('./features/hr/AttendanceLeave'),
  'hr-payroll': () => import('./features/hr/Payroll'),
  'hr-reports': () => import('./features/hr/HrReports'),
  'hr-recruitment': () => import('./features/hr/Recruitment'),
  'hr-performance': () => import('./features/hr/Performance'),
  'hr-lifecycle': () => import('./features/hr/Lifecycle'),
  'hr-expense-claims': () => import('./features/hr/ExpenseClaims'),
  'hr-org-masters': () => import('./features/hr/OrgMasters'),
  'org-chart': () => import('./features/hr/OrgChart'),
  customers: () => import('./features/sales/CustomerMasterDirectory'),
  'sales-agents-areas': () => import('./features/sales/SalesAgentsAreasManagement'),
  'customer-devices': () => import('./features/sales/CustomersManagement'),
  'complete-serial-inventory': () => import('./features/inventory/SerialLogRegister'),
  locations: () => import('./features/settings/LocationsManagement'),
  users: () => import('./features/settings/UsersManagement'),
  permissions: () => import('./features/settings/PermissionManagement'),
  'user-permissions': () => import('./features/settings/UserPermissions'),
  'api-keys': () => import('./features/settings/ApiKeys'),
  'integration-partners': () => import('./features/settings/IntegrationPartners'),
  'import-customers': () => import('./features/sales/ImportCustomers'),
  'create-purchase': loadPurchaseInvoices,
  'purchase-list': loadPurchaseInvoices,
  'create-sale': loadSalesInvoices,
  'sales-list': loadSalesInvoices,
  'purchase-returns': loadReturnsRegister,
  'create-purchase-return': loadReturnsRegister,
  'sales-returns': loadReturnsRegister,
  'create-sales-return': loadReturnsRegister,
  'create-shipment': loadShipments,
  'shipment-list': loadShipments,
  'receive-shipment': () => import('./features/procurement/ReceiveInboundWarehouse'),
  suppliers: () => import('./features/procurement/SuppliersManagement'),
  branches: () => import('./features/settings/BranchesManagement'),
  'login-locks': () => import('./features/settings/LoginLocks'),
  'asset-deployments': () => import('./features/inventory/AssetDeployments'),
  'equipment-custody': () => import('./features/inventory/EquipmentCustody'),
  'supplier-warranty': () => import('./features/inventory/SupplierWarrantyRegister'),
  'seller-warranty': () => import('./features/inventory/SellerWarrantyRegister'),
  'clear-demo-data': () => import('./components/common/ClearDemoDataView'),
  accounting: () => import('./features/finance/TrialBalanceRegister'),
  'accounting-bs-summary': () => import('./features/finance/BsLedgerSummaryRegister'),
  'accounting-profit-loss': () => import('./features/finance/ProfitAndLossRegister'),
  'accounting-branch-consolidated': () => import('./features/finance/BranchConsolidatedRegister'),
  'accounting-balance-sheet': () => import('./features/finance/BalanceSheetRegister'),
  'accounting-cash-flow': () => import('./features/finance/CashFlowRegister'),
  'accounting-cash-book': () => import('./features/finance/CashBookRegister'),
  'recurring-close': () => import('./features/finance/RecurringCloseRegister'),
  'accounting-aging': () => import('./features/finance/AgingRegister'),
  'day-book': () => import('./features/finance/DayBookRegister'),
  'cheque-register': () => import('./features/finance/ChequeRegister'),
  'party-reconciliation': () => import('./features/finance/PartyReconciliationRegister'),
  'sales-analysis': () => import('./features/finance/InvoiceAnalysisRegister'),
  'purchase-analysis': () => import('./features/finance/InvoiceAnalysisRegister'),
  'product-analysis': () => import('./features/finance/ProductAnalysisRegister'),
  'journal-entry': () => import('./features/finance/VoucherEntries'),
  'cash-bank-entry': () => import('./features/finance/VoucherEntries'),
  'finance-payroll-postings': () => import('./features/finance/PayrollPostingsRegister'),
  'accounting-chart': () => import('./features/finance/ChartOfAccountsRegister'),
  'posting-rules': () => import('./features/finance/PostingRulesRegister'),
  subledgers: () => import('./features/finance/SubledgersManagement'),
  lenders: () => import('./features/finance/LendersManagement'),
  'bill-terms': () => import('./features/finance/BillTermsManagement'),
  'cost-centers': () => import('./features/finance/CostCentersManagement'),
  'narration-templates': () => import('./features/finance/NarrationTemplatesManagement'),
  'cash-position': () => import('./features/finance/DailyCashClose'),
  'financial-statements': () => import('./features/finance/FinanceDashboard'),
  'vendor-ledger': () => import('./features/finance/VendorLedger'),
  'customer-ledger': () => import('./features/finance/CustomerLedger'),
  'employee-ledger': () => import('./features/finance/EmployeeLedger'),
  'vendor-opening-balances': () => import('./features/finance/VendorOpeningBalances'),
  'vat-register': () => import('./features/finance/VatRegister'),
  'vat-return': () => import('./features/finance/VatReturn'),
  'depreciation-register': () => import('./features/finance/DepreciationRegister'),
  audit: () => import('./features/finance/AuditTrailReports'),
  'data-recalculation': () => import('./features/settings/DataRecalculationMaintenance'),
  'fiscal-year-closing': () => import('./features/finance/FiscalYearClosingWizard'),
  'bs-calendar': () => import('./features/finance/BsCalendarUtility'),
  'fiscal-year-management': () => import('./features/finance/DocumentNumbering'),
  'nepali-fiscal': () => import('./features/finance/NepaliFiscalManagement'),
  'help-documentation': () => import('./components/common/HelpDocumentation'),
  // Dev-only screen; the tab is hidden in production, and importing the chunk
  // there would ship a screen no user can open.
  ...(import.meta.env?.DEV
    ? { 'dev-statcard': () => import('./features/dev/StatCardShowcase') }
    : {}),
  'field-work-orders': () => import('./features/sales/FieldWorkOrders'),
};

/** Start the saved tab's chunk. Unknown/eager tabs resolve to undefined. */
export function preloadScreenModule(
  tab: string | null | undefined
): Promise<unknown> | undefined {
  if (!tab) return undefined;
  return SCREEN_PRELOADERS[tab]?.();
}
