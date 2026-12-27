/**
 * The ledger entry for a cleared cheque.
 *
 * A credit sale and a credit purchase do not move money when the paper changes
 * hands, so the cheque wait in the register until the bank advice arrives. When
 * it does, the operator posts the cheque from the register and this service
 * writes the settlement:
 *
 *   received  debit the till/bank, credit AR control (customer subledger)
 *   issued    debit AP control (supplier subledger), credit the till/bank
 *
 * The journal carries the cheque number in its narration and links back through
 * the instrument's `posted_journal_id`, and the legacy `cheque_no` header stays
 * empty so the register lists the instrument once rather than twice. The credit
 * invoice it settled moves its paid amount at the same time, inside the same
 * transaction, so the party register and the ledger cannot disagree.
 *
 * Missing posting defaults refuse the posting and name the role; a closed period
 * or an inactive account refuses it too, through the journal engine.
 */
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import { randomUUID } from 'node:crypto';
import { ACCOUNT_BY_ID_SQL, ACCOUNTS_BY_POSTING_ROLES_SQL } from '../models/accounting.repo';
import {
  CHEQUE_INSTRUMENT_EXISTS_SQL,
  CHEQUE_INSTRUMENT_INSERT_SQL,
  CHEQUE_PARTY_BY_NAME_SQL,
  CHEQUE_PURCHASE_INVOICE_FOR_SETTLE_SQL,
  CHEQUE_SALES_INVOICE_FOR_SETTLE_SQL,
  SETTLE_PURCHASE_INVOICE_SQL,
  SETTLE_SALES_INVOICE_SQL,
  type ChequeSourceDocType,
} from '../models/chequeRegister.repo';
import { postJournalLegs, type AccountingClient, type JournalLeg } from './accounting.service';
import { resolveNarrationTemplate } from './narrationTemplate.service';

export interface ChequeInstrumentDocument {
  id: string;
  branchId: string;
  chequeNo: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  partyId?: string | null;
  amount: number | string;
  sourceDocType?: ChequeSourceDocType | null;
  sourceDocId?: string | null;
  sourceDocNo?: string | null;
}

export interface ChequeInstrumentCapture {
  branchId: string;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  partyId?: string | null;
  bankName?: string | null;
  amount: number | string;
  memo?: string | null;
  actor?: string | null;
  sourceDocType: ChequeSourceDocType;
  sourceDocId: string;
  sourceDocNo?: string | null;
}

/**
 * Record the instrument a credit sale or credit purchase arrived with.
 *
 * No payment row and no journal: the paper does not move money, so the invoice
 * stays unpaid and the ledger stays untouched until the cheque clears and the
 * operator posts it from the register. Called inside the invoice transaction, so
 * an invoice without its captured cheque never commits.
 */
export async function recordChequeInstrument(
  client: AccountingClient,
  input: ChequeInstrumentCapture
): Promise<{ id: string; chequeNo: string }> {
  const chequeNo = String(input.chequeNo || '').trim();
  if (!chequeNo) throw new ApiError(400, 'A cheque needs a cheque number.');
  const amount = roundMoney(Number(input.amount) || 0);
  if (amount <= 0) throw new ApiError(400, 'A cheque amount must be greater than zero.');
  const duplicate = await client.query(CHEQUE_INSTRUMENT_EXISTS_SQL, [input.branchId, chequeNo]);
  if (duplicate.rows[0]) {
    throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
  }
  const id = `chq-${randomUUID()}`;
  try {
    await client.query(CHEQUE_INSTRUMENT_INSERT_SQL, [
      id,
      input.branchId,
      chequeNo,
      input.chequeDateAD,
      input.chequeDateBS,
      input.direction,
      String(input.party || '').trim().slice(0, 200),
      text(input.bankName),
      amount,
      text(input.memo),
      input.actor || null,
      input.sourceDocType,
      input.sourceDocId,
      text(input.sourceDocNo),
      text(input.partyId),
    ]);
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
    }
    throw err;
  }
  return { id, chequeNo };
}

export interface ChequePostingInput {
  instrument: ChequeInstrumentDocument;
  /** The day the money appears in the ledger; the operator's choice. */
  postingDateAD: string;
  /** The till/bank ledger that receives or pays the money; the role default otherwise. */
  settlementAccountId?: string | null;
  actor?: string | null;
}

interface PostingAccount {
  id: string;
  code: string;
  name: string;
  isControl: boolean;
  subledgerType: string;
  accountKind?: string | null;
  isActive?: boolean;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function loadDefaults(
  client: AccountingClient,
  roles: Array<'AR_CONTROL' | 'AP_CONTROL' | 'BANK'>,
  label: string
): Promise<Record<string, PostingAccount>> {
  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [roles])).rows as PostingAccount[] &
    Array<{ postingRole?: string }>;
  const byRole: Record<string, PostingAccount> = {};
  for (const row of rows as any[]) {
    if (row.postingRole) byRole[row.postingRole] = row as PostingAccount;
  }
  const missing = roles.filter((role) => !byRole[role]);
  if (missing.length > 0) {
    throw new ApiError(
      400,
      `Accounting is not configured to post a cheque: no active account has the ${missing.join(
        ', '
      )} posting default. Set it in Accounting → Posting defaults, then post the cheque again.`
    );
  }
  return byRole;
}

async function loadSettlementAccount(
  client: AccountingClient,
  accountId: string
): Promise<PostingAccount> {
  const account = (await client.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0] as
    | PostingAccount
    | undefined;
  if (!account) {
    throw new ApiError(400, 'The selected bank/cash ledger no longer exists. Choose another account.');
  }
  if (account.isActive === false) {
    throw new ApiError(400, `The selected ledger ${account.code} is inactive. Choose another account.`);
  }
  if (account.accountKind !== 'BANK' && account.accountKind !== 'CASH') {
    throw new ApiError(
      400,
      `A cleared cheque settles through a bank or cash ledger; ${account.code} is ${account.accountKind || 'not one'}.`
    );
  }
  return account;
}

/** "Cheque 001234 - received - Sharma Traders": what the ledger and subledger show. */
function chequeMemo(instrument: ChequeInstrumentDocument): string {
  const verb = instrument.direction === 'RECEIVED' ? 'received from' : 'issued to';
  return `Cheque ${instrument.chequeNo} - ${verb} ${instrument.party}`;
}

function controlLeg(
  account: PostingAccount,
  increase: boolean,
  amount: number,
  partyName: string,
  partyId: string | null,
  memo: string
): JournalLeg {
  return {
    accountId: account.id,
    increase,
    amount,
    memo,
    subledgerType: account.subledgerType,
    partyName,
    partyId,
  };
}

/**
 * Post the cleared cheque and, when it was captured with a credit invoice,
 * settle that invoice by the same amount. Runs on the caller's transaction.
 */
export async function postChequeClearance(
  client: AccountingClient,
  input: ChequePostingInput
): Promise<{
  journalId: string;
  journalNo: string;
  settlementAccountId: string;
  settledInvoice: { id: string; amountPaid: number; paymentStatus: string } | null;
}> {
  const instrument = input.instrument;
  const amount = roundMoney(Number(instrument.amount) || 0);
  if (amount <= 0) throw new ApiError(400, 'A cheque needs an amount greater than zero to be posted.');
  const partyName = text(instrument.party);
  if (!partyName) throw new ApiError(400, 'A cheque needs a party to settle a ledger.');

  const received = instrument.direction === 'RECEIVED';
  let partyId = text(instrument.partyId);
  const docId = text(instrument.sourceDocId);
  const docType = text(instrument.sourceDocType);
  if (docId) {
    if (received && docType !== 'SALES_INVOICE') {
      throw new ApiError(400, 'A received cheque can only settle a sales invoice.');
    }
    if (!received && docType !== 'PURCHASE_INVOICE') {
      throw new ApiError(400, 'An issued cheque can only settle a purchase invoice.');
    }
    const invoice = (
      await client.query(
        received ? CHEQUE_SALES_INVOICE_FOR_SETTLE_SQL : CHEQUE_PURCHASE_INVOICE_FOR_SETTLE_SQL,
        [docId, instrument.branchId]
      )
    ).rows[0];
    if (!invoice) throw new ApiError(404, 'The linked invoice was not found in this branch.');
    if (String(invoice.status || 'POSTED') !== 'POSTED') {
      throw new ApiError(409, `The linked invoice is ${invoice.status} and cannot be settled.`);
    }
    const remaining = roundMoney(Number(invoice.grandTotal) - Number(invoice.amountPaid || 0));
    if (remaining <= 0.004 || String(invoice.paymentStatus) === 'PAID') {
      throw new ApiError(409, 'The linked invoice is already paid.');
    }
    if (amount > remaining + 0.005) {
      throw new ApiError(
        400,
        `The cheque amount NPR ${amount.toFixed(2)} is more than the unpaid invoice balance NPR ${remaining.toFixed(2)}.`
      );
    }
    if (partyId && invoice.partyId && String(partyId) !== String(invoice.partyId)) {
      throw new ApiError(409, 'The linked invoice belongs to a different party than this cheque.');
    }
    partyId = partyId || text(invoice.partyId);
  }
  if (!partyId) {
    const matches = (
      await client.query(CHEQUE_PARTY_BY_NAME_SQL, [
        partyName,
        instrument.branchId,
        received ? 'CUSTOMER' : 'SUPPLIER',
      ])
    ).rows;
    if (matches.length === 1) partyId = text(matches[0].partyId);
  }

  const controlRole = received ? 'AR_CONTROL' : 'AP_CONTROL';
  const chosen = text(input.settlementAccountId);
  const defaults = await loadDefaults(
    client,
    chosen ? [controlRole] : [controlRole, 'BANK'],
    'cleared cheques'
  );
  const settlement = chosen
    ? await loadSettlementAccount(client, chosen)
    : defaults.BANK;

  const memo =
    (await resolveNarrationTemplate(
      client,
      'CHEQUE',
      {
        cheque: instrument.chequeNo,
        party: instrument.party,
        direction: received ? 'received' : 'issued',
        amount: amount.toFixed(2),
      },
      instrument.chequeNo
    )) || chequeMemo(instrument);
  const legs: JournalLeg[] = received
    ? [
        { accountId: settlement.id, increase: true, amount, memo },
        controlLeg(defaults[controlRole], false, amount, partyName, partyId, memo),
      ]
    : [
        controlLeg(defaults[controlRole], false, amount, partyName, partyId, memo),
        { accountId: settlement.id, increase: false, amount, memo },
      ];

  const journal = await postJournalLegs(client, {
    journalDateAD: input.postingDateAD,
    branchId: instrument.branchId,
    memo,
    sourceType: 'CHEQUE_INSTRUMENT',
    sourceId: instrument.id,
    // Deliberately no chequeNo header: the register already lists this
    // instrument, and a header cheque number would list it a second time as a
    // voucher cheque. The narration carries the number instead.
    actor: input.actor || null,
    legs,
  });

  let settledInvoice: { id: string; amountPaid: number; paymentStatus: string } | null = null;
  if (docId) {
    const sql = received ? SETTLE_SALES_INVOICE_SQL : SETTLE_PURCHASE_INVOICE_SQL;
    const row = (await client.query(sql, [docId, amount, instrument.branchId])).rows[0];
    if (!row) {
      throw new ApiError(409, 'The linked invoice could not be settled.');
    }
    settledInvoice = {
      id: row.id,
      amountPaid: Number(row.amountPaid) || 0,
      paymentStatus: String(row.paymentStatus || 'UNPAID'),
    };
  }

  return {
    journalId: journal.id,
    journalNo: journal.journalNo,
    settlementAccountId: settlement.id,
    settledInvoice,
  };
}
