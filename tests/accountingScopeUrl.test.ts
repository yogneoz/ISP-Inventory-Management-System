/**
 * Accounting registers share one address-bar scope, and only the VISIBLE one
 * owns it.
 *
 * Every accounting tab stays mounted for the session (KeepMounted), so a
 * register that wrote the URL whenever its own state changed would flip the
 * link on every tab switch: five hidden registers fighting over one string.
 * These pins cover the two halves of the contract:
 *
 *   1. READ — a link opens the register on its branch (id or short code) and
 *      period, and is rewritten with the canonical id the reads use.
 *   2. OWNERSHIP — a hidden register never writes, and the register that
 *      becomes visible adopts the scope the link carries, so two tabs compare
 *      the same branch and period instead of silently changing both.
 *
 * Mounted through the real KeepMountedRoot context; no DB, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { inAct, mountTree } from './harness/mount';
import { KeepMountedRoot } from '../client/src/components/common/KeepMounted';
import { useAccountingScope } from '../client/src/components/accounting/AccountingRegisterShell';
import type { Branch, User } from '../client/src/types';

const branches = [
  { id: 'BR-KTM', code: 'KTM', name: 'Kathmandu (Head Office)', active: true },
  { id: 'BR-PKR', code: 'PKR', name: 'Pokhara Branch', active: true },
] as unknown as Branch[];

/** A global-scope account, so both branches are selectable. */
const admin = { id: 'u-admin', role: 'SUPER_ADMIN', branchId: 'ALL' } as unknown as User;

const PL = 'accounting-profit-loss';
const TB = 'accounting';

const setUrl = (search: string) => {
  window.history.replaceState(null, '', `/finance/accounting/profit-loss${search}`);
};

function Probe({ tab, target }: { tab: string; target: string }) {
  const scope = useAccountingScope(branches, admin, { tab, defaultFrom: '2026-07-17' });
  return h(
    'div',
    {
      'data-probe': tab,
      'data-branch': scope.branchId,
      'data-from': scope.fromDate,
      'data-to': scope.asOfDate,
    },
    h(
      'button',
      { type: 'button', onClick: () => scope.setBranchId(target) },
      'switch'
    )
  );
}

const registers = (activeTab: string) =>
  h(KeepMountedRoot, {
    activeTab,
    children: () => [
      h(Probe, { key: PL, tab: PL, target: 'BR-PKR' }),
      h(Probe, { key: TB, tab: TB, target: 'BR-KTM' }),
    ],
  });

const probeOf = (container: HTMLElement, tab: string) =>
  container.querySelector(`[data-probe="${tab}"]`) as HTMLElement;

const clickSwitch = (container: HTMLElement, tab: string) =>
  inAct(() => (probeOf(container, tab).querySelector('button') as HTMLButtonElement).click());

describe('accounting registers share the address-bar scope', () => {
  test('a link opens the register on its branch and period, and is rewritten with the canonical id', () => {
    setUrl('?branch=KTM&from=2026-07-17&to=2026-11-21');
    const tree = mountTree(registers(PL));
    try {
      const pl = probeOf(tree.container, PL);
      assert.equal(pl.getAttribute('data-branch'), 'BR-KTM', 'the short code in the link resolves to the branch id');
      assert.equal(pl.getAttribute('data-from'), '2026-07-17', 'the period start comes from the link');
      assert.equal(pl.getAttribute('data-to'), '2026-11-21', 'the period end comes from the link');
      assert.match(window.location.search, /branch=BR-KTM/, 'the link keeps the id the reads use, not the code');
    } finally {
      tree.unmount();
    }
  });

  test('only the visible register writes, and the register that becomes visible adopts the link', () => {
    setUrl('');
    const tree = mountTree(registers(PL));
    try {
      const fresh = new URLSearchParams(window.location.search);
      assert.equal(fresh.get('branch'), null, 'the default branch stays out of the link');
      assert.equal(
        fresh.get('from'),
        '2026-07-17',
        'the applied start is always in the link, even at this screen default, so two screens stay on one period'
      );
      assert.ok(fresh.get('to'), 'the as-of date is always in the link — it is what the report is about');

      clickSwitch(tree.container, PL);
      assert.match(window.location.search, /branch=BR-PKR/, 'the visible register publishes its scope');

      clickSwitch(tree.container, TB);
      assert.equal(
        probeOf(tree.container, TB).getAttribute('data-branch'),
        'BR-KTM',
        'the hidden register still changes its own state'
      );
      assert.match(
        window.location.search,
        /branch=BR-PKR/,
        'a hidden register must never overwrite the visible scope'
      );

      // Switching tabs hands over ownership: the new register adopts the link.
      tree.rerender(registers(TB));
      assert.equal(
        probeOf(tree.container, TB).getAttribute('data-branch'),
        'BR-PKR',
        'the register that becomes visible follows the shared scope'
      );
      assert.match(window.location.search, /branch=BR-PKR/, 'and the link stays on that scope');
    } finally {
      tree.unmount();
    }
  });
});
