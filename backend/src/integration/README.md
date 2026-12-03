# Signacore Integration API — `/api/v1/integration`

Versioned server-to-server API for **integration clients**: machine identities that are
separate from dashboard users. The first client is **Sally**, Signacore's AI Sales Assistant.

* Off by default. Every route answers `503 INTEGRATION_DISABLED` until `INTEGRATION_API_ENABLED=true`.
* Separate from the dashboard's JWT login. An integration secret is accepted only here, and a JWT is never accepted here.
* No route deletes, sends, approves, declines or converts anything. None changes prices, discounts or setup fees, and none writes invoices, payments or purchasing, or touches HR or users. (The owner read endpoints below only read accounting and purchasing records.)
* The only master-data writes are **customer create** and **customer update** (allow-listed fields), and only for a client that was explicitly granted `customer:create` / `customer:update`.

## Authentication

```
X-Integration-Client: sally
Authorization: Bearer <secret>
Idempotency-Key: <8–100 chars>       (required on POST/PATCH)
X-Acting-For: <person in Sally>      (attribution only)
X-Confirmed-By: <person>             (only where a confirmation is required)
X-Request-Id: <id>                   (optional, echoed back)
```

Secrets are 384-bit random values. The database stores only their SHA-256 hash. Credentials are
read only from the headers above, never from the query string. A request with a query parameter
named `key`, `apikey`, `api_key`, `token`, `secret` or `access_token` (any letter case) is refused
with `400 CREDENTIALS_IN_URL`. In production, a request that did not arrive over HTTPS is refused
(`400 HTTPS_REQUIRED`, based on `X-Forwarded-Proto`, which Render's proxy sets). The rate limit is
120 requests per minute per client by default (`INTEGRATION_RATE_LIMIT_PER_MIN`).

Provision, rotate and revoke clients from the server shell. Sally belongs to Signacore
company code `2`. The CLI itself takes any company code, for future clients.

```
node dist/integration/clientCli.js create --client-id sally --name "Sally AI Sales Assistant" --company-code 2
node dist/integration/clientCli.js rotate --client-id sally
node dist/integration/clientCli.js revoke --client-id sally
node dist/integration/clientCli.js set-scopes --client-id sally --scopes customer:read,product:read
node dist/integration/clientCli.js add-scopes --client-id sally --scopes customer:create,customer:update
node dist/integration/clientCli.js list
```

`create` without `--scopes` grants `DEFAULT_SCOPES` (the read + draft-quote set). **Customer writes are never
granted by default**: an existing client (e.g. Sally) only gets them when a person runs, on the server shell
(`npm run integration:client -- …` is the same command through npm):

```
node dist/integration/clientCli.js add-scopes --client-id sally --scopes customer:create,customer:update
node dist/integration/clientCli.js list
```

Rotation is not needed for a scope change — the secret is untouched. To withdraw them again, run `set-scopes`
with the list you want to keep (e.g. `customer:read,product:read,inventory:read,pricing:read,quote:read,quote:create,quote:update`).

**Running the CLI from a workstation** (e.g. Windows PowerShell, with `DATABASE_URL` set to Render's *External*
database URL): the CLI uses its own connection (`cliDb.ts`), not the backend's shared pool, with a 15000 ms
connect timeout. Override it with `INTEGRATION_CLI_DB_CONNECT_TIMEOUT_MS` (whole milliseconds, 1000–120000; any
other value stops the CLI with an error). The backend server's own pool (`db/pool.ts`, 2000 ms) is unchanged.

## Scopes

The full list is in `scopes.ts`. A stored scope that the code doesn't know grants nothing.

| Scope | Allows |
|---|---|
| `customer:read` | Customer search and detail (no internal notes). Detail includes a `version` token |
| `customer:create` | Create a customer: allow-listed fields, duplicate check, idempotent. **Opt-in only** |
| `customer:update` | Change allow-listed fields of a customer with `expectedVersion`. **Opt-in only** |
| `product:read` | Inventory item and quick-rate search and detail |
| `inventory:read` | Stock on hand, reorder level, stock status |
| `pricing:read` | Selling price ex VAT (**never cost or margin**) |
| `quote:read` | Quotes in the client's own company |
| `quote:create` | **Draft** quotes only |
| `quote:update` | Lines, reference, PO ref, notes and valid-until on **draft quotes this client created** (no proforma, no job) |

## Data authority

The API uses the platform's existing double gate (`RELATIONAL_AUTHORITY_ENABLED=true` **and** the
`relational_cutover` row enabled):

* A section that is cut over is read from the `rel_*` tables.
* A section that isn't cut over is read from `platform_state` JSON.
* If a cutover row is enabled but the master switch is off, or a relational read fails, the API
  **refuses** (`503 SECTION_AUTHORITY_MISMATCH` / `SECTION_UNAVAILABLE`) rather than serve the frozen
  JSON copy.

Quote writes require `quotes` to be relational. They go through `relational/services.ts`
(`createQuote`, `updateQuoteWithJobSync`), used unchanged.

Customer writes require `customers` to be **platform_state** (JSON) authoritative — which it always is today:
`customers` is hard-blocked from relational cutover. If that ever changes, the API refuses customer writes
(`409 SECTION_NOT_WRITABLE`) instead of writing the frozen JSON copy.

## Endpoints

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/status` | any | Client, scopes, per-section authority, capabilities |
| GET | `/customers?q=` | customer:read | 2–100 chars. Matches name, contact, email, phone digits, VAT no. and id; ranked; max 25 |
| GET | `/customers/:id` | customer:read | Adds billing address and `version` |
| POST | `/customers` | customer:create | See below |
| PATCH | `/customers/:id` | customer:update | `{expectedVersion, companyName?, contactPerson?, email?, phone?, address?, vatNumber?, allowDuplicateOf?}` |
| GET | `/products?q=&category=&source=` | product:read | `ref` is `inv:<id>` or `qr:<id>`. Adds `pricing` with pricing:read and `stock` with inventory:read |
| GET | `/products/:ref` | product:read | |
| GET | `/inventory/:ref` | inventory:read | `in_stock` / `low` / `out_of_stock` / `not_tracked`. Reserved and available-to-promise are `null` (not modelled) |
| GET | `/pricing/:ref` | pricing:read | Sell price ex VAT, VAT 15%, `permittedDiscountPct: 0`, rules |
| GET | `/quotes?q=&status=&mine=true&externalRef=` | quote:read | Own company only |
| GET | `/quotes/:id` | quote:read | Lines, totals (`calculatedBy: "signacore"`), status, `rowVersion`, `editableByClient` |
| POST | `/quotes` | quote:create | See below |
| PATCH | `/quotes/:id` | quote:update | `{expectedVersion, lines?, reference?, poRef?, notes?, validUntil?}` |

### `POST /quotes`

```json
{
  "externalRef": "ENQ-00012",
  "customerId": "1712345678901",
  "lines": [{ "productRef": "inv:800001", "qty": 10, "pieces": 1, "description": "optional" }],
  "reference": "optional", "poRef": "optional", "notes": "optional", "validUntil": "YYYY-MM-DD",
  "allowAdditionalQuote": false
}
```

The server fills in everything else:

* **Customer and contact details** are copied from the Signacore customer record.
* **Unit prices** come from the product's `sell`. A product with no price is refused (`PRICE_NOT_SET`).
* **Status** is always `draft`. **Company** is the client's company.
* **Prepared by** is "Sally (AI Sales Assistant)".
* **Quote date** is today in South Africa.
* **Notes** end with `[Sally ref <externalRef> · request <Idempotency-Key>]`. This marker is used for crash recovery.

Any `unitPrice`, `price`, `total`, `vat`, `discountPct`, `setupFee`, `status`, `companyCode` and similar
field is refused (`403 FIELD_NOT_PERMITTED`).

**Duplicate guard.** If this client already has an open quote for the same `externalRef`, the request is refused with `409 DUPLICATE_QUOTE`. `allowAdditionalQuote: true` overrides this, but also needs `X-Confirmed-By`.

**Idempotency**
* Same key and same body: the stored response is replayed (`Idempotent-Replayed: true`).
* Same key with a different body: `422 IDEMPOTENCY_KEY_REUSED`.
* Still processing: `409 IDEMPOTENCY_IN_PROGRESS`. This is also the answer when another request
  released the key at the same moment. A request only goes ahead when its own insert reserved the
  key. Retry with the same key.
* Stuck for more than 2 minutes: the quote is found by its full notes marker
  (`[Sally ref <externalRef> · request <key>]`). It is then returned, and the ownership record is
  restored if it was missing. If no quote with that marker can be found, recovery cannot show that
  the original request created a quote. The stuck key is then released and the request is
  attempted again. Absence of the marker is evidence, not proof (see the warning below).
* An update (`PATCH`) that committed but whose response could not be read back still completes
  the key, with `{"quote": {"id": …}, "partial": true}`. The key is never released after a
  committed write, so a same-key retry replays that response instead of updating again. Fetch the
  quote with `GET /quotes/:id` to see its current state.
* If the quote was created but recording Sally's ownership failed, the key stays in progress
  (it is never released). A same-key retry gets `409` at first, and recovery restores ownership
  after 2 minutes.

A retry with the **same** `Idempotency-Key` does not create a second quote, as long as the
notes marker is still in the quote. If someone removes the marker in Signacore before a stuck
request is recovered, a retry can create the quote again. A request with a **different** key
for the same `externalRef` is stopped by the duplicate guard above. That guard only sees quotes
whose ownership was recorded.

### `POST /customers` and `PATCH /customers/:id`

```json
{
  "externalRef": "SAL-C-0012",
  "companyName": "Protea Bakery", "contactPerson": "Anelda", "email": "anelda@protea.co.za",
  "phone": "021 555 0199", "address": "9 Main Road, Paarl", "vatNumber": "4999999999",
  "allowDuplicateOf": []
}
```

These are exactly the fields of the dashboard's customer form (`AddEditCustomerModal`): Company / Trading
Name (required), Contact Person, VAT Number, Email Address, Telephone (`tel` in storage, `phone` here) and
Address. There is no account number, status, separate billing address or payment terms in the live model.

* **Storage.** The record is written to `platform_state.data.customers` in the dashboard's own shape
  (`id: Date.now()`, blanks as `""`, `notes: ""`). The `platform_state` row is locked, the previous state is
  copied to `platform_state_backups` first (a failed backup aborts the write), only the `customers` array is
  replaced and `updated_at` is bumped (so a dashboard tab with a stale copy gets its normal 409).
* **Never written:** `notes` (internal), `id`, status or any company field → `403 FIELD_NOT_PERMITTED`.
  Unknown fields → `400`. No delete, merge or re-id route exists.

**Validating live:** because there is no customer delete (here or in the dashboard UI), a customer created
during validation stays. Use one deliberately named internal customer that may remain (for example
"SIGNACORE INTERNAL TEST - SALLY") and reuse it, or validate `PATCH` only against an existing designated
internal/test customer. There is no `customer:delete` scope.
* **Duplicates are never merged.** A customer sharing an exact normalised company name, email, VAT number
  or phone (last 9 digits) with an existing one is refused with `409 POSSIBLE_DUPLICATE` and
  `details.candidates` (each with `matchedOn`). The caller asks a person to pick the existing customer, or
  repeats the request with **every** candidate id in `allowDuplicateOf` plus `X-Confirmed-By`.
* **Concurrency (update).** `expectedVersion` is the `version` from the last read (a hash of the id and the
  allow-listed fields). If it differs → `409 STALE_VERSION`. A customer id shared by two historical records
  is never edited (`409 AMBIGUOUS_CUSTOMER_ID`).
* **Idempotency.** As for quotes. A create's ownership row in `integration_records` (record_type
  `customer`, with the Idempotency-Key) is written in the **same transaction** as the customer, so a request
  stuck in progress is recovered exactly from it. A stuck update is treated as applied only if the record
  already holds exactly the requested values.
* **Company boundary.** Signacore customers are shared by all companies (the record has no company field);
  quotes, which are company-scoped, are unaffected by customer writes.

## Owner read access — `/api/v1/integration/read/*` (CORE-AGENTS)

A **read-only, multi-company** view of the operational and accounting records the owner sees in the dashboard,
for CORE-AGENTS (Abe, Donald, Teddy). Added by migration `018_integration_read_clients.sql`.

**The credential.** A *reader* is a separate integration client made with `create-reader`. It is read-only in three
places: the database (`CHECK` constraints refuse a write scope on a read-only client, and refuse multi-company access on
any client that is not read-only), authentication (write scopes are dropped and every non-GET request is answered
`403 READ_ONLY_CLIENT`) and the read router (anything but GET is `405 READ_ONLY_ENDPOINT`). Sally's client is unchanged:
it stays single-company and gains none of the new scopes.

```
node dist/integration/clientCli.js create-reader --client-id core-agents --name "CORE-AGENTS (owner read)" --companies 1,2,4
node dist/integration/clientCli.js set-companies --client-id core-agents --companies 1,2      # narrow or widen the grant
node dist/integration/clientCli.js set-scopes   --client-id core-agents --scopes sales:read,jobs:read,inventory:read
node dist/integration/clientCli.js rotate       --client-id core-agents
node dist/integration/clientCli.js revoke       --client-id core-agents
```

Without `--scopes`, a reader gets `OWNER_READ_SCOPES`. Each company code is checked against `rel_companies`.

**Companies.** Every list, search, summary and record request is limited to the client's companies. `?company=1,2`
narrows the set; a code outside the grant is refused with `403 COMPANY_NOT_AUTHORISED`, never trimmed or widened. A
record ID or number from another company is `404`. When a document number exists in two companies (quote and invoice
numbers are per company), a request without `?company=` is `409 AMBIGUOUS_REFERENCE`.

A record with no company tag belongs to Signacore (code `2`), as in the dashboard (`belongsToUserCompany`). It is
returned with `companyTagged: false`. Customers, suppliers and inventory are shared and carry no company.

**Same numbers as the dashboard.** Records are read through `loadSection` (relational when cut over, JSON otherwise,
refusal when inconsistent). The totals, VAT, discount, deposit, paid, outstanding, overdue and settlement status are
calculated by `money.ts`, which ports the `index.html` functions on the backend's cents helpers. The test checks these
results against the `index.html` originals.

**Never invented.** SignaCore does not record when a quote was sent, quote revisions, installation or delivery dates,
goods received, an expected arrival, or reserved stock. Those fields are `null`. "Paid" comes only from payment records
or SignaCore's own stored status.

**Never returned.** Supplier account numbers and notes, customer internal notes, users, password hashes, employees,
payroll, bank transactions and the chart of accounts.

| Scope | Endpoints |
|---|---|
| any read scope | `GET /read/companies`, `/read/sections`, `/read/summary` (each part needs its own scope), `/read/capabilities` |
| `customer:read` | `/read/customers` |
| `sales:read` | `/read/quotes`, `/read/quotes/:ref`, `/read/enquiries` |
| `jobs:read` | `/read/jobs`, `/read/jobs/:ref` (both include the Job Material List; the detail adds job lines, the cost breakdown and the estimate) |
| `accounts:read` | `/read/invoices`, `/read/invoices/:ref`, `/read/payments`, `/read/credit-notes`, `/read/receivables`, `/read/bills` |
| `purchasing:read` | `/read/suppliers`, `/read/purchase-orders` (`items=true` adds lines), `/read/purchase-orders/:ref`, `/read/supplier-prices?item=`, `/read/material-orders`; adds cost to `/read/inventory` |
| `inventory:read` | `/read/inventory` (sell price with `pricing:read`) |

**Lists and filters.**
- Every list accepts `page`, `limit` (≤ 200), `q`, `status`, `from`/`to` (YYYY-MM-DD) and `company`. Some lists also accept `updatedSince`, but it is applied only where SignaCore keeps per-record timestamps, which means relational sections only; the response says when it was not applied.
- Extra filters by list:
  - jobs: `stage`, `pastDue=true`;
  - invoices: `overdue`, `outstanding`, `includeVoid`;
  - inventory: `lowStock`, `includeInactive`.

Every response carries `dataSource` and `sectionUpdatedAt` per section, plus `asOf`.

**Historical purchase orders.** These are not migrated to the relational tables (backfill PASS 6). The PO list follows
the dashboard. When purchase orders are relational, `/read/supplier-prices` also includes the pre-migration PO lines,
each labelled `source: "legacy_json"`.

Tests: `npm run test:integration-read`. It runs the same dataset under JSON and relational authority and checks that
both give the same answers.

### Job Material Lists (`/read/jobs`, `/read/jobs/:ref`)

Each job carries `materialList`, read from `job.breakdown.material_list` — the same record the Job Material List tab saves.

- `state`: `saved` (a list with lines), `saved_empty` (a list was saved with nothing in it), `none` (never saved), or
  `unreadable` (something is stored but it is not a list; the dashboard shows that as empty).
- `effective` says what the dashboard shows: `saved`, `saved_empty`, `estimate` (detail only), `estimate_on_detail`
  (list view: nothing saved, the estimate is on the detail) or `none`.
- `saved.lines`: each row with its key, material, `kind`, `qty` and `qtyUnit` (`sheets`, `m` or `units`), sheet or roll
  dimensions in metres and `areaM2`, plus the free-text "other" lines with their description and size.
  `saved.ignoredEntries` lists stored entries the dashboard does not show (unknown rows, zero quantities, blank lines).
  `stored` is the stored value as saved.
- `estimate` (detail only, and only when nothing is saved): the dashboard's automatic list, worked out by the
  dashboard's own `sgrAutoMaterialList` (loaded from `index.html` at runtime, so the two cannot drift). It is labelled
  ESTIMATED and its `basis` says which lines it used (the job's, or its quote's when the job has none), how many were
  linked to stock items or complete products, and that service lines are left out. `calculation.version` identifies
  the rules used; `calculation.available` is false when `index.html` cannot be found (set `SIGNACORE_INDEX_HTML`).
- Material List lines are not linked to stock items in SignaCore (`stockItemRef` is always null), so any comparison
  with stock is the caller's own matching.

The job detail also returns `lines` (the job's own lines, with dimensions and units) and `costBreakdown` (the numeric
cost categories on the job).

### Materials to Order (`/read/material-orders`, `purchasing:read`)

One record per material and scope, from the `materialOrders` section the Purchase Orders page keeps. The scope comes
from the record id: `h:` is Holdings (company 1), `s:` is shared by every other company.

- `orderedByJob` lists the quantity ticked as ordered for each job, with the job number and company. Only jobs of
  companies the credential may read are shown; the rest are counted in `orderedEntriesWithheld`.
- The supplier, adjustment, ordered date and manual-line details belong to the whole scope, so they are returned only
  when the credential may read every company in that scope; otherwise `scopeFieldsWithheld` says why.
- Who ticked it is never returned. Records with no scope in their id are not returned and are counted in `notes`.
- Filters: `q`, `company`, `job`, `supplier`, `scope` (`signacore` or `holdings`), with `page` and `limit`.

### Capabilities (`/read/capabilities`, any read scope)

Describes every read type: list and detail paths, required scope (and whether this credential holds it), filters,
pagination, company scoping, fields and types, relationships, plus `apiVersion`, `schemaVersion` and the Material
List rules version. It is built from `readCatalog.ts`, and `npm run test:integration-materials` checks it against the
real routes (every path answers, every returned field is described, every described field is returned, and the scope
is enforced).

**Saves.** `materialOrders` is a protected platform-state section, like quotes and jobs: a save that sends some of its
records updates those records and keeps the others, and a record is removed only when the save lists it in
`_deletedIds` (the dashboard never deletes these records). As with the other protected sections, changing an existing
record from a stale tab is refused with `409 stale_revision` instead of overwriting the newer copy.

Tests: `npm run test:integration-materials` (same `*_test` database rules).

## Owner write access — `/api/v1/integration/write/*` (CORE-AGENTS confirmed changes)

Added with `database/migrations/020_integration_owner_writers.sql`. Only an **owner-writer** client may call these
routes; Sally and the read-only CORE-AGENTS reader get `403 NOT_OWNER_WRITER`, and an owner-writer is refused
everywhere except `/write/*` and `/status` (`403 OWNER_WRITER_ONLY`). Each route calls `relational/services.ts` — the
same services, validation, numbering, transactions and `row_version` concurrency as the dashboard.

| Route | Scope | What it does |
|---|---|---|
| `GET /write/capabilities` | – | Scopes, write companies, and whether each section is relational |
| `GET /write/jobs/:id` | any (owner-writer) | Writable fields and `rowVersion` |
| `PATCH /write/jobs/:id` | `jobs:update` | `dueDate`, `notes`, `reference`, `poRef` only (no stage, prices or customer) |
| `POST /write/jobs/:id/invoice` | `invoices:create` | `ensureInvoiceForJob` — completed jobs only; idempotent; never sends |
| `GET /write/purchase-orders/:id` | any (owner-writer) | Writable fields and `rowVersion` |
| `POST /write/purchase-orders` | `purchasing:create` | A **DRAFT** PO from inventory items; names and costs from the inventory records (a caller cost is refused); SignaCore's PO number |
| `PATCH /write/purchase-orders/:id` | `purchasing:update` | `notes`; status `draft → approved \| declined` only |
| `GET /write/quotes/:id` | any (owner-writer) | Quote number, company, customer, status, total and `rowVersion` |
| `PATCH /write/quotes/:id/status` | `quotes:status` | `draft → sent`; `draft\|sent → approved \| declined` (never lines, prices or discounts) |
| `POST /write/quotes/:id/convert-to-job` | `jobs:create` | `convertQuoteToJob` — SignaCore job number and stock reservation; `expectedVersion` |
| `POST /write/quotes/:id/invoice` | `invoices:create` | `createInvoiceFromQuote` — reuses an existing invoice; never sends |
| `GET /write/invoices/:id` | any (owner-writer) | Status, payable, paid, outstanding and `rowVersion` |
| `POST /write/invoices/:id/cancel` | `invoices:cancel` | `cancelInvoice` with a required `reason` — never deletes; refused where the dashboard refuses (e.g. paid) |
| `GET /write/payment-owners/:type/:id` | any (owner-writer) | Chain payment position of an invoice, job or quote plus a `stateToken` |
| `POST /write/payments` | `payments:create` | `recordPayment` — EFT, Cash, Card, Cheque or Other (never Credit); needs `expectedState` = the `stateToken` reviewed |
| `GET /write/credit-notes/:id` | any (owner-writer) | Amount, used, refunded, remaining |
| `POST /write/credit-notes` | `creditnotes:create` | `createCreditNote` — `customerRef` required for customer notes; `reason` required |
| `GET /write/suppliers/:id` | any (owner-writer) | Contact fields and `rowVersion` (never the bank account number) |
| `POST /write/suppliers`, `PATCH /write/suppliers/:id` | `suppliers:write` | Allow-listed contact fields; a same-name supplier answers `409 POSSIBLE_DUPLICATE` |
| `GET /write/inventory/:id` | any (owner-writer) | Stock on hand, reorder level and `rowVersion` |
| `POST /write/inventory/:id/adjust` | `inventory:adjust` | `adjustInventoryStock` by `delta` with a `reason`; never below zero; never cost or price |

Every mutation needs `Idempotency-Key`, `X-Confirmed-By` (428 `CONFIRMATION_REQUIRED` without it) and, where a record
changes, `expectedVersion` (409 `STALE_VERSION` when it moved). A company outside the client's `write_company_codes`
answers 404. A retried request with the same `Idempotency-Key` replays its first result before any state check, so a
payment or cancellation that already went through is reported as done and never repeated; a payment is also bound to
the `stateToken` the owner reviewed, so even a lost key record cannot record it twice. Nothing here deletes, sends
documents or emails, applies credit, changes prices, discounts, costs, customers or users, or runs caller SQL. All
requests are audited like the rest of the integration API (`confirmed_by` holds the owner approval).

The business-workflow routes and their scopes were added with `database/migrations/024_integration_owner_business_writes.sql`
(`writeBusinessRoutes.ts`). An existing owner-writer keeps its four original scopes until a person grants the new ones
with `add-scopes` (below). `add-scopes` keeps every scope the client already holds; `set-scopes` REPLACES the whole
list, so use it only to withdraw scopes, naming every scope that should remain.

Set-up (after deploying the backend and running migrations 020 and 024):

```
node dist/integration/clientCli.js create-writer --client-id core-agents-writer --name "CORE-AGENTS (owner writes)" --companies 2
node dist/integration/clientCli.js set-write-companies --client-id core-agents-writer --companies 2,4
node dist/integration/clientCli.js list                                   # note the writer's current scopes first
node dist/integration/clientCli.js add-scopes --client-id core-agents-writer --scopes quotes:status,jobs:create,invoices:cancel,payments:create,creditnotes:create,suppliers:write,inventory:adjust
node dist/integration/clientCli.js revoke --client-id core-agents-writer        # switch it off at any time
```

The secret is printed once; put it only in Render on the core-agents web service, in
`SIGNACORE_OWNER_WRITER_CLIENT_ID` and `SIGNACORE_OWNER_WRITER_API_KEY` (switch: `SIGNACORE_OWNER_WRITES_ENABLED`).
Do not reuse `SIGNACORE_WRITE_*`: those hold the existing draft-quote client, which an owner-writer cannot replace. Tests: `npm run test:integration-write` (needs a migrated `*_test` database).

## Errors

`{ "error": { "code": "…", "message": "…", "details": { … } } }`

| Code | Status |
|---|---|
| `UNAUTHENTICATED` | 401 |
| `FORBIDDEN_SCOPE`, `FIELD_NOT_PERMITTED`, `NOT_OWNED` | 403 |
| `NOT_FOUND` | 404 |
| `VALIDATION_ERROR` | 400 |
| `UNKNOWN_PRODUCT`, `UNKNOWN_CUSTOMER`, `PRICE_NOT_SET`, `PRODUCT_INACTIVE`, `BUSINESS_RULE`, `IDEMPOTENCY_KEY_REUSED` | 422 |
| `DUPLICATE_QUOTE`, `STALE_VERSION`, `QUOTE_NOT_EDITABLE`, `SECTION_NOT_RELATIONAL`, `IDEMPOTENCY_IN_PROGRESS`, `POSSIBLE_DUPLICATE`, `AMBIGUOUS_CUSTOMER_ID`, `SECTION_NOT_WRITABLE` | 409 |
| `IDEMPOTENCY_KEY_REQUIRED`, `CONFIRMATION_REQUIRED` | 428 |
| `RATE_LIMITED` | 429 |
| `INTEGRATION_DISABLED`, `SECTION_UNAVAILABLE`, `SECTION_AUTHORITY_MISMATCH`, `UNAVAILABLE` | 503 |

## Audit

While the API is enabled, every request that reaches the integration router writes one row to
`integration_audit`, whether it is authenticated or not. A body that fails JSON parsing is
rejected by the app's global body parser before it reaches the router, so it is not audited. That includes rejected, denied and
unknown-endpoint requests. The row is written when the response finishes. Audit writes are
best effort: a failure is logged, not returned to the caller. Requests answered
`503 INTEGRATION_DISABLED` while the API is switched off are **not** audited. Each row records the client, request id, operation, target, outcome
(`success` / `denied` / `rejected` / `error` / `replayed`), HTTP status, error code, acting-for, confirmed-by and
idempotency key. It never records bodies or secrets. The quotes themselves show
"Prepared by: Sally (AI Sales Assistant)".

## Tests

`npm run test:integration-api` and `npm run test:integration-customers` need `DATABASE_URL` set to a
migrated `*_test` database (including migration 017). They refuse any other database. The suite has the original 95 checks, plus regression checks for the
idempotency acquisition race, `editableByClient` on quotes with a proforma, ownership recovery
after a failed ownership record, and mixed-case credential query keys.
