/**
 * zero-inventory-reorder-levels.ts — MANUAL, one-off data update (2026-11-30).
 *
 * WHAT IT DOES
 *   Sets the Reorder Level of every inventory item (rel_inventory_items.
 *   reorder_level, shown in the dashboard as "Reorder Level" / "Reorder At")
 *   to 0. Nothing else. Items already at 0 are left alone. Active and inactive
 *   (soft-deleted) items are both set, so a reactivated item also shows 0; the
 *   report lists them separately.
 *
 * WHAT IT WRITES (only with --apply and the exact --confirm text; ONE transaction)
 *   1. one platform_state_backups row holding, for every item about to change:
 *      id, source_id, sku, name, is_active, the OLD reorder_level, row_version
 *      (so the old levels can be put back if ever needed);
 *   2. for each of those items:
 *        UPDATE rel_inventory_items
 *           SET reorder_level = 0, row_version = row_version + 1, updated_at = NOW()
 *         WHERE id = <id> AND row_version = <seen> AND reorder_level = <old seen>
 *      — the same shape services.ts's updateInventoryItem uses, so open
 *      browsers pick the change up through the normal freshness check.
 *   If any single update matches no row (someone edited that item meanwhile)
 *   the whole transaction is rolled back and nothing is written.
 *
 *   It NEVER writes sku, name, category, unit, cost, sell, stock, supplier,
 *   is_active or legacy_data, and never touches Quick Rates, quotes, jobs or
 *   invoices. There is no INSERT other than the backup row, and no DELETE
 *   anywhere in this file.
 *
 * SAFETY
 *   * Without --apply everything runs inside BEGIN TRANSACTION READ ONLY.
 *   * Uses DATABASE_URL only; no credentials in this file.
 *   * Not referenced by npm start, npm run migrate or npm run build — Render
 *     never runs it.
 *   * --apply refuses if the "inventory" relational cutover is not enabled
 *     (the dashboard would then not be reading this table).
 *   * Running it again after a successful apply finds nothing to change.
 *
 * USAGE (from backend/, DATABASE_URL set)
 *   npm run zero:inventory-reorder                      # dry run, lists every item
 *   npm run zero:inventory-reorder -- --apply --confirm="SET <n> REORDER LEVELS TO 0"
 *   options: --connect-timeout=SECONDS (5-300, default 30)
 */
import { Client } from 'pg';
import { resolveSsl, describeConnectionError } from '../db/ssl';

export interface DbItem { id: string | number; source_id: string; sku: string | null; name: string; reorder_level: string | number | null; is_active: boolean; row_version: number }
export interface Change { id: string | number; source_id: string; sku: string | null; name: string; isActive: boolean; oldReorder: string; rowVersion: number }
export interface Plan { changes: Change[]; alreadyZero: number; dbCount: number }

const norm = (v: unknown): string => String(v == null ? '' : v).trim();

/** Pure: decide what would change. Never touches the database. */
export function buildPlan(db: DbItem[]): Plan {
  const plan: Plan = { changes: [], alreadyZero: 0, dbCount: db.length };
  for (const r of db) {
    const n = Number(r.reorder_level);
    if (r.reorder_level != null && Number.isFinite(n) && n === 0) { plan.alreadyZero++; continue; }
    plan.changes.push({ id: r.id, source_id: r.source_id, sku: r.sku, name: r.name, isActive: r.is_active !== false,
      oldReorder: String(r.reorder_level), rowVersion: r.row_version });
  }
  return plan;
}

export function confirmText(plan: Plan): string { return `SET ${plan.changes.length} REORDER LEVELS TO 0`; }

type Q = { query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export async function readDb(client: Q): Promise<DbItem[]> {
  const res = await client.query(
    `SELECT id, source_id, COALESCE(sku, legacy_data->>'sku') AS sku, name,
            reorder_level::text AS reorder_level, is_active, row_version
       FROM rel_inventory_items ORDER BY id`
  );
  return res.rows as DbItem[];
}

export async function inventoryCutoverEnabled(client: Q): Promise<boolean> {
  const res = await client.query(`SELECT enabled FROM relational_cutover WHERE section = 'inventory'`);
  return !!(res.rows[0] && res.rows[0].enabled === true);
}

/** The writes. Caller owns BEGIN / COMMIT / ROLLBACK. Throws if any row moved. */
export async function applyPlan(client: Q, plan: Plan, source: string): Promise<{ backupId: any; updated: number }> {
  const payload = { case: 'every inventory item reorder_level set to 0 (2026-11-30)', count: plan.changes.length, items: plan.changes };
  const serialized = JSON.stringify(payload);
  const b = (await client.query(
    `INSERT INTO platform_state_backups (data, reason, data_size_bytes, source, record_counts)
     VALUES ($1::jsonb, $2, $3, $4, $5::jsonb) RETURNING id, created_at`,
    [serialized, 'before-zero-inventory-reorder-levels-2026-11-30', Buffer.byteLength(serialized, 'utf8'), source,
     JSON.stringify({ inventory: plan.changes.length })]
  )).rows[0];
  let updated = 0;
  for (const c of plan.changes) {
    const res = await client.query(
      `UPDATE rel_inventory_items SET reorder_level = 0, row_version = row_version + 1, updated_at = NOW()
        WHERE id = $1 AND row_version = $2 AND reorder_level = $3::numeric`,
      [c.id, c.rowVersion, c.oldReorder]
    );
    if ((res.rowCount ?? 0) !== 1) throw new Error(`item ${c.sku || '(no SKU)'} (id ${c.id}) changed while this was running — everything rolled back, nothing written.`);
    updated++;
  }
  return { backupId: b.id, updated };
}

const log = (s = ''): void => console.log(s);
const one = (s: string, n = 90): string => { const t = String(s || '').replace(/\s*\n\s*/g, ' ⏎ '); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const fmt = (v: string): string => { const n = Number(v); return Number.isFinite(n) ? String(n) : v; };

function report(plan: Plan): void {
  const act = plan.changes.filter((c) => c.isActive), inact = plan.changes.filter((c) => !c.isActive);
  log(`database items ${plan.dbCount}   already at 0 (untouched) ${plan.alreadyZero}`);
  log(`   to set to 0   ${plan.changes.length}  (${act.length} active, ${inact.length} inactive)`);
  const list = (title: string, cs: Change[]) => {
    if (!cs.length) return;
    log(''); log(title);
    for (const c of cs) log(`- ${norm(c.sku || '(no SKU)').padEnd(22)} ${fmt(c.oldReorder).padStart(8)} -> 0   ${one(c.name, 80)}`);
  };
  list('TO SET TO 0 — ACTIVE (shown in Inventory):', act);
  list('TO SET TO 0 — INACTIVE (removed items, hidden in Inventory):', inact);
}

async function connect(timeoutMs: number, attempts: number): Promise<Client> {
  const url = process.env.DATABASE_URL as string;
  let last: any = null;
  for (let i = 1; i <= attempts; i++) {
    const client = new Client({ connectionString: url, ssl: resolveSsl(url), connectionTimeoutMillis: timeoutMs, keepAlive: true, keepAliveInitialDelayMillis: 10000 });
    client.on('error', (e) => { console.error('[db] connection error: ' + (e && e.message ? e.message : e)); });
    const t0 = Date.now();
    try { await client.connect(); log(`connected in ${Date.now() - t0} ms (attempt ${i} of ${attempts})`); return client; }
    catch (err: any) {
      last = err;
      log(`connection attempt ${i} of ${attempts} failed after ${Date.now() - t0} ms: ${err && err.message ? err.message : err}`);
      await client.end().catch(() => undefined);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw new Error(`could not connect to the database after ${attempts} attempts.\n   ${describeConnectionError(last)}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (n: string): string | undefined => { const a = argv.find((x) => x.startsWith(n + '=')); return a ? a.slice(n.length + 1) : undefined; };
  const APPLY = argv.includes('--apply');
  const confirm = arg('--confirm');
  const tSec = Math.min(300, Math.max(5, Number(arg('--connect-timeout')) || 30));

  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set.'); process.exitCode = 1; return; }
  let client: Client | null = null; let inTx = false;
  try {
    log(`zero-inventory-reorder-levels — ${APPLY ? 'APPLY' : 'DRY RUN'}`);
    client = await connect(tSec * 1000, 3);
    const who = (await client.query('SELECT current_database() AS db, NOW() AS at')).rows[0];
    await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY'); inTx = true;
    log(`database ${who.db}   at ${who.at}${APPLY ? '' : '   (transaction is READ ONLY)'}`);

    const cutover = await inventoryCutoverEnabled(client);
    log(`inventory relational cutover: ${cutover ? 'ENABLED (dashboard reads rel_inventory_items)' : 'NOT enabled'}`);
    log('');

    const db = await readDb(client);
    if (db.length === 0) throw new Error('rel_inventory_items is empty — inventory is not stored relationally here. Nothing to do.');
    const plan = buildPlan(db);
    report(plan);
    log('');
    const required = confirmText(plan);

    if (!APPLY) {
      await client.query('ROLLBACK'); inTx = false;
      log('DRY RUN — nothing was written (READ ONLY transaction).');
      if (!cutover) log('NOTE: the inventory cutover is not enabled, so --apply will refuse.');
      if (plan.changes.length) { log('To apply:'); log(`   npm run zero:inventory-reorder -- --apply --confirm="${required}"`); }
      else log('Nothing to change — every item is already at 0.');
      return;
    }
    if (!cutover) throw new Error('the "inventory" relational cutover is not enabled — the dashboard is not reading rel_inventory_items. Nothing written.');
    if (plan.changes.length === 0) { await client.query('ROLLBACK'); inTx = false; log('Nothing to change — nothing written.'); return; }
    if (confirm !== required) throw new Error(`--confirm must be exactly "${required}". Nothing written.`);

    const res = await applyPlan(client, plan, 'src/scripts/zero-inventory-reorder-levels.ts (manual run)');
    await client.query('COMMIT'); inTx = false;
    log(`BACKUP   platform_state_backups id ${res.backupId}`);
    log(`UPDATED  ${res.updated} item(s): reorder level -> 0. Nothing else was changed.`);
  } catch (err: any) {
    if (client && inTx) await client.query('ROLLBACK').catch(() => undefined);
    console.error('STOPPED: ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  } finally {
    if (client) await client.end().catch(() => undefined);
  }
}

if (require.main === module) { void main(); }
