/**
 * Prewarm lifecycle behavior shared by the three pre-mounted dashboards.
 *
 * A fresh hidden prewarm is reused on first open. A failed prewarm retries
 * once. A read taken before a refresh token changed, or older than the age
 * limit, refreshes once on first open. Refresh tokens changed while hidden do
 * not trigger hidden reads. A later re-activation still reads once through the
 * activation key without a duplicate from the token sync.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, useEffect } from 'react';
import { mountTree } from './harness/mount';
import {
  KeepMounted,
  KeepMountedRoot,
  PREWARM_MAX_AGE_MS,
  usePrewarmLifecycle,
} from '../client/src/components/common/KeepMounted';

interface Call {
  activationKey: number;
  revalidateKey: number;
  token: number;
}

interface Controls {
  token: number;
  mode: 'ok' | 'fail';
  maxAgeMs?: number;
  calls: Call[];
}

function LifecycleProbe({ controls }: { controls: Controls }) {
  const { activationKey, revalidateKey, markFailed, markLoaded } = usePrewarmLifecycle(
    'dashboard',
    controls.token,
    controls.maxAgeMs
  );
  useEffect(() => {
    controls.calls.push({ activationKey, revalidateKey, token: controls.token });
    if (controls.mode === 'fail') markFailed();
    else markLoaded(controls.token);
    // Deliberately follows only the load keys: a hidden token change must not
    // refetch until first open, and the callbacks are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activationKey, revalidateKey]);
  return h(
    'span',
    {
      'data-activation': String(activationKey),
      'data-revalidate': String(revalidateKey),
    },
    'probe'
  );
}

function treeFor(activeTab: string, controls: Controls) {
  return h(KeepMountedRoot, {
    activeTab,
    children: () =>
      h(KeepMounted, {
        visible: activeTab === 'dashboard',
        premount: true,
        children: h(LifecycleProbe, { controls }),
      }),
  });
}

function attrs(tree: ReturnType<typeof mountTree>) {
  const node = tree.container.querySelector('span');
  return {
    activation: node?.getAttribute('data-activation'),
    revalidate: node?.getAttribute('data-revalidate'),
  };
}

describe('usePrewarmLifecycle', () => {
  test('a fresh successful prewarm is reused on first open and re-activation reads once', () => {
    const controls: Controls = { token: 0, mode: 'ok', calls: [] };
    const tree = mountTree(treeFor('customers', controls));
    try {
      assert.equal(controls.calls.length, 1, 'hidden mount prewarms once');
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(controls.calls.length, 1, 'first open must reuse the fresh prewarm');
      assert.deepEqual(attrs(tree), { activation: '1', revalidate: '0' });

      tree.rerender(treeFor('customers', controls));
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(controls.calls.length, 2, 're-activation must read once');
      assert.deepEqual(attrs(tree), { activation: '2', revalidate: '0' });
    } finally {
      tree.unmount();
    }
  });

  test('a failed prewarm retries once on first open', () => {
    const calls: Call[] = [];
    let controls: Controls = { token: 0, mode: 'fail', calls };
    const tree = mountTree(treeFor('customers', controls));
    try {
      assert.equal(calls.length, 1, 'hidden mount prewarms once');
      controls = { ...controls, mode: 'ok' };
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(calls.length, 2, 'first open must retry the failed prewarm');
      assert.equal(calls[1]?.revalidateKey, 1);
      assert.deepEqual(attrs(tree), { activation: '1', revalidate: '1' });
    } finally {
      tree.unmount();
    }
  });

  test('a token changed while hidden refreshes once on first open but never fetches hidden', () => {
    const calls: Call[] = [];
    let controls: Controls = { token: 0, mode: 'ok', calls };
    const tree = mountTree(treeFor('customers', controls));
    try {
      controls = { ...controls, token: 1 };
      tree.rerender(treeFor('customers', controls));
      controls = { ...controls, token: 2 };
      tree.rerender(treeFor('customers', controls));
      assert.equal(calls.length, 1, 'hidden token bumps must not fetch');

      tree.rerender(treeFor('dashboard', controls));
      assert.equal(calls.length, 2, 'first open must refresh the out-of-date prewarm');
      assert.equal(calls[1]?.token, 2, 'the refresh must use the latest token');
      assert.deepEqual(attrs(tree), { activation: '1', revalidate: '1' });
    } finally {
      tree.unmount();
    }
  });

  test('a token changed while active refreshes once; re-open does not double-fetch', () => {
    const calls: Call[] = [];
    let controls: Controls = { token: 0, mode: 'ok', calls };
    const tree = mountTree(treeFor('dashboard', controls));
    try {
      assert.equal(calls.length, 1);
      controls = { ...controls, token: 1 };
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(calls.length, 2, 'an active token change refreshes once');

      controls = { ...controls, token: 2 };
      tree.rerender(treeFor('customers', controls));
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(calls.length, 3, 're-open with a changed token must do one read');
      assert.deepEqual(attrs(tree), { activation: '2', revalidate: '1' });
    } finally {
      tree.unmount();
    }
  });

  test('a prewarm older than the age limit refreshes once on first open', () => {
    assert.equal(PREWARM_MAX_AGE_MS, 60_000);
    const controls: Controls = { token: 0, mode: 'ok', maxAgeMs: 0, calls: [] };
    const tree = mountTree(treeFor('customers', controls));
    try {
      assert.equal(controls.calls.length, 1);
      tree.rerender(treeFor('dashboard', controls));
      assert.equal(controls.calls.length, 2, 'an old prewarm must refresh on first open');
      assert.deepEqual(attrs(tree), { activation: '1', revalidate: '1' });
    } finally {
      tree.unmount();
    }
  });
});
