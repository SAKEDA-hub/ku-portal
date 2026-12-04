#!/usr/bin/env node
'use strict';

/* Unified repository health check:
 *   1. Recursively syntax-checks every .js file in application, script, tool, and test trees.
 *   2. Syntax-checks inline <script> blocks inside every app HTML entrypoint.
 *   3. Verifies static local <script src>, <link href>, and CSS url(...) asset references exist on disk.
 *
 * Adding a new file or subfolder under server/, public/, ku-message/, exam-sync/,
 * admin/, results/, scripts/, tools/, or tests/ is automatically covered without
 * editing CI workflow globs. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const JS_ROOTS = [
  'server.js',
  'server',
  'scripts',
  'exam-sync',
  'public',
  'ku-message',
  'results',
  'admin',
  'tools',
  'tests',
];

const HTML_ENTRIES = [
  'public/index.html',
  'ku-message/index.html',
  'exam-sync/index.html',
  'admin/index.html',
  'results/index.html',
];

const CSS_DIRS = ['public', 'ku-message', 'exam-sync', 'admin', 'results'];

const errors = [];

function walkFiles(relPath, predicate, out = []) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return out;
  const stat = fs.statSync(full);
  if (stat.isFile()) {
    if (predicate(relPath)) out.push(relPath);
    return out;
  }
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const childRel = path.join(relPath, entry.name);
    if (entry.isDirectory()) walkFiles(childRel, predicate, out);
    else if (entry.isFile() && predicate(childRel)) out.push(childRel);
  }
  return out;
}

function stripShebang(source) {
  return source.startsWith('#!') ? '//' + source.slice(2) : source;
}

function checkJsSyntax(code, label) {
  try {
    new vm.Script(stripShebang(code), { filename: label });
  } catch (err) {
    errors.push(`Syntax error in ${label}: ${err.message}`);
  }
}

function resolveStaticAsset(fromFile, rawRef) {
  const clean = String(rawRef || '').trim().split(/[?#]/)[0];
  if (!clean) return null;
  if (/^(https?:|data:|mailto:|tel:|blob:|javascript:|#|\/\/)/i.test(clean)) return null;
  if (clean.includes('${') || clean.includes('{{')) return null;

  const fromDir = path.dirname(path.join(ROOT, fromFile));
  const candidates = [];

  if (clean.startsWith('/')) {
    const trimmed = clean.slice(1);
    if (trimmed.startsWith('api/') || trimmed === '' || trimmed.endsWith('/')) return null;
    candidates.push(path.join(ROOT, trimmed));
    candidates.push(path.join(PUBLIC_DIR, trimmed));
  } else {
    const direct = path.resolve(fromDir, clean);
    candidates.push(direct);
    // Sub-apps (/ku-message/, /exam-sync/, /admin/, /results/) reference root public/
    // assets using "../<asset>" because server.js mounts public/ at "/".
    const relFromRoot = path.relative(ROOT, direct);
    if (!relFromRoot.startsWith('..')) {
      candidates.push(path.join(PUBLIC_DIR, relFromRoot));
    }
  }

  return candidates.some((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

// 1. Check all .js files recursively
const jsFiles = [];
for (const entry of JS_ROOTS) {
  walkFiles(entry, (rel) => rel.endsWith('.js') && !rel.endsWith('.min.js'), jsFiles);
}
jsFiles.sort();
for (const rel of jsFiles) {
  checkJsSyntax(fs.readFileSync(path.join(ROOT, rel), 'utf8'), rel);
}

// 2. Check HTML inline scripts and static asset references
let inlineScriptCount = 0;
let assetRefCount = 0;
for (const rel of HTML_ENTRIES) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing HTML entrypoint: ${rel}`);
    continue;
  }
  const html = fs.readFileSync(full, 'utf8');

  // Inline <script> blocks
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  let idx = 0;
  while ((match = scriptRe.exec(html))) {
    const attrs = match[1] || '';
    const body = match[2] || '';
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (srcMatch) {
      const ok = resolveStaticAsset(rel, srcMatch[1]);
      if (ok !== null) {
        assetRefCount++;
        if (!ok) errors.push(`Broken <script src> in ${rel}: ${srcMatch[1]}`);
      }
      continue;
    }
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (typeMatch && !/^(text|application)\/(javascript|ecmascript)|module$/i.test(typeMatch[1].trim())) continue;
    if (!body.trim()) continue;
    idx++;
    inlineScriptCount++;
    checkJsSyntax(body, `${rel} (inline <script> #${idx})`);
  }

  // <link href="..."> stylesheet/icon assets
  const linkRe = /<link\b([^>]*)>/gi;
  while ((match = linkRe.exec(html))) {
    const attrs = match[1] || '';
    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!hrefMatch) continue;
    const relVal = (relMatch ? relMatch[1] : '').toLowerCase();
    if (!/(stylesheet|icon|preload|manifest)/.test(relVal)) continue;
    const ok = resolveStaticAsset(rel, hrefMatch[1]);
    if (ok !== null) {
      assetRefCount++;
      if (!ok) errors.push(`Broken <link href> in ${rel}: ${hrefMatch[1]}`);
    }
  }
}

// 3. Check CSS url(...) references (fonts, images)
const cssFiles = [];
for (const dir of CSS_DIRS) {
  walkFiles(dir, (rel) => rel.endsWith('.css'), cssFiles);
}
cssFiles.sort();
for (const rel of cssFiles) {
  const css = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const urlRe = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
  let match;
  while ((match = urlRe.exec(css))) {
    const ok = resolveStaticAsset(rel, match[2]);
    if (ok !== null) {
      assetRefCount++;
      if (!ok) errors.push(`Broken CSS url() in ${rel}: ${match[2]}`);
    }
  }
}

if (errors.length) {
  console.error(`Check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Check passed: ${jsFiles.length} JS files, ${inlineScriptCount} inline scripts, ${assetRefCount} static asset references.`);
