/**
 * integration-business-write.stress.ts — owner business workflows on the WRITE API (migration 024,
 * writeBusinessRoutes.ts): quote status, quote → job, quote → invoice, invoice cancellation, payments, credit notes,
 * suppliers and stock adjustments.
 *
 * Runs the real integration router against a DISPOSABLE local database (name must end in _test; apply migrations
 * first):
 *
 *   DATABASE_URL=postgres://.../signacore_test npx ts-node --transpile-only test/integration-business-write.stress.ts
 *
 * Covers: scopes (a writer without the new scopes is refused), company boundary, X-Confirmed-By, allow-lists,
 * STALE_VERSION / stale payment state, retries replayed (never applied twice, even after the state moved), the
 * business rules of the shared services, DB constraints for the new scopes, and the read API reflecting each change on
 * the very next read. All data and secrets below are invented.
 */
process.env.TZ = 'UTC';
process.env.RELATIONAL_AUTHORITY_ENABLED = 'true';
process.env.INTEGRATION_API_ENABLED = 'true';

import express from 'express';
import type { AddressInfo } from 'net';
import pool from '../src/db/pool';
import router from '../src/integration/router';
import { hashSecret } from '../src/integration/keys';
import { OWNER_WRITE_SCOPES, OWNER_READ_SCOPES } from '../src/integration/scopes';

let failures = 0, passed = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failures++; console.log(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 700) : ''}`); }
}

const WRITER = 'test-secret-writer-0123456789abcdefghijklmnopqrstuvwxy';
const OLDWRITER = 'test-secret-oldwriter-0123456789abcdefghijklmnopqrstuv';
const READER = 'test-secret-reader-0123456789abcdefghijklmnopqrstuvwxy';
let base = '';

async function call(method: string, p: string, o: { client?: string; secret?: string; body?: unknown; key?: string; confirmed?: string | null } = {}) {
  const headers: Record<string, string> = {
    'X-Integration-Client': o.client || 'core-agents-writer-test', Authorization: `Bearer ${o.secret || WRITER}`, 'Content-Type': 'application/json',
  };
  if (o.key) headers['Idempotency-Key'] = o.key;
  if (o.confirmed !== null) headers['X-Confirmed-By'] = o.confirmed || 'Ockert Smit <owner@test.invalid> · approval #7';
  const res = await fetch(`${base}/api/v1/integration${p}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json, headers: res.headers };
}
const read = (p: string) => call('GET', p, { client: 'core-agents-reader-test', secret: READER, confirmed: null });
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);

async function seed() {
  const db = (await pool.query('SELECT current_database() AS d')).rows[0].d as string;
  if (!db.endsWith('_test')) throw new Error(`Refusing to run against "${db}" — use a *_test database.`);
  await pool.query(`TRUNCATE integration_audit, integration_idempotency, integration_records, integration_clients RESTART IDENTITY`);
  const rel = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'rel\\_%' AND tablename NOT IN ('rel_companies')`);
  await pool.query(`TRUNCATE ${rel.rows.map((r) => r.tablename).join(', ')} RESTART IDENTITY CASCADE`);
  await pool.query(`DELETE FROM quote_conversions WHERE quote_id LIKE 'rel:%'`); // conversion markers from an earlier run
  await pool.query(`UPDATE relational_cutover SET enabled = (section IN ('jobs','purchaseOrders','accInvoices','inventory','quotes','suppliers','creditNotes'))`);
  await pool.query(`INSERT INTO integration_clients (client_id, display_name, secret_hash, scopes, company_code, owner_writer, write_company_codes) VALUES ($1,$2,$3,$4,'2',TRUE,$5)`,
    ['core-agents-writer-test', 'CORE-AGENTS writer (test)', hashSecret(WRITER), [...OWNER_WRITE_SCOPES], ['2']]);
  // A writer as deployed before migration 024 — only the original four scopes.
  await pool.query(`INSERT INTO integration_clients (client_id, display_name, secret_hash, scopes, company_code, owner_writer, write_company_codes) VALUES ($1,$2,$3,$4,'2',TRUE,$5)`,
    ['core-agents-oldwriter-test', 'CORE-AGENTS writer before 024 (test)', hashSecret(OLDWRITER), ['jobs:update', 'invoices:create', 'purchasing:create', 'purchasing:update'], ['2']]);
  await pool.query(`INSERT INTO integration_clients (client_id, display_name, secret_hash, scopes, company_code, read_only, read_company_codes) VALUES ($1,$2,$3,$4,'2',TRUE,$5)`,
    ['core-agents-reader-test', 'CORE-AGENTS reader (test)', hashSecret(READER), [...OWNER_READ_SCOPES], ['1', '2']]);
  await pool.query(`INSERT INTO rel_suppliers (id, source_id, name, email) VALUES (701, '701', 'Coil Supplier (test)', 'coil@test.invalid')`);
  await pool.query(`INSERT INTO rel_inventory_items (id, source_id, sku, name, unit, cost, sell, stock_qty, reorder_level) VALUES (801, '801', 'ACR-3', 'Acrylic 3mm (test)', 'sheet', 412.5, 690, 10, 4)`);
  await pool.query(`INSERT INTO rel_quotes (id, source_id, quote_number, company_code, customer_name_raw, status, subtotal, vat_amount, total, quote_date) VALUES
     (601, '601', 'SQ-06001', '2', 'Quote Test Client', 'draft', 1000, 150, 1150, '2026-12-01'),
     (602, '602', 'SQ-06002', '1', 'Holdings Client', 'draft', 500, 75, 575, '2026-12-01'),
     (603, '603', 'SQ-06003', '2', 'Converted Client', 'converted', 100, 15, 115, '2026-11-01')`);
  await pool.query(`INSERT INTO rel_quote_line_items (quote_id, line_index, description, qty, unit_price, subtotal) VALUES (601, 0, 'Channel letters (test)', 1, 1000, 1000)`);
  await pool.query(`INSERT INTO rel_invoices (id, source_id, invoice_number, company_code, contact_name, status, issue_date, due_date) VALUES
     (501, '501', 'INV-05001', '2', 'Invoice Test Client', 'AUTHORISED', '2026-11-20', '2026-12-20'),
     (502, '502', 'INV-05002', '1', 'Holdings Client', 'AUTHORISED', '2026-11-20', '2026-12-20'),
     (503, '503', 'INV-05003', '2', 'Cancel Test Client', 'AUTHORISED', '2026-11-25', '2026-12-25')`);
  await pool.query(`INSERT INTO rel_invoice_line_items (invoice_id, line_index, description, qty, unit_amount, tax_type) VALUES
     (501, 0, 'Signage (test)', 1, 2000, '15%'), (502, 0, 'Signage (test)', 1, 100, '15%'), (503, 0, 'Banner (test)', 2, 250, '15%')`);
}

async function main() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/integration', router);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await seed();

    console.log('— capabilities, scopes and constraints');
    let r = await call('GET', '/write/capabilities');
    const a = r.body?.actions || {};
    ok(r.status === 200 && a.quoteStatus && a.quoteConvertToJob && a.quoteInvoice && a.invoiceCancel && a.paymentRecord && a.creditNoteCreate && a.supplierWrite && a.stockAdjust, 'capabilities list every business action', r.body);
    r = await call('GET', '/write/capabilities', { client: 'core-agents-oldwriter-test', secret: OLDWRITER });
    ok(r.status === 200 && !r.body.actions.paymentRecord && !r.body.actions.invoiceCancel && r.body.actions.jobUpdate, 'a writer without the new scopes is told it cannot do them', r.body?.actions);
    r = await call('POST', '/write/invoices/501/cancel', { client: 'core-agents-oldwriter-test', secret: OLDWRITER, key: 'old-cancel-0001', body: { expectedVersion: 1, reason: 'x' } });
    ok(r.status === 403 && r.body.error.code === 'FORBIDDEN_SCOPE', 'and is refused when it tries', r.body);
    let refused = false;
    try { await pool.query(`UPDATE integration_clients SET scopes = scopes || ARRAY['payments:create'] WHERE client_id = 'core-agents-reader-test'`); } catch { refused = true; }
    ok(refused, 'DB refuses payments:create on the read-only reader');
    await pool.query(`INSERT INTO integration_clients (client_id, display_name, secret_hash, scopes, company_code) VALUES ('sally-test','Sally (test)',$1,ARRAY['quote:read'],'2')`, [hashSecret('test-secret-sally-0123456789abcdefghijklmnopqrstuvwxyz')]);
    refused = false;
    try { await pool.query(`UPDATE integration_clients SET scopes = scopes || ARRAY['invoices:cancel'] WHERE client_id = 'sally-test'`); } catch { refused = true; }
    ok(refused, 'DB refuses invoices:cancel on Sally');

    console.log('— quotes');
    r = await call('GET', '/write/quotes/601');
    ok(r.status === 200 && r.body.quote.status === 'draft' && r.body.quote.rowVersion === 1 && r.body.quote.totalInclVat === 1150, 'quote state with rowVersion', r.body);
    r = await call('GET', '/write/quotes/602');
    ok(r.status === 404, 'a Holdings quote is not visible to a Signacore-only writer', r.body);
    r = await call('PATCH', '/write/quotes/601/status', { key: 'q601-status-0001', body: { expectedVersion: 1, status: 'approved', total: 1 } });
    ok(r.status === 403 && r.body.error.code === 'FIELD_NOT_PERMITTED', 'a quote status change cannot carry other fields', r.body);
    r = await call('PATCH', '/write/quotes/601/status', { key: 'q601-status-0001', body: { expectedVersion: 1, status: 'approved' }, confirmed: null });
    ok(r.status === 428 && r.body.error.code === 'CONFIRMATION_REQUIRED', 'no confirmation → refused', r.body);
    r = await call('PATCH', '/write/quotes/601/status', { key: 'q601-status-0001', body: { expectedVersion: 1, status: 'approved' } });
    ok(r.status === 200 && r.body.quote.status === 'approved' && r.body.quote.rowVersion === 2, 'quote approved through updateQuote', r.body);
    r = await call('PATCH', '/write/quotes/601/status', { key: 'q601-status-0001', body: { expectedVersion: 1, status: 'approved' } });
    ok(r.status === 200 && r.headers.get('idempotent-replayed') === 'true', 'the retried approval is replayed (even though the version has moved)', r.body);
    r = await call('PATCH', '/write/quotes/601/status', { key: 'q601-status-0002', body: { expectedVersion: 1, status: 'declined' } });
    ok(r.status === 409 && ['STATUS_NOT_CHANGEABLE', 'STALE_VERSION'].includes(r.body.error.code), 'a decline against the old version is refused', r.body);
    r = await call('PATCH', '/write/quotes/603/status', { key: 'q603-status-0001', body: { expectedVersion: 1, status: 'sent' } });
    ok(r.status === 409 && r.body.error.code === 'STATUS_NOT_CHANGEABLE', 'a converted quote cannot change status here', r.body);
    let rq = await read('/read/quotes/SQ-06001');
    ok(rq.status === 200 && JSON.stringify(rq.body).includes('approved'), 'the read API shows the approval on the next read', rq.body?.quote?.status ?? rq.body);

    r = await call('POST', '/write/quotes/601/convert-to-job', { key: 'q601-convert-0001', body: { expectedVersion: 1 } });
    ok(r.status === 409 && r.body.error.code === 'STALE_VERSION', 'conversion against a stale quote version is refused', r.body);
    r = await call('POST', '/write/quotes/601/convert-to-job', { key: 'q601-convert-0002', body: { expectedVersion: 2 } });
    ok(r.status === 201 && /\S/.test(String(r.body?.job?.jobNumber || '')), 'approved quote converted to a job through convertQuoteToJob', r.body);
    const jobs1 = await count(`SELECT count(*) AS n FROM rel_jobs WHERE quote_id = 601`);
    r = await call('POST', '/write/quotes/601/convert-to-job', { key: 'q601-convert-0002', body: { expectedVersion: 2 } });
    ok(r.headers.get('idempotent-replayed') === 'true' && jobs1 === 1 && (await count(`SELECT count(*) AS n FROM rel_jobs WHERE quote_id = 601`)) === 1, 'a retried conversion creates no second job', { jobs1, status: r.status });

    console.log('— payments');
    r = await call('GET', '/write/payment-owners/invoice/501');
    const pos = r.body?.owner;
    ok(r.status === 200 && pos.payable === 2300 && pos.paid === 0 && pos.outstanding === 2300 && /^[0-9a-f]{24}$/.test(pos.stateToken), 'invoice payment position (R2,000 + VAT) with a state token', r.body);
    r = await call('POST', '/write/payments', { key: 'pay-501-0001', body: { ownerType: 'invoice', ownerId: 501, amount: 1000, date: '2026-12-03', method: 'Credit', expectedState: pos.stateToken } });
    ok(r.status === 400 && /Credit/.test(r.body.error.message), 'Credit-method payments are refused here', r.body);
    r = await call('POST', '/write/payments', { key: 'pay-501-0001', body: { ownerType: 'invoice', ownerId: 501, amount: 1000, date: '2026-12-03', method: 'EFT', reference: 'EFT-TEST-1' } });
    ok(r.status === 400 && /expectedState/.test(r.body.error.message), 'a payment without the reviewed state is refused', r.body);
    r = await call('POST', '/write/payments', { key: 'pay-501-0001', body: { ownerType: 'invoice', ownerId: 501, amount: 1000, date: '2026-12-03', method: 'EFT', reference: 'EFT-TEST-1', expectedState: pos.stateToken } });
    ok(r.status === 201 && r.body.owner.paid === 1000 && r.body.owner.outstanding === 1300, 'R1,000 EFT recorded through recordPayment; read-back shows R1,300 outstanding', r.body);
    r = await call('POST', '/write/payments', { key: 'pay-501-0001', body: { ownerType: 'invoice', ownerId: 501, amount: 1000, date: '2026-12-03', method: 'EFT', reference: 'EFT-TEST-1', expectedState: pos.stateToken } });
    ok(r.status === 201 && r.headers.get('idempotent-replayed') === 'true', 'the retried payment replays its original result', r.body);
    ok((await count(`SELECT count(*) AS n FROM rel_payments WHERE owner_type = 'invoice' AND owner_id = 501`)) === 1, 'exactly one payment row exists');
    await pool.query(`DELETE FROM integration_idempotency WHERE idempotency_key = 'pay-501-0001'`);
    r = await call('POST', '/write/payments', { key: 'pay-501-0001', body: { ownerType: 'invoice', ownerId: 501, amount: 1000, date: '2026-12-03', method: 'EFT', reference: 'EFT-TEST-1', expectedState: pos.stateToken } });
    ok(r.status === 409 && r.body.error.code === 'STALE_VERSION' && (await count(`SELECT count(*) AS n FROM rel_payments WHERE owner_id = 501`)) === 1, 'even with the key record lost, the old state token stops a second payment', r.body);
    r = await call('POST', '/write/payments', { key: 'pay-502-0001', body: { ownerType: 'invoice', ownerId: 502, amount: 10, date: '2026-12-03', method: 'EFT', expectedState: '0'.repeat(24) } });
    ok(r.status === 404 || r.body?.error?.code === 'COMPANY_NOT_AUTHORISED', 'no payment against another company\'s invoice', r.body);
    const rp = await read('/read/payments?limit=50');
    ok(rp.status === 200 && JSON.stringify(rp.body).includes('EFT-TEST-1'), 'the read API lists the payment on the next read', rp.status);

    console.log('— invoice cancellation');
    r = await call('GET', '/write/invoices/501');
    ok(r.status === 200 && r.body.invoice.cancelled === false && r.body.invoice.outstanding === 1300, 'invoice state shows payable, paid and outstanding', r.body);
    const iv = r.body.invoice.rowVersion;
    r = await call('POST', '/write/invoices/501/cancel', { key: 'inv-501-cancel-0001', body: { expectedVersion: iv } });
    ok(r.status === 400 && /reason/.test(r.body.error.message), 'a cancellation needs a reason', r.body);
    r = await call('POST', '/write/invoices/501/cancel', { key: 'inv-501-cancel-0002', body: { expectedVersion: iv, reason: 'Issued in error (test)' } });
    ok(r.status >= 409 && r.status < 500 && r.body?.error?.code && (await count(`SELECT count(*) AS n FROM rel_invoices WHERE id = 501 AND status = 'void'`)) === 0, 'an invoice with a payment on it is not cancelled (cancelInvoice\'s own rule)', r.body);
    r = await call('GET', '/write/invoices/503');
    const iv3 = r.body.invoice.rowVersion;
    r = await call('POST', '/write/invoices/503/cancel', { key: 'inv-503-cancel-0001', body: { expectedVersion: iv3 + 5, reason: 'Duplicate (test)' } });
    ok(r.status === 409 && r.body.error.code === 'STALE_VERSION', 'a stale cancellation is refused', r.body);
    r = await call('POST', '/write/invoices/503/cancel', { key: 'inv-503-cancel-0002', body: { expectedVersion: iv3, reason: 'Duplicate (test)' } });
    ok(r.status === 200 && r.body.invoice.cancelled === true && r.body.invoice.status === 'void', 'an unpaid invoice is cancelled through cancelInvoice (kept, marked void)', r.body);
    r = await call('POST', '/write/invoices/503/cancel', { key: 'inv-503-cancel-0002', body: { expectedVersion: iv3, reason: 'Duplicate (test)' } });
    ok(r.status === 200 && r.headers.get('idempotent-replayed') === 'true', 'the retried cancellation replays', r.body);
    r = await call('POST', '/write/invoices/503/cancel', { key: 'inv-503-cancel-0003', body: { expectedVersion: iv3 + 1, reason: 'again' } });
    ok(r.status === 409 && r.body.error.code === 'ALREADY_CANCELLED', 'a cancelled invoice cannot be cancelled again', r.body);
    const ri = await read('/read/invoices/INV-05003');
    ok(ri.status === 200 && JSON.stringify(ri.body).toLowerCase().includes('void'), 'the read API returns the cancelled invoice by number on the next read', ri.body);
    ok((await count(`SELECT count(*) AS n FROM rel_invoices WHERE id = 503`)) === 1, 'the cancelled invoice still exists (never deleted)');

    console.log('— credit notes');
    r = await call('POST', '/write/credit-notes', { key: 'cn-new-0001', body: { companyCode: '2', type: 'customer', contactName: 'Invoice Test Client', amount: 150, reason: 'Damaged panel (test)' } });
    ok(r.status === 400 && /customerRef/.test(r.body.error.message), 'a customer credit note needs the customer link', r.body);
    r = await call('POST', '/write/credit-notes', { key: 'cn-new-0002', body: { companyCode: '1', type: 'supplier', contactName: 'Coil Supplier (test)', amount: 150, reason: 'x' } });
    ok(r.status === 403 && r.body.error.code === 'COMPANY_NOT_AUTHORISED', 'no credit note for a company outside the grant', r.body);
    r = await call('POST', '/write/credit-notes', { key: 'cn-new-0003', body: { companyCode: '2', type: 'supplier', contactName: 'Coil Supplier (test)', amount: 150.5, reason: 'Short delivery (test)', date: '2026-12-03' } });
    ok(r.status === 201 && r.body.creditNote.amount === 150.5 && r.body.creditNote.remaining === 150.5 && /\S/.test(r.body.creditNote.creditNumber), 'supplier credit note created through createCreditNote', r.body);
    r = await call('POST', '/write/credit-notes', { key: 'cn-new-0003', body: { companyCode: '2', type: 'supplier', contactName: 'Coil Supplier (test)', amount: 150.5, reason: 'Short delivery (test)', date: '2026-12-03' } });
    ok(r.headers.get('idempotent-replayed') === 'true' && (await count(`SELECT count(*) AS n FROM rel_credit_notes`)) === 1, 'a retried credit note creates no second note', r.body);

    console.log('— suppliers');
    r = await call('POST', '/write/suppliers', { key: 'sup-0001', body: { name: 'Vinyl House (test)', accountNumber: '123' } });
    ok(r.status === 403 && r.body.error.code === 'FIELD_NOT_PERMITTED', 'a bank account number is never accepted', r.body);
    r = await call('POST', '/write/suppliers', { key: 'sup-0002', body: { name: 'coil supplier (TEST)' } });
    ok(r.status === 409 && r.body.error.code === 'POSSIBLE_DUPLICATE', 'a supplier with the same name is flagged as a duplicate', r.body);
    r = await call('POST', '/write/suppliers', { key: 'sup-0003', body: { name: 'Vinyl House (test)', email: 'vinyl@test.invalid', paymentTerms: '30 days' } });
    ok(r.status === 201 && r.body.supplier.name === 'Vinyl House (test)' && !('accountNumber' in r.body.supplier), 'supplier created; no account number in the response', r.body);
    r = await call('PATCH', '/write/suppliers/701', { key: 'sup-701-0001', body: { expectedVersion: 1, phone: '010 000 0000' } });
    ok(r.status === 200 && r.body.supplier.phone === '010 000 0000' && r.body.supplier.rowVersion === 2, 'supplier contact changed through updateSupplier', r.body);
    r = await call('PATCH', '/write/suppliers/701', { key: 'sup-701-0002', body: { expectedVersion: 1, phone: '011' } });
    ok(r.status === 409 && r.body.error.code === 'STALE_VERSION', 'a stale supplier change is refused', r.body);

    console.log('— stock');
    r = await call('GET', '/write/inventory/801');
    ok(r.status === 200 && r.body.item.stockOnHand === 10, 'stock item state', r.body);
    const sv = r.body.item.rowVersion;
    r = await call('POST', '/write/inventory/801/adjust', { key: 'inv-801-0001', body: { expectedVersion: sv, delta: -11, reason: 'Count (test)' } });
    ok(r.status === 422 && r.body.error.code === 'BUSINESS_RULE', 'stock cannot go below zero', r.body);
    r = await call('POST', '/write/inventory/801/adjust', { key: 'inv-801-0002', body: { expectedVersion: sv, delta: -3 } });
    ok(r.status === 400 && /reason/.test(r.body.error.message), 'a stock adjustment needs a reason', r.body);
    r = await call('POST', '/write/inventory/801/adjust', { key: 'inv-801-0003', body: { expectedVersion: sv, delta: -3, reason: 'Stock count 3 Dec (test)' } });
    ok(r.status === 200 && r.body.item.stockOnHand === 7, 'stock adjusted through adjustInventoryStock', r.body);
    r = await call('POST', '/write/inventory/801/adjust', { key: 'inv-801-0003', body: { expectedVersion: sv, delta: -3, reason: 'Stock count 3 Dec (test)' } });
    ok(r.headers.get('idempotent-replayed') === 'true' && (await count(`SELECT stock_qty::int AS n FROM rel_inventory_items WHERE id = 801`)) === 7, 'a retried adjustment is not applied twice', r.body);
    const rinv = await read('/read/inventory?limit=50');
    const item = (rinv.body?.results || []).find((x: any) => x.sku === 'ACR-3');
    ok(rinv.status === 200 && item && item.stockOnHand === 7 && item.relId === 801, 'the read API shows 7 on hand and the relational id on the next read', item || rinv.body);

    console.log('— audit');
    const audit = await pool.query(`SELECT operation, outcome, confirmed_by FROM integration_audit WHERE client_id = 'core-agents-writer-test' AND operation LIKE 'write.%' AND outcome = 'success' AND operation NOT LIKE '%.get' AND operation <> 'write.capabilities' AND operation <> 'write.payment_owner.get'`);
    ok(audit.rows.length > 0 && audit.rows.every((x: any) => /approval #7/.test(String(x.confirmed_by || ''))), 'every successful write is audited with the owner confirmation', audit.rows.slice(0, 5));
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
