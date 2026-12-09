/**
 * Fixture-collision guard (scripts/check_test_fixtures.ts).
 *
 * A shard runs its files as parallel processes against one database, so two
 * suites that insert the same generated key do not fail where the duplicate is:
 * the second one gets a unique violation and the shard goes red for a reason
 * nothing in the diff explains. These tests pin the rule the guard applies —
 * unique column, generated-key shape, database-touching file — and then assert
 * the repository itself is clean under it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DATABASE_ACCESS,
  GENERATED_KEY,
  KNOWN_SHARED_KEYS,
  findFixtureCollisions,
  keyLiterals,
  testFiles,
  uniqueColumns,
} from '../scripts/check_test_fixtures';

const SCHEMA = `
CREATE TABLE products (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  sku TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE
);
CREATE TABLE work_orders (
  id BIGSERIAL PRIMARY KEY,
  work_order_no TEXT NOT NULL UNIQUE,
  branch_id BIGINT NOT NULL,
  UNIQUE (branch_id, work_order_no)
);
`;

const WRITES = "await pool.query('INSERT INTO products (sku) VALUES ($1)', [sku]);";

describe('fixture guard — column scope', () => {
  test('reads inline and composite UNIQUE columns, and drops display labels', () => {
    const columns = uniqueColumns(SCHEMA);
    assert.ok(columns.has('sku'), 'inline UNIQUE column is a key');
    assert.ok(columns.has('work_order_no'), 'composite UNIQUE member is a key');
    assert.ok(!columns.has('name'), 'a name is a label, not an identifier');
    assert.ok(!columns.has('email'), 'an email is a label, not an identifier');
  });
});

describe('fixture guard — key shape', () => {
  const columns = new Set(['sku', 'code', 'work_order_no']);

  test('accepts a generated key and rejects reference data and errors', () => {
    assert.ok(GENERATED_KEY.test('ONT-9001'));
    assert.ok(GENERATED_KEY.test('SKU-1'));
    for (const value of ['WH001', '2080-81', 'FIB', '42P01', '1100', 'Router']) {
      assert.ok(!GENERATED_KEY.test(value), `${value} is not a generated key`);
    }
  });

  test('reads only string literals assigned to a key column', () => {
    const found = keyLiterals(
      [
        "const product = { sku: 'ONT-9001', name: 'ONT' };",
        "const order = { workOrderNo: 'WO-7' };",
        "const ref = { code: 'WH001' };",
        'const computed = { sku: `${prefix}-1` };',
      ].join('\n'),
      new Set(['sku', 'work_order_no', 'code'])
    );
    assert.deepEqual(found.map((occurrence) => occurrence.value), ['ONT-9001']);
  });
});

describe('fixture guard — collisions', () => {
  const files = (entries: Record<string, string>) =>
    Object.entries(entries).map(([file, source]) => ({ path: file, source }));

  test('reports one key inserted by two database-touching files', () => {
    const collisions = findFixtureCollisions(
      files({
        'tests/a.test.ts': `${WRITES}\nconst p = { sku: 'ONT-9001' };`,
        'tests/b.test.ts': `${WRITES}\nconst p = { sku: 'ONT-9001' };`,
      }),
      SCHEMA
    );
    assert.equal(collisions.length, 1);
    assert.equal(collisions[0].value, 'ONT-9001');
    assert.deepEqual(collisions[0].files, ['tests/a.test.ts', 'tests/b.test.ts']);
  });

  test('ignores a render-only file, which cannot collide with a database', () => {
    const collisions = findFixtureCollisions(
      files({
        'tests/a.test.ts': `${WRITES}\nconst p = { sku: 'ONT-9001' };`,
        'tests/render.test.ts': "const p = { sku: 'ONT-9001' };",
      }),
      SCHEMA
    );
    assert.deepEqual(collisions, []);
  });

  test('honours a recorded shared key, and only that key', () => {
    const shared = { 'tests/a.test.ts': `${WRITES}\nconst p = { sku: 'ONT-1' };`, 'tests/b.test.ts': `${WRITES}\nconst p = { sku: 'ONT-1' };` };
    assert.equal(findFixtureCollisions(files(shared), SCHEMA).length, 1);
    assert.deepEqual(findFixtureCollisions(files(shared), SCHEMA, { 'ONT-1': 'both suites seed it in their own transaction' }), []);
  });

  test('a file that never touches the database is not scanned at all', () => {
    assert.ok(DATABASE_ACCESS.test(WRITES));
    assert.ok(DATABASE_ACCESS.test("const rows = await fetch('/api/products');"));
    assert.ok(!DATABASE_ACCESS.test("const product = { sku: 'ONT-9001' };"));
  });
});

describe('fixture guard — this repository', () => {
  const files = testFiles(process.cwd());
  const schema = readFileSync('scripts/schema.sql', 'utf8');

  test('no generated key is inserted by two suites', () => {
    const collisions = findFixtureCollisions(files, schema);
    assert.deepEqual(
      collisions.map((collision) => `${collision.value} (${collision.files.join(', ')})`),
      [],
      'give each suite its own key, or record the share in KNOWN_SHARED_KEYS with the reason'
    );
  });

  test('every exempted key is still a real collision', () => {
    const collisions = findFixtureCollisions(files, schema, {});
    const values = new Set(collisions.map((collision) => collision.value));
    for (const key of Object.keys(KNOWN_SHARED_KEYS)) {
      assert.ok(values.has(key), `${key} is exempted but no longer collides — remove the exemption`);
    }
  });
});
