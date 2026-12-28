/**
 * GET /api/serial-log answers in two shapes.
 *
 * The legacy full read returns a bare array; the paged and keyset routes return
 * an envelope (`{ items, data, nextCursor, hasMore, statusCounts }`). The client
 * decided between them on `page`/`all` only, so the register's cursor read took
 * the array branch and called `.map` on the envelope object — the
 * "(rows || []).map is not a function" error on the Serial Log Register, which
 * also left its search looking broken because every fetch threw.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { getSerialLogs, getSerialRegisterPage } from '../client/src/services/api/inventory';
import { clearRecentBootstrapCache } from '../client/src/utils/sessionCache';
import { inAct } from './harness/mount';
import {
  bootstrapFixture,
  installApiStubs,
  installEventSource,
  mountAppRouteTree,
  seedSession,
  settleUntil,
} from './harness/appRouteTreeProbe';
import type { User } from '../client/src/types';

test('a cursor read is an envelope, with parsed history on both row aliases', async () => {
  const realFetch = globalThis.fetch;
  let requested = '';
  globalThis.fetch = (async (input: any) => {
    requested = String(input);
    return new Response(
      JSON.stringify({
        items: [{ id: 'sl-1', deviceSerial: 'ABC123', history: '[{"status":"IN_STOCK"}]' }],
        data: [{ id: 'sl-1', deviceSerial: 'ABC123', history: '[{"status":"IN_STOCK"}]' }],
        nextCursor: 'next-page',
        hasMore: true,
        statusCounts: { IN_STOCK: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as any;

  try {
    // Exactly what the register sends for its first cursor page.
    const page = (await getSerialLogs({ cursor: null, limit: 20 })) as any;
    assert.ok(!Array.isArray(page), 'a cursor page is an envelope, not a bare array');
    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, 'next-page');
    assert.deepEqual(
      page.items[0].history,
      [{ status: 'IN_STOCK' }],
      'the rows the table renders carry parsed history, not a JSON string'
    );
    assert.deepEqual(page.data, page.items, 'both aliases carry the parsed rows');
    assert.match(requested, /\/api\/serial-log\?/);
    assert.match(requested, /limit=20/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the all=1 register export parses history and keeps branch names on its data rows', async () => {
  const realFetch = globalThis.fetch;
  let requested = '';
  globalThis.fetch = (async (input: any) => {
    requested = String(input);
    return new Response(
      JSON.stringify({
        data: [
          {
            id: 'sl-export-1',
            deviceSerial: 'EXP-1',
            branchId: 'WH001',
            branchName: 'Warehouse',
            historyJson: '[{"status":"IN_STOCK"}]',
          },
        ],
        statusCounts: { IN_STOCK: 1 },
        window: { calendar: 'AD', fromAd: '2026-01-01', toAd: '2026-01-31' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as any;

  try {
    const page = await getSerialRegisterPage({ all: true, from: '2026-01-01', to: '2026-01-31' });
    assert.match(requested, /\/api\/serial-log\/register\?/);
    assert.match(requested, /all=1/);
    assert.equal(page.data?.length, 1, 'the export row must survive the envelope read');
    assert.deepEqual(page.items, page.data, 'both aliases carry the parsed export rows');
    assert.deepEqual(page.items?.[0].history, [{ status: 'IN_STOCK' }]);
    assert.equal(page.items?.[0].branchName, 'Warehouse');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a plain full read keeps the legacy bare-array shape', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([{ id: 'sl-2', deviceSerial: 'LEGACY', history: [] }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as any;

  try {
    const rows = (await getSerialLogs({ branchId: 'WH001' })) as any;
    assert.ok(Array.isArray(rows), 'without page/all/cursor the endpoint still answers with an array');
    assert.equal(rows[0].deviceSerial, 'LEGACY');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the serial register drill-down shows the events of an expanded row', async () => {
  const realFetch = globalThis.fetch;
  // The server sends the movement history as a JSON string named historyJson.
  const historyJson = JSON.stringify([
    {
      status: 'IN_STOCK',
      sourceType: 'PURCHASE',
      sourceId: 'pi-1',
      dateAD: '2025-10-12',
      notes: 'Received on purchase invoice PI-001',
    },
    {
      status: 'SOLD',
      sourceType: 'SALE',
      sourceId: 'si-1',
      dateAD: '2026-01-20',
      notes: 'Sold on invoice SI-001',
      by: 'Seed Admin',
    },
  ]);
  const row = {
    id: 'sl-pkr-06',
    deviceSerial: 'SN-SWT-008-PKR-06',
    ponSerial: 'PON-SN-SWT-008-PKR-06',
    macAddress: 'HWTC-SWT0006',
    productName: '8-Port Gigabit Switch',
    branchId: 'WH001',
    branchName: 'Warehouse',
    customerName: 'Pokhara Customer 03',
    status: 'SOLD',
    historyJson,
    createdAt: '2026-01-20T10:00:00Z',
    updatedAt: '2026-01-20T10:00:00Z',
  };
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/api/serial-log/register')) {
      return new Response(
        JSON.stringify({
          items: [row],
          data: [row],
          nextCursor: null,
          hasMore: false,
          statusCounts: { SOLD: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`unexpected request in the serial register render test: ${url}`);
  }) as typeof fetch;
  const admin = {
    id: 'u-serial-history',
    name: 'Serial History Admin',
    email: 'serial-history@example.com',
    role: 'SUPER_ADMIN',
    branchId: 'ALL',
    isActive: true,
  } as unknown as User;

  clearRecentBootstrapCache();
  window.history.replaceState({}, '', '/');
  seedSession('complete-serial-inventory', admin);
  const restoreEventSource = installEventSource();
  const restoreApi = installApiStubs({
    getBootstrapState: async () => ({
      ...bootstrapFixture,
      userPreferences: { ...bootstrapFixture.userPreferences, activeTab: 'complete-serial-inventory' },
    }),
  });
  const tree = mountAppRouteTree();

  try {
    assert.ok(
      await settleUntil(
        () => (tree.container.textContent || '').includes('SN-SWT-008-PKR-06'),
        50
      ),
      'the serial register must render the row'
    );
    assert.match(tree.container.textContent || '', /2 events/, 'the row must count its two history events');

    const toggle = tree.container.querySelector('button[title="Show history"]') as HTMLButtonElement | null;
    assert.ok(toggle, 'the row must carry its drill-down control');
    inAct(() => toggle.click());

    assert.ok(
      await settleUntil(
        () => (tree.container.textContent || '').includes('Received on purchase invoice PI-001'),
        20
      ),
      'opening the row must show its events'
    );
    const text = tree.container.textContent || '';
    assert.equal(text.includes('No history events recorded.'), false, 'a row with history must not show the empty message');
    assert.equal(tree.container.querySelectorAll('ol li').length, 2, 'both movement events must render');
    assert.match(text, /PURCHASE/);
    assert.match(text, /SALE/);
    assert.match(text, /Sold on invoice SI-001/);
    assert.match(text, /Action By: Seed Admin/);

    // The typeahead preview reads the same rows, so it must show the branch
    // name from the row instead of printing the raw branch id.
    const search = tree.container.querySelector('input[placeholder^="Search serial"]') as HTMLInputElement | null;
    assert.ok(search, 'the register search box must render');
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    inAct(() => {
      setValue.call(search, 'SN-SW');
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    assert.ok(
      await settleUntil(
        () => Array.from(tree.container.querySelectorAll('[role="option"]')).some((option) =>
          (option.textContent || '').includes('SN-SWT-008-PKR-06')
        ),
        20
      ),
      'typing must show the register preview'
    );
    const previewText = Array.from(tree.container.querySelectorAll('[role="option"]'))
      .map((option) => option.textContent || '')
      .find((value) => value.includes('SN-SWT-008-PKR-06')) || '';
    assert.match(previewText, /Warehouse/, 'the preview must show the branch name');
    assert.equal(previewText.includes('WH001'), false, 'the preview must not show the raw branch id');
  } finally {
    tree.unmount();
    restoreApi();
    restoreEventSource();
    globalThis.fetch = realFetch;
  }
});
