/**
 * Fresh-install account rules.
 *
 * A fresh database must not seed demo logins (the six accounts included a
 * Super Admin with the known password Demo@123). The only first account is
 * created through the setup-token path. Default permission rows are seeded as
 * the baseline, with no user-specific overrides or sets.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

describe('fresh install accounts', () => {
  test('fresh database boot inserts no demo users', () => {
    const boot = read('server/src/boot/dbBoot.ts');
    assert.doesNotMatch(boot, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(boot, /EXAMPLE_USER_PASSWORD/);
    const seed = read('server/src/config/seedData.ts');
    assert.doesNotMatch(seed, /EXAMPLE_USER_PASSWORD/);
    assert.doesNotMatch(seed, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(seed, /Demo@123/);
    const app = read('server/src/app.ts');
    assert.doesNotMatch(app, /INITIAL_EXAMPLE_USERS/);
    assert.doesNotMatch(app, /EXAMPLE_USER_PASSWORD/);
  });

  test('the setup-token path remains the only first Super Admin creation path', () => {
    const auth = read('server/src/controllers/auth.controller.ts');
    assert.match(auth, /verifySetupToken/);
    assert.match(auth, /A setup token is required to create the first Super Admin/);
  });

  test('a fresh boot leaves no user permission overrides or permission sets', () => {
    const boot = read('server/src/boot/dbBoot.ts');
    assert.match(boot, /INSERT INTO permission_matrix/);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_overrides/i);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_sets/i);
    assert.doesNotMatch(boot, /INSERT INTO user_permission_set_grants/i);
  });
});
