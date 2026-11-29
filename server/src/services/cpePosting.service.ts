/**
 * Ledger postings for the fixed-asset register.
 *
 * This module owns the value side of an asset's life: capitalisation (direct,
 * or the reclassification of a cost a purchase bill already put into
 * inventory), periodic depreciation, and disposal. Deployed customer-premises
 * equipment is the stock-funded case of the same life: a unit issued from
 * branch stock moves Inventory → Deployed CPE Assets at the stock row's moving
 * weighted average, and a release reverses that movement at the recorded issue
 * cost.
 *
 * Depreciation and disposal read the value actually posted for the asset from
 * the journal lines, never the register's cached columns, so a repeated run or
 * a stale mirror cannot double-count. Every account comes from the chart's
 * posting roles; nothing here knows an account code.
 *
 * The caller owns the transaction; these functions only resolve accounts and
 * write the balanced journal, so the asset row and its ledger entry commit (or
 * roll back) together.
 */
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import {
  ACCOUNT_NORMAL_BALANCES_SQL,
  ACCOUNTS_BY_POSTING_ROLES_SQL,
  ASSET_DEPRECIATION_POSTED_SQL,
  JOURNAL_FIND_BY_SOURCE_SQL,
  JOURNAL_LINES_SQL,
  JOURNAL_SUBLEDGER_SQL,
  JOURNAL_SOURCE_ACCOUNT_NET_SQL,
  type PostingRole,
} from '../models/accounting.repo';
import {
  postJournalLegs,
  type AccountingClient,
  type JournalLeg,
} from './accounting.service';

interface PostingAccount {
  id: string;
  code: string;
  name: string;
  postingRole: string | null;
  isControl?: boolean;
  subledgerType?: string;
  /** `D` or `C`: the permanent side the leg engine posts against. */
  accountNormalBalance: string;
}

export interface CpeValueMovement {
  branchId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  dateAD: string;
  sourceType: 'CPE_ASSET' | 'CPE_DEVICE';
  sourceId: string;
  memo: string;
  actor?: string | null;
}

async function loadCpeAccounts(client: AccountingClient): Promise<{
  cpeAsset: PostingAccount;
  inventory: PostingAccount;
}> {
  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [
    ['CPE_ASSET', 'INVENTORY'],
  ])).rows as PostingAccount[];
  const cpeAsset = rows.find((row) => row.postingRole === 'CPE_ASSET');
  const inventory = rows.find((row) => row.postingRole === 'INVENTORY');
  const missing = [
    !cpeAsset ? 'CPE_ASSET' : '',
    !inventory ? 'INVENTORY' : '',
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new ApiError(
      400,
      `Accounting is not configured for CPE movements: no active account has the ${missing.join(
        ', '
      )} posting default. Map it in Accounting → Posting defaults, then post the device again.`
    );
  }
  return { cpeAsset: cpeAsset!, inventory: inventory! };
}

function valueOf(input: CpeValueMovement): number {
  return roundMoney(Math.abs(Number(input.quantity) || 0) * Math.max(0, Number(input.unitCost) || 0));
}

/** Stock issue: Inventory → Deployed CPE Assets at the issue cost. */
export async function postCpeIssueJournal(client: AccountingClient, input: CpeValueMovement) {
  const value = valueOf(input);
  if (value < 0.005) return null;
  const accounts = await loadCpeAccounts(client);
  const legs: JournalLeg[] = [
    {
      accountId: accounts.cpeAsset.id,
      increase: true,
      amount: value,
      memo: `${input.memo} — CPE asset issued`,
    },
    {
      accountId: accounts.inventory.id,
      increase: false,
      amount: value,
      memo: `${input.memo} — inventory released`,
    },
  ];
  return postJournalLegs(client, {
    journalDateAD: input.dateAD,
    branchId: input.branchId,
    memo: input.memo,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    actor: input.actor || null,
    legs,
  });
}

/** Release/collection: Deployed CPE Assets → Inventory at the recorded issue cost. */
export async function postCpeReleaseJournal(client: AccountingClient, input: CpeValueMovement) {
  const value = valueOf(input);
  if (value < 0.005) return null;
  const accounts = await loadCpeAccounts(client);
  const legs: JournalLeg[] = [
    {
      accountId: accounts.inventory.id,
      increase: true,
      amount: value,
      memo: `${input.memo} — inventory returned`,
    },
    {
      accountId: accounts.cpeAsset.id,
      increase: false,
      amount: value,
      memo: `${input.memo} — CPE asset released`,
    },
  ];
  return postJournalLegs(client, {
    journalDateAD: input.dateAD,
    branchId: input.branchId,
    memo: input.memo,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    actor: input.actor || null,
    legs,
  });
}

/**
 * Resolve posting defaults for an asset journal. `required` roles refuse the
 * document when unmapped; `optional` roles are returned only when the chart has
 * one (disposal gain/loss depend on the sale outcome, so both cannot be
 * required).
 */
async function loadAssetAccounts(
  client: AccountingClient,
  required: readonly PostingRole[],
  optional: readonly PostingRole[] = []
): Promise<Record<string, PostingAccount>> {
  const roles = [...new Set<PostingRole>([...required, ...optional])];
  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [roles])).rows as PostingAccount[];
  const byRole: Record<string, PostingAccount> = {};
  for (const row of rows) {
    if (row.postingRole) byRole[row.postingRole] = row;
  }
  const missing = required.filter((role) => !byRole[role]);
  if (missing.length > 0) {
    throw new ApiError(
      400,
      `Accounting is not configured for fixed assets: no active account has the ${missing.join(
        ', '
      )} posting default. Map it in Accounting → Posting defaults, then post again.`
    );
  }
  return byRole;
}

function needAccount(
  accounts: Record<string, PostingAccount>,
  role: PostingRole,
  subject: string
): PostingAccount {
  const account = accounts[role];
  if (!account) {
    throw new ApiError(
      400,
      `Accounting is not configured for ${subject}: no active account has the ${role} posting default. Map it in Accounting → Posting defaults, then post again.`
    );
  }
  return account;
}

/** Cash/bank for a settlement method; CREDIT and an unnamed supplier mean AP. */
function settlementRole(method: unknown, hasSupplier: boolean): PostingRole {
  const normalized = String(method || '').trim().toUpperCase();
  if (normalized === 'CREDIT') return 'AP_CONTROL';
  if (['BANK', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'CARD'].includes(normalized)) return 'BANK';
  if (normalized === 'CASH') return 'CASH';
  // No method named: a supplier name means it was bought on credit; otherwise
  // the common direct-capitalisation case is a cash purchase.
  return hasSupplier ? 'AP_CONTROL' : 'CASH';
}

function controlLeg(
  account: PostingAccount,
  increase: boolean,
  amount: number,
  partyId: string | null,
  partyName: string | null,
  memo: string
): JournalLeg {
  return {
    accountId: account.id,
    increase,
    amount,
    memo,
    subledgerType: account.subledgerType || 'SUPPLIER',
    partyId,
    partyName,
  };
}

export interface FixedAssetAcquisitionInput {
  assetId: string;
  tagNumber: string;
  branchId: string;
  dateAD: string;
  cost: number;
  /** The purchase bill whose line funded the asset, when there is one. */
  purchaseInvoiceId?: string | null;
  purchaseInvoiceNumber?: string | null;
  /** True when the bill's own journal is POSTED (its payable already exists). */
  invoicePosted?: boolean;
  supplierId?: string | null;
  supplierName?: string | null;
  /** CASH / BANK_TRANSFER / CHEQUE / ONLINE / CARD / CREDIT, as the UI sends it. */
  paymentMethod?: string | null;
  actor?: string | null;
}

/**
 * Capitalise a fixed asset.
 *
 * A purchase bill has already debited inventory and credited the supplier, so
 * capitalising its line moves the cost out of inventory rather than raising a
 * second payable. A legacy bill with no posted journal has no payable in the
 * ledger yet, so capitalisation recognises it. Direct capitalisation settles
 * against cash/bank, or AP when it was bought on supplier credit.
 */
export async function postFixedAssetAcquisitionJournal(
  client: AccountingClient,
  input: FixedAssetAcquisitionInput
) {
  const cost = roundMoney(Math.max(0, Number(input.cost) || 0));
  if (cost < 0.005) return null;

  // A retried create must not post a second acquisition for the same asset.
  const existing = (await client.query(JOURNAL_FIND_BY_SOURCE_SQL, [
    'FIXED_ASSET_ACQUISITION',
    input.assetId,
  ])).rows[0];
  if (existing) return null;

  const invoiceRef = input.purchaseInvoiceNumber || input.purchaseInvoiceId || '';
  let memo = `Fixed asset ${input.tagNumber} capitalised`;
  let legs: JournalLeg[];

  if (input.purchaseInvoiceId && input.invoicePosted) {
    const accounts = await loadAssetAccounts(client, ['FIXED_ASSET', 'INVENTORY']);
    memo += ` — cost reclassified from inventory for purchase invoice ${invoiceRef}`;
    legs = [
      { accountId: accounts.FIXED_ASSET.id, increase: true, amount: cost, memo },
      {
        accountId: accounts.INVENTORY.id,
        increase: false,
        amount: cost,
        memo: `${memo} — inventory released`,
      },
    ];
  } else if (input.purchaseInvoiceId) {
    const accounts = await loadAssetAccounts(client, ['FIXED_ASSET', 'AP_CONTROL']);
    memo += ` — payable recognised for purchase invoice ${invoiceRef}`;
    legs = [
      { accountId: accounts.FIXED_ASSET.id, increase: true, amount: cost, memo },
      controlLeg(
        accounts.AP_CONTROL,
        true,
        cost,
        input.supplierId || null,
        input.supplierName || 'Fixed asset supplier',
        memo
      ),
    ];
  } else {
    const hasSupplier = Boolean(input.supplierName || input.supplierId);
    const role = settlementRole(input.paymentMethod, hasSupplier);
    const accounts = await loadAssetAccounts(client, ['FIXED_ASSET', role]);
    memo += role === 'AP_CONTROL' ? ' — bought on supplier credit' : ' — settled directly';
    legs = [
      { accountId: accounts.FIXED_ASSET.id, increase: true, amount: cost, memo },
      role === 'AP_CONTROL'
        ? controlLeg(
            accounts.AP_CONTROL,
            true,
            cost,
            input.supplierId || null,
            input.supplierName || 'Fixed asset supplier',
            memo
          )
        : { accountId: accounts[role].id, increase: false, amount: cost, memo },
    ];
  }

  return postJournalLegs(client, {
    journalDateAD: input.dateAD,
    branchId: input.branchId,
    memo,
    sourceType: 'FIXED_ASSET_ACQUISITION',
    sourceId: input.assetId,
    actor: input.actor || null,
    legs,
  });
}

export interface FixedAssetVoidInput {
  assetId: string;
  tagNumber: string;
  branchId: string;
  dateAD: string;
  reason: string;
  actor?: string | null;
}

/**
 * Void a capitalization: mirror the acquisition journal's legs so the ledger
 * returns to where it was before the asset existed. A stock-funded deploy has
 * no acquisition journal (the value moved through the CPE-asset posting), so
 * there is nothing to reverse here and the caller still restores the unit.
 */
async function mirrorSourceJournal(
  client: AccountingClient,
  opts: {
    sourceType: string;
    sourceId: string;
    reversalSourceType: string;
    dateAD: string;
    branchId: string;
    memo: string;
    actor?: string | null;
  }
) {
  const source = (
    await client.query(JOURNAL_FIND_BY_SOURCE_SQL, [opts.sourceType, opts.sourceId])
  ).rows[0];
  if (!source) return null;
  // A retried reversal must not post a second contra.
  const already = (
    await client.query(JOURNAL_FIND_BY_SOURCE_SQL, [opts.reversalSourceType, opts.sourceId])
  ).rows[0];
  if (already) return null;
  const [lineRows, subledgerRows] = await Promise.all([
    client.query(JOURNAL_LINES_SQL, [source.id]),
    client.query(JOURNAL_SUBLEDGER_SQL, [source.id]),
  ]);
  const lines = lineRows.rows as any[];
  if (lines.length === 0) return null;
  const subledgerByLine = new Map<string, any>(
    (subledgerRows.rows as any[]).map((entry) => [entry.journalLineId, entry])
  );
  const accountIds = [...new Set(lines.map((line) => String(line.accountId)))];
  const balanceRows = (await client.query(ACCOUNT_NORMAL_BALANCES_SQL, [accountIds])).rows as any[];
  const normalBalanceById = new Map(
    balanceRows.map((row) => [String(row.id), String(row.normalBalance || 'D').toUpperCase()])
  );
  const legs: JournalLeg[] = lines.map((line) => {
    const debit = Number(line.debit) || 0;
    const normalBalance = normalBalanceById.get(String(line.accountId)) || 'D';
    // Mirror the side the original leg posted on: a debit reverses to a
    // credit and vice versa. `increase` is relative to the account's normal
    // side, so the same side means true and the opposite side means false.
    const reversalSide = debit > 0 ? 'C' : 'D';
    const leg: JournalLeg = {
      accountId: String(line.accountId),
      increase: (normalBalance === 'D') === (reversalSide === 'D'),
      amount: Math.max(debit, Number(line.credit) || 0),
      memo: opts.memo,
    };
    const subledger = subledgerByLine.get(String(line.id));
    if (subledger) {
      leg.subledgerType = subledger.subledgerType;
      leg.partyId = subledger.partyId;
      leg.partyName = subledger.partyName || undefined;
    }
    return leg;
  });
  return postJournalLegs(client, {
    journalDateAD: opts.dateAD,
    branchId: opts.branchId,
    memo: opts.memo,
    sourceType: opts.reversalSourceType,
    sourceId: opts.sourceId,
    actor: opts.actor || null,
    legs,
  });
}

/**
 * Void a capitalization: mirror the acquisition journal's legs so the ledger
 * returns to where it was before the asset existed. A stock-funded deploy has
 * no acquisition journal (the value moved through the CPE-asset posting), so
 * there is nothing to reverse here and the caller still restores the unit.
 */
export async function postFixedAssetVoidJournal(
  client: AccountingClient,
  input: FixedAssetVoidInput
) {
  return mirrorSourceJournal(client, {
    sourceType: 'FIXED_ASSET_ACQUISITION',
    sourceId: input.assetId,
    reversalSourceType: 'FIXED_ASSET_VOID',
    dateAD: input.dateAD,
    branchId: input.branchId,
    memo: `Void capitalization of fixed asset ${input.tagNumber}: ${input.reason}`.slice(0, 300),
    actor: input.actor || null,
  });
}

export interface FixedAssetDisposalReversalInput {
  assetId: string;
  tagNumber: string;
  branchId: string;
  dateAD: string;
  reason: string;
  actor?: string | null;
}

/**
 * Reverse a disposal: mirror the disposal journal so the cost, the accumulated
 * depreciation it cleared and the proceeds/gain/loss all return to the ledger.
 * The register restores the asset and removes the disposal date; depreciation
 * already charged up to that date is deliberately kept, because reversing the
 * disposal does not un-use the asset.
 */
export async function postFixedAssetDisposalReversalJournal(
  client: AccountingClient,
  input: FixedAssetDisposalReversalInput
) {
  return mirrorSourceJournal(client, {
    sourceType: 'FIXED_ASSET_DISPOSAL',
    sourceId: input.assetId,
    reversalSourceType: 'FIXED_ASSET_DISPOSAL_REVERSAL',
    dateAD: input.dateAD,
    branchId: input.branchId,
    memo: `Reversal of disposal of fixed asset ${input.tagNumber}: ${input.reason}`.slice(0, 300),
    actor: input.actor || null,
  });
}

export interface FixedAssetDepreciationInput {
  assetId: string;
  tagNumber: string;
  branchId: string;
  periodKey: string;
  dateAD: string;
  amount: number;
  actor?: string | null;
}

/** One period's depreciation for one asset: expense → accumulated depreciation. */
export async function postFixedAssetDepreciationJournal(
  client: AccountingClient,
  input: FixedAssetDepreciationInput
) {
  const amount = roundMoney(Math.max(0, Number(input.amount) || 0));
  if (amount < 0.005) return null;
  const accounts = await loadAssetAccounts(client, [
    'DEPRECIATION_EXPENSE',
    'ACCUMULATED_DEPRECIATION',
  ]);
  const memo = `Depreciation of fixed asset ${input.tagNumber} for ${input.periodKey}`;
  // The accumulated-depreciation account is credit-normal, so charging the
  // period INCREASES it even though that is a credit that reduces book value.
  const legs: JournalLeg[] = [
    { accountId: accounts.DEPRECIATION_EXPENSE.id, increase: true, amount, memo },
    { accountId: accounts.ACCUMULATED_DEPRECIATION.id, increase: true, amount, memo },
  ];
  return postJournalLegs(client, {
    journalDateAD: input.dateAD,
    branchId: input.branchId,
    memo,
    sourceType: 'FIXED_ASSET_DEPRECIATION',
    sourceId: `${input.assetId}:${input.periodKey}`,
    actor: input.actor || null,
    legs,
  });
}

export interface FixedAssetDisposalInput {
  assetId: string;
  tagNumber: string;
  branchId: string;
  dateAD: string;
  proceeds?: number;
  paymentMethod?: string | null;
  actor?: string | null;
}

/**
 * Dispose of a capitalised asset: clear its posted cost and accumulated
 * depreciation, bring in the proceeds, and recognise the difference as a gain
 * or a loss. The cost account is whichever one actually holds the value
 * (direct capitalisation vs stock-deployed CPE), read from the journal lines.
 */
export async function postFixedAssetDisposalJournal(
  client: AccountingClient,
  input: FixedAssetDisposalInput
) {
  const existing = (await client.query(JOURNAL_FIND_BY_SOURCE_SQL, [
    'FIXED_ASSET_DISPOSAL',
    input.assetId,
  ])).rows[0];
  if (existing) {
    throw new ApiError(
      409,
      `Fixed asset ${input.tagNumber} is already disposed in the ledger (journal ${existing.journalNo}).`
    );
  }

  const accounts = await loadAssetAccounts(
    client,
    ['FIXED_ASSET', 'ACCUMULATED_DEPRECIATION'],
    ['CPE_ASSET', 'CASH', 'BANK', 'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL']
  );
  const [fixedValue, cpeValue] = await Promise.all([
    client.query(JOURNAL_SOURCE_ACCOUNT_NET_SQL, [input.assetId, [accounts.FIXED_ASSET.id]]),
    accounts.CPE_ASSET
      ? client.query(JOURNAL_SOURCE_ACCOUNT_NET_SQL, [input.assetId, [accounts.CPE_ASSET.id]])
      : Promise.resolve({ rows: [{ net: 0 }] } as any),
  ]);
  const fixedCost = roundMoney(Math.max(0, Number(fixedValue.rows[0]?.net) || 0));
  const cpeCost = roundMoney(Math.max(0, Number(cpeValue.rows[0]?.net) || 0));
  const cost = roundMoney(fixedCost + cpeCost);
  if (cost < 0.005) {
    throw new ApiError(
      409,
      `Fixed asset ${input.tagNumber} has no posted cost in this branch's ledger, so a disposal would credit an asset that was never capitalised. Capitalise it first, then dispose.`
    );
  }

  const accumulatedResult = await client.query(ASSET_DEPRECIATION_POSTED_SQL, [
    `${input.assetId}:`,
    accounts.ACCUMULATED_DEPRECIATION.id,
  ]);
  const accumulated = Math.min(
    roundMoney(Math.max(0, Number(accumulatedResult.rows[0]?.posted) || 0)),
    cost
  );
  const proceeds = roundMoney(Math.max(0, Number(input.proceeds) || 0));
  const netBookValue = roundMoney(cost - accumulated);
  const gain = proceeds > netBookValue ? roundMoney(proceeds - netBookValue) : 0;
  const loss = proceeds < netBookValue ? roundMoney(netBookValue - proceeds) : 0;

  const memo = `Disposal of fixed asset ${input.tagNumber}`;
  const legs: JournalLeg[] = [];
  if (accumulated > 0) {
    legs.push({
      accountId: accounts.ACCUMULATED_DEPRECIATION.id,
      increase: false,
      amount: accumulated,
      memo: `${memo} — accumulated depreciation cleared`,
    });
  }
  if (proceeds > 0) {
    const role = settlementRole(input.paymentMethod, false);
    if (role === 'AP_CONTROL') {
      throw new ApiError(400, 'Disposal proceeds must be received by cash or bank, not on credit.');
    }
    legs.push({
      accountId: needAccount(accounts, role, 'fixed-asset disposal').id,
      increase: true,
      amount: proceeds,
      memo: `${memo} — proceeds received`,
    });
  }
  if (loss > 0) {
    legs.push({
      accountId: needAccount(accounts, 'LOSS_ON_DISPOSAL', 'fixed-asset disposal').id,
      increase: true,
      amount: loss,
      memo: `${memo} — loss on disposal`,
    });
  }
  if (fixedCost > 0) {
    legs.push({
      accountId: accounts.FIXED_ASSET.id,
      increase: false,
      amount: fixedCost,
      memo: `${memo} — cost cleared`,
    });
  }
  if (cpeCost > 0) {
    legs.push({
      accountId: needAccount(accounts, 'CPE_ASSET', 'fixed-asset disposal').id,
      increase: false,
      amount: cpeCost,
      memo: `${memo} — deployed CPE cost cleared`,
    });
  }
  if (gain > 0) {
    legs.push({
      accountId: needAccount(accounts, 'GAIN_ON_DISPOSAL', 'fixed-asset disposal').id,
      increase: true,
      amount: gain,
      memo: `${memo} — gain on disposal`,
    });
  }

  return postJournalLegs(client, {
    journalDateAD: input.dateAD,
    branchId: input.branchId,
    memo,
    sourceType: 'FIXED_ASSET_DISPOSAL',
    sourceId: input.assetId,
    actor: input.actor || null,
    legs,
  });
}

/**
 * The cost actually capitalised for one asset, summed across the direct-asset
 * and stock-deployed accounts. Zero means no acquisition journal exists (a
 * legacy register row), and a run must not depreciate a value the ledger does
 * not carry.
 */
export async function readFixedAssetCostValue(client: AccountingClient, assetId: string): Promise<number> {
  const accounts = await loadAssetAccounts(client, [], ['FIXED_ASSET', 'CPE_ASSET']);
  const accountIds = [accounts.FIXED_ASSET?.id, accounts.CPE_ASSET?.id].filter(Boolean) as string[];
  if (accountIds.length === 0) return 0;
  const result = await client.query(JOURNAL_SOURCE_ACCOUNT_NET_SQL, [assetId, accountIds]);
  return roundMoney(Math.max(0, Number(result.rows[0]?.net) || 0));
}

/** Accumulated depreciation already posted for one asset. */
export async function readFixedAssetDepreciationPosted(
  client: AccountingClient,
  assetId: string
): Promise<number> {
  const accounts = await loadAssetAccounts(client, [], ['ACCUMULATED_DEPRECIATION']);
  if (!accounts.ACCUMULATED_DEPRECIATION) return 0;
  const result = await client.query(ASSET_DEPRECIATION_POSTED_SQL, [
    `${assetId}:`,
    accounts.ACCUMULATED_DEPRECIATION.id,
  ]);
  return roundMoney(Math.max(0, Number(result.rows[0]?.posted) || 0));
}
