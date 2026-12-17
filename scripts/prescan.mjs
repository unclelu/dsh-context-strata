#!/usr/bin/env node
// Pre-push desensitization scan for this repository.
//
// Scans ADDED lines (never deletions) for secret-shaped strings and local
// personal paths, and refuses to push locally-only files (the list mirrors
// .gitignore). Used by .githooks/pre-push; also runnable standalone.
//
// Usage:
//   node scripts/prescan.mjs                 scan staged changes
//   node scripts/prescan.mjs --range A..B    scan added lines + new files in A..B
//   node scripts/prescan.mjs --range <sha>   scan a single commit
//   node scripts/prescan.mjs --all-history   audit mode: every patch + commit message
//   node scripts/prescan.mjs --scan-text     scan stdin as plain text (tests)
//
// Exit code: 0 = clean, 1 = hits found. Bypass once with: git push --no-verify
//
// This file intentionally builds token literals by concatenation and is
// allowlisted in SKIP_FILES, so scanning a push that adds it does not
// self-trigger.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const SKIP_FILES = new Set(['scripts/prescan.mjs', '.githooks/pre-push']);

// Local-only paths (mirrors .gitignore). Any added file matching is refused.
const FORBIDDEN = [
  /^docs\//,
  /^\.superpowers\//,
  /^tmp\//,
  /^evidence\//,
  /^\.dsh_context_strata\//,
  /^node_modules\//,
  /^dist\//,
  /^AGENTS\.md$/,
  /^LESSONS\.md$/,
  /^HANDOVER\.md$/,
  /^tsconfig\.host\.json$/,
];

const GH = 'gh' + 'p_';
const NPM = 'np' + 'm_';

const PATTERNS = [
  { name: 'private-key', re: /BEGIN [A-Z ]*PRIVATE KEY/ },
  {
    name: 'github-token',
    re: new RegExp(`${GH}[A-Za-z0-9]{20,}|git` + `hub_pat_[A-Za-z0-9_]{20,}|gh[osr]_[A-Za-z0-9]{20,}`),
  },
  { name: 'npm-token', re: new RegExp(`${NPM}[A-Za-z0-9]{36}`) },
  { name: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/ },
  {
    name: 'generic-secret',
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*(?:"[^"]+"|'[^']+'|\S+)/i,
  },
  { name: 'local-windows-path', re: /[A-Za-z]:\\Users\\[^\\/\s"']+\\/i },
  { name: 'local-home-path', re: /(?:^|[\s"'(=])\/home\/[^/\s"']+\// },
];

// Obvious placeholders are not secrets (docs/tests examples stay pushable).
const PLACEHOLDER =
  /(example|placeholder|dummy|fake|redacted|synthetic|not-a-real|should-not-be-persisted|\*\*\*|your[-_]|<[^>]+>|xxx+)/i;

// A line containing this marker is exempt (e.g. synthetic fixtures that are
// secret-SHAPED on purpose). Prefer self-describing placeholder values; use
// the marker only when the value cannot declare itself.
const ALLOW_MARKER = 'prescan:allow';

function maskPreview(line) {
  return line.trim().replace(/[A-Za-z0-9_\-]{24,}/g, '***').slice(0, 120);
}

function scanText(text, source, hits) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.includes(ALLOW_MARKER)) continue;
    for (const { name, re } of PATTERNS) {
      const m = line.match(re);
      if (!m) continue;
      if (PLACEHOLDER.test(m[0]) || PLACEHOLDER.test(line)) continue;
      hits.push({ source: `${source}:${i + 1}`, pattern: name, preview: maskPreview(line) });
      break;
    }
  }
}

function scanDiff(diffText, source, hits) {
  const lines = diffText.split(/\r?\n/);
  let file = null;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (line.startsWith('+') && file && !SKIP_FILES.has(file)) {
      const added = line.slice(1);
      if (added.includes(ALLOW_MARKER)) {
        newLine++;
        continue;
      }
      for (const { name, re } of PATTERNS) {
        const m = added.match(re);
        if (!m) continue;
        if (PLACEHOLDER.test(m[0]) || PLACEHOLDER.test(added)) continue;
        hits.push({ source: `${file}:${newLine}`, pattern: name, preview: maskPreview(added) });
        break;
      }
      newLine++;
    } else if (inHunk && !line.startsWith('\\')) {
      newLine++;
    }
  }
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function checkForbiddenFiles(names, hits) {
  for (const name of names) {
    if (!name || SKIP_FILES.has(name)) continue;
    if (FORBIDDEN.some((re) => re.test(name))) {
      hits.push({ source: name, pattern: 'forbidden-file', preview: 'local-only file must not be pushed' });
    }
  }
}

function parseArgs(argv) {
  const args = { mode: 'staged', range: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--range') args.range = argv[++i];
    else if (a === '--all-history') args.mode = 'history';
    else if (a === '--scan-text') args.mode = 'text';
    else if (a.startsWith('--')) throw new Error(`unknown option: ${a}`);
  }
  if (args.range) args.mode = 'range';
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const hits = [];

  if (args.mode === 'text') {
    scanText(readFileSync(0, 'utf8'), 'stdin', hits);
  } else if (args.mode === 'history') {
    scanDiff(git(['log', '-p', '--no-color', '-U0', '--all']), 'history', hits);
    const messages = git(['log', '--format=%B', '--all']);
    scanText(messages, 'commit-message', hits);
  } else if (args.mode === 'range') {
    const range = args.range;
    if (!range) {
      console.error('prescan: --range needs a value');
      process.exit(2);
    }
    if (range.includes('..')) {
      scanDiff(git(['diff', '--no-color', '-U0', range]), range, hits);
      checkForbiddenFiles(git(['diff', '--name-only', '--diff-filter=A', range]).split(/\r?\n/), hits);
    } else {
      scanDiff(git(['show', '--format=', '--no-color', '-U0', range]), range, hits);
      checkForbiddenFiles(git(['show', '--name-only', '--format=', '--diff-filter=A', range]).split(/\r?\n/), hits);
    }
  } else {
    scanDiff(git(['diff', '--cached', '--no-color', '-U0']), 'staged', hits);
    checkForbiddenFiles(git(['diff', '--cached', '--name-only', '--diff-filter=A']).split(/\r?\n/), hits);
  }

  if (hits.length > 0) {
    console.error(`prescan: ${hits.length} hit(s) — push refused (bypass once with: git push --no-verify)`);
    for (const h of hits.slice(0, 50)) {
      console.error(`  [${h.pattern}] ${h.source} — ${h.preview}`);
    }
    if (hits.length > 50) console.error(`  … and ${hits.length - 50} more`);
    process.exit(1);
  }
  console.log('prescan: clean');
}

main();
