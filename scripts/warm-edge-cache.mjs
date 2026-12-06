#!/usr/bin/env node
/**
 * Edge cache warming (roadmap gap #11).
 *
 * After each deploy the CDN/edge caches for the app shell and hashed assets
 * are cold; the first operator of the shift pays full origin latency on every
 * file (and on some hosts, a slower first-render). This script crawls the
 * deployed app the way a browser would — fetch index.html, extract every
 * script/stylesheet/preload/icon URL, then fetch each asset — so the edge
 * populates its cache BEFORE anyone opens the app.
 *
 * Usage:
 *   BASE_URL=https://yesi-wms.vercel.app node scripts/warm-edge-cache.mjs
 *   node scripts/warm-edge-cache.mjs https://staging.example.app --concurrency 8
 *
 * Exit codes: 0 warm and healthy, 1 config error, 2 warm failures.
 * deliberately does NOT warm sw.js — the service worker must stay no-store
 * so version rollout is never pinned by a stale cached copy.
 */


const args = process.argv.slice(2);

function readFlag(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
  return fallback;
}

const BASE_URL = (
  process.env.BASE_URL ??
  args.find((a) => /^https?:\/\//.test(a)) ??
  ''
).replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, Math.min(16, Number(readFlag('concurrency', 6))));
const TIMEOUT_MS = Math.max(2000, Number(readFlag('timeout', 15000)));
const RETRIES = Math.max(0, Math.min(5, Number(readFlag('retries', 2))));
const EXTRA_PATHS = (process.env.WARM_PATHS ?? '')
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);

const ASSET_URL_RE = /(?:src|href)=["']([^"']+\.(?:m?js|css|png|jpe?g|svg|webp|woff2?|webmanifest))["']/gi;
const MODULEPRELOAD_RE = /<link[^>]+rel=["']modulepreload["'][^>]+href=["']([^"']+)["']/gi;

function resolveUrl(base, raw) {
  try {
    return new URL(raw, base).toString();
  } catch {
    return null;
  }
}

function extractAssetUrls(html) {
  const urls = new Set();
  for (const re of [ASSET_URL_RE, MODULEPRELOAD_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(html)) !== null) {
      const resolved = resolveUrl(BASE_URL, match[1]);
      if (resolved && !resolved.includes('/sw.js')) urls.add(resolved);
    }
  }
  return [...urls];
}

async function fetchWithTimeout(url, attempt = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'yesi-wms-edge-warmer/1.0', accept: '*/*' },
      // Fresh fetch — we WANT the edge to treat this as a real request and cache it.
      cache: 'no-store',
    });
    return { url, res, ms: Date.now() - started };
  } catch (err) {
    if (attempt < RETRIES) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      return fetchWithTimeout(url, attempt + 1);
    }
    return { url, res: null, ms: Date.now() - started, error: err?.message ?? String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function cacheHint(headers) {
  const vercel = headers.get('x-vercel-cache');
  if (vercel) return vercel;
  const cloudflare = headers.get('cf-cache-status');
  if (cloudflare) return cloudflare;
  const xCache = headers.get('x-cache');
  if (xCache) return xCache;
  const age = headers.get('age');
  return age ? `age=${age}` : '-';
}

async function main() {
  if (!BASE_URL) {
    console.error('Usage: BASE_URL=https://deploy.example node scripts/warm-edge-cache.mjs');
    console.error('  or:  node scripts/warm-edge-cache.mjs https://deploy.example --concurrency 8');
    process.exit(1);
  }

  console.log(`🔥 Warming edge caches for ${BASE_URL}`);
  console.log(`   concurrency=${CONCURRENCY} timeout=${TIMEOUT_MS}ms retries=${RETRIES}`);

  // 1. The shell itself.
  const shell = await fetchWithTimeout(`${BASE_URL}/`);
  if (!shell.res || !shell.res.ok) {
    console.error(`✗ index.html failed: ${shell.res ? shell.res.status : shell.error}`);
    process.exit(2);
  }
  const html = await shell.res.text();
  console.log(`✓ / → ${shell.res.status} (${shell.ms} ms, cache: ${cacheHint(shell.res.headers)})`);

  // 2. Extra paths (env WARM_PATHS="manifest,deeplinks…").
  for (const path of EXTRA_PATHS) {
    const url = resolveUrl(BASE_URL, path.startsWith('/') ? path : `/${path}`);
    if (!url) continue;
    const res = await fetchWithTimeout(url);
    console.log(`${res.res?.ok ? '✓' : '✗'} ${path} → ${res.res?.status ?? res.error} (${res.ms} ms)`);
  }

  // 3. All referenced assets.
  const assetUrls = extractAssetUrls(html);
  if (assetUrls.length === 0) {
    console.log('⚠ No asset URLs found in the HTML — nothing further to warm.');
    return;
  }
  console.log(`→ Warming ${assetUrls.length} assets…`);

  const results = [];
  for (let i = 0; i < assetUrls.length; i += CONCURRENCY) {
    const batch = assetUrls.slice(i, i + CONCURRENCY);
    results.push(...(await Promise.all(batch.map((url) => fetchWithTimeout(url)))));
  }

  let failures = 0;
  for (const r of results) {
    if (r.res && r.res.ok) {
      const size = Number(r.res.headers.get('content-length') ?? 0);
      console.log(
        `✓ ${r.url.replace(BASE_URL, '')} → ${r.res.status} (${r.ms} ms${size ? `, ${(size / 1024).toFixed(0)} KB` : ''}, cache: ${cacheHint(r.res.headers)})`,
      );
    } else {
      failures += 1;
      console.error(`✗ ${r.url.replace(BASE_URL, '')} → ${r.res ? r.res.status : r.error}`);
    }
  }

  const totalMs = shell.ms + results.reduce((sum, r) => sum + r.ms, 0);
  console.log(
    failures === 0
      ? `✅ Edge warm complete — ${results.length + 1} URLs, ~${totalMs} ms cumulative. First operator gets a hot cache.`
      : `⚠ Edge warm finished with ${failures} failure(s). Retry or check the deploy.`,
  );
  if (failures > 0) process.exit(2);
}

main().catch((err) => {
  console.error(`✗ Edge warm crashed: ${err?.message ?? err}`);
  process.exit(2);
});
