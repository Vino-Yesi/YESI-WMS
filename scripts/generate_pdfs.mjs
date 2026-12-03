/**
 * YESI-WMS Documentation PDF Generator
 *
 * Renders the versioned HTML sources in docs/pdf-src/ into production PDFs
 * with cover pages, running headers and page numbers, using the Playwright
 * Chromium already available in the repo toolchain.
 *
 * Usage:
 *   npm run docs:pdf
 *   WMS_CHROME_PATH=/path/to/chrome node scripts/generate_pdfs.mjs   (override binary)
 *
 * Outputs:
 *   docs/YESI-WMS-Workflow-Catalog.pdf
 *   docs/YESI-WMS-Security-Protocol.pdf
 */

import { chromium } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'docs', 'pdf-src');
const OUT = path.join(ROOT, 'docs');

const DOCS = [
  {
    html: 'workflow-catalog.html',
    pdf: 'YESI-WMS-Workflow-Catalog.pdf',
    header: 'YESI-WMS — Workflow Catalog',
  },
  {
    html: 'security-protocol.html',
    pdf: 'YESI-WMS-Security-Protocol.pdf',
    header: 'YESI-WMS — Developer & Admin Security Protocol',
  },
];

const HEADER_TPL = (title) => `
  <div style="width:100%; font-size:8px; color:#64748b; padding:0 14mm; display:flex; justify-content:space-between; align-items:center; border-bottom:0.5pt solid #cbd5e1;">
    <span style="font-weight:600; color:#0f172a;">${title}</span>
    <span>v3.1 · ${new Date().toISOString().slice(0, 10)}</span>
  </div>`;

const FOOTER_TPL = `
  <div style="width:100%; font-size:8px; color:#64748b; padding:0 14mm; display:flex; justify-content:space-between;">
    <span>YESI-FZCO · Confidential — internal use only</span>
    <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
  </div>`;

function resolveExecutable() {
  if (process.env.WMS_CHROME_PATH && existsSync(process.env.WMS_CHROME_PATH)) {
    return process.env.WMS_CHROME_PATH;
  }
  // Fall back to Playwright registry browsers installed on this machine
  // (covers sandboxes where `npx playwright install` was run under a different
  // version than the node_modules @playwright/test expects).
  const registry = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/playwright/browsers';
  try {
    const versions = readdirSync(registry)
      .filter((d) => /^chromium(-\d+)?$/.test(d))
      .sort();
    for (const v of versions.reverse()) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(registry, v, sub);
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // registry not present — let Playwright resolve its own
  }
  return undefined;
}

async function renderOne(browser, doc) {
  const htmlPath = path.join(SRC, doc.html);
  const pdfPath = path.join(OUT, doc.pdf);
  if (!existsSync(htmlPath)) {
    throw new Error(`Missing source: ${htmlPath}`);
  }
  const page = await browser.newPage();
  await page.goto(`file://${htmlPath}`, { waitUntil: 'load' });
  await page.emulateMedia({ media: 'print' });
  await page.pdf({
    path: pdfPath,
    format: 'A4',
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: HEADER_TPL(doc.header),
    footerTemplate: FOOTER_TPL,
    margin: { top: '20mm', bottom: '16mm', left: '13mm', right: '13mm' },
  });
  await page.close();
  const size = statSync(pdfPath).size;
  console.log(`✓ ${path.relative(ROOT, pdfPath)} (${(size / 1024).toFixed(0)} KB)`);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    executablePath: resolveExecutable(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
  });
  try {
    for (const doc of DOCS) {
      await renderOne(browser, doc);
    }
  } finally {
    await browser.close();
  }
  console.log('PDF generation complete.');
}

main().catch((err) => {
  console.error('PDF generation failed:', err.message);
  process.exit(1);
});
