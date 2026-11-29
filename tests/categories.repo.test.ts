/**
 * Categories — schema contract + repo query builders (no database needed).
 *
 * Categories are the sibling of product groups, but their columns behave
 * differently on purpose, and that difference is what the lifecycle rules are
 * built on:
 *
 *   1. products.category is a plain VARCHAR with NO foreign key, so PostgreSQL
 *      cannot cascade a rename or refuse a delete. masterdata.controller does
 *      both (PRODUCT_CATEGORY_RENAME_SQL below is the rename), which is why
 *      this contract is pinned here rather than assumed.
 *   2. categories.name AND categories.code are UNIQUE, which is why a duplicate
 *      must be a field-level 400 before the insert rather than a 23505.
 *   3. The upsert conflicts on the id only. A name collision therefore never
 *      overwrites the category that already owns the name — the old handler did
 *      exactly that.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CATEGORY_SELECT,
  CATEGORY_UPSERT_SQL,
  categoryUpsertParams,
  CATEGORY_UPDATE_SQL,
  categoryUpdateParams,
  PRODUCT_CATEGORY_RENAME_SQL,
} from '../server/src/models/masterdata.repo';

const ROOT = path.resolve('.');
const schemaSql = fs.readFileSync(path.join(ROOT, 'scripts/schema.sql'), 'utf8');

/** The CREATE TABLE body for one table, without the trailing `);`. */
function tableBlock(name: string): string {
  const start = schemaSql.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  assert.ok(start >= 0, `schema.sql must declare ${name}`);
  const end = schemaSql.indexOf('\n);', start);
  assert.ok(end > start, `schema.sql must close the ${name} declaration`);
  return schemaSql.slice(start, end);
}

describe('categories schema', () => {
  test('name and code are both UNIQUE NOT NULL', () => {
    const block = tableBlock('categories');
    assert.match(block, /name VARCHAR\(\d+\) UNIQUE NOT NULL/);
    assert.match(block, /code VARCHAR\(\d+\) UNIQUE NOT NULL/);
  });

  test('the special-tracked flag defaults to FALSE so a new category is opt-in', () => {
    assert.match(tableBlock('categories'), /is_special_tracked BOOLEAN NOT NULL DEFAULT FALSE/);
  });

  test('products.category is a plain string with no foreign key', () => {
    // Deliberate: the label is stored on the product (CSV exports, reports and
    // every existing payload read it as text). The consequence is that a rename
    // or a delete is only as safe as the controller that performs it.
    const block = tableBlock('products');
    assert.match(block, /category VARCHAR\(\d+\) NOT NULL/);
    assert.doesNotMatch(
      block,
      /category[^,\n]*REFERENCES/,
      'a foreign key here would change the rename/delete contract these tests pin'
    );
  });
});

describe('category queries', () => {
  test('the select exposes the aliased special-tracked flag', () => {
    assert.match(CATEGORY_SELECT, /is_special_tracked AS "isSpecialTracked"/);
    assert.match(CATEGORY_SELECT, /ORDER BY name ASC/);
  });

  test('the upsert only resolves a conflict on the id, never on the name', () => {
    assert.match(CATEGORY_UPSERT_SQL, /ON CONFLICT \(id\) DO UPDATE/);
    assert.doesNotMatch(
      CATEGORY_UPSERT_SQL,
      /ON CONFLICT \(name\)/,
      'conflicting on the name would silently overwrite the category that owns it'
    );
  });

  test('the rename rewrites products.category from the old label to the new one', () => {
    assert.match(PRODUCT_CATEGORY_RENAME_SQL, /UPDATE products SET category = \$1/);
    assert.match(
      PRODUCT_CATEGORY_RENAME_SQL,
      /lower\(category\) = lower\(\$2\)/,
      'older write paths stored the label with different casing, so the match must ignore case'
    );
  });

  test('upsert and update params keep the column order the SQL declares', () => {
    const category = {
      id: 'cat-1',
      name: 'Fibre',
      code: 'FIB',
      description: 'fibre gear',
      isSpecialTracked: true,
    };
    assert.deepEqual(categoryUpsertParams(category), ['cat-1', 'Fibre', 'FIB', 'fibre gear', true]);
    assert.deepEqual(categoryUpdateParams(category, 'cat-1'), ['Fibre', 'FIB', 'fibre gear', true, 'cat-1']);
    assert.match(CATEGORY_UPDATE_SQL, /WHERE id = \$5/);
  });
});
