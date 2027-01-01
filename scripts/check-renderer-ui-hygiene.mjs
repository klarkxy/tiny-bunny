#!/usr/bin/env node
/**
 * WP-UI-3 Renderer UI Hygiene Gate:
 * Forbids raw <button>, <select>, <details>, inline style={{...}}, and hardcoded
 * pixel radius/font-size bypasses (`rounded-[Npx]`, `text-[Npx]`) under
 * `packages/renderer/src/features/`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const FEATURES_DIR = path.join(repoRoot, 'packages/renderer/src/features');

const RULES = [
  {
    id: 'no-raw-button',
    pattern: /<button(?=\s|>|\/)/gu,
    message:
      'Raw <button> is forbidden in features/. Use <Button> from @/components/ui/button.',
  },
  {
    id: 'no-raw-select',
    pattern: /<select(?=\s|>|\/)/gu,
    message:
      'Raw <select> is forbidden in features/. Use <Select> from @/components/ui/select.',
  },
  {
    id: 'no-raw-details',
    pattern: /<details(?=\s|>|\/)/gu,
    message:
      'Raw <details> is forbidden in features/. Use <Collapsible> from @/components/ui/collapsible.',
  },
  {
    id: 'no-inline-style',
    pattern: /\bstyle=\{\{/gu,
    message:
      'Inline style={{...}} is forbidden in features/. Use Tailwind token classes or CSS classes in style.css.',
  },
  {
    id: 'no-hardcoded-px-tokens',
    pattern: /\b(?:rounded|text)-\[\d+(?:\.\d+)?px\]/gu,
    message:
      'Hardcoded pixel rounded-[Npx] / text-[Npx] is forbidden in features/. Use design token classes (rounded-sm/md/lg, text-xs/sm/base/lg/xl).',
  },
];

/**
 * Strip JS/TS single-line (`//`) and block (`/* ... *\/`) comments while
 * preserving string/template literals and exact newline counts so line numbers
 * remain accurate and comment-like tokens inside strings (`'a//b'`, `'src/**\/*'`)
 * never mask real hygiene violations.
 */
function stripCommentsPreservingLines(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out.push('\n');
      } else {
        out.push(' ');
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out.push(' ', ' ');
        i += 2;
      } else {
        out.push(ch === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    if (quote !== null) {
      out.push(ch);
      if (ch === '\\' && i + 1 < len) {
        out.push(next);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out.push(' ', ' ');
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out.push(' ', ' ');
      i += 2;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Scan a TSX source string for WP-UI-3 hygiene violations.
 * @param {string} source
 * @param {string} filePath
 */
export function scanRendererUiHygiene(source, filePath = '<input>') {
  const cleaned = stripCommentsPreservingLines(source);
  const violations = [];

  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    let match = rule.pattern.exec(cleaned);
    while (match !== null) {
      const prefix = cleaned.slice(0, match.index);
      const line = prefix.split('\n').length;
      violations.push({
        filePath,
        line,
        ruleId: rule.id,
        snippet: match[0],
        message: rule.message,
      });
      match = rule.pattern.exec(cleaned);
    }
  }

  return violations;
}

function collectTsxFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      files.push(...collectTsxFiles(fullPath));
    } else if (entry.endsWith('.tsx')) {
      files.push(fullPath);
    }
  }
  return files;
}

export function checkFeaturesDirectory(dir = FEATURES_DIR) {
  const files = collectTsxFiles(dir);
  const allViolations = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const rel = path.relative(repoRoot, file).replaceAll('\\', '/');
    allViolations.push(...scanRendererUiHygiene(content, rel));
  }
  return allViolations;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const violations = checkFeaturesDirectory();
  if (violations.length > 0) {
    console.error(
      `[check-renderer-ui-hygiene] Found ${violations.length} UI hygiene violation(s):`,
    );
    for (const v of violations) {
      console.error(`  ${v.filePath}:${v.line} [${v.ruleId}] ${v.message}`);
    }
    process.exit(1);
  }
}
