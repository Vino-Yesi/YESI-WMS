#!/usr/bin/env node
/**
 * Pre-deploy gate: fail loudly if the Edge Function secrets it depends on are
 * missing, because `wms-api` fails *closed* and a silent 503 is much harder to
 * read at the login screen than a red build.
 *
 * Usage: node scripts/check-edge-secrets.mjs <project-ref>
 * Requires SUPABASE_ACCESS_TOKEN in the environment.
 *
 * This reads secret NAMES only. Values are never requested, printed or logged —
 * `list_secrets` returns them hashed, and we deliberately ignore the hash.
 */
const ref = process.argv[2];
if (!ref) {
  console.error('usage: node scripts/check-edge-secrets.mjs <project-ref>');
  process.exit(2);
}
const token = (process.env.SUPABASE_ACCESS_TOKEN ?? '').trim();
if (!token) {
  console.error('SUPABASE_ACCESS_TOKEN is not set');
  process.exit(2);
}

/** Secret the phone-login path cannot work without. */
const REQUIRED = ['TELEGRAM_GATEWAY_TOKEN'];
/** Secret that makes the browser call work at all (gateway fails closed on origins). */
const REQUIRED_FOR_BROWSERS = ['WMS_ALLOWED_ORIGINS'];

let resp;
try {
  resp = await fetch(`https://api.supabase.com/v1/projects/${ref}/secrets`, {
    headers: { Authorization: `Bearer ${token}` },
  });
} catch (err) {
  // Distinguish "this host cannot reach the Supabase API" from "the secrets are
  // wrong": a sandbox without egress fails here, and a stack trace would read
  // like a bug in this script rather than a network boundary.
  console.error(`cannot reach api.supabase.com: ${err?.cause?.message ?? err?.message ?? err}`);
  console.error('this gate needs egress to the Supabase API (it runs on the GitHub runner).');
  process.exit(1);
}
if (!resp.ok) {
  console.error(`could not list secrets: HTTP ${resp.status} ${resp.statusText}`);
  process.exit(1);
}
const items = await resp.json();
const names = new Set((Array.isArray(items) ? items : []).map((s) => s?.name).filter(Boolean));

let failed = false;
for (const name of REQUIRED) {
  if (!names.has(name)) {
    console.error(`MISSING required Edge secret: ${name}`);
    failed = true;
  } else {
    console.log(`ok  ${name}`);
  }
}
for (const name of REQUIRED_FOR_BROWSERS) {
  if (!names.has(name)) {
    console.warn(`WARN missing ${name}: browser calls will be rejected by the origin allowlist`);
  } else {
    console.log(`ok  ${name}`);
  }
}
if (failed) {
  console.error('\nSet the missing secret with: npx supabase secrets set NAME=...');
  process.exit(1);
}
console.log('\nEdge secrets present — safe to deploy.');
