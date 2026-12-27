-- PostgreSQL: optional data backfill, no schema change. Earlier secret-set events have no
-- environment ID. A set never changes its environment, so a set that still exists supplies it.
BEGIN;
DO $$
DECLARE deployment_schema text := nullif(current_setting('secfn.migration_schema', true), '');
BEGIN
  IF deployment_schema IS NULL THEN
    SELECT n.nspname INTO STRICT deployment_schema
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'secfn_audit_events' AND c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema');
  END IF;
  EXECUTE format('UPDATE %1$I.secfn_audit_events e SET environment_id = s.environment_id FROM %1$I.secfn_secret_sets s
    WHERE e.environment_id IS NULL AND s.environment_id IS NOT NULL AND e.resource LIKE ''secret-set:%%''
      AND s.id = e.metadata::jsonb->>''setId'' AND s.namespace_id = e.namespace_id
      AND s.tenant_id IS NOT DISTINCT FROM e.tenant_id', deployment_schema);
END $$;
COMMIT;
