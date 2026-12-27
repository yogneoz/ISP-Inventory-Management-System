/**
 * The journal for a custody write-off.
 *
 * A loss does not move inventory — the units left the shelf when they were
 * issued, and the issue already expensed them. What is wrong is only the P&L
 * line: the value sits in ordinary stock expense as if it had been consumed on
 * a job. The write-off reclassifies it, `Dr Stock Loss / Cr Stock Expense`, so
 * theft and breakage are reported apart from material used.
 *
 * The caller owns the transaction, exactly as for `postStockValueJournal`: the
 * loss movement and this journal commit or roll back together.
 */
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import {
  ACCOUNTS_BY_POSTING_ROLES_SQL,
  type PostingRole,
} from '../models/accounting.repo';
import {
  postJournalLegs,
  type AccountingClient,
  type JournalLeg,
} from './accounting.service';
import { resolveNarrationTemplate } from './narrationTemplate.service';

const LOSS_ROLES = ['STOCK_LOSS', 'STOCK_EXPENSE'] as const satisfies readonly PostingRole[];

interface PostingAccount {
  id: string;
  code: string;
  name: string;
  postingRole?: string | null;
}

export interface CustodyLossJournalInput {
  branchId: string;
  journalDateAD: string;
  /** `movement:<id>` — one journal per loss movement, and only one. */
  sourceId: string;
  memo: string;
  value: number;
  actor?: string | null;
  /** Values available to the CUSTODY narration placeholders. */
  employeeId?: string | null;
  productId?: string | null;
  reason?: string | null;
}

export async function postCustodyLossJournal(
  client: AccountingClient,
  input: CustodyLossJournalInput
) {
  const value = roundMoney(Number(input.value) || 0);
  if (!(value > 0)) return null;

  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [LOSS_ROLES])).rows as PostingAccount[];
  const byRole: Record<string, PostingAccount> = {};
  for (const row of rows) {
    if (row.postingRole) byRole[row.postingRole] = row;
  }
  const missing = LOSS_ROLES.filter((role) => !byRole[role]);
  if (missing.length > 0) {
    throw new ApiError(
      400,
      `Accounting is not configured for custody write-offs: no active account has the ${missing.join(
        ', '
      )} posting default. Set it in Accounting \u2192 Posting defaults, then record the loss again.`
    );
  }

  const memo =
    (await resolveNarrationTemplate(
      client,
      'CUSTODY',
      {
        employee: input.employeeId,
        product: input.productId,
        reason: input.reason,
      },
      input.sourceId
    )) || String(input.memo || 'Custody write-off');
  const legs: JournalLeg[] = [
    {
      accountId: byRole.STOCK_LOSS.id,
      increase: true,
      amount: value,
      memo: `${memo} \u2014 stock loss`,
    },
    {
      accountId: byRole.STOCK_EXPENSE.id,
      increase: false,
      amount: value,
      memo: `${memo} \u2014 reclassified from stock expense`,
    },
  ];

  return postJournalLegs(client, {
    journalDateAD: input.journalDateAD,
    branchId: input.branchId,
    memo,
    sourceType: 'CUSTODY_LOSS',
    sourceId: input.sourceId,
    actor: input.actor || null,
    legs,
  });
}
