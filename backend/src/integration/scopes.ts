/**
 * Integration scopes — the COMPLETE list of what any integration client can
 * ever be granted. A scope stored in integration_clients.scopes that is not
 * listed here grants nothing (it is ignored and reported by the CLI).
 *
 * Mapped from the live dashboard's Sales Assistant ("assistant") role, then
 * cut down to what the Sally quotation workflow actually needs:
 *
 *   customer:read    search/read customers (contact + billing fields only)
 *   customer:create  create a NEW customer: allow-listed fields only, with a
 *                    deterministic duplicate check and idempotency (never notes,
 *                    never an id, never a delete or merge)
 *   customer:update  change the allow-listed contact/billing fields of an
 *                    existing customer, with optimistic concurrency (never
 *                    notes, never the id, never a delete)
 *   product:read     search/read inventory items and quick rates
 *   inventory:read   stock on hand / reorder level for inventory items
 *   pricing:read     selling price (ex VAT) — NEVER cost price or margin
 *   quote:read       search/read quotes in the client's own company
 *   quote:create     create DRAFT quotes (status forced to 'draft')
 *   quote:update     edit lines/notes of DRAFT quotes THIS client created
 *
 * Deliberately absent (no code path exists for them in this API): cost
 * prices, margins, discounts, setup fees, price overrides, quote status
 * changes (sent / approved / declined), quote -> job conversion, invoices,
 * payments, credit notes, purchasing, customer deletes or merges, deletes of
 * any kind, users, HR and backups.
 *
 * customer:create / customer:update are NEVER granted implicitly: they are not
 * in DEFAULT_SCOPES (what `clientCli create` grants when --scopes is omitted),
 * and an existing client only gets them when a person runs
 * `clientCli set-scopes` (or `add-scopes`) naming them explicitly.
 */
export const KNOWN_SCOPES = [
  'customer:read',
  'customer:create',
  'customer:update',
  'product:read',
  'inventory:read',
  'pricing:read',
  'quote:read',
  'quote:create',
  'quote:update',
  // Owner read access (CORE-AGENTS) — GET-only /read/* endpoints, see readRoutes.ts. Never imply any write.
  'sales:read',       // quotes (all companies the client may read), enquiries recorded in SignaCore, customers list
  'jobs:read',        // jobs, production stage, due dates, quote/invoice links, payment position
  'accounts:read',    // invoices, credit notes, payments, receivables, supplier bills
  'purchasing:read',  // suppliers, purchase orders, supplier unit-price history, inventory cost
  // Owner WRITE access (CORE-AGENTS confirmed actions) — /write/* only, owner-writer clients only, see writeRoutes.ts.
  // Each call carries the owner's confirmation (X-Confirmed-By) and goes through relational/services.ts unchanged.
  'jobs:update',        // a job's due date, notes, reference and PO reference (never stage, values, discounts or lines)
  'invoices:create',    // create the invoice for a completed job (ensureInvoiceForJob: idempotent, one invoice per job)
  'purchasing:create',  // create a DRAFT purchase order from inventory items (cost and names from the inventory record)
  'purchasing:update',  // a PO's notes; approve or decline a DRAFT purchase order
  // Owner business workflows (migration 024, writeBusinessRoutes.ts) — same rules: owner-writer only, confirmed, idempotent.
  'quotes:status',      // mark a quote sent, approved or declined (never edit its lines, prices or discounts)
  'jobs:create',        // convert an approved quote to a job (convertQuoteToJob: SignaCore numbering + stock reservation)
  'invoices:cancel',    // cancel (void) an invoice with a reason — never a delete; the audit trail is kept
  'payments:create',    // record a received payment (EFT, Cash, Card, Cheque, Other) — never Credit, never a refund
  'creditnotes:create', // raise a credit note (customer notes linked to a customer)
  'suppliers:write',    // create a supplier / change its contact fields (never the bank account number)
  'inventory:adjust',   // adjust stock on hand by a confirmed number of units (never cost or selling price)
] as const;
export type Scope = (typeof KNOWN_SCOPES)[number];

/** Scopes a new client receives when none are named. Customer writes are opt-in only. */
export const DEFAULT_SCOPES: readonly Scope[] = [
  'customer:read',
  'product:read',
  'inventory:read',
  'pricing:read',
  'quote:read',
  'quote:create',
  'quote:update',
];

/** Every scope that writes anything. A read-only client may never hold one (also a DB CHECK, migration 018). */
export const WRITE_SCOPES: readonly Scope[] = ['customer:create', 'customer:update', 'quote:create', 'quote:update', 'jobs:update', 'invoices:create', 'purchasing:create', 'purchasing:update',
  'quotes:status', 'jobs:create', 'invoices:cancel', 'payments:create', 'creditnotes:create', 'suppliers:write', 'inventory:adjust'];

/** What `clientCli create-writer` may grant, and the only scopes an owner-writer client can hold (also a DB CHECK, 020). */
export const OWNER_WRITE_SCOPES: readonly Scope[] = ['jobs:update', 'invoices:create', 'purchasing:create', 'purchasing:update',
  'quotes:status', 'jobs:create', 'invoices:cancel', 'payments:create', 'creditnotes:create', 'suppliers:write', 'inventory:adjust'];

/** What `clientCli create-reader` grants when --scopes is omitted: read only, nothing that writes. */
export const OWNER_READ_SCOPES: readonly Scope[] = [
  'customer:read', 'product:read', 'inventory:read', 'pricing:read', 'quote:read',
  'sales:read', 'jobs:read', 'accounts:read', 'purchasing:read',
];

export function isWriteScope(s: string): boolean {
  return (WRITE_SCOPES as readonly string[]).includes(s);
}

/** Scopes that change Signacore master data (listed separately by the CLI). */
export const MASTER_DATA_WRITE_SCOPES: readonly Scope[] = ['customer:create', 'customer:update'];

export function isKnownScope(s: string): s is Scope {
  return (KNOWN_SCOPES as readonly string[]).includes(s);
}

/** Effective scopes: what is stored AND known. Unknown scopes grant nothing. */
export function effectiveScopes(stored: unknown): Scope[] {
  if (!Array.isArray(stored)) return [];
  return [...new Set(stored.map(String).filter(isKnownScope))];
}
