export interface CompanyProfile {
  id?: string;
  name: string;
  legalName?: string;
  tagline?: string;
  address: string;
  city?: string;
  country?: string;
  postalCode?: string;
  phone?: string;
  email?: string;
  website?: string;
  panVatNumber?: string;
  registrationNumber?: string;
  logoUrl?: string;
  logoPreset?: string;
  /** Display symbol, e.g. 'Rs.', '$', '€', '₹', '£'. */
  currencySymbol?: string;
  /** ISO 4217 currency code, e.g. 'NPR', 'USD', 'EUR', 'INR'. */
  currencyCode?: string;
  /** BCP-47 locale used for grouping/decimals, e.g. 'en-IN', 'en-US', 'de-DE'. */
  currencyLocale?: string;
  /** Whether the symbol is placed before or after the number. */
  currencyPosition?: 'before' | 'after';
  /** Decimal places used for precise money display. */
  currencyDecimals?: number;
  defaultTaxRate?: number;
  /**
   * Company-wide BS/AD switch. `false` is an international tenant: every BS
   * label, picker and export column is hidden and a dated write no longer
   * blocks on a missing `bs_day_records` row.
   */
  dualDateEnabled?: boolean;
  /** Calendar a new operator starts in while dual-date reporting is on. */
  defaultCalendar?: 'BS' | 'AD';
  /**
   * Display/export time zone. Business dates stay Asia/Kathmandu, so this never
   * moves a posted date; it is immutable once transactions exist.
   */
  businessTimeZone?: string;
  notes?: string;
}

export type UserRole =
  | 'SUPER_ADMIN'
  | 'INVENTORY_MANAGER'
  | 'BRANCH_MANAGER'
  | 'FRONT_DESK'
  | 'ACCOUNTANT'
  | 'HEAD_OFFICE_ADMIN'
  | 'HR_SELF_SERVICE'
  | 'HR_MANAGER'
  | 'HR_OFFICER'
  | 'PROCUREMENT_OFFICER'
  | 'FIELD_TECHNICIAN'
  | 'AUDITOR';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  password?: string;
  branchId?: string;
  allowedBranchIds?: string[];
  avatarUrl?: string;
  /** Employee record linked to this login. Missing for a system account. */
  employeeId?: string | null;
  employeeCode?: string | null;
  canSwitchUser?: boolean;
  /** Account status. Anything other than 'active' ends the session server-side. */
  status?: string;
  /**
   * A login created from the employee record starts on a one-time password.
   * While this is set the server allows only reading and changing the account.
   */
  mustChangePassword?: boolean;
  // Session root marker (set only when this profile is an impersonated child
  // of another account via profile switching). Lets a switched session switch
  // back to the account that originally signed in.
  rootId?: string;
  rootEmail?: string;
  rootCanSwitchUser?: boolean;
  rootRole?: string;
}

export interface Supplier {
  id: string;
  supplierCode?: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  panVatNumber: string;
  /** Default credit terms for vendor bills; null means no default. */
  billTermsId?: string | null;
  rating: number;
}

/** Reusable credit policy: due_days is counted from the invoice date. */
export interface BillTerm {
  id: string;
  code: string;
  name: string;
  dueDays: number;
  discountDays?: number | null;
  discountPercent?: number | null;
  active: boolean;
  isDemo?: boolean;
}

/** Geographic/sales territory, separate from branch and ledger. */
export interface Area {
  id: string;
  code: string;
  name: string;
  parentId?: string | null;
  parentName?: string | null;
  branchId?: string | null;
  branchName?: string | null;
  active: boolean;
  isDemo?: boolean;
}

/** Sales agent responsible for a territory/customer. */
export interface SalesAgent {
  id: string;
  code: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  areaId?: string | null;
  areaName?: string | null;
  commissionRate: number;
  active: boolean;
  isDemo?: boolean;
}

/** Analytical posting dimension, separate from branch and ledger account. */
export interface CostCenter {
  id: string;
  code: string;
  name: string;
  parentId?: string | null;
  parentName?: string | null;
  /** Null means the centre can be used by every branch. */
  branchId?: string | null;
  branchName?: string | null;
  active: boolean;
  isDemo?: boolean;
}

import type { NarrationTransactionType } from '../../../shared/narrationTemplate';
export type { NarrationTransactionType };

/** Quick-pick narration text; the journal stores the text, never this id. */
export interface NarrationTemplate {
  id: string;
  code: string;
  text: string;
  transactionType: NarrationTransactionType;
  active: boolean;
  isDemo?: boolean;
  /** When the template last applied to a posted document. */
  lastUsedAt?: string | null;
  /** Reference of that document or journal source. */
  lastUsedRef?: string | null;
}

export interface Branch {
  id: string;
  code: string;
  name: string;
  location: string;
  phone: string;
  isHeadquarters: boolean;
  active: boolean;
  allowProcurement?: boolean;
  allowWarehouseTransfer?: boolean;
  /** ACC-5 default cost centre used when an employee has no own default. */
  defaultCostCenterId?: string | null;
  isWarehouse?: boolean;
}

export interface Product {
  id: string;
  sku: string;
  /** Optional vendor barcode. Never derived from `sku`; NULL when absent. */
  barcode?: string | null;
  name: string;
  category: string;
  /** The product group NAME (see ProductGroup). Free-form since groups became
   *  master data; behaviour, not this string, drives sales/asset rules. */
  productGroup?: string;
  unit: 'Pcs' | 'Box' | 'Kg' | 'Set' | 'Mtr' | 'Roll' | 'Pair' | string;
  costPrice: number;
  sellingPrice: number;
  taxRate: number; // e.g., 13 for 13% VAT
  /** Nepal ISP tax applicability: telecom service (TSC + VAT), standard goods, exempt. */
  taxCategory?: 'TELECOM_SERVICE' | 'STANDARD_VAT' | 'EXEMPT';
  minReorderLevel: number;
  requiresSerialTracking?: boolean;
  trackingType?: 'SERIAL_MAC_PON' | 'QUANTITY_ONLY';
  description?: string;
  status?: 'ACTIVE' | 'INACTIVE' | 'DISCONTINUED';
  imageUrl?: string;

  // Depreciation Settings (for groups whose behaviour is FIXED_ASSET)
  depreciationMethod?: 'STRAIGHT_LINE' | 'DECLINING_BALANCE' | 'WRITTEN_DOWN_VALUE';
  depreciationRate?: number; // Annual percentage e.g. 15 for 15%
  usefulLifeYears?: number; // Useful life in years e.g. 5
  salvageValuePercent?: number; // Salvage value % e.g. 10

  // WTY-1 warranty defaults. Used only to prefill a new coverage; 0 = no
  // warranty. Existing coverage snapshots its own term and exact expiry.
  vendorWarrantyMonths?: number;
  sellerWarrantyMonths?: number;
}

export interface Category {
  id: string;
  name: string;
  code: string;
  description?: string;
  isSpecialTracked?: boolean;
  productCount?: number;
}

/**
 * Fixed behaviour a product group maps to. The three values are the business
 * rules the app implements; the group NAME is customer-editable.
 *  - STOCK_ITEM: sellable items and serialized equipment.
 *  - CONSUMABLE: quantity-only material issued to jobs/technicians.
 *  - FIXED_ASSET: capitalized equipment that depreciates.
 */
export type ProductGroupBehavior = 'STOCK_ITEM' | 'CONSUMABLE' | 'FIXED_ASSET';

export interface ProductGroup {
  id: string;
  code: string;
  name: string;
  behavior: ProductGroupBehavior;
  sortOrder: number;
  active: boolean;
  isSystem?: boolean;
  /** Live count of products currently assigned, filled by the list endpoint. */
  productCount?: number;
}

export interface UnitOfMeasure {
  id: string;
  name: string;
  symbol: string;
  type: 'Count' | 'Length' | 'Weight' | 'Volume' | 'Package';
  isBaseUnit?: boolean;
}

export interface InventoryStock {
  id: string;
  productId: string;
  branchId: string;
  quantityOnHand: number;
  damagedQty?: number;
  reservedQty: number;
  incomingQty: number;
  /** Moving weighted-average cost, mirrored from inventory_stock.average_cost. */
  averageCost?: number;
  lastUpdated: string;
  minReorderLevel?: number;
}

export type DamageReason = 'PHYSICAL_DAMAGE' | 'TRANSIT_DAMAGE' | 'STORAGE_DAMAGE' | 'EXPIRED' | 'RETURN_DAMAGE' | 'QUALITY_DEFECT' | 'OTHER';
export type DamageStatus = 'IDENTIFIED' | 'UNDER_REVIEW' | 'DISPOSED' | 'WRITTEN_OFF' | 'RETURNED_TO_SUPPLIER' | 'CANCELLED';
export type DisposalMethod = 'SCRAP_DESTRUCTION' | 'SALVAGE_E_WASTE' | 'VENDOR_RMA' | 'INSURANCE_CLAIM' | 'WRITE_OFF' | 'RETURN_TO_SUPPLIER' | 'AUCTION';

export interface DamageRecord {
  id: string;
  damageReference: string;
  productId: string;
  branchId: string;
  quantityDamaged: number;
  unitCost: number;
  totalCost: number;
  damageDateAD: string;
  damageDateBS: string;
  damageReason: DamageReason;
  status: DamageStatus;
  disposalDateAD?: string | null;
  disposalDateBS?: string | null;
  disposalMethod?: DisposalMethod | null;
  salvageValue?: number;
  glAccountCode?: string;
  writeOffLoss?: number;
  approvedBy?: string;
  notes?: string;
  fiscalYearId?: string;
  isDemo?: boolean;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type VendorPaymentMethod = 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE' | 'CARD' | 'OTHER';
export type VendorPaymentStatus = 'POSTED' | 'REVERSED' | 'VOIDED';

export interface VendorPayment {
  id: string;
  paymentNumber: string;
  supplierId: string;
  supplierName: string;
  branchId: string;
  invoiceId?: string | null;
  invoiceNumber?: string | null;
  paymentDateAD: string;
  paymentDateBS: string;
  amount: number;
  paymentMethod: VendorPaymentMethod;
  bankName?: string | null;
  bankBranch?: string | null;
  accountNumber?: string | null;
  chequeNumber?: string | null;
  chequeDateAD?: string | null;
  chequeDateBS?: string | null;
  transactionReference?: string | null;
  /** The till/bank ledger this payment actually settled through. */
  settlementAccountId?: string | null;
  settlementAccountCode?: string | null;
  settlementAccountName?: string | null;
  notes?: string | null;
  status: VendorPaymentStatus;
  reversalReason?: string | null;
  reversedBy?: string | null;
  reversedAtAD?: string | null;
  originalPaymentId?: string | null;
  fiscalYearId?: string;
  isDemo?: boolean;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Asset {
  id: string;
  tagNumber: string;
  name: string;
  category: 'IT Equipment' | 'Furniture' | 'Machinery' | 'Vehicles' | 'Fixtures' | string;
  branchId: string;
  acquisitionDateAD: string;
  acquisitionDateBS: string;
  purchaseInvoiceDateAD?: string;
  purchaseInvoiceDateBS?: string;
  capitalizationDateAD?: string;
  capitalizationDateBS?: string;
  placedInServiceDateAD?: string;
  placedInServiceDateBS?: string;
  acquisitionCost: number;
  depreciationMethod: 'STRAIGHT_LINE' | 'REDUCING_BALANCE' | 'DECLINING_BALANCE' | 'WRITTEN_DOWN_VALUE';
  depreciationRatePercent: number;
  /** Copied from the product master when the asset was capitalised from a SKU. */
  usefulLifeYears?: number | null;
  /** Copied from the product master; a percentage of the acquisition cost. */
  salvageValuePercent?: number | null;
  accumulatedDepreciation: number;
  netBookValue: number;
  status: 'ACTIVE' | 'MAINTENANCE' | 'DISPOSED' | 'IN_USE' | 'ASSIGNED_TO_CUSTOMER' | 'ASSIGNED_TO_LOCATION';
  disposalDateAD?: string;
  supplierName?: string;
  invoiceNo?: string;
  purchaseInvoiceId?: string;
  productId?: string;
  /** Serial of the IN_STOCK unit consumed from branch stock (deploy-from-stock flow). */
  deviceSerial?: string;
  // Fixed Asset Assignment fields
  /** EMPLOYEE is technician custody: the unit is carried for a visit, not yet installed. */
  assignedType?: 'CUSTOMER' | 'LOCATION' | 'EMPLOYEE';
  assignedCustomerId?: string;
  assignedCustomerName?: string;
  assignedLocationId?: string;
  assignedLocationName?: string;
  assignmentDateAD?: string;
  assignmentDateBS?: string;
  assignmentNotes?: string;
}

export interface SerialLog {
  id: string;
  deviceSerial: string;
  ponSerial?: string;
  macAddress?: string;
  productId?: string;
  productName: string;
  branchId: string;
  branchName?: string;
  customerId?: string;
  customerName?: string;
  /**
   * The POP/network site of the deployment that put the unit in service (the
   * fixed-asset deployment's location). Absent for stock that was never used.
   */
  popLocationName?: string;
  /** The remarks typed when the unit was deployed. Absent for unused stock. */
  remarks?: string;
  /** The person holding the unit (set while `status` is IN_CUSTODY). */
  holderEmployeeId?: string | null;
  holderEmployeeName?: string | null;
  status:
    | 'IN_STOCK'
    | 'IN_TRANSIT'
    | 'CUSTOMER_ASSIGNED'
    | 'POP_LOCATION_ASSIGNED'
    | 'DAMAGED'
    | 'RETURNED'
    | 'SOLD'
    | 'RETURNED_TO_VENDOR'
    | 'CONSUMED'
    | 'IN_CUSTODY'
    | 'LOST';
  sourceType:
    | 'PURCHASE'
    | 'CUSTOMER_ASSIGN'
    | 'RETURN'
    | 'DAMAGE'
    | 'SHIPMENT'
    | 'STOCK_OP'
    | 'FIXED_ASSET'
    | 'SERIAL_CORRECTION'
    | 'STATUS_CHANGE'
    | 'CUSTODY_ISSUE'
    | 'CUSTODY_RETURN'
    | 'CUSTODY_CONSUME'
    | 'CUSTODY_TRANSFER'
    | 'CUSTODY_LOSS'
    | 'WORK_ORDER';
  sourceId?: string;
  history: SerialLogEntry[];
  createdAt: string;
  updatedAt?: string;
  isDemo?: boolean;
}

export interface SerialLogEntry {
  status: string;
  sourceType: string;
  sourceId?: string;
  dateAD?: string;
  notes?: string;
  /**
   * Who performed this movement, when the register recorded it. Older entries
   * carry no actor, and the drill-down then shows no "Action By" line.
   */
  by?: string;
}

// Result of GET /api/inventory/serials/lookup — the device that already holds
// a typed serial value, used for live duplicate detection in the edit modal.
export interface SerialLookupResult {
  deviceSerial: string;
  ponSerial?: string | null;
  macAddress?: string | null;
  productId?: string | null;
  productName?: string | null;
  branchId?: string | null;
  branchName?: string | null;
  customerId?: string | null;
  customerName?: string | null;
  status?: string | null;
  source: 'SERIAL_LOG' | 'CUSTOMER_DEVICE' | 'FIXED_ASSET';
}

// One device's serial correction, as sent to the single- and dual-edit APIs.
export interface SerialEditPayload {
  oldDeviceSerial?: string;
  oldPonSerial?: string;
  oldMacAddress?: string;
  deviceSerial: string;
  ponSerial: string;
  macAddress?: string;
  branchId?: string;
}

export interface POLineItem {
  id: string;
  productId: string;
  productGroup?: Product['productGroup'];
  productName: string;
  sku: string;
  unit?: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  isTaxExempt?: boolean;
  taxRate: number;
  subtotal: number;
  taxAmount: number;
  total: number;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  supplierId?: string;
  supplierName: string;
  branchId: string;
  orderDateAD: string;
  orderDateBS: string;
  expectedDeliveryDateAD: string;
  expectedDeliveryDateBS?: string;
  status: 'DRAFT' | 'APPROVED' | 'SENT' | 'IN_PROGRESS' | 'PURCHASED' | 'RECEIVED' | 'CANCELLED';
  items: POLineItem[];
  subtotalAmount: number;
  taxAmount: number;
  totalAmount: number;
  notes?: string;
}

export interface DeviceSerialPair {
  deviceSerial: string;
  ponSerial?: string;
  macAddress?: string;
}

export interface PurchaseInvoiceItem {
  id: string;
  productId: string;
  productGroup?: Product['productGroup'];
  productName: string;
  sku: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  discount: number; // Discount amount
  isTaxExempt: boolean;
  taxRate: number; // 13 or 0
  /** Nepal telecom service charge, when the line is a TELECOM_SERVICE sale. */
  tscAmount?: number;
  taxCategory?: 'TELECOM_SERVICE' | 'STANDARD_VAT' | 'EXEMPT';
  subtotal: number;
  taxAmount: number;
  total: number;
  deviceSerials?: DeviceSerialPair[];
  /** WTY-4: the supplier warranty expiry captured with this serialised line. */
  warrantyEndDateAD?: string;
  /** WTY-5: false means the operator declared no supplier warranty for the line. */
  warrantyCovered?: boolean;
}

export interface CustomerDeviceRecord {
  id: string;
  customerId: string;
  customerName: string;
  customerCode: string;
  contactPhone: string;
  installationAddress: string;
  branchId: string;
  productName: string;
  deviceSerial: string;
  ponSerial: string;
  macAddress?: string;
  // DISCONNECTED and RETURNED are legacy read-only values: they remain in the
  // union so pre-cleanup rows still type-check when read, but no live
  // transition may write them (see LEGACY_CDR_STATUSES on the server).
  status: 'ACTIVE' | 'RENTAL' | 'DISCONNECTED' | 'ROUTER_COLLECTED' | 'IN_STOCK' | 'REFUND' | 'RETURNED' | 'EXCHANGED' | 'SOLD';
  issuedDateAD: string;
  issuedDateBS: string;
  disconnectedDateAD?: string;
  disconnectedDateBS?: string;
  warrantyMonths?: number;
  warrantyEndDateAD?: string;
  /** WTY-1: the current stored seller coverage, joined by the list read. */
  sellerWarrantyStartDateAD?: string | null;
  sellerWarrantyEndDateAD?: string | null;
  sellerWarrantyState?: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED' | null;
  purchaseBillRef?: string;
  notes?: string;
}

/** VOL-4b: exact device counts behind the register's KPI cards. */
export interface CustomerDeviceOverview {
  total: number;
  counts: Record<string, number>;
}

/** ASSET-1: money totals the server computes with the shared depreciation rule. */
export interface FixedAssetTotals {
  acquisitionCost: number;
  accumulatedDepreciation: number;
  netBookValue: number;
}

/** ASSET-1: one server-paged slice of the fixed-asset register. */
export interface FixedAssetPage {
  data: Asset[];
  page: number;
  pageSize: number;
  totalItems: number;
  /** Only on an `all=1` export: the row cap was hit and the file is a prefix. */
  truncated?: boolean;
}

/** ASSET-1: the closing wizard's depreciation preconditions. */
export interface FixedAssetClosingSummary {
  activeCount: number;
  annualDepreciation: number;
  missingRateCount: number;
  missingRateTags: string[];
}

/** One depreciation-summary row: a master title inside a category. */
export interface FixedAssetGroup {
  key: string;
  masterName: string;
  category: string;
  depreciationMethod: string;
  depreciationRatePercent: number;
  lotCount: number;
  totals: FixedAssetTotals;
}

/** ASSET-1: exact status counts and formula totals behind every aggregate. */
export interface FixedAssetOverview {
  total: number;
  counts: Record<string, number>;
  totals: FixedAssetTotals;
  closing: FixedAssetClosingSummary;
  /** Only on `byBranch=1` for Financial Statements. */
  byBranch?: Array<{ branchId: string; total: number; totals: FixedAssetTotals }>;
  /** Only on `groupBy=master` for the Depreciation Register's summary tab. */
  groups?: FixedAssetGroup[];
  /** Only on `categories=1`: every category in the branch+search scope. */
  categories?: string[];
}

/** Result of one branch-and-month fixed-asset depreciation posting run. */
export interface FixedAssetDepreciationRunResult {
  periodKey: string;
  branchId: string;
  journalDateAD: string;
  posted: Array<{
    assetId: string;
    tagNumber: string;
    amount: number;
    journalNo: string;
    accumulatedBefore: number;
    accumulatedAfter: number;
    base: number;
    netBookValueAfter: number;
  }>;
  alreadyPosted: Array<{ assetId: string; tagNumber: string }>;
  skipped: Array<{ assetId: string; tagNumber: string; reason: string }>;
  total: number;
  journalTotal: number;
  assetCount: number;
  message: string;
}

/** VOL-4b: one server-paged slice of the device register. */
export interface CustomerDevicePage {
  data: CustomerDeviceRecord[];
  page: number;
  pageSize: number;
  totalItems: number;
  /** Only on an `all=1` export: the row cap was hit and the file is a prefix. */
  truncated?: boolean;
}

/** WTY-1: what a coverage obliges, and how its start date was chosen. */
export type WarrantyCoverageType = 'VENDOR' | 'SELLER';
export type WarrantyItemCategory = 'CPE' | 'FIXED_ASSET' | 'SOLD_PRODUCT';
export type WarrantyStartBasis =
  | 'INVOICE_DATE'
  | 'ACQUISITION_DATE'
  | 'ISSUE_DATE'
  | 'SALE_DATE'
  | 'LEGACY_12_MONTH'
  | 'MANUAL';

/** The stored coverage row (what the table holds, before computed state). */
export interface WarrantyCoverageRecord {
  id: string;
  coverageType: WarrantyCoverageType;
  itemCategory: WarrantyItemCategory;
  productId?: string | null;
  productName: string;
  serialNumber: string;
  assetId?: string | null;
  deviceRecordId?: string | null;
  branchId?: string | null;
  partyId?: string | null;
  partyName?: string | null;
  sourceType: string;
  sourceId?: string | null;
  sourceNumber?: string | null;
  startDateAD: string;
  endDateAD: string;
  termMonths?: number | null;
  startBasis: WarrantyStartBasis;
  notes?: string | null;
  isCurrent: boolean;
  supersededAt?: string | null;
  /** Why the row left the active register (SALES_RETURN, PURCHASE_RETURN, …). */
  retiredReason?: string | null;
  /** The credit/debit note that retired it, when a return did. */
  retiredRef?: string | null;
  isDemo?: boolean;
}

/**
 * WTY-1: one stored coverage period. Unlike the retired union, the exact
 * expiry comes from the row (never recomputed in the browser) and `daysRemaining`
 * is the server's own day count from CURRENT_DATE.
 */
export interface WarrantyCoverageRow {
  id: string;
  coverageType: WarrantyCoverageType;
  itemCategory: WarrantyItemCategory;
  productId?: string | null;
  productName: string;
  serialNumber: string;
  branchId?: string | null;
  branchName?: string | null;
  partyName?: string | null;
  sourceType: string;
  sourceId?: string | null;
  sourceNumber?: string | null;
  startDateAD: string;
  endDateAD: string;
  termMonths?: number | null;
  startBasis: WarrantyStartBasis;
  /** RETURNED marks a retired row shown under the register's Returned filter. */
  warrantyState: 'VALID' | 'EXPIRING_SOON' | 'EXPIRED' | 'RETURNED';
  daysRemaining: number;
  notes?: string | null;
  /** Why the row was retired, and the document that did it. */
  retiredReason?: string | null;
  retiredRef?: string | null;
  isDemo?: boolean;
}

export interface WarrantyCoverageCounts {
  total: number;
  valid: number;
  expiring: number;
  expired: number;
}

export interface WarrantyCoveragePage {
  data: WarrantyCoverageRow[];
  page: number;
  pageSize: number;
  totalItems: number;
  counts: WarrantyCoverageCounts;
}

/** Warranty claims / RMA lifecycle (shared status vocabulary). */
export type WarrantyClaimStatus =
  | 'REPORTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'SENT_TO_VENDOR'
  | 'REPLACED'
  | 'REPAIRED'
  | 'CREDITED'
  | 'CLOSED';

export type WarrantyClaimResolution = 'REPLACED' | 'REPAIRED' | 'CREDITED';

export interface WarrantyClaimEvent {
  id: string;
  claimId: string;
  fromStatus: WarrantyClaimStatus | null;
  status: WarrantyClaimStatus;
  note?: string | null;
  actor?: string | null;
  createdAt: string;
}

export interface WarrantyClaimRow {
  id: string;
  claimNo: string;
  branchId: string;
  branchName?: string;
  coverageId?: string | null;
  coverageType: 'VENDOR' | 'SELLER';
  customerId?: string | null;
  customerName?: string | null;
  serialNumber: string;
  productId?: string | null;
  productName: string;
  reportedDateAD: string;
  reportedDateBS?: string | null;
  symptom: string;
  status: WarrantyClaimStatus;
  resolution?: WarrantyClaimResolution | null;
  vendorId?: string | null;
  vendorName?: string | null;
  vendorClaimRef?: string | null;
  expectedCredit: number;
  receivedCredit: number;
  creditNoteNo?: string | null;
  journalId?: string | null;
  replacementSerial?: string | null;
  rmaReference?: string | null;
  sentToVendorDateAD?: string | null;
  resolvedDateAD?: string | null;
  closedDateAD?: string | null;
  notes?: string | null;
  isDemo?: boolean;
  createdBy?: string | null;
  createdAt: string;
  slaDays: number;
  open: boolean;
}

export interface WarrantyClaimCounts {
  total: number;
  open: number;
  reported: number;
  withVendor: number;
  resolved: number;
  closed: number;
  rejected: number;
}

export interface WarrantyClaimPage {
  data: WarrantyClaimRow[];
  page: number;
  pageSize: number;
  totalItems: number;
  counts: WarrantyClaimCounts;
}

export interface WarrantyClaimVendorCredit {
  journalId: string;
  journalNo: string;
  amount: number;
  reconciled: boolean;
}

export interface WarrantyClaimDetail extends WarrantyClaimRow {
  events: WarrantyClaimEvent[];
  vendorCredit?: WarrantyClaimVendorCredit | null;
  transition?: { status: WarrantyClaimStatus };
}

export type WarrantyRecoveryState =
  | 'NONE'
  | 'PENDING'
  | 'PARTIAL'
  | 'POSTING_MISMATCH'
  | 'RECONCILED';

export type WarrantyRmaAgingBucket = '0-7' | '8-14' | '15-30' | '31+';

export interface WarrantyRecoveryRow extends WarrantyClaimRow {
  rmaAgeDays: number | null;
  agingBucket: WarrantyRmaAgingBucket | null;
  postedCredit: number;
  shortfall: number;
  creditState: WarrantyRecoveryState;
}

export interface WarrantyRecoverySummary {
  claims: number;
  openClaims: number;
  outstandingRmas: number;
  expectedCredit: number;
  receivedCredit: number;
  postedCredit: number;
  shortfall: number;
  shortfallClaims: number;
  postingExceptions: number;
  reconciled: boolean;
}

export interface WarrantyRecoveryAging {
  bucket: WarrantyRmaAgingBucket;
  label: string;
  claims: number;
  expectedCredit: number;
  receivedCredit: number;
  shortfall: number;
}

export interface WarrantyRecoveryVendor {
  vendorName: string;
  claims: number;
  expectedCredit: number;
  receivedCredit: number;
  postedCredit: number;
  shortfall: number;
}

export interface WarrantyRecoveryPage {
  data: WarrantyRecoveryRow[];
  page: number;
  pageSize: number;
  totalItems: number;
  summary: WarrantyRecoverySummary;
  aging: WarrantyRecoveryAging[];
  vendors: WarrantyRecoveryVendor[];
}

export interface PurchaseInvoice {
  id: string;
  invoiceNumber: string;
  vendorBillNumber?: string;
  poReferenceId?: string;
  supplierId?: string;
  supplierName: string;
  /** The supplier master's PAN, when the payload carries the join. */
  supplierPan?: string;
  branchId: string;
  invoiceDateAD: string;
  invoiceDateBS: string;
  /** The supplier's own bill date, separate from the payable due date. */
  vendorBillDateAD?: string;
  vendorBillDateBS?: string;
  billTermsId?: string | null;
  dueDateAD?: string;
  dueDateBS?: string;
  paymentMethod?: 'CASH' | 'CREDIT' | 'BANK_TRANSFER' | 'CHEQUE';
  items?: PurchaseInvoiceItem[];
  subtotalAmount?: number;
  totalDiscount?: number;
  taxableAmount: number;
  vatAmount: number; // 13% VAT
  nonTaxableAmount: number;
  grandTotal: number;
  paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  status?: 'POSTED' | 'CANCELLED';
  amountPaid: number;
  notes?: string;
  /** Filled narration template text stored on the invoice's posting journal. */
  narration?: string | null;
}

export interface ShipmentItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  quantitySent: number;
  costPrice?: number; // Returned by the API (products.cost_price join)
  quantityReceived?: number;
  deviceSerials?: { deviceSerial: string; ponSerial?: string }[];
  receivedSerials?: { deviceSerial: string; ponSerial?: string }[];
  itemDiscrepancyNotes?: string;
}

export interface Shipment {
  id: string;
  trackingCode: string;
  type: 'INTER_BRANCH' | 'SUPPLIER_INBOUND';
  sourceBranchId?: string;
  sourceBranchName?: string;
  destinationBranchId: string;
  destinationBranchName: string;
  dispatchDateAD: string;
  dispatchDateBS: string;
  estimatedArrivalAD: string;
  status: 'DISPATCHED' | 'IN_TRANSIT' | 'DELIVERED' | 'RECEIVED' | 'DISCREPANCY' | 'CANCELLED';
  items: ShipmentItem[];
  notes?: string;
  /** Filled narration template text stored on the transfer's posting journal. */
  narration?: string | null;
  receivedDateAD?: string;
  receivedDateBS?: string;
  receivedByNotes?: string;
  hasDiscrepancy?: boolean;
}

export interface PulloutItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit?: string;
  quantity: number;
  condition: 'OVERSTOCK' | 'DAMAGED_STOCK' | 'EXPIRED' | 'RECALLED';
  unitCost: number;
  totalValue: number;
  reason?: string;
  deviceSerials?: DeviceSerialPair[];
}

export interface SaleItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit?: string;
  quantity: number;
  sellingPrice: number;
  discount: number;
  totalValue: number;
  deviceSerials?: DeviceSerialPair[];
  // Present on some stock-operation item payloads (e.g. pullout-style lines)
  condition?: PulloutItem['condition'];
  unitCost?: number;
  /** WTY-5: the customer promise captured with this sold serialised line. */
  sellerWarrantyEndDateAD?: string;
  /** WTY-5: false writes no seller coverage for the line. */
  sellerWarrantyCovered?: boolean;
}

export interface ConsumableIssueItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit?: string;
  quantity: number;
  unitCost: number;
  totalValue: number;
  // Present on some stock-operation item payloads (e.g. serialized consumable lines)
  condition?: PulloutItem['condition'];
  deviceSerials?: DeviceSerialPair[];
  /**
   * Per-line "used at" destination of the issued material.
   *  - 'FIELD'      → generic field/work-order usage (no destination entity)
   *  - 'POP'        → issued to a POP server room / fiber network node
   *  - 'CUSTOMER'   → issued at a specific customer site
   */
  usedAtType?: 'FIELD' | 'POP' | 'CUSTOMER';
  /** LocationRecord.id when usedAtType === 'POP'. */
  usedAtLocationId?: string;
  /** LocationRecord.name when usedAtType === 'POP' (denormalized for the register). */
  usedAtLocationName?: string;
  /** CustomerRecord.id when usedAtType === 'CUSTOMER'. */
  usedAtCustomerId?: string;
  /** CustomerRecord name/code when usedAtType === 'CUSTOMER' (denormalized for the register). */
  usedAtCustomerName?: string;
  /** Free-text remarks for this line (installation notes, circuit ID, etc.). */
  remarks?: string;
}

export interface StockOperation {
  id: string;
  referenceNumber: string;
  type: 'PULLOUT' | 'DAMAGE' | 'DISPOSAL' | 'STOCK_OUT' | 'MANUAL_ADJUSTMENT' | 'CONSUMABLE_ISSUE';
  technicianName?: string;
  /** The employee a person-directed issue put the units in custody of. */
  employeeId?: string | null;
  /** The group the document's custody movements share (reversal key). */
  custodyGroupId?: string | null;
  workOrderRef?: string;
  /** The field work order the issue was booked against (custody movement FK). */
  workOrderId?: string | null;
  branchId: string;
  branchName?: string;
  destinationWarehouseId?: string;
  destinationWarehouseName?: string;
  productId?: string;
  productName?: string;
  quantityChanged?: number; // e.g. -5 or +10
  costPerUnit?: number;
  totalValue: number;
  reason: string;
  inspectorName: string;
  dateAD: string;
  dateBS: string;
  fiscalYear: string;
  status?: 'DISPATCHED' | 'RECEIVED' | 'LOGGED' | 'CANCELLED';
  items?: (PulloutItem | ConsumableIssueItem | SaleItem)[];
  // Historical customer stock-out sale fields (the retail screen is retired;
  // customer sales are posted as Sales Invoices).
  customerId?: string;
  customerName?: string;
  paymentMethod?: string;
  sellingUnitPrice?: number;
  // Disposal & Write-off fields
  disposalMethod?: 'SCRAP_DESTRUCTION' | 'SALVAGE_EWASTE' | 'VENDOR_RMA' | 'INSURANCE_CLAIM';
  salvageRecoveryAmount?: number;
  netWriteOffLoss?: number;
  glAccountCode?: string;
  // Damage record reversal (Super Admin & Inventory Manager only)
  reversalReason?: string;
  reversedBy?: string;
  reversedAtAD?: string;
  reversedAtBS?: string;
}

export interface DocumentNumberConfig {
  id: string; // e.g., 'PO', 'PI', 'INV', 'GRN', 'ST', 'SA', 'JV', 'DC'
  documentType: string;
  prefix: string;
  suffix: string;
  minDigits: number;
  startingNumber: number;
  nextNumber: number;
  resetEveryFiscalYear: boolean;
  notes?: string;
}

export interface FiscalYear {
  id: string;
  code: string; // e.g. "2080/81", "2081/82", "2082/83"
  startDateAD: string;
  endDateAD: string;
  startDateBS: string;
  endDateBS: string;
  isCurrent: boolean;
  isClosed: boolean;
  isDemo?: boolean;
  /** TRUE while this year's BS boundary labels came from a calendar year the
   *  published patro does not cover yet (seeded by hand). The year works; the
   *  labels are simply not confirmed — see the BS calendar integrity audit,
   *  which clears the flag once the patro covers the day and agrees. */
  isProvisional?: boolean;
}

export interface FiscalYearOpeningStockRow {
  id: string;
  productId: string;
  productName: string;
  productSku: string;
  branchId: string;
  branchName: string;
  quantityOnHand: number;
  damagedQty: number;
  unitCost: number;
  sourceType: string; // 'FISCAL_CLOSE' | 'MANUAL_ADJUSTMENT'
  sourceReference: string | null;
  postedAt: string | null;
  postedBy: string | null;
  /** Current live quantity in inventory_stock (reference only, not editable here). */
  liveQty: number;
  liveDamagedQty: number;
}

export interface FiscalYearOpeningStockResponse {
  fiscalYear: FiscalYear;
  rows: FiscalYearOpeningStockRow[];
  stats: {
    totalRows: number;
    manualAdjustments: number;
    zeroQtyRows: number;
    totalUnits: number;
    totalValue: number;
  };
}

/** Fiscal-year vendor opening balance (Vendor Ledger roll-forward). */
export interface VendorOpeningBalanceRow {
  id: string;
  supplierId: string;
  supplierName: string;
  supplierCode: string;
  branchId: string;
  branchName: string;
  /** Signed: positive = payable (credit AP), negative = advance (debit AP). */
  openingBalance: number;
  /** Read-only AP balance from posted operational subledger entries, excluding openings. */
  ledgerBalance?: number;
  sourceType: string; // 'FISCAL_CLOSE' | 'MANUAL_ADJUSTMENT'
  sourceReference: string | null;
  postedAt: string | null;
  postedBy: string | null;
}

export interface VendorOpeningBalanceResponse {
  fiscalYear: FiscalYear;
  rows: VendorOpeningBalanceRow[];
  stats: {
    totalRows: number;
    manualAdjustments: number;
    zeroRows: number;
    totalDebitOpening: number;
    totalCreditOpening: number;
  };
}

export interface AuditLog {
  id: string;
  userEmail: string;
  userName: string;
  action: string;
  /** Exactly the values `audit_logs_module_check` accepts (scripts/schema.sql). */
  module:
    | 'AUTH'
    | 'MASTER_DATA'
    | 'PRODUCTS'
    | 'CATEGORIES'
    | 'PROCUREMENT'
    | 'LOGISTICS'
    | 'STOCK_OPERATIONS'
    | 'FIXED_ASSETS'
    | 'CPE_MANAGEMENT'
    | 'INVENTORY'
    | 'INVENTORY_AUDIT'
    | 'OPERATIONS'
    | 'BRANCH_OPERATIONS'
    | 'FISCAL_YEAR'
    | 'APPROVAL_WORKFLOW'
    | 'SYSTEM'
    | 'SALES'
    | 'PERMISSIONS'
    | 'ACCOUNTING';
  details: string;
  timestampAD: string;
  timestampBS: string;
  branchId?: string;
}

export interface TransactionLog {
  id: string;
  transactionNumber: string;
  productId: string;
  productSku: string;
  productName: string;
  branchId: string;
  changeType: 'INBOUND_PO' | 'SHIPMENT_TRANSFER' | 'TRANSFER_OUT' | 'TRANSFER_IN' | 'TRANSFER_CANCELLED' | 'TRANSFER_RECEIPT_CANCELLED' | 'PURCHASE_INVOICE_CANCELLED' | 'PURCHASE_RETURN_CANCELLED' | 'SALES_RETURN_CANCELLED' | 'PULLOUT' | 'DAMAGE' | 'DAMAGE_REVERSED' | 'DISPOSAL' | 'STOCK_OUT' | 'MANUAL_ADJUSTMENT' | 'PURCHASE_INVOICE' | 'SALES_INVOICE' | 'SALES_INVOICE_CANCELLED' | 'PURCHASE_RETURN' | 'SALES_RETURN' | 'CONSUMABLE_ISSUE' | 'CUSTODY_ISSUE' | 'CUSTODY_RETURN' | 'PHYSICAL_AUDIT_EXCESS' | 'PHYSICAL_AUDIT_SHORTAGE';
  quantityBefore: number;
  quantityChanged: number;
  quantityAfter: number;
  unitCost: number;
  referenceDocId?: string;
  timestampAD: string;
  timestampBS: string;
  /** Wall-clock insert timestamp; timestampAD is the Nepal business date. */
  recordedAt?: string;
}

export interface FinancialSummary {
  totalInventoryAssetValue: number;
  totalFixedAssetValue: number;
  totalAccountsPayable: number;
  /** Net sales revenue from legacy customer stock-outs (the retired Product Sale form). */
  totalSalesRevenue?: number;
  totalCostOfGoodsSold: number;
  totalDamageLossValue: number;
  totalVatInputTax: number;
  currentFiscalYear: string;
  /** Set when the summary was requested for a specific fiscal year. */
  fiscalYearId?: string | null;
}

export interface LocationRecord {
  id: string;
  name: string;
  type: 'POP_SERVER_ROOM' | 'FIBER_NETWORK_NODE' | 'CUSTOMER_SITE' | 'WAREHOUSE' | 'BRANCH_OFFICE' | string;
  branchId: string;
  address: string;
  coordinates?: {
    latitude: number;
    longitude: number;
  };
  contactPerson?: string;
  contactPhone?: string;
  notes?: string;
  activeAssetsCount?: number;
}

export interface CustomerRecord {
  id: string;
  customerId: string;
  customerName: string;
  username: string;
  contactNumber: string;
  branchId: string;
  address: string;
  email?: string;
  status: 'ACTIVE' | 'INACTIVE';
  creditLimit?: number;
  /** Default credit terms for sales invoices; null means no default. */
  billTermsId?: string | null;
  areaId?: string | null;
  agentId?: string | null;
  assignedDevicesCount?: number;
}

export interface ApprovalRequest {
  id: string;
  requestNumber: string; // e.g. APR-2083-101
  type: 'CUSTOMER_DEVICE_STATUS' | 'CANCEL_TRANSFER' | 'CANCEL_IN_TRANSIT_TRANSFER' | 'STOCK_ADJUSTMENT' | 'STOCK_AUDIT_RECONCILIATION' | 'PURCHASE_OVERRIDE' | 'CANCEL_RECEIVE_TRANSFER' | string;
  targetId: string; // e.g. CustomerDeviceRecord.id, Shipment.id, or Audit Batch Ref
  customerName: string; // e.g. Customer Name, Transfer Tracking Code, or "Physical Stock Audit - WH001"
  customerCode?: string;
  deviceSerial: string; // e.g. Device Serial, Transfer Tracking Code, or Audit Ref No
  ponSerial?: string;
  productName: string; // e.g. Product Name, Transfer Items Summary, or Discrepancy Summary
  currentStatus: CustomerDeviceRecord['status'] | Shipment['status'] | string;
  requestedStatus: CustomerDeviceRecord['status'] | Shipment['status'] | string;
  requestedByRole: UserRole;
  requestedByEmail: string;
  requestedByName: string;
  branchId: string;
  branchName?: string;
  reason: string;
  restockQtyOnApproval?: boolean;
  shipmentData?: {
    shipmentId?: string;
    trackingCode: string;
    sourceBranchName?: string;
    destinationBranchName?: string;
    itemSummary?: string;
    totalQuantity?: number;
  };
  auditData?: {
    auditRefNumber: string;
    branchId: string;
    branchName: string;
    totalItems: number;
    discrepancyCount: number;
    shortageQty: number;
    excessQty: number;
    shortageValue: number;
    excessValue: number;
    netValueVariance: number;
    varianceItems: {
      productId: string;
      sku: string;
      productName: string;
      category: string;
      unit: string;
      unitCost: number;
      bookQty: number;
      countedQty: number;
      varianceQty: number;
      varianceValue: number;
      varianceReason: string;
    }[];
  };
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  requestedAtAD: string;
  requestedAtBS: string;
  processedByEmail?: string;
  processedByName?: string;
  processedByRole?: UserRole;
  processedAtAD?: string;
  processedAtBS?: string;
  rejectionReason?: string;
}

/** One line of a sales invoice / return document (mirrors PurchaseInvoiceItem). */
export interface SalesInvoiceItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  isTaxExempt?: boolean;
  taxRate?: number;
  /** Nepal telecom service charge, when the line is a TELECOM_SERVICE sale. */
  tscAmount?: number;
  taxCategory?: 'TELECOM_SERVICE' | 'STANDARD_VAT' | 'EXEMPT';
  subtotal?: number;
  taxAmount?: number;
  total?: number;
  /** Serial-tracked lines carry one pair per unit (validated by Sales Returns). */
  deviceSerials?: DeviceSerialPair[];
  /** WTY-5: the seller warranty promised to the customer for this line. */
  sellerWarrantyEndDateAD?: string;
  /** WTY-5: false writes no seller coverage for the line. */
  sellerWarrantyCovered?: boolean;
}

/** Sales invoice (INV-…) — lean sales module, prerequisite for Sales Returns. */
export interface SalesInvoice {
  id: string;
  invoiceNumber: string;
  customerId?: string;
  customerName: string;
  branchId: string;
  invoiceDateAD: string;
  invoiceDateBS: string;
  billTermsId?: string | null;
  dueDateAD?: string;
  dueDateBS?: string;
  areaId?: string | null;
  areaName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  items?: SalesInvoiceItem[];
  taxableAmount: number;
  vatAmount: number;
  /** Nepal's 10% TSC on end-user telecom service; 0 on a goods-only invoice. */
  tscAmount?: number;
  nonTaxableAmount: number;
  grandTotal: number;
  paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  paymentMethod?: 'CASH' | 'CREDIT' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE' | 'CARD' | 'OTHER';
  amountPaid: number;
  /**
   * Document lifecycle: POSTED (default) → CANCELLED by the void path, which
   * restores stock, releases the claimed serials and writes a compensating
   * SALES_INVOICE_CANCELLED ledger row.
   */
  status?: 'POSTED' | 'CANCELLED';
  notes?: string;
  /** Filled narration template text stored on the invoice's posting journal. */
  narration?: string | null;
  fiscalYearId?: string;
  isDemo?: boolean;
}

/** Customer receipt against a sales invoice (CR-… / BR-…) — mirrors VendorPayment. */
export interface CustomerPayment {
  id: string;
  paymentNumber: string;
  customerId?: string;
  customerName: string;
  branchId?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  paymentDateAD: string;
  paymentDateBS?: string;
  amount: number;
  /** How this receipt was applied across invoices; empty means unapplied. */
  allocations?: Array<{ invoiceId: string; invoiceNumber?: string; amount: number }>;
  paymentMethod: 'CASH' | 'CREDIT' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE' | 'CARD' | 'OTHER';
  bankName?: string | null;
  bankBranch?: string | null;
  accountNumber?: string | null;
  chequeNumber?: string | null;
  chequeDateAD?: string | null;
  chequeDateBS?: string | null;
  transactionReference?: string | null;
  /** The till/bank/wallet ledger this receipt actually settled through. */
  settlementAccountId?: string | null;
  settlementAccountCode?: string | null;
  settlementAccountName?: string | null;
  providerCode?: 'ESEWA' | 'KHALTI' | 'NEPAL_PAY' | null;
  providerTransactionId?: string | null;
  grossAmount?: number | null;
  feeAmount?: number | null;
  netAmount?: number | null;
  notes?: string | null;
  status: 'POSTED' | 'REVERSED' | 'VOIDED' | 'REFUNDED' | 'CHARGEBACK';
  reversalReason?: string | null;
  reversedBy?: string | null;
  reversedAtAD?: string | null;
  originalPaymentId?: string | null;
  fiscalYearId?: string;
  isDemo?: boolean;
  createdBy?: string;
}

/** Shared header fields of a return document (debit/credit note). */
export interface ReturnDocumentBase {
  id: string;
  returnNumber: string;
  originalInvoiceId?: string;
  originalInvoiceNumber?: string;
  branchId: string;
  returnDateAD: string;
  returnDateBS: string;
  reason: 'DEFECTIVE' | 'WRONG_ITEM' | 'SHORT_SUPPLY' | 'OTHER';
  notes?: string;
  items?: SalesInvoiceItem[];
  taxableAmount: number;
  vatAmount: number;
  /** Nepal's 10% TSC reversed by a sales credit note; 0 on a purchase return. */
  tscAmount?: number;
  nonTaxableAmount: number;
  grandTotal: number;
  status: 'DRAFT' | 'POSTED' | 'CANCELLED';
  fiscalYearId?: string;
  isDemo?: boolean;
}

/** Purchase return (DN-…) — goods returned to a vendor against a purchase invoice. */
export interface PurchaseReturn extends ReturnDocumentBase {
  supplierId?: string;
  supplierName: string;
}

/** Sales return (CN-…) — goods returned by a customer against a sales invoice. */
export interface SalesReturn extends ReturnDocumentBase {
  customerId?: string;
  customerName: string;
  /** When false the returned units are damaged and are NOT restocked. */
  restockable?: boolean;
}

export interface BootstrapState {
  branches: Branch[];
  products: Product[];
  stock: InventoryStock[];
  assets: Asset[];
  /**
   * Dropped from the bootstrap payload (the register is served by the paged
   * GET /api/serial-log endpoint), so this slice is optional — consumers
   * self-fetch.
   */
  serialLogs?: SerialLog[];
  /**
   * Dropped from the bootstrap payload (VOL-4b: GET /api/customer-devices/page
   * serves the register and GET /api/customer-devices/overview its KPI
   * counts), so this slice is optional — no screen holds the national table.
   */
  customerDevices?: CustomerDeviceRecord[];
  /**
   * Dropped from the bootstrap payload (VOL-4a: the directory pages and the
   * pickers search the paged, branch-scoped GET /api/customers), so this
   * slice is optional — no screen holds the national table.
   */
  customers?: CustomerRecord[];
  /**
   * Dropped from the bootstrap payload (served by the paged
   * GET /api/purchase-orders endpoint), so this slice is optional — the
   * client hydrates it via deferred GET /api/bootstrap/local slices.
   */
  purchaseOrders?: PurchaseOrder[];
  /**
   * Dropped from the bootstrap payload (served by the paged
   * GET /api/purchase-invoices endpoint), so this slice is optional — the
   * client hydrates it via deferred GET /api/bootstrap/local slices.
   */
  purchaseInvoices?: PurchaseInvoice[];
  purchaseReturns?: PurchaseReturn[];
  salesReturns?: SalesReturn[];
  customerPayments?: CustomerPayment[];
  /**
   * Dropped from the bootstrap payload (VOL-3: GET /api/shipments/page serves
   * the register and GET /api/shipments/overview the shell/KPI counts), so
   * this slice is optional.
   */
  shipments?: Shipment[];
  /**
   * Dropped from the bootstrap payload (served by the paged
   * GET /api/stock-operations endpoint), so this slice is optional — the
   * client hydrates it via deferred GET /api/bootstrap/local slices.
   */
  stockOperations?: StockOperation[];
  fiscalYears: FiscalYear[];
  auditLogs: AuditLog[];
  financialSummary: FinancialSummary;
  suppliers: Supplier[];
  users: Omit<User, 'password'>[];
  approvalRequests: ApprovalRequest[];
  categories?: Category[];
  uom?: UnitOfMeasure[];
  productGroups?: ProductGroup[];
  locations?: LocationRecord[];
  companyProfile?: CompanyProfile;
  damageRecords?: DamageRecord[];
  postgresDatabaseStatus?: {
    isConnected: boolean;
    host: string;
    port: number;
    database: string;
    user: string;
    engine?: string;
    errorDetails?: string;
  };
  serverTime: string;
  dataVersion: number;
  permissionsMatrix?: Record<string, Record<string, boolean>>;
  /** Server-side app_settings (company-wide configuration). */
  appSettings?: Record<string, string>;
  /** The calling user's server-side user_preferences rows. */
  userPreferences?: Record<string, string>;
}

/**
 * BS calendar integrity audit — the client mirror of the engine's result
 * (server/src/services/bsCalendarIntegrity.service.ts). The kinds are pinned to
 * the server's union by tests/bsCalendarIntegrity.test.ts, so a new finding kind
 * cannot ship without the panel understanding it.
 */
export type BsIntegrityKind =
  | 'year_config_mismatch'
  | 'year_unverified'
  | 'year_span_mismatch'
  | 'day_missing'
  | 'day_label'
  | 'day_derived'
  | 'day_outside_calendar'
  | 'stored_bs_value'
  | 'fiscal_year_boundary'
  | 'fiscal_year_link'
  | 'fiscal_year_current'
  | 'fiscal_year_provisional';

export interface BsIntegrityFinding {
  id: string;
  kind: BsIntegrityKind;
  severity: 'error' | 'warning';
  title: string;
  detail: string;
  current?: string | null;
  expected?: string | null;
  /** True only when the correct value is derivable from the patro reference or
   *  the row's own AD date — those are the ones Fix can write. */
  fixable: boolean;
  fixAction?: string;
  yearBS?: number;
  target?: string;
  targetId?: string;
}

export interface BsIntegritySummary {
  yearsSeeded: number;
  yearsCoveredByPatro: number;
  yearsMissingFromDb: number[];
  provisionalYears: number[];
  patroDays: number;
  dayRows: number;
  dayRowsOutsidePatro: number;
  storedBsValuesChecked: number;
  total: number;
  fixable: number;
  errors: number;
  warnings: number;
}

export interface BsIntegrityReport {
  generatedAt: string;
  summary: BsIntegritySummary;
  findings: BsIntegrityFinding[];
}

export interface BsIntegrityApplyResult {
  success: boolean;
  applied: Array<{ id: string; kind: BsIntegrityKind; title: string }>;
  skipped: Array<{ id: string; reason: string }>;
  report: BsIntegrityReport;
  message: string;
}


/**
 * TRIM-1 — global quick search.
 *
 * The modal used to filter whole PO/PI/shipment/asset/device slices in the
 * browser. At nationwide scale those slices are unbounded, so the server
 * answers one bounded, branch- and fiscal-year-scoped query instead and these
 * are the only fields it returns (enough to render a row and open the tab).
 */
export interface GlobalSearchProduct {
  id: string;
  name: string;
  sku: string;
  barcode?: string | null;
  category: string;
  unit?: string | null;
  sellingPrice: number;
  minReorderLevel?: number | null;
  stockQty: number;
}

export interface GlobalSearchOrder {
  id: string;
  poNumber: string;
  supplierName: string;
  status: string;
  totalAmount: number;
  orderDateBS?: string | null;
}

export interface GlobalSearchInvoice {
  id: string;
  invoiceNumber: string;
  vendorBillNumber?: string | null;
  supplierName: string;
  grandTotal: number;
  paymentStatus: string;
}

export interface GlobalSearchShipment {
  id: string;
  trackingCode: string;
  sourceBranchName?: string | null;
  destinationBranchName: string;
  status: string;
  itemCount: number;
}

export interface GlobalSearchAsset {
  id: string;
  tagNumber: string;
  name: string;
  category: string;
  acquisitionCost: number;
  status: string;
}

export interface GlobalSearchDevice {
  id: string;
  customerCode: string;
  customerName: string;
  productName: string;
  deviceSerial: string;
  status: string;
}

export interface GlobalSearchResults {
  products: GlobalSearchProduct[];
  purchaseOrders: GlobalSearchOrder[];
  invoices: GlobalSearchInvoice[];
  shipments: GlobalSearchShipment[];
  assets: GlobalSearchAsset[];
  customerDevices: GlobalSearchDevice[];
}
