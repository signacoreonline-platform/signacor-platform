/**
 * invoice-reinvoice-guard.stress.ts — 2026-12-01
 *
 * A job or quote whose invoice was CANCELLED AND REPLACED on another document
 * cannot be invoiced again; a cancellation WITHOUT a replacement still re-opens
 * it for the normal workflow. Exercised through the real entry points, not the
 * service functions:
 *   dashboard  POST /api/relational/jobs/:id/create-invoice    (Create Invoice)
 *              POST /api/relational/jobs/:id/ensure-invoice    (Completed → auto-invoice)
 *              POST /api/relational/quotes/:id/create-invoice  (Create Invoice from Quote)
 *              POST /api/relational/quotes/:id/finalize-proforma
 *              POST /api/relational/invoices/:id/cancel        (Cancel invoice)
 *   Sally /    POST /api/v1/integration/write/jobs/:id/invoice (ensureInvoiceForJob)
 *   integration
 *   repair     src/scripts/cancel-invoice-64.ts --apply (run as a child process)
 *
 * A blocked attempt must leave every job, quote, invoice record, invoice line,
 * payment, credit note, the invoice id sequence and the document counters
 * byte-for-byte unchanged.
 *
 * DISPOSABLE DATABASE ONLY (name must end in _test; migrations applied first):
 *   DATABASE_URL=postgres://.../signacore_reinvoice_test npx ts-node --transpile-only test/invoice-reinvoice-guard.stress.ts
 * All data and secrets below are invented (the Diaz rows copy the live SHAPE only).
 */
process.env.TZ = 'UTC';
process.env.RELATIONAL_AUTHORITY_ENABLED = 'true';
process.env.INTEGRATION_API_ENABLED = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'reinvoice-guard-test-secret';

import express from 'express';
import jwt from 'jsonwebtoken';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import type { AddressInfo } from 'net';
import pool from '../src/db/pool';
import relationalRouter from '../src/relational/api';
import integrationRouter from '../src/integration/router';
import { hashSecret } from '../src/integration/keys';
import { OWNER_WRITE_SCOPES } from '../src/integration/scopes';

let failures = 0, passed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failures++; console.log(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 900) : ''}`); }
}
const section = (t: string) => console.log('\n' + t);

const WRITER = 'test-secret-writer-reinvoice-0123456789abcdefghijklmnop';
const ADMIN = jwt.sign({ id: 1, email: 'admin@test.invalid', role: 'admin', name: 'Test Admin' }, process.env.JWT_SECRET as string);
let base = '';

async function dash(method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}/api/relational${p}`, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json, text };
}
let keyN = 0;
async function sally(jobId: number) {
  const v = (await pool.query('SELECT row_version FROM rel_jobs WHERE id = $1', [jobId])).rows[0].row_version;
  const res = await fetch(`${base}/api/v1/integration/write/jobs/${jobId}/invoice`, {
    method: 'POST',
    headers: { 'X-Integration-Client': 'owner-writer-test', Authorization: `Bearer ${WRITER}`, 'Content-Type': 'application/json',
      'X-Confirmed-By': 'Owner <owner@test.invalid> · approval #' + (++keyN), 'Idempotency-Key': 'reinvoice-' + keyN },
    body: JSON.stringify({ expectedVersion: Number(v) }),
  });
  const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json, text };
}
async function snapshot(): Promise<string> {
  const q = async (s: string) => (await pool.query(s)).rows;
  return JSON.stringify({
    jobs: await q('SELECT * FROM rel_jobs ORDER BY id'), jobLines: await q('SELECT * FROM rel_job_line_items ORDER BY id'),
    quotes: await q('SELECT * FROM rel_quotes ORDER BY id'), invoices: await q('SELECT * FROM rel_invoices ORDER BY id'),
    invoiceLines: await q('SELECT * FROM rel_invoice_line_items ORDER BY id'), payments: await q('SELECT * FROM rel_payments ORDER BY id'),
    creditNotes: await q('SELECT * FROM rel_credit_notes ORDER BY id'),
    counters: await q('SELECT company, doc_type, last_number FROM document_number_counters ORDER BY company, doc_type'),
    invoiceSeq: await q('SELECT last_value, is_called FROM rel_invoices_id_seq'),
  });
}
const counter = async (co: string) => Number((await pool.query(`SELECT last_number FROM document_number_counters WHERE company = $1 AND doc_type = 'invoice'`, [co])).rows[0].last_number);
const inv = async (id: number) => (await pool.query('SELECT * FROM rel_invoices WHERE id = $1', [id])).rows[0];
const jobRow = async (id: number) => (await pool.query('SELECT * FROM rel_jobs WHERE id = $1', [id])).rows[0];

function runDiagnose(): { status: number | null; out: string } {
  const backend = path.resolve(__dirname, '..');
  const run = spawnSync(process.execPath, ['-r', path.join(backend, 'node_modules/ts-node/register/transpile-only'),
    path.join(backend, 'src/scripts/diagnose-reinvoice-guard.ts'), '--connect-timeout=10'],
    { cwd: os.tmpdir(), env: { ...process.env, TS_NODE_PROJECT: path.join(backend, 'tsconfig.json') }, encoding: 'utf8' });
  return { status: run.status, out: (run.stdout || '') + (run.stderr || '') };
}
const summaryLine = (out: string, label: string) => ((out.split('\n').find((l) => l.includes(label)) || '').split(': ').slice(1).join(': ').trim());

function runRepair(args: string[]): { status: number | null; out: string } {
  const backend = path.resolve(__dirname, '..');
  const run = spawnSync(process.execPath, ['-r', path.join(backend, 'node_modules/ts-node/register/transpile-only'),
    path.join(backend, 'src/scripts/cancel-invoice-64.ts'), '--connect-timeout=10', ...args],
    { cwd: os.tmpdir(), env: { ...process.env, TS_NODE_PROJECT: path.join(backend, 'tsconfig.json') }, encoding: 'utf8' });
  return { status: run.status, out: (run.stdout || '') + (run.stderr || '') };
}

async function seed() {
  const db = (await pool.query('SELECT current_database() AS d')).rows[0].d as string;
  if (!db.endsWith('_test')) throw new Error(`Refusing to run against "${db}" — use a *_test database.`);
  await pool.query(`TRUNCATE integration_audit, integration_idempotency, integration_records, integration_clients RESTART IDENTITY`);
  const rel = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'rel\\_%' AND tablename NOT IN ('rel_companies')`);
  await pool.query(`TRUNCATE ${rel.rows.map((r) => r.tablename).join(', ')} RESTART IDENTITY CASCADE`);
  await pool.query(`TRUNCATE platform_state_backups RESTART IDENTITY`);
  await pool.query(`UPDATE relational_cutover SET enabled = (section IN ('jobs','accInvoices','quotes','payments','creditNotes','customers','purchaseOrders'))`);
  await pool.query(`INSERT INTO integration_clients (client_id, display_name, secret_hash, scopes, company_code, owner_writer, write_company_codes) VALUES ($1,$2,$3,$4,'2',TRUE,$5)`,
    ['owner-writer-test', 'Owner writer (test)', hashSecret(WRITER), [...OWNER_WRITE_SCOPES], ['1', '2']]);
  await pool.query(`
    INSERT INTO rel_customers (id, source_id, company_name) VALUES (10, '1782381756340', 'Diaz Hotel & Resort'), (11, '777', 'Other Client (test)');
    INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_id, customer_name_raw, customer_ref, status, total, proforma_num) VALUES
      (467,'1782455750933','SQ-00052','2',10,'Diaz Hotel & Resort','1782381756340','converted',2937.10,'PRO-00052'),
      (412,'q412','SQ-00107','2',10,'Diaz Hotel & Resort','1782381756340','converted',2937.10,NULL);
    INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_id, customer_name_raw, customer_ref, description, status, stage, value, quote_id, quote_number_raw, invoice_num, invoice_date, invoice_due, invoice_created, invoice_status, legacy_data) VALUES
      (321,'1782817540260','SNS-00050','1',10,'Diaz Hotel & Resort','1782381756340','3mm Brushed Silver ACP with vinyl cut graphics applied to face.','invoiced',9,2304.00,NULL,'SQ-00052','INV-00064','2026-07-20','2026-08-19',true,NULL,
        '{"co":1,"quoteNum":"SQ-00052","invoiceNum":"INV-00064","invoiceDate":"2026-07-20","invoiceDue":"2026-08-19","invoiceStatus":null,"paid":null,"status":"invoiced","payments":[]}'),
      (252,'1784548777655','SNS-00090','2',10,'Diaz Hotel & Resort','1782381756340','3mm Brushed Silver ACP with vinyl cut graphics applied to face.','invoiced',9,2937.10,412,'SQ-00107','INV-00065','2026-07-20','2026-08-19',false,'partial','{"invoiceNum":"INV-00065","invoiceDate":"2026-07-20","stage":9}');
    UPDATE rel_quotes SET converted_job_id = 321 WHERE id = 467; UPDATE rel_quotes SET converted_job_id = 252 WHERE id = 412;
    INSERT INTO rel_job_line_items (job_id, line_index, description, qty, unit_price, subtotal, pieces) VALUES
      (321,0,'3mm Brushed Silver ACP with vinyl cut graphics applied to face.',0.576,4000,2304.00,1),
      (252,0,'3mm Brushed Silver ACP with vinyl cut graphics applied to face.',0.576,4000,2304.00,1);
    INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, subtotal, pieces) VALUES
      (467,0,'3mm Brushed Silver ACP with vinyl cut graphics applied to face.',0.576,4000,2304.00,1);
    INSERT INTO rel_payments (id, owner_type, owner_id, line_index, amount, payment_date, method, legacy_data) VALUES
      (397,'quote',467,0,2937.10,'2026-07-06','Credit (R 12 905,01 available)','{"id":1783321186466}'),
      (456,'job',252,0,1351.54,'2026-07-20','Credit (R 0,00 available)','{"id":1784548937775}'),
      (457,'job',252,1,1585.56,'2026-07-27','EFT','{"id":1785829174110}');
    SELECT setval('rel_payments_id_seq', 1000);
    INSERT INTO rel_credit_notes (id, source_id, credit_number, note_type, contact_name_raw, customer_id, customer_ref, note_date, amount, used_amount, company_code, status) VALUES
      (3,'cn3','CN-0001','customer','Diaz Hotel & Resort',10,'1782381756340','2026-07-01',12905.01,12905.01,'2','applied');
    INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_id, customer_name_raw, status, total, proforma_num) VALUES
      (654,'654','SQ-00304','2',11,'Other Client (test)','converted',1150,'PRO-00231');
    INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_id, customer_name_raw, description, status, stage, value, quote_id, quote_number_raw, invoice_num, invoice_date, invoice_created, legacy_data) VALUES
      (448,'448','SNS-00236','2',11,'Other Client (test)','Test sign','invoiced',9,1150,654,'SQ-00304','INV-00231','2026-11-15',true,'{}');
    UPDATE rel_quotes SET converted_job_id = 448 WHERE id = 654;
    INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, contact_name, job_id, job_number_raw, quote_id, quote_number_raw, status, issue_date, legacy_data) VALUES
      (207,'207','INV-00231','2',11,'Other Client (test)',448,'SNS-00236',654,'SQ-00304','sent','2026-11-15','{}'),
      (201,'201','INV-00219','2',11,'Other Client (test)',NULL,'SNS-00236',NULL,'SQ-00304','void','2026-11-01','{"cancelledByAdmin":true,"originalJobId":448,"originalJobNum":"SNS-00236","originalQuoteId":654,"originalQuoteNum":"SQ-00304","replacedBy":"INV-00223"}'),
      (218,'218','INV-00223','2',11,'Other Client (test)',NULL,'SNS-00236',NULL,'SQ-00304','void','2026-11-10','{"cancelledByAdmin":true,"originalJobId":448,"originalJobNum":"SNS-00236","originalQuoteId":654,"originalQuoteNum":"SQ-00304","replacedBy":"INV-00231"}');
    SELECT setval('rel_invoices_id_seq', 300);
    INSERT INTO document_number_counters (company, doc_type, last_number) VALUES ('1','invoice',77),('2','invoice',255)
      ON CONFLICT (company, doc_type) DO UPDATE SET last_number = EXCLUDED.last_number;
  `);
}
let nextJob = 9100;
async function newJob(co: string, opts: { withQuote?: boolean } = {}): Promise<{ jobId: number; quoteId: number | null; num: string }> {
  const id = nextJob++; const num = `SNS-0${id}`;
  let quoteId: number | null = null;
  if (opts.withQuote) {
    quoteId = id + 100000;
    await pool.query(`INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_id, customer_name_raw, status, total) VALUES ($1,$4,$2,$3,11,'Other Client (test)','approved',1150)`, [quoteId, `SQ-9${id}`, co, String(quoteId)]);
    await pool.query(`INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, subtotal, pieces) VALUES ($1,0,'Test sign',1,1000,1000,1)`, [quoteId]);
  }
  await pool.query(`INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_id, customer_name_raw, description, status, stage, value, invoice_created, legacy_data)
                    VALUES ($1,$4,$2,$3,11,'Other Client (test)','Test sign','completed',8,1150,false,'{}')`, [id, num, co, String(id)]);
  await pool.query(`INSERT INTO rel_job_line_items (job_id, line_index, description, qty, unit_price, subtotal, pieces) VALUES ($1,0,'Test sign',1,1000,1000,1)`, [id]);
  return { jobId: id, quoteId, num };
}
async function newQuote(co: string): Promise<{ quoteId: number; num: string }> {
  const id = 200000 + nextJob++; const num = `SQ-8${id}`;
  await pool.query(`INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_id, customer_name_raw, status, total) VALUES ($1,$4,$2,$3,11,'Other Client (test)','approved',1150)`, [id, num, co, String(id)]);
  await pool.query(`INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, subtotal, pieces) VALUES ($1,0,'Test sign',1,1000,1000,1)`, [id]);
  return { quoteId: id, num };
}
const cancel = (invoiceId: number, extra: Record<string, unknown> = {}) => dash('POST', `/invoices/${invoiceId}/cancel`, { reason: 'Customer changed the order (test)', ...extra });

async function main() {
  const app = express();
  app.use(express.json());
  app.use('/api/relational', relationalRouter);
  app.use('/api/v1/integration', integrationRouter);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await seed();

    section('0  before the repair: INV-00064 is still SNS-00050\'s own invoice (existing behaviour)');
    {
      const r = await dash('POST', '/jobs/321/create-invoice');
      ok(r.status === 409 && /already has invoice INV-00064/.test(r.body?.error || ''), 'Create Invoice refuses: the job already has INV-00064', r.body);
    }


    section('0a  read-only diagnostic: which jobs / quotes the guard would block');
    {
      const before = await snapshot();
      const d = runDiagnose();
      ok(d.status === 0 && /transaction_read_only=on/.test(d.out) && /READ ONLY — nothing was written/.test(d.out), 'runs read-only', d.out.slice(-800));
      ok(before === await snapshot(), 'wrote nothing');
      ok(summaryLine(d.out, 'blocked now') === 'none', 'NOW: nothing is blocked (live-like INV-00219 → INV-00223 → INV-00231 chain included)', summaryLine(d.out, 'blocked now'));
      ok(summaryLine(d.out, 'blocked after the INV-00064 repair') === 'SNS-00050, SQ-00052', 'AFTER the repair: exactly SNS-00050 and SQ-00052', summaryLine(d.out, 'blocked after the INV-00064 repair'));
      ok(/✓ every blocked case is intended/.test(d.out) && /Holdings job-derived|Signacore job-derived on SNS-00090/.test(d.out), 'both intended: INV-00065 is active on SNS-00090', d.out.slice(d.out.indexOf('3. AFTER'), d.out.indexOf('3. AFTER') + 900));
      ok(/NOT REACHED +Signacore job SNS-00236[\s\S]*job has its own invoice INV-00231/.test(d.out) && /NOT REACHED +Signacore quote SQ-00304[\s\S]*reuses INV-00231; finalising PRO-00231 was already refused/.test(d.out),
        'SNS-00236 / SQ-00304 (INV-00223 → INV-00231 on the same job) are NOT REACHED: they keep INV-00231', d.out.slice(d.out.indexOf('2. NOW'), d.out.indexOf('2. NOW') + 1200));
      // a replacement that does not exist anywhere is flagged for review
      await pool.query(`INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_name_raw, status, stage, value, invoice_created, legacy_data) VALUES (777,'777','SNS-00777','1','Other Client (test)','completed',8,1150,false,'{}')`);
      await pool.query(`INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, status, legacy_data) VALUES (9010,'9010','INV-00070','1','void','{"cancelledByAdmin":true,"originalJobId":777,"originalJobNum":"SNS-00777","replacedBy":"INV-09999"}')`);
      const r = runDiagnose();
      await pool.query(`DELETE FROM rel_invoices WHERE id = 9010`); await pool.query(`DELETE FROM rel_jobs WHERE id = 777`);
      ok(/BLOCKED +Holdings job SNS-00777[\s\S]*NOT FOUND anywhere[\s\S]*⚠ REVIEW/.test(r.out) && /⚠ REVIEW before deploying: SNS-00777/.test(r.out), 'a replacement that exists nowhere is reported as ⚠ REVIEW', r.out.slice(r.out.indexOf('2. NOW'), r.out.indexOf('2. NOW') + 900));
    }

    section('0b  the dry run uses the app\'s own rule for "is INV-00065 active?" (live shape: invoice_created = false)');
    {
      const r = runRepair([]);
      ok(r.status === 0 && /DRY RUN COMPLETE/.test(r.out), 'live shape (number set, invoice_created false, stage 9): passes', r.out.slice(-1200));
      ok(/✓ active, counted once \(invoice_created false is the backfilled legacy flag/.test(r.out) && /times listed in Signacore: 1/.test(r.out), 'reports INV-00065 active and listed once');
      ok(/INV-00065 2026-07-20  R2,937\.10  settled R2,937\.10  outstanding R0\.00  → PAID/.test(r.out), 'reports INV-00065 paid from #456 + #457 (rel_payments, the app\'s payment source)');
      const cases: Array<[string, string, string, RegExp]> = [
        ['no invoice number on SNS-00090 (column and legacy)',
         `UPDATE rel_jobs SET invoice_num = NULL, legacy_data = legacy_data - 'invoiceNum' WHERE id = 252`,
         `UPDATE rel_jobs SET invoice_num = 'INV-00065', legacy_data = legacy_data || '{"invoiceNum":"INV-00065"}' WHERE id = 252`,
         /carries invoice none, not INV-00065/],
        ['INV-00065 recorded as a cancelled (void) invoice in Signacore',
         `INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, status, legacy_data) VALUES (9001, '9001', 'INV-00065', '2', 'void', '{"cancelledByAdmin":true}')`,
         `DELETE FROM rel_invoices WHERE id = 9001`,
         /INV-00065 is a cancelled \(void\) record in company 2/],
        ['SNS-00090 represented by a different accounting record (job-derived INV-00065 hidden)',
         `INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, job_id, job_number_raw, status) VALUES (9002, '9002', 'INV-00270', '2', 252, 'SNS-00090', 'sent')`,
         `DELETE FROM rel_invoices WHERE id = 9002`,
         /represented by INV-00270 \(accounting record\), so the app hides its job-derived INV-00065/],
        ['invoice_created false and stage 8: the Job page would offer Create Invoice',
         `UPDATE rel_jobs SET stage = 8 WHERE id = 252`,
         `UPDATE rel_jobs SET stage = 9 WHERE id = 252`,
         /PREREQUISITE NOT MET: SNS-00090's own Job page treats it as NOT invoiced \(invoice_created false, stage 8 < 9\)/],
      ];
      for (const [label, breakSql, fixSql, expect] of cases) {
        await pool.query(breakSql);
        const before = await snapshot();
        const d = runRepair([]);
        const a = runRepair(['--apply', '--confirm=CANCEL INV-00064 REPLACED BY INV-00065']);
        const after = await snapshot();
        await pool.query(fixSql);
        ok(d.status === 1 && /STOPPED — nothing was written/.test(d.out) && expect.test(d.out), `${label}: dry run refuses`, d.out.slice(d.out.indexOf('2. CHECKS'), d.out.indexOf('2. CHECKS') + 700));
        ok(a.status === 1 && /STOPPED — nothing was written/.test(a.out) && expect.test(a.out) && before === after, `${label}: --apply refuses and writes nothing`);
      }
      await pool.query(`UPDATE rel_jobs SET invoice_num = NULL WHERE id = 252`);
      const lg = runRepair([]);
      await pool.query(`UPDATE rel_jobs SET invoice_num = 'INV-00065' WHERE id = 252`);
      ok(lg.status === 0 && /times listed in Signacore: 1/.test(lg.out), 'number only in the backfilled legacy_data (read.ts falls back to it): still active, as the app shows it', lg.out.slice(-600));
    }

    section('1  apply the INV-00064 repair with the real script');
    {
      const run = runRepair(['--apply', '--confirm=CANCEL INV-00064 REPLACED BY INV-00065']);
      ok(run.status === 0 && /COMMITTED/.test(run.out), 'cancel-invoice-64 --apply committed', run.out.slice(-1200));
      const j = await jobRow(321);
      ok(j.invoice_num === null && j.invoice_created === false && !('invoiceNum' in j.legacy_data), 'SNS-00050 released (column and backfilled legacy key)');
      const v = (await pool.query(`SELECT company_code, status, legacy_data->>'replacedBy' AS r FROM rel_invoices WHERE invoice_number = 'INV-00064' ORDER BY company_code`)).rows;
      ok(v.length === 2 && v.every((x) => x.status === 'void' && x.r === 'INV-00065'), 'cancelled INV-00064 recorded in Holdings and Signacore, replaced by INV-00065', v);
    }

    section('2  every entry point refuses SNS-00050 / SQ-00052 — and changes nothing');
    {
      const attempts: Array<[string, () => Promise<{ status: number; body: any; text: string }>, number]> = [
        ['dashboard Create Invoice (POST /jobs/321/create-invoice)', () => dash('POST', '/jobs/321/create-invoice'), 409],
        ['Completed → auto-invoice (POST /jobs/321/ensure-invoice)', () => dash('POST', '/jobs/321/ensure-invoice'), 409],
        ['Sally / integration (POST /write/jobs/321/invoice)', () => sally(321), 422],
        ['Create Invoice from Quote (POST /quotes/467/create-invoice)', () => dash('POST', '/quotes/467/create-invoice'), 409],
        ['finalise proforma PRO-00052 (POST /quotes/467/finalize-proforma)', () => dash('POST', '/quotes/467/finalize-proforma'), 409],
      ];
      for (const [label, fn, status] of attempts) {
        const before = await snapshot();
        const r = await fn();
        const after = await snapshot();
        const msg = (r.body?.error && typeof r.body.error === 'object') ? r.body.error.message : (r.body?.error || r.body?.message || r.text);
        ok(r.status === status && /INV-00064/.test(String(msg)) && /replaced by INV-00065/.test(String(msg)) && /no invoice number was used/.test(String(msg)),
          `${label}: refused ${status}, naming INV-00064 → INV-00065`, { status: r.status, msg });
        ok(before === after, `${label}: jobs, quotes, invoice records, lines, payments, credit notes, id sequence and counters unchanged`);
      }
      ok(await counter('1') === 77 && await counter('2') === 255, 'invoice counters still 77 (Holdings) and 255 (Signacore)');
      const r65 = await jobRow(252);
      ok(r65.invoice_num === 'INV-00065' && r65.invoice_created === false && Number(r65.row_version) === 1, 'SNS-00090 / INV-00065 untouched (its backfilled invoice_created=false left as it is)');
      const p = (await pool.query('SELECT owner_type, owner_id, amount FROM rel_payments WHERE id = 397')).rows[0];
      ok(p && p.owner_type === 'quote' && Number(p.owner_id) === 467 && Number(p.amount) === 2937.10, 'payment #397 untouched on SQ-00052');
    }

    section('3  cancellation WITHOUT a replacement re-opens the job (dashboard Create Invoice)');
    let chain: { jobId: number; num: string; first: number; second: number } | null = null;
    {
      const j = await newJob('2');
      const c1 = await dash('POST', `/jobs/${j.jobId}/create-invoice`);
      ok(c1.status === 201 && c1.body.invoiceNumber === 'INV-00256', `${j.num} invoiced as INV-00256`, c1.body);
      const x = await cancel(c1.body.invoiceId);
      ok(x.status === 200 && x.body.cancelled === true && x.body.clearedJobs.length === 1, 'INV-00256 cancelled by Admin with no replacement; job released', x.body);
      const c2 = await dash('POST', `/jobs/${j.jobId}/create-invoice`);
      ok(c2.status === 201 && c2.body.invoiceNumber === 'INV-00257', 're-invoiced through the normal workflow as INV-00257', c2.body);
      const old = await inv(c1.body.invoiceId);
      ok(old.status === 'void' && old.legacy_data.replacedBy === 'INV-00257', 'the existing linker records INV-00256 → INV-00257', old.legacy_data);
      chain = { jobId: j.jobId, num: j.num, first: c1.body.invoiceId, second: c2.body.invoiceId };
      const again = await dash('POST', `/jobs/${j.jobId}/create-invoice`);
      ok(again.status === 409 && /already has invoice INV-00257/.test(again.body?.error || ''), 'a second Create Invoice is refused as before ("already has invoice")', again.body);
    }

    section('4  A → B on one job, then B cancelled WITHOUT a replacement: re-opens again');
    {
      const x = await cancel(chain!.second);
      ok(x.status === 200 && x.body.cancelled === true, 'INV-00257 cancelled with no replacement');
      const c3 = await dash('POST', `/jobs/${chain!.jobId}/create-invoice`);
      ok(c3.status === 201 && c3.body.invoiceNumber === 'INV-00258', `${chain!.num} re-invoiced as INV-00258 (B is itself a cancelled record of this job, so A → B does not block)`, c3.body);
    }

    section('5  cancellation WITHOUT a replacement — Sally / integration and auto-invoice re-invoice normally');
    {
      const j = await newJob('2');
      const c1 = await dash('POST', `/jobs/${j.jobId}/create-invoice`);
      await cancel(c1.body.invoiceId);
      const s = await sally(j.jobId);
      ok(s.status === 200 && s.body?.invoice?.created === true && s.body.invoice.invoiceNumber === 'INV-00260', `Sally re-invoices ${j.num} as INV-00260`, s.body);
      const k = await newJob('1');
      const h1 = await dash('POST', `/jobs/${k.jobId}/create-invoice`);
      ok(h1.status === 201 && h1.body.invoiceNumber === 'INV-00078', `Holdings ${k.num} invoiced as INV-00078`, h1.body);
      await cancel(h1.body.invoiceId);
      const e = await dash('POST', `/jobs/${k.jobId}/ensure-invoice`);
      ok(e.status === 200 && e.body.created === true && e.body.invoiceNumber === 'INV-00079', 'auto-invoice re-invoices it as INV-00079', e.body);
    }

    section('6  quotes: cancellation without a replacement re-opens; with a replacement elsewhere blocks');
    {
      const q = await newQuote('2');
      const i1 = await dash('POST', `/quotes/${q.quoteId}/create-invoice`);
      ok(i1.status === 201 && /^INV-0026\d$/.test(i1.body.invoiceNumber), `${q.num} invoiced (${i1.body.invoiceNumber})`, i1.body);
      await cancel(i1.body.invoiceId);
      const i2 = await dash('POST', `/quotes/${q.quoteId}/create-invoice`);
      ok(i2.status === 201 && i2.body.reused === false && i2.body.invoiceNumber !== i1.body.invoiceNumber, `cancelled without a replacement: re-invoiced as ${i2.body.invoiceNumber}`, i2.body);
      const q2 = await newQuote('2'); const other = await newQuote('2');
      const a = await dash('POST', `/quotes/${q2.quoteId}/create-invoice`);
      const b = await dash('POST', `/quotes/${other.quoteId}/create-invoice`);
      const x = await cancel(a.body.invoiceId, { replacedBy: b.body.invoiceNumber });
      ok(x.status === 200 && x.body.marker?.replacedBy === b.body.invoiceNumber, `${a.body.invoiceNumber} cancelled, replaced by ${b.body.invoiceNumber} (another quote)`, x.body);
      const before = await snapshot();
      const r = await dash('POST', `/quotes/${q2.quoteId}/create-invoice`);
      ok(r.status === 409 && new RegExp(`replaced by ${b.body.invoiceNumber}`).test(r.body?.error || ''), `${q2.num} is not billable again`, r.body);
      ok(before === await snapshot(), 'refusal changed nothing');
    }

    section('7  the same rule for any job cancelled with a replacement raised on another job');
    {
      const j = await newJob('2'); const o = await newJob('2');
      const a = await dash('POST', `/jobs/${j.jobId}/create-invoice`);
      const b = await dash('POST', `/jobs/${o.jobId}/create-invoice`);
      const x = await cancel(a.body.invoiceId, { replacedBy: b.body.invoiceNumber });
      ok(x.status === 200 && x.body.clearedJobs.length === 1, `${a.body.invoiceNumber} cancelled, replaced by ${b.body.invoiceNumber} (${o.num}); ${j.num} released`, x.body);
      for (const [label, fn, st] of [['Create Invoice', () => dash('POST', `/jobs/${j.jobId}/create-invoice`), 409], ['auto-invoice', () => dash('POST', `/jobs/${j.jobId}/ensure-invoice`), 409], ['Sally', () => sally(j.jobId), 422]] as const) {
        const before = await snapshot();
        const r = await (fn as () => Promise<any>)();
        ok(r.status === st && new RegExp(`replaced by ${b.body.invoiceNumber}`).test(JSON.stringify(r.body)), `${label} refused for ${j.num}`, r.body);
        ok(before === await snapshot(), `${label}: nothing changed`);
      }
      const other = await newJob('1');
      const hk = await dash('POST', `/jobs/${other.jobId}/create-invoice`);
      ok(hk.status === 201, 'an unrelated Holdings job still invoices normally (company boundary respected)', hk.body);
    }

    section('8  the diagnostic\'s BLOCKED list is exactly what the entry points refused');
    {
      const d = runDiagnose();
      const blocked = summaryLine(d.out, 'blocked now').split(', ').sort();
      const refusedQuote = (await pool.query(`SELECT quote_number FROM rel_quotes WHERE quote_number LIKE 'SQ-8%' ORDER BY id`)).rows.map((x: any) => x.quote_number);
      const expected = ['SNS-00050', 'SQ-00052', 'SNS-09106', refusedQuote[1]].sort();
      ok(JSON.stringify(blocked) === JSON.stringify(expected), `blocked now = ${expected.join(', ')} (the four refused in sections 2, 6 and 7)`, blocked);
      ok(/✓ every blocked case is intended/.test(d.out), 'all intended');
      ok(!/BLOCKED +\S+ (job|quote) (SNS-09100|SNS-09101|SNS-09102|SQ-00304|SNS-00236)/.test(d.out), 'cancellations re-invoiced on the same job / quote are not blocked');
    }
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
