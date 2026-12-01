/**
 * cancel-invoice-64.ts — RECORD INV-00064 (Diaz Hotel & Resort) AS
 * "CANCELLED BY ADMIN → REPLACED BY INV-00065", IN BOTH COMPANIES.
 * Created 2026-12-01. MANUAL ONLY — never run by Render (not referenced by
 * `npm start`, `npm run migrate` or `npm run build`).
 *
 * ── THE CASE ────────────────────────────────────────────────────────────────
 *   INV-00064  Holdings (company 1), job-derived on SNS-00050 ← SQ-00052,
 *              dated 2026-07-20, R2,304.00, unpaid.  SUPERSEDED.
 *   INV-00065  Signacore (company 2), job-derived on SNS-00090 ← SQ-00107,
 *              dated 2026-07-20, R2,937.10, settled.  THE REPLACEMENT (active).
 * The same work (one identical line) was re-quoted and re-invoiced. The earlier
 * plan to restore INV-00064 as an active invoice is withdrawn.
 *
 * ── WHY NOT services.ts cancelInvoice ───────────────────────────────────────
 * INV-00064 has no rel_invoices row — it lives only on the job (rel_jobs.
 * invoice_num, and, because the job was backfilled, ALSO in rel_jobs.
 * legacy_data.invoiceNum). cancelInvoice needs a row. This script writes the
 * SAME cancellation record cancelInvoice writes (buildInvoiceCancellationMarker
 * — the mechanism used for INV-00219 → INV-00223 → INV-00231) and releases the
 * job the same way, plus one thing cancelInvoice never had to do:
 *   read.ts hydrates job.invoiceNum as `invoice_num ?? legacy_data.invoiceNum`.
 *   Clearing the column alone would bring INV-00064 straight back from the
 *   backfilled legacy_data. The legacy invoice keys are therefore MOVED (not
 *   deleted) into legacy_data.invoiceCancellation.before.
 *
 * ── WHAT --apply WRITES (one transaction; anything failing rolls back) ──────
 *   1. platform_state_backups: the before-image of every row touched + the
 *      fingerprints of everything that must not change.
 *   2. rel_invoices company 1: INV-00064, status 'void', job/quote ids NULL
 *      (numbers kept as text), dated 2026-07-20 / due 2026-08-19, its one line
 *      exactly as the job-derived invoice showed it (total R2,304.00), marker
 *      replacedBy INV-00065.
 *   3. rel_invoices company 2: the same cancelled INV-00064 as Signacore's
 *      history record (linked by text to SQ-00052 / SNS-00050), replacedBy
 *      INV-00065. Void: never billable, never counted.
 *   4. rel_jobs SNS-00050: invoice_num/date/due/status cleared and
 *      invoice_created false (cancelInvoice's exact reversal); the legacy
 *      invoice keys moved into legacy_data.invoiceCancellation.
 *   NOT touched: rel_quotes, rel_payments (incl. #397), rel_credit_notes
 *   (CN-0001), rel_credit_allocations, rel_account_receipts, any other job or
 *   invoice (INV-00065 / SNS-00090 / SQ-00107 included), document_number_
 *   counters, platform_state. Verified by fingerprint before COMMIT.
 *
 * ── SAFETY ──────────────────────────────────────────────────────────────────
 *   * Without --apply everything runs in BEGIN TRANSACTION READ ONLY: the
 *     database refuses any write. Rerunnable as often as you like.
 *   * After a successful apply, a rerun recognises the applied state, prints
 *     what each company now sees, and writes nothing.
 *   * --apply needs --confirm="CANCEL INV-00064 REPLACED BY INV-00065".
 *   * Stops (nothing written) if any expected fact differs: companies, links,
 *     date, amount, payments on the job, INV-00065 not active, the number
 *     already held, counters not past 64, or a half-applied state.
 *   * DATABASE_URL only. One dedicated connection (30 s limit, 3 attempts).
 *   * The report file (cancel-invoice-64-*.txt) contains customer data and is
 *     git-ignored. Do not commit it.
 *
 * ── RUN (Windows PowerShell, from backend\) ────────────────────────────────
 *   $env:DATABASE_URL = "<Render Postgres external connection string>"
 *   npm.cmd run cancel:invoice-64
 *   # review the report; to apply, the same command plus:
 *   #   -- --apply --confirm="CANCEL INV-00064 REPLACED BY INV-00065"
 *   # optional: --cancelled-by="Name"  --reason="..."  --connect-timeout=60
 *   Remove-Item Env:\DATABASE_URL
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Client, types } from 'pg';
import { resolveSsl, describeConnectionError } from '../db/ssl';
import {
  buildInvoiceCancellationMarker, sgrInvoiceCentsFromRows, sgrToCents0, sgrMulDivRound,
} from '../relational/services';

// DATE columns as the stored calendar date — never shifted by a time zone.
types.setTypeParser(1082, (v: string) => v);

const C = {
  INV: 'INV-00064', JOB: 'SNS-00050', QUOTE: 'SQ-00052',
  REPL: 'INV-00065', REPL_JOB: 'SNS-00090', REPL_QUOTE: 'SQ-00107',
  HOLD: '1', SIG: '2', DATE: '2026-07-20', DUE: '2026-08-19', AMOUNT_C: 230400,
  P397_ID: 397, P397_LEGACY: '1783321186466', CN: 'CN-0001',
};
const CONFIRM = `CANCEL ${C.INV} REPLACED BY ${C.REPL}`;
const VIA = 'src/scripts/cancel-invoice-64.ts';
const MOVED_KEYS = ['invoiceNum', 'invoiceDate', 'invoiceDue', 'invoiceCreated', 'invoiceStatus'];
const CO_NAME: Record<string, string> = { '1': 'HOLDINGS (company 1)', '2': 'SIGNACORE (company 2)' };

const out: string[] = [];
function log(msg = ''): void { out.push(msg); console.log(msg); }
const U = (v: unknown): string => (v === null || v === undefined) ? '' : String(v).trim().toUpperCase();
const R = (c: number): string => (c < 0 ? '-R' : 'R') + (Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const legacyOf = (row: any): Record<string, any> =>
  (row && row.legacy_data && typeof row.legacy_data === 'object' && !Array.isArray(row.legacy_data)) ? row.legacy_data : {};
const d10 = (v: any): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const sha = (v: unknown): string => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
class Stop extends Error {}

/* ── exact port of index.html jobInvoiceLineItems (the job-derived invoice) ── */
function exVatCentsFor(totalC: number): number {
  if (!Number.isFinite(totalC) || totalC === 0) return 0;
  const seed = sgrMulDivRound(totalC, 100, 115) || 0;
  let best = seed, bestErr = Infinity;
  for (let ex = seed - 2; ex <= seed + 2; ex++) {
    const made = ex + (sgrMulDivRound(ex, 15, 100) || 0);
    if (made === totalC) return ex;
    const err = Math.abs(made - totalC);
    if (err < bestErr || (err === bestErr && ex < best)) { best = ex; bestErr = err; }
  }
  return best;
}
interface InvLine { description: string; qty: number; unitAmount: number; accountCode: string; taxType: string }
function jobInvoiceLines(j: { value: any; desc: any; discount: any; setupFee: any; lines: Array<{ subtotal: any }> }): InvLine[] {
  const val = parseFloat(j.value) || 0;
  const valExVat = val > 0 ? val / 1.15 : 0;
  const discPct = parseFloat(j.discount) || 0;
  const setupFee = parseFloat(j.setupFee) || 0;
  const ownLinesSub = (j.lines || []).reduce((s, l) => s + (parseFloat(l && l.subtotal) || 0), 0);
  const jLinesSub = (ownLinesSub > 0 || !(discPct > 0) || discPct >= 100) ? ownLinesSub : Math.max(0, (valExVat - setupFee) / (1 - discPct / 100));
  const discAmt = jLinesSub * (discPct / 100);
  const reconstructed = jLinesSub - discAmt + setupFee;
  const canBreakOut = discPct > 0 && jLinesSub > 0 && Math.abs(reconstructed - valExVat) < 0.5;
  const totalC = sgrToCents0(j.value);
  const taxC = exVatCentsFor(totalC);
  const subC = sgrToCents0(jLinesSub);
  const setupC = sgrToCents0(setupFee);
  const discCAdj = canBreakOut ? (subC + setupC - taxC) : sgrToCents0(discAmt);
  const desc = j.desc || 'Signage / Production Job';
  return canBreakOut ? [
    { description: desc, qty: 1, unitAmount: subC / 100, accountCode: '4000', taxType: '15%' },
    { description: `Discount (${discPct}%)`, qty: 1, unitAmount: -discCAdj / 100, accountCode: '6303', taxType: '15%' },
    ...(setupFee > 0 ? [{ description: 'Setup Fee', qty: 1, unitAmount: setupC / 100, accountCode: '4000', taxType: '15%' }] : []),
  ] : [{
    description: desc + (discPct > 0 ? ` (${discPct}% discount applied)` : ''),
    qty: 1, unitAmount: taxC / 100, accountCode: '4000', taxType: '15%',
  }];
}
const linesTotalC = (ls: Array<{ qty: any; unitAmount?: any; unit_amount?: any; taxType?: any; tax_type?: any }>): number =>
  sgrInvoiceCentsFromRows(ls.map((l) => ({ qty: l.qty, unit_amount: l.unitAmount ?? l.unit_amount, tax_type: l.taxType ?? l.tax_type })) as any[]).totalC;

/* ── connection (same pattern as record-cancelled-invoice.ts) ─────────────── */
async function connectWithRetry(timeoutMs: number, attempts: number): Promise<Client> {
  const url = process.env.DATABASE_URL as string;
  let lastErr: any = null;
  for (let i = 1; i <= attempts; i++) {
    const client = new Client({
      connectionString: url, ssl: resolveSsl(url),
      connectionTimeoutMillis: timeoutMs, keepAlive: true, keepAliveInitialDelayMillis: 10000,
    });
    client.on('error', (e) => { console.error('[db] connection error: ' + (e && e.message ? e.message : e)); });
    const t0 = Date.now();
    try {
      await client.connect();
      log(`connected in ${Date.now() - t0} ms (attempt ${i} of ${attempts}; limit ${Math.round(timeoutMs / 1000)}s)`);
      return client;
    } catch (err: any) {
      lastErr = err;
      log(`connection attempt ${i} of ${attempts} failed after ${Date.now() - t0} ms: ${err && err.message ? err.message : err}`);
      await client.end().catch(() => undefined);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw new Stop(`could not connect after ${attempts} attempts. ${describeConnectionError(lastErr)} Nothing was read or written. If the database is slow, add --connect-timeout=60.`);
}

/* ── state ─────────────────────────────────────────────────────────────────── */
interface Pay { id: number; key: string; ownerType: string; ownerId: number; amountC: number; date: string | null; method: string; kind: string; row: any }
interface State {
  cutover: any[]; job: any; jobLines: any[]; quote: any; replJob: any; replJobLines: any[]; replQuote: any;
  inv64: any[]; inv65: any[]; counters: any[]; customerRef: string | null; customerName: string;
  jobs: any[]; quotes: any[]; invoices: any[]; invLines: Map<string, any[]>; jobLinesById: Map<string, any[]>;
  payments: Pay[]; creditNotes: any[]; allocations: any[]; refunds: any[]; receipts: any[]; p397: any;
  frozenJob: any | null;
  /** Read-only evidence about the replacement's invoice (2026-12-01, rev 2). */
  replEvidence: { frozen: any | null; backups: Array<{ invoiceNum: string | null; invoiceCreated: string | null; stage: string | null; first: string; last: string; n: number }> | null };
}

async function loadState(client: Client): Promise<State> {
  const q = async (sql: string, p: any[] = []) => (await client.query(sql, p)).rows;
  const optional = async (sql: string, p: any[] = []): Promise<any[] | null> => {
    await client.query('SAVEPOINT opt');
    try { const r = await q(sql, p); await client.query('RELEASE SAVEPOINT opt'); return r; }
    catch { await client.query('ROLLBACK TO SAVEPOINT opt'); return null; }
  };
  const one = async (label: string, sql: string, p: any[]) => {
    const rows = await q(sql, p);
    if (rows.length !== 1) throw new Stop(`expected exactly one ${label}, found ${rows.length}.`);
    return rows[0];
  };
  const cutover = (await optional(`SELECT section, enabled FROM relational_cutover ORDER BY section`)) || [];
  const job = await one(`job ${C.JOB}`, `SELECT * FROM rel_jobs WHERE UPPER(BTRIM(job_number)) = $1`, [C.JOB]);
  const replJob = await one(`job ${C.REPL_JOB}`, `SELECT * FROM rel_jobs WHERE UPPER(BTRIM(job_number)) = $1`, [C.REPL_JOB]);
  const quoteRows = await q(`SELECT * FROM rel_quotes WHERE UPPER(BTRIM(quote_number)) = $1 ORDER BY id`, [C.QUOTE]);
  const quote = quoteRows.find((r: any) => String(r.company_code) === C.SIG) || null;
  const replQuoteRows = await q(`SELECT * FROM rel_quotes WHERE UPPER(BTRIM(quote_number)) = $1 ORDER BY id`, [C.REPL_QUOTE]);
  const replQuote = replQuoteRows.find((r: any) => String(r.company_code) === C.SIG) || null;
  const lineSql = `SELECT * FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index`;
  const jobLines = await q(lineSql, [job.id]);
  const replJobLines = await q(lineSql, [replJob.id]);
  const inv64 = await q(`SELECT * FROM rel_invoices WHERE UPPER(BTRIM(invoice_number)) = $1 ORDER BY company_code, id`, [C.INV]);
  const inv65 = await q(`SELECT * FROM rel_invoices WHERE UPPER(BTRIM(invoice_number)) = $1 ORDER BY company_code, id`, [C.REPL]);
  const counters = await q(`SELECT company, doc_type, last_number FROM document_number_counters ORDER BY company, doc_type`);

  const customerRef: string | null = job.customer_ref ? String(job.customer_ref) : (legacyOf(job).customerId != null ? String(legacyOf(job).customerId) : null);
  const customerName: string = String(job.customer_name_raw ?? legacyOf(job).client ?? '').trim();
  const NAME = U(customerName);
  const mine = (ref: any, name: any) => (customerRef && ref != null && String(ref) === customerRef) || ((ref == null || String(ref) === '') && U(name) === NAME);

  const jobs = (await q(`SELECT * FROM rel_jobs WHERE customer_ref = $1 OR UPPER(BTRIM(customer_name_raw)) = $2 ORDER BY id`, [customerRef, NAME]))
    .filter((r: any) => mine(r.customer_ref, r.customer_name_raw));
  const quotes = (await q(`SELECT * FROM rel_quotes WHERE customer_ref = $1 OR UPPER(BTRIM(customer_name_raw)) = $2 ORDER BY id`, [customerRef, NAME]))
    .filter((r: any) => mine(r.customer_ref, r.customer_name_raw));
  const invoices = (await q(`SELECT * FROM rel_invoices WHERE customer_ref = $1 OR UPPER(BTRIM(contact_name)) = $2 ORDER BY id`, [customerRef, NAME]))
    .filter((r: any) => mine(r.customer_ref, r.contact_name));
  // Every record that represents (or could hide) either job's invoice, whatever
  // customer tag it carries — the app matches on job link / job number /
  // invoice number, not on the customer.
  for (const extra of await q(
    `SELECT * FROM rel_invoices
      WHERE job_id = ANY($1::bigint[])
         OR UPPER(BTRIM(COALESCE(job_number_raw, ''))) = ANY($2::text[])
         OR UPPER(BTRIM(COALESCE(reference, ''))) = ANY($2::text[])
         OR UPPER(BTRIM(invoice_number)) = ANY($3::text[])
      ORDER BY id`,
    [[job.id, replJob.id], [C.JOB, C.REPL_JOB], [C.INV, C.REPL]])) {
    if (!invoices.some((x: any) => String(x.id) === String(extra.id))) invoices.push(extra);
  }
  const invLines = new Map<string, any[]>();
  if (invoices.length) {
    for (const l of await q(`SELECT * FROM rel_invoice_line_items WHERE invoice_id = ANY($1::bigint[]) ORDER BY invoice_id, line_index`, [invoices.map((i: any) => i.id)])) {
      const k = String(l.invoice_id); if (!invLines.has(k)) invLines.set(k, []); invLines.get(k)!.push(l);
    }
  }
  const jobLinesById = new Map<string, any[]>();
  if (jobs.length) {
    for (const l of await q(`SELECT * FROM rel_job_line_items WHERE job_id = ANY($1::bigint[]) ORDER BY job_id, line_index`, [jobs.map((j: any) => j.id)])) {
      const k = String(l.job_id); if (!jobLinesById.has(k)) jobLinesById.set(k, []); jobLinesById.get(k)!.push(l);
    }
  }
  const payRows = await q(
    `SELECT * FROM rel_payments
      WHERE (owner_type = 'job' AND owner_id = ANY($1::bigint[]))
         OR (owner_type = 'quote' AND owner_id = ANY($2::bigint[]))
         OR (owner_type = 'invoice' AND owner_id = ANY($3::bigint[]))
      ORDER BY id`,
    [jobs.map((r: any) => r.id), quotes.map((r: any) => r.id), invoices.map((r: any) => r.id)]
  );
  const payments: Pay[] = payRows.map((p: any) => {
    const lg = legacyOf(p);
    const ek = String(p.entry_kind ?? '').trim();
    const m = String(p.method ?? '').trim();
    const kind = ['credit_note', 'payment_credit_in', 'payment_credit_out', 'refund'].includes(ek) ? ek
      : (m.toLowerCase().startsWith('credit') ? 'credit_note' : 'receipt');
    return {
      id: Number(p.id), key: lg.id != null ? 'L' + String(lg.id) : (p.source_id ? 'S' + String(p.source_id) : 'P' + p.id),
      ownerType: p.owner_type, ownerId: Number(p.owner_id), amountC: sgrToCents0(p.amount), date: d10(p.payment_date),
      method: m, kind, row: p,
    };
  });
  const creditNotes = ((await optional(`SELECT * FROM rel_credit_notes WHERE note_type = 'customer' AND (customer_ref = $1 OR UPPER(BTRIM(contact_name_raw)) = $2) ORDER BY id`, [customerRef, NAME])) || [])
    .filter((r: any) => mine(r.customer_ref, r.contact_name_raw));
  const allocations = (await optional(`SELECT * FROM rel_credit_allocations WHERE customer_ref = $1 ORDER BY id`, [customerRef])) || [];
  const refunds = (await optional(`SELECT * FROM rel_credit_refunds WHERE customer_ref = $1 ORDER BY id`, [customerRef])) || [];
  const receipts = (await optional(`SELECT * FROM rel_account_receipts WHERE customer_ref = $1 ORDER BY id`, [customerRef])) || [];
  const p397 = (await q(`SELECT * FROM rel_payments WHERE id = $1`, [C.P397_ID]))[0] || null;
  const frozen = await optional(
    `SELECT e FROM platform_state ps, jsonb_array_elements(CASE WHEN jsonb_typeof(ps.data->'jobs') = 'array' THEN ps.data->'jobs' ELSE '[]'::jsonb END) e
      WHERE UPPER(BTRIM(e->>'num')) = $1 LIMIT 1`, [C.JOB]);
  const frozenRepl = await optional(
    `SELECT e FROM platform_state ps, jsonb_array_elements(CASE WHEN jsonb_typeof(ps.data->'jobs') = 'array' THEN ps.data->'jobs' ELSE '[]'::jsonb END) e
      WHERE UPPER(BTRIM(e->>'num')) = $1 LIMIT 1`, [C.REPL_JOB]);
  // How SNS-00090 was recorded in every retained platform_state backup, grouped
  // by (invoiceNum, invoiceCreated, stage) — read-only evidence for the flag.
  const backupRows = await optional(
    `SELECT e->>'invoiceNum' AS invoice_num, e->>'invoiceCreated' AS invoice_created, e->>'stage' AS stage,
            MIN(b.created_at) AS first, MAX(b.created_at) AS last, COUNT(*)::int AS n
       FROM platform_state_backups b,
            jsonb_array_elements(CASE WHEN jsonb_typeof(b.data->'jobs') = 'array' THEN b.data->'jobs' ELSE '[]'::jsonb END) e
      WHERE UPPER(BTRIM(e->>'num')) = $1
      GROUP BY 1, 2, 3 ORDER BY MIN(b.created_at)`, [C.REPL_JOB]);
  return {
    cutover, job, jobLines, quote, replJob, replJobLines, replQuote, inv64, inv65, counters, customerRef, customerName,
    jobs, quotes, invoices, invLines, jobLinesById, payments, creditNotes, allocations, refunds, receipts, p397,
    frozenJob: frozen && frozen[0] ? frozen[0].e : null,
    replEvidence: {
      frozen: frozenRepl && frozenRepl[0] ? frozenRepl[0].e : null,
      backups: backupRows ? backupRows.map((x: any) => ({ invoiceNum: x.invoice_num, invoiceCreated: x.invoice_created, stage: x.stage,
        first: new Date(x.first).toISOString(), last: new Date(x.last).toISOString(), n: Number(x.n) })) : null,
    },
  };
}

/* ── how read.ts hydrates a job's invoice fields ──────────────────────────── */
function hydratedJobInvoice(j: any): { invoiceNum: string | null; invoiceDate: string | null; invoiceDue: string | null; invoiceCreated: boolean } {
  const lg = legacyOf(j);
  return {
    invoiceNum: j.invoice_num ?? lg.invoiceNum ?? null,
    invoiceDate: d10(j.invoice_date) ?? lg.invoiceDate ?? null,
    invoiceDue: d10(j.invoice_due) ?? lg.invoiceDue ?? null,
    invoiceCreated: j.invoice_created ?? lg.invoiceCreated ?? false,
  };
}
function jobForLines(j: any, lines: any[]) {
  const lg = legacyOf(j);
  return {
    value: j.value, desc: j.description ?? lg.desc ?? null, discount: j.discount_pct, setupFee: j.setup_fee,
    lines: lines.length ? lines.map((l: any) => ({ subtotal: l.subtotal })) : (Array.isArray(lg.lines) ? lg.lines : []),
  };
}

/* ── the model: what each company sees, computed from rows ─────────────────── */
interface DocRow {
  co: string; number: string; source: 'job' | 'record'; status: string; voidRow: boolean; date: string | null; due: string | null;
  payableC: number; origC: number; jobNum: string | null; quoteNum: string | null; replacedBy: string | null; label: string; pays: Pay[];
  settledC: number; outstandingC: number;
}
interface CoView { docs: DocRow[]; statement: Array<{ date: string; type: string; ref: string; debitC: number; creditC: number; moves: number; note: string }>; closingC: number; openCreditC: number }

function model(s: State): Record<string, CoView> {
  const views: Record<string, CoView> = {};
  const cos = Array.from(new Set(['1', '2', ...s.jobs.map((j: any) => String(j.company_code)), ...s.invoices.map((i: any) => String(i.company_code))])).sort();
  const payOf = (type: string, id: any) => s.payments.filter((p) => p.ownerType === type && String(p.ownerId) === String(id));
  const quoteById = new Map(s.quotes.map((q: any) => [String(q.id), q]));
  const jobById = new Map(s.jobs.map((j: any) => [String(j.id), j]));
  const dedupe = (ps: Pay[]) => { const seen = new Set<string>(); return ps.filter((p) => (seen.has(p.key) ? false : (seen.add(p.key), true))); };
  const sameCoQuoteFor = (j: any): any => {
    if (j.quote_id != null) { const q0 = quoteById.get(String(j.quote_id)); return q0 && String(q0.company_code) === String(j.company_code) ? q0 : null; }
    const qn = U(j.quote_number_raw ?? legacyOf(j).quoteNum);
    return qn ? (s.quotes.find((q0: any) => U(q0.quote_number) === qn && String(q0.company_code) === String(j.company_code)) || null) : null;
  };
  for (const co of cos) {
    const docs: DocRow[] = [];
    const activeRecords = s.invoices.filter((i: any) => String(i.company_code) === co && String(i.status ?? '') !== 'void');
    const claimed = new Set<string>();
    for (const i of activeRecords) {
      if (i.job_id != null) claimed.add('ID' + i.job_id);
      for (const v of [i.job_number_raw, i.reference]) if (v) claimed.add('N' + U(v));
      claimed.add('INV' + U(i.invoice_number));
    }
    for (const j of s.jobs.filter((x: any) => String(x.company_code) === co)) {
      const h = hydratedJobInvoice(j);
      if (!h.invoiceNum) continue;
      if (claimed.has('ID' + j.id) || claimed.has('N' + U(j.job_number)) || claimed.has('INV' + U(h.invoiceNum))) continue;
      const q0 = sameCoQuoteFor(j);
      const pays = dedupe([...payOf('job', j.id), ...(q0 ? payOf('quote', q0.id) : [])]);
      const payableC = sgrToCents0(j.value);
      docs.push({ co, number: h.invoiceNum, source: 'job', status: 'active', voidRow: false, date: h.invoiceDate, due: h.invoiceDue,
        payableC, origC: payableC, jobNum: j.job_number, quoteNum: j.quote_number_raw ?? legacyOf(j).quoteNum ?? null, replacedBy: null,
        label: 'job-derived (historical job invoice)', pays, settledC: 0, outstandingC: 0 });
    }
    for (const i of s.invoices.filter((x: any) => String(x.company_code) === co)) {
      const lines = s.invLines.get(String(i.id)) || [];
      const origC = linesTotalC(lines);
      const lg = legacyOf(i);
      const isVoid = String(i.status ?? '') === 'void';
      let pays: Pay[] = [];
      if (!isVoid) {
        const j = i.job_id != null ? jobById.get(String(i.job_id)) : null;
        const qid = i.quote_id != null ? String(i.quote_id) : (j && j.quote_id != null ? String(j.quote_id) : null);
        const q0 = qid ? quoteById.get(qid) : null;
        pays = dedupe([...payOf('invoice', i.id), ...(j && String(j.company_code) === co ? payOf('job', j.id) : []),
          ...(q0 && String(q0.company_code) === co ? payOf('quote', q0.id) : [])]);
      }
      const payableC = isVoid ? 0 : ((i.job_id != null && jobById.get(String(i.job_id))) ? sgrToCents0(jobById.get(String(i.job_id)).value) : origC);
      docs.push({ co, number: i.invoice_number, source: 'record', status: String(i.status ?? ''), voidRow: isVoid, date: d10(i.issue_date), due: d10(i.due_date),
        payableC, origC, jobNum: i.job_number_raw ?? null, quoteNum: i.quote_number_raw ?? null, replacedBy: lg.replacedBy ?? null,
        label: isVoid ? `🚫 ${lg.cancelledByAdmin ? 'Cancelled by Admin' : 'Cancelled'}${lg.replacedBy ? ' → ' + lg.replacedBy : ''}` : 'invoice record',
        pays, settledC: 0, outstandingC: 0 });
    }
    for (const d of docs) {
      if (d.voidRow) continue;
      d.settledC = d.pays.reduce((a, p) => a + (p.kind === 'refund' || p.kind === 'payment_credit_out' ? -Math.abs(p.amountC) : p.amountC), 0);
      d.outstandingC = Math.max(0, d.payableC - d.settledC);
    }
    docs.sort((a, b) => U(a.number).localeCompare(U(b.number)) || (a.voidRow ? 1 : 0) - (b.voidRow ? 1 : 0));
    // statement (AccountingPage.buildStatement rules): void invoices never appear
    const st: CoView['statement'] = [];
    for (const d of docs.filter((x) => !x.voidRow)) {
      st.push({ date: d.date || '', type: 'Invoice', ref: d.number, debitC: d.payableC, creditC: 0, moves: d.payableC, note: '' });
      for (const p of d.pays) {
        if (p.kind === 'refund') st.push({ date: p.date || d.date || '', type: 'Refund', ref: d.number, debitC: Math.abs(p.amountC), creditC: 0, moves: Math.abs(p.amountC), note: '' });
        else if (p.kind === 'payment_credit_out') st.push({ date: p.date || d.date || '', type: 'Credit applied', ref: d.number, debitC: Math.abs(p.amountC), creditC: 0, moves: 0, note: 'balance-neutral' });
        else if (p.kind === 'credit_note' || p.kind === 'payment_credit_in') st.push({ date: p.date || d.date || '', type: p.kind === 'payment_credit_in' ? 'Credit applied' : 'Payment (credit)', ref: d.number, debitC: 0, creditC: p.amountC, moves: 0, note: `#${p.id} balance-neutral` });
        else st.push({ date: p.date || d.date || '', type: 'Payment', ref: d.number, debitC: 0, creditC: p.amountC, moves: -p.amountC, note: `#${p.id} ${p.method}` });
      }
    }
    let openCreditC = 0;
    for (const cn of s.creditNotes.filter((c: any) => String(c.company_code ?? '') === co)) {
      const a = sgrToCents0(cn.amount);
      st.push({ date: d10(cn.note_date) || '', type: 'Credit Note', ref: cn.credit_number, debitC: 0, creditC: a, moves: -a, note: '' });
      openCreditC += Math.max(0, a - sgrToCents0(cn.used_amount) - sgrToCents0(cn.refunded_amount));
      for (const f of s.refunds.filter((r: any) => r.source_type === 'credit_note' && String(r.source_credit_note_id) === String(cn.id) && r.status === 'active')) {
        const fa = sgrToCents0(f.amount);
        st.push({ date: d10(f.refund_date) || '', type: 'Refund', ref: cn.credit_number, debitC: fa, creditC: 0, moves: fa, note: '' });
      }
    }
    for (const r of s.receipts.filter((x: any) => String(x.company_code) === co && (x.status == null || x.status === 'active'))) {
      const a = sgrToCents0(r.amount);
      st.push({ date: d10(r.receipt_date) || '', type: 'Payment on account', ref: r.reference, debitC: 0, creditC: a, moves: -a, note: '' });
    }
    st.sort((a, b) => a.date.localeCompare(b.date));
    views[co] = { docs, statement: st, closingC: st.reduce((a, e) => a + e.moves, 0), openCreditC };
  }
  return views;
}

/* ── state detection and the plan ──────────────────────────────────────────── */
type Phase = 'pending' | 'applied';
function detect(s: State): Phase {
  const h = hydratedJobInvoice(s.job);
  const lgc = legacyOf(s.job).invoiceCancellation;
  const voids = s.inv64.filter((r: any) => String(r.status) === 'void' && legacyOf(r).cancelledVia === VIA);
  const v1 = voids.some((r: any) => String(r.company_code) === C.HOLD), v2 = voids.some((r: any) => String(r.company_code) === C.SIG);
  if (U(s.job.invoice_num) === C.INV && s.inv64.length === 0 && !lgc) return 'pending';
  if (!s.job.invoice_num && !h.invoiceNum && lgc && U(lgc.invoiceNumber) === C.INV && v1 && v2 && s.inv64.length === 2) return 'applied';
  throw new Stop(
    `unexpected state — neither "not yet applied" nor "fully applied":\n` +
    `   job ${C.JOB}: invoice_num ${s.job.invoice_num ?? 'NULL'}, hydrated invoiceNum ${h.invoiceNum ?? 'none'}, legacy invoiceCancellation ${lgc ? 'present' : 'absent'}\n` +
    `   rel_invoices ${C.INV}: ${s.inv64.length ? s.inv64.map((r: any) => `company ${r.company_code} id ${r.id} ${r.status} via ${legacyOf(r).cancelledVia ?? '-'}`).join('; ') : 'none'}\n` +
    `   Nothing was written. Send this report for review.`);
}

/* ── IS THE REPLACEMENT ACTIVE? — the app's own rule (2026-12-01, rev 2) ────
 * index.html decides that a job-derived invoice exists from the job's invoice
 * NUMBER, never from invoice_created:
 *   Sales → Invoices (jobInvItems), Accounting → Invoices (getJobInvoices →
 *   allInvoices, which is also the customer statement's source), the
 *   dashboard's revenue/outstanding and Reports (sgrPaymentsReportModel), and
 *   getAllInvoicesUnified all list a job whose invoiceNum is set, unless a
 *   non-void accounting record in the same company already represents it.
 * invoice_created is read by ONE place that shows an invoice: the job's own
 * page, which treats the job as invoiced when
 *   invoiceCreated || (invoiceNum && stage >= 9).
 * backfill.ts sets invoice_created only when the legacy JSON said
 * invoiceCreated === true, so a job invoiced before that flag existed carries
 * its number with invoice_created = false.
 * Payment status comes from the job's chain payments (its own + its company's
 * quote), which read.ts embeds from rel_payments whenever jobs/quotes are cut
 * over. The 'payments' cutover row is not consulted by any read or by the
 * payment routes, so rel_payments IS the live app's payment source. */
interface ReplStatus { hard: string[]; prerequisite: string | null; listed: DocRow[]; jobPanelInvoiced: boolean; stage: number | null }
function replacementStatus(s: State): ReplStatus {
  const r = s.replJob; const h = hydratedJobInvoice(r);
  const hard: string[] = [];
  if (String(r.company_code) !== C.SIG) hard.push(`${C.REPL_JOB} is company ${r.company_code}, expected ${C.SIG}.`);
  if (U(h.invoiceNum) !== C.REPL) hard.push(`${C.REPL_JOB} carries invoice ${h.invoiceNum ?? 'none'}, not ${C.REPL} — there is no active ${C.REPL} to replace ${C.INV}.`);
  for (const x of s.inv65) if (String(x.company_code) === C.SIG && String(x.status) === 'void') hard.push(`${C.REPL} is a cancelled (void) record in company ${C.SIG} (id ${x.id}).`);
  const other = s.invoices.filter((x: any) => String(x.company_code) === C.SIG && String(x.status ?? '') !== 'void' && U(x.invoice_number) !== C.REPL
    && (String(x.job_id ?? '') === String(r.id) || U(x.job_number_raw) === U(r.job_number) || U(x.reference) === U(r.job_number)));
  if (other.length) hard.push(`${C.REPL_JOB} is represented by ${other.map((x: any) => x.invoice_number).join(', ')} (accounting record), so the app hides its job-derived ${C.REPL}.`);
  const listed = model(s)[C.SIG].docs.filter((d) => U(d.number) === C.REPL && !d.voidRow);
  if (!hard.length && listed.length !== 1) hard.push(`${C.REPL} would be listed ${listed.length} time(s) in Signacore, expected exactly once.`);
  const stage = r.stage == null ? null : Number(r.stage);
  const jobPanelInvoiced = !!r.invoice_created || (!!h.invoiceNum && stage !== null && stage >= 9);
  const prerequisite = (!hard.length && !jobPanelInvoiced)
    ? `${C.REPL_JOB}'s own Job page treats it as NOT invoiced (invoice_created false, stage ${stage ?? 'none'} < 9) and offers "Create Invoice". ` +
      `Before cancelling ${C.INV} in favour of ${C.REPL}, restore SNS-00090's invoice flag (keeping ${C.REPL}, its date and payments) — see the evidence above.`
    : null;
  return { hard, prerequisite, listed, jobPanelInvoiced, stage };
}

function checks(s: State, phase: Phase): string[] {
  const p: string[] = [];
  const j = s.job; const h = hydratedJobInvoice(j);
  if (String(j.company_code) !== C.HOLD) p.push(`${C.JOB} is company ${j.company_code}, expected ${C.HOLD} (Holdings).`);
  if (phase === 'pending') {
    if (h.invoiceDate !== C.DATE) p.push(`${C.INV} date is ${h.invoiceDate}, expected ${C.DATE}.`);
    if (sgrToCents0(j.value) !== C.AMOUNT_C) p.push(`${C.JOB} value is ${R(sgrToCents0(j.value))}, expected ${R(C.AMOUNT_C)}.`);
    const lines = jobInvoiceLines(jobForLines(j, s.jobLines));
    if (linesTotalC(lines) !== C.AMOUNT_C) p.push(`the job-derived invoice lines total ${R(linesTotalC(lines))}, not ${R(C.AMOUNT_C)}.`);
    for (const r of s.inv64) p.push(`${C.INV} is already held in company ${r.company_code} (rel_invoices id ${r.id}, ${r.status}).`);
  }
  const jobPays = s.payments.filter((x) => x.ownerType === 'job' && String(x.ownerId) === String(j.id) && x.amountC !== 0);
  if (jobPays.length) p.push(`${C.JOB} has ${jobPays.length} payment(s) of its own (${jobPays.map((x) => '#' + x.id + ' ' + R(x.amountC)).join(', ')}) — cancelling would take money out of the totals. Stop and review.`);
  if (!s.quote) p.push(`${C.QUOTE} not found in company ${C.SIG}.`);
  else if (String(s.quote.converted_job_id ?? '') !== String(j.id)) p.push(`${C.QUOTE} converted_job_id is ${s.quote.converted_job_id ?? 'NULL'}, expected ${j.id}.`);
  if (!s.p397) p.push(`payment #${C.P397_ID} not found.`);
  else if (!(s.p397.owner_type === 'quote' && s.quote && String(s.p397.owner_id) === String(s.quote.id))) p.push(`payment #${C.P397_ID} is on ${s.p397.owner_type} ${s.p397.owner_id}, expected quote ${s.quote ? s.quote.id : '?'} (${C.QUOTE}).`);
  // the replacement — active by the app's own rule (see replacementStatus)
  const rs = replacementStatus(s);
  for (const x of rs.hard) p.push(x);
  if (rs.prerequisite) p.push('PREREQUISITE NOT MET: ' + rs.prerequisite);
  const rivals = s.invoices.filter((x: any) => String(x.company_code) === C.SIG && String(x.status) === 'void' && U(legacyOf(x).replacedBy) === C.REPL && U(x.invoice_number) !== C.INV);
  if (rivals.length) p.push(`${rivals.map((x: any) => x.invoice_number).join(', ')} already name ${C.REPL} as replacement in company ${C.SIG}.`);
  for (const co of [C.HOLD, C.SIG]) {
    const c = s.counters.find((x: any) => String(x.company) === co && x.doc_type === 'invoice');
    if (!c || Number(c.last_number) < 64) p.push(`invoice counter for company ${co} is ${c ? c.last_number : '(none)'} — has not passed 64.`);
  }
  return p;
}

function fingerprints(s: State) {
  const pays = s.payments.map((x) => [x.id, x.ownerType, x.ownerId, x.row.amount, x.row.method, x.date, x.row.entry_kind ?? null, x.row.row_version]);
  const cns = s.creditNotes.map((c: any) => [c.id, c.credit_number, c.company_code, c.amount, c.used_amount, c.refunded_amount ?? null, c.status, c.row_version]);
  const allocs = s.allocations.map((a: any) => [a.id, a.status, a.amount, a.target_owner_type, a.target_owner_id, a.row_version]);
  const recs = s.receipts.map((a: any) => [a.id, a.status, a.amount, a.row_version]);
  const counters = s.counters.map((c: any) => [c.company, c.doc_type, c.last_number]);
  const repl = [s.replJob.id, s.replJob.invoice_num, d10(s.replJob.invoice_date), s.replJob.invoice_created, s.replJob.invoice_status, s.replJob.value, s.replJob.row_version, s.replJob.company_code];
  const quotes = [s.quote && [s.quote.id, s.quote.converted_job_id, s.quote.row_version, s.quote.total], s.replQuote && [s.replQuote.id, s.replQuote.converted_job_id, s.replQuote.row_version]];
  const others = s.invoices.filter((i: any) => U(i.invoice_number) !== C.INV).map((i: any) => [i.id, i.status, i.row_version]);
  const p397 = s.p397 ? [s.p397.id, s.p397.owner_type, s.p397.owner_id, s.p397.amount, s.p397.method, d10(s.p397.payment_date), s.p397.row_version] : null;
  const cn1 = s.creditNotes.find((c: any) => U(c.credit_number) === C.CN);
  return {
    'payments (Diaz, all)': { n: pays.length, total: R(s.payments.reduce((a, x) => a + x.amountC, 0)), h: sha(pays) },
    [`payment #${C.P397_ID}`]: { n: p397 ? 1 : 0, total: p397 ? R(sgrToCents0(s.p397.amount)) : '-', h: sha(p397) },
    'credit notes (Diaz)': { n: cns.length, total: cn1 ? `${C.CN} ${R(sgrToCents0(cn1.amount))} used ${R(sgrToCents0(cn1.used_amount))}` : '-', h: sha(cns) },
    'credit allocations (Diaz)': { n: allocs.length, total: '', h: sha(allocs) },
    'payments on account (Diaz)': { n: recs.length, total: '', h: sha(recs) },
    'document number counters': { n: counters.length, total: s.counters.filter((c: any) => c.doc_type === 'invoice').map((c: any) => `co ${c.company} invoice ${c.last_number}`).join(', '), h: sha(counters) },
    [`${C.REPL_JOB} / ${C.REPL}`]: { n: 1, total: `${s.replJob.invoice_num} ${R(sgrToCents0(s.replJob.value))}`, h: sha(repl) },
    [`${C.QUOTE} / ${C.REPL_QUOTE}`]: { n: 2, total: '', h: sha(quotes) },
    'other Diaz invoice records': { n: others.length, total: '', h: sha(others) },
  } as Record<string, { n: number; total: string; h: string }>;
}

interface Plan { invoices: Array<{ co: string; row: Record<string, any>; lines: InvLine[] }>; jobLegacyAfter: Record<string, any>; movedLegacy: Record<string, any>; jobBefore: Record<string, any>; cancellation: Record<string, any> }
function buildPlan(s: State, opt: { cancelledBy: string; reason: string; at: string }): Plan {
  const j = s.job; const lg = legacyOf(j); const h = hydratedJobInvoice(j);
  const lines = jobInvoiceLines(jobForLines(j, s.jobLines));
  const movedLegacy: Record<string, any> = {};
  for (const k of MOVED_KEYS) if (Object.prototype.hasOwnProperty.call(lg, k)) movedLegacy[k] = lg[k];
  const jobBefore = { invoice_num: j.invoice_num, invoice_date: d10(j.invoice_date), invoice_due: d10(j.invoice_due), invoice_created: j.invoice_created, invoice_status: j.invoice_status ?? null, row_version: j.row_version };
  const common = {
    cancelledBy: opt.cancelledBy, cancelledById: null, reason: opt.reason, via: VIA, cancelledAt: opt.at,
    statusBeforeCancel: j.invoice_status ?? 'pending', originalJobNum: j.job_number, originalQuoteNum: s.quote ? s.quote.quote_number : C.QUOTE,
    originalDetailRetained: true, replacedBy: C.REPL, replacedById: null,
  };
  const extras = {
    jobDerivedInvoice: true, originalAmount: (C.AMOUNT_C / 100).toFixed(2), originalIssueDate: h.invoiceDate, originalDueDate: h.invoiceDue,
    replacementCompany: Number(C.SIG), replacementJobNum: C.REPL_JOB, replacementQuoteNum: C.REPL_QUOTE, replacementSource: 'job-derived',
  };
  const header = (co: string) => ({
    invoice_number: C.INV, company_code: co, customer_id: j.customer_id ?? null, customer_ref: s.customerRef,
    contact_name: s.customerName || null, contact_email: j.email ?? lg.email ?? null, contact_address: j.address ?? lg.address ?? null,
    reference: `${C.JOB} — cancelled, replaced by ${C.REPL}`, job_id: null, job_number_raw: j.job_number, quote_id: null,
    quote_number_raw: s.quote ? s.quote.quote_number : C.QUOTE, status: 'void', issue_date: h.invoiceDate, due_date: h.invoiceDue,
  });
  const m1 = Object.assign(buildInvoiceCancellationMarker({ ...common, originalJobId: Number(j.id), originalQuoteId: null }), extras, {
    issuedBy: Number(C.HOLD), companionHistoryCompany: Number(C.SIG),
    note: `${C.INV} was raised on Holdings job ${C.JOB} (from Signacore quote ${C.QUOTE}). The same work was re-invoiced as ${C.REPL} on Signacore job ${C.REPL_JOB}. Kept on record as cancelled; it is not money.`,
  });
  const m2 = Object.assign(buildInvoiceCancellationMarker({ ...common, originalJobId: null, originalQuoteId: s.quote ? Number(s.quote.id) : null }), extras, {
    historyCopy: true, issuedBy: Number(C.HOLD),
    note: `Signacore's history record of ${C.INV} (Holdings job ${C.JOB}, from Signacore quote ${C.QUOTE}), replaced by Signacore ${C.REPL}. Void: never billable, counted nowhere.`,
  });
  const cancellation = {
    invoiceNumber: C.INV, cancelledByAdmin: true, cancelledAt: opt.at, cancelledBy: opt.cancelledBy, reason: opt.reason, via: VIA,
    replacedBy: C.REPL, replacementCompany: Number(C.SIG), replacementJobNum: C.REPL_JOB,
    amount: (C.AMOUNT_C / 100).toFixed(2), before: { columns: jobBefore, legacy: movedLegacy },
  };
  const jobLegacyAfter: Record<string, any> = { ...lg };
  for (const k of Object.keys(movedLegacy)) delete jobLegacyAfter[k];
  jobLegacyAfter.invoiceCancellation = cancellation;
  return { invoices: [{ co: C.HOLD, row: { ...header(C.HOLD), legacy_data: m1 }, lines }, { co: C.SIG, row: { ...header(C.SIG), legacy_data: m2 }, lines }], jobLegacyAfter, movedLegacy, jobBefore, cancellation };
}

/** The state as it will be after the plan — in memory only (the dry run never writes). */
function project(s: State, plan: Plan): State {
  const job = { ...s.job, invoice_num: null, invoice_date: null, invoice_due: null, invoice_created: false, invoice_status: null, row_version: Number(s.job.row_version) + 1, legacy_data: plan.jobLegacyAfter };
  const newInv = plan.invoices.map((x, k) => ({ id: -(k + 1), source_id: 'new', ...x.row }));
  const invLines = new Map(s.invLines);
  newInv.forEach((r, k) => invLines.set(String(r.id), plan.invoices[k].lines.map((l, i) => ({ invoice_id: r.id, line_index: i, description: l.description, qty: l.qty, unit_amount: l.unitAmount, tax_type: l.taxType }))));
  return { ...s, job, jobs: s.jobs.map((x: any) => (String(x.id) === String(s.job.id) ? job : x)), invoices: [...s.invoices, ...newInv], inv64: newInv, invLines };
}

/* ── printing ─────────────────────────────────────────────────────────────── */
function docLine(d: DocRow): string {
  if (d.voidRow) return `${d.number.padEnd(10)} ${d.label}   ${d.date ?? '-'}   original ${R(d.origC)} (struck through)   counted R0.00   [job ${d.jobNum ?? '-'} / quote ${d.quoteNum ?? '-'}]`;
  return `${d.number.padEnd(10)} ${d.label}   ${d.date ?? '-'}   ${R(d.payableC)}   settled ${R(d.settledC)}   outstanding ${R(d.outstandingC)}   [job ${d.jobNum ?? '-'} / quote ${d.quoteNum ?? '-'}]`;
}
function revenueByMonth(v: CoView): Map<string, number> {
  const m = new Map<string, number>();
  for (const d of v.docs) if (!d.voidRow && d.status !== 'draft') { const k = (d.date || 'undated').slice(0, 7); m.set(k, (m.get(k) || 0) + d.payableC); }
  return m;
}
function printViews(title: string, before: Record<string, CoView>, after: Record<string, CoView> | null, s: State, sAfter: State | null) {
  log(title);
  for (const co of [C.HOLD, C.SIG]) {
    const b = before[co], a = after ? after[co] : null;
    log('');
    log(`  ┌─ ${CO_NAME[co]} ─────────────────────────────────────────────`);
    const pick = (v: CoView) => v.docs.filter((d) => U(d.number) === C.INV || U(d.number) === C.REPL);
    log(`  │ Sales → Invoices and Accounting → Invoices (${C.INV} / ${C.REPL}):`);
    log(`  │   ${a ? 'BEFORE' : 'NOW'}: ${pick(b).length ? '' : '(neither listed in this company)'}`);
    for (const d of pick(b)) log(`  │     ${docLine(d)}`);
    if (a) {
      log(`  │   AFTER:  ${pick(a).length ? '' : '(neither listed in this company)'}`);
      for (const d of pick(a)) log(`  │     ${docLine(d)}`);
    }
    if (co === C.HOLD) {
      const hb = hydratedJobInvoice(s.job);
      log(`  │ Jobs → ${C.JOB} (Documents panel):`);
      const lgc = legacyOf(s.job).invoiceCancellation;
      log(`  │   ${sAfter ? 'BEFORE' : 'NOW'}: ${hb.invoiceNum ? `Invoice ${hb.invoiceNum} · ${hb.invoiceDate} · 🕐 Pending · Print / Email Invoice buttons`
        : lgc ? `no active invoice; "🚫 Invoice ${lgc.invoiceNumber} — Cancelled by Admin → replaced by ${lgc.replacedBy}" (with the index.html update)` : 'no invoice on the job'}`);
      if (sAfter) {
        const ha = hydratedJobInvoice(sAfter.job);
        log(`  │   AFTER:  ${ha.invoiceNum ? `Invoice ${ha.invoiceNum} (STILL ACTIVE — the repair did not take)` : `"🚫 Invoice ${C.INV} — Cancelled by Admin → replaced by ${C.REPL}. This job is not billable again." + View Cancelled Invoice`}`);
        log(`  │           (the banner and keeping ${C.JOB} off the "ready to invoice" list come from the index.html update;`);
        log(`  │            the server refusing any new invoice for ${C.JOB} / ${C.QUOTE} — Create Invoice, auto-invoice,`);
        log(`  │            quote invoicing and the integration API — comes from the services.ts update. Deploy both first.)`);
        log(`  │           job status / stage unchanged: ${sAfter.job.status ?? '-'} / ${sAfter.job.stage ?? '-'}`);
      }
    }
    const rb = revenueByMonth(b), ra = a ? revenueByMonth(a) : null;
    const months = Array.from(new Set([...rb.keys(), ...(ra ? ra.keys() : [])])).sort();
    log(`  │ Diaz revenue by issue month (incl. VAT; void and draft excluded):`);
    for (const k of months) {
      const x = rb.get(k) || 0, y = ra ? (ra.get(k) || 0) : x;
      log(`  │   ${k}  ${R(x).padStart(12)}${ra ? `  →  ${R(y).padStart(12)}${x !== y ? `   (${R(y - x)})` : ''}` : ''}`);
    }
    if (!months.length) log('  │   (none)');
    const ob = b.docs.reduce((t, d) => t + (d.voidRow ? 0 : d.outstandingC), 0), oa = a ? a.docs.reduce((t, d) => t + (d.voidRow ? 0 : d.outstandingC), 0) : ob;
    log(`  │ Diaz outstanding (invoices, statement basis): ${R(ob)}${a ? `  →  ${R(oa)}${ob !== oa ? `   (${R(oa - ob)})` : '   (unchanged)'}` : ''};  open credit-note balance ${R(b.openCreditC)}${a && a.openCreditC !== b.openCreditC ? ' → ' + R(a.openCreditC) : ''}`);
    log(`  │ Diaz customer statement (Accounting → Statements, all transactions):`);
    const rows = (v: CoView) => v.statement.map((e) => `${e.date}  ${e.type.padEnd(18)} ${String(e.ref ?? '').padEnd(10)} ${e.debitC ? 'Dr ' + R(e.debitC) : 'Cr ' + R(e.creditC)}${e.note ? '  (' + e.note + ')' : ''}`);
    const rb2 = rows(b), ra2 = a ? rows(a) : null;
    if (!a) { for (const t of rb2) log(`  │   ${t}`); }
    else {
      const setA = new Map<string, number>(); for (const t of ra2!) setA.set(t, (setA.get(t) || 0) + 1);
      const setB = new Map<string, number>(); for (const t of rb2) setB.set(t, (setB.get(t) || 0) + 1);
      for (const t of rb2) { const keep = (setA.get(t) || 0) > 0; if (keep) setA.set(t, setA.get(t)! - 1); log(`  │   ${keep ? '  ' : '− '}${t}${keep ? '' : '   ← REMOVED'}`); }
      for (const t of ra2!) { if ((setB.get(t) || 0) > 0) { setB.set(t, setB.get(t)! - 1); continue; } log(`  │   + ${t}   ← ADDED`); }
    }
    log(`  │   closing balance ${R(b.closingC)}${a ? `  →  ${R(a.closingC)}${a.closingC !== b.closingC ? `   (${R(a.closingC - b.closingC)})` : '   (unchanged)'}` : ''}`);
    log('  └──────────────────────────────────────────────────────────────');
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (flag: string): string => { const a = argv.find((x) => x.startsWith(flag + '=')); return a ? a.slice(flag.length + 1).replace(/^["']|["']$/g, '').trim() : ''; };
  const APPLY = argv.includes('--apply');
  const confirm = arg('--confirm');
  const cancelledBy = arg('--cancelled-by') || 'Admin (recorded by repair script)';
  const reason = arg('--reason') || `Replaced by ${C.REPL}: the same work (${C.QUOTE} → ${C.JOB}) was re-invoiced on ${C.REPL_QUOTE} → ${C.REPL_JOB}.`;
  const ct = arg('--connect-timeout');
  const timeoutMs = (/^\d+$/.test(ct) && +ct >= 5 && +ct <= 300 ? +ct : 30) * 1000;
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set. Refusing to run.\n\nPowerShell:\n  $env:DATABASE_URL = "<connection string>"'); process.exitCode = 1; return; }

  let client: Client | null = null; let inTx = false;
  try {
    client = await connectWithRetry(timeoutMs, 3);
    log('==============================================================');
    log(` SIGNACORE — CANCEL ${C.INV} → REPLACED BY ${C.REPL}   ${APPLY ? '(APPLY)' : '(DRY RUN — nothing is written)'}`);
    log('==============================================================');
    await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY'); inTx = true;
    const who = (await client.query(`SELECT current_database() AS db, now() AS at, current_setting('transaction_read_only') AS ro`)).rows[0];
    log(`database ${who.db}   at ${new Date(who.at).toISOString()}   transaction_read_only=${who.ro}`);
    if (APPLY) await client.query(`SELECT id FROM rel_jobs WHERE UPPER(BTRIM(job_number)) = ANY($1::text[]) ORDER BY id FOR UPDATE`, [[C.JOB, C.REPL_JOB]]);

    const s = await loadState(client);
    const phase = detect(s);
    log('');
    log('0. CUTOVER (relational_cutover rows; the RELATIONAL_AUTHORITY_ENABLED env var is not visible from here)');
    const cut = (k: string) => { const r = s.cutover.find((x: any) => x.section === k); return r ? (r.enabled ? 'enabled' : 'DISABLED') : '(no row)'; };
    log(`   jobs ${cut('jobs')}   accInvoices ${cut('accInvoices')}   payments ${cut('payments')}   creditNotes ${cut('creditNotes')}`);
    if (cut('jobs') !== 'enabled' || cut('accInvoices') !== 'enabled') log(`   ⚠ jobs/accInvoices not cut over here: the dashboard would read the frozen platform_state copy, which this script does not change.`);

    log('');
    log('1. THE RECORDS');
    const j = s.job, h = hydratedJobInvoice(j);
    log(`   job ${j.job_number}  id ${j.id}  company ${j.company_code}  "${s.customerName}" (customer ${s.customerRef ?? '-'})  value ${R(sgrToCents0(j.value))}  status ${j.status ?? '-'} stage ${j.stage ?? '-'}  row_version ${j.row_version}`);
    log(`       invoice columns: invoice_num ${j.invoice_num ?? 'NULL'}  date ${d10(j.invoice_date) ?? 'NULL'}  due ${d10(j.invoice_due) ?? 'NULL'}  created ${j.invoice_created}  status ${j.invoice_status ?? 'NULL'}`);
    log(`       legacy_data invoice keys: ${MOVED_KEYS.filter((k) => k in legacyOf(j)).map((k) => `${k}=${JSON.stringify(legacyOf(j)[k])}`).join('  ') || 'none'}${legacyOf(j).invoiceCancellation ? '   invoiceCancellation present' : ''}`);
    log(`       as the dashboard reads it (read.ts): invoiceNum ${h.invoiceNum ?? 'none'}  invoiceDate ${h.invoiceDate ?? 'none'}`);
    log(`   quote ${s.quote ? `${s.quote.quote_number} id ${s.quote.id} company ${s.quote.company_code} converted_job_id ${s.quote.converted_job_id ?? '-'}` : `${C.QUOTE} (company ${C.SIG}) NOT FOUND`}`);
    log(`   payment #${C.P397_ID}: ${s.p397 ? `${s.p397.owner_type} ${s.p397.owner_id}  ${R(sgrToCents0(s.p397.amount))}  ${d10(s.p397.payment_date)}  "${s.p397.method}"  legacy id ${legacyOf(s.p397).id ?? '-'}` : 'NOT FOUND'}`);
    const r = s.replJob, hr = hydratedJobInvoice(r);
    log(`   replacement: job ${r.job_number} id ${r.id} company ${r.company_code}  invoice ${hr.invoiceNum ?? 'none'} ${hr.invoiceDate ?? ''}  created ${r.invoice_created}  value ${R(sgrToCents0(r.value))}  quote ${s.replQuote ? s.replQuote.quote_number + ' id ' + s.replQuote.id : '-'}`);
    log('');
    log(`1b. IS ${C.REPL} ACTIVE? — the live app's rule (lists use the invoice number; only the Job page reads invoice_created)`);
    {
      const lg = legacyOf(r);
      const rs = replacementStatus(s);
      log(`   ${C.REPL_JOB}: invoice_num ${r.invoice_num ?? 'NULL'}  invoice_date ${d10(r.invoice_date) ?? 'NULL'}  invoice_created ${r.invoice_created}  invoice_status ${r.invoice_status ?? 'NULL'}  status ${r.status ?? '-'}  stage ${r.stage ?? '-'}`);
      log(`       legacy_data: ${['invoiceNum', 'invoiceDate', 'invoiceDue', 'invoiceCreated', 'invoiceStatus', 'paid', 'paidDate', 'stage'].filter((k) => k in lg).map((k) => `${k}=${JSON.stringify(lg[k])}`).join('  ') || 'no invoice keys'}`);
      const ev = s.replEvidence;
      log(`       platform_state frozen copy: ${ev.frozen ? `invoiceNum ${ev.frozen.invoiceNum ?? '-'}  invoiceCreated ${JSON.stringify(ev.frozen.invoiceCreated ?? null)}  stage ${ev.frozen.stage ?? '-'}` : 'not found'}`);
      if (ev.backups === null) log('       platform_state_backups: could not be read');
      else if (!ev.backups.length) log('       platform_state_backups: SNS-00090 not present in any retained backup');
      else for (const b of ev.backups) log(`       backups ${b.first.slice(0, 10)} → ${b.last.slice(0, 10)} (${b.n}): invoiceNum ${b.invoiceNum ?? '-'}  invoiceCreated ${b.invoiceCreated ?? '(absent)'}  stage ${b.stage ?? '-'}`);
      for (const d of rs.listed) {
        log(`   listed in Sales / Accounting / statement / dashboard (Signacore): ${d.number} ${d.date ?? '-'}  ${R(d.payableC)}  settled ${R(d.settledC)}  outstanding ${R(d.outstandingC)}  → ${d.outstandingC === 0 && d.payableC > 0 ? 'PAID' : d.settledC > 0 ? 'PARTIAL' : 'UNPAID'}`);
        for (const p of d.pays) log(`       #${p.id} ${p.ownerType} ${p.ownerId}  ${R(p.amountC)}  ${p.date ?? '-'}  "${p.method}"  (${p.kind === 'receipt' ? 'receipt' : 'credit'})`);
      }
      log(`   times listed in Signacore: ${rs.listed.length}   payment source: rel_payments embedded by read.ts (the 'payments' cutover row is not read by the app)`);
      log(`   Job page of ${C.REPL_JOB}: ${rs.jobPanelInvoiced ? `shows invoice ${C.REPL} (${r.invoice_created ? 'invoice_created' : `invoice number + stage ${rs.stage} ≥ 9`})` : `would offer "Create Invoice" (invoice_created false, stage ${rs.stage ?? 'none'})`}`);
      log(`   → ${rs.hard.length ? '✗ NOT ACTIVE: ' + rs.hard.join(' ') : rs.prerequisite ? '⚠ listed and counted, but the Job page prerequisite is not met' : `✓ active, counted once${r.invoice_created ? '' : ' (invoice_created false is the backfilled legacy flag; the app does not use it to list, count or settle the invoice)'}`}`);
    }
    log('');
    log(`   rel_invoices ${C.INV}: ${s.inv64.length ? s.inv64.map((x: any) => `company ${x.company_code} id ${x.id} ${x.status}`).join('; ') : 'none (job-derived only)'};  ${C.REPL}: ${s.inv65.length ? s.inv65.map((x: any) => `company ${x.company_code} id ${x.id} ${x.status}`).join('; ') : 'none (job-derived only)'}`);
    const fmtL = (ls: any[]) => ls.map((l: any) => `"${String(l.description ?? '').slice(0, 70)}" ${R(sgrToCents0(l.subtotal))}`).join(' | ') || '(no lines)';
    log(`   same work? ${C.JOB}: ${fmtL(s.jobLines)}`);
    log(`              ${C.REPL_JOB}: ${fmtL(s.replJobLines)}`);
    const same = s.jobLines.length > 0 && s.jobLines.length === s.replJobLines.length && s.jobLines.every((l: any, i: number) => U(l.description) === U(s.replJobLines[i].description) && sgrToCents0(l.subtotal) === sgrToCents0(s.replJobLines[i].subtotal));
    log(`              → ${same ? 'identical lines (consistent with a re-issue)' : '⚠ lines DIFFER — confirm the replacement before applying'}`);
    log(`   ${s.frozenJob ? `platform_state frozen copy of ${C.JOB}: invoiceNum ${s.frozenJob.invoiceNum ?? '-'} (not served while jobs is cut over; not changed)` : `platform_state frozen copy of ${C.JOB}: not found`}`);
    log(`   state: ${phase === 'pending' ? 'NOT YET APPLIED' : 'ALREADY APPLIED by this script'}`);

    log('');
    log('2. CHECKS');
    const problems = checks(s, phase);
    if (problems.length) { for (const p of problems) log('   ✗ ' + p); throw new Stop(`${problems.length} check(s) failed — see above.`); }
    log('   ✓ all checks passed (companies, links, date, amount, no job payments, #397 in place, INV-00065 active, number free, counters past 64)');

    const fpBefore = fingerprints(s);
    if (phase === 'applied') {
      log('');
      printViews('3. WHAT EACH COMPANY SEES NOW (already applied)', model(s), null, s, null);
      const v = s.inv64.map((x: any) => `company ${x.company_code} id ${x.id} cancelled ${legacyOf(x).cancelledAt}`).join('; ');
      log('');
      log(`ALREADY APPLIED — ${v}. Nothing to do; nothing was written.`);
      return;
    }

    const at = new Date().toISOString();
    const plan = buildPlan(s, { cancelledBy, reason, at });
    const sAfter = project(s, plan);
    const vBefore = model(s), vAfter = model(sAfter);

    log('');
    log('3. EXACT CHANGES' + (APPLY ? '' : ' (planned — not written)'));
    log(`   A. rel_jobs id ${j.id} (${C.JOB}), guarded by row_version ${j.row_version} and invoice_num ${C.INV}:`);
    log(`      invoice_num ${j.invoice_num} → NULL;  invoice_date ${d10(j.invoice_date)} → NULL;  invoice_due ${d10(j.invoice_due) ?? 'NULL'} → NULL;  invoice_created ${j.invoice_created} → false;  invoice_status ${j.invoice_status ?? 'NULL'} → NULL`);
    log(`      legacy_data: keys ${Object.keys(plan.movedLegacy).join(', ') || '(none)'} MOVED into legacy_data.invoiceCancellation.before (kept, not deleted)`);
    log(`      legacy_data.invoiceCancellation = ${JSON.stringify(plan.cancellation)}`);
    log(`      unchanged: number, company, customer, value, lines, status, stage, quote link, payments`);
    for (const [k, x] of plan.invoices.entries()) {
      log(`   ${k === 0 ? 'B' : 'C'}. INSERT rel_invoices — ${CO_NAME[x.co]}`);
      log(`      ${x.row.invoice_number}  status void  issue ${x.row.issue_date}  due ${x.row.due_date ?? 'NULL'}  contact "${x.row.contact_name}"  customer_ref ${x.row.customer_ref ?? 'NULL'}  customer_id ${x.row.customer_id ?? 'NULL'}`);
      log(`      job_id NULL / quote_id NULL; text: job ${x.row.job_number_raw}, quote ${x.row.quote_number_raw}; reference "${x.row.reference}"`);
      for (const l of x.lines) log(`      line: ${l.qty} × ${l.unitAmount.toFixed(2)}  ${l.taxType}  acc ${l.accountCode}  "${l.description}"`);
      log(`      lines total ${R(linesTotalC(x.lines))} incl. VAT (shown struck through; counted R0.00)`);
      log(`      legacy_data ${JSON.stringify(x.row.legacy_data)}`);
    }
    log(`   D. platform_state_backups: one row, reason "before-cancel-inv-00064" (before-images + fingerprints) — written first`);
    log(`   NOT written: rel_quotes, rel_payments (#${C.P397_ID} included), rel_credit_notes (${C.CN}), rel_credit_allocations, rel_account_receipts, ${C.REPL_JOB}/${C.REPL}, document_number_counters, platform_state`);

    log('');
    printViews('4. WHAT EACH COMPANY WILL SEE (BEFORE → AFTER)', vBefore, vAfter, s, sAfter);

    log('');
    log('5. VERIFICATION OF THE RESULT');
    const verify = (sv: State, vv: Record<string, CoView>): string[] => {
      const bad: string[] = [];
      const hj = hydratedJobInvoice(sv.job);
      if (hj.invoiceNum) bad.push(`${C.JOB} still reads as invoice ${hj.invoiceNum}.`);
      for (const co of [C.HOLD, C.SIG]) {
        const act = vv[co].docs.filter((d) => U(d.number) === C.INV && !d.voidRow);
        if (act.length) bad.push(`${C.INV} still active in company ${co}.`);
        const vd = vv[co].docs.filter((d) => U(d.number) === C.INV && d.voidRow);
        if (vd.length !== 1) bad.push(`company ${co} shows ${vd.length} cancelled ${C.INV} record(s), expected 1.`);
        else if (U(vd[0].replacedBy) !== C.REPL || vd[0].origC !== C.AMOUNT_C || vd[0].date !== C.DATE) bad.push(`company ${co} cancelled record: replacedBy ${vd[0].replacedBy}, original ${R(vd[0].origC)}, date ${vd[0].date}.`);
        if (vv[co].statement.some((e) => U(e.ref) === C.INV)) bad.push(`${C.INV} still on the company ${co} statement.`);
        if (Array.from(revenueByMonth({ ...vv[co], docs: vv[co].docs.filter((d) => U(d.number) === C.INV) }).values()).some((x) => x !== 0)) bad.push(`${C.INV} still in company ${co} revenue.`);
      }
      const r65 = vv[C.SIG].docs.filter((d) => U(d.number) === C.REPL && !d.voidRow);
      if (r65.length !== 1) bad.push(`${C.REPL} is listed ${r65.length} time(s) as active in company ${C.SIG}, expected 1.`);
      const r65b = vBefore[C.SIG].docs.find((d) => U(d.number) === C.REPL && !d.voidRow);
      if (r65.length === 1 && r65b && (r65[0].payableC !== r65b.payableC || r65[0].outstandingC !== r65b.outstandingC)) bad.push(`${C.REPL} figures changed.`);
      if (vv[C.SIG].closingC !== vBefore[C.SIG].closingC) bad.push(`the Signacore Diaz statement closing balance changed.`);
      if (vv[C.HOLD].closingC !== vBefore[C.HOLD].closingC - C.AMOUNT_C) bad.push(`the Holdings Diaz statement did not fall by exactly ${R(C.AMOUNT_C)}.`);
      return bad;
    };
    const vbad = verify(sAfter, vAfter);
    log(`   ${C.REPL} remains active in Signacore, figures unchanged; ${C.INV} excluded from revenue, outstanding and statements in both companies: ${vbad.length ? '✗' : '✓'}`);
    for (const b of vbad) log('     ✗ ' + b);
    log('   must-not-change fingerprints (before):');
    for (const [k, x] of Object.entries(fpBefore)) log(`     ${k.padEnd(30)} ${String(x.n).padStart(3)} row(s)  ${x.total}  [${x.h}]`);
    if (vbad.length) throw new Stop('the planned result fails verification — nothing written.');

    if (!APPLY) {
      log('');
      log('DRY RUN COMPLETE — nothing was written (READ ONLY transaction). To apply, the same command plus:');
      log(`   -- --apply --confirm="${CONFIRM}"`);
      return;
    }
    if (confirm !== CONFIRM) throw new Stop(`--confirm must be exactly "${CONFIRM}".`);

    // ── APPLY (same transaction; rows locked above) ──────────────────────────
    const backup = { case: `cancel ${C.INV}, replaced by ${C.REPL}`, at, job: s.job, jobLines: s.jobLines, quote: s.quote, replacementJob: s.replJob, p397: s.p397, creditNotes: s.creditNotes, counters: s.counters, plan, fingerprints: fpBefore };
    const ser = JSON.stringify(backup);
    const b = (await client.query(
      `INSERT INTO platform_state_backups (data, reason, data_size_bytes, source, record_counts) VALUES ($1::jsonb, $2, $3, $4, $5::jsonb) RETURNING id`,
      [ser, 'before-cancel-inv-00064', Buffer.byteLength(ser, 'utf8'), `${VIA} (manual run)`, JSON.stringify({ jobs: 1, invoices: 2 })]
    )).rows[0];
    log('');
    log(`BACKUP   platform_state_backups id ${b.id}`);
    const ids: Record<string, number> = {};
    for (const x of plan.invoices) {
      const w = x.row;
      const ins = (await client.query(
        `WITH new_id AS (SELECT nextval('rel_invoices_id_seq') AS id)
         INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, customer_ref, contact_name, contact_email, contact_address,
                                   reference, job_id, job_number_raw, quote_id, quote_number_raw, status, issue_date, due_date, legacy_data)
         SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, NULL, $10, 'void', $11::date, $12::date, $13::jsonb FROM new_id
         RETURNING id`,
        [w.invoice_number, w.company_code, w.customer_id, w.customer_ref, w.contact_name, w.contact_email, w.contact_address,
         w.reference, w.job_number_raw, w.quote_number_raw, w.issue_date, w.due_date, JSON.stringify(w.legacy_data)]
      )).rows[0];
      ids[x.co] = Number(ins.id);
      for (let i = 0; i < x.lines.length; i++) {
        const l = x.lines[i];
        await client.query(
          `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data) VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb)`,
          [ins.id, i, l.description, l.qty, l.unitAmount, l.accountCode, l.taxType]
        );
      }
      log(`INSERTED rel_invoices id ${ins.id}  ${C.INV}  company ${x.co}  void, ${x.lines.length} line(s)`);
    }
    const cancellation = { ...plan.cancellation, voidRecordIds: { [C.HOLD]: ids[C.HOLD], [C.SIG]: ids[C.SIG] }, backupId: Number(b.id) };
    const upd = await client.query(
      `UPDATE rel_jobs
          SET invoice_num = NULL, invoice_date = NULL, invoice_due = NULL, invoice_created = false, invoice_status = NULL,
              legacy_data = (COALESCE(legacy_data, '{}'::jsonb) - $3::text[]) || jsonb_build_object('invoiceCancellation', $4::jsonb),
              row_version = row_version + 1, updated_at = NOW()
        WHERE id = $1 AND row_version = $2 AND UPPER(BTRIM(invoice_num)) = $5
        RETURNING row_version`,
      [j.id, j.row_version, MOVED_KEYS, JSON.stringify(cancellation), C.INV]
    );
    if (upd.rowCount !== 1) throw new Error(`${C.JOB} changed while running (row_version/invoice_num guard) — rolled back.`);
    log(`UPDATED  rel_jobs id ${j.id} (${C.JOB})  row_version ${j.row_version} → ${upd.rows[0].row_version}`);

    // verify inside the transaction, from the database
    const s2 = await loadState(client);
    if (detect(s2) !== 'applied') throw new Error('post-write state is not "applied" — rolled back.');
    const v2 = model(s2);
    const bad2 = verify(s2, v2);
    const fpAfter = fingerprints(s2);
    for (const k of Object.keys(fpBefore)) {
      if (k === 'other Diaz invoice records') continue; // the two new void rows are not "other" rows; compared below
      if (fpBefore[k].h !== fpAfter[k].h) bad2.push(`${k} changed (${fpBefore[k].h} → ${fpAfter[k].h}).`);
    }
    const othersAfter = s2.invoices.filter((i: any) => U(i.invoice_number) !== C.INV).map((i: any) => [i.id, i.status, i.row_version]);
    if (sha(othersAfter) !== fpBefore['other Diaz invoice records'].h) bad2.push('another Diaz invoice record changed.');
    if (bad2.length) throw new Error('post-write verification failed:\n   - ' + bad2.join('\n   - '));
    await client.query('COMMIT'); inTx = false;
    log('VERIFIED inside the transaction (state, per-company views, fingerprints) and COMMITTED.');
    log('');
    printViews('6. WHAT EACH COMPANY SEES NOW', v2, null, s2, null);
    log('');
    log(`DONE. Refresh the dashboard. ${C.INV} shows as "🚫 Cancelled by Admin → ${C.REPL}" in Holdings and Signacore, and counts for nothing.`);
  } catch (err: any) {
    log('');
    if (err instanceof Stop) { log('STOPPED — nothing was written.'); log('   ' + err.message); }
    else { log('FAILED — rolled back, nothing was written: ' + (err && err.message ? err.message : err)); }
    process.exitCode = 1;
  } finally {
    if (inTx && client) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
    const f = path.resolve(process.cwd(), `cancel-invoice-64-${APPLY ? 'apply' : 'dry-run'}-report.txt`);
    try { fs.writeFileSync(f, out.join('\n') + '\n', 'utf8'); console.log('\nReport saved to: ' + f + '  (customer data — keep local, do not commit)'); } catch { /* ignore */ }
    if (client) await client.end().catch(() => undefined);
  }
}

main();
