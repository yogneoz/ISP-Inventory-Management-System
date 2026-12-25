/**
 * Depreciation posting UI path.
 *
 * The depreciation register must expose a posting action to roles that hold
 * `fin-depreciation-post`. The dialog must send the chosen branch and AD month
 * to the server, refresh the register after the server accepts the run, and
 * show the server's result. Roles without the permission must not see the
 * action.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import React, { act, createElement } from 'react';
import { mountTree, type MountedTree } from './harness/mount';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { DepreciationRegister } from '../client/src/features/finance/DepreciationRegister';
import { api } from '../client/src/services/api';

const branches = [{ id: 'b1', code: 'B1', name: 'Main Branch', address: '' }] as any[];
const companyProfile = {
  id: 'c1',
  name: 'Test ISP',
  address: 'Kathmandu',
  phone: '9800000000',
  email: 'test@example.com',
  panNumber: '000000000',
  currencyCode: 'NPR',
  currencySymbol: 'NPR',
  currencyLocale: 'en-IN',
  currencyPosition: 'before',
  currencyDecimals: 2,
  defaultTaxRate: 13,
} as any;
const accountant = {
  id: 'u-acc',
  email: 'acc@example.com',
  name: 'Accountant',
  role: 'ACCOUNTANT',
  branchId: 'b1',
  allowedBranchIds: ['b1'],
} as any;
const branchManager = { ...accountant, id: 'u-bm', role: 'BRANCH_MANAGER' } as any;

const overview = {
  total: 1,
  counts: { ACTIVE: 1 },
  totals: { acquisitionCost: 1000, accumulatedDepreciation: 100, netBookValue: 900 },
  closing: { activeCount: 1, annualDepreciation: 150, missingRateCount: 0, missingRateTags: [] },
  categories: [],
  groups: [],
} as any;

const settle = async (rounds = 3): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const renderRegister = (user: any, selectedBranchId = 'ALL'): MountedTree =>
  mountTree(
    createElement(
      DialogProvider as any,
      null,
      createElement(
        BootstrapDataProvider,
        { initial: { branches, companyProfile } },
        createElement(DepreciationRegister, {
          selectedBranchId,
          asOfDateAD: '2026-12-15',
          dateMode: 'AD',
          currentUser: user,
        })
      )
    )
  );

const findButton = (root: ParentNode, pattern: RegExp): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find((button) =>
    pattern.test((button.textContent || '').trim())
  ) as HTMLButtonElement | undefined;

describe('depreciation posting UI path', () => {
  const real = {
    overview: api.getFixedAssetOverview,
    cursor: api.getFixedAssetCursorPage,
    export: api.getFixedAssetExport,
    post: api.postFixedAssetDepreciation,
  };
  let overviewCalls = 0;

  beforeEach(() => {
    overviewCalls = 0;
    api.getFixedAssetOverview = (async () => {
      overviewCalls += 1;
      return overview;
    }) as any;
    api.getFixedAssetCursorPage = (async () => ({
      data: [],
      totalItems: 0,
      page: 1,
      pageSize: 15,
      items: [],
      nextCursor: null,
      hasMore: false,
    })) as any;
    api.getFixedAssetExport = (async () => ({
      data: [],
      totalItems: 0,
      page: 1,
      pageSize: 15,
    })) as any;
  });

  afterEach(() => {
    api.getFixedAssetOverview = real.overview;
    api.getFixedAssetCursorPage = real.cursor;
    api.getFixedAssetExport = real.export;
    api.postFixedAssetDepreciation = real.post;
  });

  test('the register posts the selected branch and month, refreshes and shows the result', async () => {
    const posts: Array<{ branchId: string; periodKey: string }> = [];
    api.postFixedAssetDepreciation = (async (input: { branchId: string; periodKey: string }) => {
      posts.push(input);
      return {
        periodKey: '2026-12',
        branchId: 'b1',
        journalDateAD: '2026-12-31',
        posted: [
          {
            assetId: 'a1',
            tagNumber: 'FA-1',
            amount: 125,
            journalNo: 'JV-1',
            accumulatedBefore: 0,
            accumulatedAfter: 125,
            base: 1000,
            netBookValueAfter: 875,
          },
        ],
        alreadyPosted: [],
        skipped: [],
        total: 125,
        journalTotal: 125,
        assetCount: 1,
        message: 'Posted depreciation of NPR 125.00 for 1 asset(s) in 2026-12.',
      };
    }) as any;

    const tree = renderRegister(accountant);
    try {
      await settle();
      const open = findButton(tree.container, /^Post Depreciation$/i);
      assert.ok(open, 'a role with fin-depreciation-post must see the posting action');
      act(() => open!.click());
      await settle();

      const dialog = tree.container.querySelector('[role="dialog"]') as HTMLElement | null;
      assert.ok(dialog, 'the posting dialog must open');
      const branch = dialog!.querySelector('#depreciation-post-branch') as HTMLSelectElement | null;
      const period = dialog!.querySelector('#depreciation-post-period') as HTMLInputElement | null;
      assert.equal(branch?.value, 'b1', 'the first allowed branch is selected by default');
      assert.equal(period?.value, '2026-12', 'the default month follows the screen as-of date');

      const form = dialog!.querySelector('form');
      assert.ok(form, 'the dialog must render a form');
      act(() => {
        form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await settle();

      const dialogs = [...tree.container.querySelectorAll('[role="dialog"]')] as HTMLElement[];
      const confirmDialog = dialogs[dialogs.length - 1] ?? null;
      assert.ok(confirmDialog, 'posting must ask for confirmation');
      assert.match(
        confirmDialog!.textContent || '',
        /Post depreciation for Main Branch in 2026-12/,
        'the confirmation must name the branch and month'
      );
      const confirm = findButton(confirmDialog!, /^Post depreciation$/i);
      assert.ok(confirm, 'the confirmation must offer the posting action');
      act(() => confirm!.click());
      await settle(6);

      assert.deepEqual(posts, [{ branchId: 'b1', periodKey: '2026-12' }]);
      assert.ok(overviewCalls >= 2, 'the register must refresh after a successful posting');
      const notice = [...tree.container.querySelectorAll('[role="dialog"]')].find((node) =>
        /Posted depreciation of NPR 125\.00/.test(node.textContent || '')
      );
      assert.ok(notice, 'the success notice must show the server result');
    } finally {
      tree.unmount();
    }
  });

  test('a role without fin-depreciation-post does not see the posting action', async () => {
    const tree = renderRegister(branchManager);
    try {
      await settle();
      assert.equal(
        findButton(tree.container, /^Post Depreciation$/i),
        undefined,
        'the posting action must stay hidden without the finance permission'
      );
    } finally {
      tree.unmount();
    }
  });
});
