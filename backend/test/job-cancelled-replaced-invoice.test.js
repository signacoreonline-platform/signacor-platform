#!/usr/bin/env node
/* ============================================================================
 * job-cancelled-replaced-invoice.test.js — 2026-12-01
 * A job whose invoice was cancelled AND re-invoiced on another document
 * (INV-00064 on SNS-00050 → INV-00065 on SNS-00090) is not "ready to invoice"
 * and offers no second "Create Invoice". The functions are LIFTED OUT OF
 * index.html (jobCancelledReplacedInvoice, getPendingJobInvoices and their
 * resolvers) and run against synthetic records — nothing is re-implemented.
 *
 * ZERO DEPENDENCIES — plain Node, no database.
 *   node test/job-cancelled-replaced-invoice.test.js
 * ==========================================================================*/
'use strict';

const fs = require('fs');
const path = require('path');
const INDEX_HTML_PATH = process.env.INDEX_HTML_PATH || path.resolve(__dirname, '..', '..', 'index.html');

let failures = 0, passed = 0;
function ok(cond, label, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failures++; console.log('  ✗ ' + label + (detail !== undefined ? ' — ' + JSON.stringify(detail) : '')); }
}
function section(t) { console.log('\n' + t); }

function maskForCounting(src) {
  const out = src.split(''); let i = 0; const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') { out[i] = ' '; i++; } continue; }
    if (c === '/' && d === '*') { out[i] = ' '; out[i + 1] = ' '; i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out[i] = ' '; i++; } if (i < n) { out[i] = ' '; out[i + 1] = ' '; i += 2; } continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; out[i] = ' '; i++;
      while (i < n) {
        if (src[i] === '\\') { out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
        if (src[i] === q) { out[i] = ' '; i++; break; }
        out[i] = ' '; i++;
      }
      continue;
    }
    i++;
  }
  return out.join('');
}
function extractFunction(src, name) {
  let at = src.indexOf('\nfunction ' + name + '(');
  if (at < 0) at = src.indexOf('\nasync function ' + name + '(');
  if (at < 0) throw new Error('could not locate top-level function ' + name + ' in index.html');
  const start = at + 1;
  const win = src.slice(start, start + 60000);
  const wm = maskForCounting(win);
  // skip the parameter list (it may contain destructuring braces)
  let i = wm.indexOf('('), depth = 0;
  for (; i < wm.length; i++) { if (wm[i] === '(') depth++; else if (wm[i] === ')') { depth--; if (depth === 0) { i++; break; } } }
  const open = wm.indexOf('{', i);
  depth = 0;
  for (let k = open; k < wm.length; k++) {
    if (wm[k] === '{') depth++;
    else if (wm[k] === '}') { depth--; if (depth === 0) return win.slice(0, k + 1); }
  }
  throw new Error('unbalanced body for ' + name);
}
function extractConst(src, masked, name) {
  const m = new RegExp('const\\s+' + name + '\\s*=', 'g').exec(masked);
  if (!m) throw new Error('could not extract const ' + name);
  return src.slice(m.index, masked.indexOf(';', m.index) + 1);
}
function sentinelBlock(src, begin, end) {
  const a = src.indexOf(begin), b = src.indexOf(end);
  if (a < 0 || b < 0) { console.error(begin + ' sentinels not found'); process.exit(1); }
  return src.slice(src.lastIndexOf('/*', a), b + end.length);
}

const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const OPEN = '<script type="text/babel" data-presets="react-classic">';
const startIdx = html.indexOf(OPEN);
if (startIdx < 0) { console.error('Main babel script block not found'); process.exit(1); }
const SRC = html.slice(startIdx + OPEN.length, html.lastIndexOf('</script>'));
const MASKED = maskForCounting(SRC);

const FUNCS = [
  'isHoldingsUser', 'isHoldingsRecord', 'belongsToUserCompany',
  'companyTagOf', 'sameCompany', 'jobHasId', 'resolveJobsForQuote', 'resolveJobForQuote',
  'resolveQuoteForJob', 'resolveQuoteForInvoice',
  'invoiceIdentityKey', 'invoiceBelongsToJob', 'resolveJobInvoiceRecord',
  'getManualInvoiceJobRefs', 'getPendingJobInvoices', 'jobCancelledReplacedInvoice', 'invoiceCancelledLabel',
];
const pieces = ['"use strict";',
  extractConst(SRC, MASKED, 'UNIONTECH_ID'),
  extractConst(SRC, MASKED, 'HOLDINGS_CO_ID'),
  extractConst(SRC, MASKED, 'HOLDINGS_CO_KEY')];
for (const f of FUNCS) pieces.push(extractFunction(SRC, f));
pieces.push('return { getPendingJobInvoices, jobCancelledReplacedInvoice, invoiceCancelledLabel };');
let F;
try { F = new Function(pieces.join('\n'))(); }
catch (e) { console.error('Could not evaluate lifted functions: ' + e.message); process.exit(1); }

const job = (num, co, extra) => Object.assign({ id: num, num, co, stage: 9, status: 'invoiced', value: 2304, invoiceNum: null, invoiceCreated: false }, extra || {});
const voidInv = (number, co, extra) => Object.assign({ id: 'v-' + number + '-' + co, number, co, status: 'void', cancelledByAdmin: true,
  cancelledAt: '2026-12-01T10:00:00Z', originalJobNum: 'SNS-00050', originalQuoteNum: 'SQ-00052', replacedBy: 'INV-00065', lineItems: [] }, extra || {});

section('1  the INV-00064 case after the repair');
{
  const sns50 = job('SNS-00050', 1);
  const hold = voidInv('INV-00064', 1), sig = voidInv('INV-00064', 2);
  const r = F.jobCancelledReplacedInvoice(sns50, [hold, sig]);
  ok(r && r.number === 'INV-00064' && r.co === 1 && r.replacedBy === 'INV-00065', 'SNS-00050 resolves to its cancelled Holdings record, replaced by INV-00065', r);
  ok(F.invoiceCancelledLabel(r) === 'Cancelled by Admin', 'labelled "Cancelled by Admin"');
  ok(F.getPendingJobInvoices([sns50], [hold, sig]).length === 0, 'SNS-00050 is NOT listed as ready to invoice');
  ok(F.jobCancelledReplacedInvoice(job('SNS-00050', 2), [hold]) === null, 'never across a company: a Signacore job of the same number is not matched by the Holdings record');
}

section('2  the normal cancel-then-re-invoice flow is unchanged');
{
  const waiting = voidInv('INV-00223', 2, { originalJobNum: 'SNS-00236', replacedBy: null });
  const j236 = job('SNS-00236', 2);
  ok(F.jobCancelledReplacedInvoice(j236, [waiting]) === null, 'a cancellation still waiting for its replacement does not block the job');
  ok(F.getPendingJobInvoices([j236], [waiting]).length === 1, 'so the released job IS listed as ready to invoice (to be re-invoiced)');
  const reinvoiced = job('SNS-00236', 2, { invoiceNum: 'INV-00231', invoiceCreated: true });
  ok(F.jobCancelledReplacedInvoice(reinvoiced, [voidInv('INV-00223', 2, { originalJobNum: 'SNS-00236', replacedBy: 'INV-00231' })]) === null, 'a job that has its own current invoice is never flagged');
}

section('2b  a replacement that was itself cancelled on the same job re-opens it');
{
  const a = voidInv('INV-00300', 2, { originalJobNum: 'SNS-00400', replacedBy: 'INV-00301', cancelledAt: '2026-11-01T00:00:00Z' });
  const b = voidInv('INV-00301', 2, { originalJobNum: 'SNS-00400', replacedBy: null, cancelledAt: '2026-11-02T00:00:00Z' });
  const j400 = job('SNS-00400', 2);
  ok(F.jobCancelledReplacedInvoice(j400, [a, b]) === null, 'A → B on SNS-00400, B cancelled with no replacement: the job is billable again');
  ok(F.getPendingJobInvoices([j400], [a, b]).length === 1, '…and listed as ready to invoice');
  const c = voidInv('INV-00301', 2, { originalJobNum: 'SNS-00400', replacedBy: 'INV-00302', cancelledAt: '2026-11-02T00:00:00Z' });
  const r = F.jobCancelledReplacedInvoice(j400, [a, c]);
  ok(r && r.number === 'INV-00301' && r.replacedBy === 'INV-00302', 'A → B → C (C raised elsewhere): blocked, naming the last link B → C', r);
}

section('3  only real cancellations count');
{
  const j = job('SNS-00050', 1);
  ok(F.jobCancelledReplacedInvoice(j, [voidInv('INV-00064', 1, { cancelledByAdmin: false })]) === null, 'a void record not cancelled by Admin does not count');
  ok(F.jobCancelledReplacedInvoice(j, [voidInv('INV-00064', 1, { status: 'sent' })]) === null, 'an active record does not count');
  ok(F.jobCancelledReplacedInvoice(j, [voidInv('INV-00064', 1, { replacedBy: 'INV-00064' })]) === null, 'a record "replaced by itself" does not count');
  ok(F.jobCancelledReplacedInvoice(j, [voidInv('INV-00064', 1, { originalJobNum: 'SNS-00051' })]) === null, 'a cancellation for another job does not count');
  ok(F.getPendingJobInvoices([job('SNS-00777', 1)], [voidInv('INV-00064', 1)]).length === 1, 'an unrelated uninvoiced job stays listed as ready to invoice');
  ok(F.getPendingJobInvoices([job('SNS-00050', 1, { stage: 5 })], []).length === 0, 'stage rule unchanged (below Installation is never listed)');
}

section('4  source shape');
{
  const body = SRC.slice(SRC.indexOf('const _cancelledRepl = !invoiceCreated ? jobCancelledReplacedInvoice(job, accInvoices) : null;'));
  ok(SRC.indexOf('const _cancelledRepl = !invoiceCreated ? jobCancelledReplacedInvoice(job, accInvoices) : null;') > 0, 'JobDetail checks for a cancelled-and-replaced invoice');
  ok(body.indexOf('if(_cancelledRepl){') < body.indexOf('if(!invoiceCreated){'), '…before it would offer "Create Invoice"');
}

console.log('\n' + passed + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
