/**
 * Masterdata controller — HTTP orchestration for the masterdata domain.
 * Routes forward here; every handler returns a promise whose rejection is
 * forwarded to the central error middleware by the route forwarder.
 * Response bodies and status codes are preserved verbatim from the
 * original route handlers.
 */
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { getPgConnected, pgPool, uomList, setUomList, withReplaced, withAppended, logAuditEvent, locationRecords, setLocationRecords, withPrepended, suppliers, setSuppliers, products, setProducts, branches, setInventoryStock, inventoryStock, categories, setCategories, productGroups, setProductGroups, broadcastChange, customerMasterRecords, customerDeviceRecords, setCustomerMasterRecords, withTransaction, companyProfile } from '../app';
import { readCatalog, invalidateCatalog } from '../state/catalogCache';
import {
  PRODUCT_PRICE_HISTORY_INSERT_SQL,
  PRODUCT_PRICE_HISTORY_SELECT_SQL,
} from '../models/masterdata.repo';
import { defaultVatRateFor } from '../utils/money';
import { itemCodeComparisonKey, nextItemCode, normaliseItemCode } from '../services/itemCode.service';
import { warrantyTermError } from '../../../shared/warrantyTerm';
import { findAreaById, findSalesAgentById } from './salesMasters.controller';
import { decodeKeysetCursor, encodeKeysetCursor } from '../utils/keysetCursor';
import { requireLargeTableScope } from '../utils/keysetCursor';
import { keysetLimit } from '../utils/keysetCursor';

/**
 * Customers carry the sales dimensions as defaults. Resolve them here so an
 * unknown id is a 400 naming the field instead of a raw FK error from the
 * insert; `null` clears a default deliberately.
 */
async function customerSalesDimensionError(body: Record<string, any>): Promise<string | null> {
  if (body.areaId && !(await findAreaById(String(body.areaId)))) {
    return 'The selected sales area was not found.';
  }
  if (body.agentId && !(await findSalesAgentById(String(body.agentId)))) {
    return 'The selected sales agent was not found.';
  }
  return null;
}

/**
 * VAT rate for a product being created: the submitted value wins — including
 * 0, which means "VAT exempt" — and only a missing/non-numeric value falls
 * back to the company-configured default (company_profile.default_tax_rate,
 * 13% statutory VAT when unset).
 */
function taxRateOrDefault(submitted: unknown): number {
  const rate = Number(submitted);
  return Number.isFinite(rate) && rate >= 0 ? rate : defaultVatRateFor(companyProfile);
}

// ---------------------------------------------------------------------------
// Product group resolution (product_groups master data)
// ---------------------------------------------------------------------------

const PRODUCT_GROUP_BEHAVIORS: readonly ProductGroupBehavior[] = ['STOCK_ITEM', 'CONSUMABLE', 'FIXED_ASSET'];

/** Case-insensitive lookup by name or code among the managed groups. */
function findProductGroup(value: unknown): ProductGroup | undefined {
  const clean = String(value ?? '').trim().toLowerCase();
  if (!clean) return undefined;
  return productGroups.find((g) => g.name.toLowerCase() === clean || g.code.toLowerCase() === clean);
}

function defaultProductGroup(): ProductGroup | undefined {
  return productGroups.find((g) => g.active && g.behavior === 'STOCK_ITEM') || productGroups.find((g) => g.active);
}

/**
 * Resolves the group a product write may use. A product already in a retired
 * group stays editable (it can be renamed or reclassified), but a NEW
 * assignment to a retired or unknown group is refused — the caller returns 400
 * instead of letting the foreign key surface as a 500.
 */
function resolveProductGroupForWrite(
  submitted: unknown,
  currentName?: string
): { group?: ProductGroup; error?: string } {
  const clean = String(submitted ?? '').trim();
  const candidate = clean
    ? findProductGroup(clean)
    : currentName
      ? findProductGroup(currentName)
      : defaultProductGroup();
  if (!candidate) {
    return {
      error: clean
        ? `Unknown product group '${clean}'. Add it in Product Group Management first.`
        : 'No product group is configured. Add one in Product Group Management first.',
    };
  }
  const isCurrent = currentName
    ? candidate.name.toLowerCase() === String(currentName).trim().toLowerCase()
    : false;
  if (!candidate.active && !isCurrent) {
    return { error: `Product group '${candidate.name}' is retired. Pick an active group.` };
  }
  return { group: candidate };
}

/**
 * Resolves a product's unit to a row in the `uom` table, creating it first when
 * the value only arrives through a CSV import (the UI offers the table's own
 * symbols). Additive and audited: an unused unit row is harmless, while a
 * rejected import row loses the operator's data.
 */
const UNIT_TYPE_BY_SYMBOL: Record<string, UnitOfMeasure['type']> = {
  MTR: 'Length', METER: 'Length', KM: 'Length', CM: 'Length', FT: 'Length',
  KG: 'Weight', GM: 'Weight', LTR: 'Volume', ML: 'Volume',
  BOX: 'Package', ROLL: 'Package', BAG: 'Package', BUNDLE: 'Package', CARTON: 'Package',
  SET: 'Count', PCS: 'Count', PAIR: 'Count', UNIT: 'Count',
};

/**
 * Category is curated master data: a product may only reference a category
 * that already exists. The old helper CREATED the row from whatever a product
 * save carried, so a typo in a CSV became a permanent master record with a
 * generated code. An unknown name is now a 400 naming the field.
 */
function resolveCategoryForWrite(submitted: unknown): { name?: string; error?: string } {
  const clean = String(submitted ?? '').trim();
  if (!clean) return { error: 'Category is required.' };
  const existing = categories.find((c) => (c.name || '').trim().toLowerCase() === clean.toLowerCase());
  if (!existing) {
    return { error: `'${clean}' is not a category. Add it in Category Management first.` };
  }
  return { name: existing.name };
}

const DEPRECIATION_METHODS = ['STRAIGHT_LINE', 'DECLINING_BALANCE', 'WRITTEN_DOWN_VALUE'] as const;

type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];

interface DepreciationValues {
  method: DepreciationMethod;
  rate: number;
  life: number;
  salvage: number;
}

/**
 * Depreciation only means something for a FIXED_ASSET group, so every other
 * behaviour clears the four columns. Bounds mirror the SKU form and the
 * products.salvage_value_percent CHECK: an out-of-range value is a 400 naming
 * the field, never a 500 from the database. A field the caller omits keeps its
 * stored value (the warranty-term rule), so an API client that only changes the
 * rate cannot reset the method or the useful life.
 */
function depreciationForWrite(
  body: Record<string, any>,
  behavior: ProductGroupBehavior,
  stored?: DepreciationValues
): { values?: DepreciationValues; error?: string; field?: string } {
  if (behavior !== 'FIXED_ASSET') return { values: undefined };

  const method = String(body.depreciationMethod ?? stored?.method ?? 'STRAIGHT_LINE');
  if (!(DEPRECIATION_METHODS as readonly string[]).includes(method)) {
    return { error: `Unknown depreciation method '${method}'.`, field: 'depreciationMethod' };
  }
  const rate = Number(body.depreciationRate ?? stored?.rate ?? 15);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    return { error: 'Depreciation rate must be between 0 and 100.', field: 'depreciationRate' };
  }
  const life = Number(body.usefulLifeYears ?? stored?.life ?? 5);
  if (!Number.isFinite(life) || life < 1 || life > 100) {
    return { error: 'Useful life must be between 1 and 100 years.', field: 'usefulLifeYears' };
  }
  const salvage = Number(body.salvageValuePercent ?? stored?.salvage ?? 10);
  if (!Number.isFinite(salvage) || salvage < 0 || salvage > 100) {
    return { error: 'Salvage value must be between 0 and 100 percent.', field: 'salvageValuePercent' };
  }
  return { values: { method: method as DepreciationMethod, rate, life: Math.trunc(life), salvage } };
}

async function ensureUnitSymbol(req: any, submitted: unknown): Promise<string> {
  const clean = String(submitted ?? '').trim();
  if (!clean) return '';
  const existing = uomList.find(
    (u) => (u.symbol || '').toLowerCase() === clean.toLowerCase() || (u.name || '').toLowerCase() === clean.toLowerCase()
  );
  if (existing) return existing.symbol;

  const created: UnitOfMeasure = {
    id: `uom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: clean,
    symbol: clean,
    type: UNIT_TYPE_BY_SYMBOL[clean.toUpperCase()] || 'Count',
    isBaseUnit: false,
  };
  setUomList(withAppended(uomList, created));
  if (getPgConnected()) await pgPool.query(UOM_UPSERT_SQL, upsertUomParams(created));
  await logAuditEvent(req, 'CREATE_UOM', 'MASTER_DATA', `Created unit of measure ${created.name} (${created.symbol}) from a product save`);
  broadcastChange({ type: 'MASTER_DATA_UPDATED', entity: 'MASTER_DATA' });
  return created.symbol;
}
import { UnitOfMeasure, LocationRecord, Supplier, Category, CustomerRecord, ProductGroup, ProductGroupBehavior } from '../../../client/src/types';
import {
  UOM_SELECT, UOM_UPSERT_SQL, upsertUomParams, UOM_UPDATE_SQL, updateUomParams, UOM_DELETE_SQL,
  buildLocationSelectSql, LOCATION_UPSERT_SQL, locationParams, LOCATION_DELETE_SQL,
  SUPPLIER_SELECT, SUPPLIER_UPSERT_SQL, supplierUpsertParams, SUPPLIER_UPDATE_SQL, supplierUpdateParams, SUPPLIER_DELETE_SQL,
  PRODUCT_SELECT, buildProductListSql, PRODUCT_UPSERT_SQL, productUpsertParams, PRODUCT_UPDATE_SQL, productUpdateParams, PRODUCT_DELETE_SQL, STOCK_INIT_SQL, stockInitParams, reorderLevel,
  CATEGORY_SELECT, CATEGORY_UPSERT_SQL, categoryUpsertParams, CATEGORY_UPDATE_SQL, categoryUpdateParams, CATEGORY_DELETE_SQL, PRODUCT_CATEGORY_RENAME_SQL,
  PRODUCT_GROUP_SELECT, PRODUCT_GROUP_UPSERT_SQL, productGroupUpsertParams, PRODUCT_GROUP_UPDATE_SQL, productGroupUpdateParams, PRODUCT_GROUP_DELETE_SQL,
  buildCustomerListQuery, buildCustomerListAggregateQuery, normalizeCustomerPaging, CUSTOMER_UPSERT_SQL, customerUpsertParams,
  CUSTOMER_UPDATE_BY_ID_OR_CODE_SQL, customerUpdateByIdOrCodeParams, CUSTOMER_DELETE_BY_ID_OR_CODE_SQL,
  CUSTOMER_FIND_BY_ID_OR_CODE_SQL, CUSTOMER_COUNT_SQL,
} from '../models/masterdata.repo';
import { customerKpiCacheKey, getCustomerKpis, invalidateCustomerKpis } from '../services/customerKpiCache';
import { ensurePartySubledgerBook, type PartyLedgerBookAssignment } from '../services/partyLedgerBook.service';
/** Forwarded from masterdata.routes.ts (get_uom). */
export async function get_uom(req: any, res: Response): Promise<any> {
if (getPgConnected()) {
    try {
      const r = await pgPool.query(UOM_SELECT);
      res.json(r.rows);
      return;
    } catch (err) {
      console.error('Error fetching UOM from DB:', err);
    }
  }
  res.json(uomList);

}

/** Forwarded from masterdata.routes.ts (post_uom). */
export async function post_uom(req: any, res: Response): Promise<any> {
try {
    const newUom: UnitOfMeasure = {
      id: req.body.id || `uom-${Date.now()}`,
      name: req.body.name || 'Unit',
      symbol: req.body.symbol || 'Unit',
      type: req.body.type || 'Count',
      isBaseUnit: Boolean(req.body.isBaseUnit),
    };
    const idx = uomList.findIndex((u) => u.id === newUom.id || u.name === newUom.name);
    setUomList(idx >= 0 ? withReplaced(uomList, idx, newUom) : withAppended(uomList, newUom));

    if (getPgConnected()) {
      await pgPool.query(UOM_UPSERT_SQL, upsertUomParams(newUom));
    }
    await logAuditEvent(req, 'CREATE_UOM', 'MASTER_DATA', `Created/updated Unit of Measure ${newUom.name} (${newUom.symbol})`);
    res.status(201).json(newUom);
  } catch (err: any) {
    console.error('Error creating UOM:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id). */
export async function put_Id(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const idx = uomList.findIndex((u) => u.id === id);
    if (idx >= 0) setUomList(withReplaced(uomList, idx, { ...uomList[idx], ...req.body }));
    const uom = uomList[idx] || req.body;

    if (getPgConnected()) {
      await pgPool.query(UOM_UPDATE_SQL, updateUomParams(uom, id));
    }
    await logAuditEvent(req, 'UPDATE_UOM', 'MASTER_DATA', `Updated UOM ${uom.name}`);
    res.json(uom);
  } catch (err: any) {
    console.error('Error updating UOM:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_Id). */
export async function delete_Id(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const uom = uomList.find((u) => u.id === id);
    setUomList(uomList.filter((u) => u.id !== id));

    if (getPgConnected()) {
      await pgPool.query(UOM_DELETE_SQL, [id]);
    }
    await logAuditEvent(req, 'DELETE_UOM', 'MASTER_DATA', `Deleted UOM ${uom?.name || id}`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting UOM:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (get_locations). */
export async function get_locations(req: any, res: Response): Promise<any> {
const { branchId } = req.query;
  if (getPgConnected()) {
    try {
      // SCALE-3: a catalog read is served from Redis, not PostgreSQL, on the
      // pooled configuration. A write bumps the namespace version before it
      // responds, so the writer's own next read misses; the TTL is the enforced
      // staleness bound (`CATALOG_CACHE_TTL_MS`).
      const { value } = await readCatalog(
        'locations',
        branchId ? String(branchId) : 'ALL',
        async () => {
          const { sql: q, params } = buildLocationSelectSql(branchId);
          const r = await pgPool.query(q, params as any[]);
          return r.rows;
        }
      );
      res.json(value);
      return;
    } catch (err) {
      console.error('Error fetching locations from DB:', err);
    }
  }
  let list = locationRecords;
  if (branchId && branchId !== 'ALL') list = list.filter((l) => l.branchId === branchId);
  res.json(list);

}

/** Forwarded from masterdata.routes.ts (post_locations). */
export async function post_locations(req: any, res: Response): Promise<any> {
try {
    const newLoc: LocationRecord = {
      // A generated id must not collide: the upsert treats an existing id as an
      // update, so a 4-digit random code could silently overwrite another
      // location (two concurrent creates landed on one row).
      id: req.body.id || `LOC-${randomUUID().slice(0, 8).toUpperCase()}`,

      name: req.body.name || 'New Location',
      type: req.body.type || 'POP_SERVER_ROOM',
      branchId: req.body.branchId || 'WH001',
      address: req.body.address || '',
      coordinates: req.body.coordinates || { latitude: 0, longitude: 0 },
      contactPerson: req.body.contactPerson || '',
      contactPhone: req.body.contactPhone || '',
      notes: req.body.notes || '',
      activeAssetsCount: req.body.activeAssetsCount || 0,
    };
    const idx = locationRecords.findIndex((l) => l.id === newLoc.id);
    setLocationRecords(idx >= 0 ? withReplaced(locationRecords, idx, newLoc) : withPrepended(locationRecords, newLoc));

    if (getPgConnected()) {
      await pgPool.query(LOCATION_UPSERT_SQL, locationParams(newLoc));
    }
    // The row is committed: make every cached catalog read miss before replying.
    await invalidateCatalog('locations');
    await logAuditEvent(req, 'CREATE_LOCATION', 'MASTER_DATA', `Created/updated location ${newLoc.name} (${newLoc.id})`, newLoc.branchId);
    res.status(201).json(newLoc);
  } catch (err: any) {
    console.error('Error creating location:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id2). */
/** Forwarded from masterdata.routes.ts (delete_Id2). */
export async function delete_Id2(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const loc = locationRecords.find((l) => l.id === id);
    setLocationRecords(locationRecords.filter((l) => l.id !== id));

    if (getPgConnected()) {
      await pgPool.query(LOCATION_DELETE_SQL, [id]);
    }
    await invalidateCatalog('locations');
    await logAuditEvent(req, 'DELETE_LOCATION', 'MASTER_DATA', `Deleted location ${loc?.name || id}`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting location:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (get_suppliers). */
export async function get_suppliers(req: any, res: Response): Promise<any> {
if (getPgConnected()) {
    try {
      const r = await pgPool.query(SUPPLIER_SELECT);
      res.json(r.rows);
      return;
    } catch (err) {
      console.error('Error querying suppliers from DB:', err);
    }
  }
  res.json(suppliers);

}

/** Forwarded from masterdata.routes.ts (post_suppliers). */
export async function post_suppliers(req: any, res: Response): Promise<any> {
try {
    const newSupplier: Supplier = {
      id: req.body.id || `sup-${Date.now()}`,
      supplierCode: req.body.supplierCode || `SUP-${Math.floor(1000 + Math.random() * 9000)}`,
      name: req.body.name || 'New Supplier',
      contactPerson: req.body.contactPerson || '',
      phone: req.body.phone || '',
      email: req.body.email || '',
      address: req.body.address || '',
      panVatNumber: req.body.panVatNumber || '',
      billTermsId: req.body.billTermsId || null,
      rating: Number(req.body.rating) || 5.0,
      status: req.body.status || 'ACTIVE',
    } as any;
    setSuppliers(withAppended(suppliers, newSupplier));

    let ledgerBook: PartyLedgerBookAssignment | null = null;
    let ledgerWarning: string | null = null;
    if (getPgConnected()) {
      const sup = newSupplier as any;
      await pgPool.query(SUPPLIER_UPSERT_SQL, supplierUpsertParams(sup));
      try {
        const assigned = await ensurePartySubledgerBook(pgPool, {
          type: 'SUPPLIER',
          partyId: newSupplier.id,
          partyName: newSupplier.name,
          partyCode: newSupplier.supplierCode,
        });
        ledgerBook = assigned.book;
        ledgerWarning = assigned.warning;
      } catch (err) {
        console.error('Supplier ledger book assignment failed:', err);
        ledgerWarning = `Supplier saved, but its ledger book could not be created. Check Finance → Chart of Accounts.`;
      }
    }
    await logAuditEvent(
      req,
      'CREATE_SUPPLIER',
      'MASTER_DATA',
      `Created new supplier ${newSupplier.name}${ledgerBook ? ` with ledger book ${ledgerBook.code} under ${ledgerBook.controlAccountCode}` : ''}`
    );
    res.status(201).json({ ...newSupplier, ledgerBook, ledgerWarning });
  } catch (err: any) {
    console.error('Error creating supplier:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id3). */
export async function put_Id3(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const idx = suppliers.findIndex((s) => s.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Supplier not found' });
    setSuppliers(withReplaced(suppliers, idx, { ...suppliers[idx], ...req.body }));
    const sup = suppliers[idx] as any;

    if (getPgConnected()) {
      await pgPool.query(SUPPLIER_UPDATE_SQL, supplierUpdateParams(sup, id));
    }
    await logAuditEvent(req, 'UPDATE_SUPPLIER', 'MASTER_DATA', `Updated supplier ${sup.name} (${id})`);
    res.json(sup);
  } catch (err: any) {
    console.error('Error updating supplier:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_Id3). */
export async function delete_Id3(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const sup = suppliers.find((s) => s.id === id);
    setSuppliers(suppliers.filter((s) => s.id !== id));

    if (getPgConnected()) {
      await pgPool.query(SUPPLIER_DELETE_SQL, [id]);
    }
    await logAuditEvent(req, 'DELETE_SUPPLIER', 'MASTER_DATA', `Deleted supplier ${sup?.name || id}`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting supplier:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (get_products). */
/** Largest page `GET /api/products?limit=` will serve; larger asks are clamped. */
export const PRODUCT_PAGE_MAX = 500;
/** Page size an offset-only request gets. */
export const PRODUCT_PAGE_DEFAULT = 100;

/**
 * GET /api/products — the catalogue, or one page of it (finding 3).
 *
 * A request with no `limit`/`offset` answers the same bare array as before, so
 * every existing caller (the Product Master screen, the POS-style pickers, the
 * imports) is unchanged. A request WITH them answers
 * `{ data, limit, offset }`, ordered `created_at DESC` — the ordering the query
 * always used — now backed by `idx_products_created_at_id`.
 */
export async function get_products(req: any, res: Response): Promise<any> {
  const wantsPage = req.query?.limit !== undefined || req.query?.offset !== undefined;
  const clampedLimit = Math.min(
    PRODUCT_PAGE_MAX,
    Math.max(1, Math.trunc(Number(req.query?.limit) || PRODUCT_PAGE_DEFAULT))
  );
  const clampedOffset = Math.max(0, Math.trunc(Number(req.query?.offset) || 0));
  const page = wantsPage ? { limit: clampedLimit, offset: clampedOffset } : undefined;
  if (getPgConnected()) {
    try {
      const r = await pgPool.query(buildProductListSql(page));
      res.json(page ? { data: r.rows, limit: page.limit, offset: page.offset } : r.rows);
      return;
    } catch (err) {
      console.error('Error fetching products from DB:', err);
    }
  }
  if (page) {
    res.json({
      data: products.slice(page.offset, page.offset + page.limit),
      limit: page.limit,
      offset: page.offset,
    });
    return;
  }
  res.json(products);

}

/**
 * WTY-3: warranty defaults are whole months, 0..120. 0 means "no warranty"
 * and suppresses coverage creation; anything non-integral is a 400, not a
 * silently clamped value. The rule itself is shared with the product form.
 */
function warrantyMonthsOrError(value: unknown): { months?: number; error?: string } {
  if (value === undefined || value === null || value === '') return { months: 12 };
  const error = warrantyTermError(value);
  if (error) return { error };
  return { months: Number(value) };
}

/** Forwarded from masterdata.routes.ts (post_products). */
export async function post_products(req: any, res: Response): Promise<any> {
  // Snapshot the operational cache before any write: it is mutated ahead of the
  // transaction, so a failed insert must not leave a phantom SKU behind (the
  // operator's retry would then be refused as a duplicate of a product that was
  // never stored).
  const productsBefore = products;
  const stockBefore = inventoryStock;
try {
    const name = String(req.body.name ?? '').trim();
    if (!name) return res.status(400).json({ message: 'Product name is required.' });
    const vendorTerm = warrantyMonthsOrError(req.body.vendorWarrantyMonths);
    if (vendorTerm.error) return res.status(400).json({ message: vendorTerm.error });
    const sellerTerm = warrantyMonthsOrError(req.body.sellerWarrantyMonths);
    if (sellerTerm.error) return res.status(400).json({ message: sellerTerm.error });

    // Product group is curated master data: an unknown or retired name is a 400
    // here, never a foreign-key 500 from PostgreSQL.
    const resolvedGroup = resolveProductGroupForWrite(req.body.productGroup);
    if (!resolvedGroup.group) return res.status(400).json({ message: resolvedGroup.error });

    // Category is curated master data and must already exist; unit still
    // resolves through UoM (a CSV-only symbol is created there, which is
    // harmless because a unit carries no cross-screen lifecycle).
    const resolvedCategory = resolveCategoryForWrite(req.body.category);
    if (!resolvedCategory.name) {
      return res.status(400).json({ message: resolvedCategory.error, field: 'category' });
    }
    const category = resolvedCategory.name;

    // The item code is optional on create: a blank one is allocated by the
    // shared generator (sequence number + product-group prefix), so no save can
    // mint a timestamp or a random string. Comparison is trim+upper — exactly
    // what the database's normalised unique index enforces — because the
    // in-memory cache is only a cache and 'adp001' is the same code as 'ADP001'.
    const submittedItemCode = normaliseItemCode(req.body.sku);
    // Compared on the twin key, not just trim+upper: a code typed without its
    // padding (`CPE-123` for `CPE-000123`) names the same item and is refused
    // here instead of becoming a second catalogue row.
    if (
      submittedItemCode &&
      products.some((p) => itemCodeComparisonKey(p.sku) === itemCodeComparisonKey(submittedItemCode))
    ) {
      return res.status(400).json({
        message: `Item code '${submittedItemCode}' already exists. Choose a different code.`,
        field: 'sku',
      });
    }

    const depreciation = depreciationForWrite(req.body, resolvedGroup.group.behavior);
    if (depreciation.error) {
      return res.status(400).json({ message: depreciation.error, field: depreciation.field });
    }

    const unit = (await ensureUnitSymbol(req, req.body.unit)) || uomList[0]?.symbol || 'Pcs';

    // Everything except the id and sku, which an allocation attempt decides.
    const productFields = {
      // Optional, and never derived from the item code: a blank barcode stores
      // NULL, so the scanner matches a real vendor barcode or the code itself
      // and never a copy of one masquerading as the other.
      barcode: String(req.body.barcode ?? '').trim() || null,
      name,
      category,
      productGroup: resolvedGroup.group.name,
      unit,
      costPrice: Number(req.body.costPrice) || 0,
      sellingPrice: Number(req.body.sellingPrice) || 0,
      taxRate: taxRateOrDefault(req.body.taxRate),
      // 0 is a real reorder level ("never alert"), not "missing": fixed assets
      // and asset/fixed categories set it deliberately.
      minReorderLevel: reorderLevel(req.body.minReorderLevel),
      requiresSerialTracking: Boolean(req.body.requiresSerialTracking),
      trackingType: req.body.trackingType || 'QUANTITY_ONLY',
      description: req.body.description || '',
      vendorWarrantyMonths: vendorTerm.months,
      sellerWarrantyMonths: sellerTerm.months,
      status: req.body.status || 'ACTIVE',
      ...(depreciation.values
        ? {
            depreciationMethod: depreciation.values.method,
            depreciationRate: depreciation.values.rate,
            usefulLifeYears: depreciation.values.life,
            salvageValuePercent: depreciation.values.salvage,
          }
        : {}),
    };

    // One generator for every blank-code path (this create and the CSV import,
    // which posts blank codes to this same handler). A blank code is allocated
    // inside the attempt loop: a supplied code gets one attempt, while a
    // generated code retries with the next sequence number when the database
    // refuses the row (23505) because another write took that number between
    // the in-memory `taken` check and the insert. The operator typed no code,
    // so the save must not fail for that reason.
    const maxAttempts = submittedItemCode ? 1 : 5;
    let newProd: any = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Each attempt starts from the pre-request snapshot: the failed attempt
      // was rolled back and must not leave a phantom item in the cache.
      setProducts(productsBefore);
      setInventoryStock(stockBefore);
      const itemCode =
        submittedItemCode ||
        (await nextItemCode({
          groupName: resolvedGroup.group.name,
          behaviour: resolvedGroup.group.behavior,
          taken: (code) =>
            products.some((p) => itemCodeComparisonKey(p.sku) === itemCodeComparisonKey(code)),
        }));
      newProd = { id: `prod-${Date.now()}`, sku: itemCode, ...productFields };
      setProducts(withAppended(products, newProd));

      // Initialize 0 stock across all branches
      const newStockItems: any[] = [];
      branches.forEach((b) => {
        const stkItem = {
          id: `stk-${Date.now()}-${b.id}`,
          productId: newProd.id,
          branchId: b.id,
          quantityOnHand: 0,
          damagedQty: 0,
          reservedQty: 0,
          incomingQty: 0,
          averageCost: 0,
          minReorderLevel: newProd.minReorderLevel,
          lastUpdated: new Date().toISOString(),
        };
        setInventoryStock(withAppended(inventoryStock, stkItem));
        newStockItems.push(stkItem);
      });

      try {
        // PostgreSQL database insertion. Product row + per-branch zero-stock
        // rows commit atomically: a mid-loop failure would otherwise leave
        // stock rows referencing a product that was never inserted.
        if (getPgConnected()) {
          await withTransaction(async (client) => {
            await client.query(PRODUCT_UPSERT_SQL, productUpsertParams(newProd as any));

            for (const stk of newStockItems) {
              await client.query(STOCK_INIT_SQL, stockInitParams(stk));
            }
          });
        }
        break;
      } catch (err: any) {
        if (err?.code === '23505' && !submittedItemCode && attempt < maxAttempts) continue;
        throw err;
      }
    }
    await logAuditEvent(req, 'CREATE_PRODUCT', 'PRODUCTS', `Created new product item code ${newProd.sku} (${newProd.name}) - Price: NPR ${newProd.sellingPrice}`);
    res.status(201).json(newProd);
  } catch (err: any) {
    // Undo the pre-transaction cache writes (see the snapshot above).
    setProducts(productsBefore);
    setInventoryStock(stockBefore);
    // 23505 = unique violation from a write that slipped between the cache
    // check above and the insert. Name the column instead of the SQLSTATE.
    if (err?.code === '23505') {
      return res.status(400).json({
        message: 'That item code already exists. Choose a different code.',
        field: 'sku',
      });
    }
    console.error('Error creating product in database:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id4). */
/** One history row per price field the operator actually changed. */
async function recordProductPriceChanges(req: any, previous: any, next: any): Promise<void> {
  const actor = String(req.user?.email || req.user?.name || 'system').slice(0, 150);
  const changes: Array<{ field: string; oldValue: number; newValue: number }> = [];
  for (const [field, key] of [
    ['COST_PRICE', 'costPrice'],
    ['SELLING_PRICE', 'sellingPrice'],
  ] as const) {
    const before = Number(previous?.[key] ?? 0);
    const after = Number(next?.[key] ?? 0);
    if (before !== after) changes.push({ field, oldValue: before, newValue: after });
  }
  for (const change of changes) {
    await pgPool.query(PRODUCT_PRICE_HISTORY_INSERT_SQL, [
      `pph-${randomUUID()}`,
      next.id,
      change.field,
      change.oldValue,
      change.newValue,
      actor,
    ]);
  }
}

export async function put_Id4(req: any, res: Response): Promise<any> {
  // Snapshot the cache before any write: a refused update (for example a 23505
  // from a concurrent create) must not leave the rejected code in it.
  const productsBefore = products;
try {
    const { id } = req.params;
    const idx = products.findIndex((p) => p.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Product not found' });

    const previous = products[idx];
    const oldProd = { ...previous };
    // A term is optional on edit: omitting it (or sending null/"") keeps the
    // stored value. Only an explicit, invalid value is a 400 — and it is
    // rejected BEFORE the cache or the database is touched.
    for (const field of ['vendorWarrantyMonths', 'sellerWarrantyMonths'] as const) {
      if (!(field in req.body)) continue;
      if (req.body[field] === null || req.body[field] === '') {
        delete req.body[field];
        continue;
      }
      const term = warrantyMonthsOrError(req.body[field]);
      if (term.error) return res.status(400).json({ message: term.error });
      req.body[field] = term.months;
    }
    const next: any = { ...previous, ...req.body };
    // Identity is the URL's, never the body's.
    next.id = previous.id;

    // The item code stays editable — a typo fix or a vendor rename — and the
    // change is audited by the UPDATE_PRODUCT_SKU event below, exactly as the
    // form's copy now says. A blank value means "keep the stored code": the
    // column is NOT NULL and a save that omits the field must not erase it.
    const submittedItemCode = normaliseItemCode(req.body.sku);
    if (submittedItemCode) {
      const clash = products.find(
        (p) =>
          p.id !== previous.id &&
          itemCodeComparisonKey(p.sku) === itemCodeComparisonKey(submittedItemCode)
      );
      if (clash) {
        return res.status(400).json({
          message: `Item code '${submittedItemCode}' already exists. Choose a different code.`,
          field: 'sku',
        });
      }
      next.sku = submittedItemCode;
    } else {
      next.sku = previous.sku;
    }
    if ('barcode' in req.body) {
      next.barcode = String(req.body.barcode ?? '').trim() || null;
    }

    const resolvedGroup = resolveProductGroupForWrite(req.body.productGroup, previous.productGroup);
    if (!resolvedGroup.group) return res.status(400).json({ message: resolvedGroup.error });
    next.productGroup = resolvedGroup.group.name;

    // Depreciation belongs to a FIXED_ASSET product. An edit that omits the
    // fields keeps the stored ones (the warranty-term rule); a product moved out
    // of a fixed-asset group clears them, so a stock item cannot keep asset
    // settings it no longer has.
    const storedDepreciation: DepreciationValues | undefined = previous.depreciationMethod
      ? {
          method: String(previous.depreciationMethod) as DepreciationMethod,
          rate: Number(previous.depreciationRate ?? 15),
          life: Number(previous.usefulLifeYears ?? 5),
          salvage: Number(previous.salvageValuePercent ?? 10),
        }
      : undefined;
    const depreciation = depreciationForWrite(req.body, resolvedGroup.group.behavior, storedDepreciation);
    if (depreciation.error) {
      return res.status(400).json({ message: depreciation.error, field: depreciation.field });
    }
    if (depreciation.values) {
      next.depreciationMethod = depreciation.values.method;
      next.depreciationRate = depreciation.values.rate;
      next.usefulLifeYears = depreciation.values.life;
      next.salvageValuePercent = depreciation.values.salvage;
    } else {
      delete next.depreciationMethod;
      delete next.depreciationRate;
      delete next.usefulLifeYears;
      delete next.salvageValuePercent;
    }

    if (req.body.category !== undefined) {
      const resolvedCategory = resolveCategoryForWrite(req.body.category);
      if (!resolvedCategory.name) {
        return res.status(400).json({ message: resolvedCategory.error, field: 'category' });
      }
      next.category = resolvedCategory.name;
    }
    if (req.body.unit !== undefined) {
      next.unit = (await ensureUnitSymbol(req, req.body.unit)) || previous.unit;
    }

    setProducts(withReplaced(products, idx, next));
    const updated = products[idx];

    if (getPgConnected()) {
      await pgPool.query(PRODUCT_UPDATE_SQL, productUpdateParams(updated, id, defaultVatRateFor(companyProfile)));
      await recordProductPriceChanges(req, oldProd, updated);
    }
    const changeMsg = oldProd.sku !== updated.sku
      ? `SKU updated from ${oldProd.sku} to ${updated.sku}`
      : `Updated product details for ${updated.name} (${updated.sku})`;

    await logAuditEvent(req, 'UPDATE_PRODUCT_SKU', 'PRODUCTS', changeMsg);
    res.json(products[idx]);
  } catch (err: any) {
    // Undo the pre-database cache write (see the snapshot above).
    setProducts(productsBefore);
    if (err?.code === '23505') {
      return res.status(400).json({
        message: 'That item code already exists. Choose a different code.',
        field: 'sku',
      });
    }
    console.error('Error updating product in database:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_Id4). */
export async function delete_Id4(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const prod = products.find((p) => p.id === id);
    setProducts(products.filter((p) => p.id !== id));
    setInventoryStock(inventoryStock.filter((s) => s.productId !== id));

    if (getPgConnected()) {
      await pgPool.query(PRODUCT_DELETE_SQL, [id]);
    }
    await logAuditEvent(req, 'DELETE_PRODUCT', 'PRODUCTS', `Deleted product ${prod?.name || id} (SKU: ${prod?.sku || 'N/A'})`);
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting product from database:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (get_categories). */
export async function get_categories(req: any, res: Response): Promise<any> {
if (getPgConnected()) {
    try {
      const { rows } = await pgPool.query(CATEGORY_SELECT);
      res.json(rows);
      return;
    } catch (err: any) {
      console.warn('Database note on GET /api/categories:', err?.message || err);
    }
  }
  res.json(categories);

}

/** Forwarded from masterdata.routes.ts (post_categories). */
export async function post_categories(req: any, res: Response): Promise<any> {
try {
    const name = String(req.body.name ?? '').trim();
    const code = String(req.body.code ?? '').trim();
    if (!name) return res.status(400).json({ message: 'Category name is required.', field: 'name' });
    if (!code) return res.status(400).json({ message: 'Category code is required.', field: 'code' });

    // Name and code are both UNIQUE in the table. Checking them here makes a
    // duplicate a field-level 400 instead of a 23505 surfacing as "Database
    // error", and replaces the old habit of silently overwriting the category
    // that already owned the name.
    const nameTaken = categories.find((c) => (c.name || '').trim().toLowerCase() === name.toLowerCase());
    if (nameTaken) {
      return res.status(400).json({
        message: `A category named '${nameTaken.name}' already exists.`,
        field: 'name',
      });
    }
    const codeTaken = categories.find((c) => (c.code || '').trim().toLowerCase() === code.toLowerCase());
    if (codeTaken) {
      return res.status(400).json({
        message: `Category code '${codeTaken.code}' is already used by '${codeTaken.name}'.`,
        field: 'code',
      });
    }

    const newCat: Category = {
      id: req.body.id || `cat-${Date.now()}`,
      name,
      code,
      description: req.body.description || '',
      isSpecialTracked: Boolean(req.body.isSpecialTracked),
    };
    setCategories(withAppended(categories, newCat));

    if (getPgConnected()) {
      await pgPool.query(CATEGORY_UPSERT_SQL, categoryUpsertParams(newCat));
    }
    await logAuditEvent(req, 'CREATE_CATEGORY', 'CATEGORIES', `Created category ${newCat.name} (${newCat.code})`);
    broadcastChange({ type: 'CATEGORY_CREATED', entity: 'categories' });
    res.status(201).json(newCat);
  } catch (err: any) {
    // 23505 = unique violation from a concurrent insert that slipped between
    // the checks above. Name the offending column, never "Database error".
    if (err?.code === '23505') {
      const field = String(err.constraint || '').includes('code') ? 'code' : 'name';
      return res.status(400).json({
        message: field === 'code'
          ? `Category code '${req.body.code}' is already in use.`
          : `A category named '${req.body.name}' already exists.`,
        field,
      });
    }
    console.error('Error creating category:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id5). */
export async function put_Id5(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const idx = categories.findIndex((c) => c.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Category not found.' });
    const current = categories[idx];

    const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
    const code = req.body.code === undefined ? current.code : String(req.body.code).trim();
    if (!name) return res.status(400).json({ message: 'Category name is required.', field: 'name' });
    if (!code) return res.status(400).json({ message: 'Category code is required.', field: 'code' });

    const nameTaken = categories.find(
      (c) => c.id !== id && (c.name || '').trim().toLowerCase() === name.toLowerCase()
    );
    if (nameTaken) {
      return res.status(400).json({
        message: `A category named '${nameTaken.name}' already exists.`,
        field: 'name',
      });
    }
    const codeTaken = categories.find(
      (c) => c.id !== id && (c.code || '').trim().toLowerCase() === code.toLowerCase()
    );
    if (codeTaken) {
      return res.status(400).json({
        message: `Category code '${codeTaken.code}' is already used by '${codeTaken.name}'.`,
        field: 'code',
      });
    }

    const updated: Category = {
      ...current,
      name,
      code,
      description: req.body.description === undefined ? (current.description || '') : req.body.description,
      isSpecialTracked: req.body.isSpecialTracked === undefined
        ? Boolean(current.isSpecialTracked)
        : Boolean(req.body.isSpecialTracked),
    };
    setCategories(withReplaced(categories, idx, updated));

    if (getPgConnected()) {
      await pgPool.query(CATEGORY_UPDATE_SQL, categoryUpdateParams(updated, id));
    }

    // products.category is a string, so the rename has to be carried to every
    // product that still reads the old name. Without this the category screen
    // showed "0 Products" after a rename and the Dashboard's special-tracked
    // tabs lost their rows, with nothing in the UI explaining why.
    const renamed = (current.name || '').trim().toLowerCase() !== name.toLowerCase();
    let cascaded = 0;
    if (renamed) {
      const oldName = (current.name || '').trim().toLowerCase();
      cascaded = products.filter((p) => (p.category || '').trim().toLowerCase() === oldName).length;
      if (cascaded > 0) {
        setProducts(
          products.map((p) =>
            (p.category || '').trim().toLowerCase() === oldName ? { ...p, category: name } : p
          )
        );
        if (getPgConnected()) {
          await pgPool.query(PRODUCT_CATEGORY_RENAME_SQL, [name, current.name]);
        }
      }
    }

    await logAuditEvent(
      req,
      'UPDATE_CATEGORY',
      'CATEGORIES',
      renamed && cascaded > 0
        ? `Renamed category ${current.name} to ${updated.name} and moved ${cascaded} product(s) to it`
        : `Updated category ${updated.name}`
    );
    broadcastChange({ type: 'CATEGORY_UPDATED', entity: 'CATEGORIES' });
    broadcastChange({ type: 'MASTER_DATA_UPDATED', entity: 'MASTER_DATA' });
    res.json(updated);
  } catch (err: any) {
    if (err?.code === '23505') {
      const field = String(err.constraint || '').includes('code') ? 'code' : 'name';
      return res.status(400).json({
        message: field === 'code'
          ? `Category code '${req.body.code}' is already in use.`
          : `A category named '${req.body.name}' already exists.`,
        field,
      });
    }
    console.error('Error updating category:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_Id5). */
export async function delete_Id5(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const cat = categories.find((c) => c.id === id);
    if (!cat) return res.status(404).json({ message: 'Category not found.' });

    // Mirrors the product-group rule: a category products still reference is
    // refused with 409, because deleting it would orphan their label (the
    // column has no foreign key) and silently empty the Dashboard's
    // special-tracked table.
    const catName = (cat.name || '').trim().toLowerCase();
    const inUse = products.filter((p) => (p.category || '').trim().toLowerCase() === catName).length;
    if (inUse > 0) {
      return res.status(409).json({
        message: `'${cat.name}' is used by ${inUse} product${inUse === 1 ? '' : 's'}. Move them to another category first, then delete this one.`,
      });
    }

    setCategories(categories.filter((c) => c.id !== id));

    if (getPgConnected()) {
      await pgPool.query(CATEGORY_DELETE_SQL, [id]);
    }
    await logAuditEvent(req, 'DELETE_CATEGORY', 'CATEGORIES', `Deleted category ${cat.name}`);
    broadcastChange({ type: 'CATEGORY_DELETED', entity: 'categories' });
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting category:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/**
 * Forwarded from masterdata.routes.ts (get_customers).
 *
 * Paged envelope: `{ data, page, pageSize, totalItems, activeItems,
 * totalCreditLimit }`. The directory screen reads this shape (it has since
 * 2026-10-05); before this change the handler returned a bare array, so
 * `envelope.data` was undefined and the screen rendered zero rows. Page and
 * pageSize are clamped here and echoed back, and the aggregate is computed
 * with the SAME WHERE as the page so the KPI cards always describe the rows.
 * `all=1` returns every filtered row for the CSV export.
 *
 * VOL-4a: this is the app's only customer read (the bootstrap stopped shipping
 * `customer_records`), so the branch scope is resolved from the session here and
 * applied in SQL rather than trusted from the query string.
 */
/** Unique, readable code for a new/renamed group (codes never carry business meaning). */
function uniqueProductGroupCode(base: string, excludeId?: string): string {
  const clean = String(base || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'GROUP';
  let code = clean;
  let suffix = 2;
  while (productGroups.some((g) => g.id !== excludeId && (g.code || '').toUpperCase() === code)) {
    code = `${clean}_${suffix++}`;
  }
  return code;
}

/** Forwarded from masterdata.routes.ts (get_product_groups). */
export async function get_product_groups(req: any, res: Response): Promise<any> {
if (getPgConnected()) {
    try {
      const r = await pgPool.query(PRODUCT_GROUP_SELECT);
      setProductGroups(r.rows as any);
      res.json(r.rows);
      return;
    } catch (err: any) {
      console.warn('Database note on GET /api/product-groups:', err?.message || err);
    }
  }
  res.json(
    productGroups.map((g) => ({
      ...g,
      productCount: products.filter((p) => (p.productGroup || '') === g.name).length,
    }))
  );

}

/** Forwarded from masterdata.routes.ts (post_product_groups). */
export async function post_product_groups(req: any, res: Response): Promise<any> {
try {
    const name = String(req.body.name ?? '').trim();
    if (!name) return res.status(400).json({ message: 'Group name is required.' });
    if (name.length > 100) return res.status(400).json({ message: 'Group name must be 100 characters or fewer.' });

    const behavior = String(req.body.behavior ?? '').trim().toUpperCase() as ProductGroupBehavior;
    if (!PRODUCT_GROUP_BEHAVIORS.includes(behavior)) {
      return res.status(400).json({
        message: `Invalid behaviour '${req.body.behavior}'. Use STOCK_ITEM, CONSUMABLE or FIXED_ASSET.`,
      });
    }
    if (productGroups.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ message: `A product group named '${name}' already exists.` });
    }

    const group: ProductGroup = {
      id: `pg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      code: uniqueProductGroupCode(req.body.code || name),
      name,
      behavior,
      sortOrder: Number(req.body.sortOrder) || 100,
      active: req.body.active === undefined ? true : Boolean(req.body.active),
      isSystem: false,
    };
    setProductGroups(withAppended(productGroups, group));

    if (getPgConnected()) {
      await pgPool.query(PRODUCT_GROUP_UPSERT_SQL, productGroupUpsertParams(group as any));
    }
    await logAuditEvent(req, 'CREATE_PRODUCT_GROUP', 'MASTER_DATA', `Created product group ${group.name} (${group.behavior})`);
    broadcastChange({ type: 'MASTER_DATA_UPDATED', entity: 'MASTER_DATA' });
    res.status(201).json(group);
  } catch (err: any) {
    console.error('Error creating product group:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_product_groups). */
export async function put_product_groups(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const idx = productGroups.findIndex((g) => g.id === id);
    if (idx === -1) return res.status(404).json({ message: 'Product group not found.' });

    const current = productGroups[idx];
    const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
    if (!name) return res.status(400).json({ message: 'Group name is required.' });
    if (name.length > 100) return res.status(400).json({ message: 'Group name must be 100 characters or fewer.' });
    if (productGroups.some((g) => g.id !== id && g.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ message: `A product group named '${name}' already exists.` });
    }

    const behavior = req.body.behavior === undefined
      ? current.behavior
      : (String(req.body.behavior).trim().toUpperCase() as ProductGroupBehavior);
    if (!PRODUCT_GROUP_BEHAVIORS.includes(behavior)) {
      return res.status(400).json({
        message: `Invalid behaviour '${req.body.behavior}'. Use STOCK_ITEM, CONSUMABLE or FIXED_ASSET.`,
      });
    }

    const code = req.body.code === undefined
      ? current.code
      : uniqueProductGroupCode(req.body.code, id);

    const next: ProductGroup = {
      ...current,
      code,
      name,
      behavior,
      sortOrder: req.body.sortOrder === undefined ? current.sortOrder : Number(req.body.sortOrder) || 100,
      active: req.body.active === undefined ? current.active : Boolean(req.body.active),
    };
    const renamed = current.name !== next.name;
    const behaviorChanged = current.behavior !== next.behavior;

    setProductGroups(withReplaced(productGroups, idx, next));
    if (renamed) {
      // PostgreSQL performs the same rename through the foreign key's ON UPDATE
      // CASCADE; this keeps the in-memory catalog consistent until the cache
      // refresh re-reads both tables.
      setProducts(products.map((p) => ((p.productGroup || '') === current.name ? { ...p, productGroup: next.name } : p)));
    }

    if (getPgConnected()) {
      await pgPool.query(PRODUCT_GROUP_UPDATE_SQL, productGroupUpdateParams(next as any, id));
    }

    const change = renamed ? `renamed '${current.name}' to '${next.name}'` : `updated '${next.name}'`;
    await logAuditEvent(
      req,
      behaviorChanged ? 'PRODUCT_GROUP_BEHAVIOR_CHANGED' : 'UPDATE_PRODUCT_GROUP',
      'MASTER_DATA',
      `Product group ${change}${behaviorChanged ? ` (behaviour ${current.behavior} -> ${next.behavior})` : ''}`
    );
    broadcastChange({ type: 'MASTER_DATA_UPDATED', entity: 'MASTER_DATA' });
    res.json(next);
  } catch (err: any) {
    console.error('Error updating product group:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_product_groups). */
export async function delete_product_groups(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const group = productGroups.find((g) => g.id === id);
    if (!group) return res.status(404).json({ message: 'Product group not found.' });
    if (group.isSystem) {
      return res.status(409).json({
        message: `'${group.name}' is a built-in group. Retire it (active off) instead of deleting it.`,
      });
    }

    const inUse = products.filter((p) => (p.productGroup || '') === group.name).length;
    if (inUse > 0) {
      return res.status(409).json({
        message: `'${group.name}' is assigned to ${inUse} product${inUse === 1 ? '' : 's'}. Move them to another group first, or retire this group.`,
      });
    }

    if (getPgConnected()) {
      await pgPool.query(PRODUCT_GROUP_DELETE_SQL, [id]);
    }
    setProductGroups(productGroups.filter((g) => g.id !== id));
    await logAuditEvent(req, 'DELETE_PRODUCT_GROUP', 'MASTER_DATA', `Deleted product group ${group.name}`);
    broadcastChange({ type: 'MASTER_DATA_UPDATED', entity: 'MASTER_DATA' });
    res.json({ success: true });
  } catch (err: any) {
    // 23503 = foreign key violation: a product was assigned after the check.
    if (err?.code === '23503') {
      return res.status(409).json({
        message: 'This group is still assigned to products. Move them first, or retire the group.',
      });
    }
    console.error('Error deleting product group:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

function encodeCustomerCursor(row: any): string {
  return encodeKeysetCursor('customers', [String(row?.customerName ?? ''), String(row?.customerId ?? '')]);
}

function decodeCustomerCursor(raw: unknown): { name: string; id: string } | null {
  const values = decodeKeysetCursor(raw, 'customers', 2);
  return values ? { name: String(values[0]), id: String(values[1]) } : null;
}

export async function get_customers(req: any, res: Response): Promise<any> {
const { branchId, query, status, page, pageSize, all, cursor, limit } = req.query;
  const parsedCursor = cursor === undefined ? undefined : decodeCustomerCursor(cursor);
  if ((cursor !== undefined || limit !== undefined) && !requireLargeTableScope(res, { branchId, report: true })) return;
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({ message: 'The customer page cursor is invalid. Reload the directory and retry.' });
  }
  const exportAll = all === '1' || all === 'true';

  // VOL-4a: the customer directory is national data, so branch scope is a
  // server decision. This endpoint is now the ONLY customer read in the app
  // (the bootstrap no longer ships the table), which makes it the place a
  // branch account could otherwise read every ward of the country: previously
  // an omitted `branchId` or `ALL` returned the whole national directory.
  // Mirrors /api/transaction-logs and /api/shipments/page — naming a branch
  // outside the account is a 403, omitting it means "all my branches".
  const user = req.user;
  let branchScope: string[] | undefined;
  let scopedBranchId: unknown = branchId;
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requested =
      typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requested && !allowed.has(requested)) {
      res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
      return;
    }
    if (allowed.size === 0) {
      return res.json({ data: [], page: 1, pageSize: 0, totalItems: 0, activeItems: 0, totalCreditLimit: 0 });
    }
    branchScope = requested ? [requested] : [...allowed];
    scopedBranchId = undefined;
  }

  const keysetPageSize = limit === undefined ? pageSize : keysetLimit(limit, 15, 100);
  const options = {
    branchId: scopedBranchId, branchScope, query, status, page, pageSize: keysetPageSize,
    all: exportAll, cursor: parsedCursor || undefined, keyset: limit !== undefined,
  };

  if (getPgConnected()) {
    try {
      const list = buildCustomerListQuery(options);
      const aggregate = buildCustomerListAggregateQuery(options);
      // The page is read straight from the table; only the three directory
      // totals are cached, because they are the full-table aggregate (see
      // services/customerKpiCache.ts). Any customer write clears the cache, so
      // a page that reflects a commit never pairs with pre-commit totals.
      const [rows, totals] = await Promise.all([
        pgPool.query(list.sql, list.params as any[]),
        getCustomerKpis(customerKpiCacheKey(aggregate.sql, aggregate.params), async () => {
          const kpi = await pgPool.query(aggregate.sql, aggregate.params as any[]);
          return {
            totalItems: Number(kpi.rows[0]?.count) || 0,
            activeItems: Number(kpi.rows[0]?.active) || 0,
            totalCreditLimit: Number(kpi.rows[0]?.credit) || 0,
          };
        }),
      ]);
      const fetched = rows.rows as any[];
      const hasMore = list.cursor && fetched.length > list.pageSize;
      const data = hasMore ? fetched.slice(0, list.pageSize) : fetched;
      const last = data[data.length - 1];
      res.json({
        data,
        items: data,
        page: list.page,
        pageSize: exportAll ? data.length : list.pageSize,
        totalItems: totals.totalItems,
        activeItems: totals.activeItems,
        totalCreditLimit: totals.totalCreditLimit,
        // The cursor is the primary next-page handle. Page numbers remain for
        // existing clients, but the UI can advance without a growing OFFSET.
        nextCursor:
          !exportAll && last && (hasMore || (!list.cursor && data.length === list.pageSize))
            ? encodeCustomerCursor(last)
            : null,
        hasMore: hasMore || (!list.cursor && data.length === list.pageSize),
      });
      return;
    } catch (err) {
      // The directory is national data and this endpoint is its only read. If
      // PostgreSQL is up but the read failed (pool saturated, statement
      // cancelled), answering from the in-memory demo rows would show an
      // operator a plausible but wrong 80-customer directory. Report a
      // retryable failure instead; the demo path below is for demo mode only.
      console.error('Error fetching customers from DB:', err);
      res.status(503).json({ message: 'The customer directory is temporarily unavailable. Please retry.' });
      return;
    }
  }

  // Dynamically calculate assignedDevicesCount from customerDeviceRecords
  customerMasterRecords.forEach((c) => {
    c.assignedDevicesCount = customerDeviceRecords.filter(
      (d) => d.customerCode === c.customerId || d.customerId === c.id || d.customerName.toLowerCase() === c.customerName.toLowerCase()
    ).length;
  });

  let list = customerMasterRecords;

  // Same scope rules as the SQL path above.
  if (Array.isArray(branchScope)) {
    const scope = new Set(branchScope);
    list = list.filter((c) => scope.has(String(c.branchId || '')));
  } else if (branchId && branchId !== 'ALL') {
    list = list.filter((c) => c.branchId === branchId);
  }

  if (query && typeof query === 'string' && query.trim()) {
    const q = query.toLowerCase().trim();
    list = list.filter(
      (c) =>
        c.customerId?.toLowerCase().includes(q) ||
        c.customerName?.toLowerCase().includes(q) ||
        c.username?.toLowerCase().includes(q) ||
        c.contactNumber?.toLowerCase().includes(q) ||
        c.email?.toLowerCase().includes(q) ||
        c.address?.toLowerCase().includes(q)
    );
  }

  const statusValue = typeof status === 'string' ? status.trim().toUpperCase() : '';
  const statusFilter = statusValue === 'ACTIVE' || statusValue === 'INACTIVE' ? statusValue : undefined;
  if (statusFilter) {
    list = list.filter((c) => String(c.status || '').toUpperCase() === statusFilter);
  }

  // Same ordering as the SQL list (name, then code) so paging is stable.
  const sorted = [...list].sort((a, b) =>
    String(a.customerName || '').localeCompare(String(b.customerName || '')) ||
    String(a.customerId || '').localeCompare(String(b.customerId || ''))
  );
  const paging = normalizeCustomerPaging(page, pageSize);
  let start = (paging.page - 1) * paging.pageSize;
  if (parsedCursor) {
    start = sorted.findIndex(
      (c) =>
        String(c.customerName || '').localeCompare(parsedCursor.name) > 0 ||
        (String(c.customerName || '') === parsedCursor.name &&
          String(c.customerId || '').localeCompare(parsedCursor.id) > 0)
    );
    if (start < 0) start = sorted.length;
  }
  const data = exportAll
    ? sorted
    : sorted.slice(start, start + paging.pageSize);
  const last = data[data.length - 1];

  res.json({
    data,
    items: data,
    page: parsedCursor ? 1 : paging.page,
    pageSize: exportAll ? data.length : paging.pageSize,
    totalItems: sorted.length,
    activeItems: sorted.filter((c) => String(c.status || '').toUpperCase() === 'ACTIVE').length,
    totalCreditLimit: sorted.reduce((sum, c) => sum + (Number(c.creditLimit) || 0), 0),
    nextCursor: !exportAll && last && data.length === paging.pageSize ? encodeCustomerCursor(last) : null,
    hasMore: !exportAll && start + data.length < sorted.length,
  });

}

/** Forwarded from masterdata.routes.ts (post_customers). */
export async function post_customers(req: any, res: Response): Promise<any> {
try {
    const body = req.body;
    const dimensionError = await customerSalesDimensionError(body);
    if (dimensionError) {
      res.status(400).json({ message: dimensionError });
      return;
    }
    const newRecord: CustomerRecord = {
      id: body.id || body.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
      customerId: body.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
      customerName: body.customerName || 'New Customer',
      username: body.username || (body.customerId ? body.customerId.toLowerCase() : 'user'),
      contactNumber: body.contactNumber || '9800000000',
      branchId: body.branchId || 'WH001',
      address: body.address || 'Nepal',
      email: body.email || '',
      status: body.status || 'ACTIVE',
      creditLimit: Number(body.creditLimit) || 0,
      billTermsId: body.billTermsId || null,
      areaId: body.areaId || null,
      agentId: body.agentId || null,
      assignedDevicesCount: 0,
    };

    let ledgerBook: PartyLedgerBookAssignment | null = null;
    let ledgerWarning: string | null = null;
    if (getPgConnected()) {
      await pgPool.query(CUSTOMER_UPSERT_SQL, customerUpsertParams(newRecord));
      try {
        const assigned = await ensurePartySubledgerBook(pgPool, {
          type: 'CUSTOMER',
          partyId: newRecord.customerId,
          partyName: newRecord.customerName,
          partyCode: newRecord.customerId,
        });
        ledgerBook = assigned.book;
        ledgerWarning = assigned.warning;
      } catch (err) {
        console.error('Customer ledger book assignment failed:', err);
        ledgerWarning = `Customer saved, but its ledger book could not be created. Check Finance → Chart of Accounts.`;
      }
    } else {
      const idx = customerMasterRecords.findIndex((c) => c.id === newRecord.id || c.customerId === newRecord.customerId);
      if (idx >= 0) {
        setCustomerMasterRecords(withReplaced(customerMasterRecords, idx, newRecord));
      } else {
        setCustomerMasterRecords(withPrepended(customerMasterRecords, newRecord));
      }
    }
    invalidateCustomerKpis();
    await logAuditEvent(
      req,
      'CREATE_CUSTOMER',
      'MASTER_DATA',
      `Created / Registered Customer Profile ${newRecord.customerName} (${newRecord.customerId})${ledgerBook ? ` with ledger book ${ledgerBook.code} under ${ledgerBook.controlAccountCode}` : ''}`,
      newRecord.branchId
    );
    res.status(201).json({ ...newRecord, ledgerBook, ledgerWarning });
  } catch (err: any) {
    console.error('Error creating customer:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (post_bulk). */
export async function post_bulk(req: any, res: Response): Promise<any> {
try {
    const items: CustomerRecord[] = req.body.customers || [];
    let count = 0;

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        for (const cust of items) {
          const newRecord: CustomerRecord = {
            id: cust.id || cust.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
            customerId: cust.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
            customerName: cust.customerName || 'Imported Customer',
            username: cust.username || (cust.customerId ? cust.customerId.toLowerCase() : 'user'),
            contactNumber: cust.contactNumber || '9800000000',
            branchId: cust.branchId || 'WH001',
            address: cust.address || 'Nepal',
            email: cust.email || '',
            status: cust.status || 'ACTIVE',
            creditLimit: Number(cust.creditLimit) || 0,
            billTermsId: cust.billTermsId || null,
            assignedDevicesCount: 0,
          };

          await client.query(CUSTOMER_UPSERT_SQL, customerUpsertParams(newRecord) as any[]);
          count++;
        }
      });
    } else {
      for (const cust of items) {
        const newRecord: CustomerRecord = {
          id: cust.id || cust.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
          customerId: cust.customerId || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
          customerName: cust.customerName || 'Imported Customer',
          username: cust.username || (cust.customerId ? cust.customerId.toLowerCase() : 'user'),
          contactNumber: cust.contactNumber || '9800000000',
          branchId: cust.branchId || 'WH001',
          address: cust.address || 'Nepal',
          email: cust.email || '',
          status: cust.status || 'ACTIVE',
          creditLimit: Number(cust.creditLimit) || 0,
          billTermsId: cust.billTermsId || null,
          assignedDevicesCount: 0,
        };

        const idx = customerMasterRecords.findIndex((c) => c.id === newRecord.id || c.customerId === newRecord.customerId);
        if (idx >= 0) {
          setCustomerMasterRecords(withReplaced(customerMasterRecords, idx, newRecord));
        } else {
          setCustomerMasterRecords(withPrepended(customerMasterRecords, newRecord));
        }
        count++;
      }
    }
    invalidateCustomerKpis();
    const total = getPgConnected()
      ? Number((await pgPool.query(CUSTOMER_COUNT_SQL)).rows[0]?.count) || 0
      : customerMasterRecords.length;
    await logAuditEvent(req, 'BULK_IMPORT_CUSTOMERS', 'MASTER_DATA', `Bulk imported ${count} Customer Records into Master Directory`);
    res.status(201).json({ success: true, count, total });
  } catch (err: any) {
    console.error('Error bulk importing customers:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (put_Id6). */
export async function put_Id6(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    let existing: any;
    if (getPgConnected()) {
      const found = await pgPool.query(CUSTOMER_FIND_BY_ID_OR_CODE_SQL, [id]);
      existing = found.rows[0];
    } else {
      const idx = customerMasterRecords.findIndex((c) => c.id === id || c.customerId === id);
      existing = idx >= 0 ? customerMasterRecords[idx] : undefined;
    }
    if (!existing) {
      res.status(404).json({ message: 'Customer record not found' });
      return;
    }

    const dimensionError = await customerSalesDimensionError(req.body || {});
    if (dimensionError) {
      res.status(400).json({ message: dimensionError });
      return;
    }

    const updated = { ...existing, ...req.body };
    if (getPgConnected()) {
      await pgPool.query(
        CUSTOMER_UPDATE_BY_ID_OR_CODE_SQL,
        [...customerUpdateByIdOrCodeParams(updated), id]
      );
    } else {
      const idx = customerMasterRecords.findIndex((c) => c.id === id || c.customerId === id);
      if (idx >= 0) setCustomerMasterRecords(withReplaced(customerMasterRecords, idx, updated));
    }
    invalidateCustomerKpis();
    await logAuditEvent(req, 'UPDATE_CUSTOMER', 'MASTER_DATA', `Updated Customer Master Details for ${updated.customerName} (${updated.customerId})`, updated.branchId);
    res.json(updated);
  } catch (err: any) {
    console.error('Error updating customer:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from masterdata.routes.ts (delete_Id6). */
export async function delete_Id6(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    let cust: any;
    if (getPgConnected()) {
      const found = await pgPool.query(CUSTOMER_FIND_BY_ID_OR_CODE_SQL, [id]);
      cust = found.rows[0];
      await pgPool.query(CUSTOMER_DELETE_BY_ID_OR_CODE_SQL, [id]);
    } else {
      cust = customerMasterRecords.find((c) => c.id === id || c.customerId === id);
      setCustomerMasterRecords(customerMasterRecords.filter((c) => c.id !== id && c.customerId !== id));
    }
    invalidateCustomerKpis();
    await logAuditEvent(req, 'DELETE_CUSTOMER', 'MASTER_DATA', `Deleted Customer Record ${cust?.customerName || id}`);
    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    console.error('Error deleting customer:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}



/** GET /api/products/:id/price-history */
export async function get_productPriceHistory(req: any, res: Response): Promise<any> {
  const { id } = req.params;
  if (!products.some((product) => product.id === id)) {
    return res.status(404).json({ message: 'Product not found' });
  }
  if (!getPgConnected()) return res.json([]);
  const { rows } = await pgPool.query(PRODUCT_PRICE_HISTORY_SELECT_SQL, [id]);
  return res.json(rows);
}
