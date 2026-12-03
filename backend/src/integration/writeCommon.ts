/**
 * Shared helpers for the owner WRITE routes (writeRoutes.ts and writeBusinessRoutes.ts): body allow-lists, value
 * parsing, the owner-writer and company gates, the relational-authority gate, and service-error mapping. Nothing here
 * writes anything.
 */
import { query } from '../db/pool';
import { BusinessRuleError, ConcurrencyConflictError, LegacyInvoiceConflictError } from '../relational/services';
import { IntegrationRequest } from './auth';
import { IntegrationError, bad } from './errors';
import * as data from './data';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PO_STATUS_FROM_DRAFT = ['approved', 'declined'];

export function onlyKeys(body: Record<string, unknown>, allowed: string[], where: string): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new IntegrationError(403, 'FIELD_NOT_PERMITTED', `${where} cannot set: ${extra.join(', ')}.`, { fields: extra });
}
export function text(v: unknown, field: string, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > max) throw bad(`"${field}" must be text of at most ${max} characters.`);
  return v.trim();
}
export function dateOrNull(v: unknown, field: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw bad(`"${field}" must be a date (YYYY-MM-DD).`);
  return v;
}
export function id(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw bad(`Invalid ${what} id.`);
  return n;
}
export function version(body: Record<string, unknown>): number {
  const v = body.expectedVersion;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw bad('"expectedVersion" (the rowVersion you last read) is required.');
  return v;
}
export function mapError(err: unknown): IntegrationError | null {
  if (err instanceof ConcurrencyConflictError) return new IntegrationError(409, 'STALE_VERSION', 'The record changed in Signacore since it was last read. Read it again and confirm the change again.');
  if (err instanceof LegacyInvoiceConflictError) return new IntegrationError(409, 'LEGACY_CONFLICT', 'Signacore refused the change because of a linked legacy invoice.');
  if (err instanceof BusinessRuleError) return new IntegrationError(422, 'BUSINESS_RULE', err.message);
  return null;
}

/** Records with no company tag belong to Signacore (code 2), exactly as the dashboard and the read API treat them. */
export const companyOfRow = (code: unknown): string => (code == null || String(code).trim() === '' ? '2' : String(code));

export function requireOwnerWriter(req: IntegrationRequest): string[] {
  const ctx = req.integration!;
  if (!ctx.ownerWriter) throw new IntegrationError(403, 'NOT_OWNER_WRITER', 'This integration client may not use the owner write API.');
  if (!ctx.confirmedBy && req.method !== 'GET') throw new IntegrationError(428, 'CONFIRMATION_REQUIRED', 'X-Confirmed-By (the owner confirmation this change carries out) is required.');
  return ctx.writeCompanies;
}
export function assertCompany(req: IntegrationRequest, code: string): void {
  if (!req.integration!.writeCompanies.includes(code)) throw new IntegrationError(404, 'NOT_FOUND', 'Record not found.'); // never reveal other companies' records
}
export async function requireRelational(section: 'jobs' | 'purchaseOrders' | 'accInvoices' | 'quotes' | 'creditNotes' | 'suppliers' | 'inventory'): Promise<void> {
  const a = await data.sectionAuthority(section);
  if (a !== 'relational') throw new IntegrationError(409, 'SECTION_NOT_RELATIONAL', `Signacore ${section} are not writable through the integration API on this server (not cut over).`);
}

export async function jobRow(jobId: number) {
  const r = await query(`SELECT id, job_number, company_code, customer_name_raw, status, stage, due_date, notes, reference, po_ref, row_version, updated_at FROM rel_jobs WHERE id = $1`, [jobId]);
  return r.rows[0] || null;
}
export const jobOut = (j: any) => ({
  id: Number(j.id), jobNumber: j.job_number, companyCode: companyOfRow(j.company_code), customer: j.customer_name_raw || null, status: j.status || null, stage: j.stage ?? null,
  dueDate: j.due_date ? String(j.due_date instanceof Date ? j.due_date.toISOString().slice(0, 10) : j.due_date).slice(0, 10) : null,
  notes: j.notes ?? null, reference: j.reference ?? null, poRef: j.po_ref ?? null, rowVersion: Number(j.row_version), updatedAt: j.updated_at,
});
export async function poRow(poId: number) {
  const r = await query(
    `SELECT po.id, po.po_number, po.company_code, po.status, po.notes, po.order_date, po.row_version, po.updated_at, po.supplier_id, s.name AS supplier_name,
            (SELECT count(*) FROM rel_purchase_order_items i WHERE i.po_id = po.id) AS line_count
       FROM rel_purchase_orders po LEFT JOIN rel_suppliers s ON s.id = po.supplier_id WHERE po.id = $1`, [poId]);
  return r.rows[0] || null;
}
export const poOut = (p: any) => ({
  id: Number(p.id), poNumber: p.po_number, companyCode: companyOfRow(p.company_code), status: p.status || 'draft', notes: p.notes ?? null,
  supplierId: p.supplier_id != null ? Number(p.supplier_id) : null, supplier: p.supplier_name || null, lines: Number(p.line_count || 0), rowVersion: Number(p.row_version), updatedAt: p.updated_at,
});

