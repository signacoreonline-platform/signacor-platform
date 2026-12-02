/**
 * Record-level relational business services for the critical chain:
 *   CUSTOMER -> QUOTE -> JOB -> INVOICE (incl. PRO-#####/INV-##### reuse
 *   from the SAME atomic pool, unchanged from documentNumbers.ts) -> PAYMENT
 *
 * These operate ONLY on the rel_* tables added by
 * database/migrations/007_relational_core.sql. They do not read or write
 * platform_state, and are safe to call regardless of the relational cutover
 * flags (see cutover.ts) — cutover only controls whether platformState.ts
 * defers to these tables; the tables themselves are always live and always
 * usable, e.g. by these services, by tests, or (once built — see handoff
 * "remaining work") by a future frontend.
 *
 * CONCURRENCY:
 *   - Row-level optimistic concurrency via `row_version` on every table:
 *     every update service takes an `expectedVersion` and does
 *     `UPDATE ... WHERE id = $1 AND row_version = $2`; a 0-row result means
 *     someone else changed the record first, and the caller gets a
 *     structured conflict, never a silent overwrite. This is scoped to the
 *     ONE row being changed — editing job A never blocks a concurrent edit
 *     to unrelated job B, unlike the platform_state single-blob revision
 *     token.
 *   - Document numbering reuses the EXISTING backend-atomic reservation
 *     system unchanged (backend/src/routes/documentNumbers.ts /
 *     reserveDocumentNumberWithClient) — this migration does not
 *     reimplement or duplicate that logic. PRO-#####/INV-##### continue to
 *     share the same pool exactly as before: finalizing a proforma consumes
 *     the SAME reservation, never mints a second number.
 *   - "Convert quote to job" and "same quote converted twice" reuse the
 *     EXISTING quote_conversions UNIQUE(quote_id) table unchanged.
 */
import { PoolClient } from 'pg';
import {
  parseMoneyCents, entryKindOf, planCreditNoteFundingTx, recordCreditNoteFundingTx, releaseCreditNotePaymentTx,
  reverseLedgerRowTx, assertReceiptHasNoCreditUseTx, assertOwnerDeletableTx, lockCustomerCreditTx, loadCustomerIndex,
  chainIdentityTx, creditNoteIdentity, Actor, resolveIdentity,
} from './customerCredit';
import pool from '../db/pool';
import { reserveDocumentNumberWithClient } from '../routes/documentNumbers';
import { restoreId } from './read';
// HISTORICAL PIECES PROTECTION (2026-08-25). The invoice writers below no
// longer read `pieces` straight off a source line — see EFFECTIVE_QTY_SQL.
// migration013Recovery owns the ONE algorithm that decides what a NULL piece
// count really means for a given line, and these are its two entry points for
// invoicing. Nothing in this file re-implements that matching.
import {
  resolveDocument013ForInvoicing, effectivePiecesByLineId, Document013Resolution,
} from './migration013Recovery';

export class ConcurrencyConflictError extends Error {
  constructor(public table: string, public id: number) {
    super(`${table} id=${id} was changed by someone else — refresh and retry.`);
    this.name = 'ConcurrencyConflictError';
  }
}
export class BusinessRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BusinessRuleError';
  }
}

/* 021 CUSTOMER LINKS. A document's stable customer link is the platform_state
   customer id, stored as text in customer_ref. Set right after the INSERT, in
   the same transaction, so no existing INSERT parameter list changes. An empty
   or missing ref leaves the column NULL (an unlinked document, exactly as
   before this migration). */
export function normalizeCustomerRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const t = String(raw).trim();
  if (!t) return null;
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(t)) throw new BusinessRuleError(`Customer reference "${t.slice(0, 40)}" is not valid.`);
  return t;
}
async function setCustomerRefTx(client: PoolClient, table: 'rel_quotes' | 'rel_jobs' | 'rel_invoices' | 'rel_credit_notes', id: number, raw: unknown): Promise<void> {
  const ref = normalizeCustomerRef(raw);
  if (ref === null) return;
  await client.query(`UPDATE ${table} SET customer_ref = $1 WHERE id = $2`, [ref, id]);
}
/** Conversion: the new document inherits its source document's link. */
async function copyCustomerRefTx(client: PoolClient, toTable: 'rel_jobs' | 'rel_invoices', toId: number, fromTable: 'rel_quotes' | 'rel_jobs', fromId: number | null): Promise<void> {
  if (fromId === null || fromId === undefined) return;
  await client.query(
    `UPDATE ${toTable} SET customer_ref = (SELECT customer_ref FROM ${fromTable} WHERE id = $2) WHERE id = $1 AND customer_ref IS NULL`,
    [toId, fromId]);
}
// STAGE 3 Phase 6 — createInvoiceForJob's legacy branch (a job that already
// carries an invoiceNum from historical/backfilled JSON data, or from an
// earlier partial relational write, but was never actually invoiced
// relationally) throws THIS distinct error type — never BusinessRuleError —
// specifically when adopting the job's existing invoice number would
// collide with a DIFFERENT invoice that already owns it. api.ts maps this
// to HTTP 409 with `type: 'legacy_conflict'` so callers can tell "this is
// blocked because of an un-migrated historical numbering collision" apart
// from an ordinary business-rule refusal (e.g. "already invoiced"). Never
// auto-resolved — always requires a human decision, same posture as
// backfill.ts's duplicate-source-id quarantine.
export class LegacyInvoiceConflictError extends Error {
  constructor(message: string, public detail?: Record<string, unknown>) {
    super(message);
    this.name = 'LegacyInvoiceConflictError';
  }
}

// ── POST-MIGRATION STABILIZATION (2026-08-24) — SHARED PATCH-VALUE NORMALISER ─
// Several colMap-driven updates below map a frontend field onto a DATE column
// (rel_jobs.due_date, rel_invoices.issue_date/due_date, rel_quotes.quote_date/
// valid_until). A cleared date input sends '' — which PostgreSQL rejects with
// 22007 invalid_datetime_format. That is neither a ConcurrencyConflictError nor
// a BusinessRuleError, so api.ts's handleServiceError mapped it to a bare
// `500 {error:'Internal error'}` — the SAME opaque failure users reported for
// quote saves, arriving on a different screen with no way to tell the two
// apart. Normalised at the one shared point every colMap loop already passes
// through, so clearing a date means NULL (what the UI implies) instead of a
// server error, and so no future colMap entry can reintroduce the same class of
// 500 by forgetting the coercion at its own call site.
const DATE_COLUMNS = new Set([
  'due_date', 'issue_date', 'invoice_date', 'invoice_due', 'quote_date', 'valid_until', 'payment_date', 'note_date', 'order_date',
]);
function normalizeColumnValue(col: string, value: any): any {
  if (DATE_COLUMNS.has(col) && (value === '' || value === undefined)) return null;
  return value;
}

// ── CUSTOMERS — simplest full CRUD, demonstrates row-level optimistic
//    concurrency end to end. ──────────────────────────────────────────────
export interface CustomerInput {
  companyName: string;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  vatNumber?: string | null;
  notes?: string | null;
}

// 2026-08-20 STAGE 2 fix (Phase 2/3 REST + read-layer integration audit):
// source_id for a FRESH record (never existed in JSON) is set to the SAME
// value as its own internal PK (as text), not an arbitrary 'rel-N' string.
// This was found during REST-endpoint testing: backend/src/relational/
// read.ts's restoreId() turns a numeric-looking source_id back into a JS
// number for GET /api/platform-state, so a source_id of the SHAPE 'rel-5'
// would come back from GET as the STRING "rel-5" while the REST create
// response returned the raw numeric PK (5, or "5" as pg's BIGINT string
// representation) — two different-looking values for what a caller would
// reasonably expect to be "the same id", for the same record, right after
// creating it. Using the PK itself (as text) for a fresh row's source_id
// makes GET and the REST create/update responses agree on the same id for
// every relationally-created record — exactly the same PK, string-shaped
// either way (a BIGINT column, so pg always returns it as a numeric
// string) — with zero risk of ever colliding with a BACKFILLED record's
// real historical id (those are large timestamp-derived numbers/floats
// from `Date.now()+Math.random()`-style JS ids, this migration's own
// BIGSERIAL sequences start at 1). Nothing about backfill.ts changes —
// this only affects rows created fresh through these services, after
// cutover, which never had a JSON id to preserve in the first place.
export async function createCustomer(input: CustomerInput): Promise<{ id: number; rowVersion: number }> {
  const res = await pool.query(
    `WITH new_id AS (SELECT nextval('rel_customers_id_seq') AS id)
     INSERT INTO rel_customers (id, source_id, company_name, contact_person, email, phone, address, vat_number, notes, legacy_data)
     SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, $6, $7, '{}'::jsonb FROM new_id
     RETURNING id, row_version`,
    [input.companyName, input.contactPerson ?? null, input.email ?? null, input.phone ?? null, input.address ?? null, input.vatNumber ?? null, input.notes ?? null]
  );
  return { id: res.rows[0].id, rowVersion: res.rows[0].row_version };
}

export async function updateCustomer(
  id: number,
  expectedVersion: number,
  patch: Partial<CustomerInput>
): Promise<{ rowVersion: number }> {
  const sets: string[] = [];
  const vals: any[] = [];
  const colMap: Record<string, string> = {
    companyName: 'company_name', contactPerson: 'contact_person', email: 'email',
    phone: 'phone', address: 'address', vatNumber: 'vat_number', notes: 'notes',
  };
  for (const [k, col] of Object.entries(colMap)) {
    if ((patch as any)[k] !== undefined) {
      vals.push((patch as any)[k]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (sets.length === 0) {
    const cur = await pool.query('SELECT row_version FROM rel_customers WHERE id = $1', [id]);
    if (cur.rowCount === 0) throw new BusinessRuleError(`customer ${id} not found`);
    return { rowVersion: cur.rows[0].row_version };
  }
  vals.push(id);
  const idIdx = vals.length;
  vals.push(expectedVersion);
  const verIdx = vals.length;
  const res = await pool.query(
    `UPDATE rel_customers SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW()
     WHERE id = $${idIdx} AND row_version = $${verIdx}
     RETURNING row_version`,
    vals
  );
  if (res.rowCount === 0) {
    const exists = await pool.query('SELECT id FROM rel_customers WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new BusinessRuleError(`customer ${id} not found`);
    throw new ConcurrencyConflictError('rel_customers', id);
  }
  return { rowVersion: res.rows[0].row_version };
}

// ── CREATE QUOTE ───────────────────────────────────────────────────────────
// BEGIN; reserve/validate document number; insert quote; insert quote
// items; COMMIT — exactly the shape described in the migration brief.
export interface QuoteLineInput {
  description: string; qty: number; unitPrice: number; unit?: string | null; inventoryItemId?: number | null;
  // migration 013 — see LINE_EXTRAS below.
  sqmL?: number | string | null; sqmW?: number | string | null; pieces?: number | string | null;
  cpId?: number | string | null; cpLinked?: boolean | null;
}
export interface CreateQuoteInput {
  companyCode: string;
  customerId?: number | null;
  /** 021: stable link to the platform_state customer (its `id`, as text). */
  customerRef?: string | null;
  customerNameRaw: string;
  lines: QuoteLineInput[];
  discountPct?: number;
  setupFee?: number;
  notes?: string | null;
  // POST-MIGRATION STABILIZATION (2026-08-24) — BUG 2 (quote information does
  // not carry through). Every field below already had a real rel_quotes column
  // (007_relational_core.sql) or gets one in migration 012 (quoteDate /
  // validUntil), and every one of them is captured by the Quote form — but
  // createQuote accepted NONE of them, so a quote created after cutover
  // persisted only company/customer/lines/discount/setupFee/notes. Contact
  // person, email, phone, address, VAT number, salesperson, reference, PO ref,
  // quote date and validity existed in the browser until the next reload and
  // then vanished — and, because convertQuoteToJob copies FROM these columns,
  // whatever was missing here was missing on the Job and Job Card too. Accepted
  // here (all optional, so existing callers are unaffected) rather than patched
  // in later by an edit, so the very first save is already complete.
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  vatNumber?: string | null;
  terms?: string | null;
  salesperson?: string | null;
  preparedBy?: string | null;
  poRef?: string | null;
  reference?: string | null;
  quoteDate?: string | null;
  validUntil?: string | null;
  status?: string | null;
  // migration 015 (2026-09-21) — OPTIONAL custom deposit percentage (0-100).
  // null/undefined means "no custom percentage": the standard deposit rules
  // apply (100% at/below R5,000, otherwise 80%). A printed payment term only;
  // it is deliberately absent from every total computed below.
  depositPct?: number | null;
}

export async function createQuote(input: CreateQuoteInput): Promise<{ id: number; quoteNumber: string; rowVersion: number }> {
  // Everything the caller can get wrong is checked BEFORE a transaction opens,
  // so a bad value is a readable refusal instead of a raw Postgres error the
  // client renders as "Internal error" — and no document number is burnt.
  if (!input.companyCode || !String(input.companyCode).trim()) {
    throw new BusinessRuleError('A company is required to create a quote.');
  }
  if (!input.customerNameRaw || !String(input.customerNameRaw).trim()) {
    throw new BusinessRuleError('A client name is required to create a quote.');
  }
  validateQuoteHeader(input);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCustomerExists(client, input.customerId);
    const quoteNumber = await reserveDocumentNumberWithClient(client, input.companyCode, 'quote');

    // migration 013: pieces x qty x unitPrice — the SAME formula the form uses.
    const subtotal = input.lines.reduce((s, l) => s + lineSubtotal(l.pieces, l.qty, l.unitPrice), 0);
    const discountPct = input.discountPct || 0;
    const discAmt = subtotal * (discountPct / 100);
    const setupFee = input.setupFee || 0;
    const afterDisc = subtotal - discAmt + setupFee;
    const vatAmount = afterDisc * 0.15;
    const total = afterDisc + vatAmount;

    const insertRes = await client.query(
      `WITH new_id AS (SELECT nextval('rel_quotes_id_seq') AS id)
       INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_id, customer_name_raw,
         contact_person, email, phone, address, vat_number, terms, salesperson, prepared_by, po_ref, reference,
         quote_date, valid_until, notes, setup_fee, discount_pct, subtotal, vat_amount, total, status, deposit_pct, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4,
         $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
         $15::date, $16::date, $17, $18, $19, $20, $21, $22, COALESCE($23, 'draft'), $24, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [quoteNumber, input.companyCode, input.customerId ?? null, input.customerNameRaw,
       input.contactPerson ?? null, input.email ?? null, input.phone ?? null, input.address ?? null,
       input.vatNumber ?? null, input.terms ?? null, input.salesperson ?? null, input.preparedBy ?? null,
       input.poRef ?? null, input.reference ?? null,
       input.quoteDate || null, input.validUntil || null,
       input.notes ?? null, setupFee, discountPct, subtotal, vatAmount, total, input.status || null,
       // migration 015: validateQuoteHeader has already normalised this to
       // either a 0-100 number or null (and REFUSED anything else), so the
       // bind is the validated value, never the caller's raw input.
       input.depositPct ?? null]
    );
    const quoteId = insertRes.rows[0].id;
    const quoteRowVersion = insertRes.rows[0].row_version;
    await setCustomerRefTx(client, 'rel_quotes', quoteId, input.customerRef);

    for (let i = 0; i < input.lines.length; i++) {
      const l = input.lines[i];
      const qty = Number(l.qty) || 0;
      const unitPrice = Number(l.unitPrice) || 0;
      // Same resolveInventoryRef() fix as replaceQuoteLinesTx — createQuote had
      // the identical raw-itemId-into-a-FK-column defect (BUG 3 root cause #1).
      const inv = await resolveInventoryRef(client, l.inventoryItemId);
      const ex = lineExtras(l as any);
      await client.query(
        `INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, unit, subtotal, inventory_item_id, inventory_source_id,
           sqm_l, sqm_w, pieces, complete_product_source_id, complete_product_linked, legacy_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, '{}'::jsonb)`,
        [quoteId, i, sanitizeText(l.description) ?? null, qty, unitPrice, sanitizeText(l.unit) ?? null,
         lineSubtotal(l.pieces, qty, unitPrice), inv.fk, inv.sourceId,
         ex.sqmL, ex.sqmW, ex.pieces, ex.cpId, ex.cpLinked]
      );
    }

    await client.query('COMMIT');
    return { id: quoteId, quoteNumber, rowVersion: quoteRowVersion };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── CONVERT QUOTE -> JOB ────────────────────────────────────────────────────
// BEGIN; lock/check quote; ensure not already converted; reserve SNS
// atomically (reusing quote_conversions' UNIQUE(quote_id) exactly as
// documentNumbers/quoteConversions already enforce for the JSON path);
// insert job; record quote->job relationship; COMMIT.
//
// STAGE 3 (2026-08-20): extended to reproduce index.html's
// handleConvertToJob side effect of inventory deduction inside this SAME
// transaction, closing the gap where the relational conversion path
// silently skipped it. Reproduced exactly as audited, not redesigned:
//   - deduction: sum each linked inventory item's consumed qty across the
//     quote's lines, floor the resulting stock at 0 (Math.max(0, ...)).
//
// 2026-08-21 PURCHASE ORDER MIGRATION POLICY CHANGE: this function USED TO
// also auto-generate one purchase order per distinct low-stock supplier
// group in the same transaction (reproducing the old JSON
// handleConvertToJob behavior verbatim). That business rule has been
// deliberately REMOVED, not merely disabled — a quote being converted to a
// job (or inventory dropping below its reorder point as a result) no
// longer creates a Purchase Order automatically, under any circumstance.
// Purchasing is now always a separate, manual, optional user decision (see
// createPurchaseOrder below, and index.html's new "Create Purchase Order"
// action on the Job detail view) — never an automatic side effect of
// converting a quote. Inventory deduction itself is UNCHANGED; only the
// auto-PO half of the old side effect is gone. The transaction shape is
// now exactly: BEGIN -> claim quote conversion -> reserve SNS -> create job
// -> create job items -> perform valid inventory deduction -> mark quote
// converted -> COMMIT — no purchase-order writes anywhere in it.
export interface InventoryAdjustment { itemId: number; sourceId: number | string; consumed: number; newStock: number }

export async function convertQuoteToJob(quoteId: number): Promise<{
  jobId: number;
  jobNumber: string;
  jobRowVersion: number;
  quoteRowVersion: number;
  inventoryAdjustments: InventoryAdjustment[];
}> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const quoteRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1 FOR UPDATE', [quoteId]);
    if (quoteRes.rowCount === 0) throw new BusinessRuleError(`quote ${quoteId} not found`);
    const quote = quoteRes.rows[0];
    if (quote.converted_job_id) {
      throw new BusinessRuleError(`quote ${quoteId} (${quote.quote_number}) has already been converted to job id ${quote.converted_job_id}`);
    }

    // Reuse the SAME cross-database uniqueness guarantee the JSON path
    // relies on (quote_conversions UNIQUE(quote_id)) so a quote can never be
    // converted twice even under concurrent relational + JSON activity
    // during the transition period.
    let jobNumber: string;
    try {
      jobNumber = await reserveDocumentNumberWithClient(client, 'ALL', 'job');
      await client.query(`INSERT INTO quote_conversions (quote_id, job_number) VALUES ($1, $2)`, [`rel:${quoteId}`, jobNumber]);
    } catch (err: any) {
      if (err && err.code === '23505') {
        throw new BusinessRuleError(`quote ${quoteId} already has an in-flight/duplicate conversion attempt`);
      }
      throw err;
    }

    const lineItemsRes = await client.query('SELECT * FROM rel_quote_line_items WHERE quote_id = $1 ORDER BY line_index', [quoteId]);

    // ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 2 ROOT CAUSE ─────────
    // "Quote information does not fully carry to the Job / Job Card."
    //
    // This INSERT used to copy only company/customer/description/value/
    // setup_fee/discount_pct/notes. Every OTHER quote identity field —
    // contact_person, email, phone, address, vat_number, salesperson,
    // prepared_by, po_ref, reference — was dropped, even though rel_jobs has
    // had a real column for each of them since 007_relational_core.sql. Because
    // a converted job's legacy_data is '{}', read.ts's `?? legacyBase(r).x`
    // fallbacks had nothing to fall back TO, so those fields hydrated as null
    // forever. The frontend masked this on the Job detail screen (which reads
    // contact/email/tel/address/vatNum live off the SOURCE QUOTE, not the job),
    // which is exactly why it went unnoticed — but the Job Card, the invoice
    // builders, and anything reading job.contact/email/address got blanks.
    //
    // `description` is now the quote's own description-bearing text when it has
    // one, and only falls back to the historic "From Quote <num>" label when it
    // does not — the label was previously unconditional, discarding whatever
    // the quote actually described.
    //
    // Nothing about numbering, the conversion guard, inventory deduction or the
    // no-auto-PO policy changes here — this adds columns to one INSERT.
    const derivedDesc = (() => {
      const lineDescs = lineItemsRes.rows
        .map((l: any) => (l.description == null ? '' : String(l.description).trim()))
        .filter(Boolean)
        .slice(0, 2)
        .join(', ');
      return lineDescs
        ? `From Quote ${quote.quote_number} — ${lineDescs}`
        : `From Quote ${quote.quote_number}`;
    })();

    const jobRes = await client.query(
      `WITH new_id AS (SELECT nextval('rel_jobs_id_seq') AS id)
       INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_id, customer_name_raw,
         contact_person, email, phone, address, vat_number,
         salesperson, prepared_by, po_ref, reference,
         description, status, stage, value, quote_id, quote_number_raw, setup_fee, discount_pct, notes, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4,
         $5, $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, 'quote_approved', 4, $15, $16, $17, $18, $19, $20, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [jobNumber, quote.company_code, quote.customer_id, quote.customer_name_raw,
       quote.contact_person, quote.email, quote.phone, quote.address, quote.vat_number,
       quote.salesperson, quote.prepared_by, quote.po_ref, quote.reference,
       derivedDesc, quote.total, quoteId, quote.quote_number,
       quote.setup_fee, quote.discount_pct, quote.notes]
    );
    const jobId = jobRes.rows[0].id;
    const jobRowVersion = jobRes.rows[0].row_version;
    await copyCustomerRefTx(client, 'rel_jobs', jobId, 'rel_quotes', quoteId);

    for (const l of lineItemsRes.rows) {
      await client.query(
        `INSERT INTO rel_job_line_items (job_id, line_index, description, qty, unit_price, unit, subtotal, inventory_item_id, inventory_source_id,
           sqm_l, sqm_w, pieces, complete_product_source_id, complete_product_linked, legacy_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [jobId, l.line_index, l.description, l.qty, l.unit_price, l.unit, l.subtotal,
         l.inventory_item_id, l.inventory_source_id,
         // migration 013: the quote line's dimensions, piece count and
         // complete-product link are the Job Card's specification — carried
         // across as real columns now, not smuggled through legacy_data.
         l.sqm_l, l.sqm_w, l.pieces, l.complete_product_source_id, l.complete_product_linked,
         // Carry the QUOTE line's legacy_data across verbatim so per-line
         // extras the relational schema does not model (sqmL/sqmW/pQty/
         // sizeText/cpLinked — the sizing fields the printed Job Card reads via
         // lineSizeText()) survive conversion instead of being replaced with an
         // empty object, which is what silently blanked the Job Card's
         // dimension line for every relationally-converted job.
         (() => {
           // Carry the quote line's legacy extras (sqmL/sqmW/pQty/sizeText/
           // cpLinked — what the printed Job Card's lineSizeText() reads) but
           // NEVER its `id`: read.ts spreads legacyBase(l) before overlaying the
           // modelled columns, so an inherited id would surface on the job line
           // as an identity it never had.
           const src = l.legacy_data && typeof l.legacy_data === 'object' && !Array.isArray(l.legacy_data) ? { ...l.legacy_data } : {};
           delete (src as any).id;
           return src;
         })()]
      );
    }

    // ── Inventory deduction (Stage 3) ─────────────────────────────────────
    const consumption = new Map<number, number>();
    for (const l of lineItemsRes.rows) {
      if (l.inventory_item_id != null) {
        consumption.set(l.inventory_item_id, (consumption.get(l.inventory_item_id) || 0) + Number(l.qty || 0));
      }
    }
    const inventoryAdjustments: InventoryAdjustment[] = [];
    for (const [invItemId, consumed] of consumption.entries()) {
      if (consumed <= 0) continue;
      const invRes = await client.query('SELECT id, source_id, stock_qty FROM rel_inventory_items WHERE id = $1 FOR UPDATE', [invItemId]);
      if (invRes.rowCount === 0) continue; // referenced item no longer exists — matches the JSON .map()'s forgiving skip-if-not-found behavior
      const invRow = invRes.rows[0];
      const newStock = Math.max(0, Number(invRow.stock_qty) - consumed);
      await client.query(
        `UPDATE rel_inventory_items SET stock_qty = $1, row_version = row_version + 1, updated_at = NOW() WHERE id = $2`,
        [newStock, invItemId]
      );
      inventoryAdjustments.push({ itemId: invItemId, sourceId: restoreId(invRow.source_id), consumed, newStock });
    }

    // 2026-08-21 PURCHASE ORDER MIGRATION POLICY CHANGE: the automatic
    // low-stock PO generation that used to run here (one PO per distinct
    // low-stock supplier group, re-scanning ALL inventory post-deduction)
    // has been deliberately REMOVED — see this function's header comment.
    // If stock is now low after deduction, that's it: no PO is created.
    // Any low-stock indication in the UI is informational only; purchasing
    // is a separate, manual, optional action (createPurchaseOrder below).

    // STAGE 3 FIX: converted_job_id (the FK) was already being set, but
    // read.ts's buildQuotesJson renders convertedJobId from
    // converted_job_source_id (TEXT) — which this UPDATE never populated,
    // so a freshly-converted quote's convertedJobId always rendered as null
    // via GET /api/platform-state (silently falling through to
    // legacyBase(r).convertedJobId, also null for a non-backfilled quote).
    // Fresh jobs always have source_id === their own id as text (the
    // Stage 2 id-consistency convention), so jobId::text is exactly right.
    // POST-MIGRATION STABILIZATION (2026-08-24) — BUG 3 ROOT CAUSE #2: this
    // UPDATE bumps the QUOTE's row_version, but the function (and therefore
    // POST /quotes/:id/convert-to-job) never told the caller the new value. The
    // frontend consequently kept the pre-conversion `_relRowVersion` on that
    // quote, so the NEXT edit or status change on it sent a stale
    // expectedVersion and came back 409 stale_record — for a conflict the user
    // had caused entirely by themselves, one action earlier. And because a
    // purely relational write never bumps platform_state's `_autoSavedAt`, the
    // 30s poll's staleness check can't heal it either: the quote stays
    // unsaveable for the rest of the session. Returned now, and applied by the
    // frontend, so the client's version tracks the server's.
    const quoteUpdRes = await client.query(
      `UPDATE rel_quotes SET status = 'converted', converted_job_id = $1::bigint, converted_job_source_id = $1::text, row_version = row_version + 1, updated_at = NOW() WHERE id = $2 RETURNING row_version`,
      [jobId, quoteId]
    );
    const quoteRowVersion = quoteUpdRes.rows[0].row_version;

    // ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 6, second vector ─────
    // The JSON conversion path always relinked a pre-existing quote invoice
    // onto the new job (index.html: `{...i, reference:jobNum, jobId, jobNum}`),
    // but the relational path never did — convertQuoteToJob touched
    // rel_invoices nowhere. So a quote that had already been finalised to an
    // invoice (finalizeProformaToInvoice) produced, after conversion, an
    // invoice with no job link and no `reference`: invisible to
    // getJobManualInvoice(), which is the lookup the "reuse the existing manual
    // invoice instead of creating a second one" rule depends on. The job would
    // later mint a SECOND invoice number for work already invoiced — the same
    // duplicate class as INV-00099, arriving by a different route. Relinked
    // here, in the same transaction as the conversion, matching the JSON path's
    // long-standing behavior. COALESCE/NULLIF so a manually-typed reference is
    // never overwritten.
    await client.query(
      `UPDATE rel_invoices
         SET job_id = $1, job_number_raw = $2, reference = COALESCE(NULLIF(reference, ''), $2)
       WHERE quote_id = $3 AND job_id IS NULL AND COALESCE(status, '') <> 'void'`,
      [jobId, jobNumber, quoteId]
    );

    // ── CHAIN PAYMENT STATUS (2026-09-07) ──────────────────────────────────
    // A new member of a transaction chain must be born knowing what has already
    // been paid against that transaction. Without this a deposit taken on the
    // quote BEFORE conversion/invoicing left the new job at invoice_status
    // 'pending' and the new invoice at 'sent' — reported as wholly unpaid on
    // the Jobs list and the Accounting list — while the very same invoice's
    // detail view correctly showed the deposit and a reduced balance. The money
    // was never wrong; only the two status columns were, and they are what
    // those lists read.
    //
    // recomputeOwnerPaymentStatus is chain-aware, so this ONE call settles the
    // job AND every invoice in its chain from the same total. It reads payments
    // only for their amounts, creates and alters nothing, and deliberately does
    // not bump row_version — so the jobRowVersion returned alongside stays valid
    // and no open editor is handed a spurious 409.
    await settleNewChainMemberPaymentStatusTx(client, 'job', jobId);

    await client.query('COMMIT');
    return { jobId, jobNumber, jobRowVersion, quoteRowVersion, inventoryAdjustments };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── CREATE JOB (standalone, not from a quote) ───────────────────────────────
// POST-MIGRATION STABILIZATION (2026-08-24) — FRONTEND AUDIT (BUG 8), JOBS /
// CREATE. Until now the ONLY way a rel_jobs row could come into existence was
// convertQuoteToJob. But the Jobs page has always had its own "➕ Add New Job"
// action for work that never went through a quote (a walk-in, a callout, an
// internal job), and that path was never wired relationally — it pushed a job
// into local state and left the debounced JSON autosave to persist it. With
// "jobs" cut over, platformState.ts strips the section from every JSON save, so
// the job appeared in the list, survived until the next reload, and then was
// simply gone. No error, no record, nothing to recover: the exact silent-loss
// class this migration exists to eliminate, and the last one still open.
//
// Deliberately minimal and consistent with every sibling create in this file:
// the SNS-##### number comes from the same atomic reservation
// (reserveDocumentNumberWithClient, docType 'job') convertQuoteToJob already
// uses — never a client-side max()+1 — and the row is written in one
// transaction with legacy_data '{}'. It creates no quote link, no invoice, no
// inventory movement and no purchase order: a standalone job is exactly that.
export interface CreateJobInput {
  companyCode: string;
  customerId?: number | null;
  /** 021: stable link to the platform_state customer (its `id`, as text). */
  customerRef?: string | null;
  customerNameRaw: string;
  description?: string | null;
  status?: string | null;
  stage?: number | null;
  value?: number;
  notes?: string | null;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  vatNumber?: string | null;
  reference?: string | null;
  salesperson?: string | null;
  dueDate?: string | null;
}
export async function createJob(input: CreateJobInput): Promise<{ id: number; jobNumber: string; rowVersion: number }> {
  if (!input.customerNameRaw || !String(input.customerNameRaw).trim()) {
    throw new BusinessRuleError('"customerNameRaw" (the client) is required to create a job');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const jobNumber = await reserveDocumentNumberWithClient(client, 'ALL', 'job');
    const res = await client.query(
      `WITH new_id AS (SELECT nextval('rel_jobs_id_seq') AS id)
       INSERT INTO rel_jobs (id, source_id, job_number, company_code, customer_id, customer_name_raw,
         contact_person, email, phone, address, vat_number, reference, salesperson,
         description, status, stage, value, notes, due_date, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4,
         $5, $6, $7, $8, $9, $10, $11,
         $12, COALESCE($13, 'lead'), COALESCE($14, 0), $15, $16, $17::date, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [jobNumber, input.companyCode, input.customerId ?? null, String(input.customerNameRaw).trim(),
       input.contactPerson ?? null, input.email ?? null, input.phone ?? null, input.address ?? null,
       input.vatNumber ?? null, input.reference ?? null, input.salesperson ?? null,
       input.description ?? null, input.status || null,
       Number.isFinite(Number(input.stage)) ? Number(input.stage) : null,
       Number(input.value) || 0, input.notes ?? null, input.dueDate || null]
    );
    await setCustomerRefTx(client, 'rel_jobs', res.rows[0].id, input.customerRef);
    await client.query('COMMIT');
    return { id: res.rows[0].id, jobNumber, rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── CREATE INVOICE (for a job) ──────────────────────────────────────────────
// BEGIN; validate/reserve INV; insert invoice; insert invoice items; link
// job/quote; COMMIT.
//
// STAGE 3 Phase 6 — LEGACY INVOICE BRANCH: a job whose invoice_num is
// already set (from historical JSON — e.g. a job invoiced before Stage 3
// existed, backfilled with invoiceNum populated but invoiceCreated=false —
// or from an earlier partial relational write) used to unconditionally
// refuse via BusinessRuleError, with no relational-safe way to actually
// invoice it. That is fixed below: if invoice_created is already true, the
// old refusal still applies unchanged (genuinely already invoiced). If not,
// this function safely ADOPTS the job's existing invoice_num — never mints
// a fresh one, never renumbers, never silently overwrites another invoice's
// number — by relinking the matching rel_invoices row if one already
// exists (job_id NULL or already this job), or creating exactly one new
// rel_invoices row using that EXACT number if none exists yet. If the
// number already belongs to a DIFFERENT job's invoice, this is a genuine
// historical numbering collision and is refused with a structured
// LegacyInvoiceConflictError (-> HTTP 409 `legacy_conflict`) rather than
// silently reassigned — the same "never auto-resolve a historical
// collision" posture backfill.ts uses for duplicate source ids.
// 2026-08-23 (production cutover repair — JOB FINANCIAL + LIFECYCLE REPAIR):
// this function used to unconditionally set `status = 'invoiced', stage = 9`
// on EVERY call, regardless of the job's actual current stage. That is only
// correct when the job has already organically reached the invoice-ready
// point of its own workflow (Installation, stage 7, or later — the SAME
// threshold index.html's JobDetail "Create Invoice" button and
// getPendingJobInvoices() already use to decide a job is "invoice-ready").
// index.html deliberately ALSO offers an earlier "Create Invoice Now —
// without waiting for the job to reach the Installation stage" action
// (QuotesPage, for a quote's linked job) for genuine early-invoicing needs.
// Calling that intentional feature on a job still at, say, Quote Approved
// (stage 4) used to jump `stage` straight to 9 (Invoiced) as a side effect —
// fabricating Deposit Received / In Production / Installation / Completed
// as already done, none of which had actually happened. Those are
// event-driven facts (a real payment for Deposit Received; a real
// user-driven advanceStage click for the rest) and must never be implied
// merely by an invoice existing. INVOICE LINKAGE (invoice_num/invoice_date/
// invoice_created/invoice_status, and the rel_invoices row itself, plus its
// job_id foreign key) is UNCONDITIONAL and unchanged below — only the
// stage/status bump is now conditional on the job already being at or past
// INSTALL_STAGE. A job invoiced early keeps its true current stage and
// continues its normal lifecycle from there; a job invoiced once it has
// genuinely reached Installation/Completed still gets the SAME one-step
// jump straight to Invoiced this function always intentionally provided
// (skipping a separate manual "Completed" click was already, and remains,
// the deliberate design — see BASE_LOCKED_STAGES in index.html, which locks
// stage 9 from ever being reached via the manual "Advance" button at all).
// POST-MIGRATION STABILIZATION (2026-08-24): shared writer for an invoice's
// lines derived from a job.
//
// A job converted from a quote always has rel_job_line_items. A job created
// DIRECTLY (createJob — the Jobs page's "Add New Job", which has no line-item
// editor) has none, and its invoice was therefore written with zero lines and
// rendered as R0.00 on every screen: the same "invoice with no value" symptom
// the duplicate-INV report was about, arriving through a different path.
//
// When the job has no lines, one line is synthesised from the job's own
// description and value so the invoice states the amount the job actually
// carries. rel_jobs.value is VAT-INCLUSIVE (convertQuoteToJob stores the
// quote's total, and updateQuoteWithJobSync computes afterDisc * 1.15), while
// an invoice line's unit_amount is VAT-EXCLUSIVE and the '15%' tax_type adds
// the VAT back — so the value is divided by 1.15 here to avoid charging VAT
// twice. A zero-value job still produces no line, exactly as before.

// ── JOB/QUOTE -> INVOICE FINANCIAL CONSISTENCY REPAIR (2026-08-25) ──────────
//
// CONFIRMED PRODUCTION DEFECT (Audio Access — SQ-00108 / SNS-00110 /
// INV-00103). An invoice derived from a job or a quote used to be written as
// a plain `qty x unit_price` copy of the source lines. That silently dropped
// EVERY other component of the document's commercial value:
//
//   * `pieces` (migration 013)  — the piece count. `lineSubtotal()` below is
//     THE line formula for quotes and jobs: pieces x qty x unitPrice. Copying
//     only qty x unit_price under-billed every multi-piece line by a factor of
//     `pieces`. On SNS-00110 (5 lines, pieces=2) that turned a R7,300.27 job
//     into a R3,506.39 invoice.
//   * `setup_fee`   — the job/quote carries it as a document-level column and
//     it was never represented on the invoice at all.
//   * `discount_pct`— likewise; an invoice for a discounted job was billed at
//     the UNDISCOUNTED line total, i.e. the customer was over-charged.
//
// The representation used here is NOT invented: it is the convention
// index.html's own Quote -> Invoice action (createInvoiceFromQuote) has always
// used on the JSON side — "discount/setup fee reproduced as their own
// adjustment lines so the invoice subtotal, VAT and total match the quote
// precisely (subtotal - discAmt + setupFee, then *1.15)". This makes the
// relational path agree with the JSON path instead of diverging from it.
//
// WHY `pieces` IS FOLDED INTO THE INVOICE LINE'S qty AND NEEDS NO MIGRATION
//   rel_invoice_line_items is an ACCOUNTING line, not a production or
//   inventory row. It has no inventory_item_id, no unit, no dimensions — by
//   design (007_relational_core.sql). Nothing derives stock consumption,
//   payments, job data or quote data from it:
//     - inventory is consumed once, at convertQuoteToJob, from
//       rel_job_line_items (which keeps pieces and qty separate, exactly as
//       lineSubtotal's contract requires);
//     - payments are their own rel_payments rows with their own amounts;
//     - the printed/emailed invoice (index.html buildManualInvoiceHtml) and
//       every total in the app read qty x unitAmount and nothing else;
//     - invoice editing (replaceInvoiceLinesTx) round-trips {qty, unitAmount}
//       verbatim, so an edited line stays exactly what it displays.
//   Folding pieces into qty therefore changes no other subsystem, keeps
//   unit_amount the TRUE unit price (so the invoice still reads honestly as
//   "N @ R x"), and makes qty x unit_amount identical to
//   lineSubtotal(pieces, qty, unitPrice) by construction. A NULL or
//   non-positive `pieces` reads as 1 — the same rule lineSubtotal applies —
//   so every historical line prices EXACTLY as it does today.
//   Note this is deliberately the opposite decision to rel_job_line_items /
//   rel_quote_line_items, where pieces and qty MUST stay separate because the
//   spec line and inventory consumption both depend on them individually.

// 2026-08-25 — HISTORICAL PIECES PROTECTION. The billed quantity is no longer
// read from `sl.pieces` alone. A NULL there means one of two completely
// different things: "this line never had a piece count" (1 is correct) or "this
// line's piece count predates migration 013's column" (1 is a factor-of-N
// under-charge, and the real value is still recoverable). Only
// migration013Recovery can tell those apart, so the effective piece count is
// now RESOLVED by that module and passed in per line — see
// resolveDocument013ForInvoicing. The multiplication still happens in SQL, in
// exact NUMERIC, never in JS float: the resolved count arrives as a ::numeric
// parameter and Postgres multiplies it by the source line's own qty.
//
// The confirmed production case this closes is SQ-00150 -> INV-00111: a line of
// 4 pieces x qty 2 x R1,600 stored with pieces NULL, invoiced as 1 x 2 x R1,600.
const EFFECTIVE_QTY_SQL = '($4::numeric * sl.qty)';

/** Money rounded to the 4 decimal places rel_invoice_line_items.unit_amount stores,
 *  so what this function computes and what the database keeps can never disagree. */
function roundMoney4(n: number): number {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Money rounded to CENTS — the precision a document is actually issued and paid
 * at. `Math.round(n * 100) / 100` is already this codebase's cent convention
 * (src/db/fixDiazStatementJuly2026.ts's `round2`, and the `money()` helper in
 * each of the three src/scripts repairs); this names it once so a comparison
 * cannot quietly use a different one.
 *
 * 2026-08-27 — WHY THIS EXISTS. A line total is stored at 4 dp and VAT is a
 * multiplication, so a document's raw arithmetic can carry a fraction of a cent
 * that the customer is never billed: INV-00117's lines come to
 * 6351.59375, and the invoice issued to the customer says R6,351.59. Comparing
 * a R6,351.59 payment against the RAW 6351.59375 makes a fully-settled invoice
 * read 'partial' on a shortfall of R0.00375 — money that does not exist at any
 * precision a bank can transfer. Both sides of a payment-status comparison are
 * therefore reduced to cents first: the customer owes the cent figure, and pays
 * a cent figure.
 *
 * This is deliberately NOT a tolerance. A tolerance of half a cent would also
 * forgive a genuine one-cent shortfall whenever the raw total happens to round
 * UP (raw 6351.595 -> billed R6,351.60, paid R6,351.59 is a real cent short,
 * and must stay 'partial'). Rounding both sides keeps that case correct.
 */
function toCents(n: number): number {
  // 2026-09-22 (ONE-CENT RECONCILIATION): delegates to the decimal-safe
  // converter below. Math.round(n*100)/100 rounds the BINARY approximation, so
  // toCents(132.825) came out 132.82 (132.825*100 === 13282.499999999998) —
  // the helper written to make comparisons cent-precise was itself a source of
  // cent drift. Same name, same signature, same rand-denominated return.
  return sgrRands(sgrToCents0(n));
}

/* ╔═══════════════════════════════════════════════════════════════════════════╗
   ║  SGR CANONICAL CENTS — backend mirror (2026-09-22)                        ║
   ╚═══════════════════════════════════════════════════════════════════════════╝
   BEGIN SGR-CANONICAL-CENTS

   Byte-for-byte the same rule index.html applies, for the same reason: money is
   an INTEGER NUMBER OF CENTS, produced by ONE pipeline, and both status
   projections read that one integer.

     lineAmountCents = round(qty x unit_amount)        per DISPLAYED line
     subtotalCents   = SUM(lineAmountCents)
     vatCents        = round(taxable lines x 15 / 100) ONCE, never per line
     totalCents      = subtotalCents + vatCents

   Rounding is HALF AWAY FROM ZERO, on the DECIMAL, and symmetric — a discount
   is stored as a NEGATIVE line, so -0.005 must round to -0.01 exactly as +0.005
   rounds to +0.01. JavaScript's Math.round is asymmetric at the negative half
   and is never used for money here.

   Line quantities and amounts are NUMERIC(14,4); a value is resolved to an
   exact integer number of 1e-4 units and the product taken in INTEGER space
   (1e-8 units) before the single rounding to cents, so no double rounding and
   no float can enter. Exact for any line extension up to about R10,000,000.

   NOT A TOLERANCE. Settlement is exact integer equality on cents: paying
   totalCents settles, paying totalCents-1 leaves one cent outstanding.
   SOURCE_TOTAL_TOLERANCE is a DIFFERENT thing — source-document reconciliation,
   not payment settlement — and is deliberately left at 0.05.
   ─────────────────────────────────────────────────────────────────────────── */

/** A money/quantity value as an exact integer number of 1e-4 units — the
 *  precision NUMERIC(14,4) stores. `toFixed(4)` is the correctly-rounded
 *  DECIMAL string of the double, which strips the binary residue. */
export function sgrToUnits4(n: unknown): number {
  if (n === null || n === undefined || n === '') return NaN;
  const x = Number(n);
  if (!Number.isFinite(x)) return NaN;
  const str = x.toFixed(4);
  const neg = str.charCodeAt(0) === 45;
  const b = neg ? str.slice(1) : str;
  const dot = b.indexOf('.');
  const u = Number(b.slice(0, dot)) * 10000 + Number(b.slice(dot + 1));
  if (!Number.isSafeInteger(u)) return NaN;
  return neg ? -u : u;
}

/** Integer division, HALF AWAY FROM ZERO — symmetric for negative amounts. */
export function sgrDivRound(a: number, den: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(den) || den <= 0) return NaN;
  const neg = a < 0;
  const m = neg ? -a : a;
  const q = (m - (m % den)) / den;
  const out = q + ((m % den) * 2 >= den ? 1 : 0);
  return neg ? -out : out;
}

/** round(base x num / den), in exact integer arithmetic, half away from zero. */
export function sgrMulDivRound(base: number, num: number, den: number): number {
  if (!Number.isFinite(base) || !Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return NaN;
  const neg = (base < 0) !== (num < 0);
  const p = Math.abs(base) * Math.abs(num);
  if (!Number.isSafeInteger(p)) return NaN;
  const out = sgrDivRound(p, den);
  return neg ? -out : out;
}

/** A single money value in cents; NaN for a failed parse. */
export function sgrToCents(n: unknown): number {
  const u = sgrToUnits4(n);
  return Number.isFinite(u) ? sgrDivRound(u, 100) : NaN;
}
/** Same, with a failed parse reading as 0 (the `Number(x) || 0` contract). */
export function sgrToCents0(n: unknown): number {
  const c = sgrToCents(n);
  return Number.isFinite(c) ? c : 0;
}
/** Cents back to a rand amount. */
export function sgrRands(cents: number): number {
  return Number.isFinite(cents) ? cents / 100 : 0;
}

/** A DISPLAYED line extension in cents: qty x unit_amount, multiplied in
 *  integer 1e-8 space and rounded exactly once. */
export function sgrExtCents(qty: unknown, unitAmount: unknown): number {
  const q = sgrToUnits4(qty === null || qty === undefined || qty === '' ? 1 : qty);
  const u = sgrToUnits4(unitAmount === null || unitAmount === undefined || unitAmount === '' ? 0 : unitAmount);
  if (!Number.isFinite(q) || !Number.isFinite(u)) return 0;
  const p = q * u;
  if (Number.isSafeInteger(p)) return sgrDivRound(p, 1000000);
  return sgrToCents0((q / 10000) * (u / 10000));
}

/** THE canonical money of an invoice, in cents, from its own line rows —
 *  each displayed line extension rounded to cents, VAT taken ONCE over the
 *  taxable lines. Which lines are taxable is unchanged (tax_type === '15%')
 *  and the rate is unchanged (15%). */
export function sgrInvoiceCentsFromRows(
  rows: Array<{ qty: unknown; unit_amount: unknown; tax_type?: unknown }>
): { subC: number; taxBaseC: number; vatC: number; totalC: number } {
  let subC = 0, taxBaseC = 0;
  for (const l of rows || []) {
    const c = sgrExtCents(l.qty, l.unit_amount);
    subC += c;
    if (l.tax_type === '15%') taxBaseC += c;
  }
  const vatC = sgrMulDivRound(taxBaseC, 15, 100) || 0;
  return { subC, taxBaseC, vatC, totalC: subC + vatC };
}
/* ── VERIFIED LEGACY SYSTEM-GENERATED ROUNDING SETTLEMENT (2026-09-22) ────
 *  The server-side half of the audited historical exception. See index.html's
 *  block of the same name for the full rationale.
 *
 *  A HISTORICAL invoice can sit a cent short of its own issued total because
 *  the OLD platform asked for a cent less than the document stated, and the
 *  customer paid exactly what they were asked. The invoice and its VAT are
 *  left untouched; only the settlement STATUS is reconciled.
 *
 *  THIS IS NOT A ONE-CENT TOLERANCE. Nothing is forgiven on the strength of its
 *  size. The marker must still name this EXACT payable, this EXACT paid total
 *  and this EXACT residual; one cent of movement on either side and it stops
 *  applying on the very next recompute, automatically.
 *
 *  NORMAL RUNTIME NEVER CREATES ONE. Nothing in this file — no payment save,
 *  invoice save, job save, quote save, status recompute or invoice
 *  synchronisation — writes this key. The ONLY writer in the whole codebase is
 *  src/scripts/reconcile-historical-settlement.ts, under an explicit --apply.
 *  A future genuine R0.01 short payment can therefore never be reclassified as
 *  legacy by anything the application does on its own.
 *
 *  The marker lives in rel_invoices.legacy_data — the SAME additive JSONB
 *  column writeQuoteInvoiceLinesTx already records commercialLineSource
 *  provenance in. No schema change, no migration, no second financial ledger.
 */
export const SGR_LEGACY_SETTLEMENT_KEY = 'legacyRoundingSettlement';
export const SGR_LEGACY_SETTLEMENT_VERSION = 1;

export interface LegacyRoundingSettlementMarker {
  settled: true;
  reason: string;
  payableCentsAtVerification: number;
  paidCentsAtVerification: number;
  residualCents: number;
  legacyGeneratedAmountCents: number;
  verificationMode: string;
  verifiedAt: string;
  version: number;
}

/** The marker, only if it is structurally self-consistent. A marker that does
 *  not state what it was verified against cannot be verified again, so it is
 *  ignored rather than trusted. */
export function sgrLegacySettlementMarker(legacyData: unknown): LegacyRoundingSettlementMarker | null {
  if (!legacyData || typeof legacyData !== 'object' || Array.isArray(legacyData)) return null;
  const m = (legacyData as any)[SGR_LEGACY_SETTLEMENT_KEY];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (m.settled !== true) return null;
  if (m.version !== SGR_LEGACY_SETTLEMENT_VERSION) return null;
  if (!Number.isSafeInteger(m.payableCentsAtVerification)) return null;
  if (!Number.isSafeInteger(m.paidCentsAtVerification)) return null;
  if (!Number.isSafeInteger(m.residualCents)) return null;
  if (!Number.isSafeInteger(m.legacyGeneratedAmountCents)) return null;
  if (m.residualCents <= 0) return null;
  if (m.payableCentsAtVerification - m.paidCentsAtVerification !== m.residualCents) return null;
  return m as LegacyRoundingSettlementMarker;
}

/** TRUE only while this transaction is still the one the marker was verified
 *  against. Any material change to the payable or to the payments invalidates
 *  it here, on the spot, with no cleanup step and no automatic refresh. */
export function sgrLegacySettlementApplies(legacyData: unknown, payableC: number, paidC: number): boolean {
  const m = sgrLegacySettlementMarker(legacyData);
  if (!m) return false;
  if (!Number.isFinite(payableC) || !Number.isFinite(paidC)) return false;
  if (payableC !== m.payableCentsAtVerification) return false;   // the commercial value changed
  if (paidC !== m.paidCentsAtVerification) return false;         // a payment changed
  if (payableC - paidC !== m.residualCents) return false;
  return true;
}
/* END SGR-CANONICAL-CENTS */

/** "10.000" -> "10", "12.500" -> "12.5" — the discount line reads the way a
 *  person wrote it, matching index.html's `parseFloat(quote.discount)`. */
function formatDiscountPct(pct: number): string {
  return String(Number(pct));
}

/** Below this, an adjustment is not worth a line — the same 0.005 threshold
 *  index.html's createInvoiceFromQuote uses for both adjustments. */
const ADJUSTMENT_LINE_THRESHOLD = 0.005;

/**
 * Copies a document's own line items onto an invoice, folding `pieces` into
 * the billed quantity (see the block comment above), and returns both the next
 * free line_index and the VAT-EXCLUSIVE subtotal those lines came to.
 *
 * `sourceTable` is the table the rows came from — the rows are re-read by id so
 * the arithmetic is done by Postgres in exact NUMERIC rather than by JS on
 * values that have already been through a float.
 *
 * `effectivePieces` maps source line id -> the piece count to bill, as resolved
 * by migration013Recovery (column value, deterministically recovered historical
 * value, or the documented default of 1). A line missing from the map is a
 * programming error, not a data condition, and is refused rather than silently
 * defaulted — silently defaulting is precisely the bug this parameter exists to
 * remove.
 */
async function writeInvoiceLinesFromSourceTx(
  client: PoolClient,
  invoiceId: number,
  sourceTable: 'rel_job_line_items' | 'rel_quote_line_items',
  sourceLines: any[],
  effectivePieces: Map<number, number>
): Promise<{ nextIndex: number; linesSubtotal: number }> {
  let nextIndex = 0;
  for (const l of sourceLines) {
    const pieces = effectivePieces.get(Number(l.id));
    if (pieces === undefined || !Number.isFinite(pieces) || pieces <= 0) {
      throw new BusinessRuleError(
        `internal: no resolved piece count for ${sourceTable} line ${l.id} — refusing to write an invoice line on a guessed quantity`
      );
    }
    // ── PRESENTATION SNAPSHOT (2026-08-27) ────────────────────────────────
    // `qty` above is the EFFECTIVE BILLABLE quantity (pieces x per-piece), and
    // that is all an accounting line needs to be correct. It is NOT enough for
    // the line to be READ: the customer-facing document states a PIECE COUNT
    // ("25 items") and a specification ("1300 x 295 mm  ·  25 items  ·  0.3835
    // m² each"), and until now those lived only on the source document, so an
    // invoice could only be rendered by reaching back into a Quote/Job that may
    // since have changed — or, when the source had lost its dimensions, not at
    // all. INV-00117 is exactly that: 25 pieces survived on the job, the
    // dimensions did not, and the invoice carried neither.
    //
    // The three quantities stay strictly separate and are never substituted for
    // one another:
    //     pQty      the customer-facing PIECE COUNT (the resolved count this
    //               very line was billed on — the same $4 the money uses)
    //     pieceQty  the descriptive PER-PIECE quantity (sl.qty)
    //     qty       the internal EFFECTIVE BILLABLE quantity — the column, not
    //               a key in here, and the only one any money is computed from
    //
    // Presentation only: not one value written here is ever read back into an
    // amount. `::float8` matches how read.ts already hands these to the client
    // (numOrNull), so "1300" never becomes "1300.0000" on a document.
    // jsonb_strip_nulls keeps an absent dimension ABSENT rather than storing a
    // null that a renderer might print. No schema change: legacy_data is an
    // existing NOT NULL DEFAULT '{}'::jsonb column on this table.
    await client.query(
      `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data)
       SELECT $1, $2, sl.description, ${EFFECTIVE_QTY_SQL}, sl.unit_price, '4000', '15%',
              jsonb_strip_nulls(jsonb_build_object(
                'pQty',      $4::numeric::float8,
                'pieceQty',  sl.qty::float8,
                'sqmL',      sl.sqm_l::float8,
                'sqmW',      sl.sqm_w::float8,
                'unit',      NULLIF(sl.unit, ''),
                'sizeText',  NULLIF(sl.legacy_data->>'sizeText', ''),
                -- Provenance: WHICH document this line's presentation came
                -- from. Deliberately the table only, never the source row's
                -- id: replaceQuoteLinesTx/replaceJobLinesTx delete and re-
                -- insert their rows on every save, so a line id is recreated
                -- constantly and recording one would (a) be meaningless as a
                -- reference and (b) make every otherwise-identical resync look
                -- like a change, churning row_version and the freshness token.
                'srcTable',  '${sourceTable}'
              ))
         FROM ${sourceTable} sl
        WHERE sl.id = $3`,
      [invoiceId, nextIndex, l.id, pieces]
    );
    nextIndex++;
  }
  // The subtotal is read back from what was actually written, so it can never
  // drift from the lines the customer will see on the invoice.
  const sumRes = await client.query(
    `SELECT COALESCE(SUM(qty * unit_amount), 0) AS subtotal
       FROM rel_invoice_line_items WHERE invoice_id = $1`,
    [invoiceId]
  );
  return { nextIndex, linesSubtotal: Number(sumRes.rows[0].subtotal) || 0 };
}

/**
 * Writes the discount and setup-fee adjustment lines for an invoice derived
 * from a quote or a job, in the SAME order and with the SAME descriptions
 * index.html's createInvoiceFromQuote uses (discount first, then setup fee),
 * so a relationally-created invoice is indistinguishable from a JSON-created
 * one. Returns the next free line_index.
 *
 * Discount is a NEGATIVE unit_amount on a qty-1 line rather than a reduction
 * spread across the item lines: that keeps every item line at its true unit
 * price, states the discount explicitly on the customer's document, and is
 * already what buildManualInvoiceHtml renders (it colours negative lines red).
 * Both adjustment lines carry tax_type '15%', so VAT is computed on the
 * discounted, setup-fee-inclusive amount — exactly (subtotal - discount +
 * setupFee) * 0.15, which is the quote's own flat VAT calculation.
 */
async function writeInvoiceAdjustmentLinesTx(
  client: PoolClient,
  invoiceId: number,
  startIndex: number,
  linesSubtotal: number,
  setupFee: unknown,
  discountPct: unknown
): Promise<number> {
  let lineIndex = startIndex;

  const pct = Number(discountPct) || 0;
  /* 2026-09-22 (OPTION D — CANONICAL DISCOUNT CENTS). This used to persist
     roundMoney4(linesSubtotal * pct/100) — a 4-decimal figure that the cent
     pipeline then rounded a SECOND time. Double rounding: an exhaustive sweep
     found 33,810 of 20.1M (subtotal, percentage) pairs at UI-producible 0.5%
     steps where the line's cents differ from the canonical discount cents, e.g.
     R4.99 at 0.5% -> canonical 2c, persisted line 3c. That could put a NEWLY
     issued invoice one cent from its own quote/job total — the defect this work
     removes, recreated on brand-new transactions.
     The discount is now the SAME canonical cents the shared document pipeline
     produced, persisted as an exact 2-decimal amount. It is NOT recalculated
     here, and historical lines are never rewritten. */
  const subtotalC = sgrToCents0(linesSubtotal);
  const discountCents = sgrMulDivRound(subtotalC, sgrToUnits4(pct), 1000000) || 0;
  const discountAmount = sgrRands(discountCents);
  if (discountAmount > ADJUSTMENT_LINE_THRESHOLD) {
    await client.query(
      `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data)
       VALUES ($1, $2, $3, 1, $4, '4000', '15%', '{}'::jsonb)`,
      [invoiceId, lineIndex, `Discount (${formatDiscountPct(pct)}%)`, -discountAmount]
    );
    lineIndex++;
  }

  const fee = roundMoney4(Number(setupFee) || 0);
  if (fee > ADJUSTMENT_LINE_THRESHOLD) {
    await client.query(
      `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data)
       VALUES ($1, $2, 'Design & Setup Fee', 1, $3, '4000', '15%', '{}'::jsonb)`,
      [invoiceId, lineIndex, fee]
    );
    lineIndex++;
  }

  return lineIndex;
}

// ── HISTORICAL-PIECES REFUSAL + FINANCIAL CONSISTENCY GUARD (2026-08-25) ────
// Two protections that every source-derived invoice now passes through, in
// this order:
//
//   1. REFUSE ON UNRESOLVED HISTORY. If a source line has no piece count of its
//      own AND its preserved historical source is MISMATCH or AMBIGUOUS, the
//      line's value cannot be known. Invoicing is refused rather than billed on
//      a guess. Deliberately narrow: a MISMATCH/AMBIGUOUS verdict about a
//      DIMENSION (sqmL/sqmW) or a complete-product link on a line whose pieces
//      are already set changes nothing financial and must not obstruct
//      invoicing — see resolveDocument013ForInvoicing's own note.
//
//   2. REFUSE ON A MATERIAL TOTAL MISMATCH. The invoice this system writes must
//      add up to the document it was raised for. Checked from what was
//      ACTUALLY written to rel_invoice_line_items, after the lines land and
//      before the transaction commits, so any disagreement rolls the whole
//      thing back — including the document number that was reserved inside the
//      same transaction (reserveDocumentNumberWithClient runs on this client,
//      so a ROLLBACK restores the counter and no number is consumed). A quote's
//      PRO-##### reservation is never touched by any of this: it is read, never
//      written, so a rollback leaves it available exactly as it was.
//
// This guard is what would have stopped SQ-00150 (R15,582.50) producing
// INV-00111 (R4,542.50): the invoice was 71% short of its own quote.

/** Rounding headroom for the comparison. Line amounts are stored at 4 dp and a
 *  document's own total at 2 dp, so a few cents of legitimate rounding can
 *  separate them across many lines. 5c is far below anything a person would
 *  call a discrepancy and far above anything rounding can produce. */
const SOURCE_TOTAL_TOLERANCE = 0.05;

/** Refuses invoicing when a line's money depends on an unresolvable historical
 *  piece count. Runs BEFORE any document number is reserved. */
function assertNo013Blockers(res: Document013Resolution): void {
  if (res.blocked.length === 0) return;
  const detail = res.blocked.map((l) => l.blockingReason).join('; ');
  throw new BusinessRuleError(
    `${res.kind === 'quote' ? 'Quote' : 'Job'} ${res.documentNumber} cannot be invoiced yet: ` +
    `${res.blocked.length} line(s) carry no piece count, and their preserved historical records ` +
    `cannot be matched to them with certainty, so the correct amount cannot be determined. ` +
    `Nothing was created. Open ${res.documentNumber}, confirm the piece count on each line and save it — ` +
    `that records the value explicitly and this invoice can then be raised. (${detail})`
  );
}

/** The invoice's own total, derived the one way this system derives it: from
 *  its lines, in exact NUMERIC. */
async function invoiceTotalTx(client: PoolClient, invoiceId: number): Promise<number> {
  const r = await client.query(
    `SELECT COALESCE(SUM(qty * unit_amount), 0)
              + COALESCE(SUM(CASE WHEN tax_type = '15%' THEN qty * unit_amount * 0.15 ELSE 0 END), 0) AS total
       FROM rel_invoice_line_items WHERE invoice_id = $1`,
    [invoiceId]
  );
  return Number(r.rows[0].total) || 0;
}

/** Money as a Signacore document states it — R24,963.62. Used ONLY inside
 *  refusal messages, never in a comparison: every decision in this file is made
 *  on exact NUMERIC, and this is presentation applied after the fact. */
function zarText(n: unknown): string {
  const v = Number(n) || 0;
  const parts = Math.abs(v).toFixed(2).split('.');
  return (v < 0 ? '-R' : 'R') + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + parts[1];
}

/* ═════════════════════════════════════════════════════════════════════════════
   THE ONE JOB FINANCIAL RECONSTRUCTION (2026-09-21 — CONVERTED-QUOTE
   DIVERGENCE REPAIR)

   "What do this Job's OWN line items, priced the way its invoice would price
   them, come to?" Three callers now ask that question and they must never be
   able to answer it differently:

     1. assertConvertedJobValueConsistencyTx — refuses a converted-Quote save
        that would move rel_jobs.value away from what the Job's lines support.
     2. buildJobReconciliationDiagnosticTx — states the two figures in the
        invoice guard's refusal.
     3. (by construction) the invoice writer itself — writeInvoiceLinesFromJobTx
        + writeInvoiceAdjustmentLinesTx produce exactly this total, which is why
        assertJobInvoiceMatchesValueTx can keep comparing against what it
        ACTUALLY wrote rather than against a second opinion.

   This is an EXTRACTION, not a new formula. It is the same arithmetic
   writeInvoiceLinesFromSourceTx's SUM(qty * unit_amount), the two adjustment
   lines and invoiceTotalTx's `* 0.15` already perform — lifted into one place
   so a second copy can never drift from the writer. That is the same move this
   file already made when it exported writeInvoiceLinesFromJobTx for the
   INV-00103 repair, and index.html made when jobInvoiceLineItems was hoisted to
   module scope because Sales and Accounting were building one job invoice two
   different ways.

   EXACT NUMERIC, NEVER JS FLOAT. Line amounts are NUMERIC(14,4) and a
   document's own total is NUMERIC(14,2); a JS double in between is how
   21707.50 * 1.15 becomes 24963.624999999996. Postgres does every
   multiplication here, on ::numeric parameters, for the same reason
   writeInvoiceLinesFromSourceTx does.

   PIECE COUNTS ARE RESOLVED, NEVER GUESSED. `effectivePieces` is
   migration013Recovery's answer for this document, the same map the invoice
   writer bills on. A line missing from it is a programming error and is
   refused, exactly as writeInvoiceLinesFromSourceTx refuses it — silently
   defaulting to 1 is the factor-of-N undercharge that protection exists to
   remove.
   ═════════════════════════════════════════════════════════════════════════════ */
export interface JobLinesReconstruction {
  /** How many rel_job_line_items rows this job has. 0 means there is nothing
   *  independent to reconcile — see the no-lines fallback. */
  lineCount: number;
  /** Σ effectivePieces × qty × unit_price, VAT-exclusive, pre-discount. */
  linesSubtotal: number;
  discountAmount: number;
  setupFee: number;
  /** linesSubtotal − discountAmount + setupFee */
  exVat: number;
  /** exVat × 1.15 — the VAT-inclusive figure a job's `value` is stated in. */
  total: number;
}

/** The one reconstruction, parameterised by which document's lines to read.
 *  `sourceTable`/`fkColumn` are a CLOSED literal union chosen by this file —
 *  never caller data — exactly as writeInvoiceLinesFromSourceTx already
 *  interpolates its own source table. Everything that decides money is a bound
 *  ::numeric parameter. */
async function documentLinesReconstructedTotalTx(
  client: PoolClient,
  sourceTable: 'rel_job_line_items' | 'rel_quote_line_items',
  fkColumn: 'job_id' | 'quote_id',
  documentId: number,
  discountPct: unknown,
  setupFee: unknown,
  effectivePieces: Map<number, number>
): Promise<JobLinesReconstruction> {
  const pct = Number(discountPct) || 0;
  const fee = Number(setupFee) || 0;

  const idsRes = await client.query(
    `SELECT id FROM ${sourceTable} WHERE ${fkColumn} = $1 ORDER BY line_index`,
    [documentId]
  );
  const lineIds: number[] = idsRes.rows.map((r: any) => Number(r.id));
  if (lineIds.length === 0) {
    // No lines: there is no line-based reconstruction. Callers must treat this
    // as "nothing to reconcile", never as "reconstructs to zero".
    return { lineCount: 0, linesSubtotal: 0, discountAmount: 0, setupFee: fee, exVat: 0, total: 0 };
  }

  const pieces: number[] = [];
  for (const id of lineIds) {
    const p = effectivePieces.get(id);
    if (p === undefined || !Number.isFinite(p) || p <= 0) {
      throw new BusinessRuleError(
        `internal: no resolved piece count for ${sourceTable} line ${id} — refusing to reconstruct a document total on a guessed quantity`
      );
    }
    pieces.push(p);
  }

  const r = await client.query(
    `WITH p(line_id, pieces) AS (SELECT * FROM UNNEST($2::bigint[], $3::numeric[])),
          s AS (
            SELECT COALESCE(SUM(p.pieces * l.qty * l.unit_price), 0)::numeric AS lines_subtotal,
                   COUNT(*)::int AS line_count
              FROM ${sourceTable} l
              JOIN p ON p.line_id = l.id
             WHERE l.${fkColumn} = $1
          )
     SELECT s.line_count,
            s.lines_subtotal,
            (s.lines_subtotal * ($4::numeric / 100))                                          AS discount_amount,
            (s.lines_subtotal - s.lines_subtotal * ($4::numeric / 100) + $5::numeric)         AS ex_vat,
            ((s.lines_subtotal - s.lines_subtotal * ($4::numeric / 100) + $5::numeric) * 1.15) AS total
       FROM s`,
    [documentId, lineIds, pieces, pct, fee]
  );
  const row = r.rows[0];
  return {
    lineCount: Number(row.line_count) || 0,
    linesSubtotal: Number(row.lines_subtotal) || 0,
    discountAmount: Number(row.discount_amount) || 0,
    setupFee: fee,
    exVat: Number(row.ex_vat) || 0,
    total: Number(row.total) || 0,
  };
}

export async function jobLinesReconstructedTotalTx(
  client: PoolClient,
  jobId: number,
  discountPct: unknown,
  setupFee: unknown,
  effectivePieces: Map<number, number>
): Promise<JobLinesReconstruction> {
  return documentLinesReconstructedTotalTx(
    client, 'rel_job_line_items', 'job_id', jobId, discountPct, setupFee, effectivePieces
  );
}

/** Builds a refusal message for an invoice that does not reconcile. Supplied by
 *  assertJobInvoiceMatchesValueTx only; the Quote→Invoice path deliberately
 *  keeps the generic wording, because a quote-derived invoice IS built from the
 *  quote and "check the quote" is the correct instruction there. */
type SourceMismatchDiagnostic =
  (invoiceTotal: number, sourceTotal: number) => Promise<string> | string;

/** Throws (→ ROLLBACK) when the invoice just written does not add up to the
 *  document it was raised for.
 *
 *  2026-09-21: `diagnostic` is new and OPTIONAL. The comparison, the tolerance
 *  and every caller's control flow are byte-for-byte unchanged — only the
 *  sentence a refusal produces can now be supplied by the caller that knows
 *  which two figures actually disagree. A caller that supplies nothing gets the
 *  original message, verbatim. */
async function assertInvoiceMatchesSourceTx(
  client: PoolClient, invoiceId: number,
  sourceLabel: string, sourceTotalLabel: string, sourceTotal: number,
  diagnostic?: SourceMismatchDiagnostic
): Promise<void> {
  const invoiceTotal = await invoiceTotalTx(client, invoiceId);
  if (Math.abs(invoiceTotal - sourceTotal) <= SOURCE_TOTAL_TOLERANCE) return;
  if (diagnostic) {
    throw new BusinessRuleError(await diagnostic(invoiceTotal, sourceTotal));
  }
  throw new BusinessRuleError(
    `Invoice not created: the invoice this would produce comes to ` +
    `R${invoiceTotal.toFixed(2)}, but ${sourceLabel}'s own ${sourceTotalLabel} is ` +
    `R${sourceTotal.toFixed(2)} — a difference of R${Math.abs(sourceTotal - invoiceTotal).toFixed(2)}. ` +
    `A document that does not add up to its source is never issued, so nothing was created and no ` +
    `invoice number was used. Open ${sourceLabel}, check its line items, piece counts, discount and ` +
    `setup fee, save it, and try again.`
  );
}

// EXPORTED (2026-08-25) so a one-off, narrowly-scoped repair of a single
// historical invoice can rebuild that invoice's lines with THIS function —
// the deployed writer itself — rather than a copy of it. A repair that
// re-implements the financial logic it is repairing towards is a second
// source of truth waiting to drift; see
// src/scripts/repair-audio-access-inv-00103.ts.
//
// 2026-08-25: `effectivePieces` is new and REQUIRED — see the
// HISTORICAL PIECES PROTECTION note on EFFECTIVE_QTY_SQL. Callers obtain it
// from resolveDocument013ForInvoicing; it is never derived here, so this writer
// cannot silently fall back to reading a NULL as 1.
export async function writeInvoiceLinesFromJobTx(
  client: PoolClient,
  invoiceId: number,
  jobLines: any[],
  job: any,
  effectivePieces: Map<number, number>
): Promise<void> {
  if (jobLines.length > 0) {
    const { nextIndex, linesSubtotal } = await writeInvoiceLinesFromSourceTx(
      client, invoiceId, 'rel_job_line_items', jobLines, effectivePieces
    );
    await writeInvoiceAdjustmentLinesTx(
      client, invoiceId, nextIndex, linesSubtotal, job.setup_fee, job.discount_pct
    );
    return;
  }
  // NO-LINES FALLBACK — deliberately unchanged, and deliberately NOT given
  // adjustment lines. rel_jobs.value is the job's FINAL VAT-inclusive figure,
  // which already has the setup fee added and the discount taken off; adding
  // them again here would charge the fee twice and discount an already-
  // discounted amount.
  const vatInclusiveValue = Number(job.value) || 0;
  if (vatInclusiveValue <= 0) return;
  await client.query(
    `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data)
     VALUES ($1, 0, $2, 1, $3, '4000', '15%', '{}'::jsonb)`,
    [invoiceId, job.description || `Job ${job.job_number}`, vatInclusiveValue / 1.15]
  );
}

/**
 * The Job→Invoice half of the financial consistency guard.
 *
 * THE DOCUMENTED EXCEPTION, and why it is the ONLY one. rel_jobs.value is the
 * job's declared VAT-inclusive figure — set from the quote's total at
 * conversion and patchable directly — and it is what the Jobs list, the
 * dashboard revenue tile, the deposit rule and the payment status all read. An
 * invoice derived from the job's LINES must therefore agree with it, and the
 * existing job/quote → invoice consistency suite already asserts exactly that
 * invariant ("invoice total == job value").
 *
 * The exception is the NO-LINES FALLBACK: for a job with no line items,
 * writeInvoiceLinesFromJobTx builds the single invoice line FROM `value`
 * itself, so comparing the result back to `value` is tautological rather than a
 * check — and a job whose value is 0 legitimately produces no line at all
 * (there is nothing to bill). Both are recognised here and skipped, so this
 * guard never refuses a document it did not actually verify.
 */
async function assertJobInvoiceMatchesValueTx(
  client: PoolClient, invoiceId: number, job: any, sourceLineCount: number,
  effectivePieces: Map<number, number>
): Promise<void> {
  if (sourceLineCount === 0) return;               // no-lines fallback — see above
  const jobValue = Number(job.value) || 0;
  // ── ZERO-VALUE TIGHTENING (2026-09-21) ────────────────────────────
  // This used to be a flat `if (jobValue <= 0) return;`. On a job that HAS
  // line items that was a hole, not an exemption: a job whose stored value is
  // R0.00 while its own lines price to R10,000 would have the guard skipped
  // entirely, and writeInvoiceLinesFromJobTx would then issue a R10,000
  // invoice against a job declared at zero — precisely the "declared value
  // disagrees with the financial facts used to build the invoice" defect this
  // guard exists to stop, entered through its own exemption.
  //
  // R0.00 is a legitimate accounting value (sponsored / warranty / no-charge)
  // and remains fully supported — but it is not a bypass. A genuine sponsored
  // job reconciles NATURALLY, because the very discount and setup fee that
  // zeroed its value are applied to its own lines too: positive lines + a 100%
  // discount reconstruct to R0.00 on both sides and pass. A job whose lines
  // reconstruct to a positive amount does not, and is refused.
  //
  // The ONLY case still skipped is the one where there is genuinely nothing
  // independent to reconcile: sourceLineCount === 0 above, where
  // writeInvoiceLinesFromJobTx builds its single line FROM `value` itself and
  // comparing the result back to `value` would be tautological.
  //
  // NOTE this is deliberately NOT a change to SOURCE_TOTAL_TOLERANCE, to the
  // comparison, or to how any total is computed. A zero-valued job is simply
  // now compared like every other number instead of being waved through.
  // Settlement is a separate concern and is untouched: an ISSUED R0.00 invoice
  // is still Fully Paid by the zero-value settlement rule, and no payment row
  // is created here or anywhere below.
  await assertInvoiceMatchesSourceTx(
    client, invoiceId, `job ${job.job_number}`, 'value', jobValue,
    (invoiceTotal, sourceTotal) =>
      buildJobReconciliationDiagnosticTx(client, job, invoiceTotal, sourceTotal, effectivePieces)
  );
}

/* ═════════════════════════════════════════════════════════════════════════════
   JOB INVOICE REFUSAL DIAGNOSTIC (2026-09-21)

   "check its line items, piece counts, discount and setup fee" was not enough
   for a live accounting platform: it named no amount, so nobody could tell
   whether the job, the invoice or the source quote was the thing that had
   moved.

   THE PRIMARY DIAGNOSTIC IS JOB-vs-JOB AND NEEDS NO QUOTE. Every figure comes
   from rows this transaction already holds — rel_jobs, rel_job_line_items and
   the resolved piece counts — so it is produced for EVERY refusal, including a
   job with no quote at all, a NULL quote_id, or an ambiguous quote link. The
   authoritative statement is "this Job does not reconcile with itself".

   THE QUOTE IS SECONDARY, OPTIONAL AND CLEARLY LABELLED. It is resolved by
   stable quote_id only — never by a document number, which is minted per
   company and legitimately repeats — and only when the company matches. If any
   of that fails the block is silently omitted and the primary diagnostic stands
   alone. It never changes the verdict, never appears as an instruction, and is
   never worded as "the Job must match the Quote": the Job owns its own
   financial facts, and the Quote is history.
   ═════════════════════════════════════════════════════════════════════════════ */
async function buildJobReconciliationDiagnosticTx(
  client: PoolClient,
  job: any,
  invoiceTotal: number,
  jobValue: number,
  effectivePieces: Map<number, number>
): Promise<string> {
  // PRIMARY — the Job against its own lines, through the ONE shared helper.
  let reconstructed = invoiceTotal;
  try {
    const recon = await jobLinesReconstructedTotalTx(
      client, Number(job.id), job.discount_pct, job.setup_fee, effectivePieces
    );
    if (recon.lineCount > 0) reconstructed = recon.total;
  } catch (e) {
    // A diagnostic must never be able to turn a clean refusal into an internal
    // error. If the reconstruction cannot be built, fall back to the total the
    // writer actually produced — the same number, by construction.
  }
  const difference = Math.abs(jobValue - reconstructed);

  let msg =
    `Job ${job.job_number} does not reconcile with its own line items, so no invoice was created.\n\n` +
    `  Stored Job value                            ${zarText(jobValue)}\n` +
    `  Job line items + setup fee reconstruct to   ${zarText(reconstructed)}\n` +
    `  Difference                                  ${zarText(difference)}\n\n` +
    `The Job's own line items no longer support the value recorded against it. ` +
    `Nothing was created and no invoice number was used.\n\n` +
    `Open Job ${job.job_number} and review its line items, piece counts, discount and setup fee.`;

  const secondary = await buildQuoteContextBlockTx(client, job, effectivePieces);
  if (secondary) msg += '\n\n' + secondary;
  return msg;
}

/** SECONDARY, forensic context only. Returns '' whenever it cannot be produced
 *  safely — no quote link, missing quote, different company, no comparable
 *  lines, or any error at all. Never throws. */
async function buildQuoteContextBlockTx(
  client: PoolClient, job: any, effectivePieces: Map<number, number>
): Promise<string> {
  try {
    if (job.quote_id == null) return '';
    const qRes = await client.query(
      'SELECT id, quote_number, company_code FROM rel_quotes WHERE id = $1',
      [Number(job.quote_id)]
    );
    if (qRes.rowCount === 0) return '';
    const quote = qRes.rows[0];
    // Company isolation — verified, never assumed (same rule
    // resolveTransactionChainTx applies to every chain member).
    if (String(quote.company_code ?? '') !== String(job.company_code ?? '')) return '';

    const idsRes = await client.query(
      'SELECT id FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index',
      [Number(job.id)]
    );
    const lineIds: number[] = idsRes.rows.map((r: any) => Number(r.id));
    if (lineIds.length === 0) return '';
    const pieces: number[] = [];
    for (const id of lineIds) {
      const p = effectivePieces.get(id);
      if (p === undefined || !Number.isFinite(p) || p <= 0) return '';
      pieces.push(p);
    }

    // The QUOTE side uses the plain NULL-reads-as-1 rule, not a second
    // migration-013 resolution: this is presentation, it decides nothing, and
    // running the recovery matcher over a second document to render a comment
    // would be cost without authority.
    const cmp = await client.query(
      `WITH jp(line_id, pieces) AS (SELECT * FROM UNNEST($2::bigint[], $3::numeric[])),
            jl AS (
              SELECT l.line_index, l.description,
                     jp.pieces AS pieces, l.qty, l.unit_price,
                     (jp.pieces * l.qty * l.unit_price) AS total
                FROM rel_job_line_items l JOIN jp ON jp.line_id = l.id
               WHERE l.job_id = $1
            ),
            ql AS (
              SELECT l.line_index, l.description,
                     COALESCE(NULLIF(l.pieces, 0), 1) AS pieces, l.qty, l.unit_price,
                     (COALESCE(NULLIF(l.pieces, 0), 1) * l.qty * l.unit_price) AS total
                FROM rel_quote_line_items l
               WHERE l.quote_id = $4
            )
       SELECT jl.line_index,
              jl.pieces AS j_pieces, jl.qty AS j_qty, jl.unit_price AS j_price, jl.total AS j_total,
              ql.pieces AS q_pieces, ql.qty AS q_qty, ql.unit_price AS q_price, ql.total AS q_total,
              ABS(jl.total - ql.total) AS delta
         FROM jl JOIN ql ON ql.line_index = jl.line_index
        ORDER BY ABS(jl.total - ql.total) DESC, jl.line_index ASC`,
      [Number(job.id), lineIds, pieces, Number(quote.id)]
    );
    if (cmp.rowCount === 0) return '';
    const top = cmp.rows[0];
    const delta = Number(top.delta) || 0;
    if (delta <= SOURCE_TOTAL_TOLERANCE) return '';
    const differing = cmp.rows.filter((r: any) => (Number(r.delta) || 0) > SOURCE_TOTAL_TOLERANCE).length;

    const num = (v: unknown) => String(Number(v));
    return (
      `Historical source comparison (Quote ${quote.quote_number} — context only, not the authority):\n\n` +
      `  Largest line difference — line ${Number(top.line_index) + 1}\n` +
      `    Job line       ${num(top.j_pieces)} × ${num(top.j_qty)} × ${zarText(top.j_price)} = ${zarText(top.j_total)}\n` +
      `    Source Quote   ${num(top.q_pieces)} × ${num(top.q_qty)} × ${zarText(top.q_price)} = ${zarText(top.q_total)}\n` +
      `    Difference ex VAT                       ${zarText(delta)}\n` +
      `    Difference incl VAT                     ${zarText(delta * 1.15)}\n\n` +
      (differing <= 1
        ? `  All other lines are identical.\n\n`
        : `  ${differing} line(s) differ in total.\n\n`) +
      `The Quote is shown for context only. The Job owns its own financial facts — ` +
      `this invoice was refused because the Job does not reconcile with itself, ` +
      `not because it differs from the Quote.`
    );
  } catch (e) {
    return '';
  }
}

/* ═════════════════════════════════════════════════════════════════════════════
   CONVERTED-JOB FINANCIAL CONSISTENCY GUARD (2026-09-21)

   THE DEFECT THIS CLOSES. rel_jobs.value is quote-owned: updateQuoteWithJobSync
   recomputes it from the quote's totals on EVERY save of a converted quote, and
   the shipped edit patch always carries `lines`, so the money moves even when
   the user only changed a phone number. rel_job_line_items is production-owned
   and is deliberately NOT resynced (BLOCKER 2, 2026-08-24 — the implicit
   cascade used to delete production lines, reproduced 3 → 1). Value cascaded,
   lines did not, and the two came apart silently. SNS-00128 is the live case:
   job.value R24,963.62 against job lines that reconstruct to R16,044.80, found
   months later by the invoice guard when the job could no longer be invoiced at
   all — with two real customer payments already banked against it.

   THIS IS A DELTA GUARD, NOT A STATE GUARD. It refuses only a save that would
   CHANGE the job's financial value INTO a state its own lines do not support:
     • a value that is not changing is allowed, so every non-financial edit
       (notes, reference, contact details, salesperson, validity dates) still
       works exactly as before — and so does a financial edit whose accounting
       effect is nil, e.g. qty 2 × R1,500 → 3 × R1,000;
     • an ALREADY divergent job is not frozen: an unrelated edit still saves,
       and an edit that REPAIRS the divergence is never blocked;
     • the condition is the resulting accounting effect, never "this quote was
       converted" and never "a price field was touched".

   R0.00 IS NOT A BYPASS. A proposed value of zero is checked like any other
   number: a genuine sponsored job reconciles naturally because the same
   discount and setup fee are applied to the job's own lines, while zeroing a
   quote against a job whose lines still price to R20,000 is refused.

   NO ESCAPE HATCH, BY DESIGN. There is no force-save, no "create anyway" and no
   divergence marker. The controlled Quote→Job reconciliation workflow belongs
   to the planned Transaction Troubleshooter; until it exists, stopping the
   unsafe save and saying exactly what to review is the honest outcome.
   ═════════════════════════════════════════════════════════════════════════════ */

/** Below this a proposed value is the SAME value — an identity test, not a
 *  reconciliation test, which is why it is not SOURCE_TOTAL_TOLERANCE. Reusing
 *  5c here would let a 4c drift through unchecked on every save, forever. */
const JOB_VALUE_IDENTITY_TOLERANCE = 0.005;

async function assertConvertedJobValueConsistencyTx(
  client: PoolClient,
  jobId: number,
  job: any,
  quoteNumber: string,
  proposedJobValue: number,
  proposedDiscountPct: number,
  proposedSetupFee: number
): Promise<void> {
  const jobLabel = `Job ${job.job_number}`;
  const quoteLabel = quoteNumber ? `Quote ${quoteNumber}` : 'This Quote';

  // ── EXEMPTION 1 — no line items: nothing independent to reconcile ──────
  // Mirrors assertJobInvoiceMatchesValueTx's own `sourceLineCount === 0` skip
  // and the no-lines invoice fallback, which builds its single line FROM
  // `value`. Count-based, never subtotal-based: a job whose lines price to
  // R0.00 still HAS lines and is checked below.
  const countRes = await client.query(
    'SELECT COUNT(*)::int AS n FROM rel_job_line_items WHERE job_id = $1',
    [jobId]
  );
  if ((Number(countRes.rows[0].n) || 0) === 0) return;

  // ── EXEMPTION 2 — the financial value is not changing ───────────────
  // `proposedJobValue` arrives as the JS double this function's caller will
  // write, and is cast to the COLUMN's own type so the guard judges precisely
  // the figure rel_jobs.value will hold. That cast is the whole reason the
  // caller's arithmetic is left untouched: recomputing it in NUMERIC instead
  // would move real stored values by a cent (21707.50 * 1.15 is
  // 24963.624999999996 as a double and exactly 24963.6250 in NUMERIC), which
  // is a data change, not a guard.
  const cmpRes = await client.query(
    `SELECT $1::numeric::numeric(14,2) AS proposed, value AS current FROM rel_jobs WHERE id = $2`,
    [proposedJobValue, jobId]
  );
  const proposed = Number(cmpRes.rows[0].proposed) || 0;
  const current = Number(cmpRes.rows[0].current) || 0;
  if (Math.abs(proposed - current) <= JOB_VALUE_IDENTITY_TOLERANCE) return;

  // ── THE VALUE IS ACTUALLY CHANGING ────────────────────────────
  // Only from here does this cost anything: resolveDocument013ForInvoicing
  // reads platform_state, so it is deliberately reached only by a converted
  // quote whose job has lines and whose money is genuinely moving.
  const res013 = await resolveDocument013ForInvoicing(client, 'job', jobId);
  if (res013.blocked.length > 0) {
    const detail = res013.blocked.map((l) => l.blockingReason).join('; ');
    throw new BusinessRuleError(
      `${quoteLabel} has already been converted to ${jobLabel}.\n\n` +
      `This change would set the transaction value to ${zarText(proposed)}, but ${jobLabel} has ` +
      `${res013.blocked.length} line item(s) with no piece count whose preserved historical records ` +
      `cannot be matched to them with certainty, so the Job's own value cannot be confirmed. ` +
      `The platform will not change a Job's financial value it cannot verify.\n\n` +
      `Nothing was saved. The Quote, the Job and its line items are all exactly as they were, ` +
      `and no payment was affected.\n\n` +
      `Open ${jobLabel}, confirm the piece count on each line and save it — then try this save again. (${detail})`
    );
  }

  const recon = await jobLinesReconstructedTotalTx(
    client, jobId, proposedDiscountPct, proposedSetupFee, effectivePiecesByLineId(res013)
  );
  if (recon.lineCount === 0) return;               // raced to zero lines — Exemption 1
  if (Math.abs(proposed - recon.total) <= SOURCE_TOTAL_TOLERANCE) return;

  throw new BusinessRuleError(
    `${quoteLabel} has already been converted to ${jobLabel}.\n\n` +
    `This change would set the transaction value to ${zarText(proposed)}, but ${jobLabel}'s own ` +
    `line items, discount and setup fee come to ${zarText(recon.total)} — a difference of ` +
    `${zarText(Math.abs(proposed - recon.total))}.\n\n` +
    `The platform will not change a converted Job's financial value without its Job line items ` +
    `agreeing, because the Job would then be internally inconsistent and could not be invoiced.\n\n` +
    `Nothing was saved. The Quote, the Job and its line items are all exactly as they were, ` +
    `and no payment was affected.\n\n` +
    `Open ${jobLabel} and review its line items against the value you intend to charge, ` +
    `then try this save again.`
  );
}

/* ═════════════════════════════════════════════════════════════════════════════
   PRESERVED COMMERCIAL-LINE FALLBACK (2026-09-21 — SNS-00128)

   THE SITUATION IT EXISTS FOR. rel_jobs.value is quote-owned and cascades on
   every converted-Quote save; rel_job_line_items is production-owned and does
   NOT (BLOCKER 2, 2026-08-24). A Quote repriced after conversion therefore
   leaves the Job declaring the NEW sale while its own lines still describe the
   OLD one. SNS-00128 is the live case: value R24,963.62, own lines R16,044.80,
   and two real customer payments already banked — 80% of the original sale,
   then 80% of the increase. The Job's lines are STALE COMMERCIAL DETAIL, not a
   production variation, and the invoice guard correctly refuses to issue a
   document built from them.

   WHY THE LINKED QUOTE IS THE RIGHT SOURCE, AND NOT AN INVENTION. This is
   already the deployed rule for every invoice that EXISTS:
   syncLinkedInvoiceFromQuoteTx resolves an invoice by quote_id OR job_id, then
   deletes its lines and rewrites them from rel_quote_line_items — on a
   converted Job, through writeQuoteInvoiceLinesTx. See its own note: "JOB LINES
   ARE DELIBERATELY NOT INVOLVED … The invoice is therefore rebuilt from the
   QUOTE's lines — which is also what keeps it equal to the job's `value`."
   Creation was the one place that asymmetry had not been closed. Three further
   facts make the Quote the only candidate: conversion copies quote lines
   VERBATIM, so any divergence is later; replaceJobLinesTx writes
   legacy_data = '{}', so a job line keeps no record of the commercial line it
   came from; and after conversion nothing but the invoice reads job lines for
   money (inventory is consumed once, at conversion).

   WHAT THIS IS NOT. It is not a bypass, a tolerance change, or a force-invoice.
   The Job remains the FINANCIAL AUTHORITY: whichever source writes the lines,
   assertJobInvoiceMatchesValueTx still requires the finished invoice to equal
   rel_jobs.value, unchanged. Nothing is written to rel_jobs,
   rel_job_line_items, rel_quotes, rel_quote_line_items or rel_payments. The
   Quote supplies COMMERCIAL DETAIL for a document; it never becomes
   authoritative over the Job.

   NO GUESSWORK. Twelve conditions must all hold (below). Any failure returns
   null, the job's own lines are written as before, and the EXISTING refusal —
   with its existing Job-vs-Job-lines diagnostic — is what the user sees. There
   is deliberately no separate "fallback declined" error: a reader should see
   one refusal for one reason, not two.
   ═════════════════════════════════════════════════════════════════════════════ */

/** Line descriptions are compared for IDENTITY, not for formatting. A quote
 *  line's description is free text a person typed, often across several lines,
 *  and conversion copies it byte-for-byte — so a genuine re-measure of the same
 *  product keeps the same words while an entirely different line does not.
 *  Whitespace of every kind collapses to a single space and case is ignored;
 *  nothing else is stripped, because removing punctuation or digits could make
 *  two genuinely different products compare equal. */
function normalizeLineDescription(v: unknown): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

interface CommercialLineSource {
  quote: any;
  quoteLines: any[];
  quotePieces: Map<number, number>;
  /** What the quote's lines come to under the JOB's own discount and setup fee. */
  commercialTotal: number;
}

/**
 * Resolves the linked Quote as the preserved commercial-line source for a Job
 * whose own lines no longer reconcile — or returns null, which means "keep the
 * existing refusal". READ-ONLY: this function writes nothing, anywhere.
 */
async function resolveCommercialLineSourceTx(
  client: PoolClient,
  job: any,
  jobLineCount: number
): Promise<CommercialLineSource | null> {
  // 1. A stable quote id. NEVER quote_number_raw: document numbers are minted
  //    per company and legitimately repeat, which is the ambiguity class this
  //    codebase quarantines everywhere else (resolveTransactionChainTx:
  //    "LINKAGE IS PROVEN COLUMNS ONLY").
  if (job.quote_id == null) return null;
  const quoteId = Number(job.quote_id);
  if (!Number.isFinite(quoteId)) return null;

  // 2,3. The quote must exist, resolved by that id alone.
  const qRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1', [quoteId]);
  if (qRes.rowCount === 0) return null;
  const quote = qRes.rows[0];

  // 4. Company isolation — verified, never assumed.
  if (!sameCompany(quote.company_code, job.company_code)) return null;

  // 5,6. The relationship must be unique in BOTH directions. Two jobs claiming
  //      one quote is the historical collision this file never resolves by
  //      guessing; a converted_job_id pointing somewhere else means this job is
  //      not the quote's job.
  const claimRes = await client.query(
    'SELECT COUNT(*)::int AS n FROM rel_jobs WHERE quote_id = $1', [quoteId]
  );
  if ((Number(claimRes.rows[0].n) || 0) !== 1) return null;
  if (quote.converted_job_id != null && Number(quote.converted_job_id) !== Number(job.id)) return null;

  // 7. The quote must actually have commercial lines.
  const quoteLinesRes = await client.query(
    'SELECT * FROM rel_quote_line_items WHERE quote_id = $1 ORDER BY line_index', [quoteId]
  );
  const quoteLines = quoteLinesRes.rows || [];
  if (quoteLines.length === 0) return null;

  // 9. The COMMERCIAL INTERPRETATION must be the same on both documents. If the
  //    Job and the Quote disagree about the discount or the setup fee, issuing
  //    the quote's lines would state a different deal from the value that was
  //    agreed and part-paid. Refuse rather than reinterpret.
  if (toCents(job.discount_pct) !== toCents(quote.discount_pct)) return null;
  if (toCents(job.setup_fee) !== toCents(quote.setup_fee)) return null;
  // (VAT needs no check: writeInvoiceLinesFromSourceTx and
  //  writeInvoiceAdjustmentLinesTx stamp tax_type '15%' on every line from
  //  either source, so the two cannot differ by construction.)

  // 10,11. Same shape, same goods. A re-measured or re-priced line keeps its
  //        description; a different line does not. This is what separates
  //        "the same sale, revised" from "a different sale that happens to
  //        total the same".
  if (quoteLines.length !== jobLineCount) return null;
  const jobLinesRes = await client.query(
    'SELECT line_index, description FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index',
    [Number(job.id)]
  );
  const jobDescs = jobLinesRes.rows.map((r: any) => normalizeLineDescription(r.description));
  const quoteDescs = quoteLines.map((r: any) => normalizeLineDescription(r.description));
  if (jobDescs.length !== quoteDescs.length) return null;
  for (let i = 0; i < jobDescs.length; i++) {
    if (jobDescs[i] !== quoteDescs[i]) return null;
  }

  // 8. Historical piece counts must resolve with certainty on the QUOTE too —
  //    the same protection the invoice writer applies to whatever it bills.
  const res013 = await resolveDocument013ForInvoicing(client, 'quote', quoteId);
  if (res013.blocked.length > 0) return null;
  const quotePieces = effectivePiecesByLineId(res013);

  // 12. And the money must land on the Job's declared value, through the ONE
  //     shared reconstruction, in exact NUMERIC, at the EXISTING tolerance.
  //     The JOB's discount and setup fee are used (they equal the quote's, by
  //     condition 9) so the Job remains the financial authority even here.
  const recon = await documentLinesReconstructedTotalTx(
    client, 'rel_quote_line_items', 'quote_id', quoteId, job.discount_pct, job.setup_fee, quotePieces
  );
  if (recon.lineCount === 0) return null;
  const jobValue = Number(job.value) || 0;
  if (Math.abs(jobValue - recon.total) > SOURCE_TOTAL_TOLERANCE) return null;

  return { quote, quoteLines, quotePieces, commercialTotal: recon.total };
}

/**
 * Writes a job invoice's line items, choosing the source. THE ORDINARY PATH IS
 * FIRST AND IS UNCHANGED: a job whose own lines reconcile to its value, and a
 * job with no lines at all, behave exactly as they did before this existed.
 * Only a job whose lines do NOT reconcile reaches the fallback, and only a
 * fully-proven linked Quote is accepted.
 *
 * When the fallback declines, the job's own lines are written anyway so that
 * assertJobInvoiceMatchesValueTx — which the caller runs next, unchanged —
 * produces the EXISTING refusal with its existing diagnostic.
 */
async function writeJobInvoiceLinesWithCommercialFallbackTx(
  client: PoolClient,
  invoiceId: number,
  job: any,
  jobLines: any[],
  jobPieces: Map<number, number>
): Promise<{ usedQuoteFallback: boolean; quoteId: number | null; quoteNumber: string | null }> {
  const none = { usedQuoteFallback: false, quoteId: null, quoteNumber: null };

  // ORDINARY PATH — no lines: the documented value-based fallback, untouched.
  if (jobLines.length === 0) {
    await writeInvoiceLinesFromJobTx(client, invoiceId, jobLines, job, jobPieces);
    return none;
  }

  // ORDINARY PATH — the job's own lines reconcile to its own value.
  const jobRecon = await jobLinesReconstructedTotalTx(
    client, Number(job.id), job.discount_pct, job.setup_fee, jobPieces
  );
  const jobValue = Number(job.value) || 0;
  if (Math.abs(jobValue - jobRecon.total) <= SOURCE_TOTAL_TOLERANCE) {
    await writeInvoiceLinesFromJobTx(client, invoiceId, jobLines, job, jobPieces);
    return none;
  }

  // The job's lines do not support its value. Is there a proven preserved
  // commercial source?
  const src = await resolveCommercialLineSourceTx(client, job, jobLines.length);
  if (src === null) {
    await writeInvoiceLinesFromJobTx(client, invoiceId, jobLines, job, jobPieces);
    return none;
  }

  // PROVEN. Write the commercial detail with the DEPLOYED quote writer — the
  // same one createInvoiceFromQuoteTx and syncLinkedInvoiceFromQuoteTx use, so
  // a fallback-sourced invoice is indistinguishable from any other invoice for
  // the same commercial content. The adjustment lines are built from the JOB's
  // discount and setup fee (equal to the quote's by condition 9), because the
  // Job is the financial authority.
  await writeQuoteInvoiceLinesTx(
    client, invoiceId, src.quoteLines,
    { setup_fee: job.setup_fee, discount_pct: job.discount_pct },
    src.quotePieces
  );

  // PROVENANCE. An additive marker on an existing NOT NULL DEFAULT '{}'::jsonb
  // column — no schema change, no second financial total, no second source of
  // truth. It records only WHERE the commercial detail came from, so anyone
  // auditing this document later reads it rather than inferring it.
  await client.query(
    `UPDATE rel_invoices
        SET legacy_data = COALESCE(legacy_data, '{}'::jsonb) || $2::jsonb
      WHERE id = $1`,
    [invoiceId, JSON.stringify({
      commercialLineSource: {
        kind: 'linked-quote-fallback',
        reason: 'job-lines-stale',
        quoteId: Number(src.quote.id),
        quoteNumber: String(src.quote.quote_number ?? ''),
        jobNumber: String(job.job_number ?? ''),
        at: new Date().toISOString(),
      },
    })]
  );

  return {
    usedQuoteFallback: true,
    quoteId: Number(src.quote.id),
    quoteNumber: String(src.quote.quote_number ?? ''),
  };
}

const INSTALL_STAGE = 7;

// ── COMPLETED → AUTO-INVOICE (2026-08-25) ──────────────────────────────────
// A Job reaching Completed must end up with EXACTLY ONE valid invoice, without
// anyone having to click "Create Invoice". That is a different CONTRACT from
// the explicit button — not a different implementation — so it is expressed
// here as a `mode` on the ONE writer that already exists, exactly the way
// createInvoiceFromQuoteTx's 'proforma-only' | 'direct' modes work a few
// hundred lines below. There is deliberately no second financial writer, no
// second numbering path, and no second set of historical/consistency guards:
//
//   'create' — the explicit "Create Invoice" contract, preserved byte-for-byte:
//              a job already flagged invoice_created is REFUSED ("already has
//              invoice ..."), because a person clicking that button on an
//              already-invoiced job is asking for something that would be a
//              duplicate, and telling them so is the honest answer.
//   'ensure' — the automatic contract: "make sure exactly one valid invoice
//              exists for this job". Reaching an already-invoiced job is the
//              NORMAL case here (a repeated lifecycle tick, a retry, a second
//              browser tab), so instead of refusing it RESOLVES the job's
//              canonical invoice and reuses it — same id, same number, same
//              lines, same payments — and creates nothing.
//
// What 'ensure' deliberately does NOT do is guess. Where the job's own linkage
// fields disagree with what rel_invoices actually holds (a ghost invoice_num
// with no accounting record behind it, a linked invoice carrying a different
// number, a number held by a voided record) it STOPS with a controlled
// business-rule error and changes nothing — the same posture read.ts's
// `invoiceLinkState: 'ambiguous'|'orphaned'` already reports to the UI, and the
// same posture backfill.ts takes on a duplicate source id. Silently minting a
// second number, or silently adopting someone else's document, is exactly the
// class of defect the invoice-canonicalisation work closed.
export type JobInvoiceMode = 'create' | 'ensure';

export interface JobInvoiceResult {
  invoiceId: number;
  invoiceNumber: string;
  legacyMapped?: boolean;
  jobRowVersion: number;
  jobStage: number;
  jobStatus: string;
  /** True only when a NEW rel_invoices row was written by this call. */
  created: boolean;
  /** True when an invoice that already existed was resolved and linked instead. */
  reused: boolean;
}

/** The explicit "Create Invoice" action. Behaviour unchanged. */
export async function createInvoiceForJob(jobId: number): Promise<JobInvoiceResult> {
  return jobInvoiceTx(jobId, 'create');
}

/**
 * "This job is Completed — make sure it has exactly one valid invoice."
 * Idempotent by contract: calling it twice, concurrently or after a retry,
 * yields the same single invoice and consumes exactly one document number.
 */
export async function ensureInvoiceForJob(jobId: number): Promise<JobInvoiceResult> {
  return jobInvoiceTx(jobId, 'ensure');
}

/** Case/whitespace-insensitive document-number comparison, matching the rule
 *  read.ts's resolveJobInvoiceLinks and deleteInvoice already use. */
function sameDocNumber(a: unknown, b: unknown): boolean {
  return String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase();
}

async function jobInvoiceTx(jobId: number, mode: JobInvoiceMode): Promise<JobInvoiceResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const jobRes = await client.query('SELECT * FROM rel_jobs WHERE id = $1 FOR UPDATE', [jobId]);
    if (jobRes.rowCount === 0) throw new BusinessRuleError(`job ${jobId} not found`);
    const job = jobRes.rows[0];

    // HISTORICAL PIECES PROTECTION (2026-08-25). Resolved ONCE, on this
    // client so it sees the row this transaction has locked, and BEFORE any
    // branch below reserves a document number — a refusal must never consume a
    // number from the atomic pool. Cheap for the common case: a modern job
    // whose lines all carry a piece count resolves straight off the column.
    const jobPieces = await resolveDocument013ForInvoicing(client, 'job', jobId);
    assertNo013Blockers(jobPieces);
    const jobPiecesMap = effectivePiecesByLineId(jobPieces);

    if (job.invoice_num) {
      if (job.invoice_created && mode === 'create') {
        throw new BusinessRuleError(`job ${jobId} (${job.job_number}) already has invoice ${job.invoice_num}`);
      }

      // 'ensure' only — GHOST / AMBIGUOUS LINKAGE, resolved before anything is
      // read or written on the number itself. A job that already points at an
      // invoice by job_id, under a DIFFERENT number from the one stamped on the
      // job, is the state read.ts reports as 'ambiguous': two records disagree
      // about which document this job's money lives on, and only a person can
      // say which is right. The explicit 'create' path never reaches here for an
      // already-invoiced job (it refused above) and is untouched.
      if (mode === 'ensure') {
        const linkedRes = await client.query(
          `SELECT id, invoice_number FROM rel_invoices
            WHERE job_id = $1 AND COALESCE(status, '') <> 'void' ORDER BY id`,
          [jobId]
        );
        const mismatched = linkedRes.rows.filter((r) => !sameDocNumber(r.invoice_number, job.invoice_num));
        if (mismatched.length > 0) {
          throw new LegacyInvoiceConflictError(
            `Job ${job.job_number} could not be invoiced automatically: it is recorded as invoice ${job.invoice_num}, ` +
            `but the invoice actually linked to it is ${mismatched.map((r) => r.invoice_number).join(', ')}. ` +
            `Two records disagree about which invoice this job's money belongs to, so nothing was created or changed and ` +
            `no invoice number was used. Open the job and its invoice and confirm which one is correct.`,
            { jobId, jobNumber: job.job_number, jobInvoiceNumber: job.invoice_num, linkedInvoices: mismatched.map((r) => ({ id: r.id, invoiceNumber: r.invoice_number })) }
          );
        }
      }

      const existingInvRes = await client.query(
        `SELECT id, job_id, status FROM rel_invoices WHERE company_code = $1 AND invoice_number = $2 FOR UPDATE`,
        [job.company_code, job.invoice_num]
      );

      if ((existingInvRes.rowCount ?? 0) > 0) {
        const existingInv = existingInvRes.rows[0];
        // 'ensure' only — the number on the job is held by a VOIDED record. A
        // voided invoice is not this job's invoice (read.ts excludes it
        // everywhere), so it must not be adopted; and the number cannot be
        // re-issued underneath it either, because rel_invoices is UNIQUE on
        // (company_code, invoice_number). Automatic invoicing therefore stops
        // and says exactly that, rather than guessing in either direction.
        if (mode === 'ensure' && String(existingInv.status ?? '') === 'void') {
          throw new BusinessRuleError(
            `Job ${job.job_number} could not be invoiced automatically: it is recorded as invoice ${job.invoice_num}, ` +
            `but that invoice has been voided. A voided document is not a valid invoice and its number cannot be re-issued, ` +
            `so nothing was created and no invoice number was used. Clear the invoice number from the job (or restore the ` +
            `voided invoice) and invoice it again.`
          );
        }
        if (existingInv.job_id !== null && Number(existingInv.job_id) !== jobId) {
          throw new LegacyInvoiceConflictError(
            `job ${jobId} (${job.job_number}) carries invoice number ${job.invoice_num}, but that number already belongs to a different invoice (rel_invoices id=${existingInv.id}, linked to job_id=${existingInv.job_id}). Refusing to reassign or duplicate — resolve this historical numbering collision manually before invoicing this job.`,
            { jobId, jobNumber: job.job_number, invoiceNumber: job.invoice_num, conflictingInvoiceId: existingInv.id, conflictingJobId: existingInv.job_id }
          );
        }
        if (existingInv.job_id === null) {
          // POST-MIGRATION STABILIZATION (2026-08-24) — BUG 6, see the block
          // above the fresh-invoice INSERT below: `reference` is the ONLY key
          // the frontend's job-invoice de-duplication uses, so it must be set
          // on every branch that links an invoice to a job, not just the fresh
          // one. COALESCE so a manually-entered reference is never overwritten.
          await client.query(
            `UPDATE rel_invoices SET job_id = $1, job_number_raw = $2, reference = COALESCE(NULLIF(reference, ''), $2) WHERE id = $3`,
            [jobId, job.job_number, existingInv.id]
          );
        }
        const jobUpdRes1 = await client.query(
          `UPDATE rel_jobs SET invoice_created = true, invoice_date = COALESCE(invoice_date, CURRENT_DATE), invoice_status = COALESCE(invoice_status, 'pending'),
             status = CASE WHEN stage >= $2 THEN 'invoiced' ELSE status END,
             stage  = CASE WHEN stage >= $2 THEN 9 ELSE stage END,
             row_version = row_version + 1, updated_at = NOW() WHERE id = $1 RETURNING row_version, stage, status`,
          [jobId, INSTALL_STAGE]
        );
        await settleNewChainMemberPaymentStatusTx(client, 'job', jobId);
        await linkCancelledInvoiceReplacementsTx(client, 'job', jobId);
        await client.query('COMMIT');
        return { invoiceId: existingInv.id, invoiceNumber: job.invoice_num, legacyMapped: true, jobRowVersion: jobUpdRes1.rows[0].row_version, jobStage: jobUpdRes1.rows[0].stage, jobStatus: jobUpdRes1.rows[0].status, created: false, reused: true };
      }

      // 'ensure' only — GHOST LINKAGE. The job is FLAGGED as already invoiced
      // (invoice_created = true) and names a number, but no accounting record
      // for that number exists: read.ts reports this exact shape as
      // `invoiceLinkState: 'orphaned'`. It is NOT safe for an automatic step to
      // resolve: it cannot tell a genuine pre-cutover job invoice (which the
      // explicit path below does reconstruct, deliberately, on a person's
      // click) from linkage left behind by something that went wrong. So it
      // stops, changes nothing, and says what a person needs to decide. The
      // 'create' path is unchanged — it still reconstructs the record from the
      // job's own lines under the same total-consistency guard.
      if (mode === 'ensure' && job.invoice_created) {
        throw new BusinessRuleError(
          `Job ${job.job_number} could not be invoiced automatically: it is already marked as invoiced under ` +
          `${job.invoice_num}, but no invoice record with that number exists. Nothing was created and no invoice ` +
          `number was used. Open the job and confirm whether ${job.invoice_num} is a real invoice before it is raised again.`
        );
      }

      // No rel_invoices row exists for this number yet at all — create
      // exactly one, using the job's EXISTING invoice_num verbatim (never
      // reserved from the atomic counter, since a number is already on
      // record for this job).
      const legacyLineItemsRes = await client.query('SELECT * FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index', [jobId]);
      const legacyInvRes = await client.query(
        `WITH new_id AS (SELECT nextval('rel_invoices_id_seq') AS id)
         INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, contact_name, contact_email, contact_address, reference, job_id, job_number_raw, quote_id, quote_number_raw, status, issue_date, legacy_data)
         SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $10, $11, $6, $5, $6, $7, $8, 'sent', COALESCE($9::date, CURRENT_DATE), '{}'::jsonb FROM new_id
         RETURNING id`,
        [job.invoice_num, job.company_code, job.customer_id, job.customer_name_raw, jobId, job.job_number, job.quote_id, job.quote_number_raw, job.invoice_date,
         job.email, job.address]
      );
      const legacyInvoiceId = legacyInvRes.rows[0].id;
      await copyCustomerRefTx(client, 'rel_invoices', legacyInvoiceId, 'rel_jobs', jobId);
      // Ordinary Job-line path first; the preserved commercial-line fallback
      // only where the Job's own lines no longer support its value. The final
      // assertion below is UNCHANGED either way — the Job stays the authority.
      await writeJobInvoiceLinesWithCommercialFallbackTx(client, legacyInvoiceId, job, legacyLineItemsRes.rows, jobPiecesMap);
      await assertJobInvoiceMatchesValueTx(client, legacyInvoiceId, job, legacyLineItemsRes.rows.length, jobPiecesMap);
      const jobUpdRes2 = await client.query(
        `UPDATE rel_jobs SET invoice_created = true, invoice_date = COALESCE(invoice_date, CURRENT_DATE), invoice_status = COALESCE(invoice_status, 'pending'),
           status = CASE WHEN stage >= $2 THEN 'invoiced' ELSE status END,
           stage  = CASE WHEN stage >= $2 THEN 9 ELSE stage END,
           row_version = row_version + 1, updated_at = NOW() WHERE id = $1 RETURNING row_version, stage, status`,
        [jobId, INSTALL_STAGE]
      );
      await settleNewChainMemberPaymentStatusTx(client, 'job', jobId);
      await linkCancelledInvoiceReplacementsTx(client, 'job', jobId);
      await client.query('COMMIT');
      return { invoiceId: legacyInvoiceId, invoiceNumber: job.invoice_num, legacyMapped: true, jobRowVersion: jobUpdRes2.rows[0].row_version, jobStage: jobUpdRes2.rows[0].stage, jobStatus: jobUpdRes2.rows[0].status, created: true, reused: false };
    }

    // ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 6, IDEMPOTENCY ───────
    // REQUIRED INVARIANT: "invoice creation is idempotent; repeated clicks/
    // retries do not create duplicates; existing invoice is reused; document
    // number reserved once."
    //
    // Repeated clicks were already safe by accident — the `SELECT ... FOR
    // UPDATE` on the job at the top of this function serialises them, and the
    // second one hits the `already has invoice` refusal. What was NOT safe is
    // the case where an invoice for this job's work already exists but the JOB
    // row doesn't know about it: an invoice created from the quote
    // (finalizeProformaToInvoice) before the job existed, or a manual invoice
    // referencing this job number. In both cases job.invoice_num is NULL, so
    // control reached the reservation below and minted a SECOND number for work
    // already invoiced — a genuinely duplicate document, and one that burns a
    // number from the atomic pool permanently.
    //
    // Checked BEFORE any reservation, so the number pool is never touched on
    // the reuse path. Adoption is deliberately narrow: ONLY an invoice already
    // pointing at this job (job_id), or one linked to this job's source quote
    // (quote_id). Anything else falls through to a fresh reservation.
    //
    // 2026-08-24: this comment previously also claimed an invoice "carrying
    // this job's number as its reference" was adopted. It never was, and it
    // MUST NOT be — `reference` is a free-text field a person types, so
    // adopting on it lets a standalone invoice for a DIFFERENT customer be
    // absorbed into this job (relinking their document and leaving this job's
    // own work uninvoiced while marking it Invoiced). That invariant is
    // asserted by relational.post-migration-stabilization.stress.ts [R2a].
    // The frontend's own createInvoiceNow guard (getJobManualInvoice) is the
    // right place for the softer reference-based match, because it only ever
    // OPENS the existing invoice — it never rewrites ownership.
    const reusableInvRes = await client.query(
      `SELECT id, invoice_number FROM rel_invoices
        WHERE company_code = $1
          AND COALESCE(status, '') <> 'void'
          AND ( job_id = $2
                OR ( job_id IS NULL
                     AND $3::bigint IS NOT NULL
                     AND quote_id = $3::bigint ) )
        ORDER BY (job_id IS NOT DISTINCT FROM $2::bigint) DESC, id ASC
        LIMIT 1
        FOR UPDATE`,
      [job.company_code, jobId, job.quote_id ?? null]
    );
    if ((reusableInvRes.rowCount ?? 0) > 0) {
      const reusable = reusableInvRes.rows[0];
      await client.query(
        `UPDATE rel_invoices SET job_id = $1, job_number_raw = $2, reference = COALESCE(NULLIF(reference, ''), $2) WHERE id = $3`,
        [jobId, job.job_number, reusable.id]
      );
      const jobUpdReuse = await client.query(
        `UPDATE rel_jobs SET invoice_num = $1, invoice_date = COALESCE(invoice_date, CURRENT_DATE), invoice_created = true,
           invoice_status = COALESCE(invoice_status, 'pending'),
           status = CASE WHEN stage >= $3 THEN 'invoiced' ELSE status END,
           stage  = CASE WHEN stage >= $3 THEN 9 ELSE stage END,
           row_version = row_version + 1, updated_at = NOW() WHERE id = $2 RETURNING row_version, stage, status`,
        [reusable.invoice_number, jobId, INSTALL_STAGE]
      );
      await settleNewChainMemberPaymentStatusTx(client, 'job', jobId);
      await linkCancelledInvoiceReplacementsTx(client, 'job', jobId);
      await client.query('COMMIT');
      return {
        invoiceId: reusable.id, invoiceNumber: reusable.invoice_number, legacyMapped: true,
        jobRowVersion: jobUpdReuse.rows[0].row_version, jobStage: jobUpdReuse.rows[0].stage, jobStatus: jobUpdReuse.rows[0].status,
        created: false, reused: true,
      };
    }

    // 2026-12-01: a job whose cancelled invoice was replaced on another
    // document is not billable again (see findCancelledReplacementBlockTx).
    // Before the reservation, so a refusal never consumes a number.
    await assertNotCancelledAndReplacedTx(client, 'job', job);

    const invoiceNumber = await reserveDocumentNumberWithClient(client, job.company_code, 'invoice');

    const lineItemsRes = await client.query('SELECT * FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index', [jobId]);

    // ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 6 ROOT CAUSE ─────────
    // "INV-00099 appeared twice — one with the correct value, one at R0.00."
    //
    // There are NOT two invoice rows: rel_invoices carries
    // UNIQUE (company_code, invoice_number) (007_relational_core.sql), so the
    // database cannot hold a duplicate. The duplicate is produced client-side,
    // by getAllInvoicesUnified()'s merge of (a) invoices derived from
    // jobs[].invoiceNum and (b) the accInvoices array. That merge de-duplicates
    // on exactly ONE key — the invoice's `reference` matching the job's number
    // (getManualInvoiceJobRefs) — and createInvoiceForJob never wrote
    // `reference` at all. With reference NULL the job-derived row and the real
    // relational row both survived the merge: the same INV number twice, the
    // job-derived one showing the job's value and the relational one showing
    // R0.00 (the second half of this bug, fixed in read.ts, which emitted the
    // line array as `items` while every consumer reads `lineItems`).
    //
    // Setting reference = the job number on creation restores the de-dup key
    // for every invoice created from here on. contact_email/contact_address are
    // filled from the job at the same time — they were left NULL before, so a
    // job invoice opened in Accounting showed no contact details.
    const invRes = await client.query(
      `WITH new_id AS (SELECT nextval('rel_invoices_id_seq') AS id)
       INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, contact_name, contact_email, contact_address, reference, job_id, job_number_raw, quote_id, quote_number_raw, status, issue_date, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $9, $10, $6, $5, $6, $7, $8, 'sent', CURRENT_DATE, '{}'::jsonb FROM new_id
       RETURNING id`,
      [invoiceNumber, job.company_code, job.customer_id, job.customer_name_raw, jobId, job.job_number, job.quote_id, job.quote_number_raw,
       job.email, job.address]
    );
    const invoiceId = invRes.rows[0].id;
    await copyCustomerRefTx(client, 'rel_invoices', invoiceId, 'rel_jobs', jobId);

    // Ordinary Job-line path first; the preserved commercial-line fallback only
    // where the Job's own lines no longer support its value. The final
    // assertion below is UNCHANGED either way — the Job stays the authority.
    await writeJobInvoiceLinesWithCommercialFallbackTx(client, invoiceId, job, lineItemsRes.rows, jobPiecesMap);
    await assertJobInvoiceMatchesValueTx(client, invoiceId, job, lineItemsRes.rows.length, jobPiecesMap);

    const jobUpdRes3 = await client.query(
      `UPDATE rel_jobs SET invoice_num = $1, invoice_date = CURRENT_DATE, invoice_created = true, invoice_status = 'pending',
         status = CASE WHEN stage >= $3 THEN 'invoiced' ELSE status END,
         stage  = CASE WHEN stage >= $3 THEN 9 ELSE stage END,
         row_version = row_version + 1, updated_at = NOW() WHERE id = $2 RETURNING row_version, stage, status`,
      [invoiceNumber, jobId, INSTALL_STAGE]
    );

    // See the chain-payment-status note in convertQuoteToJob above: one
    // chain-aware call settles this job AND the invoice just created for it.
    await settleNewChainMemberPaymentStatusTx(client, 'job', jobId);
    await linkCancelledInvoiceReplacementsTx(client, 'job', jobId);

    await client.query('COMMIT');
    return { invoiceId, invoiceNumber, jobRowVersion: jobUpdRes3.rows[0].row_version, jobStage: jobUpdRes3.rows[0].stage, jobStatus: jobUpdRes3.rows[0].status, created: true, reused: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// FINAL CUTOVER BLOCKER COMPLETION (2026-08-22): until now the ONLY ways an
// invoice could ever be created relationally were createInvoiceForJob and
// finalizeProformaToInvoice below — a standalone "manual invoice" (no job,
// no quote — Sales/Accounting's own New Invoice action) had no relational
// path at all, and there was no PUT/DELETE for an invoice of any kind. That
// meant once "accInvoices" cut over, manual invoicing, invoice editing, and
// invoice deletion would all fail loud with no working replacement. These
// three functions close that gap, reusing the exact same
// reserve/lock/row_version/replace-lines conventions already established by
// createQuote/updateQuote/createInvoiceForJob above — no new architecture.
async function replaceInvoiceLinesTx(client: PoolClient, invoiceId: number, lines: InvoiceLineItemPatch[]): Promise<void> {
  await client.query('DELETE FROM rel_invoice_line_items WHERE invoice_id = $1', [invoiceId]);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const qty = Number(l.qty) || 0;
    const unitAmount = Number(l.unitAmount) || 0;
    await client.query(
      `INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, account_code, tax_type, legacy_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb)`,
      [invoiceId, i, l.description ?? null, qty, unitAmount, l.accountCode ?? '4000', l.taxType ?? '15%']
    );
  }
}

export interface InvoiceLineItemPatch { description?: string | null; qty: number; unitAmount: number; accountCode?: string | null; taxType?: string | null }
export interface CreateManualInvoiceInput {
  companyCode: string; customerId?: number | null; customerRef?: string | null; contactName: string; contactEmail?: string | null;
  contactAddress?: string | null; reference?: string | null; status?: string | null;
  issueDate?: string | null; dueDate?: string | null; lines: InvoiceLineItemPatch[];
}
// A standalone invoice not tied to any job/quote — company-scoped
// reservation (matches createInvoiceForJob's own reservation), never the
// global counter used by job/po/creditNote.
export async function createManualInvoice(input: CreateManualInvoiceInput): Promise<{ id: number; invoiceNumber: string; rowVersion: number }> {
  if (!input.contactName || !input.contactName.trim()) throw new BusinessRuleError('"contactName" is required to create an invoice');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const invoiceNumber = await reserveDocumentNumberWithClient(client, input.companyCode, 'invoice');
    const invRes = await client.query(
      `WITH new_id AS (SELECT nextval('rel_invoices_id_seq') AS id)
       INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, contact_name, contact_email, contact_address, reference, status, issue_date, due_date, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::date, CURRENT_DATE), $10::date, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      // `|| null` rather than `?? null` on the two DATE params: an empty-string
      // date from the form must become NULL, not '' — see updateInvoice's note.
      [invoiceNumber, input.companyCode, input.customerId ?? null, input.contactName.trim(), input.contactEmail ?? null,
       input.contactAddress ?? null, input.reference ?? null, input.status ?? 'sent', input.issueDate || null, input.dueDate || null]
    );
    const invoiceId = invRes.rows[0].id;
    await setCustomerRefTx(client, 'rel_invoices', invoiceId, input.customerRef);
    await replaceInvoiceLinesTx(client, invoiceId, input.lines || []);
    await client.query('COMMIT');
    return { id: invoiceId, invoiceNumber, rowVersion: invRes.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface InvoicePatchInput {
  contactName?: string; contactEmail?: string | null; contactAddress?: string | null;
  reference?: string | null; status?: string | null; issueDate?: string | null; dueDate?: string | null;
  lines?: InvoiceLineItemPatch[];
}
export async function updateInvoice(id: number, expectedVersion: number, patch: Partial<InvoicePatchInput>): Promise<{ rowVersion: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT row_version, status, invoice_number FROM rel_invoices WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`invoice ${id} not found`);
    // 2026-11-19 — CANCELLED INVOICES ARE A RECORD, NOT A DOCUMENT IN PLAY.
    // Checked before the version so a stale editor is told the real reason. A
    // cancelled invoice can be neither edited nor put back into use from here,
    // and an active one is cancelled only through cancelInvoice (which also
    // releases the job's invoice link and records who/when/why) — a bare
    // status:'void' edit would leave the job pointing at a dead invoice.
    assertInvoiceNotCancelled(curRes.rows[0], 'edited');
    if (String((patch as any).status ?? '') === 'void') {
      throw new BusinessRuleError(
        `Invoice ${curRes.rows[0].invoice_number} cannot be set to "void" by editing it. Use "Cancel invoice" instead — ` +
        `it keeps the invoice on record, releases the job so a replacement can be raised and records who cancelled it and why.`
      );
    }
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_invoices', id);

    const colMap: Record<string, string> = {
      contactName: 'contact_name', contactEmail: 'contact_email', contactAddress: 'contact_address',
      reference: 'reference', status: 'status', issueDate: 'issue_date', dueDate: 'due_date',
    };
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }
    const linesChanged = Array.isArray(patch.lines);
    if (linesChanged) {
      await replaceInvoiceLinesTx(client, id, patch.lines!);
    }
    if (sets.length === 0 && !linesChanged) {
      await client.query('COMMIT');
      return { rowVersion: curRes.rows[0].row_version };
    }
    vals.push(id); const idIdx = vals.length;
    const setClause = sets.length ? sets.join(', ') + ', ' : '';
    const res = await client.query(
      `UPDATE rel_invoices SET ${setClause}row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );
    await client.query('COMMIT');
    return { rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── INVOICE-DELETE / SALES-vs-ACCOUNTING REPAIR (2026-08-24) — ROOT CAUSE ──
// An invoice is represented in this system TWO ways at once, by design (see
// the header comment above CREATE TABLE rel_invoices in
// database/migrations/007_relational_core.sql): as a freestanding
// rel_invoices row, AND — when it belongs to a job — as invoice linkage
// fields stamped onto that job (invoice_num / invoice_date / invoice_due /
// invoice_created / invoice_status). createInvoiceForJob above writes BOTH,
// in one transaction, on every one of its three branches.
//
// This function used to reverse only the first. Every invoice list in the
// frontend — Sales -> Invoices (jobInvItems), Accounting -> Invoices
// (getJobInvoices), getAllInvoicesUnified (dashboard counts + consistency
// audit), the Payments tab, and the dashboard revenue tile — SYNTHESISES a
// job-derived invoice row out of job.invoiceNum, and suppresses it only
// while a live accInvoices record still references that job. So deleting a
// job's invoice removed the very record that was suppressing the job-side
// twin: the invoice did not disappear, it silently changed source from
// 'manual' to 'job' and carried on being listed under the SAME invoice
// number and the same amount. Worse, the job was then permanently stuck —
// createInvoiceForJob refuses a job whose invoice_created is already true,
// and Accounting renders no delete control at all for a source==='job' row,
// so the leftover could neither be re-invoiced nor removed.
//
// The fix is to make the delete reverse the same two-part write the create
// performed, atomically: the invoice row (plus its own payments and, by
// cascade, its line items) AND the job-side linkage that represents it.
//
// SCOPE — this is the part that has to be exactly right, because getting it
// wrong destroys another job's financial data. rel_invoices has UNIQUE
// (company_code, invoice_number); rel_jobs has NO such constraint, so two
// jobs CAN legitimately carry the same invoice_num — that is precisely the
// historical numbering collision LegacyInvoiceConflictError quarantines
// above, and which the codebase says must never be auto-resolved. So the
// reversal is scoped to the job this invoice is actually LINKED to:
//   * rel_invoices.job_id is set on every branch of createInvoiceForJob and
//     by convertQuoteToJob's relink, so when it is present it names the one
//     job, unambiguously, and nothing else is touched.
//   * job_id can be NULL on a BACKFILLED invoice whose JSON record carried
//     no jobId (backfill.ts only sets it from rec.jobId) while the job's own
//     JSON still carried the invoice number. There, and only there, the job
//     is resolved by (company_code, invoice_num) — case- and whitespace-
//     insensitively, because backfill stores both sides verbatim from JSON.
//     If that resolves to MORE THAN ONE job it is the quarantined collision:
//     nothing is cleared, and the candidates are returned as `ambiguousJobs`
//     so a person can decide, exactly as LegacyInvoiceConflictError intends.
// A job is also only cleared if it actually has linkage to clear, and never
// when it carries a DIFFERENT invoice number — so no job's row_version is
// bumped (and no editor is given a spurious 409) for a no-op.
//
// Nothing else about the job is touched: its stage/status stay where the
// business actually is (an invoice being deleted does not un-install a
// sign), and its own job-owned payments (rel_payments owner_type='job') are
// its own, not the invoice's — which is why invoice_status is RECOMPUTED
// from those surviving payments rather than simply nulled: a job that has
// been paid directly must not be reported as unpaid because its invoice
// record was removed. The consumed INV number is deliberately NOT returned
// to the counter — re-invoicing mints the next number, which is the normal
// accounting treatment of a deleted document.
//
// LOCK ORDER: createInvoiceForJob takes rel_jobs FOR UPDATE and then
// rel_invoices. This function must take them in the SAME order or a
// concurrent create/delete pair can deadlock, so it reads the invoice's
// identity unlocked first, locks the job rows, and only then locks and
// version-checks the invoice. company_code/invoice_number are immutable
// (updateInvoice's colMap contains neither), so that unlocked read cannot go
// stale — but job_id is NOT immutable (createInvoiceForJob's adoption branch
// and convertQuoteToJob both assign it, neither bumping row_version), so it
// is re-read under the invoice's own lock and any change aborts the delete
// as a conflict rather than clearing a job that was never locked. For the
// same reason the final UPDATE is restricted to the ids locked earlier
// (`id = ANY($1)`) instead of re-evaluating the predicate against a fresh
// READ COMMITTED snapshot.
//
// 2026-11-19 — NO LONGER REACHABLE FROM THE API. DELETE /invoices/:id and
// POST /invoices/:id/cancel both run cancelInvoice (below), which keeps the
// invoice on record. This hard delete is retained, unrouted, only because the
// DB-backed stress suites that pin its job-linkage reversal call it directly
// (cancelInvoice reuses that reversal unchanged). Do not wire it to a route.
export async function deleteInvoice(id: number, expectedVersion: number): Promise<{
  deleted: true;
  clearedJobs: Array<{ id: number; sourceId: string; jobNumber: string; rowVersion: number }>;
  ambiguousJobs: Array<{ id: number; jobNumber: string }>;
  creditReleased: number;
}> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const identRes = await client.query(
      'SELECT company_code, invoice_number, job_id FROM rel_invoices WHERE id = $1', [id]
    );
    if (identRes.rowCount === 0) throw new BusinessRuleError(`invoice ${id} not found`);
    const companyCode: string = identRes.rows[0].company_code;
    const invoiceNumber: string = identRes.rows[0].invoice_number;
    const identJobId: number | null = identRes.rows[0].job_id === null ? null : Number(identRes.rows[0].job_id);

    let targetJobIds: number[] = [];
    let ambiguousJobs: Array<{ id: number; jobNumber: string }> = [];
    if (identJobId !== null) {
      targetJobIds = [identJobId];
    } else {
      const matchRes = await client.query(
        `SELECT id, job_number FROM rel_jobs
          WHERE company_code = $1 AND UPPER(BTRIM(invoice_num)) = UPPER(BTRIM($2)) ORDER BY id`,
        [companyCode, invoiceNumber]
      );
      if (matchRes.rowCount === 1) targetJobIds = [Number(matchRes.rows[0].id)];
      else if ((matchRes.rowCount ?? 0) > 1) {
        ambiguousJobs = matchRes.rows.map((r) => ({ id: Number(r.id), jobNumber: r.job_number }));
      }
    }
    if (targetJobIds.length > 0) {
      await client.query('SELECT id FROM rel_jobs WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [targetJobIds]);
    }

    const curRes = await client.query('SELECT row_version, job_id FROM rel_invoices WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`invoice ${id} not found`);
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_invoices', id);
    const lockedJobId: number | null = curRes.rows[0].job_id === null ? null : Number(curRes.rows[0].job_id);
    if (lockedJobId !== identJobId) throw new ConcurrencyConflictError('rel_invoices', id);

    // FINANCIAL SAFETY (2026-08-24). The invoice's own payment history goes
    // with it — the existing, explicit business rule, which the confirmation
    // dialog states in full before anything is deleted. But a 'Credit'
    // payment is not just history: it CONSUMED a customer credit note, and
    // deleting it without releasing that consumption silently burns the
    // customer's credit. deletePayment has always released it; this path
    // never did, because it deleted the rows with raw SQL. Both now go
    // through the same releaseCreditForPaymentTx, so credit notes stay
    // internally correct whichever way a payment is removed.
    const invPaysRes = await client.query(
      `SELECT id, method, owner_type, owner_id, amount FROM rel_payments
        WHERE owner_type = 'invoice' AND owner_id = $1 ORDER BY id FOR UPDATE`,
      [id]
    );
    let creditReleased = 0;
    // 2026-11-26 (customer credit): never destroy a credit entry or a receipt
    // that funded credit along with the invoice — they must be reversed first
    // so the credit returns to its exact source.
    await assertOwnerDeletableTx(client, 'invoice', id, `Invoice ${invoiceNumber}`);
    // (Nothing to release: the guard above refuses any credit entry.)
    await client.query(`DELETE FROM rel_payments WHERE owner_type = 'invoice' AND owner_id = $1`, [id]);
    await client.query('DELETE FROM rel_invoices WHERE id = $1', [id]);
    // The second half of the same reversal. row_version is bumped so any
    // editor holding this job open gets the normal 409 stale_record instead
    // of silently writing the cleared linkage back; the new version is
    // returned so the client that performed the delete stays current.
    const clearedRes = targetJobIds.length > 0
      ? await client.query(
          `UPDATE rel_jobs
              SET invoice_num = NULL, invoice_date = NULL, invoice_due = NULL,
                  invoice_created = false, invoice_status = NULL,
                  row_version = row_version + 1, updated_at = NOW()
            WHERE id = ANY($1::bigint[])
              AND (invoice_num IS NULL OR UPPER(BTRIM(invoice_num)) = UPPER(BTRIM($2)))
              AND (invoice_num IS NOT NULL OR invoice_created OR invoice_status IS NOT NULL
                   OR invoice_date IS NOT NULL OR invoice_due IS NOT NULL)
            RETURNING id, source_id, job_number, row_version`,
          [targetJobIds, invoiceNumber]
        )
      : { rows: [] as any[] };
    // A cleared job may still hold payments of its OWN (owner_type='job'),
    // which this delete does not touch and must not misreport. invoice_status
    // is the column those payments' status lives in, so where any survive it
    // is recomputed from them (recomputeOwnerPaymentStatus does not bump
    // row_version, so the version returned above stays correct); where none
    // do, NULL is the true reversal of createInvoiceForJob's stamp.
    for (const r of clearedRes.rows) {
      const paidRes = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM rel_payments WHERE owner_type = 'job' AND owner_id = $1`,
        [Number(r.id)]
      );
      if (Number(paidRes.rows[0].total) > 0) await recomputeOwnerPaymentStatus(client, 'job', Number(r.id));
    }
    await client.query('COMMIT');
    return {
      deleted: true,
      clearedJobs: clearedRes.rows.map((r) => ({
        id: Number(r.id), sourceId: String(r.source_id), jobNumber: r.job_number, rowVersion: r.row_version,
      })),
      ambiguousJobs,
      creditReleased,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── CANCEL INVOICE (2026-11-19) ─────────────────────────────────────────────
// THE DEFECT THIS CLOSES. "Cancelling" an invoice had exactly one
// implementation: deleteInvoice above — a HARD delete. The row, its lines and
// its own payments were destroyed, so the number vanished from Sales and
// Accounting. INV-00219 only ever showed as "Cancelled by Admin" because a
// placeholder was inserted by hand afterwards (scripts/record-cancelled-
// invoice.ts); when its replacement INV-00223 was cancelled the same way and
// nobody ran the script, INV-00223 simply disappeared.
//
// THE RULE NOW. An invoice is never deleted. Cancelling it:
//   * KEEPS the rel_invoices row and every rel_invoice_line_items row exactly
//     as issued — number, company, customer, contact, dates, lines, amounts.
//   * sets status 'void' — the one status every total, balance, statement,
//     aged-debtor, revenue, export and settlement path already excludes, and
//     every job/quote linkage lookup already skips. No new status, no new
//     column, no migration.
//   * records who cancelled it, when and why in legacy_data (additive `||`
//     merge — the same pattern as commercialLineSource and the legacy rounding
//     marker; read.ts spreads legacy_data onto the hydrated record).
//   * RELEASES the job: job_id / quote_id are cleared on the invoice (the
//     numbers stay as text, the ids are kept in the marker) and the job's own
//     invoice linkage is reversed exactly as deleteInvoice reversed it, so the
//     job can be invoiced again under the next number. This is the same shape
//     as the working INV-00219 record.
//   * never touches rel_payments, credit notes, the document counter, the job's
//     value/lines/stage, or the quote.
//
// MONEY ON THE INVOICE. Payments recorded against the JOB or the QUOTE are not
// the invoice's: they stay where they are and are counted, once, against the
// replacement through the normal chain resolution. A payment (or applied
// credit) recorded directly ON this invoice is different — voiding the invoice
// would take real received money out of every total. That is refused, with the
// amount, so a person decides where it belongs (re-record it on the job, or
// credit it) before the invoice is cancelled. Nothing is deleted or moved here.
// Zero-value payment rows carry no money and are left in place untouched.
//
// IDEMPOTENT. Cancelling an already-cancelled invoice changes nothing and
// reports `alreadyCancelled` — whatever version the caller holds — so a
// double-click, a retry after a timeout and a second session all converge on
// the one record with no second marker, no second job clear and no error.
//
// LOCK ORDER is deleteInvoice's (jobs, then the invoice) for the same reason.
export interface CancelInvoiceActor { id?: string | number | null; email?: string | null; name?: string | null; role?: string | null }
export interface CancelInvoiceResult {
  cancelled: true;
  alreadyCancelled: boolean;
  invoiceId: number;
  invoiceNumber: string;
  rowVersion: number;
  status: 'void';
  /** The cancellation fields now on the record (as read.ts will hydrate them). */
  marker: Record<string, any>;
  clearedJobs: Array<{ id: number; sourceId: string; jobNumber: string; rowVersion: number }>;
  ambiguousJobs: Array<{ id: number; jobNumber: string }>;
}

const CANCEL_MARKER_KEYS = [
  'cancelledByAdmin', 'cancelledAt', 'cancelledBy', 'cancelledById', 'cancelledReason', 'cancelledVia',
  'statusBeforeCancel', 'originalJobId', 'originalJobNum', 'originalQuoteId', 'originalQuoteNum',
  'originalDetailRetained', 'replacedBy', 'replacedById', 'replacedAt',
];
function pickCancelMarker(legacy: any): Record<string, any> {
  const src = (legacy && typeof legacy === 'object') ? legacy : {};
  const out: Record<string, any> = {};
  for (const k of CANCEL_MARKER_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/** THE ONE SHAPE of the cancellation record kept in rel_invoices.legacy_data.
 *  Used by cancelInvoice and by scripts/record-cancelled-invoice.ts (historical
 *  recovery of an invoice that was hard-deleted before 2026-11-19), so a
 *  recovered record and a normally cancelled one read identically. */
export function buildInvoiceCancellationMarker(f: {
  cancelledBy?: string | null; cancelledById?: string | null; reason?: string | null; via: string;
  cancelledAt?: string | null; statusBeforeCancel?: string | null;
  originalJobId?: number | null; originalJobNum?: string | null;
  originalQuoteId?: number | null; originalQuoteNum?: string | null;
  originalDetailRetained: boolean; replacedBy?: string | null; replacedById?: number | null;
}): Record<string, any> {
  const reason = (f.reason == null ? '' : String(f.reason)).trim().slice(0, 500);
  const now = new Date().toISOString();
  return {
    cancelledByAdmin: true,
    cancelledAt: f.cancelledAt || now,
    cancelledBy: f.cancelledBy ?? null,
    cancelledById: f.cancelledById ?? null,
    cancelledReason: reason || 'Cancelled by Admin',
    cancelledVia: f.via,
    statusBeforeCancel: f.statusBeforeCancel ?? null,
    originalJobId: f.originalJobId ?? null, originalJobNum: f.originalJobNum ?? null,
    originalQuoteId: f.originalQuoteId ?? null, originalQuoteNum: f.originalQuoteNum ?? null,
    originalDetailRetained: f.originalDetailRetained === true,
    replacedBy: f.replacedBy ?? null, replacedById: f.replacedById ?? null,
    replacedAt: f.replacedBy ? now : null,
  };
}

function assertInvoiceNotCancelled(row: { status?: unknown; invoice_number?: unknown }, verb: string): void {
  if (String(row.status ?? '') !== 'void') return;
  throw new BusinessRuleError(
    `Invoice ${row.invoice_number ?? ''} has been cancelled and is kept for the record only — it cannot be ${verb}. ` +
    `Raise a new invoice instead.`
  );
}
async function assertInvoiceNotCancelledTx(client: PoolClient, invoiceId: number, verb: string): Promise<void> {
  const r = await client.query('SELECT status, invoice_number FROM rel_invoices WHERE id = $1', [invoiceId]);
  if ((r.rowCount ?? 0) > 0) assertInvoiceNotCancelled(r.rows[0], verb);
}

export async function cancelInvoice(
  id: number,
  expectedVersion: number | null,
  opts: { reason?: string | null; actor?: CancelInvoiceActor | null; replacedBy?: string | null; via?: string | null } = {}
): Promise<CancelInvoiceResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await cancelInvoiceTx(client, id, expectedVersion, opts);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
/** 2026-11-26: the cancellation itself, inside the CALLER's transaction (the
 *  caller BEGINs, COMMITs and ROLLs BACK). cancelInvoice above is exactly this
 *  in its own transaction; scripts/repair-historical-credit.ts uses it so a
 *  repair and its cancellation are one atomic change. */
export async function cancelInvoiceTx(
  client: PoolClient,
  id: number,
  expectedVersion: number | null,
  opts: { reason?: string | null; actor?: CancelInvoiceActor | null; replacedBy?: string | null; via?: string | null } = {}
): Promise<CancelInvoiceResult> {
  const identRes = await client.query(
    'SELECT company_code, invoice_number, job_id FROM rel_invoices WHERE id = $1', [id]
  );
  if (identRes.rowCount === 0) throw new BusinessRuleError(`invoice ${id} not found`);
  const companyCode: string = identRes.rows[0].company_code;
  const invoiceNumber: string = identRes.rows[0].invoice_number;
  const identJobId: number | null = identRes.rows[0].job_id === null ? null : Number(identRes.rows[0].job_id);

  // Same job resolution, and the same refusal to guess, as deleteInvoice.
  let targetJobIds: number[] = [];
  let ambiguousJobs: Array<{ id: number; jobNumber: string }> = [];
  if (identJobId !== null) {
    targetJobIds = [identJobId];
  } else {
    const matchRes = await client.query(
      `SELECT id, job_number FROM rel_jobs
        WHERE company_code = $1 AND UPPER(BTRIM(invoice_num)) = UPPER(BTRIM($2)) ORDER BY id`,
      [companyCode, invoiceNumber]
    );
    if (matchRes.rowCount === 1) targetJobIds = [Number(matchRes.rows[0].id)];
    else if ((matchRes.rowCount ?? 0) > 1) {
      ambiguousJobs = matchRes.rows.map((r) => ({ id: Number(r.id), jobNumber: r.job_number }));
    }
  }
  if (targetJobIds.length > 0) {
    await client.query('SELECT id FROM rel_jobs WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [targetJobIds]);
  }

  const curRes = await client.query('SELECT * FROM rel_invoices WHERE id = $1 FOR UPDATE', [id]);
  if (curRes.rowCount === 0) throw new BusinessRuleError(`invoice ${id} not found`);
  const inv = curRes.rows[0];

  // IDEMPOTENT: already cancelled -> nothing is written, by anyone, ever again.
  if (String(inv.status ?? '') === 'void') {
    return {
      cancelled: true, alreadyCancelled: true, invoiceId: Number(inv.id), invoiceNumber,
      rowVersion: Number(inv.row_version), status: 'void', marker: pickCancelMarker(inv.legacy_data),
      clearedJobs: [], ambiguousJobs: [],
    };
  }
  if (expectedVersion !== null && Number(inv.row_version) !== expectedVersion) throw new ConcurrencyConflictError('rel_invoices', id);
  const lockedJobId: number | null = inv.job_id === null ? null : Number(inv.job_id);
  if (lockedJobId !== identJobId) throw new ConcurrencyConflictError('rel_invoices', id);

  // Money recorded directly on the invoice stops the cancellation (see above).
  const invPaysRes = await client.query(
    `SELECT id, amount, method FROM rel_payments WHERE owner_type = 'invoice' AND owner_id = $1 ORDER BY id FOR UPDATE`,
    [id]
  );
  let ownPaidC = 0; let ownMoneyRows = 0; let ownCreditRows = 0;
  for (const p of invPaysRes.rows) {
    const c = sgrToCents0(p.amount);
    if (c === 0) continue;
    ownPaidC += c; ownMoneyRows += 1;
    if (String(p.method ?? '') === 'Credit') ownCreditRows += 1;
  }
  if (ownMoneyRows > 0) {
    throw new BusinessRuleError(
      `Invoice ${invoiceNumber} was NOT cancelled: it has ${ownMoneyRows} payment${ownMoneyRows === 1 ? '' : 's'} totalling ` +
      `R${sgrRands(ownPaidC).toFixed(2)} recorded directly on it` +
      (ownCreditRows > 0 ? ` (${ownCreditRows} of them applied customer credit)` : '') +
      `. Cancelling it would take that money out of every total. Open the invoice's Payments, remove ` +
      `${ownMoneyRows === 1 ? 'that payment' : 'those payments'} and record the money against the job instead ` +
      `(or credit the customer), then cancel the invoice. Nothing was changed.`
    );
  }

  // Where the invoice pointed, kept as facts on the record before the ids go.
  let jobRow: any = null;
  if (lockedJobId !== null) {
    jobRow = (await client.query('SELECT id, job_number, quote_id FROM rel_jobs WHERE id = $1', [lockedJobId])).rows[0] || null;
  }
  const quoteIdForMarker: number | null =
    inv.quote_id !== null && inv.quote_id !== undefined ? Number(inv.quote_id)
    : (jobRow && jobRow.quote_id !== null && jobRow.quote_id !== undefined ? Number(jobRow.quote_id) : null);
  let quoteRow: any = null;
  if (quoteIdForMarker !== null) {
    quoteRow = (await client.query('SELECT id, quote_number, company_code FROM rel_quotes WHERE id = $1', [quoteIdForMarker])).rows[0] || null;
    if (quoteRow && !sameCompany(quoteRow.company_code, companyCode)) quoteRow = null;
  }
  const jobNumberText: string | null = (jobRow && jobRow.job_number) || inv.job_number_raw || null;
  const quoteNumberText: string | null = (quoteRow && quoteRow.quote_number) || inv.quote_number_raw || null;

  // An explicitly supplied replacement must be a real, active invoice of the
  // same company. (Normally none is supplied: the next invoice raised for the
  // same job/quote stamps itself — linkCancelledInvoiceReplacementsTx.)
  let replacedBy: string | null = null; let replacedById: number | null = null;
  const wantRepl = (opts.replacedBy == null ? '' : String(opts.replacedBy)).trim();
  if (wantRepl) {
    const r = await client.query(
      `SELECT id, invoice_number, status FROM rel_invoices
        WHERE company_code = $1 AND UPPER(BTRIM(invoice_number)) = UPPER(BTRIM($2))`,
      [companyCode, wantRepl]
    );
    if (r.rowCount === 0) throw new BusinessRuleError(`Replacement invoice ${wantRepl} was not found in this company. Nothing was changed.`);
    if (Number(r.rows[0].id) === Number(id)) throw new BusinessRuleError(`An invoice cannot replace itself. Nothing was changed.`);
    if (String(r.rows[0].status ?? '') === 'void') throw new BusinessRuleError(`Replacement invoice ${r.rows[0].invoice_number} is itself cancelled. Nothing was changed.`);
    replacedBy = r.rows[0].invoice_number; replacedById = Number(r.rows[0].id);
  }

  const actor = opts.actor || {};
  const marker = buildInvoiceCancellationMarker({
    cancelledBy: actor.name || actor.email || (actor.id != null ? String(actor.id) : null),
    cancelledById: actor.id != null ? String(actor.id) : null,
    reason: opts.reason, via: opts.via || 'api:cancel-invoice',
    statusBeforeCancel: inv.status ?? null,
    originalJobId: lockedJobId, originalJobNum: jobNumberText,
    originalQuoteId: quoteRow ? Number(quoteRow.id) : null, originalQuoteNum: quoteNumberText,
    originalDetailRetained: true, replacedBy, replacedById,
  });
  const updRes = await client.query(
    `UPDATE rel_invoices
        SET status = 'void', job_id = NULL, quote_id = NULL,
            job_number_raw = COALESCE(NULLIF(BTRIM(job_number_raw), ''), $2),
            quote_number_raw = COALESCE(NULLIF(BTRIM(quote_number_raw), ''), $3),
            legacy_data = COALESCE(legacy_data, '{}'::jsonb) || $4::jsonb,
            row_version = row_version + 1, updated_at = NOW()
      WHERE id = $1 RETURNING row_version`,
    [id, jobNumberText, quoteNumberText, JSON.stringify(marker)]
  );

  // The job goes back to "not yet invoiced" — byte for byte the reversal
  // deleteInvoice performed, restricted to the ids locked above.
  const clearedRes = targetJobIds.length > 0
    ? await client.query(
        `UPDATE rel_jobs
            SET invoice_num = NULL, invoice_date = NULL, invoice_due = NULL,
                invoice_created = false, invoice_status = NULL,
                row_version = row_version + 1, updated_at = NOW()
          WHERE id = ANY($1::bigint[])
            AND (invoice_num IS NULL OR UPPER(BTRIM(invoice_num)) = UPPER(BTRIM($2)))
            AND (invoice_num IS NOT NULL OR invoice_created OR invoice_status IS NOT NULL
                 OR invoice_date IS NOT NULL OR invoice_due IS NOT NULL)
          RETURNING id, source_id, job_number, row_version`,
        [targetJobIds, invoiceNumber]
      )
    : { rows: [] as any[] };
  for (const r of clearedRes.rows) {
    const paidRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM rel_payments WHERE owner_type = 'job' AND owner_id = $1`,
      [Number(r.id)]
    );
    if (Number(paidRes.rows[0].total) > 0) await recomputeOwnerPaymentStatus(client, 'job', Number(r.id));
  }
  return {
    cancelled: true, alreadyCancelled: false, invoiceId: Number(id), invoiceNumber,
    rowVersion: Number(updRes.rows[0].row_version), status: 'void', marker,
    clearedJobs: clearedRes.rows.map((r) => ({
      id: Number(r.id), sourceId: String(r.source_id), jobNumber: r.job_number, rowVersion: r.row_version,
    })),
    ambiguousJobs,
  };
}

/** REPLACEMENT CHAIN. Called beside settleNewChainMemberPaymentStatusTx on
 *  every branch that creates, reuses or links an invoice for a job or quote,
 *  inside that same transaction. Any cancelled invoice that used to belong to
 *  this job/quote and does not yet name a replacement is stamped with the
 *  chain's active invoice — so INV-A -> INV-B -> INV-C builds itself, one link
 *  per cancellation, and an already-recorded link is never rewritten.
 *  Nothing is stamped when the chain has no active invoice or more than one
 *  (that is a human decision), and never across a company boundary. */
async function linkCancelledInvoiceReplacementsTx(
  client: PoolClient,
  ownerType: 'job' | 'quote' | 'invoice',
  ownerId: number
): Promise<void> {
  const chain = await resolveTransactionChainTx(client, ownerType, ownerId);
  if (chain.companyCode === null || chain.invoiceIds.length !== 1) return;
  if (chain.jobId === null && chain.quoteId === null) return;
  const act = await client.query('SELECT id, invoice_number, status FROM rel_invoices WHERE id = $1', [chain.invoiceIds[0]]);
  if (act.rowCount === 0 || String(act.rows[0].status ?? '') === 'void') return;
  await client.query(
    `UPDATE rel_invoices
        SET legacy_data = COALESCE(legacy_data, '{}'::jsonb) || jsonb_build_object(
              'replacedBy', $2::text, 'replacedById', $1::bigint,
              'replacedAt', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
            row_version = row_version + 1, updated_at = NOW()
      WHERE company_code = $3
        AND status = 'void'
        AND id <> $1
        AND COALESCE(legacy_data->>'cancelledByAdmin', '') = 'true'
        AND COALESCE(legacy_data->>'replacedBy', '') = ''
        AND ( ($4::bigint IS NOT NULL AND legacy_data->>'originalJobId'   = ($4::bigint)::text)
           OR ($5::bigint IS NOT NULL AND legacy_data->>'originalQuoteId' = ($5::bigint)::text) )`,
    [Number(act.rows[0].id), act.rows[0].invoice_number, chain.companyCode, chain.jobId, chain.quoteId]
  );
}

/** ── NOT BILLABLE AGAIN: CANCELLED AND REPLACED ELSEWHERE (2026-12-01) ─────
 *  Cancelling an invoice releases its job/quote so the work can be invoiced
 *  again — right when that same job/quote is re-billed (INV-00219 → INV-00223
 *  → INV-00231 on SNS-00236 / SQ-00304). But when the cancellation RECORDS a
 *  replacement that was raised on a different document (INV-00064 on SNS-00050
 *  / SQ-00052, replaced by INV-00065 on SNS-00090 / SQ-00107), minting a new
 *  invoice for the released job or quote would bill the same work twice.
 *
 *  Uses only the existing cancellation records (status 'void',
 *  legacy_data.cancelledByAdmin, originalJobId/originalJobNum or
 *  originalQuoteId/originalQuoteNum, replacedBy — the marker cancelInvoice and
 *  record-cancelled-invoice.ts write). Same company only. A replacement that is
 *  itself a cancelled record of this same job/quote does not count (A → B on
 *  one job, then B cancelled without a replacement, re-opens the job), and a
 *  cancellation with no replacement never blocks — the normal
 *  cancel-then-re-invoice workflow is unchanged.
 *
 *  Called by the shared writers ONLY on the branch that would mint a new
 *  invoice, BEFORE any number is reserved or row written: a refusal leaves the
 *  job, the quote, every invoice record and the counters untouched. Adopting an
 *  invoice that already exists for the job/quote (the reuse branches) is not
 *  new billing and is not affected. Covers "Create Invoice" (create-invoice),
 *  Completed → auto-invoice (ensure-invoice), Sally's POST
 *  /write/jobs/:id/invoice (ensureInvoiceForJob) and both quote-invoicing
 *  routes (create-invoice / finalize-proforma). */
export interface CancelledReplacementBlock { invoiceId: number; invoiceNumber: string; replacedBy: string; replacementJobNum: string | null }
type BlockSubject = { id: number | string; company_code: string | null; job_number?: string | null; quote_number?: string | null };

/** The rule itself, on rows already loaded — shared by the server guard below
 *  and the read-only diagnose-reinvoice-guard.ts, so both decide identically.
 *  `rows` may contain any rel_invoices rows; only the void, Cancelled-by-Admin
 *  records of this job/quote's company that name this job/quote count. */
export function pickCancelledReplacementBlock(
  rows: Array<{ id: number | string; invoice_number: string; company_code?: string | null; status?: string | null; legacy_data: any }>,
  kind: 'job' | 'quote',
  row: BlockSubject
): CancelledReplacementBlock | null {
  const company = row.company_code == null ? null : String(row.company_code);
  if (company === null) return null;
  const U = (v: unknown) => String(v ?? '').trim().toUpperCase();
  const idKey = kind === 'job' ? 'originalJobId' : 'originalQuoteId';
  const numKey = kind === 'job' ? 'originalJobNum' : 'originalQuoteNum';
  const num = U(kind === 'job' ? row.job_number : row.quote_number);
  const mine = rows.filter((r) => {
    const lg = (r.legacy_data && typeof r.legacy_data === 'object') ? r.legacy_data : {};
    return String(r.company_code ?? '') === company && String(r.status ?? '') === 'void'
      && String(lg.cancelledByAdmin ?? '') === 'true'
      && ((lg[idKey] != null && String(lg[idKey]) === String(row.id)) || (num !== '' && U(lg[numKey]) === num));
  }).sort((a, b) => Number(a.id) - Number(b.id));
  const cancelledHere = new Set(mine.map((r) => U(r.invoice_number)));
  const blockers = mine.filter((r) => {
    const rep = U(r.legacy_data.replacedBy);
    return rep !== '' && rep !== U(r.invoice_number) && !cancelledHere.has(rep);
  });
  if (!blockers.length) return null;
  const b: any = blockers[blockers.length - 1];
  return {
    invoiceId: Number(b.id), invoiceNumber: String(b.invoice_number), replacedBy: String(b.legacy_data.replacedBy).trim(),
    replacementJobNum: b.legacy_data.replacementJobNum ? String(b.legacy_data.replacementJobNum) : null,
  };
}

export async function findCancelledReplacementBlockTx(
  client: PoolClient,
  kind: 'job' | 'quote',
  row: BlockSubject
): Promise<CancelledReplacementBlock | null> {
  const company = row.company_code == null ? null : String(row.company_code);
  if (company === null) return null;
  const idKey = kind === 'job' ? 'originalJobId' : 'originalQuoteId';
  const numKey = kind === 'job' ? 'originalJobNum' : 'originalQuoteNum';
  const num = String((kind === 'job' ? row.job_number : row.quote_number) ?? '').trim().toUpperCase();
  const res = await client.query(
    `SELECT id, invoice_number, company_code, status, legacy_data FROM rel_invoices
      WHERE company_code = $1
        AND status = 'void'
        AND COALESCE(legacy_data->>'cancelledByAdmin', '') = 'true'
        AND ( legacy_data->>'${idKey}' = $2::text
              OR ($3::text <> '' AND UPPER(BTRIM(COALESCE(legacy_data->>'${numKey}', ''))) = $3::text) )
      ORDER BY id`,
    [company, String(row.id), num]
  );
  return pickCancelledReplacementBlock(res.rows, kind, row);
}

async function assertNotCancelledAndReplacedTx(
  client: PoolClient,
  kind: 'job' | 'quote',
  row: BlockSubject
): Promise<void> {
  const b = await findCancelledReplacementBlockTx(client, kind, row);
  if (!b) return;
  const label = kind === 'job' ? `Job ${row.job_number ?? row.id}` : `Quote ${row.quote_number ?? row.id}`;
  throw new BusinessRuleError(
    `${label} cannot be invoiced again: its invoice ${b.invoiceNumber} was cancelled by Admin and replaced by ` +
    `${b.replacedBy}${b.replacementJobNum ? ` (job ${b.replacementJobNum})` : ''}, so this work is already billed. ` +
    `Nothing was created and no invoice number was used.`
  );
}

// ── QUOTE -> INVOICE (shared writer for BOTH quote-invoicing workflows) ────
// 2026-08-25 — DIRECT-INVOICE-FROM-QUOTE REPAIR.
//
// THE DEFECT THIS CLOSES. index.html's "Create Invoice from Quote" button
// (QuotesPage.createInvoiceFromQuote) had exactly ONE relational path:
// relationalApi.finalizeProforma -> finalizeProformaToInvoice. That function
// exists to FINALISE AN EXISTING PRO-##### RESERVATION and therefore refuses
// outright when the quote has none — `quote 371 has no proforma reservation to
// finalise`. But the majority of approved quotes never had a proforma printed
// or emailed, so they carry no reservation, and the button was unusable for
// them. The JSON branch directly below it in index.html has ALWAYS supported
// the no-proforma case (it reserves a fresh INV number from the atomic
// counter), so this was a genuine cutover gap, not a business rule: the
// relational fork simply never grew the direct-invoice half.
//
// TWO WORKFLOWS, ONE WRITER, NO CONFLICT.
//   A. quote HAS a proforma reservation -> the reserved suffix is consumed
//      verbatim (PRO-00123 -> INV-00123); no second number is ever allocated.
//      This is the established behaviour and is byte-for-byte unchanged.
//   B. quote has NO proforma reservation -> a fresh invoice number is reserved
//      from the SAME atomic counter every other invoice uses
//      (reserveDocumentNumberWithClient, docType 'invoice') — exactly what the
//      JSON branch and createInvoiceForJob already do.
// Nothing fabricates a proforma reservation to satisfy the older function, and
// neither workflow can pre-empt the other: which branch runs is decided solely
// by whether rel_quotes.proforma_num is set.
//
// `mode` is what keeps the two entry points honest:
//   'proforma-only' — finalizeProformaToInvoice's contract, preserved exactly:
//                     refuse if there is no reservation, and refuse if the
//                     derived number already exists.
//   'direct'        — the button's contract: reuse this quote's existing
//                     invoice if it already has one (idempotent, per the
//                     established invoice-canonicalisation rules), otherwise
//                     create exactly one.
//
// Financially both paths go through writeInvoiceLinesFromSourceTx +
// writeInvoiceAdjustmentLinesTx — the same shared writers createInvoiceForJob
// uses — so pieces x qty x unit price, the discount line and the setup-fee line
// are all reproduced and the invoice total equals the quote total. There is
// deliberately no second implementation of that arithmetic here.
//
// `reference` is deliberately left NULL, matching both the pre-existing
// relational proforma path and index.html's JSON branch (`reference: ''`, "set
// once this quote converts to a job"): it is the de-dup key job linkage uses
// (createInvoiceForJob's COALESCE(NULLIF(reference,''), job_number)), so
// stamping the quote number here would block that link later.
type QuoteInvoiceMode = 'proforma-only' | 'direct';

async function createInvoiceFromQuoteTx(
  client: PoolClient,
  quoteId: number,
  mode: QuoteInvoiceMode
): Promise<{ invoiceId: number; invoiceNumber: string; reused: boolean }> {
  const quoteRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1 FOR UPDATE', [quoteId]);
  if (quoteRes.rowCount === 0) throw new BusinessRuleError(`quote ${quoteId} not found`);
  const quote = quoteRes.rows[0];
  if (mode === 'proforma-only' && !quote.proforma_num) {
    throw new BusinessRuleError(`quote ${quoteId} has no proforma reservation to finalise`);
  }

  // ── IDEMPOTENCY (direct path only) ──────────────────────────────────────
  // A quote may only ever have ONE invoice — index.html enforces that in the
  // UI (getQuoteInvoice hides the button and offers "View Invoice" instead),
  // but a stale tab, a double-click that outruns the client-side guard, or a
  // second session can all still reach this. Reusing the existing record here
  // means a repeated click can never mint a second document or burn a number
  // from the atomic pool — checked BEFORE any reservation, exactly as
  // createInvoiceForJob's own reuse branch is. Void invoices are ignored so a
  // deliberately voided document does not permanently block re-invoicing.
  // Deliberately NOT applied to 'proforma-only': finalizeProformaToInvoice's
  // established contract is to REFUSE a second finalisation loudly, and that
  // refusal is asserted by the existing suites.
  if (mode === 'direct') {
    const reusable = await client.query(
      `SELECT id, invoice_number FROM rel_invoices
        WHERE quote_id = $1 AND COALESCE(status, '') <> 'void'
        ORDER BY id ASC LIMIT 1
        FOR UPDATE`,
      [quoteId]
    );
    if ((reusable.rowCount ?? 0) > 0) {
      // Same chain-payment-status settlement as the job paths — a quote that
      // already carries a deposit must not resolve to an invoice reported as
      // wholly unpaid. Runs on the caller's client, inside the caller's
      // transaction.
      await settleNewChainMemberPaymentStatusTx(client, 'invoice', Number(reusable.rows[0].id));
      await linkCancelledInvoiceReplacementsTx(client, 'invoice', Number(reusable.rows[0].id));
      return {
        invoiceId: Number(reusable.rows[0].id),
        invoiceNumber: String(reusable.rows[0].invoice_number),
        reused: true,
      };
    }
  }

  // 2026-12-01: a quote whose cancelled invoice was replaced on another
  // document is not billable again (see findCancelledReplacementBlockTx).
  // Before any reservation or PRO consumption; reuse above is unaffected.
  await assertNotCancelledAndReplacedTx(client, 'quote', quote);

  // HISTORICAL PIECES PROTECTION (2026-08-25). Resolved BEFORE a number is
  // reserved or the PRO reservation is consumed, so a refusal never touches
  // either. This is the check that turns SQ-00150 from "invoiced at R4,542.50"
  // into "invoiced at its own R15,582.50" — its line's piece count of 4 is
  // recovered deterministically from the preserved historical record instead of
  // a NULL column being read as 1.
  const quotePieces = await resolveDocument013ForInvoicing(client, 'quote', quoteId);
  assertNo013Blockers(quotePieces);
  const quotePiecesMap = effectivePiecesByLineId(quotePieces);

  let invoiceNumber: string;
  if (quote.proforma_num) {
    // Consume the EXACT reserved suffix (same derivation rule as
    // documentNumbers.ts deriveReservedInvoiceNumber) — never allocate a second.
    const m = /^PRO-(\d+)$/i.exec(String(quote.proforma_num).trim());
    invoiceNumber = m ? `INV-${m[1]}` : String(quote.proforma_num).trim().toUpperCase();
    const existing = await client.query(
      'SELECT id FROM rel_invoices WHERE company_code = $1 AND invoice_number = $2',
      [quote.company_code, invoiceNumber]
    );
    if (existing.rowCount && existing.rowCount > 0) {
      throw new BusinessRuleError(`invoice ${invoiceNumber} already exists for company ${quote.company_code} — this reservation was already finalised, refusing to create a second invoice`);
    }
  } else {
    invoiceNumber = await reserveDocumentNumberWithClient(client, quote.company_code, 'invoice');
  }

  const lineItemsRes = await client.query('SELECT * FROM rel_quote_line_items WHERE quote_id = $1 ORDER BY line_index', [quoteId]);
  // contact_email / contact_address are new here (2026-08-25) and purely
  // additive — they were left NULL before, so a quote invoice opened in
  // Accounting showed no contact details at all, the same defect BUG 6 fixed
  // for job invoices. company_code comes from the quote, so an Original (co=2)
  // quote can never produce a Holdings (co=1) invoice or vice versa.
  const invRes = await client.query(
    `WITH new_id AS (SELECT nextval('rel_invoices_id_seq') AS id)
     INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, customer_id, contact_name, contact_email, contact_address, quote_id, quote_number_raw, status, issue_date, legacy_data)
     SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $7, $8, $5, $6, 'sent', CURRENT_DATE, '{}'::jsonb FROM new_id
     RETURNING id`,
    [invoiceNumber, quote.company_code, quote.customer_id, quote.customer_name_raw, quoteId, quote.quote_number,
     quote.email, quote.address]
  );
  const invoiceId = Number(invRes.rows[0].id);
  await copyCustomerRefTx(client, 'rel_invoices', invoiceId, 'rel_quotes', quoteId);
  // JOB/QUOTE -> INVOICE FINANCIAL CONSISTENCY REPAIR (2026-08-25): this
  // loop carried the SAME defect as writeInvoiceLinesFromJobTx — a plain
  // qty x unit_price copy that dropped `pieces`, the setup fee and the
  // discount, so a proforma finalised relationally did not add up to its own
  // quote. It now goes through the shared writers, which is also what makes
  // Quote -> Invoice and Job -> Invoice produce the identical document for
  // the identical commercial content.
  await writeQuoteInvoiceLinesTx(client, invoiceId, lineItemsRes.rows, quote, quotePiecesMap);

  // FINANCIAL CONSISTENCY GUARD — the quote's own stored total is the
  // authority, and rel_quotes.subtotal/vat_amount/total are recomputed from its
  // lines by createQuote/updateQuote, so they track it. An invoice that does
  // not add up to it is never issued: this throws, the transaction rolls back,
  // and with it any invoice number reserved above (the reservation ran on this
  // same client) — while a PRO reservation, which is only ever read here, is
  // left untouched and still available.
  await assertInvoiceMatchesSourceTx(
    client, invoiceId, `quote ${quote.quote_number}`, 'total', Number(quote.total) || 0
  );
  // A quote invoiced with a deposit already recorded against it must be born
  // 'partial', not 'sent'. See the chain-payment-status note in
  // convertQuoteToJob above.
  await settleNewChainMemberPaymentStatusTx(client, 'invoice', invoiceId);
  await linkCancelledInvoiceReplacementsTx(client, 'invoice', invoiceId);

  return { invoiceId, invoiceNumber, reused: false };
}

// EXPORTED (2026-08-25) for the same reason writeInvoiceLinesFromJobTx is: a
// one-off, narrowly-scoped repair of a single historical invoice must rebuild
// that invoice's lines with THE DEPLOYED WRITER, never a copy of it. See
// src/scripts/repair-sq-00150-inv-00111.ts.
export async function writeQuoteInvoiceLinesTx(
  client: PoolClient,
  invoiceId: number,
  quoteLines: any[],
  quote: any,
  effectivePieces: Map<number, number>
): Promise<void> {
  // JOB/QUOTE -> INVOICE FINANCIAL CONSISTENCY REPAIR (2026-08-25): this
  // loop carried the SAME defect as writeInvoiceLinesFromJobTx — a plain
  // qty x unit_price copy that dropped `pieces`, the setup fee and the
  // discount, so a proforma finalised relationally did not add up to its own
  // quote. It now goes through the shared writers, which is also what makes
  // Quote -> Invoice and Job -> Invoice produce the identical document for
  // the identical commercial content.
  const { nextIndex, linesSubtotal } = await writeInvoiceLinesFromSourceTx(
    client, invoiceId, 'rel_quote_line_items', quoteLines, effectivePieces
  );
  await writeInvoiceAdjustmentLinesTx(
    client, invoiceId, nextIndex, linesSubtotal, quote.setup_fee, quote.discount_pct
  );
}

// ── PRO -> INV finalisation ──────────────────────────────────────────────
// Verifies the PRO reservation belongs to this quote, verifies the matching
// INV reservation (same derivation rule as documentNumbers.ts
// deriveReservedInvoiceNumber), consumes the EXACT reserved suffix — never
// allocates a second number.
//
// 2026-08-25: the body moved into createInvoiceFromQuoteTx above so the direct
// path cannot drift from it. The contract of THIS function is unchanged: it
// still refuses a quote with no proforma reservation, and still refuses a
// second finalisation of the same reservation.
export async function finalizeProformaToInvoice(quoteId: number): Promise<{ invoiceId: number; invoiceNumber: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { invoiceId, invoiceNumber } = await createInvoiceFromQuoteTx(client, quoteId, 'proforma-only');
    await client.query('COMMIT');
    return { invoiceId, invoiceNumber };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── DIRECT QUOTE -> TAX INVOICE ──────────────────────────────────────────
// The relational counterpart of index.html's "Create Invoice from Quote"
// (QuotesPage.createInvoiceFromQuote) — a standalone tax invoice raised
// against an approved quote BEFORE any job exists, so the client can pay
// immediately. See createInvoiceFromQuoteTx above for the full rationale and
// for how this coexists with finalizeProformaToInvoice without either
// workflow pre-empting the other.
//
// Returns `reused: true` when this quote already had an invoice — the caller
// opens that one instead of creating a duplicate, which is the same rule the
// UI's own getQuoteInvoice guard applies one layer earlier.
export async function createInvoiceFromQuote(quoteId: number): Promise<{ invoiceId: number; invoiceNumber: string; reused: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await createInvoiceFromQuoteTx(client, quoteId, 'direct');
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── RECORD PAYMENT ──────────────────────────────────────────────────────────
// BEGIN; insert payment; associate with the correct owner; COMMIT.
//
// STAGE 3 (2026-08-20): Credit-method payments — previously excluded from
// the relational fork entirely (index.html's addPayment() gates Credit out
// of relationalApi.recordPayment with `method!=='Credit'`, so it always went
// ── OWNER PAYMENT-STATUS RECOMPUTE — Stage 3 Phase 4 ────────────────────────
// read.ts renders rel_jobs.invoice_status / rel_invoices.status straight
// from their DB columns (no dynamic payment-sum derivation on read) — so
// without this, a job/invoice could reach full payment via
// recordPayment/updatePayment/deletePayment and stay reported as
// "pending"/its prior status forever post-cutover, exactly the kind of
// silent-staleness this migration exists to close. Mirrors the JSON path's
// persist()/addPayment status recompute (paid once total paid >= owner
// total, partial once >0) as closely as the CURRENT schema allows.
//
// KNOWN, DOCUMENTED SIMPLIFICATION: neither rel_jobs nor rel_invoices has a
// paid_at/paid_date column yet (unlike the JSON shape's job.paidAt /
// invoice.paidDate) — only invoice_status/status is recomputed here; adding
// a paid-timestamp column is a future schema migration, out of scope for
// this pass. The JSON path's finer per-operation "not fully/partially paid"
// fallback also differs by call site (jobs always fall back to 'pending';
// invoices fall back to 'sent' specifically on delete but keep their prior
// status verbatim on edit) — this helper collapses that to one rule: an
// invoice's fallback is always its CURRENT status (never force-reset to
// 'sent'), which never regresses a manually-set status, at the cost of not
// reproducing the delete path's historical 'sent'-reset quirk exactly.
// Called for every recordPayment/updatePayment/deletePayment, inside the
// SAME transaction, so the status update can never land without the
// payment change (or vice versa).
// EXPORTED (2026-08-25) so a one-off, narrowly-scoped payment repair can
// derive an owner's status with THIS function — the deployed one — rather than
// re-implementing the paid/partial rule in a script. See
// src/scripts/repair-audio-access-payment-dedup.ts. Behaviour is unchanged:
// the only difference is the `export` keyword.
/* ════════════════════════════════════════════════════════════════════════════
   TRANSACTION CHAIN RESOLUTION (2026-09-07 — DISCOUNT / PAYMENT CONSISTENCY)

   A Quote, the Job it converts into and the Invoice raised for either are three
   representations of ONE commercial transaction. rel_payments already stores
   every payment exactly once, under exactly one owner, with one stable id —
   that part was never wrong. What was missing was a single, shared answer to
   "which rows belong to THIS transaction", so each surface answered it
   differently, and two of those answers were wrong:

     * NO relational path ever carried, or re-owned, a quote's or job's existing
       payments onto a newly created invoice. createInvoiceForJob and
       createInvoiceFromQuoteTx both leave them exactly where they are — unlike
       the old JSON path, which copied them across as `carriedPayments`. But
       index.html's resolvePaymentSource()/resolveQuotePaymentSource() pick
       exactly ONE payments array, and an invoice, once it exists, wins. A
       deposit taken before invoicing therefore became UNREACHABLE the moment
       the invoice was raised: still perfectly intact in rel_payments, but
       absent from the payments modal, from the invoice balance and from the
       statement. That is the confirmed cause of "the payment did not save" —
       and of the duplicate the user then captured to compensate.

     * recomputeOwnerPaymentStatus() summed only the owner's OWN payments, so a
       job paid through its invoice reported invoice_status 'pending' while the
       invoice itself reported 'paid'.

   THE FIX IS RESOLUTION, NOT RELOCATION. Nothing is moved, copied, created or
   deleted. Each payment keeps its own owner, its own id and its own
   row_version — so deleteInvoice still removes only invoice-owned rows, a job
   paid directly is still the job's own payment, and no historical record is
   rewritten. All that changes is that every reader now asks the same question
   and gets the same answer.

   LINKAGE IS PROVEN COLUMNS ONLY — rel_jobs.quote_id, rel_quotes.converted_job_id,
   rel_invoices.job_id / rel_invoices.quote_id. Never a number or string match:
   that is the ambiguity class this codebase has repeatedly had to quarantine
   (see resolveJobInvoiceRecord's collision handling and deleteInvoice's
   `ambiguousJobs`). Where a link is ambiguous — two jobs claiming one quote —
   nothing is guessed and the chain simply stops there.

   COMPANY ISOLATION IS ENFORCED HERE, not assumed. Every member's company_code
   is compared against the anchor's and a mismatch is DROPPED and reported, so a
   chain can never reach across the two company contexts even if a historical
   row is mislinked. Same convention syncLinkedInvoiceFromQuoteTx already uses.
   ════════════════════════════════════════════════════════════════════════════ */
export interface TransactionChain {
  /** The anchor's company. Every member is guaranteed to share it. */
  companyCode: string | null;
  quoteId: number | null;
  jobId: number | null;
  /** Active (non-void) invoices for this chain, oldest first. */
  invoiceIds: number[];
  /** Every payment owner in this chain, anchor included. */
  owners: Array<{ type: 'job' | 'quote' | 'invoice'; id: number }>;
}

/** An idempotency key is accepted only in a shape this system controls: a
 *  non-empty, reasonably short opaque token. Anything else — an empty string,
 *  whitespace, or something long enough to look like a payload rather than a
 *  key — is treated as ABSENT rather than rejected, so a malformed key can
 *  never block a real payment from being recorded. It simply falls back to the
 *  pre-existing, unprotected behaviour for that one request. */
export function normalizeClientRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return null;
  return trimmed;
}

const EMPTY_CHAIN: TransactionChain = { companyCode: null, quoteId: null, jobId: null, invoiceIds: [], owners: [] };

function sameCompany(a: unknown, b: unknown): boolean {
  return String(a == null ? '' : a) === String(b == null ? '' : b);
}

/** Resolves the full Quote ↔ Job ↔ Invoice chain that `ownerType`/`ownerId`
 *  belongs to. Runs on the caller's client so it participates in the caller's
 *  transaction and its locks; issues only indexed single-row / FK lookups. */
export async function resolveTransactionChainTx(
  client: PoolClient,
  ownerType: 'job' | 'quote' | 'invoice',
  ownerId: number
): Promise<TransactionChain> {
  let quoteId: number | null = null;
  let jobId: number | null = null;
  let companyCode: string | null = null;

  if (ownerType === 'quote') {
    const r = await client.query('SELECT id, company_code, converted_job_id FROM rel_quotes WHERE id = $1', [ownerId]);
    if (r.rowCount === 0) return EMPTY_CHAIN;
    quoteId = Number(r.rows[0].id);
    companyCode = r.rows[0].company_code == null ? null : String(r.rows[0].company_code);
    jobId = r.rows[0].converted_job_id == null ? null : Number(r.rows[0].converted_job_id);
    if (jobId === null) {
      // converted_job_id is the authoritative link; rel_jobs.quote_id is the
      // fallback for a job created before that column was wired. EXACTLY one
      // match is accepted — two jobs claiming one quote is the quarantined
      // historical collision, never resolved by guessing.
      const j = await client.query('SELECT id FROM rel_jobs WHERE quote_id = $1', [quoteId]);
      if (j.rowCount === 1) jobId = Number(j.rows[0].id);
      else if ((j.rowCount || 0) > 1) {
        console.warn(`[chain] quote ${quoteId} is claimed by ${j.rowCount} jobs — chain stops at the quote, nothing guessed.`);
      }
    }
  } else if (ownerType === 'job') {
    const r = await client.query('SELECT id, company_code, quote_id FROM rel_jobs WHERE id = $1', [ownerId]);
    if (r.rowCount === 0) return EMPTY_CHAIN;
    jobId = Number(r.rows[0].id);
    companyCode = r.rows[0].company_code == null ? null : String(r.rows[0].company_code);
    quoteId = r.rows[0].quote_id == null ? null : Number(r.rows[0].quote_id);
  } else {
    const r = await client.query('SELECT id, company_code, job_id, quote_id FROM rel_invoices WHERE id = $1', [ownerId]);
    if (r.rowCount === 0) return EMPTY_CHAIN;
    companyCode = r.rows[0].company_code == null ? null : String(r.rows[0].company_code);
    jobId = r.rows[0].job_id == null ? null : Number(r.rows[0].job_id);
    quoteId = r.rows[0].quote_id == null ? null : Number(r.rows[0].quote_id);
    if (jobId !== null && quoteId === null) {
      const j = await client.query('SELECT quote_id FROM rel_jobs WHERE id = $1', [jobId]);
      if (j.rowCount === 1 && j.rows[0].quote_id != null) quoteId = Number(j.rows[0].quote_id);
    } else if (quoteId !== null && jobId === null) {
      const q = await client.query('SELECT converted_job_id FROM rel_quotes WHERE id = $1', [quoteId]);
      if (q.rowCount === 1 && q.rows[0].converted_job_id != null) jobId = Number(q.rows[0].converted_job_id);
    }
  }

  // ── COMPANY ISOLATION. Verify, never assume. ──
  if (jobId !== null && ownerType !== 'job') {
    const j = await client.query('SELECT company_code FROM rel_jobs WHERE id = $1', [jobId]);
    if (j.rowCount === 0 || !sameCompany(j.rows[0].company_code, companyCode)) {
      if (j.rowCount !== 0) console.warn(`[chain] job ${jobId} is company ${j.rows[0].company_code} but the chain anchor is company ${companyCode} — job dropped from the chain.`);
      jobId = null;
    }
  }
  if (quoteId !== null && ownerType !== 'quote') {
    const q = await client.query('SELECT company_code FROM rel_quotes WHERE id = $1', [quoteId]);
    if (q.rowCount === 0 || !sameCompany(q.rows[0].company_code, companyCode)) {
      if (q.rowCount !== 0) console.warn(`[chain] quote ${quoteId} is company ${q.rows[0].company_code} but the chain anchor is company ${companyCode} — quote dropped from the chain.`);
      quoteId = null;
    }
  }

  // ── ACTIVE INVOICES FOR THIS CHAIN ──
  // Void invoices are excluded exactly as every other reuse/relink/sync lookup
  // in this file excludes them. The anchor itself is always a member, even if
  // it has been voided, so a voided invoice's own payments still resolve to it.
  const invoiceIds: number[] = [];
  if (quoteId !== null || jobId !== null) {
    const invRes = await client.query(
      `SELECT id, company_code FROM rel_invoices
        WHERE COALESCE(status, '') <> 'void'
          AND (($1::bigint IS NOT NULL AND quote_id = $1::bigint)
            OR ($2::bigint IS NOT NULL AND job_id  = $2::bigint))
        ORDER BY id ASC`,
      [quoteId, jobId]
    );
    for (const row of invRes.rows) {
      if (!sameCompany(row.company_code, companyCode)) {
        console.warn(`[chain] invoice ${row.id} is company ${row.company_code} but the chain anchor is company ${companyCode} — invoice dropped from the chain.`);
        continue;
      }
      invoiceIds.push(Number(row.id));
    }
  }
  if (ownerType === 'invoice' && !invoiceIds.includes(Number(ownerId))) invoiceIds.unshift(Number(ownerId));

  const owners: TransactionChain['owners'] = [];
  if (quoteId !== null) owners.push({ type: 'quote', id: quoteId });
  if (jobId !== null) owners.push({ type: 'job', id: jobId });
  for (const id of invoiceIds) owners.push({ type: 'invoice', id });
  if (owners.length === 0) owners.push({ type: ownerType, id: Number(ownerId) });

  return { companyCode, quoteId, jobId, invoiceIds, owners };
}

/** Total money received against a whole transaction chain, in exact NUMERIC.
 *  One query over every owner in the chain. Each rel_payments row is counted
 *  exactly ONCE — a row has exactly one owner, and an owner appears once. */
export async function sumChainPaymentsTx(client: PoolClient, chain: TransactionChain): Promise<number> {
  if (chain.owners.length === 0) return 0;
  const types = chain.owners.map((o) => o.type);
  const ids = chain.owners.map((o) => o.id);
  const res = await client.query(
    `SELECT COALESCE(SUM(p.amount), 0) AS total_paid
       FROM rel_payments p
       JOIN UNNEST($1::text[], $2::bigint[]) AS c(owner_type, owner_id)
         ON p.owner_type = c.owner_type AND p.owner_id = c.owner_id`,
    [types, ids]
  );
  return Number(res.rows[0].total_paid) || 0;
}

/** Settles a NEWLY CREATED chain member's payment status — but only when the
 *  chain has actually received money.
 *
 *  WHY THE GUARD IS NOT OPTIONAL. rel_jobs.invoice_status being NULL is
 *  load-bearing: deleteInvoice decides whether a job has any invoice-side
 *  linkage to reverse with
 *      (invoice_num IS NOT NULL OR invoice_created OR invoice_status IS NOT NULL
 *       OR invoice_date IS NOT NULL OR invoice_due IS NOT NULL)
 *  and its own contract is that a job with nothing to reverse is left entirely
 *  alone — "no job's row_version is bumped (and no editor is given a spurious
 *  409) for a no-op". Stamping invoice_status = 'pending' on every converted
 *  job would quietly make that predicate true for jobs that have never been
 *  invoiced, so deleting an unrelated quote-originated invoice would bump their
 *  row_version and report them as cleared. Verified by
 *  relational.invoice-delete-representation.stress's F3.
 *
 *  With the guard, the column is written only when there is a real payment for
 *  it to describe — which is exactly the case this exists for (a deposit taken
 *  on the quote before the job or invoice existed) — and is left untouched
 *  otherwise. This mirrors deleteInvoice's own established rule a few hundred
 *  lines above: recompute where payments survive, leave NULL where none do. */
async function settleNewChainMemberPaymentStatusTx(
  client: PoolClient,
  ownerType: 'job' | 'quote' | 'invoice',
  ownerId: number
): Promise<void> {
  const chain = await resolveTransactionChainTx(client, ownerType, ownerId);
  if (chain.owners.length === 0) return;
  const totalPaid = await sumChainPaymentsTx(client, chain);
  if (totalPaid <= 0) return; // nothing received yet — every column stays exactly as created
  await recomputeOwnerPaymentStatus(client, ownerType, ownerId);
}

/** THE CHAIN'S ONE PAYABLE, in cents (Option D, 2026-09-22) — shared by
 *  recomputeOwnerPaymentStatus and the customer-credit rules (customerCredit.ts)
 *  so "what is owed on this transaction" has exactly one definition:
 *    an issued (non-void) invoice -> its own canonical cents (largest if several);
 *    no invoice yet               -> rel_jobs.value;
 *    neither                      -> null (a quote-only chain; the caller decides). */
export async function chainPayableCentsTx(
  client: PoolClient,
  chain: TransactionChain
): Promise<{ invoiceOwnTotalsC: Map<number, number>; chainPayableC: number | null; markerInvoiceId: number | null; source: 'invoice' | 'job' | null }> {
  const invoiceOwnTotalsC = new Map<number, number>();
  let chainPayableC: number | null = null;
  let markerInvoiceId: number | null = null;
  let source: 'invoice' | 'job' | null = null;
  for (const invoiceId of chain.invoiceIds) {
    const linesRes = await client.query(
      `SELECT qty, unit_amount, tax_type FROM rel_invoice_line_items WHERE invoice_id = $1`,
      [invoiceId]
    );
    const totalC = sgrInvoiceCentsFromRows(linesRes.rows as any[]).totalC;
    invoiceOwnTotalsC.set(invoiceId, totalC);
    // A chain normally holds exactly one invoice. Where more than one exists the
    // largest issued total governs, so a job is never reported Paid off a
    // smaller sibling.
    if (chainPayableC === null || totalC > chainPayableC) { chainPayableC = totalC; markerInvoiceId = invoiceId; source = 'invoice'; }
  }
  if (chainPayableC === null && chain.jobId !== null) {
    const jobRes = await client.query(`SELECT value FROM rel_jobs WHERE id = $1`, [chain.jobId]);
    if ((jobRes.rowCount || 0) > 0) { chainPayableC = sgrToCents0(jobRes.rows[0].value); source = 'job'; }
  }
  return { invoiceOwnTotalsC, chainPayableC, markerInvoiceId, source };
}

export async function recomputeOwnerPaymentStatus(client: PoolClient, ownerType: 'job' | 'invoice' | 'quote', ownerId: number): Promise<void> {
  // 2026-09-07 — CHAIN-AWARE. Previously this summed only the owner's OWN
  // payments, which made the two representations of one transaction disagree:
  // a job whose deposit was recorded against its invoice reported
  // invoice_status 'pending' while the invoice reported 'paid', and the
  // reverse for a job paid before it was invoiced. Money received against ANY
  // member of a Quote → Job → Invoice chain is money received against that
  // transaction, so every member's status is now derived from the SAME chain
  // total, in the SAME transaction as the payment change that prompted it.
  //
  // UNCHANGED: the paid/partial rule itself, the cent-precision comparison
  // (toCents on both sides), the deliberate absence of a paid_at column, and an
  // invoice's fallback being its CURRENT status rather than a force-reset to
  // 'sent'. Also unchanged, and important: a status recompute deliberately does
  // NOT bump row_version — bumping it would hand every open editor a spurious
  // 409 for a change it did not make.
  //
  // Quotes' own `status` (draft/converted/...) stays a business-workflow field,
  // never payment-derived — matching the JSON path, where quote.payments[] never
  // touched quote.status either. What changes is that a payment recorded against
  // a QUOTE now updates its linked job/invoice, which is the whole point: it is
  // the same transaction's money.
  /* ── 2026-09-22 (ONE-CENT RECONCILIATION, CORRECTED) — ONE PAYABLE PER CHAIN
     A transaction chain has ONE payable amount, so it must have ONE
     comparison. This function used to derive the job's status from
     rel_jobs.value and the invoice's status from the invoice's own LINES —
     two different totals for one transaction, one cent apart whenever the
     float arithmetic landed the other side of a half-cent boundary. That is
     how the same money could report Partly Paid on the Job and Paid on the
     Invoice.

     THE JOB'S STORED COMMERCIAL VALUE IS THE AUTHORITY where a Job exists.
     rel_jobs.value is the amount that was quoted, accepted and billed.
     rel_invoice_line_items is its DETAILED REPRESENTATION and can legitimately
     sit a fraction of a cent away from it — SNS-00128 / INV-00146: value
     R24,963.62, line arithmetic R24,963.625, paid R24,963.62. Settling against
     the representation turns a paid transaction into a one-cent debt.

     So: a chain WITH a job settles both projections against that job's value;
     a standalone invoice (no job in the chain) settles against its own lines,
     because there is no commercial value to defer to. rel_job_line_items is
     never consulted — those can be a stale earlier representation.

     Every reconciliation protection around rel_jobs.value is untouched:
     assertJobInvoiceMatchesValueTx, the converted-Quote divergence guard, the
     commercial-line fallback and SOURCE_TOTAL_TOLERANCE all still govern
     whether the detail reconciles to the value. That is a DIFFERENT question
     from what the customer owes, and this function only answers the latter.

     UNCHANGED: the paid/partial/pending rule itself, the deliberate absence of
     a paid_at column, an invoice's fallback being its CURRENT status rather
     than a force-reset, and the deliberate non-bump of row_version. No payment
     row is read differently, written, rounded in place, moved or re-owned —
     rel_payments remains the one canonical ledger and is only SUMMED here.
     There is no tolerance: a genuine cent short stays a cent short. */
  const chain = await resolveTransactionChainTx(client, ownerType, ownerId);
  if (chain.owners.length === 0) return; // owner row vanished mid-transaction elsewhere
  // Canonical paid cents. Postgres sums NUMERIC(14,2) exactly; the conversion
  // to integer cents is decimal-safe.
  const totalPaidC = sgrToCents0(await sumChainPaymentsTx(client, chain));

  /* THE CHAIN'S ONE PAYABLE (Option D):
       an ISSUED INVOICE -> that invoice's own canonical cents, through the
                            SHARED document pipeline (sgrInvoiceCentsFromRows:
                            each line rounded to cents, VAT ONCE over the
                            taxable base — never a sum of independently rounded
                            per-line VAT amounts);
       no invoice yet    -> rel_jobs.value.
     rel_job_line_items is never consulted. */
  const { invoiceOwnTotalsC, chainPayableC, markerInvoiceId } = await chainPayableCentsTx(client, chain);

  /* An AUDITED historical rounding settlement settles an invoice the OLD
     platform itself asked the exact captured amount for. Not a tolerance: the
     marker must still name this exact payable, paid total and residual, so one
     cent of change on either side invalidates it here, automatically. Read
     only — this function never writes the marker. */
  let chainSettledByMarker = false;
  if (markerInvoiceId !== null && chainPayableC !== null) {
    const mRes = await client.query(`SELECT legacy_data FROM rel_invoices WHERE id = $1`, [markerInvoiceId]);
    if ((mRes.rowCount || 0) > 0) {
      chainSettledByMarker = sgrLegacySettlementApplies(mRes.rows[0].legacy_data, chainPayableC, totalPaidC);
    }
  }

  if (chain.jobId !== null && chainPayableC !== null) {
    const newStatus = chainSettledByMarker ? 'paid'
      : totalPaidC >= chainPayableC && chainPayableC > 0 ? 'paid'
      : totalPaidC > 0 ? 'partial' : 'pending';
    await client.query(`UPDATE rel_jobs SET invoice_status = $1 WHERE id = $2`, [newStatus, chain.jobId]);
  }

  for (const invoiceId of chain.invoiceIds) {
    const invTotalC = invoiceOwnTotalsC.get(invoiceId) || 0;
    const curRes = await client.query(
      `SELECT status, legacy_data FROM rel_invoices WHERE id = $1`, [invoiceId]
    );
    if (curRes.rowCount === 0) continue;
    const curStatus = curRes.rows[0].status;
    // 2026-11-19: a cancelled invoice reaches this loop only as the chain's
    // ANCHOR (resolveTransactionChainTx always keeps the anchor). Its status is
    // not payment-derived and must never be recomputed back to partial/paid.
    if (String(curStatus ?? '') === 'void') continue;
    const settledByMarker = sgrLegacySettlementApplies(curRes.rows[0].legacy_data, invTotalC, totalPaidC);
    const newStatus = settledByMarker ? 'paid'
      : totalPaidC >= invTotalC && invTotalC > 0 ? 'paid'
      : totalPaidC > 0 ? 'partial' : curStatus;
    await client.query(`UPDATE rel_invoices SET status = $1 WHERE id = $2`, [newStatus, invoiceId]);
  }
}

// through JSON) — are now handled here, transactionally, reproducing the
// EXACT existing business effect: `creditNoteAvailable` sums
// max(0, amount-used) across every 'customer' credit note matching the
// owner's contact name (case/whitespace-insensitive), and
// `applyCreditNoteUsage` consumes OLDEST notes first (ascending date) up to
// the payment amount. "Never: apply credit note but fail payment; or record
// payment but fail credit note balance update" — both happen in the SAME
// transaction here, so either both succeed or neither does. If the matching
// notes can't cover the full amount, the whole payment is refused (never a
// partially-funded Credit payment silently recorded).
// ── ACCIDENTAL DUPLICATE PROTECTION (2026-09-07) ────────────────────────────
// `clientRequestId` is an idempotency key for ONE payment submission attempt.
// The browser generates it once when the user submits, and repeats it verbatim
// on every retry of THAT submission — so a retry after an apparent timeout, a
// response lost on a flaky connection, or a double-click that outruns React's
// `saving` flag all arrive carrying the same key and can only ever produce one
// payment. A second, genuinely separate payment carries a fresh key, so two
// legitimate R5,000 payments on the same day by the same method are still two
// payments. Amount/date/method are NEVER compared to detect a duplicate: they
// cannot distinguish a retry from a real second payment, and treating them as
// if they could would silently lose real money.
//
// The protection is authoritative, not advisory: migration 014's partial UNIQUE
// index on rel_payments(client_request_id) WHERE NOT NULL enforces it at the
// database write boundary, so it holds against a duplicate arriving from a
// retry, a second tab, or any future client — not only from the one code path
// that happens to look first. Both the pre-check below and the 23505 catch
// resolve to the SAME answer: the already-persisted payment's own id and row
// version. The caller sees an ordinary success and exactly one payment exists.
//
// Omitting the key is fully supported and changes nothing (NULL is unconstrained),
// so an older client, or any caller that has no submission identity to offer,
// behaves exactly as before.
export async function recordPayment(
  owner: { type: 'job' | 'invoice' | 'quote'; id: number },
  amount: number,
  opts: { date?: string; method?: string; reference?: string; notes?: string; clientRequestId?: string | null; creditNoteId?: number | null; actor?: Actor | null } = {}
  // NOTE ON `paymentId`'s DECLARED TYPE. rel_payments.id is a BIGINT, which
  // node-postgres renders as a STRING, so what actually crosses this boundary
  // at runtime is a numeric string — and always has, on the create path, since
  // this function was written. The annotation below says `number` and is
  // deliberately LEFT that way: widening it to `number | string` is honest but
  // ripples into existing suites that pass this value straight into
  // number-typed helpers, which is churn well outside a discount/payment fix.
  // What matters, and what is enforced here, is that every path — create,
  // replay and race — returns the id in the SAME shape, because read.ts stamps
  // that same raw value onto each hydrated payment as `_relPaymentId` and
  // index.html compares the two with ===. Coercing one path and not another
  // would split a single payment into two identities.
): Promise<{ paymentId: number; rowVersion: number; creditApplied?: number; deduplicated?: boolean }> {
  const table = owner.type === 'job' ? 'rel_jobs' : owner.type === 'invoice' ? 'rel_invoices' : 'rel_quotes';
  const nameCol = owner.type === 'invoice' ? 'contact_name' : 'customer_name_raw';
  // 2026-11-26 (customer credit): every new payment amount is a positive
  // amount of whole cents — zero, negative, malformed or sub-cent amounts are
  // refused here, whichever route or integration sent them.
  const amountC = parseMoneyCents(amount, 'Payment amount');
  amount = sgrRands(amountC);
  // Any "credit..." method (including the old "Credit (R … available)" text) is
  // a credit-note payment and is recorded as the canonical 'Credit'.
  const isCreditMethod = String(opts.method || '').trim().toLowerCase().startsWith('credit');
  if (isCreditMethod) opts = { ...opts, method: 'Credit' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A Credit payment takes the (company, customer) credit lock BEFORE any row
    // lock — the same order every credit operation uses, so two of them can
    // never deadlock or both spend the same balance.
    if (isCreditMethod) {
      const idx0 = await loadCustomerIndex(client);
      const chain0 = await resolveTransactionChainTx(client, owner.type, owner.id);
      const id0 = await chainIdentityTx(client, chain0, idx0);
      if (id0.state === 'matched') await lockCustomerCreditTx(client, chain0.companyCode, id0.ref);
    }
    const ownerRes = await client.query(`SELECT id, ${nameCol} AS contact_name FROM ${table} WHERE id = $1 FOR UPDATE`, [owner.id]);
    if (ownerRes.rowCount === 0) throw new BusinessRuleError(`${owner.type} ${owner.id} not found`);
    // 2026-11-19: no money is ever recorded against a cancelled invoice.
    if (owner.type === 'invoice') await assertInvoiceNotCancelledTx(client, owner.id, 'paid');

    // IDEMPOTENCY PRE-CHECK. Deliberately BEFORE the credit-note block below:
    // a replayed submission must not consume the customer's credit a second
    // time. Returning here leaves every credit note exactly as the original
    // submission left it.
    const requestKey = normalizeClientRequestId(opts.clientRequestId);
    if (requestKey) {
      const replay = await client.query(
        'SELECT id, row_version FROM rel_payments WHERE client_request_id = $1',
        [requestKey]
      );
      if ((replay.rowCount || 0) > 0) {
        await client.query('COMMIT');
        console.warn(`[payments] submission ${requestKey} was already recorded as payment ${replay.rows[0].id} — returning the existing payment instead of creating a second one.`);
        // `id` is returned VERBATIM, exactly as the create path below returns
        // it. rel_payments.id is a BIGINT, which node-postgres renders as a
        // STRING, and read.ts stamps that same string onto every hydrated
        // payment as `_relPaymentId`. Coercing it to a number here would make
        // one payment answer to two different identities depending on whether
        // the caller created it or replayed it — and every identity comparison
        // in index.html (the merged job∪quote dedupe, applyIfOwned, the
        // find-by-id in edit and delete) is a strict ===, so the two would not
        // match. A duplicate-protection path that breaks payment identity is
        // not protection.
        return { paymentId: replay.rows[0].id, rowVersion: Number(replay.rows[0].row_version), deduplicated: true };
      }
    }

    // 2026-11-26 (customer credit): a Credit payment is funded only by credit
    // notes of the SAME company and the SAME customer (stable link, or an exact
    // unique name for an older unlinked note), capped at what is still due, and
    // every note it draws on is recorded in rel_credit_allocations so a later
    // reversal returns the credit to exactly that note.
    let creditApplied: number | undefined;
    let creditPlan: Awaited<ReturnType<typeof planCreditNoteFundingTx>> | null = null;
    if (opts.method === 'Credit') { // (normalised above: every "credit..." method is 'Credit')
      creditPlan = await planCreditNoteFundingTx(client, owner.type, owner.id, amountC, opts.creditNoteId ?? null);
      creditApplied = amount;
    }

    const nextIdx = await client.query(
      `SELECT COALESCE(MAX(line_index), -1) + 1 AS idx FROM rel_payments WHERE owner_type = $1 AND owner_id = $2`,
      [owner.type, owner.id]
    );
    const lineIndex = nextIdx.rows[0].idx;

    let res;
    try {
      res = await client.query(
        `WITH new_id AS (SELECT nextval('rel_payments_id_seq') AS id)
         INSERT INTO rel_payments (id, source_id, owner_type, owner_id, line_index, amount, payment_date, method, reference, notes, client_request_id, entry_kind, credit_eligible, legacy_data)
         SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '{}'::jsonb FROM new_id
         RETURNING id, row_version`,
        // entry_kind / credit_eligible (022): a receipt recorded from now on is
        // ELIGIBLE to become payment credit if it overpays; a Credit payment is
        // a credit-note allocation and never is.
        [owner.type, owner.id, lineIndex, amount, opts.date || null, opts.method || null, opts.reference || null, opts.notes || null, requestKey,
         isCreditMethod ? 'credit_note' : 'receipt', !isCreditMethod]
      );
    } catch (err: any) {
      // THE AUTHORITATIVE HALF of the duplicate protection. Two copies of one
      // submission racing each other both pass the pre-check above (each in its
      // own transaction, neither yet visible to the other); the unique index
      // then lets exactly ONE commit. The loser lands here, rolls back — which
      // also releases any credit note it had provisionally consumed — and
      // reports the winner's payment, so the user sees one success and one
      // payment exists. Any other error is re-thrown untouched.
      if (err && err.code === '23505' && String(err.constraint || '').includes('client_request_id') && requestKey) {
        await client.query('ROLLBACK').catch(() => undefined);
        const winner = await pool.query('SELECT id, row_version FROM rel_payments WHERE client_request_id = $1', [requestKey]);
        if ((winner.rowCount || 0) > 0) {
          console.warn(`[payments] submission ${requestKey} raced another copy of itself — returning the payment that committed (${winner.rows[0].id}); no second payment was created.`);
          // Verbatim, for the same reason as the replay path above.
          return { paymentId: winner.rows[0].id, rowVersion: Number(winner.rows[0].row_version), deduplicated: true };
        }
      }
      throw err;
    }
    if (creditPlan) {
      const numRes = await client.query(
        owner.type === 'invoice' ? 'SELECT invoice_number AS n FROM rel_invoices WHERE id = $1' : owner.type === 'job' ? 'SELECT job_number AS n FROM rel_jobs WHERE id = $1' : 'SELECT quote_number AS n FROM rel_quotes WHERE id = $1',
        [owner.id]);
      await recordCreditNoteFundingTx(client, creditPlan, { ownerType: owner.type, ownerId: owner.id, paymentId: res.rows[0].id, number: numRes.rows[0]?.n ?? null }, opts.actor || null, requestKey);
      if (creditPlan.parts.length === 1) {
        await client.query(`UPDATE rel_payments SET credit_link_id = (SELECT id FROM rel_credit_allocations WHERE target_payment_id = $1 ORDER BY id LIMIT 1) WHERE id = $1`, [res.rows[0].id]);
      }
    }
    await recomputeOwnerPaymentStatus(client, owner.type, owner.id);
    await client.query('COMMIT');
    return { paymentId: res.rows[0].id, rowVersion: res.rows[0].row_version, creditApplied };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── UPDATE / DELETE PAYMENT — Stage 3 ───────────────────────────────────────
// updatePayment: refuses to edit (or edit INTO) a Credit-funded payment,
// exactly matching promptEditPayment's block ("Credit-funded payments can't
// be edited — delete and re-record instead").
// deletePayment: TRUE PHYSICAL REMOVAL (matches JSON's
// deletePaymentFromSource filter), never a status/void flag — rel_payments
// has no such column. If the removed payment was Credit-funded, releases
// its usage from matching credit notes NEWEST-first (descending note_date),
// matching releaseCreditNoteUsage's LIFO-release convention — in the SAME
// transaction as the delete, so a release failure rolls back the delete too.
export async function updatePayment(
  id: number,
  expectedVersion: number,
  patch: { amount?: number; date?: string | null; method?: string | null; reference?: string | null; notes?: string | null }
): Promise<{ rowVersion: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT * FROM rel_payments WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`payment ${id} not found`);
    const cur = curRes.rows[0];
    if (cur.owner_type === 'invoice') await assertInvoiceNotCancelledTx(client, Number(cur.owner_id), 'changed');
    if (cur.row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_payments', id);
    // 2026-11-26 (customer credit): allocation, refund and credit-note entries
    // are records of credit moving — they are reversed, never edited. A
    // receipt that has funded credit cannot change amount until those are reversed.
    const curKind = entryKindOf(cur);
    if (curKind === 'payment_credit_in' || curKind === 'payment_credit_out' || curKind === 'refund') {
      throw new BusinessRuleError(`This is a ${curKind === 'refund' ? 'recorded refund' : 'payment-credit'} entry and cannot be edited. Reverse it (delete it, or use Customer Credits) and record it again.`);
    }
    if (patch.amount !== undefined) {
      const newC = parseMoneyCents(patch.amount, 'Payment amount');
      patch = { ...patch, amount: sgrRands(newC) };
      if (curKind === 'receipt' && newC !== sgrToCents0(cur.amount)) await assertReceiptHasNoCreditUseTx(client, id, 'changed');
    }
    if (patch.method !== undefined && patch.method !== null && String(patch.method).trim().toLowerCase().startsWith('credit')) patch = { ...patch, method: 'Credit' };
    if (curKind === 'credit_note' || cur.method === 'Credit') {
      throw new BusinessRuleError(`payment ${id} was funded by a credit note and cannot be edited — delete and re-record instead (matches the existing JSON business rule)`);
    }
    if (patch.method === 'Credit') {
      throw new BusinessRuleError(`payment ${id} cannot be changed to method "Credit" via a plain edit — record a new Credit payment through the credit-note application flow instead`);
    }
    const colMap: Record<string, string> = { amount: 'amount', date: 'payment_date', method: 'method', reference: 'reference', notes: 'notes' };
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }
    if (sets.length === 0) {
      await client.query('COMMIT');
      return { rowVersion: cur.row_version };
    }
    vals.push(id); const idIdx = vals.length;
    const res = await client.query(
      `UPDATE rel_payments SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );
    // Recompute unconditionally (not just when patch.amount changed) — cheap,
    // and correct even if a future field is added to colMap that affects the
    // owner-total comparison.
    await recomputeOwnerPaymentStatus(client, cur.owner_type, cur.owner_id);
    await client.query('COMMIT');
    return { rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// STAGE 3 Phase 5 — read-only helper so api.ts's DELETE /payments/:id route
// can check "is this a Credit-funded payment?" BEFORE calling deletePayment
// (which, for a Credit payment, releases usage back onto rel_credit_notes —
// a cross-authority write api.ts must gate on "creditNotes" cutover, same
// as the POST /payments Credit-payment check). Kept in services.ts rather
// than api.ts querying `pool` directly, matching this file's existing
// "api.ts is a thin HTTP adapter" boundary.
export async function getPaymentMethod(id: number): Promise<string | null> {
  const res = await pool.query('SELECT method FROM rel_payments WHERE id = $1', [id]);
  return res.rowCount ? res.rows[0].method : null;
}

// MIGRATION CLOSURE Item 1 (2026-08-21): deletePayment previously took no
// expectedVersion at all — the ONE relational delete route in the codebase
// without row-scoped optimistic concurrency (every sibling — updatePayment,
// updateQuote, updateJob, deleteCreditNote, updatePurchaseOrder — checks
// row_version). That gap meant a stale client (e.g. two staff viewing the
// same job's payment list, one already having edited/re-recorded a payment
// the other still sees the old copy of) could delete a payment that had
// since been changed elsewhere out from under it, with no conflict signal
// at all — silent data loss, not merely a stale read. Fixed the same way as
// every other relational mutation: lock the row FOR UPDATE, compare
// row_version to the caller-supplied expectedVersion BEFORE doing anything
// else (including the credit-release side effect), and throw
// ConcurrencyConflictError (-> HTTP 409 stale_record) on a mismatch,
// touching NOTHING. Only once the version is confirmed current does the
// function proceed to release credit and delete, in the SAME transaction as
// before — so "reject stale delete" and "release credit + delete
// atomically" now both hold together, without duplicating any of the
// existing credit-release/recompute logic.
// ── SHARED CREDIT RELEASE (extracted 2026-08-24, invoice-delete repair) ────
// Removing a payment whose method is 'Credit' must give the consumed amount
// back to the customer's credit note(s) — otherwise the credit is silently
// burnt. This was the body of deletePayment and was reachable ONLY through
// deletePayment, which meant deleteInvoice's own
// `DELETE FROM rel_payments WHERE owner_type='invoice'` destroyed Credit
// payments without ever releasing what they had consumed. Extracted verbatim
// (same oldest-releasable-first selection, same FOR UPDATE, same row_version
// bump) so both callers apply one identical rule and cannot drift.
// EXPORTED (2026-08-25) alongside recomputeOwnerPaymentStatus, for the same
// reason: a repair that deletes a payment must reverse its credit-note effect
// EXACTLY as deletePayment does. Re-implementing LIFO credit release in a
// script would be a second source of truth. A non-Credit payment returns 0 and
// touches nothing. Behaviour is unchanged: only the `export` keyword is new.
export async function releaseCreditForPaymentTx(
  client: PoolClient,
  payment: { method?: string | null; owner_type: 'job' | 'invoice' | 'quote'; owner_id: number; amount: number | string }
): Promise<number> {
  if (payment.method !== 'Credit') return 0;
  let creditReleased = 0;
  const table = payment.owner_type === 'job' ? 'rel_jobs' : payment.owner_type === 'invoice' ? 'rel_invoices' : 'rel_quotes';
  const nameCol = payment.owner_type === 'invoice' ? 'contact_name' : 'customer_name_raw';
  const ownerRes = await client.query(`SELECT ${nameCol} AS contact_name FROM ${table} WHERE id = $1`, [payment.owner_id]);
  const contactName = ownerRes.rowCount ? (ownerRes.rows[0].contact_name || '') : '';
  const norm = contactName.trim().toLowerCase();
  if (!norm) return 0;
  const notesRes = await client.query(
    `SELECT id, used_amount FROM rel_credit_notes
     WHERE note_type = 'customer' AND LOWER(TRIM(contact_name_raw)) = $1 AND used_amount > 0
     ORDER BY note_date DESC NULLS LAST, id DESC
     FOR UPDATE`,
    [norm]
  );
  let remaining = Number(payment.amount);
  for (const note of notesRes.rows) {
    if (remaining <= 0) break;
    const releasable = Math.min(remaining, Number(note.used_amount));
    if (releasable <= 0) continue;
    await client.query(
      `UPDATE rel_credit_notes SET used_amount = used_amount - $1, row_version = row_version + 1, updated_at = NOW() WHERE id = $2`,
      [releasable, note.id]
    );
    remaining -= releasable;
    creditReleased += releasable;
  }
  return creditReleased;
}

export async function deletePayment(
  id: number,
  expectedVersion: number,
  opts: { releaseToCreditNoteId?: number | null; actor?: Actor | null } = {}
): Promise<{ deleted: true; creditReleased: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 2026-11-26 (customer credit): a credit entry takes the (company,
    // customer) credit lock BEFORE its row lock, like every credit operation.
    const peek = await client.query('SELECT id, owner_type, owner_id, method, entry_kind, credit_link_id FROM rel_payments WHERE id = $1', [id]);
    if (peek.rowCount && entryKindOf(peek.rows[0]) !== 'receipt') {
      const link = await client.query(
        `SELECT company_code, customer_ref FROM rel_credit_allocations WHERE target_payment_id = $1 OR source_offset_payment_id = $1
         UNION ALL SELECT company_code, customer_ref FROM rel_credit_refunds WHERE ledger_payment_id = $1 LIMIT 1`, [id]);
      if (link.rowCount) await lockCustomerCreditTx(client, link.rows[0].company_code, link.rows[0].customer_ref);
    }
    const curRes = await client.query('SELECT * FROM rel_payments WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`payment ${id} not found`);
    const payment = curRes.rows[0];
    if (payment.owner_type === 'invoice') await assertInvoiceNotCancelledTx(client, Number(payment.owner_id), 'changed');
    if (payment.row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_payments', id);
    const kind = entryKindOf(payment);
    let creditReleased = 0;
    if (kind === 'receipt') {
      await assertReceiptHasNoCreditUseTx(client, id, 'deleted');
      await client.query('DELETE FROM rel_payments WHERE id = $1', [id]);
    } else {
      const hasRecord = await client.query(
        `SELECT 1 FROM rel_credit_allocations WHERE (target_payment_id = $1 OR source_offset_payment_id = $1) AND status = 'active'
         UNION ALL SELECT 1 FROM rel_credit_refunds WHERE ledger_payment_id = $1 AND status = 'active' LIMIT 1`, [id]);
      if (hasRecord.rowCount) {
        // New-model entry: reverse the whole allocation / refund it belongs to
        // (both sides of a payment-credit pair; the exact funding note).
        creditReleased = await reverseLedgerRowTx(client, payment, opts.actor || null);
      } else if (kind === 'credit_note') {
        // Historical Credit payment: return it to its funding note only when
        // that note can be established reliably (or was chosen explicitly).
        creditReleased = await releaseCreditNotePaymentTx(client, payment, { releaseToCreditNoteId: opts.releaseToCreditNoteId ?? null, actor: opts.actor || null });
        await client.query('DELETE FROM rel_payments WHERE id = $1', [id]);
      } else {
        throw new BusinessRuleError('This credit entry has no allocation record. Nothing was deleted.');
      }
    }
    await recomputeOwnerPaymentStatus(client, payment.owner_type, payment.owner_id);
    await client.query('COMMIT');
    return { deleted: true, creditReleased };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── LINE ITEM REPLACE HELPERS — Stage 3 ─────────────────────────────────────
// Shared by updateQuote/updateJob/updateQuoteWithJobSync below. Full
// delete+reinsert of a record's line items, transactional with whatever
// caller-supplied `client` is mid-transaction — never a partial update of
// individual lines (matches JobDetail/CreateQuoteModal, which always save
// the WHOLE lines array as one unit, never a single line in isolation).
// Field names here mirror what read.ts now emits/expects (desc/itemId/unit),
// not the DB column names, so callers (services.ts callers and, later, the
// REST layer) can pass through exactly what the frontend already sends.
export interface LineItemPatch {
  desc: string;
  qty: number;
  unitPrice: number;
  unit?: string | null;
  itemId?: number | null;
  // migration 013 — see LINE_EXTRAS below.
  sqmL?: number | string | null;
  sqmW?: number | string | null;
  pieces?: number | string | null;
  cpId?: number | string | null;
  cpLinked?: boolean | null;
}

// ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 3 ROOT CAUSE #1 ──────────
// "Saving a Quote frequently fails with Internal error."
//
// Every line-item write below used to push the caller's `itemId` STRAIGHT into
// `inventory_item_id`, which is `BIGINT REFERENCES rel_inventory_items(id)`
// (007_relational_core.sql). But `itemId` is NOT that PK — read.ts renders an
// inventory item's frontend-facing id from `restoreId(source_id)` (its ORIGINAL
// historical JSON id) and exposes the real PK separately as `_relId`. For every
// BACKFILLED inventory item those two values differ, so a quote line linked to
// such an item produced:
//   - PostgreSQL 23503 foreign_key_violation  (numeric source_id that is not a PK), or
//   - PostgreSQL 22P02 invalid_text_representation ("abc" into BIGINT)
// neither of which is a ConcurrencyConflictError / BusinessRuleError, so api.ts's
// handleServiceError fell through to `500 {error:'Internal error'}` — the exact
// message users reported, on the exact operation they reported it on (quote
// save / quote edit / the complete-product cascade), and ONLY for quotes whose
// lines were linked to pre-migration inventory items. Fresh post-cutover items
// happened to work because createInventoryItem sets source_id = id::text, making
// the two ids coincidentally identical — which is why this never showed up in
// testing against newly-created data.
//
// SECOND (silent) HALF OF THE SAME DEFECT: these inserts never populated
// `inventory_source_id`, yet read.ts reads a line's `itemId` FROM
// `inventory_source_id` first. So even when the FK happened to be valid, every
// successfully-saved line came back with `itemId: null` — the inventory link was
// dropped on every quote/job edit.
//
// Both halves are fixed at this ONE shared point (rather than at each call site
// or with a frontend workaround) by resolving the caller-supplied id to the real
// row: match on `source_id` first (the id the frontend actually holds, correct
// for backfilled AND fresh rows), fall back to the PK, and store BOTH the FK and
// the source id. An id that matches nothing resolves to NULL — a line whose
// inventory item was deleted still saves, exactly like convertQuoteToJob's own
// forgiving "referenced item no longer exists" skip, instead of 500ing the whole
// quote.
/* ═══════════════════════════════════════════
   QUOTE / JOB LINE EXTRAS + INPUT VALIDATION (2026-08-24, migration 013)

   LINE_EXTRAS — the five per-line fields migration 013 gives real columns.
   `pieces` is the only FINANCIAL one: the Quote form has always priced a line
   as `pQty x qty x unitPrice` (index.html ~6753) while the server recomputed
   `qty x unitPrice`, so every multi-piece quote was persisted under-priced by
   a factor of pQty. lineSubtotal() below is now the ONE formula, used by every
   writer, and it defaults pieces to 1 so historical lines price exactly as
   they always have.

   VALIDATION — the Quote form can hand the server values Postgres cannot
   parse, and until now they reached `$::date` / NUMERIC raw and surfaced to
   the user as a generic "Internal error". The worst case needs no bad typing
   at all: migration 012 never retro-populated quote_date, so a BACKFILLED
   quote hydrates its date from legacy_data as whatever string the old JSON
   held (e.g. "14/03/2025"); <input type="date"> renders blank but keeps that
   string in form state, and the next save posts it verbatim. Everything below
   is checked BEFORE any SQL runs, and fails as a BusinessRuleError the client
   already knows how to display without losing the draft.
═══════════════════════════════════════════ */

/** Number | null, tolerant of the strings the form actually sends. */
function optionalNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
/** Boolean | null — only an explicit boolean-ish value sets it. */
function optionalBoolean(v: unknown): boolean | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'boolean') return v;
  const t = String(v).trim().toLowerCase();
  if (t === 'true' || t === '1') return true;
  if (t === 'false' || t === '0') return false;
  return null;
}
/** The originating Complete Product id, kept verbatim as a breadcrumb. */
function optionalSourceId(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  return t === '' ? null : t;
}

/**
 * THE line subtotal formula. `pieces` and `qty` are separate commercial
 * concepts and are NEVER folded together — qty stays the per-piece quantity,
 * which is what inventory consumption and the printed "N items x X m² each"
 * spec line both depend on.
 */
export function lineSubtotal(pieces: unknown, qty: unknown, unitPrice: unknown): number {
  const p = optionalNumber(pieces);
  const q = Number(qty) || 0;
  const u = Number(unitPrice) || 0;
  const effectivePieces = p === null || p <= 0 ? 1 : p;
  return effectivePieces * q * u;
}

/** Normalised LINE_EXTRAS for one line, ready to bind. */
function lineExtras(l: { sqmL?: unknown; sqmW?: unknown; pieces?: unknown; cpId?: unknown; cpLinked?: unknown }) {
  return {
    sqmL: optionalNumber(l.sqmL),
    sqmW: optionalNumber(l.sqmW),
    pieces: optionalNumber(l.pieces),
    cpId: optionalSourceId(l.cpId),
    cpLinked: optionalBoolean(l.cpLinked),
  };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * A date the caller may set. Returns undefined when the caller did not supply
 * the field at all, null for "clear it", and the ISO string otherwise.
 * A non-ISO value is REFUSED — never reinterpreted. "14/03/2025" could equally
 * be 14 March or (in another DateStyle) an invalid month, and silently guessing
 * would put a wrong date on a customer-facing document.
 */
function validateOptionalDate(value: unknown, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const t = String(value).trim();
  if (t === '') return null;
  if (!ISO_DATE.test(t)) {
    throw new BusinessRuleError(
      `${label} is not a valid date ("${String(value).slice(0, 40)}"). Please select the date again before saving.`
    );
  }
  const [y, m, d] = t.split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    throw new BusinessRuleError(
      `${label} is not a real calendar date ("${t}"). Please select the date again before saving.`
    );
  }
  return t;
}

/**
 * A number the caller may set, checked against the COLUMN's real range so an
 * out-of-range value is a readable refusal rather than a raw 22003.
 */
function validateOptionalNumber(
  value: unknown, label: string, opts: { min: number; max: number; allowBlank?: boolean }
): number | undefined {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') {
    if (opts.allowBlank) return 0;
    return undefined;
  }
  const n = Number(String(value).trim());
  if (!Number.isFinite(n)) {
    throw new BusinessRuleError(`${label} must be a number ("${String(value).slice(0, 40)}").`);
  }
  if (n < opts.min || n > opts.max) {
    throw new BusinessRuleError(
      `${label} must be between ${opts.min} and ${opts.max} — got ${n}. Please correct it before saving.`
    );
  }
  return n;
}

/**
 * migration 015 (2026-09-21) — QUOTE CUSTOM DEPOSIT PERCENTAGE.
 *
 * Deliberately NOT validateOptionalNumber: that helper collapses null and ''
 * to `undefined` (meaning "not supplied, leave the column alone"), and this
 * field NEEDS the third state. Here:
 *
 *   undefined       -> undefined  the patch does not mention deposit; the
 *                                 stored column is left exactly as it is.
 *   null | '' | ' ' -> null       "Standard" was chosen: CLEAR the column, so
 *                                 the quote goes back to the default rules.
 *   0 .. 100        -> number     an explicit custom percentage.
 *   anything else   -> THROWS     non-numeric or out of range is REFUSED with
 *                                 a readable message. Never silently clamped,
 *                                 never silently ignored — a typo must not
 *                                 quietly bill a customer a different deposit.
 */
const RANGE_DEPOSIT_PCT = { min: 0, max: 100 };
// Exported for backend/test/relational.quote-deposit-pct.stress.ts, which
// exercises this rule directly (no database required). Not used elsewhere.
export function validateQuoteDepositPct(value: unknown, label = 'Deposit %'): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new BusinessRuleError(`${label} must be a number, or blank for the standard deposit.`);
  }
  const n = Number(String(value).trim());
  if (!Number.isFinite(n)) {
    throw new BusinessRuleError(`${label} must be a number ("${String(value).slice(0, 40)}").`);
  }
  if (n < RANGE_DEPOSIT_PCT.min || n > RANGE_DEPOSIT_PCT.max) {
    throw new BusinessRuleError(
      `${label} must be between ${RANGE_DEPOSIT_PCT.min} and ${RANGE_DEPOSIT_PCT.max} — got ${n}. Please correct it before saving.`
    );
  }
  return Math.round(n * 1000) / 1000;   // NUMERIC(6,3)
}

// Column ranges, from 007_relational_core.sql / 013_quote_line_dimensions.sql.
const RANGE_MONEY = { min: -99999999.99, max: 99999999.99 };        // NUMERIC(14,2)
const RANGE_RATE = { min: -9999999999.9999, max: 9999999999.9999 }; // NUMERIC(14,4)
const RANGE_DISCOUNT = { min: -999.999, max: 999.999 };             // NUMERIC(6,3)
const RANGE_PIECES = { min: 0, max: 9999999999.9999 };

/** Strips NUL bytes, which Postgres rejects outright (22021) in any text column. */
function sanitizeText(v: unknown): any {
  if (typeof v !== 'string') return v;
  return v.indexOf('\u0000') === -1 ? v : v.replace(/\u0000/g, '');
}

/**
 * Validates every quote line BEFORE any SQL runs, so a bad line can never
 * half-write a quote and can never reach the user as "Internal error".
 */
function validateLines(lines: any[] | undefined, label: string): void {
  if (lines === undefined) return;
  if (!Array.isArray(lines)) throw new BusinessRuleError(`${label} must be a list of lines.`);
  lines.forEach((l, i) => {
    if (!l || typeof l !== 'object') throw new BusinessRuleError(`${label}: line ${i + 1} is empty or malformed.`);
    validateOptionalNumber(l.qty, `${label}: line ${i + 1} quantity`, RANGE_RATE);
    validateOptionalNumber(l.unitPrice, `${label}: line ${i + 1} unit price`, RANGE_RATE);
    validateOptionalNumber(l.sqmL, `${label}: line ${i + 1} length`, RANGE_RATE);
    validateOptionalNumber(l.sqmW, `${label}: line ${i + 1} width`, RANGE_RATE);
    validateOptionalNumber(l.pieces, `${label}: line ${i + 1} pieces`, RANGE_PIECES);
    const sub = lineSubtotal(l.pieces, l.qty, l.unitPrice);
    if (!Number.isFinite(sub) || sub < RANGE_MONEY.min || sub > RANGE_MONEY.max) {
      throw new BusinessRuleError(
        `${label}: line ${i + 1} totals ${sub} — that is outside the range this system can store. Please check the quantity, pieces and unit price.`
      );
    }
  });
}

/**
 * Header-level validation shared by create and both update paths. It also
 * NORMALISES in place — validating without normalising was not enough: a
 * whitespace-only date passes the check (it means "clear it") but the caller
 * would then still bind the original "   " into a DATE column and get a raw
 * 22007. The value that was validated must be the value that gets written.
 */
function validateQuoteHeader(input: any, label = 'Quote'): void {
  if (!input || typeof input !== 'object') return;
  const d = validateOptionalDate(input.quoteDate, 'Quote date');
  if (d !== undefined) input.quoteDate = d;
  const v = validateOptionalDate(input.validUntil, 'Valid until');
  if (v !== undefined) input.validUntil = v;
  validateOptionalNumber(input.discountPct, 'Discount %', RANGE_DISCOUNT);
  validateOptionalNumber(input.setupFee, 'Setup fee', RANGE_MONEY);
  // migration 015 — normalise IN PLACE, same contract as the dates above: the
  // value that was validated is the value that gets written. undefined stays
  // undefined so an unrelated patch never touches the column.
  const dp = validateQuoteDepositPct(input.depositPct, 'Deposit %');
  if (dp !== undefined || 'depositPct' in input) input.depositPct = dp;
  if (typeof input.notes === 'string') input.notes = sanitizeText(input.notes);
  if (typeof input.reference === 'string') input.reference = sanitizeText(input.reference);
  if (typeof input.poRef === 'string') input.poRef = sanitizeText(input.poRef);
  validateLines(input.lines, label);
}

/** Refuses a customerId that does not exist, instead of letting FK 23503 500. */
async function assertCustomerExists(client: PoolClient, customerId: unknown): Promise<void> {
  if (customerId === null || customerId === undefined || customerId === '') return;
  const n = Number(customerId);
  if (!Number.isFinite(n)) throw new BusinessRuleError(`Customer reference "${String(customerId).slice(0, 40)}" is not valid.`);
  const res = await client.query('SELECT 1 FROM rel_customers WHERE id = $1', [n]);
  if (res.rowCount === 0) {
    throw new BusinessRuleError(`The selected customer (id ${n}) no longer exists. Please re-select the customer before saving.`);
  }
}

async function resolveInventoryRef(
  client: PoolClient,
  itemId: unknown
): Promise<{ fk: number | null; sourceId: string | null }> {
  if (itemId === null || itemId === undefined || itemId === '') return { fk: null, sourceId: null };
  const asText = String(itemId).trim();
  if (!asText) return { fk: null, sourceId: null };

  const bySource = await client.query(
    'SELECT id, source_id FROM rel_inventory_items WHERE source_id = $1 LIMIT 1',
    [asText]
  );
  if (bySource.rowCount) return { fk: Number(bySource.rows[0].id), sourceId: bySource.rows[0].source_id };

  // Only worth a PK probe when the value could actually BE a bigint PK. The
  // length bound matters: /^\d+$/ constrains the SHAPE but not the MAGNITUDE, and
  // a 20+ digit id (historical JS ids are timestamp-derived and long) cast to
  // bigint raises 22003 numeric_value_out_of_range — another opaque 500 from the
  // very helper written to stop them. 18 digits is comfortably inside bigint's
  // range and far beyond any real PK this schema will issue.
  if (/^\d{1,18}$/.test(asText)) {
    const byPk = await client.query(
      'SELECT id, source_id FROM rel_inventory_items WHERE id = $1::bigint LIMIT 1',
      [asText]
    );
    if (byPk.rowCount) return { fk: Number(byPk.rows[0].id), sourceId: byPk.rows[0].source_id };
  }

  // Unknown/removed item: keep the caller's id as a breadcrumb in
  // inventory_source_id (so nothing is silently lost and a later re-link is
  // possible) but never risk a FK violation.
  return { fk: null, sourceId: asText };
}

async function replaceQuoteLinesTx(client: PoolClient, quoteId: number, lines: LineItemPatch[]): Promise<number> {
  await client.query('DELETE FROM rel_quote_line_items WHERE quote_id = $1', [quoteId]);
  let subtotal = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const qty = Number(l.qty) || 0;
    const unitPrice = Number(l.unitPrice) || 0;
    const thisLineSubtotal = lineSubtotal(l.pieces, qty, unitPrice);
    subtotal += thisLineSubtotal;
    const inv = await resolveInventoryRef(client, l.itemId);
    const ex = lineExtras(l as any);
    await client.query(
      `INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, unit, subtotal, inventory_item_id, inventory_source_id,
         sqm_l, sqm_w, pieces, complete_product_source_id, complete_product_linked, legacy_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'{}'::jsonb)`,
      [quoteId, i, sanitizeText(l.desc) ?? null, qty, unitPrice, sanitizeText(l.unit) ?? null, thisLineSubtotal, inv.fk, inv.sourceId,
       ex.sqmL, ex.sqmW, ex.pieces, ex.cpId, ex.cpLinked]
    );
  }
  return subtotal;
}

async function replaceJobLinesTx(client: PoolClient, jobId: number, lines: LineItemPatch[]): Promise<void> {
  await client.query('DELETE FROM rel_job_line_items WHERE job_id = $1', [jobId]);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const qty = Number(l.qty) || 0;
    const unitPrice = Number(l.unitPrice) || 0;
    const inv = await resolveInventoryRef(client, l.itemId);
    const ex = lineExtras(l as any);
    await client.query(
      `INSERT INTO rel_job_line_items (job_id, line_index, description, qty, unit_price, unit, subtotal, inventory_item_id, inventory_source_id,
         sqm_l, sqm_w, pieces, complete_product_source_id, complete_product_linked, legacy_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'{}'::jsonb)`,
      [jobId, i, sanitizeText(l.desc) ?? null, qty, unitPrice, sanitizeText(l.unit) ?? null,
       lineSubtotal(l.pieces, qty, unitPrice), inv.fk, inv.sourceId,
       ex.sqmL, ex.sqmW, ex.pieces, ex.cpId, ex.cpLinked]
    );
  }
}

// Exact formula from CreateQuoteModal/QuotesPage — never independently
// stored, always recomputed from subtotal/discount/setupFee.
function computeQuoteTotals(subtotal: number, discountPct: number, setupFee: number): { subtotal: number; vat: number; total: number } {
  /* 2026-09-22 (ONE-CENT RECONCILIATION): the same canonical cents pipeline
     index.html's sgrDocumentCents applies, in the same order:
        taxable = subtotal - round(subtotal x pct/100) + setupFee
        vat     = round(taxable x 15 / 100)           ONCE
        total   = taxable + vat
     `subtotal` arrives here as the sum of rel_quote_line_items.subtotal, which
     is NUMERIC(14,2) — already cent-rounded PER LINE — so this is exactly the
     "round each displayed line extension before summing" rule, and
     subtotal - discount + setup fee + VAT === total to the cent.
     Previously `afterDisc * 0.15` on floats, which is how rel_quotes.total
     could sit a cent away from the document it describes. */
  const subC = sgrToCents0(subtotal);
  const pctU = sgrToUnits4(discountPct || 0);
  const discC = Number.isFinite(pctU) ? (sgrMulDivRound(subC, pctU, 1000000) || 0) : 0;
  const setupC = sgrToCents0(setupFee);
  const taxableC = subC - discC + setupC;
  const vatC = sgrMulDivRound(taxableC, 15, 100) || 0;
  return { subtotal: sgrRands(subC), vat: sgrRands(vatC), total: sgrRands(taxableC + vatC) };
}

// ── UPDATE QUOTE / UPDATE JOB — Stage 2 addition, extended in Stage 3 ───────
// Generic, non-cascading field-patch updates, added for Stage 2's frontend
// wiring (Phase 4): "quote creation" and "quote -> job conversion" already
// had dedicated services above (createQuote / convertQuoteToJob), but a
// PLAIN EDIT to an existing quote or job (notes, line items, discount,
// contact details, stage/status) had no relational equivalent yet.
//
// STAGE 3 (2026-08-20): now transactional (was a single atomic UPDATE before)
// so that a `lines` replace (a second table) and the row's own column patch
// commit together — a lines failure never leaves the patch half-applied.
// Also now supports:
//   - quotes: `lines` (replaces rel_quote_line_items, recomputes
//     subtotal/vat/total server-side from the new lines + resulting
//     discount/setupFee — exactly CreateQuoteModal's formula, never trusted
//     from the client).
//   - jobs: `lines` (JobDetail's saveLines(), a completely independent save
//     from cost-breakdown/notes/stage) and `breakdown` (JobDetail's
//     saveCosts(), the fixed 9-key cost object — migration 008 column).
// Still does NOT reproduce the quote<->job CASCADE (editing a quote syncing
// its linked job) — see updateQuoteWithJobSync below for that; this
// function only ever persists the ONE record's own fields/lines.
export interface QuotePatchInput {
  customerNameRaw?: string; contactPerson?: string | null; email?: string | null;
  phone?: string | null; address?: string | null; vatNumber?: string | null;
  status?: string | null; notes?: string | null; terms?: string | null;
  salesperson?: string | null; preparedBy?: string | null; poRef?: string | null;
  reference?: string | null; setupFee?: number; discountPct?: number;
  proformaNum?: string | null;
  // migration 012 (2026-08-24) — "Quote Date" / "Valid Until" are captured by
  // the Quote form but had no relational column, so they were lost on every
  // post-cutover quote. See 012_post_migration_stabilization.sql.
  quoteDate?: string | null; validUntil?: string | null;
  // migration 015 (2026-09-21) — OPTIONAL custom deposit percentage.
  // undefined = leave the stored value alone; null = clear it back to the
  // standard rules; 0-100 = an explicit custom percentage.
  depositPct?: number | null;
  lines?: LineItemPatch[];
}
export async function updateQuote(id: number, expectedVersion: number, patch: Partial<QuotePatchInput>): Promise<{ rowVersion: number }> {
  validateQuoteHeader(patch, 'Quote');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`quote ${id} not found`);
    const cur = curRes.rows[0];
    if (cur.row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_quotes', id);

    const colMap: Record<string, string> = {
      customerNameRaw: 'customer_name_raw', contactPerson: 'contact_person', email: 'email',
      phone: 'phone', address: 'address', vatNumber: 'vat_number', status: 'status',
      notes: 'notes', terms: 'terms', salesperson: 'salesperson', preparedBy: 'prepared_by',
      poRef: 'po_ref', reference: 'reference', setupFee: 'setup_fee', discountPct: 'discount_pct',
      // migration 012 (2026-08-24) — see 012_post_migration_stabilization.sql.
      quoteDate: 'quote_date', validUntil: 'valid_until',
      // 2026-08-24: the Print/Email Proforma actions reserve a PRO-##### number
      // and must persist it on the quote. rel_quotes.proforma_num has existed
      // since 007, but no relational write path exposed it — so once "quotes"
      // was cut over, ensureProformaNumber's JSON save was refused by the
      // write-authority guard and BOTH proforma actions became dead, burning a
      // reserved number on every attempt. Only in updateQuote (the plain,
      // non-cascading patch), never in updateQuoteWithJobSync: reserving a
      // proforma number must not cascade anything onto a linked job.
      proformaNum: 'proforma_num',
      // migration 015 (2026-09-21) — custom deposit %. In BOTH quote update
      // paths, because either one can be the save that switches a quote
      // between Standard and Custom. The loop below writes an explicit null
      // (clearing the column) and skips undefined (leaving it untouched),
      // which is exactly the three-state contract this field needs.
      depositPct: 'deposit_pct',
    };
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }

    let subtotal = Number(cur.subtotal);
    if (Array.isArray(patch.lines)) {
      subtotal = await replaceQuoteLinesTx(client, id, patch.lines);
    }
    const recomputeNeeded = Array.isArray(patch.lines) || patch.discountPct !== undefined || patch.setupFee !== undefined;
    if (recomputeNeeded) {
      const discountPct = patch.discountPct !== undefined ? Number(patch.discountPct) : Number(cur.discount_pct);
      const setupFee = patch.setupFee !== undefined ? Number(patch.setupFee) : Number(cur.setup_fee);
      const totals = computeQuoteTotals(subtotal, discountPct, setupFee);
      vals.push(totals.subtotal); sets.push(`subtotal = $${vals.length}`);
      vals.push(totals.vat); sets.push(`vat_amount = $${vals.length}`);
      vals.push(totals.total); sets.push(`total = $${vals.length}`);
    }

    if (sets.length === 0) {
      await client.query('COMMIT');
      return { rowVersion: cur.row_version };
    }
    vals.push(id); const idIdx = vals.length;
    const res = await client.query(
      `UPDATE rel_quotes SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );
    await client.query('COMMIT');
    return { rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface JobPatchInput {
  customerNameRaw?: string; contactPerson?: string | null; email?: string | null;
  phone?: string | null; address?: string | null; vatNumber?: string | null;
  description?: string | null; status?: string | null; stage?: number;
  setupFee?: number; discountPct?: number; salesperson?: string | null;
  preparedBy?: string | null; poRef?: string | null; reference?: string | null;
  notes?: string | null; value?: number;
  // 010_job_writeoff_duedate.sql (2026-08-23 save-authority audit) — two
  // previously JSON-only-and-unwired active Job features, now given a real
  // relational column each. writeOff is 'warranty' | 'maintenance' | null;
  // dueDate is a plain YYYY-MM-DD string (the job's own scheduling due
  // date, distinct from invoiceDate/invoiceDue).
  writeOff?: string | null;
  dueDate?: string | null;
  breakdown?: Record<string, number>;
  lines?: LineItemPatch[];
  // ── migration 012 (2026-08-24) — BUG 5: JOB PROGRESSION WITHOUT PAYMENT ────
  // BUSINESS RULE CORRECTION. A job may progress past "Deposit Received" even
  // when no deposit has been received (clients pay upfront, during production,
  // on completion, or after). Setting this to true records that a user
  // explicitly chose "Continue without payment" for this job. It is a lifecycle
  // decision ONLY: it creates no payment, changes no value/total, never marks
  // an invoice paid, and deliberately does NOT touch invoice_status — which
  // keeps reporting the true payment position ('pending' while nothing has been
  // received). Deposit_waived_at/_by are stamped by the service, not the
  // caller, so the record of WHEN and BY WHOM cannot be back-dated by a client.
  depositWaived?: boolean;
  // Set by api.ts from the AUTHENTICATED session, never from the request body —
  // attribution for a financial-control override must not be client-supplied.
  depositWaivedBy?: string | null;
}
/* ═══════════════════════════════════════════════════════════════════════════
   JOB → LINKED INVOICE SYNCHRONISATION + CANONICAL DISCOUNT WRITE-THROUGH
   (2026-09-07 — DISCOUNT CONSISTENCY)

   WHY THIS EXISTS. updateQuoteWithJobSync has cascaded quote → job → invoice
   since 2026-08-27 (see syncLinkedInvoiceFromQuoteTx). updateJob never had the
   equivalent: it wrote rel_jobs.discount_pct and stopped. So a discount changed
   from the Edit Invoice screen — whose own field is labelled "Discount (any
   stage)" — left the source quote on the OLD percentage and left the issued
   invoice still carrying its old `Discount (x%)` adjustment line and its old
   total. One transaction, three documents, three different discounts.

   THE CANONICAL DISCOUNT. A discount belongs to the TRANSACTION, not to any one
   document. The head of the chain holds it — the quote where there is one,
   otherwise the job — and every other representation derives from it:

     * rel_quotes.discount_pct  — canonical for a quote-headed chain
     * rel_jobs.discount_pct    — canonical for a job-only chain; a
                                  SYNCHRONISED PROJECTION otherwise (every read
                                  path, the Job Card and the job's own value
                                  need it, so it stays — it just stops being an
                                  independent fact)
     * the invoice              — owns NO discount field at all, by design. Its
                                  `Discount (x%)` line is always regenerated
                                  from the canonical holder by the same shared
                                  writers that created it.

   Percentage is authoritative; the money is always derived as
   subtotal x pct/100 by writeInvoiceAdjustmentLinesTx / computeQuoteTotals, so
   the two can never contradict each other.

   NO NEW ARITHMETIC. Both helpers below rebuild through the DEPLOYED writers
   (writeInvoiceLinesFromJobTx → writeInvoiceLinesFromSourceTx +
   writeInvoiceAdjustmentLinesTx, and computeQuoteTotals). Creation and
   synchronisation therefore cannot compute a discount differently, which is the
   defect class this area keeps producing.

   WHY THE INVOICE IS REBUILT FROM THE JOB, NOT THE QUOTE. BLOCKER 2
   (2026-08-24) made job line items production-owned after conversion, so a
   job's lines may legitimately have moved on from its quote's. Rebuilding this
   invoice from the quote would silently replace what is actually being billed.
   The job is what the invoice was raised for, so the job is what it is rebuilt
   from — and assertJobInvoiceMatchesValueTx then holds it to the job's own
   `value`, exactly as createInvoiceForJob does.

   WHAT IS NEVER TOUCHED. The invoice's identity as an accounting document: id,
   invoice_number, issue_date, due_date, job/quote linkage, created_at. And
   every rel_payments row — amount, date, method, reference, id — is left
   completely alone. A discount change is not a payment event: the payment is a
   historical fact, and only the OUTSTANDING BALANCE moves, which it does
   automatically because recomputeOwnerPaymentStatus re-derives status from the
   chain total against the new invoice total.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Writes the canonical discount (and setup fee, when the same save changed it)
 *  through to the chain's head quote and recomputes that quote's stored totals
 *  from its OWN lines. Returns the quote's new row_version, or null when there
 *  is no quote to write through to.
 *
 *  The quote's LINE ITEMS are deliberately never touched here — only the
 *  document-level discount/setup fee the transaction shares. */
async function syncQuoteDiscountFromJobTx(
  client: PoolClient,
  quoteId: number,
  discountPct: number | undefined,
  setupFee: number | undefined
): Promise<{ quoteRowVersion: number; discountPct: number; setupFee: number; total: number } | null> {
  const qRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1 FOR UPDATE', [quoteId]);
  if (qRes.rowCount === 0) return null;
  const quote = qRes.rows[0];

  const nextDiscount = discountPct !== undefined ? Number(discountPct) || 0 : Number(quote.discount_pct) || 0;
  const nextSetupFee = setupFee !== undefined ? Number(setupFee) || 0 : Number(quote.setup_fee) || 0;

  const linesRes = await client.query(
    'SELECT COALESCE(SUM(subtotal), 0) AS subtotal FROM rel_quote_line_items WHERE quote_id = $1',
    [quoteId]
  );
  const subtotal = Number(linesRes.rows[0].subtotal) || 0;
  const totals = computeQuoteTotals(subtotal, nextDiscount, nextSetupFee);

  // An identical write costs no row_version — an editor open on this quote must
  // not be handed a spurious 409 because someone re-saved the same discount.
  const unchanged =
    Number(quote.discount_pct) === nextDiscount &&
    Number(quote.setup_fee) === nextSetupFee &&
    Number(quote.total) === Number(totals.total);
  if (unchanged) return { quoteRowVersion: Number(quote.row_version), discountPct: nextDiscount, setupFee: nextSetupFee, total: Number(quote.total) };

  const upd = await client.query(
    `UPDATE rel_quotes
        SET discount_pct = $1, setup_fee = $2, subtotal = $3, vat_amount = $4, total = $5,
            row_version = row_version + 1, updated_at = NOW()
      WHERE id = $6 RETURNING row_version`,
    [nextDiscount, nextSetupFee, totals.subtotal, totals.vat, totals.total, quoteId]
  );
  return { quoteRowVersion: Number(upd.rows[0].row_version), discountPct: nextDiscount, setupFee: nextSetupFee, total: Number(totals.total) };
}

/** Rebuilds the commercial content of every active invoice linked to this job,
 *  from the job as it stands AFTER this save, through the deployed writers.
 *  Runs inside the caller's transaction — never opens one of its own — so the
 *  job, the quote and the invoice commit together or not at all. */
async function syncLinkedInvoicesFromJobTx(
  client: PoolClient,
  jobId: number,
  invoiceIds: number[]
): Promise<Array<{ invoiceId: number; invoiceNumber: string; invoiceRowVersion: number; synced: boolean; reason: string }>> {
  const out: Array<{ invoiceId: number; invoiceNumber: string; invoiceRowVersion: number; synced: boolean; reason: string }> = [];
  if (invoiceIds.length === 0) return out;

  const jobRes = await client.query('SELECT * FROM rel_jobs WHERE id = $1', [jobId]);
  if (jobRes.rowCount === 0) return out;
  const job = jobRes.rows[0];

  // HISTORICAL PIECES PROTECTION, identical to every creation path. A line whose
  // piece count cannot be known must never be re-billed on a guess: the invoice
  // is left exactly as it is and the anomaly is reported, rather than the job
  // save failing over a historical data condition it did not create.
  const resolution = await resolveDocument013ForInvoicing(client, 'job', jobId);
  if (resolution.blocked.length > 0) {
    console.warn(`[invoice-sync] job ${jobId} has ${resolution.blocked.length} line(s) whose historical piece count is unresolved — its invoice(s) left untouched.`);
    for (const invoiceId of invoiceIds) {
      out.push({ invoiceId, invoiceNumber: '', invoiceRowVersion: 0, synced: false, reason: 'unresolved-history' });
    }
    return out;
  }
  const piecesMap = effectivePiecesByLineId(resolution);
  const jobLinesRes = await client.query('SELECT * FROM rel_job_line_items WHERE job_id = $1 ORDER BY line_index', [jobId]);

  const snapshot = (rs: any[]) => JSON.stringify(rs.map((r) => [
    Number(r.line_index), r.description == null ? null : r.description, String(r.qty), String(r.unit_amount),
    r.account_code == null ? null : r.account_code, r.tax_type == null ? null : r.tax_type,
    JSON.stringify(r.legacy_data == null ? {} : r.legacy_data),
  ]));

  for (const invoiceId of invoiceIds) {
    const invRes = await client.query(
      'SELECT id, invoice_number, company_code, row_version FROM rel_invoices WHERE id = $1 FOR UPDATE',
      [invoiceId]
    );
    if (invRes.rowCount === 0) continue;
    const inv = invRes.rows[0];
    // COMPANY ISOLATION — never cross it, even though resolveTransactionChainTx
    // has already filtered: this write is the one that would do the damage.
    if (String(inv.company_code) !== String(job.company_code)) {
      console.warn(`[invoice-sync] invoice ${inv.invoice_number} is company ${inv.company_code} but job ${jobId} is company ${job.company_code} — synchronisation aborted.`);
      out.push({ invoiceId, invoiceNumber: String(inv.invoice_number), invoiceRowVersion: Number(inv.row_version), synced: false, reason: 'company-mismatch' });
      continue;
    }

    const beforeRes = await client.query(
      `SELECT line_index, description, qty, unit_amount, account_code, tax_type, legacy_data
         FROM rel_invoice_line_items WHERE invoice_id = $1 ORDER BY line_index`,
      [invoiceId]
    );
    const before = snapshot(beforeRes.rows);

    // Full replace — how a line ADDITION, DELETION and REORDER are all handled
    // with no chance of a duplicate or an orphan, exactly as
    // syncLinkedInvoiceFromQuoteTx and replaceInvoiceLinesTx already work. The
    // adjustment lines are re-derived by the same writer, so a discount change
    // (including one falling to zero, which removes its line entirely) lands
    // correctly.
    await client.query('DELETE FROM rel_invoice_line_items WHERE invoice_id = $1', [invoiceId]);
    await writeInvoiceLinesFromJobTx(client, invoiceId, jobLinesRes.rows, job, piecesMap);

    // The same guard creation uses: an invoice that does not add up to the job
    // it bills is never left in place. This throws, and because we are inside
    // the caller's transaction the job and quote changes roll back with it — no
    // half-updated chain.
    await assertJobInvoiceMatchesValueTx(client, invoiceId, job, jobLinesRes.rowCount || 0, piecesMap);

    const afterRes = await client.query(
      `SELECT line_index, description, qty, unit_amount, account_code, tax_type, legacy_data
         FROM rel_invoice_line_items WHERE invoice_id = $1 ORDER BY line_index`,
      [invoiceId]
    );
    if (snapshot(afterRes.rows) === before) {
      out.push({ invoiceId, invoiceNumber: String(inv.invoice_number), invoiceRowVersion: Number(inv.row_version), synced: false, reason: 'unchanged' });
      continue;
    }
    const bumped = await client.query(
      'UPDATE rel_invoices SET row_version = row_version + 1, updated_at = NOW() WHERE id = $1 RETURNING row_version',
      [invoiceId]
    );
    out.push({ invoiceId, invoiceNumber: String(inv.invoice_number), invoiceRowVersion: Number(bumped.rows[0].row_version), synced: true, reason: 'synced' });
  }
  return out;
}

export interface JobUpdateResult {
  rowVersion: number;
  /** Present when this save wrote the canonical discount through to the chain's
   *  head quote — so the caller can refresh that quote's expected version
   *  instead of discovering it went stale on its next save. */
  quoteId?: number;
  quoteRowVersion?: number;
  /** Every linked invoice this save rebuilt, with its new version. */
  invoices?: Array<{ invoiceId: number; invoiceNumber: string; invoiceRowVersion: number; synced: boolean; reason: string }>;
}
export async function updateJob(id: number, expectedVersion: number, patch: Partial<JobPatchInput>): Promise<JobUpdateResult> {
  // 2026-08-24 — job lines carry the same dimensions/pieces columns quote
  // lines do (migration 013), so they need the same before-any-SQL validation:
  // an out-of-range piece count or price must reach the user as a sentence,
  // never as a raw NUMERIC overflow surfacing as "Internal error".
  validateLines(patch.lines as any[] | undefined, 'Job');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── LOCK ORDER (2026-09-07) ───────────────────────────────────────────
    // updateQuoteWithJobSync locks rel_quotes and THEN rel_jobs. When this save
    // will cascade onto the chain's head quote (see the discount cascade below)
    // it touches the same two rows, so it must take them in the SAME order or a
    // concurrent quote edit and job edit on one transaction can deadlock. The
    // lock is taken here, before the job's, and syncQuoteDiscountFromJobTx's own
    // FOR UPDATE on the same row is then a no-op re-lock.
    //
    // `quote_id` is read WITHOUT a lock to decide which row to lock — it is
    // effectively immutable once a quote has been converted (only
    // convertQuoteToJob and deleteJob ever set or clear it), and the worst case
    // if it did change under us is that we locked one row we did not need.
    if (patch.discountPct !== undefined || patch.setupFee !== undefined) {
      const link = await client.query('SELECT quote_id FROM rel_jobs WHERE id = $1', [id]);
      const linkedQuoteId = link.rowCount && link.rows[0].quote_id != null ? Number(link.rows[0].quote_id) : null;
      if (linkedQuoteId !== null) {
        await client.query('SELECT id FROM rel_quotes WHERE id = $1 FOR UPDATE', [linkedQuoteId]);
      }
    }

    const curRes = await client.query('SELECT row_version FROM rel_jobs WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`job ${id} not found`);
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_jobs', id);

    const colMap: Record<string, string> = {
      customerNameRaw: 'customer_name_raw', contactPerson: 'contact_person', email: 'email',
      phone: 'phone', address: 'address', vatNumber: 'vat_number', description: 'description',
      status: 'status', stage: 'stage', setupFee: 'setup_fee', discountPct: 'discount_pct',
      salesperson: 'salesperson', preparedBy: 'prepared_by', poRef: 'po_ref',
      reference: 'reference', notes: 'notes', value: 'value',
      // 010_job_writeoff_duedate.sql (2026-08-23 save-authority audit)
      writeOff: 'write_off', dueDate: 'due_date',
    };
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }
    if (patch.breakdown !== undefined) {
      vals.push(JSON.stringify(patch.breakdown)); sets.push(`breakdown = $${vals.length}::jsonb`);
    }
    // migration 012 — BUG 5. Kept out of colMap on purpose: the flag and its
    // audit stamps must move together, and the stamps are server-generated.
    if (patch.depositWaived !== undefined) {
      const waived = patch.depositWaived === true;
      vals.push(waived); sets.push(`deposit_waived = $${vals.length}`);
      if (waived) {
        // COALESCE so re-saving an already-waived job keeps the ORIGINAL
        // decision time rather than sliding it forward on every later edit.
        sets.push(`deposit_waived_at = COALESCE(deposit_waived_at, NOW())`);
        vals.push(patch.depositWaivedBy ?? null);
        sets.push(`deposit_waived_by = COALESCE(deposit_waived_by, $${vals.length})`);
      } else {
        // Clearing the override clears its audit stamps too — leaving a
        // "waived by X at T" on a job that is no longer waived would be a
        // false record.
        sets.push(`deposit_waived_at = NULL`);
        sets.push(`deposit_waived_by = NULL`);
      }
    }
    // A lines-only save (JobDetail's saveLines(), no scalar column touched)
    // must STILL bump row_version — otherwise a caller has no way to detect
    // via optimistic concurrency that the job actually changed. Tracked
    // separately from `sets` because line items live in a different table.
    const linesChanged = Array.isArray(patch.lines);
    if (linesChanged) {
      await replaceJobLinesTx(client, id, patch.lines!);
    }

    if (sets.length === 0 && !linesChanged) {
      await client.query('COMMIT');
      return { rowVersion: curRes.rows[0].row_version };
    }
    vals.push(id); const idIdx = vals.length;
    const setClause = sets.length ? sets.join(', ') + ', ' : '';
    const res = await client.query(
      `UPDATE rel_jobs SET ${setClause}row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );

    // ── CANONICAL DISCOUNT CASCADE (2026-09-07) ─────────────────────────────
    // See syncQuoteDiscountFromJobTx / syncLinkedInvoicesFromJobTx above for the
    // full rationale.
    //
    // THE GATE IS DELIBERATELY NARROW: the DISCOUNT (or the setup fee, which is
    // the same document-level adjustment in the other direction). Nothing else.
    // This pass is scoped to discounts and payments, and widening the gate to
    // `lines` or `value` would change behaviour well outside it — JobDetail's
    // saveLines() sends `{lines}` alone and never restates the job's `value`, so
    // rebuilding its invoice there would hold the new lines against the OLD
    // declared value and assertJobInvoiceMatchesValueTx would refuse a line save
    // that works correctly today. A job's lines drifting from its already-issued
    // invoice is a real and separate issue; it is DOCUMENTED, not fixed here.
    //
    // The Edit Invoice form — the one screen that actually captures a job-stage
    // discount — always sends discountPct alongside the recomputed `value` and
    // `lines` in the same save, so when the discount does change the invoice is
    // rebuilt from lines and a value that already agree with each other.
    //
    // Runs on THIS client, inside THIS transaction, AFTER the job row is
    // written, so the quote and the invoice are rebuilt from the post-save job
    // and the whole chain commits or rolls back together. "Job saved but the
    // invoice still shows the old discount" can no longer happen.
    const commercialContentTouched =
      patch.discountPct !== undefined || patch.setupFee !== undefined;

    const result: JobUpdateResult = { rowVersion: res.rows[0].row_version };
    if (commercialContentTouched) {
      const chain = await resolveTransactionChainTx(client, 'job', id);
      // The DISCOUNT (and setup fee) is the transaction's, so it is written
      // through to the chain's head quote. The quote's LINE ITEMS are never
      // touched — a job's lines are production-owned after conversion, and the
      // quote remains the historical offer it always was.
      if (chain.quoteId !== null && (patch.discountPct !== undefined || patch.setupFee !== undefined)) {
        const q = await syncQuoteDiscountFromJobTx(client, chain.quoteId, patch.discountPct, patch.setupFee);
        if (q) { result.quoteId = chain.quoteId; result.quoteRowVersion = q.quoteRowVersion; }
      }
      if (chain.invoiceIds.length > 0) {
        result.invoices = await syncLinkedInvoicesFromJobTx(client, id, chain.invoiceIds);
      }
      // An invoice whose total moved must re-derive its paid/partial position
      // against the chain's payments. No payment row is read for anything but
      // its amount, and none is created, altered or deleted: a payment is a
      // historical financial event, only the OUTSTANDING balance moves.
      if (chain.invoiceIds.length > 0 || chain.jobId !== null) {
        await recomputeOwnerPaymentStatus(client, 'job', id);
      }
    }

    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// FINAL CUTOVER BLOCKER COMPLETION (2026-08-22): jobs had no relational
// delete at all — index.html's deleteJob() was unconditionally JSON-only,
// so once "jobs" cut over the delete button would silently fail to persist
// (the job reappears on reload). Mirrors the JSON path's behavior exactly:
// unlink any quote that was converted into this job (revert 'converted'
// back to 'approved', clear the FK, free the quote_conversions guard row so
// the quote could be converted again) and drop the job's own payment
// history (rel_payments.owner_id is deliberately NOT an FK — polymorphic —
// so it is never touched by ON DELETE CASCADE and must be cleared
// explicitly, matching the JSON path's own warning that deleting a job
// discards its payment history too). A job that already has an invoice or
// purchase order referencing it (rel_invoices.job_id / rel_purchase_orders.job_id,
// both real FKs, no cascade) is refused with a clear business-rule message —
// a deliberate tightening vs. the JSON path (which allowed this silently),
// consistent with how deleteSupplier/deleteInventoryItem already refuse
// deletes that would orphan a real FK elsewhere in this codebase.
export async function deleteJob(
  id: number,
  expectedVersion: number
): Promise<{ deleted: true; unlinkedQuotes: Array<{ id: number; rowVersion: number; status: string }> }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT row_version FROM rel_jobs WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`job ${id} not found`);
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_jobs', id);

    // POST-MIGRATION STABILIZATION (2026-08-24) — same stale-version class as
    // convertQuoteToJob above: unlinking bumps the QUOTE's row_version, but the
    // caller was never told, so the reverted quote became unsaveable (409
    // stale_record) until a full page reload. The affected quotes and their new
    // versions/statuses are now reported back so the frontend can keep its
    // `_relRowVersion` in step. Behavior of the unlink itself is unchanged.
    const unlinkedQuotes: Array<{ id: number; rowVersion: number; status: string }> = [];
    const linkedQuoteRes = await client.query(`SELECT id FROM rel_quotes WHERE converted_job_id = $1 FOR UPDATE`, [id]);
    for (const q of linkedQuoteRes.rows) {
      const upd = await client.query(
        `UPDATE rel_quotes SET converted_job_id = NULL, converted_job_source_id = NULL,
           status = CASE WHEN status = 'converted' THEN 'approved' ELSE status END,
           row_version = row_version + 1, updated_at = NOW()
         WHERE id = $1 RETURNING row_version, status`,
        [q.id]
      );
      unlinkedQuotes.push({ id: Number(q.id), rowVersion: upd.rows[0].row_version, status: upd.rows[0].status });
      await client.query(`DELETE FROM quote_conversions WHERE quote_id = $1`, [`rel:${q.id}`]);
    }

    // 2026-11-26 (customer credit): a job holding a credit entry, or a receipt
    // that funded credit, is not deleted (its payments would vanish with it).
    await assertOwnerDeletableTx(client, 'job', id, 'This job');
    await client.query(`DELETE FROM rel_payments WHERE owner_type = 'job' AND owner_id = $1`, [id]);

    try {
      await client.query('DELETE FROM rel_jobs WHERE id = $1', [id]);
    } catch (err: any) {
      if (err && err.code === '23503') {
        throw new BusinessRuleError('This job cannot be deleted — an invoice or purchase order is still linked to it. Remove those first.');
      }
      throw err;
    }

    await client.query('COMMIT');
    return { deleted: true, unlinkedQuotes };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── QUOTE EDIT WITH LINKED-JOB SYNC — Stage 3 Phase 3 ───────────────────────
// Reproduces index.html QuotesPage.handleSave's cascade EXACTLY: when a
// quote linked to a job (quote.converted_job_id) is edited, the job's
// display fields are unconditionally overwritten from the QUOTE's resulting
// (post-this-save) values — lines, discount, setupFee, value=(afterDisc*
// 1.15), client/contact/email/tel/address/vatNum, and notes (the ONE field
// with a job-side fallback: `q.notes||j.notes||''`). status/convertedJobId
// are never touched by this function (not in the patchable field list) —
// only convertQuoteToJob/dedicated transitions own those, exactly matching
// the JSON stale-save guard's intent (a plain edit payload can never revert
// a conversion).
//
// ATOMICITY: one transaction — lock quote, lock linked job (optimistic
// version check on BOTH if the caller supplies expectedJobVersion), apply
// quote patch + lines, recompute quote totals, cascade onto the job, commit.
// A failure at any point rolls back both — "quote saved but job sync
// failed" can never happen.
/* ── LINKED INVOICE SYNCHRONISATION (2026-08-27) ───────────────────────────
   WHY THIS EXISTS. A Quote, its Job and its Invoice are three representations
   of ONE commercial transaction. Editing the quote already cascaded onto the
   linked job's header fields and its `value`; it reached the linked INVOICE
   nowhere at all. Nothing in this file looked an invoice up on a quote save,
   so an invoice raised before a quote edit kept describing the pre-edit sale
   indefinitely — wrong description, wrong piece count, and (once the quote's
   money changed) a total that no longer agreed with the job's own `value`.

   WHAT IS AND IS NOT SYNCHRONISED. Only the invoice's COMMERCIAL CONTENT — its
   line items and the discount / setup-fee adjustment lines — is rebuilt, from
   the quote, through THE SAME writers that created it (writeQuoteInvoiceLinesTx
   → writeInvoiceLinesFromSourceTx + writeInvoiceAdjustmentLinesTx). Creation
   and synchronisation therefore cannot compute a line differently, which is the
   defect class this whole area keeps producing. Everything that identifies the
   invoice as an accounting document is untouched: id, invoice_number,
   issue_date, due_date, quote_id/job_id linkage, created_at, and every
   rel_payments row (amount, date, method, reference, id). The only column
   written on rel_invoices itself is row_version/updated_at, and only when the
   rebuilt lines actually differ.

   DIRECTION. Quote save is the commercial source event. Nothing here syncs
   Invoice → Quote or Job → Quote; no such path exists in this codebase and none
   is introduced.

   JOB LINES ARE DELIBERATELY NOT INVOLVED. BLOCKER 2 (2026-08-24, see
   updateQuoteWithJobSync below) made job line items production-owned after
   conversion, and `resyncJobLines` is not exposed over HTTP. The invoice is
   therefore rebuilt from the QUOTE's lines — which is also what keeps it equal
   to the job's `value`, because that value is recomputed from the quote's own
   totals two dozen lines below. Sourcing the invoice from job lines instead
   would make the invoice disagree with the value the same transaction just
   wrote. */
export interface InvoiceSyncOutcome {
  /** True only when rel_invoice_line_items were actually rewritten. */
  synced: boolean;
  invoiceId: number | null;
  invoiceNumber: string | null;
  invoiceRowVersion: number | null;
  reason:
    | 'not-requested'        // the save carried no commercial content
    | 'no-linked-invoice'    // nothing to update
    | 'ambiguous'            // more than one active linked invoice — never guess
    | 'company-mismatch'     // company isolation — never cross it
    | 'unresolved-history'   // a piece count cannot be known; never bill a guess
    | 'unchanged'            // rebuilt identically — no row_version churn
    | 'synced';
  detail?: string;
}

/** Finds the ONE active invoice linked to this quote (directly, or through the
 *  quote's linked job) and rebuilds its commercial content from the quote.
 *  Runs inside the caller's transaction — never opens one of its own — so the
 *  quote, the job and the invoice commit together or not at all. */
async function syncLinkedInvoiceFromQuoteTx(
  client: PoolClient,
  quoteId: number,
  quoteAfterSave: any,
  linkedJobId: number | null,
  expectedInvoiceVersion?: number
): Promise<InvoiceSyncOutcome> {
  const none = (reason: InvoiceSyncOutcome['reason'], detail?: string): InvoiceSyncOutcome =>
    ({ synced: false, invoiceId: null, invoiceNumber: null, invoiceRowVersion: null, reason, detail });

  // LOOKUP SAFETY. Proven linkage columns only — never a number/string guess.
  // Void invoices are excluded exactly as every other reuse/relink lookup in
  // this file excludes them (createInvoiceFromQuoteTx's `reusable` query,
  // convertQuoteToJob's relink). A deliberately voided or superseded document
  // is never rewritten.
  const candRes = await client.query(
    `SELECT id, invoice_number, company_code, status, row_version
       FROM rel_invoices
      WHERE COALESCE(status, '') <> 'void'
        AND (quote_id = $1 OR ($2::bigint IS NOT NULL AND job_id = $2::bigint))
      ORDER BY id ASC
      FOR UPDATE`,
    [quoteId, linkedJobId]
  );
  const rows = candRes.rows || [];
  if (rows.length === 0) return none('no-linked-invoice');
  if (rows.length > 1) {
    // Never update an arbitrary invoice, and never create another as a
    // fallback. The quote/job save still commits; the anomaly is reported.
    const numbers = rows.map((r: any) => r.invoice_number).join(', ');
    console.warn(`[invoice-sync] quote ${quoteId} resolves to ${rows.length} active linked invoices (${numbers}) — synchronisation aborted, nothing was changed.`);
    return none('ambiguous', numbers);
  }

  const inv = rows[0];
  const invoiceId = Number(inv.id);
  const invoiceNumber = String(inv.invoice_number);
  if (String(inv.company_code) !== String(quoteAfterSave.company_code)) {
    console.warn(`[invoice-sync] invoice ${invoiceNumber} is company ${inv.company_code} but quote ${quoteId} is company ${quoteAfterSave.company_code} — synchronisation aborted.`);
    return none('company-mismatch', `${inv.company_code} vs ${quoteAfterSave.company_code}`);
  }
  // Optimistic concurrency, same shape as the quote and job checks around it:
  // asserted only when the caller supplied a version to assert.
  if (expectedInvoiceVersion !== undefined && Number(inv.row_version) !== Number(expectedInvoiceVersion)) {
    throw new ConcurrencyConflictError('rel_invoices', invoiceId);
  }

  // HISTORICAL PIECES PROTECTION, identical to the creation paths. A line whose
  // piece count cannot be known must not be re-billed on a guess; the invoice
  // is left exactly as it is and the anomaly reported, rather than the quote
  // save failing over a historical data condition it did not create.
  const resolution = await resolveDocument013ForInvoicing(client, 'quote', quoteId);
  if (resolution.blocked.length > 0) {
    console.warn(`[invoice-sync] quote ${quoteId} has ${resolution.blocked.length} line(s) whose historical piece count is unresolved — invoice ${invoiceNumber} left untouched.`);
    return none('unresolved-history', String(resolution.blocked.length));
  }
  const piecesMap = effectivePiecesByLineId(resolution);

  // What the invoice says now, so an identical rebuild costs no row_version.
  const beforeRes = await client.query(
    `SELECT line_index, description, qty, unit_amount, account_code, tax_type, legacy_data
       FROM rel_invoice_line_items WHERE invoice_id = $1 ORDER BY line_index`,
    [invoiceId]
  );
  const snapshot = (rs: any[]) => JSON.stringify(rs.map((r) => [
    Number(r.line_index), r.description ?? null, String(r.qty), String(r.unit_amount),
    r.account_code ?? null, r.tax_type ?? null, JSON.stringify(r.legacy_data ?? {}),
  ]));
  const before = snapshot(beforeRes.rows);

  // Full replace — which is how a line ADDITION, DELETION and REORDER are all
  // handled, with no chance of a duplicate or an orphan, exactly as
  // replaceQuoteLinesTx/replaceInvoiceLinesTx already work. The adjustment
  // lines are re-derived by the same writer, so a setup-fee or discount change
  // (including one falling to zero, which removes its line) lands correctly.
  const quoteLinesRes = await client.query(
    'SELECT * FROM rel_quote_line_items WHERE quote_id = $1 ORDER BY line_index', [quoteId]
  );
  await client.query('DELETE FROM rel_invoice_line_items WHERE invoice_id = $1', [invoiceId]);
  await writeQuoteInvoiceLinesTx(client, invoiceId, quoteLinesRes.rows, quoteAfterSave, piecesMap);

  // The same guard creation uses: an invoice that does not add up to its source
  // is never left in place. This throws, and because we are inside the caller's
  // transaction the quote and job changes roll back with it — no half-updated
  // chain (STEP 16).
  await assertInvoiceMatchesSourceTx(
    client, invoiceId, `quote ${quoteAfterSave.quote_number}`, 'total', Number(quoteAfterSave.total) || 0
  );

  const afterRes = await client.query(
    `SELECT line_index, description, qty, unit_amount, account_code, tax_type, legacy_data
       FROM rel_invoice_line_items WHERE invoice_id = $1 ORDER BY line_index`,
    [invoiceId]
  );
  if (snapshot(afterRes.rows) === before) {
    return { synced: false, invoiceId, invoiceNumber, invoiceRowVersion: Number(inv.row_version), reason: 'unchanged' };
  }

  const bumped = await client.query(
    `UPDATE rel_invoices SET row_version = row_version + 1, updated_at = NOW() WHERE id = $1 RETURNING row_version`,
    [invoiceId]
  );

  // The invoice's value may have moved, so its payment status is re-derived by
  // the DEPLOYED rule — cent-precise, per-owner. No payment row is read for
  // anything but its amount, and none is created, altered or deleted: an
  // invoice that grows past its payment becomes 'partial' with a real balance,
  // and one that shrinks to at or below it becomes 'paid'.
  await recomputeOwnerPaymentStatus(client, 'invoice', invoiceId);

  return { synced: true, invoiceId, invoiceNumber, invoiceRowVersion: Number(bumped.rows[0].row_version), reason: 'synced' };
}

export interface QuoteJobSyncResult {
  quoteRowVersion: number;
  jobId: number | null;
  jobRowVersion: number | null;
  invoice: InvoiceSyncOutcome;
}
export async function updateQuoteWithJobSync(
  quoteId: number,
  expectedQuoteVersion: number,
  patch: Partial<QuotePatchInput>,
  opts: { expectedJobVersion?: number; resyncJobLines?: boolean; expectedInvoiceVersion?: number } = {}
): Promise<QuoteJobSyncResult> {
  validateQuoteHeader(patch, 'Quote');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const quoteRes = await client.query('SELECT * FROM rel_quotes WHERE id = $1 FOR UPDATE', [quoteId]);
    if (quoteRes.rowCount === 0) throw new BusinessRuleError(`quote ${quoteId} not found`);
    const quote = quoteRes.rows[0];
    if (quote.row_version !== expectedQuoteVersion) throw new ConcurrencyConflictError('rel_quotes', quoteId);

    // status/convertedJobId deliberately NOT in this colMap — see header.
    const colMap: Record<string, string> = {
      customerNameRaw: 'customer_name_raw', contactPerson: 'contact_person', email: 'email',
      phone: 'phone', address: 'address', vatNumber: 'vat_number',
      notes: 'notes', terms: 'terms', salesperson: 'salesperson', preparedBy: 'prepared_by',
      poRef: 'po_ref', reference: 'reference', setupFee: 'setup_fee', discountPct: 'discount_pct',
      // migration 012 (2026-08-24) — see updateQuote's identical entry.
      quoteDate: 'quote_date', validUntil: 'valid_until',
      // migration 015 (2026-09-21) — see updateQuote's identical entry.
      // Purely a quote payment term: it is NOT added to the job cascade
      // below, so job.value, the job's own fields and the linked invoice are
      // untouched by a deposit-percentage change.
      depositPct: 'deposit_pct',
    };
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }

    let subtotal = Number(quote.subtotal);
    let finalLines: LineItemPatch[] | null = null;
    if (Array.isArray(patch.lines)) {
      subtotal = await replaceQuoteLinesTx(client, quoteId, patch.lines);
      finalLines = patch.lines;
    }
    const discountPct = patch.discountPct !== undefined ? Number(patch.discountPct) : Number(quote.discount_pct);
    const setupFee = patch.setupFee !== undefined ? Number(patch.setupFee) : Number(quote.setup_fee);
    const totals = computeQuoteTotals(subtotal, discountPct, setupFee);
    vals.push(totals.subtotal); sets.push(`subtotal = $${vals.length}`);
    vals.push(totals.vat); sets.push(`vat_amount = $${vals.length}`);
    vals.push(totals.total); sets.push(`total = $${vals.length}`);

    vals.push(quoteId); const idIdx = vals.length;
    const quoteUpdateRes = await client.query(
      `UPDATE rel_quotes SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );
    const quoteRowVersion = quoteUpdateRes.rows[0].row_version;

    let jobId: number | null = null;
    let jobRowVersion: number | null = null;
    if (quote.converted_job_id) {
      const linkedJobId: number = Number(quote.converted_job_id);
      jobId = linkedJobId;
      const jobRes = await client.query('SELECT * FROM rel_jobs WHERE id = $1 FOR UPDATE', [linkedJobId]);
      if (jobRes.rowCount === 0) {
        throw new BusinessRuleError(`quote ${quoteId} links to job ${linkedJobId} which no longer exists — refusing to proceed with a half-synced state`);
      }
      const job = jobRes.rows[0];
      if (opts.expectedJobVersion !== undefined && job.row_version !== opts.expectedJobVersion) {
        throw new ConcurrencyConflictError('rel_jobs', linkedJobId);
      }

      // ── BLOCKER 2 (2026-08-24) — a quote edit must NOT rewrite the job's
      // own line items. Quote lines INITIALISE the job at conversion; after
      // that, production owns them: the Job page has its own line editor
      // writing this same table. This cascade used to fire whenever the patch
      // carried `lines` — and the shipped edit patch ALWAYS carries lines
      // (index.html ~8996 is unconditional), so changing a phone number on the
      // quote silently deleted every production line added since conversion.
      // Reproduced before this fix: 3 job lines -> 1.
      //
      // The cascade is now an EXPLICIT action only. Nothing infers a resync
      // from the mere fact that a quote was saved. `opts.resyncJobLines` is the
      // one way to ask for it, and the job's row_version is still asserted
      // exactly as before, so an explicit resync remains concurrency-safe.
      if (finalLines && opts.resyncJobLines === true) {
        await replaceJobLinesTx(client, linkedJobId, finalLines);
      }

      // Resulting (post-this-save) quote field values — whether from THIS
      // patch or preserved unchanged — mirrors `q.contact||''` etc. in the
      // real cascade, where `q` is the full merged quote object, not just
      // the fields touched in this one save.
      const resultClient = patch.customerNameRaw !== undefined ? patch.customerNameRaw : quote.customer_name_raw;
      const resultContact = (patch.contactPerson !== undefined ? patch.contactPerson : quote.contact_person) || '';
      const resultEmail = (patch.email !== undefined ? patch.email : quote.email) || '';
      const resultPhone = (patch.phone !== undefined ? patch.phone : quote.phone) || '';
      const resultAddress = (patch.address !== undefined ? patch.address : quote.address) || '';
      const resultVat = (patch.vatNumber !== undefined ? patch.vatNumber : quote.vat_number) || '';

      // ── POST-MIGRATION STABILIZATION (2026-08-24) — BUG 4 ROOT CAUSE ───────
      // "Notes deleted at the top of the Job page come back after refresh."
      //
      // The old expression was
      //     (patch.notes !== undefined ? patch.notes : quote.notes) || job.notes || ''
      // and it was written UNCONDITIONALLY into rel_jobs.notes on every quote
      // save. Two separate defects lived in that one line:
      //
      //   (a) The `|| job.notes` fallback made notes a one-way ratchet. Once a
      //       job had a note, clearing the QUOTE's note could never clear the
      //       job's — the job's own previous text was substituted straight back
      //       in. Notes could only ever be added, never removed.
      //   (b) Because it ran on EVERY quote save, editing something completely
      //       unrelated (a line item, the discount, the reference) re-pushed the
      //       quote's notes onto the job. That is the actual reported symptom:
      //       the user clears Special Notes on the Job page — which persists
      //       correctly, saveNotes() sends notes:'' and updateJob writes '' —
      //       then anyone touches the source quote for any reason, and the old
      //       text is written back over the cleared field. On the next refresh
      //       the "deleted" note is there again, with no save of its own to
      //       explain it.
      //
      // Corrected rule: the job's notes are part of the cascade ONLY when the
      // quote's notes actually CHANGED in this save. An unchanged quote note
      // never touches the job (so a job-side clear stays cleared), and a quote
      // note cleared to '' now propagates as '' (so a quote-side clear works
      // too). Nothing else about the cascade changes — the display fields below
      // are still overwritten from the quote exactly as before, because those
      // ARE quote-owned; `notes` is the one field the Job legitimately owns its
      // own copy of, which is why it was the only one with a job-side fallback
      // in the first place.
      const quoteNotesBefore = quote.notes == null ? '' : String(quote.notes);
      const quoteNotesAfter = patch.notes !== undefined
        ? (patch.notes == null ? '' : String(patch.notes))
        : quoteNotesBefore;
      const quoteNotesChanged = quoteNotesAfter !== quoteNotesBefore;
      const jobNotesCurrent = job.notes == null ? '' : String(job.notes);
      const resultNotes = quoteNotesChanged ? quoteNotesAfter : jobNotesCurrent;

      /* 2026-09-22 (ONE-CENT RECONCILIATION): the job's value is the CANONICAL
         total of the document it issues — the same integer-cents figure
         computeQuoteTotals just wrote to rel_quotes.total and the same one
         index.html's quote→job cascade writes — not the raw float
         `afterDisc * 1.15`, which disagreed with the printed
         `afterDisc + afterDisc*0.15` by a cent on 1.56% of values.
         assertConvertedJobValueConsistencyTx and SOURCE_TOTAL_TOLERANCE are
         untouched and still guard this write. */
      const jobValue = totals.total;

      // BUG 2 (same root cause as convertQuoteToJob): the cascade kept the
      // job's client/contact/email/tel/address/VAT in step with the quote but
      // never propagated salesperson / preparedBy / poRef / reference, so a
      // quote edit that changed those left the job showing the old values (or,
      // for a job converted before this pass, no value at all). Added here so
      // the conversion-time copy and the edit-time cascade agree on exactly the
      // same field set — one contract, one place.
      const resultSalesperson = (patch.salesperson !== undefined ? patch.salesperson : quote.salesperson) ?? null;
      const resultPreparedBy = (patch.preparedBy !== undefined ? patch.preparedBy : quote.prepared_by) ?? null;
      const resultPoRef = (patch.poRef !== undefined ? patch.poRef : quote.po_ref) ?? null;
      const resultReference = (patch.reference !== undefined ? patch.reference : quote.reference) ?? null;

      // ── CONVERTED-JOB FINANCIAL CONSISTENCY GUARD (2026-09-21) ──────────
      // Deliberately HERE: after the optional explicit resyncJobLines above (so
      // a resync that makes the job reconcile is never refused) and BEFORE the
      // UPDATE below (so a refusal never writes rel_jobs at all, and never
      // reaches syncLinkedInvoiceFromQuoteTx further down). Both rows are
      // already held FOR UPDATE and the throw lands in this function's own
      // catch → ROLLBACK, so the quote row, the quote lines, the job row, the
      // job lines and any linked-invoice rebuild all roll back together.
      //
      // `jobValue` is passed as computed immediately above and is NOT
      // recomputed here — the guard judges exactly the figure this UPDATE will
      // write. See the function's own note on why that matters to the cent.
      await assertConvertedJobValueConsistencyTx(
        client, linkedJobId, job, String(quote.quote_number ?? ''),
        jobValue, discountPct || 0, setupFee || 0
      );

      const jobUpdateRes = await client.query(
        `UPDATE rel_jobs SET
           discount_pct = $1, setup_fee = $2, value = $3,
           customer_name_raw = $4, contact_person = $5, email = $6, phone = $7, address = $8, vat_number = $9,
           notes = $10,
           salesperson = $12, prepared_by = $13, po_ref = $14, reference = $15,
           row_version = row_version + 1, updated_at = NOW()
         WHERE id = $11
         RETURNING row_version`,
        [discountPct || 0, setupFee || 0, jobValue, resultClient, resultContact, resultEmail, resultPhone, resultAddress, resultVat, resultNotes, jobId,
         resultSalesperson, resultPreparedBy, resultPoRef, resultReference]
      );
      jobRowVersion = jobUpdateRes.rows[0].row_version;
    }

    // ── LINKED INVOICE (2026-08-27) — see syncLinkedInvoiceFromQuoteTx above.
    // Attempted only when this save could actually have changed the commercial
    // content: the line items, the setup fee or the discount. A header-only
    // edit (phone number, salesperson, validity date) never touches an issued
    // invoice's lines. Runs on THIS client, inside THIS transaction, after the
    // quote and job are already written, so the invoice is rebuilt from the
    // post-save quote and the whole chain commits or rolls back together.
    const commercialContentTouched =
      patch.lines !== undefined || patch.setupFee !== undefined || patch.discountPct !== undefined;
    let invoice: InvoiceSyncOutcome = {
      synced: false, invoiceId: null, invoiceNumber: null, invoiceRowVersion: null, reason: 'not-requested',
    };
    if (commercialContentTouched) {
      invoice = await syncLinkedInvoiceFromQuoteTx(
        client,
        quoteId,
        // The quote AS SAVED — the totals just recomputed above, not the row
        // read at the top of the transaction.
        {
          company_code: quote.company_code,
          quote_number: quote.quote_number,
          setup_fee: setupFee,
          discount_pct: discountPct,
          total: totals.total,
        },
        jobId,
        opts.expectedInvoiceVersion
      );
    }

    await client.query('COMMIT');
    return { quoteRowVersion, jobId, jobRowVersion, invoice };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── CREDIT NOTES — Stage 3 Phase 6 ──────────────────────────────────────────
// Numbering via the atomic 'creditNote' doc type (documentNumbers.ts) —
// never a frontend max()+1 scan. FIFO/LIFO application semantics live in
// recordPayment/deletePayment above (there is no separate "apply" table —
// used_amount on this one row IS the application state, exactly like JSON).
export interface CreditNoteInput {
  // 2026-08-23 (credit note company-isolation repair): companyCode is
  // REQUIRED, matching createManualInvoice's own companyCode requirement
  // — see the API route's validation, which mirrors that same convention
  // rather than inventing a stricter (or looser) rule for this one
  // section. Persisted into rel_credit_notes.company_code (migration 011)
  // and read back as a real number via read.ts's coNum(), exactly like
  // quotes/jobs/accInvoices/purchaseOrders. Never re-derivable from
  // legacy_data on a brand-new note (there is none yet), so it must be
  // supplied here, not defaulted.
  companyCode: string;
  type: 'customer' | 'supplier';
  contactName: string;
  /** 021: stable link to the platform_state customer. */
  customerRef?: string | null;
  date?: string | null;
  amount: number;
  reason?: string | null;
  appliedTo?: string | null;
  notes?: string | null;
  status?: string | null;
}
export async function createCreditNote(input: CreditNoteInput): Promise<{ id: number; creditNumber: string; rowVersion: number }> {
  // 2026-11-26 (customer credit): a credit note is a positive amount of whole cents.
  input = { ...input, amount: sgrRands(parseMoneyCents(input.amount, 'Credit note amount')) };
  if (!input.companyCode || !String(input.companyCode).trim()) throw new BusinessRuleError('Choose the company this credit note belongs to.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 2026-11-26 (customer credit): every NEW customer credit note is created
    // linked to exactly one existing customer record — its owner is fixed by
    // that link, never by its name. (Supplier notes are not customer credit.)
    if (input.type === 'customer') {
      const ref = normalizeCustomerRef(input.customerRef);
      if (ref === null) throw new BusinessRuleError('Choose the customer this credit note is for — a customer credit note must be linked to a customer record.');
      const ident = resolveIdentity(await loadCustomerIndex(client), ref, input.contactName);
      if (ident.state !== 'matched') throw new BusinessRuleError(`The credit note cannot be created: ${ident.detail} Choose an existing customer.`);
      input = { ...input, customerRef: ref };
    }
    const creditNumber = await reserveDocumentNumberWithClient(client, 'ALL', 'creditNote' as any);
    const res = await client.query(
      `WITH new_id AS (SELECT nextval('rel_credit_notes_id_seq') AS id)
       INSERT INTO rel_credit_notes (id, source_id, credit_number, note_type, contact_name_raw, note_date, amount, used_amount, reason, applied_to, notes, status, company_code, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, 0, $6, $7, $8, $9, $10, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [creditNumber, input.type, input.contactName, input.date || null, input.amount, input.reason ?? null, input.appliedTo ?? null, input.notes ?? null, input.status ?? 'active', input.companyCode]
    );
    await setCustomerRefTx(client, 'rel_credit_notes', res.rows[0].id, input.customerRef);
    await client.query('COMMIT');
    return { id: res.rows[0].id, creditNumber, rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface CreditNotePatchInput {
  customerRef?: string | null;
  contactName?: string; date?: string | null; amount?: number; reason?: string | null;
  appliedTo?: string | null; notes?: string | null; status?: string | null;
}
export async function updateCreditNote(id: number, expectedVersion: number, patch: Partial<CreditNotePatchInput>, actor: Actor | null = null): Promise<{ rowVersion: number }> {
  // 2026-08-23 (credit note company-isolation repair): companyCode is
  // deliberately NOT in colMap and CreditNotePatchInput has no companyCode
  // field at all — company ownership is set once at creation and is
  // immutable thereafter, matching how no other section's update path
  // (updateQuote/updateJob/updateInvoice/updatePurchaseOrder) ever accepts
  // a companyCode patch either. Even if a caller's req.body included a
  // stray companyCode/company_code key, the colMap-driven SET list below
  // only ever includes keys present in colMap, so it is silently ignored,
  // never applied — a Holdings credit note can never be silently
  // reassigned to Original (or vice versa) through an edit.
  const colMap: Record<string, string> = {
    contactName: 'contact_name_raw', date: 'note_date', amount: 'amount', reason: 'reason',
    // 021: a credit note belongs to a customer, not to a transaction chain, so
    // its link is set directly (it is never moved by a chain reassignment).
    customerRef: 'customer_ref',
    appliedTo: 'applied_to', notes: 'notes', status: 'status',
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT * FROM rel_credit_notes WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`credit note ${id} not found`);
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_credit_notes', id);
    // 2026-11-26 (customer credit): a note that has funded or refunded credit
    // keeps its customer and cannot drop below what it has already provided.
    const cur = curRes.rows[0];
    const usedC = sgrToCents0(cur.used_amount) + sgrToCents0(cur.refunded_amount || 0);
    const activeAlloc = await client.query(`SELECT COUNT(*)::int AS n FROM rel_credit_allocations WHERE source_type = 'credit_note' AND source_credit_note_id = $1 AND status = 'active'`, [id]);
    const inUse = usedC > 0 || Number(activeAlloc.rows[0].n) > 0;
    // 2026-11-26: once a customer credit note is linked, the link can never be
    // removed; once it has EVER provided credit (any allocation or refund, even
    // reversed, or historical use) its owner is locked for good.
    const curLink = normalizeCustomerRef(cur.customer_ref);
    const toLink = patch.customerRef === undefined ? undefined : normalizeCustomerRef(patch.customerRef);
    let linkChange: { from: string | null; to: string; locked: boolean } | null = null;
    if (toLink !== undefined && toLink !== curLink && cur.note_type === 'customer') {
      if (toLink === null) throw new BusinessRuleError(`Credit note ${cur.credit_number} is linked to its customer; the link cannot be removed. Nothing was saved.`);
      const hist = await client.query(
        `SELECT (SELECT COUNT(*) FROM rel_credit_allocations WHERE source_type = 'credit_note' AND source_credit_note_id = $1)
              + (SELECT COUNT(*) FROM rel_credit_refunds WHERE source_type = 'credit_note' AND source_credit_note_id = $1) AS n`, [id]);
      const everUsed = usedC > 0 || Number(hist.rows[0].n) > 0;
      const idx = await loadCustomerIndex(client);
      const target = resolveIdentity(idx, toLink, null);
      if (target.state !== 'matched') throw new BusinessRuleError(`Customer ${toLink} cannot be linked: ${target.detail}`);
      if (everUsed && curLink !== null) throw new BusinessRuleError(`Credit note ${cur.credit_number} has already provided credit to its customer, so its customer cannot be changed — even after its uses are reversed.`);
      if (everUsed) {
        // An UNLINKED note with historical use may be linked only to the customer
        // its credit already went to; an unresolved one only by an explicit choice.
        const was = await creditNoteIdentity(cur, idx);
        if (was.state === 'matched' && was.ref !== toLink) throw new BusinessRuleError(`Credit note ${cur.credit_number} has already been used by ${was.name}, so it cannot be linked to another customer.`);
      }
      linkChange = { from: curLink ?? normalizeCustomerRef(cur.legacy_data?.customerId), to: toLink, locked: everUsed };
      patch = { ...patch, customerRef: toLink };
    } else if (toLink !== undefined) {
      patch = { ...patch, customerRef: undefined } as any; // unchanged — not rewritten
    }
    if (patch.amount !== undefined) {
      const newC = parseMoneyCents(patch.amount, 'Credit note amount');
      patch = { ...patch, amount: sgrRands(newC) };
      if (newC < usedC) throw new BusinessRuleError(`Credit note ${cur.credit_number} has already provided ${'R' + sgrRands(usedC).toFixed(2)} (used or refunded); its amount cannot be reduced below that. Reverse those uses first.`);
    }
    if (inUse) {
      if (patch.contactName !== undefined && String(patch.contactName).trim().toLowerCase() !== String(cur.contact_name_raw || '').trim().toLowerCase()
          && !(normalizeCustomerRef(cur.customer_ref) ?? normalizeCustomerRef(cur.legacy_data?.customerId)) && patch.customerRef === undefined) {
        throw new BusinessRuleError(`Credit note ${cur.credit_number} has already been used or refunded and is identified by its customer name, so the name cannot be changed. Link it to its customer first.`);
      }
    }
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push(normalizeColumnValue(col, (patch as any)[k])); sets.push(`${col} = $${vals.length}`); }
    }
    if (sets.length === 0) { await client.query('COMMIT'); return { rowVersion: curRes.rows[0].row_version }; }
    vals.push(id); const idIdx = vals.length;
    const res = await client.query(
      `UPDATE rel_credit_notes SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW() WHERE id = $${idIdx} RETURNING row_version`,
      vals
    );
    if (linkChange) {
      await client.query(
        `INSERT INTO customer_link_audit (actor, action, company_code, from_refs, to_ref, members, detail) VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::jsonb)`,
        [actor ? String(actor.email || actor.id || '') || null : null, linkChange.from === null ? 'link' : 'reassign', cur.company_code ?? null,
         JSON.stringify([linkChange.from]), linkChange.to, JSON.stringify([{ type: 'credit_note', id: Number(id), number: cur.credit_number }]),
         JSON.stringify({ source: 'credit-note-edit', ownershipLocked: linkChange.locked, contactName: cur.contact_name_raw ?? null })]);
    }
    await client.query('COMMIT');
    return { rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Physical delete, matching JSON's admin-only array-filter removal — with
// ONE deliberate additive safety check beyond JSON parity: refuses to delete
// a note with used_amount > 0. JSON never had a relational credit-note path
// at all (this is new code, not a "fix" to something already shipped), and
// a physical delete of a note still funding a live Credit payment would
// leave that payment's attribution unrecoverable with no relational link to
// reconstruct it from — flagged explicitly in the Stage 3 handoff as a
// deliberate, minimal divergence from bare JSON parity, not an invented
// business rule about HOW credit is applied.
export async function deleteCreditNote(id: number, expectedVersion: number): Promise<{ deleted: true }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query('SELECT row_version, used_amount, refunded_amount FROM rel_credit_notes WHERE id = $1 FOR UPDATE', [id]);
    if (curRes.rowCount === 0) throw new BusinessRuleError(`credit note ${id} not found`);
    if (curRes.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_credit_notes', id);
    // 2026-11-26 (022): a note with an ACTIVE allocation or a recorded refund
    // still stands behind money on another document — never deleted.
    const histRes = await client.query(`SELECT COUNT(*)::int AS n FROM rel_credit_allocations WHERE source_type = 'credit_note' AND source_credit_note_id = $1 AND status = 'active'`, [id]);
    if (Number(curRes.rows[0].refunded_amount || 0) > 0 || Number(histRes.rows[0].n) > 0) {
      throw new BusinessRuleError(`credit note ${id} has an active allocation or a recorded refund — reverse it first; the credit note cannot be deleted while it funds credit.`);
    }
    if (Number(curRes.rows[0].used_amount) > 0) {
      throw new BusinessRuleError(`credit note ${id} has ${curRes.rows[0].used_amount} already applied — refusing to delete a partially/fully-used credit note (see Stage 3 handoff)`);
    }
    await client.query('DELETE FROM rel_credit_notes WHERE id = $1', [id]);
    await client.query('COMMIT');
    return { deleted: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── PURCHASE ORDERS — Stage 3 Phase 7 ───────────────────────────────────────
// PO number reservation reuses the SAME atomic 'po' pool already used by the
// auto-PO path above. Line items are fixed at creation time — real
// PODetailModal never edits po.items[] after creation, only
// supplier/status/notes — so updatePurchaseOrder deliberately has no `items`
// param at all (there is nothing to wire; reproducing "no such feature"
// exactly, not adding one).
export interface POItemInput {
  sku?: string | null; name: string; unit?: string | null;
  qtyNeeded: number; qtyOrdered: number; unitCost?: number; inventoryItemId?: number | null;
}
export interface CreatePOInput {
  companyCode?: string | null; supplierId?: number | null;
  jobId?: number | null; jobNumberRaw?: string | null;
  quoteId?: number | null; quoteNumberRaw?: string | null;
  // 2026-08-21 PURCHASE ORDER MIGRATION POLICY CHANGE: orderDate is an
  // optional caller-supplied date (matches the existing PO UI's date
  // field, previously silently ignored here — always defaulted to
  // CURRENT_DATE regardless of what the modal captured). Falls back to
  // CURRENT_DATE when omitted, unchanged from before.
  orderDate?: string | null;
  notes?: string | null; items: POItemInput[];
}
export async function createPurchaseOrder(input: CreatePOInput): Promise<{ id: number; poNumber: string; rowVersion: number }> {
  // FINAL CUTOVER BLOCKER COMPLETION (2026-08-22): this function only ever
  // runs once purchaseOrders is relational-authoritative (it is reached
  // exclusively via POST /purchase-orders, gated by requireCutOver), so a
  // saved supplier is unconditionally required here — this was previously
  // enforced ONLY in index.html's createPurchaseOrderShared/CreateCustomPOModal,
  // meaning a direct API call could create a supplier-less PO. Enforcing it
  // here closes that gap without weakening the frontend's own check.
  if (input.supplierId == null) {
    throw new BusinessRuleError('A saved supplier is required to create a purchase order — create the supplier first, then create this PO.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const poNumber = await reserveDocumentNumberWithClient(client, 'ALL', 'po');
    const poRes = await client.query(
      `WITH new_id AS (SELECT nextval('rel_purchase_orders_id_seq') AS id)
       INSERT INTO rel_purchase_orders (id, source_id, po_number, company_code, supplier_id, job_id, job_number_raw, quote_id, quote_number_raw, order_date, status, notes, legacy_data)
       SELECT new_id.id, new_id.id::text, $1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, CURRENT_DATE), 'draft', $9, '{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [poNumber, input.companyCode ?? null, input.supplierId ?? null, input.jobId ?? null, input.jobNumberRaw ?? null, input.quoteId ?? null, input.quoteNumberRaw ?? null, input.orderDate ?? null, input.notes ?? null]
    );
    const poId = poRes.rows[0].id;
    for (let i = 0; i < input.items.length; i++) {
      const it = input.items[i];
      await client.query(
        `INSERT INTO rel_purchase_order_items (po_id, line_index, inventory_item_id, sku, name, unit, qty_needed, qty_ordered, unit_cost, legacy_data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'{}'::jsonb)`,
        [poId, i, it.inventoryItemId ?? null, it.sku ?? null, it.name, it.unit ?? null, it.qtyNeeded, it.qtyOrdered, it.unitCost || 0]
      );
    }
    await client.query('COMMIT');
    return { id: poId, poNumber, rowVersion: poRes.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
export interface POPatchInput { supplierId?: number | null; status?: string | null; notes?: string | null }
export async function updatePurchaseOrder(id: number, expectedVersion: number, patch: Partial<POPatchInput>): Promise<{ rowVersion: number }> {
  const colMap: Record<string, string> = { supplierId: 'supplier_id', status: 'status', notes: 'notes' };
  const sets: string[] = []; const vals: any[] = [];
  for (const [k, col] of Object.entries(colMap)) {
    if ((patch as any)[k] !== undefined) { vals.push((patch as any)[k]); sets.push(`${col} = $${vals.length}`); }
  }
  if (sets.length === 0) {
    const cur = await pool.query('SELECT row_version FROM rel_purchase_orders WHERE id = $1', [id]);
    if (cur.rowCount === 0) throw new BusinessRuleError(`purchase order ${id} not found`);
    return { rowVersion: cur.rows[0].row_version };
  }
  vals.push(id); const idIdx = vals.length;
  vals.push(expectedVersion); const verIdx = vals.length;
  const res = await pool.query(
    `UPDATE rel_purchase_orders SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW()
     WHERE id = $${idIdx} AND row_version = $${verIdx} RETURNING row_version`,
    vals
  );
  if (res.rowCount === 0) {
    const exists = await pool.query('SELECT id FROM rel_purchase_orders WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new BusinessRuleError(`purchase order ${id} not found`);
    throw new ConcurrencyConflictError('rel_purchase_orders', id);
  }
  return { rowVersion: res.rows[0].row_version };
}

// ── SUPPLIERS — Stage 3 Phase 8 ─────────────────────────────────────────────
// Plain CRUD, matching JSON's saveSup/delSup exactly (no document-number
// scheme — suppliers never had one). deleteSupplier relies on rel_
// inventory_items.supplier_id's FK (no ON DELETE CASCADE/SET NULL in
// migration 007) to refuse deleting a supplier still referenced — a genuine
// DB-level protection, not an invented business rule.
export interface SupplierInput {
  name: string; contactPerson?: string | null; phone?: string | null; email?: string | null;
  address?: string | null; city?: string | null; postalCode?: string | null; vatNumber?: string | null;
  accountNumber?: string | null; notes?: string | null; paymentTerms?: string | null;
}
export async function createSupplier(input: SupplierInput): Promise<{ id: number; rowVersion: number }> {
  const res = await pool.query(
    `WITH new_id AS (SELECT nextval('rel_suppliers_id_seq') AS id)
     INSERT INTO rel_suppliers (id, source_id, name, contact_person, phone, email, address, city, postal_code, vat_number, account_number, notes, payment_terms, legacy_data)
     SELECT new_id.id, new_id.id::text, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'{}'::jsonb FROM new_id
     RETURNING id, row_version`,
    [input.name, input.contactPerson ?? null, input.phone ?? null, input.email ?? null, input.address ?? null, input.city ?? null, input.postalCode ?? null, input.vatNumber ?? null, input.accountNumber ?? null, input.notes ?? null, input.paymentTerms ?? null]
  );
  return { id: res.rows[0].id, rowVersion: res.rows[0].row_version };
}
export async function updateSupplier(id: number, expectedVersion: number, patch: Partial<SupplierInput>): Promise<{ rowVersion: number }> {
  const colMap: Record<string, string> = {
    name: 'name', contactPerson: 'contact_person', phone: 'phone', email: 'email', address: 'address',
    city: 'city', postalCode: 'postal_code', vatNumber: 'vat_number', accountNumber: 'account_number',
    notes: 'notes', paymentTerms: 'payment_terms',
  };
  const sets: string[] = []; const vals: any[] = [];
  for (const [k, col] of Object.entries(colMap)) {
    if ((patch as any)[k] !== undefined) { vals.push((patch as any)[k]); sets.push(`${col} = $${vals.length}`); }
  }
  if (sets.length === 0) {
    const cur = await pool.query('SELECT row_version FROM rel_suppliers WHERE id = $1', [id]);
    if (cur.rowCount === 0) throw new BusinessRuleError(`supplier ${id} not found`);
    return { rowVersion: cur.rows[0].row_version };
  }
  vals.push(id); const idIdx = vals.length;
  vals.push(expectedVersion); const verIdx = vals.length;
  const res = await pool.query(
    `UPDATE rel_suppliers SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW()
     WHERE id = $${idIdx} AND row_version = $${verIdx} RETURNING row_version`,
    vals
  );
  if (res.rowCount === 0) {
    const exists = await pool.query('SELECT id FROM rel_suppliers WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new BusinessRuleError(`supplier ${id} not found`);
    throw new ConcurrencyConflictError('rel_suppliers', id);
  }
  return { rowVersion: res.rows[0].row_version };
}
export async function deleteSupplier(id: number, expectedVersion: number): Promise<{ deleted: true }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT row_version FROM rel_suppliers WHERE id = $1 FOR UPDATE', [id]);
    if (cur.rowCount === 0) throw new BusinessRuleError(`supplier ${id} not found`);
    if (cur.rows[0].row_version !== expectedVersion) throw new ConcurrencyConflictError('rel_suppliers', id);
    await client.query('DELETE FROM rel_suppliers WHERE id = $1', [id]);
    await client.query('COMMIT');
    return { deleted: true };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err && err.code === '23503') {
      throw new BusinessRuleError(`supplier ${id} is still referenced by inventory items — cannot delete while in use`);
    }
    throw err;
  } finally {
    client.release();
  }
}

// ── INVENTORY — Stage 3 Phase 8 ─────────────────────────────────────────────
// Plain CRUD (saveItem/removeItem) plus ONE additional concurrency-safe
// delta-adjustment op — the ONLY other place stock changes today besides a
// direct field edit is the quote-conversion deduction above (a separate
// code path); this is for a manual stock recount/correction, an atomic
// UPDATE ... SET stock_qty = GREATEST(0, stock_qty + delta) WHERE row_version
// = $expected, never deriving the new value from a stale client-read number.
export interface InventoryItemInput {
  sku?: string | null; name: string; category?: string | null; unit?: string | null;
  cost?: number; sell?: number; stock?: number; reorder?: number; supplierId?: number | null;
  // MIGRATION CLOSURE Item 3's reactivation path — updateInventoryItem can
  // flip an item back to active; the delete path below never uses this
  // (it always sets false), included here only so a future "restore" UI
  // action can reuse the plain update service rather than a bespoke route.
  active?: boolean;
}
// ── INVENTORY SAVE REPAIR (2026-09-14) — "Edit Stock Item -> Save Item fails
// with Internal error" ──────────────────────────────────────────────────────
//
// EXACTLY the same defect class as resolveInventoryRef above (see its
// "BUG 3 ROOT CAUSE #1" note), on the one relational link that fix did not
// cover: an inventory item's SUPPLIER.
//
// `rel_inventory_items.supplier_id` is `BIGINT REFERENCES rel_suppliers(id)`
// (007_relational_core.sql) — the real PK. But the frontend never holds that
// PK: read.ts's mapItemRow renders an item's `supplierId` from
// `supplier_source_id` (falling back to legacy_data.supplierId), i.e. the
// supplier's ORIGINAL historical JSON id, and the Supplier <select> in
// index.html's AddEditInventoryItemModal is likewise populated from
// buildSuppliersJson's `restoreId(source_id)`. For every BACKFILLED supplier
// those two values differ (backfill.ts sets source_id = the legacy JSON id and
// resolves supplier_id separately via supplierIdBySourceId), so create/update
// pushed a legacy id such as 1777018057084 straight into the FK column and
// Postgres answered:
//     23503 foreign_key_violation  (rel_inventory_items_supplier_id_fkey)
// which is neither a ConcurrencyConflictError nor a BusinessRuleError, so
// api.ts's handleServiceError fell through to `500 {error:'Internal error'}`
// — the exact message reported, on the exact action reported (Inventory ->
// Stock Items -> Edit Stock Item -> Save Item). Items created AFTER cutover
// happened to work because createSupplier sets source_id = id::text, making
// the two ids coincidentally identical.
//
// SECOND (silent) HALF OF THE SAME DEFECT, identical to the quote-line case:
// neither writer ever populated `supplier_source_id`, yet read.ts reads
// `supplierId` FROM that column first — so any item that DID save (one whose
// supplier id happened to be a valid PK) came back with its supplier link
// rendered from stale legacy_data, and a relationally-created item lost the
// link entirely.
//
// Fixed at this ONE shared point: match on source_id first (the id the
// frontend actually holds, correct for backfilled AND fresh rows), fall back
// to the PK, and store BOTH the FK and the source id.
//
// FOUR cases, exhaustively:
//   1. null / undefined / '' ("— No supplier linked —")
//        -> supplier_id = NULL, supplier_source_id = NULL. A legitimate,
//           fully-supported state: rel_inventory_items.supplier_id is
//           nullable (007) and an item with no supplier is ordinary.
//   2. matches rel_suppliers.source_id  (the backfilled/legacy case that
//      produced the 23503)
//        -> supplier_id = that supplier's real PK, supplier_source_id kept
//           as the supplier's own source_id.
//   3. matches a real rel_suppliers.id  (a post-cutover supplier, whose
//      source_id = id::text, and any caller that legitimately holds the PK)
//        -> accepted, and supplier_source_id normalised to that row's OWN
//           source_id rather than echoing back whatever the caller sent, so
//           read.ts's mapItemRow always renders the link consistently.
//   4. NON-NULL but matches NEITHER source_id NOR a PK
//        -> BusinessRuleError. Deliberately NOT resolved to NULL.
//
// Case 4 is a deliberate departure from resolveInventoryRef's forgiving
// "unknown item -> null FK + breadcrumb" branch. A quote LINE that loses its
// inventory link still carries its own stored desc/qty/unit_price and prints
// correctly, so degrading that link costs nothing. An inventory item's
// supplier is different: silently rewriting a non-null supplier reference to
// NULL would UNLINK the item as a side effect of an unrelated edit (a price
// change), with no error, no prompt, and no way for the user to notice — a
// quiet data loss that is strictly worse than a refused save. So an invalid
// non-null reference is refused as a BusinessRuleError, which api.ts maps to
// a clean 409 `business_rule` that index.html's classifySaveError already
// displays verbatim WITHOUT discarding the user's draft, and the surrounding
// transaction rolls back leaving the row byte-for-byte unchanged.
//
// NO schema change, NO migration, NO data repair: supplier_id/
// supplier_source_id already exist (007) and every historical row keeps
// whatever it has.
async function resolveSupplierRef(
  q: { query: (text: string, params?: any[]) => Promise<any> },
  supplierId: unknown
): Promise<{ fk: number | null; sourceId: string | null }> {
  if (supplierId === null || supplierId === undefined || supplierId === '') return { fk: null, sourceId: null };
  const asText = String(supplierId).trim();
  if (!asText) return { fk: null, sourceId: null };

  const bySource = await q.query(
    'SELECT id, source_id FROM rel_suppliers WHERE source_id = $1 LIMIT 1',
    [asText]
  );
  if (bySource.rowCount) return { fk: Number(bySource.rows[0].id), sourceId: bySource.rows[0].source_id };

  // Same length bound as resolveInventoryRef: /^\d+$/ constrains the SHAPE but
  // not the MAGNITUDE, and a 20+ digit historical JS id cast to bigint raises
  // 22003 numeric_value_out_of_range — another opaque 500 from the very helper
  // written to stop them.
  if (/^\d{1,18}$/.test(asText)) {
    const byPk = await q.query(
      'SELECT id, source_id FROM rel_suppliers WHERE id = $1::bigint LIMIT 1',
      [asText]
    );
    if (byPk.rowCount) return { fk: Number(byPk.rows[0].id), sourceId: byPk.rows[0].source_id };
  }

  // Case 4 — non-null and unresolvable. Never silently unlinked. The caller's
  // value is echoed back (truncated, exactly like assertCustomerExists does)
  // so the message is actionable without ever logging anything sensitive.
  throw new BusinessRuleError(
    `The supplier reference on this item ("${asText.slice(0, 40)}") does not match any supplier on record. ` +
    `Please re-select the supplier — or choose "No supplier linked" — before saving.`
  );
}

export async function createInventoryItem(input: InventoryItemInput): Promise<{ id: number; rowVersion: number }> {
  // Resolve + insert inside ONE transaction so the supplier lookup and the
  // insert that depends on it cannot straddle a concurrent supplier change,
  // and so any failure still leaves nothing behind (the previous single
  // statement was atomic on its own; this is at least as strong, never weaker).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sup = await resolveSupplierRef(client, input.supplierId);
    const res = await client.query(
      `WITH new_id AS (SELECT nextval('rel_inventory_items_id_seq') AS id)
       INSERT INTO rel_inventory_items (id, source_id, sku, name, category, unit, cost, sell, stock_qty, reorder_level, supplier_id, supplier_source_id, legacy_data)
       SELECT new_id.id, new_id.id::text, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}'::jsonb FROM new_id
       RETURNING id, row_version`,
      [input.sku ?? null, input.name, input.category ?? null, input.unit ?? null, input.cost || 0, input.sell || 0, input.stock || 0, input.reorder || 0, sup.fk, sup.sourceId]
    );
    await client.query('COMMIT');
    return { id: res.rows[0].id, rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
export async function updateInventoryItem(id: number, expectedVersion: number, patch: Partial<InventoryItemInput>): Promise<{ rowVersion: number }> {
  // `supplierId` is deliberately NOT in this map: it is not a plain
  // pass-through column any more — it is resolved to the real
  // rel_suppliers PK (and mirrored into supplier_source_id) below. See
  // resolveSupplierRef's note above. Every other field behaves exactly as
  // before, including the `!== undefined` test that keeps a legitimate 0
  // (stock/reorder/cost/sell) as a real 0 rather than dropping it.
  const colMap: Record<string, string> = {
    sku: 'sku', name: 'name', category: 'category', unit: 'unit', cost: 'cost', sell: 'sell',
    stock: 'stock_qty', reorder: 'reorder_level', active: 'is_active',
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sets: string[] = []; const vals: any[] = [];
    for (const [k, col] of Object.entries(colMap)) {
      if ((patch as any)[k] !== undefined) { vals.push((patch as any)[k]); sets.push(`${col} = $${vals.length}`); }
    }
    if ((patch as any).supplierId !== undefined) {
      const sup = await resolveSupplierRef(client, (patch as any).supplierId);
      vals.push(sup.fk); sets.push(`supplier_id = $${vals.length}`);
      vals.push(sup.sourceId); sets.push(`supplier_source_id = $${vals.length}`);
    }
    if (sets.length === 0) {
      const cur = await client.query('SELECT row_version FROM rel_inventory_items WHERE id = $1', [id]);
      await client.query('COMMIT');
      if (cur.rowCount === 0) throw new BusinessRuleError(`inventory item ${id} not found`);
      return { rowVersion: cur.rows[0].row_version };
    }
    vals.push(id); const idIdx = vals.length;
    vals.push(expectedVersion); const verIdx = vals.length;
    const res = await client.query(
      `UPDATE rel_inventory_items SET ${sets.join(', ')}, row_version = row_version + 1, updated_at = NOW()
       WHERE id = $${idIdx} AND row_version = $${verIdx} RETURNING row_version`,
      vals
    );
    if (res.rowCount === 0) {
      const exists = await client.query('SELECT id FROM rel_inventory_items WHERE id = $1', [id]);
      await client.query('ROLLBACK');
      if (exists.rowCount === 0) throw new BusinessRuleError(`inventory item ${id} not found`);
      throw new ConcurrencyConflictError('rel_inventory_items', id);
    }
    await client.query('COMMIT');
    return { rowVersion: res.rows[0].row_version };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
export async function adjustInventoryStock(id: number, expectedVersion: number, delta: number): Promise<{ rowVersion: number; newStock: number }> {
  const res = await pool.query(
    `UPDATE rel_inventory_items SET stock_qty = GREATEST(0, stock_qty + $1), row_version = row_version + 1, updated_at = NOW()
     WHERE id = $2 AND row_version = $3 RETURNING row_version, stock_qty`,
    [delta, id, expectedVersion]
  );
  if (res.rowCount === 0) {
    const exists = await pool.query('SELECT id FROM rel_inventory_items WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new BusinessRuleError(`inventory item ${id} not found`);
    throw new ConcurrencyConflictError('rel_inventory_items', id);
  }
  return { rowVersion: res.rows[0].row_version, newStock: Number(res.rows[0].stock_qty) };
}

// MIGRATION CLOSURE Item 3 (2026-08-21): removeItem() was the last core
// financial CRUD action with no relational counterpart at all — before this,
// cutting "inventory" over would make it impossible to delete an item
// through the relational path (assertNoUnwiredRelationalSections refuses
// the save loudly rather than silently losing the deletion — see
// index.html's prior comment on removeItem, now removed).
//
// Deliberately a SOFT delete (is_active = false, migration 009), never a
// physical DELETE FROM rel_inventory_items: rel_quote_line_items/
// rel_job_line_items carry an optional inventory_item_id FK back to this
// table (no ON DELETE CASCADE/SET NULL), so a real delete would either be
// refused forever for any item ever quoted/jobbed (however old and closed —
// unlike rel_suppliers, this is a routine "discontinue this item" action,
// not a rare edge case) or require a CASCADE/SET NULL that could sever
// historical linkage — exactly what the task calls out as unacceptable.
// Row-scoped optimistic concurrency (expectedVersion checked, row_version
// bumped) applies identically to this as to every other relational mutation
// — a stale delete attempt (the item was edited elsewhere since this client
// last read it) is rejected with the same 409 stale_record shape, never
// silently deactivating a newer edit out from under someone.
export async function deleteInventoryItem(id: number, expectedVersion: number): Promise<{ deactivated: true }> {
  const res = await pool.query(
    `UPDATE rel_inventory_items SET is_active = false, row_version = row_version + 1, updated_at = NOW()
     WHERE id = $1 AND row_version = $2 RETURNING row_version`,
    [id, expectedVersion]
  );
  if (res.rowCount === 0) {
    const exists = await pool.query('SELECT id FROM rel_inventory_items WHERE id = $1', [id]);
    if (exists.rowCount === 0) throw new BusinessRuleError(`inventory item ${id} not found`);
    throw new ConcurrencyConflictError('rel_inventory_items', id);
  }
  return { deactivated: true };
}
