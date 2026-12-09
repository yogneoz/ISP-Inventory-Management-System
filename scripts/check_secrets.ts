/**
 * CI guard: no tracked file carries something shaped like a credential.
 *
 * This repository holds a partner API key store, `AUTH_TOKEN_SECRET` handling
 * and a `.env` that every install copies, and no gate looked at the tree for a
 * key someone pasted into a test, a doc or a fixture. A key committed once is in
 * the history forever, and rotating it is an incident; catching it on the push is
 * a one-line fix.
 *
 * Scope, deliberately narrow: high-signal provider prefixes and PEM key blocks,
 * which do not appear in ordinary source by accident. No entropy heuristic — it
 * flags base64 fixtures, hashes and minified bundles, and a guard that cries
 * wolf gets switched off. GitHub's own secret scanning and push protection
 * (Settings → Code security) are the layers that also cover history; this is the
 * one that runs where the repository can read the file.
 *
 *   npm run check:secrets
 *
 * To allow a line that is genuinely not a credential (a documented example, a
 * test vector), add the file to `KNOWN_SAFE` with the reason.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Shapes that are a credential and essentially never ordinary source. */
export const SECRET_PATTERNS: { name: string; source: RegExp }[] = [
  { name: 'PEM private key', source: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { name: 'GitHub token', source: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { name: 'GitHub fine-grained token', source: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: 'AWS access key id', source: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', source: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Google API key', source: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Stripe live key', source: /\bsk_live_[0-9A-Za-z]{24,}\b/ },
  { name: 'npm token', source: /\bnpm_[A-Za-z0-9]{36}\b/ },
];

/**
 * Files that may hold a matching string for a stated reason. Keyed by the
 * repo-relative path; the value is why the file is exempt.
 */
export const KNOWN_SAFE: Record<string, string> = {};

/** Extensions that are not text, so a pattern match would be noise. */
const SKIP_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.xlsx',
  '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.webm', '.gz', '.tgz',
]);

/** Files larger than this are generated artefacts, not hand-written source. */
const MAX_BYTES = 2 * 1024 * 1024;

export interface Finding {
  file: string;
  line: number;
  pattern: string;
}

/** Every credential-shaped match in `text`, one per pattern per line. */
export function scanText(text: string, file = '<text>'): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const { name, source } of SECRET_PATTERNS) {
      if (source.test(line)) findings.push({ file, line: index + 1, pattern: name });
    }
  });
  return findings;
}

/** Every tracked file `git ls-files` reports, as repo-relative paths. */
export function trackedFiles(root: string): string[] {
  const run = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr || run.stdout}`);
  return run.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Every finding across the tracked tree. */
export function scanRepo(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of trackedFiles(root)) {
    if (file in KNOWN_SAFE) continue;
    if (SKIP_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const absolute = path.join(root, file);
    let stats;
    try {
      stats = fs.statSync(absolute);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.size > MAX_BYTES) continue;
    const buffer = fs.readFileSync(absolute);
    if (buffer.includes(0)) continue;
    findings.push(...scanText(buffer.toString('utf8'), file));
  }
  return findings;
}

function main(): void {
  const root = process.cwd();
  let findings: Finding[];
  try {
    findings = scanRepo(root);
  } catch (error) {
    console.error(`✖ secrets: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (findings.length === 0) {
    console.log(`✅ no credential-shaped strings in ${trackedFiles(root).length} tracked file(s).`);
    return;
  }
  console.error(`✖ secrets: ${findings.length} finding(s):\n`);
  for (const finding of findings) {
    // The match itself is not printed: repeating a key into a log is the leak again.
    console.error(`  ${finding.file}:${finding.line} — looks like a ${finding.pattern}`);
  }
  console.error(
    '\nRemove the value, rotate it, and add a test vector only through a named safe file in ' +
      'scripts/check_secrets.ts with the reason. History needs GitHub secret scanning and push protection.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
