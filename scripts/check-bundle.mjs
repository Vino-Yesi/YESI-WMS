#!/usr/bin/env node
/**
 * Bundle budget gate (v1.5) — fails when the production bundle outgrows its
 * budgets. The PWA precache IS the product on edge devices, so vendor creep
 * must fail CI, not just warn.
 *
 * Budgets are env-tunable (BUDGET_TOTAL_JS_MB, BUDGET_CHUNK_MB) but defaults
 * are strict relative to the v1.4 baseline.
 *
 *   npm run check:bundle   (after a build; reads dist/)
 */
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const dist = 'dist';
if (!existsSync(dist)) {
  console.error('✗ dist/ not found — run the build before check:bundle');
  process.exit(1);
}

const BUDGET_TOTAL_JS_MB = Number(process.env.BUDGET_TOTAL_JS_MB ?? 6.5);
const BUDGET_CHUNK_MB = Number(process.env.BUDGET_CHUNK_MB ?? 1.7);
const BUDGET_TOTAL_ALL_MB = Number(process.env.BUDGET_TOTAL_ALL_MB ?? 12);

const walk = (dir, base = '') => {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = join(base, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, rel));
    else out.push({ path: rel, size: statSync(p).size });
  }
  return out;
};

const files = walk(dist);
const mb = (b) => b / (1024 * 1024);
const jsFiles = files.filter((f) => f.path.endsWith('.js'));

let failed = false;
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  failed = true;
};

const totalJs = jsFiles.reduce((s, f) => s + f.size, 0);
const totalAll = files.reduce((s, f) => s + f.size, 0);

console.log(`bundle: ${jsFiles.length} JS chunks, ${mb(totalJs).toFixed(2)} MB JS, ${mb(totalAll).toFixed(2)} MB total`);

for (const f of jsFiles) {
  if (f.size > BUDGET_CHUNK_MB * 1024 * 1024) {
    fail(`chunk over budget: ${f.path} = ${mb(f.size).toFixed(2)} MB > ${BUDGET_CHUNK_MB} MB`);
  }
}

if (totalJs > BUDGET_TOTAL_JS_MB * 1024 * 1024) {
  fail(`total JS over budget: ${mb(totalJs).toFixed(2)} MB > ${BUDGET_TOTAL_JS_MB} MB`);
}

if (totalAll > BUDGET_TOTAL_ALL_MB * 1024 * 1024) {
  fail(`total bundle over budget: ${mb(totalAll).toFixed(2)} MB > ${BUDGET_TOTAL_ALL_MB} MB`);
}

if (failed) {
  console.error('✗ Bundle budget exceeded — trim dependencies or raise the budget deliberately (env BUDGET_*).');
  process.exit(1);
}

console.log(`✅ Bundle budget OK (chunk ≤ ${BUDGET_CHUNK_MB} MB, JS total ≤ ${BUDGET_TOTAL_JS_MB} MB, all ≤ ${BUDGET_TOTAL_ALL_MB} MB)`);
