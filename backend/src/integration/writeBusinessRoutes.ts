/**
 * Owner WRITE access — business workflows (CORE-AGENTS confirmed actions). Mounted by writeRoutes.ts under
 * /api/v1/integration/write/*, so the same gates apply: owner-writer client only (auth.ts + requireOwnerWriter), the
 * route's scope, the client's write companies, X-Confirmed-By (428 without it), Idempotency-Key, and the section's
 * relational authority. Every mutation calls relational/services.ts — the SAME services the dashboard's
 * /api/relational routes call, with their validation, numbering, transactions, cascades and row_version concurrency.
 *
 *   GET   /write/quotes/:id                    quote state (number, company, customer, status, total, rowVersion)
 *   PATCH /write/quotes/:id/status             quotes:status      draft → sent; draft|sent → approved | declined
 *   POST  /write/quotes/:id/convert-to-job     jobs:create        convertQuoteToJob (approved quotes; SignaCore numbering)
 *   POST  /write/quotes/:id/invoice            invoices:create    createInvoiceFromQuote (reuses an existing invoice)
 *   GET   /write/invoices/:id                  invoice state incl. payable, paid and outstanding (chain-aware)
 *   POST  /write/invoices/:id/cancel           invoices:cancel    cancelInvoice — reason required; never deletes
 *   GET   /write/payment-owners/:type/:id      payment position of an invoice, job or quote + a state token
 *   POST  /write/payments                      payments:create    recordPayment — never Credit; bound to the state token
 *   GET   /write/credit-notes/:id              credit note state
 *   POST  /write/credit-notes                  creditnotes:create createCreditNote (customer notes need a customer link)
 *   GET   /write/suppliers/:id                 supplier state (no account number)
 *   POST  /write/suppliers                     suppliers:write    createSupplier (allow-listed fields)
 *   PATCH /write/suppliers/:id                 suppliers:write    updateSupplier (allow-listed fields, rowVersion)
 *   GET   /write/inventory/:id                 stock item state
 *   POST  /write/inventory/:id/adjust          inventory:adjust   adjustInventoryStock (delta, rowVersion)
 *
 * Retries: a retried request with the same Idempotency-Key replays its original result BEFORE any state check (see
 * replayed()), so a confirmed payment or cancellation that already went through is reported as done, never re-run.
 *
 * Never here: deletes, sending documents or emails, Credit-method payments (credit allocation has its own rules),
 * price/discount/cost changes, customer changes, users, HR, or caller SQL. Bank account numbers are never accepted
 * or returned.
 */
import crypto from 'crypto';
import { Router, Response, NextFunction } from 'express';
import pool, { query } from '../db/pool';
import {
  updateQuote, convertQuoteToJob, createInvoiceFromQuote, cancelInvoice, recordPayment, createCreditNote,
  createSupplier, updateSupplier, adjustInventoryStock, normalizeCustomerRef,
  resolveTransactionChainTx, sumChainPaymentsTx, chainPayableCentsTx,
} from '../relational/services';
import { IntegrationRequest, requireScope } from './auth';
import { IntegrationError, bad } from './errors';
import {
  onlyKeys, text, dateOrNull, id, version, mapError, requireOwnerWriter, assertCompany, requireRelational, companyOfRow,
} from './writeCommon';
import * as data from './data';
import { requestHash } from './keys';

type Handler = (req: IntegrationRequest, res: Response) => Promise<void>;
type Op = (name: string, fn: Handler) => (req: IntegrationRequest, res: Response, next: NextFunction) => Promise<void>;
type Idempotent = (
  req: IntegrationRequest, res: Response, operation: string, target: string,
  recover: (() => Promise<{ status: number; body: unknown } | null>) | null,
  run: () => Promise<{ status: number; body: unknown; committed: boolean; deferCompletion?: boolean }>
) => Promise<void>;

const bodyOf = (req: IntegrationRequest) => ((req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body as Record<string, unknown> : {});
const day = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const rands = (c: number) => Math.round(c) / 100;
const notFound = () => new IntegrationError(404, 'NOT_FOUND', 'Record not found.');
const stale = (what: string) => new IntegrationError(409, 'STALE_VERSION', `The ${what} changed in Signacore since it was last read. Read it again and confirm the change again.`);

/** Allowed quote status changes (the dashboard's Mark Sent / Approve / Decline buttons). Converted quotes never change here. */
const QUOTE_STATUS_FROM: Record<string, string[]> = { sent: ['draft'], approved: ['draft', 'sent'], declined: ['draft', 'sent'] };
const PAYMENT_METHODS = ['EFT', 'Cash', 'Card', 'Cheque', 'Other'];
const SUPPLIER_FIELDS = ['name', 'contactPerson', 'phone', 'email', 'address', 'city', 'postalCode', 'vatNumber', 'paymentTerms', 'notes'];

// ── state readers (also the read-back after every write) ─────────────────────────────────────────────────────────
async function quoteRow(qid: number) {
  const r = await query(`SELECT id, quote_number, company_code, customer_name_raw, status, total, converted_job_id, row_version, updated_at FROM rel_quotes WHERE id = $1`, [qid]);
  return r.rows[0] || null;
}
const quoteOut = (q: any) => ({
  id: Number(q.id), quoteNumber: q.quote_number, companyCode: companyOfRow(q.company_code), customer: q.customer_name_raw || null, status: q.status || 'draft',
  totalInclVat: Number(q.total) || 0, convertedJobId: q.converted_job_id != null ? Number(q.converted_job_id) : null, rowVersion: Number(q.row_version), updatedAt: q.updated_at,
});

/** The money position of the whole quote ↔ job ↔ invoice chain an owner belongs to — the numbers recordPayment uses. */
async function paymentPosition(ownerType: 'invoice' | 'job' | 'quote', ownerId: number) {
  const table = ownerType === 'invoice' ? 'rel_invoices' : ownerType === 'job' ? 'rel_jobs' : 'rel_quotes';
  const numCol = ownerType === 'invoice' ? 'invoice_number' : ownerType === 'job' ? 'job_number' : 'quote_number';
  const nameCol = ownerType === 'invoice' ? 'contact_name' : 'customer_name_raw';
  const own = await query(`SELECT id, ${numCol} AS number, company_code, ${nameCol} AS contact, status, row_version FROM ${table} WHERE id = $1`, [ownerId]);
  if (!own.rowCount) return null;
  const client = await pool.connect();
  try {
    const chain = await resolveTransactionChainTx(client, ownerType, ownerId);
    const paid = await sumChainPaymentsTx(client, chain);
    const { chainPayableC } = await chainPayableCentsTx(client, chain);
    const pays = await client.query(
      `SELECT count(*)::int AS n, COALESCE(max(p.id), 0)::bigint AS last FROM rel_payments p JOIN UNNEST($1::text[], $2::bigint[]) AS c(t, i) ON p.owner_type = c.t AND p.owner_id = c.i`,
      [chain.owners.map((o) => o.type), chain.owners.map((o) => o.id)]);
    const o = own.rows[0];
    const paidC = Math.round(paid * 100);
    const position = {
      ownerType, id: Number(o.id), number: o.number, companyCode: companyOfRow(o.company_code), contact: o.contact || null, status: o.status || null,
      payable: chainPayableC === null ? null : rands(chainPayableC), paid: rands(paidC), outstanding: chainPayableC === null ? null : rands(chainPayableC - paidC),
      paymentCount: Number(pays.rows[0].n), chain: { quoteId: chain.quoteId, jobId: chain.jobId, invoiceIds: chain.invoiceIds }, rowVersion: Number(o.row_version),
    };
    // The state the owner reviewed: any payment, status or version change on the chain changes the token.
    const stateToken = crypto.createHash('sha256').update(JSON.stringify([position.status, position.rowVersion, position.payable, position.paid, position.paymentCount, String(pays.rows[0].last)])).digest('hex').slice(0, 24);
    return { ...position, stateToken };
  } finally {
    client.release();
  }
}

async function invoiceRow(iid: number) {
  const r = await query(`SELECT id, invoice_number, company_code, contact_name, status, issue_date, due_date, job_number_raw, quote_number_raw, row_version, updated_at, legacy_data FROM rel_invoices WHERE id = $1`, [iid]);
  return r.rows[0] || null;
}
async function invoiceOut(i: any) {
  const pos = await paymentPosition('invoice', Number(i.id));
  const cancelled = String(i.status || '') === 'void';
  return {
    id: Number(i.id), invoiceNumber: i.invoice_number, companyCode: companyOfRow(i.company_code), contact: i.contact_name || null, status: i.status || null,
    cancelled, cancellation: cancelled ? (i.legacy_data?.cancellation ?? null) : null,
    issueDate: day(i.issue_date), dueDate: day(i.due_date), jobNumber: i.job_number_raw || null, quoteNumber: i.quote_number_raw || null,
    payable: pos?.payable ?? null, paid: pos?.paid ?? null, outstanding: pos?.outstanding ?? null, paymentCount: pos?.paymentCount ?? 0,
    rowVersion: Number(i.row_version), updatedAt: i.updated_at,
  };
}

async function creditNoteRow(cid: number) {
  const r = await query(`SELECT id, credit_number, company_code, note_type, contact_name_raw, customer_ref, note_date, amount, used_amount, refunded_amount, reason, status, row_version, updated_at FROM rel_credit_notes WHERE id = $1`, [cid]);
  return r.rows[0] || null;
}
const creditNoteOut = (c: any) => ({
  id: Number(c.id), creditNumber: c.credit_number, companyCode: companyOfRow(c.company_code), type: c.note_type, contactName: c.contact_name_raw || null, customerRef: c.customer_ref || null,
  date: day(c.note_date), amount: Number(c.amount) || 0, used: Number(c.used_amount) || 0, refunded: Number(c.refunded_amount) || 0,
  remaining: Math.round(((Number(c.amount) || 0) - (Number(c.used_amount) || 0) - (Number(c.refunded_amount) || 0)) * 100) / 100,
  reason: c.reason || null, status: c.status || null, rowVersion: Number(c.row_version), updatedAt: c.updated_at,
});

async function supplierRow(sid: number) {
  const r = await query(`SELECT id, name, contact_person, phone, email, address, city, postal_code, vat_number, payment_terms, notes, row_version, updated_at FROM rel_suppliers WHERE id = $1`, [sid]);
  return r.rows[0] || null;
}
const supplierOut = (s: any) => ({
  id: Number(s.id), name: s.name, contactPerson: s.contact_person ?? null, phone: s.phone ?? null, email: s.email ?? null, address: s.address ?? null, city: s.city ?? null,
  postalCode: s.postal_code ?? null, vatNumber: s.vat_number ?? null, paymentTerms: s.payment_terms ?? null, notes: s.notes ?? null, rowVersion: Number(s.row_version), updatedAt: s.updated_at,
});

async function inventoryRow(iid: number) {
  const r = await query(`SELECT id, source_id, sku, name, category, unit, stock_qty, reorder_level, is_active, row_version, updated_at FROM rel_inventory_items WHERE id = $1`, [iid]);
  return r.rows[0] || null;
}
const inventoryOut = (x: any) => ({
  id: Number(x.id), ref: `inv:${x.source_id ?? x.id}`, sku: x.sku ?? null, name: x.name, category: x.category ?? null, unit: x.unit ?? null,
  stockOnHand: Number(x.stock_qty) || 0, reorderLevel: Number(x.reorder_level) || 0, active: x.is_active !== false, rowVersion: Number(x.row_version), updatedAt: x.updated_at,
});


/**
 * A retried confirmed action (same Idempotency-Key, same request) gets its ORIGINAL result back before any state check
 * runs — otherwise the retry of a payment that already went through would be refused as "stale" (the payment itself
 * changed the state) and the caller could not tell it had succeeded. Only a completed key with the same operation and
 * the same request hash replays; everything else continues to the normal checks and idempotent().
 */
async function replayed(req: IntegrationRequest, res: Response, operation: string, target: string): Promise<boolean> {
  const key = String(req.get('Idempotency-Key') || '');
  if (!key) return false;
  const r = await query(
    `SELECT operation, request_hash, state, response_status, response_body FROM integration_idempotency WHERE client_id = $1 AND idempotency_key = $2`,
    [req.integration!.clientId, key]);
  const row = r.rows[0];
  if (!row || row.state !== 'completed' || row.operation !== operation || row.request_hash !== requestHash(operation, target, req.body)) return false;
  res.locals.replayed = true;
  res.set('Idempotent-Replayed', 'true');
  res.status(Number(row.response_status)).json(row.response_body);
  return true;
}

const actor = (req: IntegrationRequest) => ({ id: `integration:${req.integration!.clientId}`, email: String(req.integration!.confirmedBy || '').slice(0, 200), role: 'admin' });

/** What this owner-writer may do in the business workflows (merged into GET /write/capabilities). */
export async function businessCapabilities(scopes: string[]) {
  const auth: Record<string, string> = {};
  for (const s of ['quotes', 'jobs', 'accInvoices', 'creditNotes', 'suppliers', 'inventory'] as const) auth[s] = await data.sectionAuthority(s);
  const rel = (s: string) => auth[s] === 'relational';
  return {
    sections: auth,
    actions: {
      quoteStatus: scopes.includes('quotes:status') && rel('quotes'),
      quoteConvertToJob: scopes.includes('jobs:create') && rel('quotes') && rel('jobs'),
      quoteInvoice: scopes.includes('invoices:create') && rel('quotes') && rel('accInvoices'),
      invoiceCancel: scopes.includes('invoices:cancel') && rel('accInvoices'),
      paymentRecord: scopes.includes('payments:create'),
      creditNoteCreate: scopes.includes('creditnotes:create') && rel('creditNotes'),
      supplierWrite: scopes.includes('suppliers:write') && rel('suppliers'),
      stockAdjust: scopes.includes('inventory:adjust') && rel('inventory'),
    },
    fields: {
      quoteStatus: 'draft → sent; draft|sent → approved | declined', payment: `amount, date, method (${PAYMENT_METHODS.join(', ')}), reference, notes`,
      creditNote: 'companyCode, type (customer|supplier), customerRef (customer notes), contactName, date, amount, reason, notes', supplier: SUPPLIER_FIELDS.join(', '),
      stockAdjust: 'delta (+/- units), reason',
    },
  };
}

export function businessWriteRoutes(r: Router, op: Op, idempotent: Idempotent): void {
  // ── QUOTES ───────────────────────────────────────────────────────────────
  r.get('/quotes/:id', op('write.quote.get', async (req, res) => {
    requireOwnerWriter(req);
    const qid = id(req.params.id, 'quote');
    res.locals.targetType = 'quote'; res.locals.targetId = qid;
    const q = await quoteRow(qid);
    if (!q) throw notFound();
    assertCompany(req, companyOfRow(q.company_code));
    res.json({ quote: quoteOut(q) });
  }));

  r.patch('/quotes/:id/status', requireScope('quotes:status' as any), op('write.quote.status', async (req, res) => {
    requireOwnerWriter(req);
    const qid = id(req.params.id, 'quote');
    res.locals.targetType = 'quote'; res.locals.targetId = qid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion', 'status'], 'A quote status change');
    if (await replayed(req, res, 'write.quote.status', `quotes/${qid}/status`)) return;
    const expected = version(body);
    const status = String(body.status || '');
    if (!QUOTE_STATUS_FROM[status]) throw bad('"status" can only be "sent", "approved" or "declined".');
    await requireRelational('quotes');
    const q = await quoteRow(qid);
    if (!q) throw notFound();
    assertCompany(req, companyOfRow(q.company_code));
    if (!QUOTE_STATUS_FROM[status].includes(String(q.status || 'draft'))) throw new IntegrationError(409, 'STATUS_NOT_CHANGEABLE', `A ${q.status || 'draft'} quote cannot be marked ${status} through this API.`);
    await idempotent(req, res, 'write.quote.status', `quotes/${qid}/status`, null, async () => {
      try { await updateQuote(qid, expected, { status } as any); } catch (err) { throw mapError(err) || err; }
      let out: unknown;
      try { out = { quote: quoteOut(await quoteRow(qid)), changed: ['status'] }; } catch { out = { quote: { id: qid }, partial: true }; }
      return { status: 200, body: out, committed: true };
    });
  }));

  r.post('/quotes/:id/convert-to-job', requireScope('jobs:create' as any), op('write.quote.convert', async (req, res) => {
    requireOwnerWriter(req);
    const qid = id(req.params.id, 'quote');
    res.locals.targetType = 'quote'; res.locals.targetId = qid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion'], 'Converting a quote');
    if (await replayed(req, res, 'write.quote.convert', `quotes/${qid}/convert`)) return;
    const expected = version(body);
    await requireRelational('quotes'); await requireRelational('jobs');
    const q = await quoteRow(qid);
    if (!q) throw notFound();
    assertCompany(req, companyOfRow(q.company_code));
    if (Number(q.row_version) !== expected) throw stale('quote');
    if (q.converted_job_id) throw new IntegrationError(409, 'ALREADY_CONVERTED', 'This quote already has a job.');
    await idempotent(req, res, 'write.quote.convert', `quotes/${qid}/convert`, null, async () => {
      let result: Awaited<ReturnType<typeof convertQuoteToJob>>;
      try { result = await convertQuoteToJob(qid); } catch (err) { throw mapError(err) || err; }
      return { status: 201, body: { job: { id: Number(result.jobId), jobNumber: result.jobNumber, rowVersion: result.jobRowVersion }, quote: { id: qid, rowVersion: result.quoteRowVersion }, inventoryAdjustments: (result.inventoryAdjustments || []).length }, committed: true };
    });
  }));

  r.post('/quotes/:id/invoice', requireScope('invoices:create'), op('write.quote.invoice', async (req, res) => {
    requireOwnerWriter(req);
    const qid = id(req.params.id, 'quote');
    res.locals.targetType = 'quote'; res.locals.targetId = qid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion'], 'Invoicing a quote');
    if (await replayed(req, res, 'write.quote.invoice', `quotes/${qid}/invoice`)) return;
    const expected = version(body);
    await requireRelational('quotes'); await requireRelational('accInvoices');
    const q = await quoteRow(qid);
    if (!q) throw notFound();
    assertCompany(req, companyOfRow(q.company_code));
    if (Number(q.row_version) !== expected) throw stale('quote');
    await idempotent(req, res, 'write.quote.invoice', `quotes/${qid}/invoice`, null, async () => {
      let result: Awaited<ReturnType<typeof createInvoiceFromQuote>>;
      try { result = await createInvoiceFromQuote(qid); } catch (err) { throw mapError(err) || err; }
      return { status: result.reused ? 200 : 201, body: { invoice: { id: Number(result.invoiceId), invoiceNumber: result.invoiceNumber, reused: result.reused } }, committed: true };
    });
  }));

  // ── INVOICES ─────────────────────────────────────────────────────────────
  r.get('/invoices/:id', op('write.invoice.get', async (req, res) => {
    requireOwnerWriter(req);
    const iid = id(req.params.id, 'invoice');
    res.locals.targetType = 'invoice'; res.locals.targetId = iid;
    const i = await invoiceRow(iid);
    if (!i) throw notFound();
    assertCompany(req, companyOfRow(i.company_code));
    res.json({ invoice: await invoiceOut(i) });
  }));

  r.post('/invoices/:id/cancel', requireScope('invoices:cancel' as any), op('write.invoice.cancel', async (req, res) => {
    requireOwnerWriter(req);
    const iid = id(req.params.id, 'invoice');
    res.locals.targetType = 'invoice'; res.locals.targetId = iid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion', 'reason'], 'Cancelling an invoice');
    if (await replayed(req, res, 'write.invoice.cancel', `invoices/${iid}/cancel`)) return;
    const expected = version(body);
    const reason = text(body.reason, 'reason', 500);
    if (!reason) throw bad('A cancellation "reason" is required. The invoice was not changed.');
    await requireRelational('accInvoices');
    const i = await invoiceRow(iid);
    if (!i) throw notFound();
    assertCompany(req, companyOfRow(i.company_code));
    if (String(i.status || '') === 'void') throw new IntegrationError(409, 'ALREADY_CANCELLED', 'This invoice is already cancelled.');
    await idempotent(req, res, 'write.invoice.cancel', `invoices/${iid}/cancel`, null, async () => {
      let result: Awaited<ReturnType<typeof cancelInvoice>>;
      try {
        result = await cancelInvoice(iid, expected, { reason, replacedBy: null, actor: actor(req), via: 'integration:POST /write/invoices/:id/cancel (owner-confirmed)' } as any);
      } catch (err) { throw mapError(err) || err; }
      let out: unknown;
      try { out = { invoice: await invoiceOut(await invoiceRow(iid)), clearedJobs: (result as any).clearedJobs || [], ambiguousJobs: (result as any).ambiguousJobs || [] }; }
      catch { out = { invoice: { id: iid, invoiceNumber: (result as any).invoiceNumber }, partial: true }; }
      return { status: 200, body: out, committed: true };
    });
  }));

  // ── PAYMENTS ─────────────────────────────────────────────────────────────
  r.get('/payment-owners/:type/:id', op('write.payment_owner.get', async (req, res) => {
    requireOwnerWriter(req);
    const type = String(req.params.type);
    if (!['invoice', 'job', 'quote'].includes(type)) throw bad('Owner type must be invoice, job or quote.');
    const oid = id(req.params.id, type);
    res.locals.targetType = type; res.locals.targetId = oid;
    const pos = await paymentPosition(type as any, oid);
    if (!pos) throw notFound();
    assertCompany(req, pos.companyCode);
    res.json({ owner: pos });
  }));

  r.post('/payments', requireScope('payments:create' as any), op('write.payment.create', async (req, res) => {
    requireOwnerWriter(req);
    const body = bodyOf(req);
    onlyKeys(body, ['ownerType', 'ownerId', 'amount', 'date', 'method', 'reference', 'notes', 'expectedState'], 'A payment');
    const ownerType = String(body.ownerType || '');
    if (!['invoice', 'job', 'quote'].includes(ownerType)) throw bad('"ownerType" must be invoice, job or quote.');
    const ownerId = id(body.ownerId, ownerType);
    res.locals.targetType = ownerType; res.locals.targetId = ownerId;
    if (await replayed(req, res, 'write.payment.create', `payments/${ownerType}/${ownerId}`)) return;
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000 || Math.round(amount * 100) !== amount * 100) throw bad('"amount" must be a positive amount in rands with at most two decimals.');
    const method = String(body.method || '');
    if (!PAYMENT_METHODS.includes(method)) throw bad(`"method" must be one of ${PAYMENT_METHODS.join(', ')}. Credit is applied through the customer-credit workflow, not here.`);
    const date = dateOrNull(body.date, 'date');
    if (!date) throw bad('"date" (YYYY-MM-DD) is required.');
    const reference = text(body.reference, 'reference', 120) ?? null;
    const notes = text(body.notes, 'notes', 1000) ?? null;
    const expectedState = typeof body.expectedState === 'string' ? body.expectedState : '';
    if (!/^[0-9a-f]{24}$/.test(expectedState)) throw bad('"expectedState" (the stateToken from GET /write/payment-owners/:type/:id) is required.');
    const section = ownerType === 'invoice' ? 'accInvoices' : ownerType === 'job' ? 'jobs' : 'quotes';
    await requireRelational(section as any);
    const pos = await paymentPosition(ownerType as any, ownerId);
    if (!pos) throw notFound();
    assertCompany(req, pos.companyCode);
    if (pos.status === 'void') throw new IntegrationError(409, 'BUSINESS_RULE', 'No payment can be recorded against a cancelled invoice.');
    if (pos.stateToken !== expectedState) throw stale(`${ownerType}'s payment position`);
    const key = String(req.get('Idempotency-Key') || '');
    await idempotent(req, res, 'write.payment.create', `payments/${ownerType}/${ownerId}`, null, async () => {
      let result: Awaited<ReturnType<typeof recordPayment>>;
      try {
        // The integration Idempotency-Key is also SignaCore's own payment submission key (migration 014), so one
        // confirmed payment can only ever become one rel_payments row — even if the integration key record were lost.
        result = await recordPayment({ type: ownerType as any, id: ownerId }, amount, { date, method, reference: reference || undefined, notes: notes || undefined, clientRequestId: `integration:${req.integration!.clientId}:${key}`, actor: actor(req) as any });
      } catch (err) { throw mapError(err) || err; }
      let after: unknown = null;
      try { after = await paymentPosition(ownerType as any, ownerId); } catch { /* read-back is best effort after the commit */ }
      return { status: result.deduplicated ? 200 : 201, body: { payment: { id: Number(result.paymentId), amount, date, method, reference, deduplicated: result.deduplicated === true }, owner: after }, committed: true };
    });
  }));

  // ── CREDIT NOTES ─────────────────────────────────────────────────────────
  r.get('/credit-notes/:id', op('write.credit_note.get', async (req, res) => {
    requireOwnerWriter(req);
    const cid = id(req.params.id, 'credit note');
    res.locals.targetType = 'credit_note'; res.locals.targetId = cid;
    const c = await creditNoteRow(cid);
    if (!c) throw notFound();
    assertCompany(req, companyOfRow(c.company_code));
    res.json({ creditNote: creditNoteOut(c) });
  }));

  r.post('/credit-notes', requireScope('creditnotes:create' as any), op('write.credit_note.create', async (req, res) => {
    requireOwnerWriter(req);
    const body = bodyOf(req);
    onlyKeys(body, ['companyCode', 'type', 'customerRef', 'contactName', 'date', 'amount', 'reason', 'notes'], 'A credit note');
    if (await replayed(req, res, 'write.credit_note.create', 'credit-notes')) return;
    const companyCode = String(body.companyCode ?? '');
    if (!req.integration!.writeCompanies.includes(companyCode)) throw new IntegrationError(403, 'COMPANY_NOT_AUTHORISED', 'This client may not create records for that company.');
    const type = String(body.type || '');
    if (!['customer', 'supplier'].includes(type)) throw bad('"type" must be customer or supplier.');
    const contactName = text(body.contactName, 'contactName', 200);
    if (!contactName) throw bad('"contactName" is required.');
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) throw bad('"amount" must be a positive amount in rands.');
    const reason = text(body.reason, 'reason', 500);
    if (!reason) throw bad('A "reason" is required for a credit note.');
    const date = dateOrNull(body.date, 'date') ?? null;
    const customerRef = type === 'customer' ? normalizeCustomerRef(body.customerRef) : null;
    if (type === 'customer' && customerRef === null) throw bad('"customerRef" (the customer\'s id) is required for a customer credit note.');
    await requireRelational('creditNotes');
    await idempotent(req, res, 'write.credit_note.create', 'credit-notes', null, async () => {
      let created: { id: number; creditNumber: string; rowVersion: number };
      try {
        created = await createCreditNote({ companyCode, type, contactName, date, amount, reason, notes: text(body.notes, 'notes', 1000) ?? null, customerRef } as any);
      } catch (err) { throw mapError(err) || err; }
      res.locals.targetType = 'credit_note'; res.locals.targetId = created.id;
      let out: unknown;
      try { out = { creditNote: creditNoteOut(await creditNoteRow(Number(created.id))) }; } catch { out = { creditNote: { id: Number(created.id), creditNumber: created.creditNumber }, partial: true }; }
      return { status: 201, body: out, committed: true };
    });
  }));

  // ── SUPPLIERS (shared master data: no company) ───────────────────────────
  const supplierPatch = (body: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const k of SUPPLIER_FIELDS) {
      const v = text(body[k], k, k === 'notes' || k === 'address' ? 1000 : 200);
      if (v !== undefined) out[k] = v;
    }
    if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(out.email))) throw bad('"email" is not a valid email address.');
    return out;
  };
  r.get('/suppliers/:id', op('write.supplier.get', async (req, res) => {
    requireOwnerWriter(req);
    const sid = id(req.params.id, 'supplier');
    res.locals.targetType = 'supplier'; res.locals.targetId = sid;
    const s = await supplierRow(sid);
    if (!s) throw notFound();
    res.json({ supplier: supplierOut(s) });
  }));
  r.post('/suppliers', requireScope('suppliers:write' as any), op('write.supplier.create', async (req, res) => {
    requireOwnerWriter(req);
    const body = bodyOf(req);
    onlyKeys(body, SUPPLIER_FIELDS, 'A supplier'); // never an account number
    if (await replayed(req, res, 'write.supplier.create', 'suppliers')) return;
    const patch = supplierPatch(body);
    if (!patch.name) throw bad('"name" is required.');
    await requireRelational('suppliers');
    const dup = await query(`SELECT id FROM rel_suppliers WHERE lower(trim(name)) = lower(trim($1)) LIMIT 1`, [patch.name]);
    if (dup.rowCount) throw new IntegrationError(409, 'POSSIBLE_DUPLICATE', 'A supplier with this name already exists.', { supplierId: Number(dup.rows[0].id) });
    await idempotent(req, res, 'write.supplier.create', 'suppliers', null, async () => {
      let created: { id: number; rowVersion: number };
      try { created = await createSupplier(patch as any); } catch (err) { throw mapError(err) || err; }
      res.locals.targetType = 'supplier'; res.locals.targetId = created.id;
      let out: unknown;
      try { out = { supplier: supplierOut(await supplierRow(Number(created.id))) }; } catch { out = { supplier: { id: Number(created.id) }, partial: true }; }
      return { status: 201, body: out, committed: true };
    });
  }));
  r.patch('/suppliers/:id', requireScope('suppliers:write' as any), op('write.supplier.update', async (req, res) => {
    requireOwnerWriter(req);
    const sid = id(req.params.id, 'supplier');
    res.locals.targetType = 'supplier'; res.locals.targetId = sid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion', ...SUPPLIER_FIELDS], 'A supplier change');
    if (await replayed(req, res, 'write.supplier.update', `suppliers/${sid}`)) return;
    const expected = version(body);
    const patch = supplierPatch(body);
    if (!Object.keys(patch).length) throw bad('Nothing to change.');
    if (patch.name === null) throw bad('"name" cannot be cleared.');
    await requireRelational('suppliers');
    if (!(await supplierRow(sid))) throw notFound();
    await idempotent(req, res, 'write.supplier.update', `suppliers/${sid}`, null, async () => {
      try { await updateSupplier(sid, expected, patch as any); } catch (err) { throw mapError(err) || err; }
      let out: unknown;
      try { out = { supplier: supplierOut(await supplierRow(sid)), changed: Object.keys(patch) }; } catch { out = { supplier: { id: sid }, partial: true }; }
      return { status: 200, body: out, committed: true };
    });
  }));

  // ── STOCK (shared master data: no company) ───────────────────────────────
  r.get('/inventory/:id', op('write.inventory.get', async (req, res) => {
    requireOwnerWriter(req);
    const iid = id(req.params.id, 'inventory item');
    res.locals.targetType = 'inventory'; res.locals.targetId = iid;
    const x = await inventoryRow(iid);
    if (!x) throw notFound();
    res.json({ item: inventoryOut(x) });
  }));
  r.post('/inventory/:id/adjust', requireScope('inventory:adjust' as any), op('write.inventory.adjust', async (req, res) => {
    requireOwnerWriter(req);
    const iid = id(req.params.id, 'inventory item');
    res.locals.targetType = 'inventory'; res.locals.targetId = iid;
    const body = bodyOf(req);
    onlyKeys(body, ['expectedVersion', 'delta', 'reason'], 'A stock adjustment');
    if (await replayed(req, res, 'write.inventory.adjust', `inventory/${iid}/adjust`)) return;
    const expected = version(body);
    const delta = Number(body.delta);
    if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1_000_000) throw bad('"delta" must be a non-zero number of units (negative to reduce stock).');
    if (!text(body.reason, 'reason', 300)) throw bad('A "reason" is required for a stock adjustment (it is recorded in the integration audit).');
    await requireRelational('inventory');
    const x = await inventoryRow(iid);
    if (!x) throw notFound();
    if (x.is_active === false) throw new IntegrationError(409, 'BUSINESS_RULE', 'This stock item is inactive.');
    if ((Number(x.stock_qty) || 0) + delta < 0) throw new IntegrationError(422, 'BUSINESS_RULE', `Stock cannot go below zero (on hand ${Number(x.stock_qty) || 0}, change ${delta}).`);
    await idempotent(req, res, 'write.inventory.adjust', `inventory/${iid}/adjust`, null, async () => {
      let result: { rowVersion: number; newStock: number };
      try { result = await adjustInventoryStock(iid, expected, delta); } catch (err) { throw mapError(err) || err; }
      let out: unknown;
      try { out = { item: inventoryOut(await inventoryRow(iid)), delta }; } catch { out = { item: { id: iid, stockOnHand: result.newStock }, partial: true }; }
      return { status: 200, body: out, committed: true };
    });
  }));
}
