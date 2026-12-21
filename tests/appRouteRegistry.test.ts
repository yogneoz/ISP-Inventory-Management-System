/**
 * A4 — the typed route table and AppRoutes.
 *
 * The tab tree must be declared exactly once, the root must not own the
 * keep-mounted wiring, and the permission metadata must come from the same
 * table the navigation guard reads. The behavioural cases use a stub table so
 * they test AppRoutes itself, not a screen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mountStubRoutes, stubRoutesElement } from './harness/appRoutesProbe';
import { NAV_TABS } from '../client/src/components/layout/Sidebar';
import { readScreenRoutes } from './harness/screenRouteSource';

const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), 'utf8');

test('A4: the tab tree is declared once, as a typed route table', () => {
  // The table itself moved to routes/screenRoutes.tsx (A4 module move); the
  // root must still compose it and render it through AppRoutes, so both files
  // are read and every assertion keeps its subject.
  const app = read('client/src/App.tsx');
  const table = readScreenRoutes();

  assert.doesNotMatch(app, /<KeepMountedRoot/, 'the root must not own the keep-mounted container');
  assert.doesNotMatch(app, /<KeepMounted\b/, 'the root must not wrap tabs itself');
  assert.match(
    table,
    /export function buildScreenRoutes\(props: ScreenRouteProps\): AppRoute\[\] \{/,
    'the route table must be declared by its own module'
  );
  assert.match(
    app,
    /const screenRoutes: AppRoute\[\] = buildScreenRoutes\(routeProps\);/,
    'App must build the route table through its module'
  );
  assert.match(
    app,
    /<AppRoutes activeTab=\{activeTab\} routes=\{screenRoutes\} premountTabs=\{DASHBOARD_PREMOUNT_TABS\.filter\(\(tab\) => canAccessTab\(tab\)\)\} \/>/,
    'App must render the routes through AppRoutes and pre-mount only the dashboards this account can open'
  );
  assert.match(
    read('client/src/routes/appRoutes.tsx'),
    /export const DASHBOARD_PREMOUNT_TABS: readonly NavTab\[\] = \[\s*'company-overview',\s*'dashboard',\s*'financial-statements',/,
    'AppRoutes must pin the three Overview dashboards'
  );

  const keys = [...table.matchAll(/screenRoute\('([^']+)'/g)].map((match) => match[1]);
  assert.equal(keys.length, 120, 'every tab must be declared in the table');
  assert.equal(new Set(keys).size, keys.length, 'a tab must not be declared twice');

  const navTabs = new Set(NAV_TABS as string[]);
  for (const key of keys) {
    assert.ok(navTabs.has(key), `${key} is not a NavTab — a stale route key would render a dead tab`);
  }
});

test('A4: permissions live with the routes, not in the root', () => {
  const app = read('client/src/App.tsx');
  const permissions = read('client/src/routes/tabPermissions.ts');
  const registry = read('client/src/routes/appRoutes.tsx');

  assert.ok(!app.includes("'po-create'"), 'the RBAC table must not stay in App');
  assert.match(
    app,
    /const canAccessTab = \(tab: NavTab\): boolean => isTabAccessible\(tab, currentUser\);/,
    'the root guard must delegate to the shared rule'
  );

  assert.match(permissions, /export const TAB_PERMISSIONS/, 'the operation table must be exported');
  assert.match(permissions, /export const SUPER_ADMIN_ONLY_TABS/, 'the admin-only list must be exported');
  assert.match(permissions, /export function isTabAccessible/, 'the one access rule must be exported');
  assert.match(permissions, /import\.meta\.env\?\.DEV/, 'the DEV-only gate must survive the move');

  assert.match(registry, /permission: TAB_PERMISSIONS\[key\]/, 'the route entry must carry its permission');
  assert.match(
    registry,
    /superAdminOnly: SUPER_ADMIN_ONLY_TABS\.includes\(key\)/,
    'the route entry must carry the Super-Admin flag'
  );
});

test('A4: AppRoutes is the only route-level keep-mounted renderer', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(process.cwd(), 'client/src'));

  const holders = files
    .filter((file) => !file.endsWith(path.join('components', 'common', 'KeepMounted.tsx')))
    .filter((file) => fs.readFileSync(file, 'utf8').includes('KeepMountedRoot'))
    .map((file) => path.relative(process.cwd(), file).replace(/\\/g, '/'));

  assert.deepEqual(holders, ['client/src/routes/appRoutes.tsx'], 'only AppRoutes may wrap the route tree');
});

test('A4: a disabled route never renders, even when it is the active tab', () => {
  const tree = mountStubRoutes('dev-statcard');
  try {
    const text = tree.container.textContent || '';
    assert.equal(text.includes('dev-body'), false, 'enabled:false must keep the element unmounted');
    assert.equal(text.includes('dashboard-body'), false, 'a never-active tab must not mount');
  } finally {
    tree.unmount();
  }
});

test('A4: activating a route mounts it once and hides it on switch', () => {
  const tree = mountStubRoutes('dashboard');
  try {
    const dash = tree.container.querySelector('[data-testid="dash"]');
    assert.ok(dash, 'the active route must render');

    tree.rerender(stubRoutesElement('customers'));
    assert.ok(tree.container.querySelector('[data-testid="customers"]'), 'the next route must mount');
    assert.ok(document.contains(dash), 'the previous route must stay mounted while hidden');

    tree.rerender(stubRoutesElement('dashboard'));
    assert.equal(
      tree.container.querySelector('[data-testid="dash"]'),
      dash,
      'returning to a route must reuse the mounted node, not remount it'
    );
  } finally {
    tree.unmount();
  }

  // Pre-mounted dashboard tabs render hidden before first activation, never
  // render for a disabled route, and reuse the node when activated.
  const pre = mountStubRoutes('customers', ['dashboard', 'dev-statcard']);
  try {
    const hiddenDash = pre.container.querySelector('[data-testid="dash"]');
    assert.ok(hiddenDash, 'a pre-mounted tab must render before its first activation');
    assert.equal(
      hiddenDash?.closest('[aria-hidden="true"]') !== null,
      true,
      'a pre-mounted tab must start hidden'
    );
    assert.ok(pre.container.querySelector('[data-testid="customers"]'), 'the active route must still show');
    assert.equal(
      (pre.container.textContent || '').includes('dev-body'),
      false,
      'a disabled route must ignore premount'
    );
    pre.rerender(stubRoutesElement('dashboard', ['dashboard']));
    assert.equal(
      pre.container.querySelector('[data-testid="dash"]'),
      hiddenDash,
      'activating a pre-mounted tab must reuse its mounted node'
    );
    assert.equal(
      hiddenDash?.closest('[aria-hidden="true"]'),
      null,
      'activation must reveal the pre-mounted tab'
    );
  } finally {
    pre.unmount();
  }
});
