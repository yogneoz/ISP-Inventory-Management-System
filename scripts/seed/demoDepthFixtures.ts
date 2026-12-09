/**
 * Demo depth fixtures: the operational registers a reset used to leave at one
 * screenful — or empty with a reason that no longer holds.
 *
 * The rule is the same one the rest of the demo follows: rows are records, never
 * postings. No journal is written and `inventory_stock` is not touched, so the
 * verified figures (AR 10,000 / AP 15,000 / inventory 20,000 / cash+bank 10,000)
 * stay exactly where `verifySeededDatabase` expects them.
 *
 * Additive on purpose. The six CPE records and `demo-warranty-001 … 009` the
 * other fixtures and the register tests name keep their ids and meaning; the
 * extra rows carry their own prefixes (`demo-cpe-1xx`, `demo-warranty-1xx`,
 * `demo-claim-1xx`). Everything here is derived from the dataset, so the extra
 * serials are units the seed actually sold rather than invented hardware.
 */
import type { VerificationDataset } from './verificationDataset';
import { bsOn, insertRows, type Row } from './fixtureUtils';

const SEED = 'seed:verify';

function addDays(adDate: string, days: number): string {
  const date = new Date(`${adDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function addMonths(adDate: string, months: number): string {
  const date = new Date(`${adDate}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
}

const CPE_ISSUED_FROM = '2026-09-05';
/** The six serials the operations fixtures already turned into CPE records. */
const EXISTING_CPE = 6;
/** How many more installed units the estate carries (18 in total). */
const EXTRA_CPE = 12;

export interface DemoDepthFixtures {
  customerDevices: Row[];
  warranties: Row[];
  warrantyClaims: Row[];
  warrantyClaimEvents: Row[];
  priceHistory: Row[];
  chequeInstruments: Row[];
  reconciliationSessions: Row[];
  reconciliationLines: Row[];
  assetEvents: Row[];
}

export function buildDemoDepthFixtures(dataset: VerificationDataset): DemoDepthFixtures {
  const customerById = new Map(dataset.customers.map((customer: any) => [customer.id, customer]));
  const branchById = new Map(dataset.branches.map((branch: any) => [branch.id, branch]));

  // ---- installed CPE -----------------------------------------------------
  // Serial register rows the demo actually sold, beyond the six the operations
  // fixtures install. Each keeps its own device and PON serial, so the CPE
  // register, the warranty list and the field app all name the same hardware.
  const soldSerials = (dataset.serialLogs as any[]).filter(
    (serial) => serial.status === 'SOLD' && serial.customerId && serial.deviceSerial
  );
  const extraSerials = soldSerials.slice(EXISTING_CPE, EXISTING_CPE + EXTRA_CPE);

  const customerDevices: Row[] = extraSerials.map((serial: any, index: number) => {
    const customer = customerById.get(serial.customerId) as any;
    const branch = branchById.get(serial.branchId) as any;
    const issued = addDays(CPE_ISSUED_FROM, index * 3);
    return {
      id: `demo-cpe-${101 + index}`,
      customer_id: serial.customerId,
      customer_name: customer?.customerName ?? serial.customerName,
      customer_code: customer?.customerId ?? serial.customerId,
      branch_id: serial.branchId,
      product_name: serial.productName,
      device_serial: serial.deviceSerial,
      pon_serial: serial.ponSerial,
      // The verification serials share one demo MAC; the CPE register enforces
      // unique non-empty MACs, so a record without a real one stays empty.
      mac_address: null,
      issued_date_ad: issued,
      issued_date_bs: bsOn(issued),
      fiscal_year_id: 'fy-2083',
      purchase_bill_ref: `INV-DEMO-${String(101 + index).padStart(3, '0')}`,
      installation_address: `${branch?.location ?? 'Kathmandu'}, Nepal`,
      status: index === EXTRA_CPE - 1 ? 'SUSPENDED' : 'ACTIVE',
      notes:
        index % 4 === 0
          ? 'Demo CPE on a corporate line; the ONU sits in the customer rack.'
          : 'Demo CPE installed on the customer service line.',
      is_demo: true,
      created_by: SEED,
    };
  });

  // ---- warranties --------------------------------------------------------
  const warranties: Row[] = customerDevices.map((device, index) => ({
    id: `demo-warranty-${101 + index}`,
    coverage_type: 'SELLER',
    item_category: 'CPE',
    asset_id: null,
    product_id: device.product_id ?? null,
    device_record_id: device.id,
    product_name: device.product_name,
    serial_number: device.device_serial,
    branch_id: device.branch_id,
    party_name: device.customer_name,
    start_date_ad: device.issued_date_ad,
    start_date_bs: device.issued_date_bs,
    end_date_ad: addMonths(String(device.issued_date_ad), 12),
    end_date_bs: bsOn(addMonths(String(device.issued_date_ad), 12)),
    start_basis: 'SALE_DATE',
    term_months: 12,
    source_type: 'SALE',
    source_id: device.id,
    source_number: device.purchase_bill_ref,
    is_current: true,
    is_demo: true,
    created_by: SEED,
  }));

  // Vendor cover on the fixed assets the operations fixtures did not cover, so
  // the warranty register shows both coverage types on both item categories.
  const assetsWithoutVendorCover = (dataset.fixedAssets as any[]).slice(4);
  for (const asset of assetsWithoutVendorCover) {
    const start = String(asset.acquisitionDateAD ?? '2025-08-01').slice(0, 10);
    warranties.push({
      id: `demo-warranty-2${String(warranties.length).padStart(2, '0')}`,
      coverage_type: 'VENDOR',
      item_category: 'FIXED_ASSET',
      asset_id: asset.id,
      product_id: null,
      device_record_id: null,
      product_name: asset.name,
      serial_number: asset.tagNumber,
      branch_id: asset.branchId,
      party_name: 'Demo Equipment Supplier',
      start_date_ad: start,
      start_date_bs: bsOn(start),
      end_date_ad: addMonths(start, 24),
      end_date_bs: bsOn(addMonths(start, 24)),
      start_basis: 'ACQUISITION_DATE',
      term_months: 24,
      source_type: 'MANUAL',
      source_id: asset.id,
      source_number: asset.tagNumber,
      is_current: true,
      is_demo: true,
      created_by: SEED,
    });
  }

  // ---- warranty claims ---------------------------------------------------
  // Six units on the installed estate with a fault each, one per stage the
  // claims queue tabs over. Statuses follow the table's own CHECK list.
  const claimStages = [
    { status: 'REPORTED', resolution: null, note: 'Customer reports no sync light.' },
    { status: 'APPROVED', resolution: null, note: 'Bench test confirms a dead PON port.' },
    { status: 'SENT_TO_VENDOR', resolution: null, note: 'RMA raised with the vendor.' },
    { status: 'REPLACED', resolution: 'REPLACED', note: 'Unit swapped at the customer site.' },
    { status: 'CREDITED', resolution: 'CREDITED', note: 'Vendor credited the unit back.' },
    { status: 'CLOSED', resolution: 'REPAIRED', note: 'Firmware reflashed and returned.' },
  ] as const;

  const warrantyClaims: Row[] = [];
  const warrantyClaimEvents: Row[] = [];
  claimStages.forEach((stage, index) => {
    const warranty = warranties[index];
    const device = customerDevices[index];
    if (!warranty || !device) return;
    const reported = addDays(CPE_ISSUED_FROM, 40 + index * 5);
    const resolved =
      stage.status === 'REPLACED' || stage.status === 'CREDITED' || stage.status === 'CLOSED'
        ? addDays(reported, 6)
        : null;
    warrantyClaims.push({
      id: `demo-claim-${101 + index}`,
      claim_no: `WC-DEMO-${String(101 + index).padStart(3, '0')}`,
      branch_id: device.branch_id,
      coverage_id: warranty.id,
      coverage_type: warranty.coverage_type,
      customer_id: device.customer_id,
      customer_name: device.customer_name,
      serial_number: device.device_serial,
      product_id: warranty.product_id,
      product_name: warranty.product_name,
      reported_date_ad: reported,
      reported_date_bs: bsOn(reported),
      symptom: 'Optical link drops under load; the ONU resets when a second device joins.',
      status: stage.status,
      resolution: stage.resolution,
      vendor_name: stage.status === 'SENT_TO_VENDOR' || stage.status === 'CREDITED' ? 'Demo Equipment Supplier' : null,
      vendor_claim_ref: stage.status === 'CREDITED' ? `VR-DEMO-${101 + index}` : null,
      rma_reference: stage.status === 'SENT_TO_VENDOR' ? `RMA-DEMO-${101 + index}` : null,
      replacement_serial: stage.resolution === 'REPLACED' ? device.pon_serial : null,
      expected_credit: stage.status === 'CREDITED' ? 1800 : 0,
      received_credit: stage.status === 'CREDITED' ? 1800 : 0,
      resolved_date_ad: resolved,
      resolved_date_bs: resolved ? bsOn(resolved) : null,
      closed_date_ad: stage.status === 'CLOSED' ? resolved : null,
      closed_date_bs: stage.status === 'CLOSED' && resolved ? bsOn(resolved) : null,
      notes: stage.note,
      is_demo: true,
      created_by: SEED,
      updated_by: SEED,
    });
    warrantyClaimEvents.push({
      id: `demo-claim-event-${101 + index}-1`,
      claim_id: `demo-claim-${101 + index}`,
      from_status: null,
      status: 'REPORTED',
      note: 'Claim raised from the field app.',
      actor: SEED,
      created_at: `${reported}T06:30:00Z`,
    });
    if (stage.status !== 'REPORTED') {
      warrantyClaimEvents.push({
        id: `demo-claim-event-${101 + index}-2`,
        claim_id: `demo-claim-${101 + index}`,
        from_status: 'REPORTED',
        status: stage.status,
        note: stage.note,
        actor: SEED,
        created_at: `${resolved ?? addDays(reported, 3)}T09:15:00Z`,
      });
    }
  });

  // ---- price history -----------------------------------------------------
  // One recorded change per stocked product and price field, ending at the price
  // the product currently carries: the register shows a trail that reconciles.
  const stockedProducts = (dataset.products as any[])
    .filter((product) => Number(product.costPrice) > 0 && Number(product.sellingPrice) > 0)
    .slice(0, 12);
  const priceHistory: Row[] = stockedProducts.flatMap((product: any, index: number) => [
    {
      id: `demo-price-${101 + index}-cost`,
      product_id: product.id,
      field: 'COST_PRICE',
      old_value: Math.max(1, Number(product.costPrice) - 5),
      new_value: Number(product.costPrice),
      changed_by: SEED,
      changed_at: '2026-09-01T05:00:00Z',
    },
    {
      id: `demo-price-${101 + index}-sell`,
      product_id: product.id,
      field: 'SELLING_PRICE',
      old_value: Math.max(1, Number(product.sellingPrice) - 10),
      new_value: Number(product.sellingPrice),
      changed_by: SEED,
      changed_at: '2026-09-01T05:05:00Z',
    },
  ]);

  // ---- cheque register ---------------------------------------------------
  // Documents only: a cheque row records what arrived or was issued, and the
  // cash side is already in the seeded ledger, so nothing posts from here.
  const chequeCustomers = (dataset.customers as any[]).filter((customer) => customer.branchId === 'BR-KTM');
  const chequeInstruments: Row[] = [
    {
      id: 'demo-cheque-101',
      branch_id: 'BR-KTM',
      cheque_no: '000451',
      cheque_date_ad: '2026-09-10',
      cheque_date_bs: bsOn('2026-09-10'),
      direction: 'RECEIVED',
      party: chequeCustomers[0]?.customerName ?? 'Demo Customer',
      bank_name: 'Nabil Bank',
      amount: 4500,
      status: 'CLEARED',
      memo: 'Part payment against the fibre install invoice.',
      source_doc_type: 'SALES_INVOICE',
      source_doc_id: null,
      source_doc_no: 'INV-KTM-DEMO-001',
      cleared_on: '2026-09-14',
      cancel_reason: null,
      cancelled_on: null,
      created_by: SEED,
    },
    {
      id: 'demo-cheque-102',
      branch_id: 'BR-KTM',
      cheque_no: '000452',
      cheque_date_ad: '2026-09-18',
      cheque_date_bs: bsOn('2026-09-18'),
      direction: 'RECEIVED',
      party: chequeCustomers[1]?.customerName ?? 'Demo Customer',
      bank_name: 'Nabil Bank',
      amount: 2750,
      status: 'UNCLEARED',
      memo: 'Post-dated cheque held in the till.',
      source_doc_type: 'SALES_INVOICE',
      source_doc_id: null,
      source_doc_no: 'INV-KTM-DEMO-004',
      cleared_on: null,
      cancel_reason: null,
      cancelled_on: null,
      created_by: SEED,
    },
    {
      id: 'demo-cheque-103',
      branch_id: 'BR-KTM',
      cheque_no: '000453',
      cheque_date_ad: '2026-10-02',
      cheque_date_bs: bsOn('2026-10-02'),
      direction: 'RECEIVED',
      party: chequeCustomers[2]?.customerName ?? 'Demo Customer',
      bank_name: 'Nabil Bank',
      amount: 1200,
      status: 'CANCELLED',
      memo: 'Bounced on presentation; the customer paid by transfer instead.',
      source_doc_type: 'SALES_INVOICE',
      source_doc_id: null,
      source_doc_no: null,
      cleared_on: null,
      cancel_reason: 'Dishonoured by the bank',
      cancelled_on: '2026-10-06',
      created_by: SEED,
    },
    {
      id: 'demo-cheque-104',
      branch_id: 'BR-KTM',
      cheque_no: '000911',
      cheque_date_ad: '2026-10-11',
      cheque_date_bs: bsOn('2026-10-11'),
      direction: 'ISSUED',
      party: 'Demo Equipment Supplier',
      bank_name: 'Nabil Bank',
      amount: 15000,
      status: 'CLEARED',
      memo: 'Supplier settlement for the September purchase.',
      source_doc_type: 'PURCHASE_INVOICE',
      source_doc_id: null,
      source_doc_no: 'PI-KTM-202607190004',
      cleared_on: '2026-10-14',
      cancel_reason: null,
      cancelled_on: null,
      created_by: SEED,
    },
    {
      id: 'demo-cheque-105',
      branch_id: 'BR-KTM',
      cheque_no: '000912',
      cheque_date_ad: '2026-11-05',
      cheque_date_bs: bsOn('2026-11-05'),
      direction: 'ISSUED',
      party: 'Demo Equipment Supplier',
      bank_name: 'Nabil Bank',
      amount: 8200,
      status: 'UNCLEARED',
      memo: 'Handed to the supplier’s collection desk.',
      source_doc_type: 'PURCHASE_INVOICE',
      source_doc_id: null,
      source_doc_no: null,
      cleared_on: null,
      cancel_reason: null,
      cancelled_on: null,
      created_by: SEED,
    },
    {
      id: 'demo-cheque-106',
      branch_id: 'BR-KTM',
      cheque_no: '000913',
      cheque_date_ad: '2026-11-19',
      cheque_date_bs: bsOn('2026-11-19'),
      direction: 'ISSUED',
      party: 'Demo Equipment Supplier',
      bank_name: 'Nabil Bank',
      amount: 5000,
      status: 'CANCELLED',
      memo: 'Cancelled after the supplier issued a revised bill.',
      source_doc_type: null,
      source_doc_id: null,
      source_doc_no: null,
      cleared_on: null,
      cancel_reason: 'Superseded by a revised purchase bill',
      cancelled_on: '2026-11-20',
      created_by: SEED,
    },
  ];

  // ---- party reconciliation ---------------------------------------------
  // A session copies the party's posted subledger for a period, so the lines are
  // taken from the entries the seed actually posted for that party: the
  // statement screen then reconciles against a real book instead of an invented
  // one, and copying them posts nothing.
  const reconciliationSessions: Row[] = [];
  const reconciliationLines: Row[] = [];
  const entries = dataset.subledgerEntries as any[];
  const sessionFor = (partyType: 'CUSTOMER' | 'SUPPLIER', id: string, partyName: string, branchId: string, index: number) => {
    const rows = entries
      .filter((entry) => entry.partyId === id && String(entry.branchId) === branchId)
      .slice(0, 4);
    if (rows.length === 0) return;
    const dates = rows.map((entry) => String(entry.entryDateAD).slice(0, 10)).sort();
    const from = dates[0];
    const to = dates[dates.length - 1];
    const sessionId = `demo-reconciliation-${101 + index}`;
    reconciliationSessions.push({
      id: sessionId,
      party_type: partyType,
      party_id: id,
      party_name: partyName,
      branch_id: branchId,
      from_date_ad: from,
      from_date_bs: bsOn(from),
      to_date_ad: to,
      to_date_bs: bsOn(to),
      statement_closing_balance: null,
      notes:
        partyType === 'CUSTOMER'
          ? 'Demo reconciliation of the customer book against the statement they sent.'
          : 'Demo reconciliation of the supplier book against the statement they sent.',
      status: 'OPEN',
      created_by: SEED,
    });
    rows.forEach((entry, lineIndex) => {
      const entryDate = String(entry.entryDateAD).slice(0, 10);
      reconciliationLines.push({
        id: `${sessionId}-line-${lineIndex + 1}`,
        session_id: sessionId,
        sort_order: lineIndex + 1,
        entry_date_ad: entryDate,
        entry_date_bs: bsOn(entryDate),
        reference: `SUB-DEMO-${String(lineIndex + 1).padStart(3, '0')}`,
        particulars:
          partyType === 'CUSTOMER' ? 'Posted customer ledger entry' : 'Posted supplier ledger entry',
        debit: Number(entry.debit ?? 0),
        credit: Number(entry.credit ?? 0),
        matched: lineIndex === 0,
        note: null,
      });
    });
  };

  const arCustomer = (dataset.customers as any[]).find((customer) =>
    entries.some((entry) => entry.partyId === customer.id)
  );
  if (arCustomer) {
    sessionFor('CUSTOMER', arCustomer.id, arCustomer.customerName, arCustomer.branchId, 0);
  }
  const apSupplier = (dataset.suppliers as any[]).find((supplier) =>
    entries.some((entry) => entry.partyId === supplier.id)
  );
  if (apSupplier) {
    sessionFor('SUPPLIER', apSupplier.id, apSupplier.name ?? apSupplier.supplierName, apSupplier.branchId ?? 'BR-KTM', 1);
  }

  // ---- asset lifecycle ---------------------------------------------------
  // Events staged by somebody in the field and waiting for review: the approval
  // queue has work, and nothing has been applied, so no journal and no stock
  // movement exists for them yet.
  const assetEvents: Row[] = (dataset.fixedAssets as any[]).slice(0, 3).map((asset, index) => {
    const occurred = addDays('2026-11-10', index * 4);
    const eventTypes = ['INSTALL', 'TRANSFER', 'RETURN'] as const;
    return {
      id: `aaaaaaaa-0000-4000-8000-0000000001${String(index + 1).padStart(2, '0')}`,
      event_type: eventTypes[index],
      review_kind: 'LIFECYCLE',
      status: 'PENDING_REVIEW',
      asset_id: asset.id,
      device_serial: asset.tagNumber,
      product_id: null,
      branch_id: asset.branchId,
      work_order_id: null,
      customer_id: null,
      technician_id: null,
      from_location_kind: null,
      from_location_id: null,
      to_location_kind: index === 0 ? 'BRANCH' : null,
      to_location_id: index === 0 ? asset.branchId : null,
      occurred_on_ad: occurred,
      occurred_on_bs: bsOn(occurred),
      quantity: 1,
      unit_cost: 3000,
      prior_event_id: null,
      original_install_date_ad: null,
      original_install_date_bs: null,
      warranty_end_date_ad: null,
      warranty_end_date_bs: null,
      source: 'WEB',
      source_ref: 'seed:verify',
      idempotency_key: `demo-lifecycle-${101 + index}`,
      requested_by: SEED,
      reviewed_by: null,
      reviewed_at: null,
      review_note: null,
      rejection_reason: null,
      applied_at: null,
      journal_id: null,
      last_error: null,
    };
  });

  return {
    customerDevices,
    warranties,
    warrantyClaims,
    warrantyClaimEvents,
    priceHistory,
    chequeInstruments,
    reconciliationSessions,
    reconciliationLines,
    assetEvents,
  };
}

export async function applyDemoDepthFixtures(
  client: any,
  dataset: VerificationDataset
): Promise<Record<string, number>> {
  const fixtures = buildDemoDepthFixtures(dataset);
  const summary: Record<string, number> = {};
  const put = async (key: string, table: string, columns: string[], rows: Row[]) => {
    summary[key] = rows.length;
    await insertRows(client, table, columns, rows);
  };

  await put('demoDepthDevices', 'customer_device_records',
    ['id', 'customer_id', 'customer_name', 'customer_code', 'branch_id', 'product_name', 'device_serial',
      'pon_serial', 'mac_address', 'issued_date_ad', 'issued_date_bs', 'fiscal_year_id', 'purchase_bill_ref',
      'installation_address', 'status', 'notes', 'is_demo', 'created_by'],
    fixtures.customerDevices);
  await put('demoDepthWarranties', 'warranty_coverages',
    ['id', 'coverage_type', 'item_category', 'asset_id', 'product_id', 'device_record_id', 'product_name',
      'serial_number', 'branch_id', 'party_name', 'start_date_ad', 'start_date_bs', 'end_date_ad', 'end_date_bs',
      'start_basis', 'term_months', 'source_type', 'source_id', 'source_number', 'is_current', 'is_demo', 'created_by'],
    fixtures.warranties);
  await put('demoDepthClaims', 'warranty_claims',
    ['id', 'claim_no', 'branch_id', 'coverage_id', 'coverage_type', 'customer_id', 'customer_name',
      'serial_number', 'product_id', 'product_name', 'reported_date_ad', 'reported_date_bs', 'symptom',
      'status', 'resolution', 'vendor_name', 'vendor_claim_ref', 'rma_reference', 'replacement_serial',
      'expected_credit', 'received_credit', 'resolved_date_ad', 'resolved_date_bs', 'closed_date_ad',
      'closed_date_bs', 'notes', 'is_demo', 'created_by', 'updated_by'],
    fixtures.warrantyClaims);
  await put('demoDepthClaimEvents', 'warranty_claim_events',
    ['id', 'claim_id', 'from_status', 'status', 'note', 'actor', 'created_at'],
    fixtures.warrantyClaimEvents);
  await put('demoDepthPriceHistory', 'product_price_history',
    ['id', 'product_id', 'field', 'old_value', 'new_value', 'changed_by', 'changed_at'],
    fixtures.priceHistory);
  await put('demoDepthCheques', 'cheque_instruments',
    ['id', 'branch_id', 'cheque_no', 'cheque_date_ad', 'cheque_date_bs', 'direction', 'party', 'bank_name',
      'amount', 'status', 'memo', 'source_doc_type', 'source_doc_id', 'source_doc_no', 'cleared_on',
      'cancel_reason', 'cancelled_on', 'created_by'],
    fixtures.chequeInstruments);
  await put('demoDepthReconciliationSessions', 'party_reconciliation_sessions',
    ['id', 'party_type', 'party_id', 'party_name', 'branch_id', 'from_date_ad', 'from_date_bs', 'to_date_ad',
      'to_date_bs', 'statement_closing_balance', 'notes', 'status', 'created_by'],
    fixtures.reconciliationSessions);
  await put('demoDepthReconciliationLines', 'party_reconciliation_lines',
    ['id', 'session_id', 'sort_order', 'entry_date_ad', 'entry_date_bs', 'reference', 'particulars', 'debit',
      'credit', 'matched', 'note'],
    fixtures.reconciliationLines);
  await put('demoDepthAssetEvents', 'asset_lifecycle_events',
    ['id', 'event_type', 'review_kind', 'status', 'asset_id', 'device_serial', 'product_id', 'branch_id',
      'work_order_id', 'customer_id', 'technician_id', 'from_location_kind', 'from_location_id',
      'to_location_kind', 'to_location_id', 'occurred_on_ad', 'occurred_on_bs', 'quantity', 'unit_cost',
      'prior_event_id', 'original_install_date_ad', 'original_install_date_bs', 'warranty_end_date_ad',
      'warranty_end_date_bs', 'source', 'source_ref', 'idempotency_key', 'requested_by', 'reviewed_by',
      'reviewed_at', 'review_note', 'rejection_reason', 'applied_at', 'journal_id', 'last_error'],
    fixtures.assetEvents);

  return summary;
}
