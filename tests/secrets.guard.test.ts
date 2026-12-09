/**
 * Secret guard (scripts/check_secrets.ts).
 *
 * A key committed once is in the history forever, and the patterns here are the
 * ones that do not appear in ordinary source by accident. The tests build every
 * sample from pieces so this file is not itself a finding, then assert the
 * tracked tree is clean.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { scanRepo, scanText, trackedFiles } from '../scripts/check_secrets';

describe('secrets guard — patterns', () => {
  test('a PEM private key block is a finding, with its line', () => {
    // Split so the marker is not written whole in this file.
    const marker = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
    const findings = scanText(['const a = 1;', marker, 'const b = 2;'].join('\n'));
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 2);
    assert.equal(findings[0].pattern, 'PEM private key');
  });

  test('each provider prefix is a finding', () => {
    const samples: [string, string][] = [
      ['GitHub token', 'ghp_' + 'a'.repeat(36)],
      ['GitHub fine-grained token', 'github_pat_' + 'b'.repeat(30)],
      ['AWS access key id', 'AKIA' + 'C'.repeat(16)],
      ['Slack token', 'xoxb-' + '1'.repeat(12)],
      ['Google API key', 'AIza' + 'd'.repeat(35)],
      ['Stripe live key', 'sk_live_' + 'e'.repeat(24)],
      ['npm token', 'npm_' + 'f'.repeat(36)],
    ];
    for (const [pattern, value] of samples) {
      const findings = scanText(`const key = '${value}'`);
      assert.equal(findings.length, 1, `${pattern} was not detected`);
      assert.equal(findings[0].pattern, pattern);
    }
  });

  test('ordinary source is not a finding', () => {
    const text = [
      'const token = process.env.PARTNER_API_KEY',
      "const hash = 'sha256:6b8b0e1d0f9a4c2e'",
      "const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123'",
      "AUTH_TOKEN_SECRET: 'ci-test-only-secret-do-not-use-in-production'",
      'postgres://inventory_user:securepassword@localhost:5432/inventory_db',
    ].join('\n');
    assert.deepEqual(scanText(text), []);
  });
});

describe('secrets guard — this repository', () => {
  test('no tracked file carries a credential', () => {
    const files = trackedFiles(process.cwd());
    assert.ok(files.length > 100, `git ls-files reported ${files.length} files`);
    const findings = scanRepo(process.cwd());
    assert.deepEqual(
      findings.map((finding) => `${finding.file}:${finding.line} (${finding.pattern})`),
      []
    );
  });
});
