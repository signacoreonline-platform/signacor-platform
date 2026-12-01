/**
 * diagnose-reinvoice-guard.ts — WHICH JOBS / QUOTES WOULD THE RE-INVOICE GUARD
 * BLOCK? READ ONLY. Created 2026-12-01. Manual only; never run by Render.
 *
 * The guard (services.ts assertNotCancelledAndReplacedTx) refuses to MINT a new
 * invoice for a job or quote whose cancelled invoice names a replacement that
 * is not itself a cancelled record of the same job/quote. This script applies
 * the SAME rule (services.ts pickCancelledReplacementBlock — the function the
 * guard itself calls) to every cancelled-by-Admin record in the database, and
 * reports, for each job/quote those records name:
 *   BLOCKED      — "Create Invoice" / auto-invoice / quote invoicing / the
 *                  integration route would now be refused (the guard runs);
 *   NOT REACHED  — a rule match exists, but the job already has its own invoice
 *                  or an existing invoice would be adopted, so the guard never
 *                  runs (only the wording of an already-refused proforma
 *                  finalisation can change);
 * and where each named replacement lives, so every BLOCKED case can be judged
 * "intended" (the work was re-billed on another document) or REVIEW.
 *
 * Two views: NOW (the live data as it is) and AFTER the INV-00064 repair
 * (cancel-invoice-64.ts's two cancelled records added in memory, SNS-00050
 * released) — unless that repair is already applied, when NOW already
 * includes it.
 *
 * Everything runs inside BEGIN TRANSACTION READ ONLY. DATABASE_URL only.
 * Report: diagnose-reinvoice-guard-report.txt in the current folder
 * (git-ignored; contains customer names).
 *
 *   Set-Location "...\signacor-platform\backend"
 *   $env:DATABASE_URL = "<connection string>"
 *   npm.cmd run diagnose:reinvoice-guard -- --connect-timeout=60
 *   Remove-Item Env:\DATABASE_URL
 */
import * as fs from 'fs';
import * as path from 'path';
import { Client, types } from 'pg';
import { resolveSsl, describeConnectionError } from '../db/ssl';
import { pickCancelledReplacementBlock } from '../relational/services';

types.setTypeParser(1082, (v: string) => v);

const out: string[] = [];
const log = (m = '') => { out.push(m); console.log(m); };
const U = (v: unknown) => String(v ?? '').trim().toUpperCase();
const lgOf = (r: any) => (r && r.legacy_data && typeof r.legacy_data === 'object' && !Array.isArray(r.legacy_data)) ? r.legacy_data : {};
const CO = (c: unknown) => (String(c ?? '') === '1' ? 'Holdings' : String(c ?? '') === '2' ? 'Signacore' : `company ${c ?? '-'}`);

async function connect(timeoutMs: number): Promise<Client> {
  const url = process.env.DATABASE_URL as string;
  let last: any = null;
  for (let i = 1; i <= 3; i++) {
    const c = new Client({ connectionString: url, ssl: resolveSsl(url), connectionTimeoutMillis: timeoutMs, keepAlive: true });
    c.on('error', (e) => console.error('[db] ' + (e && e.message ? e.message : e)));
    try { await c.connect(); log(`connected (attempt ${i} of 3)`); return c; }
    catch (e: any) { last = e; log(`connection attempt ${i} failed: ${e && e.message ? e.message : e}`); await c.end().catch(() => undefined); if (i < 3) await new Promise((r) => setTimeout(r, 2000 * i)); }
  }
  throw new Error(`could not connect. ${describeConnectionError(last)}`);
}

interface Finding { kind: 'job' | 'quote'; doc: any; block: { invoiceId: number; invoiceNumber: string; replacedBy: string } ; verdict: 'BLOCKED' | 'NOT REACHED'; why: string; replacementAt: string; intended: boolean | null }

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const ctA = argv.find((a) => a.startsWith('--connect-timeout='));
  const ct = ctA ? Number(ctA.split('=')[1]) : 30;
  const timeoutMs = (Number.isFinite(ct) && ct >= 5 && ct <= 300 ? ct : 30) * 1000;
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set. Refusing to run.'); process.exitCode = 1; return; }
  let client: Client | null = null;
  try {
    client = await connect(timeoutMs);
    await client.query('BEGIN TRANSACTION READ ONLY');
    const who = (await client.query(`SELECT current_database() AS db, now() AS at, current_setting('transaction_read_only') AS ro`)).rows[0];
    log('==============================================================');
    log(' SIGNACORE — WHAT THE RE-INVOICE GUARD WOULD BLOCK (READ ONLY)');
    log('==============================================================');
    log(`database ${who.db}   at ${new Date(who.at).toISOString()}   transaction_read_only=${who.ro}`);

    const q = async (sql: string, p: any[] = []) => (await client!.query(sql, p)).rows;
    const cancelled = await q(`SELECT id, invoice_number, company_code, status, job_id, quote_id, job_number_raw, quote_number_raw, contact_name, issue_date, legacy_data
                                 FROM rel_invoices WHERE status = 'void' AND COALESCE(legacy_data->>'cancelledByAdmin', '') = 'true' ORDER BY company_code, id`);
    const jobs = await q(`SELECT id, job_number, company_code, customer_name_raw, status, stage, quote_id, quote_number_raw, invoice_num, invoice_created, legacy_data FROM rel_jobs`);
    const quotes = await q(`SELECT id, quote_number, company_code, customer_name_raw, status, proforma_num, converted_job_id FROM rel_quotes`);
    const active = await q(`SELECT id, invoice_number, company_code, status, job_id, quote_id, job_number_raw FROM rel_invoices WHERE COALESCE(status, '') <> 'void'`);
    const allInv = await q(`SELECT id, invoice_number, company_code, status, job_id, quote_id FROM rel_invoices`);

    // INV-00064 repair: applied already, or to be projected?
    const applied = cancelled.some((r: any) => U(r.invoice_number) === 'INV-00064' && lgOf(r).cancelledVia === 'src/scripts/cancel-invoice-64.ts');
    const j50 = jobs.find((j: any) => U(j.job_number) === 'SNS-00050');
    const q52 = quotes.find((x: any) => U(x.quote_number) === 'SQ-00052' && String(x.company_code) === '2');

    const jobInvNum = (j: any) => j.invoice_num ?? lgOf(j).invoiceNum ?? null; // as read.ts hydrates it
    function replacementAt(num: string, rec: any): { text: string; activeElsewhere: boolean } {
      const N = U(num);
      const recs = allInv.filter((r: any) => U(r.invoice_number) === N);
      const js = jobs.filter((j: any) => U(jobInvNum(j)) === N);
      const parts: string[] = [];
      let activeElsewhere = false;
      const lg = lgOf(rec);
      const sameDoc = (jobId: any, jobNum: any, quoteId: any) =>
        (lg.originalJobId != null && String(lg.originalJobId) === String(jobId ?? '')) || (U(lg.originalJobNum) !== '' && U(lg.originalJobNum) === U(jobNum))
        || (lg.originalQuoteId != null && String(lg.originalQuoteId) === String(quoteId ?? ''));
      for (const r of recs) {
        const j = r.job_id != null ? jobs.find((x: any) => String(x.id) === String(r.job_id)) : null;
        const isActive = String(r.status ?? '') !== 'void';
        const same = sameDoc(r.job_id, j && j.job_number, r.quote_id);
        if (isActive && !same) activeElsewhere = true;
        parts.push(`${CO(r.company_code)} record id ${r.id} (${r.status}${j ? `, job ${j.job_number}` : ''}${same ? ', SAME job/quote' : ''})`);
      }
      for (const j of js) {
        const claimed = active.some((r: any) => String(r.company_code) === String(j.company_code) && (String(r.job_id ?? '') === String(j.id) || U(r.job_number_raw) === U(j.job_number)));
        const same = sameDoc(j.id, j.job_number, j.quote_id);
        if (!claimed && !same) activeElsewhere = true;
        if (!recs.length || !claimed) parts.push(`${CO(j.company_code)} job-derived on ${j.job_number}${same ? ' (SAME job)' : ''} stage ${j.stage ?? '-'}`);
      }
      return { text: parts.join('; ') || 'NOT FOUND anywhere', activeElsewhere };
    }

    function evaluate(records: any[], jobsView: any[], label: string): Finding[] {
      const findings: Finding[] = [];
      const seen = new Set<string>();
      for (const rec of records) {
        const lg = lgOf(rec);
        const co = String(rec.company_code ?? '');
        const cand: Array<['job' | 'quote', any]> = [];
        for (const j of jobsView) if (String(j.company_code) === co && ((lg.originalJobId != null && String(lg.originalJobId) === String(j.id)) || (U(lg.originalJobNum) !== '' && U(lg.originalJobNum) === U(j.job_number)))) cand.push(['job', j]);
        for (const x of quotes) if (String(x.company_code) === co && ((lg.originalQuoteId != null && String(lg.originalQuoteId) === String(x.id)) || (U(lg.originalQuoteNum) !== '' && U(lg.originalQuoteNum) === U(x.quote_number)))) cand.push(['quote', x]);
        for (const [kind, doc] of cand) {
          const key = `${kind}:${doc.id}`;
          if (seen.has(key)) continue; seen.add(key);
          const block = pickCancelledReplacementBlock(records, kind, doc);
          if (!block) continue;
          let verdict: Finding['verdict'] = 'BLOCKED'; let why = '';
          if (kind === 'job') {
            const adopt = active.find((r: any) => String(r.company_code) === String(doc.company_code)
              && (String(r.job_id ?? '') === String(doc.id) || (r.job_id == null && doc.quote_id != null && String(r.quote_id ?? '') === String(doc.quote_id))));
            if (doc.invoice_num) { verdict = 'NOT REACHED'; why = `job has its own invoice ${doc.invoice_num}`; }
            else if (adopt) { verdict = 'NOT REACHED'; why = `an existing invoice ${adopt.invoice_number} would be adopted`; }
            else why = `job has no invoice${jobInvNum(doc) ? ` (legacy number ${jobInvNum(doc)} only)` : ''}; stage ${doc.stage ?? '-'} — Create Invoice, auto-invoice and the integration route would be refused`;
          } else {
            const reuse = active.find((r: any) => String(r.quote_id ?? '') === String(doc.id));
            if (reuse) { verdict = 'NOT REACHED'; why = `quote invoicing reuses ${reuse.invoice_number}${doc.proforma_num ? `; finalising ${doc.proforma_num} was already refused, only the wording changes` : ''}`; }
            else why = `quote has no active invoice (status ${doc.status ?? '-'}${doc.converted_job_id ? `, converted to job id ${doc.converted_job_id}` : ''}${doc.proforma_num ? `, proforma ${doc.proforma_num}` : ''}) — quote invoicing would be refused`;
          }
          const brec = records.find((r: any) => Number(r.id) === block.invoiceId) || rec;
          const at = replacementAt(block.replacedBy, brec);
          findings.push({ kind, doc, block, verdict, why, replacementAt: at.text, intended: verdict === 'BLOCKED' ? at.activeElsewhere : null });
        }
      }
      log('');
      log(label);
      if (!findings.length) { log('   (no job or quote matches the rule)'); return findings; }
      for (const f of findings) {
        const name = f.kind === 'job' ? `job ${f.doc.job_number}` : `quote ${f.doc.quote_number}`;
        log(`   ${f.verdict.padEnd(11)} ${CO(f.doc.company_code)} ${name} (id ${f.doc.id}, "${f.doc.customer_name_raw ?? '-'}")`);
        log(`               cancelled ${f.block.invoiceNumber} (record id ${f.block.invoiceId}) → replaced by ${f.block.replacedBy}: ${f.replacementAt}`);
        log(`               ${f.why}`);
        if (f.verdict === 'BLOCKED') log(`               ${f.intended ? '✓ intended: the replacement is an active invoice on another document' : '⚠ REVIEW: the replacement is not an active invoice on another document'}`);
      }
      return findings;
    }

    log('');
    log(`1. CANCELLED-BY-ADMIN RECORDS (${cancelled.length})`);
    for (const r of cancelled) {
      const lg = lgOf(r);
      log(`   ${CO(r.company_code)} ${r.invoice_number} (id ${r.id}) ${r.issue_date ?? '-'} "${r.contact_name ?? '-'}"  job ${lg.originalJobNum ?? r.job_number_raw ?? '-'}${lg.originalJobId != null ? ` #${lg.originalJobId}` : ''}  quote ${lg.originalQuoteNum ?? r.quote_number_raw ?? '-'}${lg.originalQuoteId != null ? ` #${lg.originalQuoteId}` : ''}  replacedBy ${lg.replacedBy || '— none (re-invoicing stays allowed)'}  via ${lg.cancelledVia ?? '-'}`);
    }
    if (!cancelled.length) log('   (none)');

    const now = evaluate(cancelled, jobs, `2. NOW — the guard deployed on today's data${applied ? ' (the INV-00064 repair is already applied)' : ' (before the INV-00064 repair)'}`);
    let after: Finding[] = now;
    if (!applied) {
      if (!j50 || !q52) log('\n3. AFTER the INV-00064 repair: SNS-00050 or SQ-00052 not found — projection skipped');
      else {
        const projected = [...cancelled,
          { id: -1, invoice_number: 'INV-00064', company_code: '1', status: 'void', legacy_data: { cancelledByAdmin: true, originalJobId: Number(j50.id), originalJobNum: 'SNS-00050', originalQuoteId: null, originalQuoteNum: 'SQ-00052', replacedBy: 'INV-00065', replacementJobNum: 'SNS-00090', cancelledVia: 'src/scripts/cancel-invoice-64.ts' } },
          { id: -2, invoice_number: 'INV-00064', company_code: '2', status: 'void', legacy_data: { cancelledByAdmin: true, originalJobId: null, originalJobNum: 'SNS-00050', originalQuoteId: Number(q52.id), originalQuoteNum: 'SQ-00052', replacedBy: 'INV-00065', replacementJobNum: 'SNS-00090', cancelledVia: 'src/scripts/cancel-invoice-64.ts' } }];
        const jobsAfter = jobs.map((j: any) => String(j.id) === String(j50.id)
          ? { ...j, invoice_num: null, invoice_created: false, legacy_data: (() => { const l = { ...lgOf(j) }; for (const k of ['invoiceNum', 'invoiceDate', 'invoiceDue', 'invoiceCreated', 'invoiceStatus']) delete l[k]; return l; })() } : j);
        after = evaluate(projected, jobsAfter, '3. AFTER the INV-00064 repair (its two cancelled records projected in memory; SNS-00050 released)');
      }
    }

    const nb = (fs2: Finding[]) => fs2.filter((f) => f.verdict === 'BLOCKED');
    const review = nb(after).filter((f) => !f.intended);
    log('');
    log('SUMMARY');
    log(`   blocked now: ${nb(now).map((f) => (f.kind === 'job' ? f.doc.job_number : f.doc.quote_number)).join(', ') || 'none'}`);
    log(`   blocked after the INV-00064 repair: ${nb(after).map((f) => (f.kind === 'job' ? f.doc.job_number : f.doc.quote_number)).join(', ') || 'none'}`);
    log(`   not reached (rule matches, guard never runs): ${after.filter((f) => f.verdict === 'NOT REACHED').map((f) => (f.kind === 'job' ? f.doc.job_number : f.doc.quote_number)).join(', ') || 'none'}`);
    log(`   ${review.length ? `⚠ REVIEW before deploying: ${review.map((f) => (f.kind === 'job' ? f.doc.job_number : f.doc.quote_number)).join(', ')}` : '✓ every blocked case is intended (its replacement is an active invoice on another document)'}`);
    log('');
    log('READ ONLY — nothing was written.');
  } catch (e: any) {
    log(''); log('FAILED — nothing was written: ' + (e && e.message ? e.message : e));
    process.exitCode = 1;
  } finally {
    if (client) { await client.query('ROLLBACK').catch(() => undefined); await client.end().catch(() => undefined); }
    const f = path.resolve(process.cwd(), 'diagnose-reinvoice-guard-report.txt');
    try { fs.writeFileSync(f, out.join('\n') + '\n', 'utf8'); console.log('\nReport saved to: ' + f + '  (customer names — keep local, do not commit)'); } catch { /* ignore */ }
  }
}

main();
