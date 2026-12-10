/**
 * A fresh install with NO fiscal year must still open its period registers.
 *
 * PROVES:
 *   - `scopePending` clears when the app reports an EMPTY fiscal-year list, so a
 *     register does not wait for a year that will never arrive (the bug: the
 *     gate waited on the YEAR, so the VAT register, purchase bills and sales
 *     returns stayed on "Loading…" for good);
 *   - with no fiscal year the period has NO bounds at all, so the register's
 *     first paged read is an all-dates walk the server accepts as bounded, and
 *     rows paint;
 *   - with a fiscal year the first paged read still carries BOTH bounds
 *     (dateFromAD + dateToAD), the behaviour the fix in #40 introduced.
 */
import * as React from 'react';
import { act } from 'react';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mountTree } from './harness/mount';
import { ScopeProvider, useScope } from '../client/src/contexts/ScopeContext';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { PurchaseInvoices } from '../client/src/features/procurement/PurchaseInvoices';
import { useRegisterPeriodFilter } from '../client/src/hooks/useRegisterPeriodFilter';
import { api } from '../client/src/services/api';

const h = React.createElement;

const FY = {
  id: 'fy-nofy-1',
  code: '2082/83',
  startDateAD: '2026-07-17',
  endDateAD: '2027-07-16',
  startDateBS: '2082-04-01',
  endDateBS: '2083-03-31',
  isActive: true,
} as any;

const user = {
  id: 'u-nofy',
  email: 'nofy@example.com',
  name: 'No Year Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: ['ALL'],
} as any;

const invoice = {
  id: 'inv-nofy-1',
  invoiceNumber: 'PI-NOFY-1',
  vendorBillNumber: 'VB-NOFY-1',
  supplierName: 'Acme Supplier',
  branchId: 'b1',
  poReferenceId: '',
  invoiceDateAD: '2026-10-01',
  taxableAmount: 100,
  vatAmount: 13,
  grandTotal: 113,
  amountPaid: 0,
  paymentStatus: 'UNPAID',
  items: [{ productName: 'Router', quantity: 1 }],
} as any;

const settle = async (rounds = 8) => {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

/**
 * Plays the root's bootstrap hand-over: the year list (possibly EMPTY), then,
 * unless `select: false`, the resolved year. The instant cache ships the list
 * BEFORE the live bootstrap chooses the year, so `select: false` is that gap.
 */
const ScopeSeed: React.FC<{ years?: any[]; select?: boolean }> = ({ years = [], select = true }) => {
  const scope = useScope();
  React.useEffect(() => {
    if (years.length) {
      scope.setFiscalYears(years);
      if (select) scope.setSelectedFiscalYearId(years[0].id);
    }
    scope.setScopeLoaded(true);
  }, []);
  return null;
};

/** Reads the shared period hook the way a register does. */
function PeriodProbe({ sink }: { sink: Record<string, unknown> }) {
  const period = useRegisterPeriodFilter();
  sink.scopePending = period.scopePending;
  sink.from = period.from;
  sink.to = period.to;
  return null;
}

function mountPeriod(years: any[], select = true) {
  const sink: Record<string, unknown> = {};
  const tree = mountTree(
    h(
      ScopeProvider,
      null,
      h(ScopeSeed, { years, select }),
      h(
        BootstrapDataProvider as any,
        { initial: { companyProfile: null, products: [], branches: [], suppliers: [], stock: [], purchaseOrders: [] } },
        h(PeriodProbe, { sink }) as any
      ) as any
    ) as any
  );
  return { tree, sink };
}

describe('a register on an install with no fiscal year', () => {
  test('the period gate opens on an EMPTY year list and leaves the range unbounded', async () => {
    const { tree, sink } = mountPeriod([]);
    try {
      await settle();
      assert.equal(sink.scopePending, false, 'an empty year list is an answer: stop waiting');
      assert.equal(sink.from, '', 'no fiscal year means no opening bound');
      assert.equal(sink.to, '', 'no fiscal year means no closing bound either');
    } finally {
      tree.unmount();
    }
  });

  test('the year list before the selection keeps the gate closed', async () => {
    const { tree, sink } = mountPeriod([FY], false);
    try {
      await settle();
      assert.equal(sink.scopePending, true, 'the header year is still coming: do not read yet');
    } finally {
      tree.unmount();
    }
  });

  test('with a fiscal year the gate still opens on that year window', async () => {
    const { tree, sink } = mountPeriod([FY]);
    try {
      await settle();
      assert.equal(sink.scopePending, false);
      assert.equal(sink.from, '2026-07-17');
      assert.notEqual(sink.to, '', 'the closing bound is the year end or today');
    } finally {
      tree.unmount();
    }
  });
});

describe('purchase bills on an install with no fiscal year', () => {
  const original = api.getPurchaseInvoices;
  const calls: any[] = [];

  beforeEach(() => {
    calls.length = 0;
    api.getPurchaseInvoices = (async (params: any) => {
      calls.push(params);
      return {
        data: [invoice],
        items: [invoice],
        nextCursor: null,
        hasMore: false,
        totalItems: 1,
        sums: { taxable: 100, vat: 13, grand: 113, unpaid: 113 },
      };
    }) as any;
  });

  afterEach(() => {
    api.getPurchaseInvoices = original;
  });

  test('reads with no date bounds and paints its rows instead of hanging', async () => {
    const tree = mountTree(
      h(
        ScopeProvider,
        null,
        h(ScopeSeed, { years: [] }),
        h(
          DialogProvider as any,
          null,
          h(
            BootstrapDataProvider as any,
            { initial: { companyProfile: null, products: [], branches: [], suppliers: [], stock: [], purchaseOrders: [] } },
            h(PurchaseInvoices, {
              currentUser: user,
              invoices: [],
              selectedBranchId: 'ALL',
              dateMode: 'AD',
              onCreateInvoice: async () => {},
              onRecordPayment: async () => {},
              onDeleteInvoice: async () => {},
            } as any) as any
          ) as any
        ) as any
      ) as any
    );
    try {
      await settle(12);
      const paged = calls.filter((params) => params && params.limit);
      assert.ok(paged.length > 0, 'the register must read even with no fiscal year');
      assert.equal(paged[0].dateFromAD, undefined, 'no opening bound is sent');
      assert.equal(paged[0].dateToAD, undefined, 'no closing bound is sent either');
      assert.ok(
        tree.container.querySelector('button[aria-label="View bill PI-NOFY-1"]'),
        'the row must paint instead of a permanent loading state'
      );
      assert.equal(
        /Loading/i.test(tree.container.textContent || ''),
        false,
        'the register must not stay on Loading…'
      );
    } finally {
      tree.unmount();
    }
  });
});
