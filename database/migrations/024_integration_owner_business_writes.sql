-- 024 — Owner-writer business workflows (CORE-AGENTS confirmed actions, writeBusinessRoutes.ts).
--
-- Widens the owner-writer scope CHECKs from migration 020 to the seven new owner write scopes:
--   quotes:status, jobs:create, invoices:cancel, payments:create, creditnotes:create, suppliers:write, inventory:adjust
-- The rules are unchanged: a read-only client holds no write scope, an owner-writer holds ONLY owner write scopes, and
-- owner write scopes exist only on owner-writers (Sally and the CORE-AGENTS reader can never be given them).
--
-- Nothing is granted here. An existing owner-writer gets a new scope only when a person runs
--   clientCli add-scopes --client-id <clientId> --scopes <scope,scope>   (keeps its existing scopes;
--   set-scopes would REPLACE the whole list)
-- Additive and idempotent: constraints are dropped and re-created with the wider list; no data changes.

DO $$
DECLARE
  owner_scopes text[] := ARRAY['jobs:update','invoices:create','purchasing:create','purchasing:update',
                               'quotes:status','jobs:create','invoices:cancel','payments:create','creditnotes:create',
                               'suppliers:write','inventory:adjust'];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_integration_clients_read_only_no_writes') THEN
    ALTER TABLE integration_clients DROP CONSTRAINT ck_integration_clients_read_only_no_writes;
  END IF;
  EXECUTE format('ALTER TABLE integration_clients ADD CONSTRAINT ck_integration_clients_read_only_no_writes
    CHECK (NOT read_only OR NOT (scopes && (ARRAY[''quote:create'',''quote:update'',''customer:create'',''customer:update'']::text[] || %L::text[])))', owner_scopes);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_integration_clients_owner_writer_scopes') THEN
    ALTER TABLE integration_clients DROP CONSTRAINT ck_integration_clients_owner_writer_scopes;
  END IF;
  EXECUTE format('ALTER TABLE integration_clients ADD CONSTRAINT ck_integration_clients_owner_writer_scopes
    CHECK (NOT owner_writer OR (NOT read_only AND scopes <@ %L::text[]))', owner_scopes);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_integration_clients_owner_scopes_need_writer') THEN
    ALTER TABLE integration_clients DROP CONSTRAINT ck_integration_clients_owner_scopes_need_writer;
  END IF;
  EXECUTE format('ALTER TABLE integration_clients ADD CONSTRAINT ck_integration_clients_owner_scopes_need_writer
    CHECK (owner_writer OR NOT (scopes && %L::text[]))', owner_scopes);
END $$;
