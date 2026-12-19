/**
 * Nav-tab key guard for hidden-refresh hooks.
 *
 * A screen mounted through KeepMounted receives the active tab key from
 * screenRoutes.tsx. A typo or a route key that moved silently makes every
 * table lookup false: the visible register then looks hidden and stops
 * loading. This guard reads the route table and every screen that calls
 * useAnyTabActive / useDeferredKey, and fails when:
 *   1. a literal key passed to either hook is not a screenRoute key;
 *   2. a route that renders a hooked screen is not covered by that screen's
 *      literal key list;
 *   3. a screen using the route-provided `activeTab` prop has a route entry
 *      without an activeTab prop, or with a literal activeTab that disagrees
 *      with the route key.
 *
 * ReturnsRegister and StockOperations are pinned explicitly because they
 * fan one component out over several route keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readScreenRoutes } from './harness/screenRouteSource';

interface RouteEntry {
  key: string;
  component: string;
  hasActiveTabProp: boolean;
  activeTabAttrs: string[];
  block: string;
}

interface HookUsage {
  file: string;
  components: string[];
  literals: Set<string>;
  usesActiveTabProp: boolean;
}

const ROOT = process.cwd();

function parseRouteEntries(): RouteEntry[] {
  const source = readScreenRoutes();
  const starts = [...source.matchAll(/screenRoute\(\s*'([^']+)'/g)].map((match) => ({
    key: match[1],
    index: match.index!,
  }));
  assert.ok(starts.length > 0, 'screenRoutes.tsx must declare screenRoute entries');
  return starts.map((start, index) => {
    const block = source.slice(start.index, index + 1 < starts.length ? starts[index + 1].index : source.length);
    const root = block.match(/screenRoute\(\s*'[^']+'\s*,\s*\(?\s*<([A-Za-z0-9_]+)/);
    assert.ok(root, `could not read the root component for route ${start.key}`);
    return {
      key: start.key,
      component: root[1],
      hasActiveTabProp: /\bactiveTab\s*=/.test(block),
      activeTabAttrs: [...block.matchAll(/\bactiveTab="([^"]+)"/g)].map((match) => match[1]),
      block,
    };
  });
}

function walkSource(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      files.push(...walkSource(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function firstArgument(call: string): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < call.length; i++) {
    const ch = call[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return call.slice(0, i);
      depth--;
    } else if (ch === ',' && depth === 0) {
      return call.slice(0, i);
    }
  }
  return call;
}

function extractHookCalls(source: string): Array<{ hook: string; firstArg: string }> {
  const calls: Array<{ hook: string; firstArg: string }> = [];
  for (const hook of ['useAnyTabActive', 'useDeferredKey']) {
    let from = 0;
    while (true) {
      const at = source.indexOf(`${hook}(`, from);
      if (at < 0) break;
      const open = at + hook.length;
      let depth = 0;
      let quote: string | null = null;
      let end = -1;
      for (let i = open; i < source.length; i++) {
        const ch = source[i];
        if (quote) {
          if (ch === '\\') i++;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') quote = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      assert.ok(end > 0, `unterminated ${hook}( call`);
      calls.push({ hook, firstArg: firstArgument(source.slice(open + 1, end)) });
      from = end + 1;
    }
  }
  return calls;
}

function readHookUsage(file: string): HookUsage | null {
  const source = fs.readFileSync(file, 'utf8');
  const calls = extractHookCalls(source);
  if (calls.length === 0) return null;
  const components = [
    ...source.matchAll(/export const ([A-Z][A-Za-z0-9_]*)\s*:\s*React\.FC/g),
    ...source.matchAll(/export function ([A-Z][A-Za-z0-9_]*)\s*\(/g),
  ].map((match) => match[1]);
  assert.ok(components.length > 0, `${file}: could not read the exported screen component`);
  const literals = new Set<string>();
  let usesActiveTabProp = false;
  for (const call of calls) {
    if (/\bactiveTab\b/.test(call.firstArg)) {
      usesActiveTabProp = true;
    }
    // Only string literals that are tab keys count: a direct string argument
    // or entries inside an array literal. A ternary condition such as
    // `kind === 'PURCHASE' ? [...] : [...]` is not a tab key.
    const arrays = [...call.firstArg.matchAll(/\[([\s\S]*?)\]/g)].map((match) => match[1]);
    const scan = arrays.length > 0 ? arrays.join(',') : /^\s*'[^']+'\s*$/.test(call.firstArg) ? call.firstArg : '';
    for (const match of scan.matchAll(/'([^']+)'/g)) {
      literals.add(match[1]);
    }
  }
  assert.ok(
    literals.size > 0 || usesActiveTabProp,
    `${file}: ${calls.map((call) => call.hook).join(', ')} has no readable tab key or activeTab prop`
  );
  return { file, components, literals, usesActiveTabProp };
}

function readAllHookUsages(): HookUsage[] {
  const root = path.join(ROOT, 'client', 'src');
  const keepMounted = path.join(root, 'components', 'common', 'KeepMounted.tsx');
  return walkSource(root)
    .filter((file) => file !== keepMounted)
    .map(readHookUsage)
    .filter((usage): usage is HookUsage => usage !== null)
    .map((usage) => ({
      ...usage,
      file: path.relative(ROOT, usage.file).replace(/\\/g, '/'),
    }));
}

const routes = parseRouteEntries();
const routeKeys = new Set(routes.map((route) => route.key));
const usages = readAllHookUsages();

test('every literal hook tab key covers every route that renders its screen', () => {
  const relativeFiles = new Set(usages.map((usage) => usage.file));
  assert.ok(
    relativeFiles.has('client/src/features/sales/ReturnsRegister.tsx'),
    'the guard must inspect ReturnsRegister'
  );
  assert.ok(
    relativeFiles.has('client/src/features/inventory/StockOperations.tsx'),
    'the guard must inspect StockOperations'
  );

  for (const usage of usages) {
    for (const key of usage.literals) {
      assert.ok(
        routeKeys.has(key),
        `${usage.file}: ${key} is not a screenRoute key — the screen would look hidden when visible`
      );
    }
    if (usage.literals.size === 0) continue;

    const entries = routes.filter((route) => usage.components.includes(route.component));
    assert.ok(
      entries.length > 0,
      `${usage.file}: no screenRoute renders ${usage.components.join(' or ')}; the hook key cannot match a tab`
    );
    for (const entry of entries) {
      if (usage.usesActiveTabProp && entry.hasActiveTabProp) continue;
      assert.ok(
        usage.literals.has(entry.key),
        `${usage.file}: route '${entry.key}' renders this screen, but its hook keys are ` +
          `[${[...usage.literals].join(', ')}]. Add '${entry.key}' so the visible register is not disabled.`
      );
    }
  }

  const returns = usages.find((usage) => usage.file.endsWith('/ReturnsRegister.tsx'))!;
  const stockOps = usages.find((usage) => usage.file.endsWith('/StockOperations.tsx'))!;
  assert.deepEqual(
    [...returns.literals].sort(),
    ['create-purchase-return', 'create-sales-return', 'purchase-returns', 'sales-returns'],
    'ReturnsRegister must cover both list and create routes for both kinds'
  );
  assert.deepEqual(
    [...stockOps.literals].sort(),
    [
      'assign-asset',
      'consumable-issue',
      'consumables-register',
      'create-transfer',
      'damage',
      'damage-report',
      'device-exchange',
      'pullout',
      'pullout-report',
      'receive-branch-transfer',
    ].sort(),
    'StockOperations must cover every route that mounts it'
  );
});

test('route-provided activeTab hooks use an activeTab prop that matches the route key', () => {
  const dynamicUsages = usages.filter((usage) => usage.usesActiveTabProp);
  assert.ok(dynamicUsages.length > 0, 'expected screens that pass the route activeTab prop');
  for (const usage of dynamicUsages) {
    const entries = routes.filter((route) => usage.components.includes(route.component));
    assert.ok(
      entries.length > 0,
      `${usage.file}: no screenRoute renders ${usage.components.join(' or ')}`
    );
    for (const entry of entries) {
      assert.ok(
        entry.hasActiveTabProp,
        `${usage.file}: route '${entry.key}' must pass activeTab so the hook can match the visible tab`
      );
      for (const value of entry.activeTabAttrs) {
        assert.ok(routeKeys.has(value), `${usage.file}: activeTab="${value}" is not a screenRoute key`);
        assert.equal(
          value,
          entry.key,
          `${usage.file}: route '${entry.key}' passes activeTab="${value}" — the hook would look for a different tab`
        );
      }
      if (entry.activeTabAttrs.length === 0) {
        assert.match(
          entry.block,
          /\bactiveTab=\{activeTab\}/,
          `${usage.file}: route '${entry.key}' must pass the current activeTab when it is not a literal`
        );
      }
    }
  }
});
