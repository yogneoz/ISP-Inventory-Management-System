/**
 * CI guard: every bare import names a dependency of the package it lives in.
 *
 * `import rimraf from 'rimraf'` in a test worked for months because something
 * else installed rimraf and npm hoisted it into the root `node_modules`. Commit
 * 387c6b1 declared it, but nothing stopped the next one. The failure an
 * undeclared import produces is not "module not found" at review time: it is a
 * green build that stops being green when an override of an unrelated package
 * moves the tree, or when a fresh `npm ci` resolves differently. Until then the
 * dependency is invisible — nothing upgrades it, audits it, or removes it on
 * purpose.
 *
 *   npm run check:imports-declared            # report; exit 1 on a violation
 *   npm run check:imports-declared -- --json
 *
 * Scope: every `git ls-files` source file (`.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`,
 * `.cjs`, `.js`, `.jsx`), so a new file is covered as soon as it is added, and
 * each file is judged against the nearest `package.json` — the root manifest, or
 * `mobile-expo/package.json` for the Expo app, which has its own manifest and
 * lockfile.
 *
 * What it is not: a resolver. It does not prove the declared version satisfies
 * the API the file uses, and it does not check the reverse direction (a declared
 * dependency nothing imports). This guard covers the class that has already
 * broken the build.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';

export interface ImportOccurrence {
  specifier: string;
  line: number;
}

export interface UndeclaredImport {
  file: string;
  line: number;
  specifier: string;
  packageName: string;
  manifest: string;
}

export interface Manifest {
  /** Repo-relative path, e.g. `package.json` or `mobile-expo/package.json`. */
  path: string;
  declared: Set<string>;
}

/** Extensions the guard reads. `.d.ts` is included through `.ts`. */
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'];

/**
 * Specifiers that are not packages. The root `tsconfig.json` maps `@/*` to the
 * repository root, so `@/shared/...` is a local file, not a scoped package.
 */
export const PATH_ALIASES = ['@/'];

const BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

/**
 * Static imports and re-exports must sit at the start of a line: they are
 * top-level declarations, and the repository's source-scanning tests quote the
 * same shape inside regex literals (`/import \{ x \} from '\.\/utils\/t'/`).
 * The line-start anchor is what tells the two apart.
 */
const IMPORT_PATTERNS: RegExp[] = [
  // `import x from 'y'`, `import { a, b } from 'y'`, `import type { T } from 'y'`,
  // and the side-effect form `import 'y'`.
  /^[ \t]*import\s+(?:type\s+)?(?:[^;'"]*?\sfrom\s*)?['"]([^'"\n]+)['"]/gmd,
  // `export { a } from 'y'`, `export * from 'y'`, `export type { T } from 'y'`.
  /^[ \t]*export\s+(?:type\s+)?[^;'"]*?\sfrom\s*['"]([^'"\n]+)['"]/gmd,
  // `const x = await import('y')`.
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/gd,
  // `require('y')` and `require.resolve('y')` in the `.mjs`/`.cjs` scripts.
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/gd,
];

/** Where an expression may start, so a `/` there opens a regex and not a division. */
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/** Keywords after which a `/` opens a regex even though the last character is a letter. */
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'case', 'in', 'of', 'delete', 'void', 'new', 'throw', 'do', 'else', 'yield', 'await']);

/**
 * Blank out every byte that is not code — comments, the interiors of string and
 * template literals, and regex bodies — keeping the length of the source and
 * every newline, so a match offset and a line number stay true. The quote
 * delimiters stay, so a specifier's boundaries are still visible.
 *
 * A state machine, not a regex, because two things look like syntax and are not:
 * a `//` inside an unquoted URL is not a comment, and a quote inside a regex
 * literal does not open a string. The second one is the bug this replaced: the
 * guard read the quotes in its own regex literals as string delimiters, ran past
 * the end of those lines, and started reporting the import shapes quoted in its
 * own comments. A `/` therefore opens a regex only where an expression may
 * start.
 *
 * Limitation, stated so nobody assumes more: a template literal is masked whole,
 * including any `${...}` inside it, so an `import()` written inside an
 * interpolation is not seen. Nothing in this repository does that.
 */
export function maskNonCode(source: string): string {
  const out = source.split('');
  const n = source.length;
  let i = 0;
  let prev = '';

  const opensRegex = (): boolean => {
    if (prev === '' || REGEX_PRECEDERS.has(prev)) return true;
    if (!/[A-Za-z0-9_$]/.test(prev)) return false;
    let start = i - 1;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start])) start -= 1;
    return REGEX_KEYWORDS.has(source.slice(start + 1, i));
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '\n') {
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < n) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }

    if (ch === '`') {
      i += 1;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\\') {
          out[i] = ' ';
          if (i + 1 < n && source[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (source[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      i += 1;
      prev = '`';
      continue;
    }

    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < n && source[i] !== ch && source[i] !== '\n') {
        if (source[i] === '\\') {
          out[i] = ' ';
          if (i + 1 < n) out[i + 1] = ' ';
          i += 2;
          continue;
        }
        out[i] = ' ';
        i += 1;
      }
      if (i < n && source[i] === ch) i += 1;
      prev = ch;
      continue;
    }

    if (ch === '/' && opensRegex()) {
      out[i] = ' ';
      i += 1;
      let inClass = false;
      while (i < n && source[i] !== '\n') {
        const body = source[i];
        if (body === '\\') {
          out[i] = ' ';
          if (i + 1 < n && source[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (body === '[') inClass = true;
        else if (body === ']') inClass = false;
        else if (body === '/' && !inClass) break;
        out[i] = ' ';
        i += 1;
      }
      if (i < n && source[i] === '/') {
        out[i] = ' ';
        i += 1;
      }
      prev = '/';
      continue;
    }

    if (ch !== ' ' && ch !== '\t') prev = ch;
    i += 1;
  }
  return out.join('');
}

/** Every import-like specifier in `source`, in file order, with its 1-based line. */
export function importSpecifiers(source: string): ImportOccurrence[] {
  const code = maskNonCode(source);
  const occurrences: ImportOccurrence[] = [];
  const seen = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code))) {
      const line = code.slice(0, match.index).split('\n').length;
      // The masked text hides the specifier, so read it from the original at the
      // offsets the `d` flag reports. A quoted specifier may carry escape
      // sequences (`'\.\/a\/b'`); the value the module system resolves is the
      // unescaped string.
      const group = match.indices?.[1];
      const raw = group ? source.slice(group[0], group[1]) : match[1];
      const specifier = raw.replace(/\\(.)/g, '$1');
      const key = `${line}:${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      occurrences.push({ specifier, line });
    }
  }
  return occurrences.sort((a, b) => a.line - b.line);
}

/**
 * The package a specifier belongs to, or `null` when the specifier is not a
 * package at all (relative path, absolute path, `node:` builtin, `@/` alias,
 * URL scheme such as `data:`).
 */
export function packageNameFor(specifier: string): string | null {
  if (specifier === '' || specifier.startsWith('.')) return null;
  if (specifier.startsWith('/') || specifier.startsWith('#')) return null;
  if (specifier.startsWith('node:')) return null;
  if (PATH_ALIASES.some((alias) => specifier.startsWith(alias))) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)) return null;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  return parts[0];
}

/** Every package name a manifest declares, across all four dependency fields. */
export function declaredPackages(manifest: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}): Set<string> {
  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
}

/**
 * Pure detection core: one violation per bare import whose package is neither a
 * Node builtin nor declared by the file's manifest.
 */
export function findUndeclaredImports(
  source: string,
  fileLabel: string,
  declared: Set<string>,
  manifestLabel = 'package.json'
): UndeclaredImport[] {
  const violations: UndeclaredImport[] = [];
  for (const { specifier, line } of importSpecifiers(source)) {
    if (BUILTINS.has(specifier)) continue;
    const packageName = packageNameFor(specifier);
    if (!packageName) continue;
    if (BUILTINS.has(packageName)) continue;
    if (declared.has(packageName)) continue;
    violations.push({ file: fileLabel, line, specifier, packageName, manifest: manifestLabel });
  }
  return violations;
}

/** Tracked source files, repo-relative with forward slashes. */
export function trackedSourceFiles(root = '.'): string[] {
  const list = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return list
    .split('\0')
    .filter((file) => file && SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)));
}

function readManifest(root: string, manifestPath: string): Manifest {
  const parsed = JSON.parse(fs.readFileSync(path.join(root, manifestPath), 'utf8'));
  return { path: manifestPath, declared: declaredPackages(parsed) };
}

/**
 * Nearest `package.json` at or above the file. The Expo app is a second package
 * with its own manifest and lockfile, so a file there must be judged by that one.
 */
export function manifestForFile(
  root: string,
  file: string,
  cache: Map<string, Manifest | null> = new Map()
): Manifest | null {
  let dir = path.posix.dirname(file);
  const visited: string[] = [];
  for (;;) {
    if (cache.has(dir)) {
      const hit = cache.get(dir) ?? null;
      for (const seen of visited) cache.set(seen, hit);
      return hit;
    }
    visited.push(dir);
    const candidate = dir === '.' ? 'package.json' : `${dir}/package.json`;
    if (fs.existsSync(path.join(root, candidate))) {
      const manifest = readManifest(root, candidate);
      for (const seen of visited) cache.set(seen, manifest);
      return manifest;
    }
    if (dir === '.') {
      for (const seen of visited) cache.set(seen, null);
      return null;
    }
    dir = path.posix.dirname(dir);
  }
}

export interface ImportScanResult {
  files: number;
  manifests: string[];
  violations: UndeclaredImport[];
}

export function scanProject(root = '.'): ImportScanResult {
  const files = trackedSourceFiles(root);
  const cache = new Map<string, Manifest | null>();
  const violations: UndeclaredImport[] = [];
  for (const file of files) {
    const manifest = manifestForFile(root, file, cache);
    if (!manifest) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    violations.push(...findUndeclaredImports(source, file, manifest.declared, manifest.path));
  }
  const manifests = [...new Set([...cache.values()].filter((m): m is Manifest => Boolean(m)).map((m) => m.path))];
  return { files: files.length, manifests: manifests.sort(), violations };
}

function main(): void {
  const json = process.argv.includes('--json');
  const { files, manifests, violations } = scanProject();
  if (json) {
    console.log(JSON.stringify({ files, manifests, violations }, null, 2));
    if (violations.length > 0) process.exit(1);
    return;
  }
  if (violations.length === 0) {
    console.log(
      `✅ imports declared — all ${files} tracked source file(s) import only packages their own manifest declares (${manifests.join(', ')}).`
    );
    return;
  }
  console.error(`✖ undeclared import: ${violations.length} specifier(s) in ${new Set(violations.map((v) => v.file)).size} file(s):\n`);
  for (const violation of violations) {
    console.error(`  ${violation.file}:${violation.line}  ${violation.specifier}`);
    console.error(`    ${violation.packageName} is not in ${violation.manifest}`);
  }
  console.error(
    '\nDeclare the package in that manifest with a version you can justify (or import a builtin / relative file). ' +
      'A package that only resolves because npm hoisted it into node_modules is not a dependency; the next lockfile change takes it away.'
  );
  process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
) {
  main();
}
