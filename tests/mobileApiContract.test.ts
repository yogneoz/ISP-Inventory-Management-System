/**
 * The phone calls only the routes the contract documents.
 *
 * `mobile-expo/src/api.ts` is the whole network surface of the app, and it is
 * the one place the app can name an endpoint the server does not serve — the
 * root `check:contract-parity` gate compares `docs/contracts/*.md` with the
 * registered routes, but nothing compared the phone with the document. A
 * renamed or dropped route therefore surfaced as `404` on a handset, in a
 * build nobody here can run.
 *
 * The comparison is on the path with every segment parameter normalised
 * (`:id`, `:kind` and `${encodeURIComponent(id)}` all become `:p`), because the
 * contract names the parameter and the client names the variable. Methods are
 * not compared: `call()` picks GET or POST from whether a body is present, so a
 * method read off the literal would be a guess.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const API = readFileSync('mobile-expo/src/api.ts', 'utf8');
const CONTRACT = readFileSync('docs/contracts/mobile-v1.md', 'utf8');

/** `/api/v1/leaves/requests/${id}/cancel` -> `/api/v1/leaves/requests/:p/cancel`. */
function normalize(route: string): string {
  return route
    .replace(/\$\{[^}]*\}/g, ':p')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':p')
    .replace(/[?#].*$/, '');
}

/** Route literals the client passes to `call()`: quoted and template strings. */
function clientRoutes(source: string): string[] {
  const routes = new Set<string>();
  for (const match of source.matchAll(/['`](\/api\/v1\/[A-Za-z][^'`\n]*)['`]/g)) {
    routes.add(match[1]);
  }
  return [...routes];
}

/** The `## Routes` table: `POST /api/v1/auth/login | req: ... | res: ...`. */
function documentedRoutes(markdown: string): string[] {
  const section = markdown.split(/^## Routes$/m)[1] ?? '';
  const table = section.split(/\n## /)[0];
  const routes = new Set<string>();
  for (const line of table.split(/\r?\n/)) {
    const match = line.match(/^(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/v1\/\S+)\s*\|/);
    if (match) routes.add(match[1]);
  }
  return [...routes];
}

describe('mobile contract — the app invents no endpoint', () => {
  const called = clientRoutes(API);
  const documented = new Set(documentedRoutes(CONTRACT).map(normalize));

  test('both sides were read', () => {
    assert.ok(called.length >= 20, `expected the client's routes, found ${called.length}`);
    assert.ok(documented.size >= 25, `expected the contract's route table, found ${documented.size}`);
  });

  test('every route the app calls is in docs/contracts/mobile-v1.md', () => {
    const undocumented = called.filter((route) => !documented.has(normalize(route)));
    assert.deepEqual(undocumented, [], 'document the route (and add it to the server) or call a documented one');
  });

  test('the base URL is the only host the app knows', () => {
    // A second hard-coded host would bypass EXPO_PUBLIC_API_BASE and talk to
    // whatever machine was last used for a demo.
    const hosts = [...API.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((match) => match[0]);
    assert.deepEqual(hosts, ['http://10.10.2.50:3000'], 'the only literal URL is the documented fallback');
  });
});
