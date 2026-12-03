-- Run as the expected object owner after all post-data has loaded, while the
-- named restore database is inaccessible to applications. Keep --no-acl.
\set ON_ERROR_STOP on
BEGIN;
\if :{?restore_owner}
SET LOCAL ROLE :"restore_owner";
\endif
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
SELECT set_config('hd.restore_database', :'restore_database', true) AS target_setting,
       set_config('hd.staff_catalog_restricted_role', :'restricted_role', true) AS role_setting \gset

DO $staff_restore$
DECLARE
    migration constant bigint := 1794182400067;
    migration_hash constant text := 'bd458f2bc8d7a1e181e6771c56442a1d3f8af77d884878d7e6338795f2f933d6';
    procedures constant oid[] := ARRAY[
        to_regprocedure('public.insert_staff_catalog_publication()'),
        to_regprocedure('public.insert_staff_catalog_localization()'),
        to_regprocedure('public.fill_staff_catalog_inputs(uuid,integer)')
    ];
    publication_input constant oid := to_regprocedure('public.staff_catalog_publication_input(jsonb)');
    localization_input constant oid := to_regprocedure('public.staff_catalog_localization_input(jsonb,jsonb)');
    publications constant oid := to_regclass('public.staff_catalog_publications');
    localizations constant oid := to_regclass('public.staff_catalog_localizations');
    owner_oid oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
    restricted oid;
    entries integer := 0;
    matches integer := 0;
    later_entry boolean := false;
BEGIN
    IF current_database() <> current_setting('hd.restore_database') THEN
        RAISE EXCEPTION '0067 ACL recovery database mismatch';
    END IF;
    IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
        SELECT count(*) FILTER (WHERE created_at=migration),
               count(*) FILTER (WHERE created_at=migration AND hash=migration_hash),
               coalesce(bool_or(created_at>migration), false)
          INTO entries, matches, later_entry FROM drizzle.__drizzle_migrations;
    END IF;
    IF entries=0 AND publications IS NULL AND localizations IS NULL
       AND publication_input IS NULL AND localization_input IS NULL
       AND NOT EXISTS (SELECT FROM unnest(procedures) AS f(id) WHERE id IS NOT NULL)
       AND NOT later_entry THEN
        PERFORM set_config('hd.staff_catalog_acl_result', 'not-applicable', true);
        RETURN;
    END IF;
    IF entries<>1 OR matches<>1 OR publications IS NULL OR localizations IS NULL
       OR publication_input IS NULL OR localization_input IS NULL
       OR array_position(procedures, NULL::oid) IS NOT NULL THEN
        RAISE EXCEPTION '0067 ACL recovery ledger or schema mismatch';
    END IF;
    IF EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
               AND (backend_type='client backend' OR backend_type IS NULL)) THEN
        RAISE EXCEPTION '0067 ACL recovery requires an isolated database without application sessions';
    END IF;
    SELECT oid INTO restricted FROM pg_roles
      WHERE rolname::text=current_setting('hd.staff_catalog_restricted_role') AND NOT rolsuper;
    IF restricted IS NULL OR restricted=owner_oid OR pg_has_role(restricted,owner_oid,'MEMBER') THEN
        RAISE EXCEPTION '0067 ACL recovery requires a distinct existing restricted role';
    END IF;

    IF (SELECT count(*) FROM pg_class
        WHERE oid IN (publications,localizations) AND relkind='r' AND relowner=owner_oid)<>2
       OR (SELECT count(DISTINCT conrelid) FROM pg_constraint
           WHERE contype='f' AND confdeltype='c' AND convalidated AND cardinality(conkey)=1 AND (
               (conrelid=publications AND confrelid='public.vehicle_publications'::regclass) OR
               (conrelid=localizations AND confrelid='public.publication_localizations'::regclass)))<>2
       OR (SELECT count(*) FROM pg_proc
           WHERE oid=ANY(procedures) AND proowner=owner_oid AND prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
             AND 'search_path=pg_catalog'=ANY(proconfig)
             AND CASE WHEN oid=procedures[3] THEN NOT prosecdef AND prorettype='record'::regtype
                      ELSE prosecdef AND prorettype='trigger'::regtype END)<>3
       OR (SELECT count(*) FROM pg_trigger
           WHERE NOT tgisinternal AND tgenabled='O' AND tgtype=5 AND (
               (tgname='staff_catalog_publication_insert' AND tgfoid=procedures[1]
                    AND tgrelid='public.vehicle_publications'::regclass) OR
               (tgname='staff_catalog_localization_insert' AND tgfoid=procedures[2]
                    AND tgrelid='public.publication_localizations'::regclass)))<>2 THEN
        RAISE EXCEPTION '0067 ACL recovery owner, function, or trigger mismatch';
    END IF;

    REVOKE EXECUTE ON FUNCTION public.insert_staff_catalog_publication(),
        public.insert_staff_catalog_localization(), public.fill_staff_catalog_inputs(uuid,integer) FROM PUBLIC;
    IF EXISTS (SELECT FROM pg_proc p
               CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
               WHERE p.oid=ANY(procedures) AND a.grantee=0 AND a.privilege_type='EXECUTE')
       OR EXISTS (SELECT FROM unnest(procedures) AS f(id) WHERE has_function_privilege(restricted,id,'EXECUTE')) THEN
        RAISE EXCEPTION '0067 ACL recovery retained prohibited EXECUTE';
    END IF;
    PERFORM set_config('hd.staff_catalog_acl_result', 'verified', true);
END
$staff_restore$;
SELECT current_setting('hd.staff_catalog_acl_result') AS staff_catalog_acl \gset
COMMIT;
\echo :staff_catalog_acl
