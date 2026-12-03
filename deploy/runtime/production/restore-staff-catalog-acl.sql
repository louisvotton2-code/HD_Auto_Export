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

DO $supplier_restore$
DECLARE
    migration record;
    function_spec record;
    signature regprocedure;
    restriction text := coalesce(nullif(current_setting('hd.staff_catalog_restricted_role'), ''), 'pg_read_all_data');
    restricted oid;
    owner_oid oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
    entries integer;
    matches integer;
    later_entry boolean;
    block_migration constant bigint := 1794182400069;
    block_hash constant text := '42b3b2617dc13c044f818bf6fa3d019f27281781dd184d65a966452aa05242c3';
    block_mark constant oid := to_regtype('public.catalog_read_block_mark');
    block_tables constant text[] := ARRAY[
        'public.external_catalog_read_block_state', 'public.external_catalog_read_block_versions'
    ];
    block_functions constant text[] := ARRAY[
        'public.dirty_catalog_read_blocks()', 'public.reset_catalog_read_blocks()',
        'public.catalog_block_manifest(text)', 'public.catalog_block_version(text,integer)',
        'public.read_catalog_block_page(text,integer,uuid,integer)', 'public.read_catalog_block_delta(text,uuid,jsonb)',
        'public.set_catalog_block_tracking(uuid,boolean)', 'public.catalog_read_block_bucket(uuid)',
        'public.bounded_catalog_block_ids(uuid)', 'public.collect_catalog_block_id(uuid[],uuid)',
        'public.merge_catalog_block_ids(uuid[],uuid[])', 'public.catalog_block_current_members(text,uuid[])'
    ];
    restored_active_epoch uuid;
BEGIN
    IF current_database() <> current_setting('hd.restore_database') THEN
        RAISE EXCEPTION 'Supplier catalog ACL recovery database mismatch';
    END IF;
    FOR migration IN SELECT * FROM (VALUES
        (1794182400065::bigint, '8ccea734a12fea0220ac9772dd1f652ab001cbec6e1c29299413aa1bbbbfe8a7',
          ARRAY['public.external_variant_scopes','public.external_variant_members'], ARRAY['r','r'],
          ARRAY['public.refresh_external_variant_member(uuid)',
                'public.maintain_external_variant_scope(text,text,text,uuid,integer)'], ARRAY['void','text'], 0),
        (1794182400066::bigint, '9fadaa22205120711802dce6f481fdd8988aed04430ab68f52cd75d236a70abb',
          ARRAY['public.external_dictionary_state','public.external_dictionary_terms','public.external_dictionary_members',
                'public.external_dictionary_terms_ready'], ARRAY['r','r','r','v'],
          ARRAY['public.refresh_external_dictionary_member(text,uuid,text,timestamp with time zone)',
                'public.sync_external_dictionary_member()', 'public.invalidate_external_dictionary()',
                'public.begin_external_dictionary(text,uuid,text[])', 'public.step_external_dictionary(text,uuid,integer)',
                'public.disable_external_dictionary(text,uuid)', 'public.clean_external_dictionary(text,uuid,integer)'],
          ARRAY['void','trigger','trigger','text','text','void','integer'], 3),
        (1794182400068::bigint, 'f7c7ea8efb65deb1336893f6f3697119dc4e4891af323e07a54591cc2509d126',
          ARRAY['public.external_literal_group_state','public.external_literal_groups',
                'public.external_literal_group_source','public.external_literal_group_scopes_ready',
                'public.external_literal_groups_ready'], ARRAY['r','r','v','v','v'],
          ARRAY['public.sync_external_literal_groups()', 'public.reset_external_literal_groups()',
                'public.external_literal_group_document(uuid,text)',
                'public.apply_external_literal_group_deltas(text,public.external_literal_group_delta[])',
                'public.change_external_literal_group(text,uuid,public.external_literal_group_delta[])',
                'public.begin_external_literal_groups(text,uuid)', 'public.step_external_literal_groups(text,uuid,integer)',
                'public.disable_external_literal_groups(text,uuid)', 'public.cleanup_external_literal_groups(text,uuid,integer)'],
          ARRAY['trigger','trigger','text','boolean','void','text','text','text','integer'], 2)
    ) expected(created_at, hash, relations, kinds, functions, results, definer_count) LOOP
        entries := 0;
        matches := 0;
        later_entry := false;
        IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
            SELECT count(*) FILTER (WHERE created_at=migration.created_at),
                   count(*) FILTER (WHERE created_at=migration.created_at AND hash=migration.hash),
                   coalesce(bool_or(created_at>migration.created_at AND NOT (
                       migration.created_at=1794182400068 AND created_at=block_migration
                       AND hash IS NOT DISTINCT FROM block_hash
                   )), false)
              INTO entries, matches, later_entry FROM drizzle.__drizzle_migrations;
        END IF;
        IF entries=0 AND NOT later_entry
           AND (migration.created_at<>1794182400068 OR (
                to_regtype('public.external_literal_group_delta') IS NULL
                AND to_regtype('public.external_literal_group_edit') IS NULL))
           AND NOT EXISTS (SELECT FROM unnest(migration.relations) AS r(name) WHERE to_regclass(r.name) IS NOT NULL)
           AND NOT EXISTS (SELECT FROM unnest(migration.functions) AS f(name) WHERE to_regprocedure(f.name) IS NOT NULL) THEN
            CONTINUE;
        END IF;
        IF entries<>1 OR matches<>1 OR EXISTS (
            SELECT FROM unnest(migration.relations, migration.kinds) AS r(name, kind)
            LEFT JOIN pg_class c ON c.oid=to_regclass(r.name)
            WHERE c.relowner IS DISTINCT FROM owner_oid OR c.relkind::text IS DISTINCT FROM r.kind
        ) THEN
            RAISE EXCEPTION 'Supplier catalog ACL recovery ledger, relations, or owner mismatch';
        END IF;
        IF EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
                   AND (backend_type='client backend' OR backend_type IS NULL)) THEN
            RAISE EXCEPTION 'Supplier catalog ACL recovery requires an isolated database without application sessions';
        END IF;
        SELECT oid INTO restricted FROM pg_roles WHERE rolname::text=restriction AND NOT rolsuper;
        IF restricted IS NULL OR restricted=owner_oid OR pg_has_role(restricted,owner_oid,'MEMBER') THEN
            RAISE EXCEPTION 'Supplier catalog ACL recovery requires a distinct existing restricted role';
        END IF;
        FOR function_spec IN
            SELECT name, ordinal FROM unnest(migration.functions) WITH ORDINALITY AS f(name, ordinal)
        LOOP
            signature := to_regprocedure(function_spec.name);
            IF NOT EXISTS (
                SELECT FROM pg_proc WHERE oid=signature AND proowner=owner_oid
                 AND prolang=(SELECT oid FROM pg_language WHERE lanname=CASE
                     WHEN migration.created_at=1794182400068 AND function_spec.ordinal=3 THEN 'sql' ELSE 'plpgsql' END)
                 AND prosecdef=(function_spec.ordinal<=migration.definer_count)
                 AND prorettype=to_regtype(migration.results[function_spec.ordinal])
                 AND CASE WHEN migration.definer_count>0 THEN 'search_path=pg_catalog'=ANY(proconfig)
                          ELSE 'search_path=pg_catalog, public'=ANY(proconfig) END
            ) THEN
                RAISE EXCEPTION 'Supplier catalog ACL recovery function, owner, or security mode mismatch';
            END IF;
            EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', signature);
            IF EXISTS (SELECT FROM pg_proc p
                       CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                       WHERE p.oid=signature AND a.grantee=0 AND a.privilege_type='EXECUTE')
               OR has_function_privilege(restricted,signature,'EXECUTE') THEN
                RAISE EXCEPTION 'Supplier catalog ACL recovery retained prohibited EXECUTE';
            END IF;
        END LOOP;
        IF migration.definer_count>0 AND EXISTS (
            SELECT FROM (VALUES
                (1794182400066, 'dictionary_member_insert','public.external_catalog_keyword_match', 2, 5),
                (1794182400066, 'dictionary_member_delete','public.external_catalog_keyword_match', 2, 9),
                (1794182400066, 'dictionary_member_update','public.external_catalog_keyword_match', 2, 17),
                (1794182400066, 'dictionary_reset','public.external_catalog_keyword_match', 3, 32),
                (1794182400066, 'dictionary_reset_en','public.external_catalog_keyword_match_en', 3, 32),
                (1794182400066, 'dictionary_reset_ru','public.external_catalog_keyword_match_ru', 3, 32),
                (1794182400066, 'dictionary_reset_state','public.external_catalog_keyword_match_state', 3, 17),
                (1794182400066, 'dictionary_reset_state_delete','public.external_catalog_keyword_match_state', 3, 40),
                (1794182400068, 'literal_groups_insert','public.external_catalog_keyword_match', 1, 5),
                (1794182400068, 'literal_groups_delete','public.external_catalog_keyword_match', 1, 9),
                (1794182400068, 'literal_groups_update','public.external_catalog_keyword_match', 1, 17),
                (1794182400068, 'literal_groups_zh_insert','public.external_catalog_keyword_match_zh', 1, 5),
                (1794182400068, 'literal_groups_zh_delete','public.external_catalog_keyword_match_zh', 1, 9),
                (1794182400068, 'literal_groups_zh_update','public.external_catalog_keyword_match_zh', 1, 17),
                (1794182400068, 'literal_groups_reset','public.external_catalog_keyword_match', 2, 32),
                (1794182400068, 'literal_groups_reset_en','public.external_catalog_keyword_match_en', 2, 32),
                (1794182400068, 'literal_groups_reset_ru','public.external_catalog_keyword_match_ru', 2, 32),
                (1794182400068, 'literal_groups_reset_zh','public.external_catalog_keyword_match_zh', 2, 32),
                (1794182400068, 'literal_groups_reset_source','public.external_catalog_keyword_match_state', 2, 17),
                (1794182400068, 'literal_groups_reset_source_delete','public.external_catalog_keyword_match_state', 2, 40),
                (1794182400068, 'literal_groups_reset_zh_source','public.external_catalog_keyword_match_zh_state', 2, 17),
                (1794182400068, 'literal_groups_reset_zh_source_delete','public.external_catalog_keyword_match_zh_state', 2, 40)
            ) required(created_at, name, relation, function_ordinal, events)
            WHERE required.created_at=migration.created_at AND NOT EXISTS (
                SELECT FROM pg_trigger t WHERE t.tgname::text=required.name
                 AND t.tgrelid=to_regclass(required.relation) AND NOT t.tgisinternal
                 AND t.tgparentid=0 AND t.tgenabled='O' AND t.tgtype=required.events
                 AND t.tgfoid=to_regprocedure(migration.functions[required.function_ordinal])
            )
        ) THEN
            RAISE EXCEPTION 'Supplier catalog ACL recovery sync or reset triggers mismatch';
        END IF;
        IF migration.definer_count>0 AND NOT EXISTS (
            SELECT FROM pg_trigger t
             WHERE NOT t.tgisinternal AND t.tgparentid=0 AND t.tgenabled='A' AND t.tgtype=34
               AND t.tgfoid=to_regprocedure('public.reject_external_dictionary_truncate()')
               AND CASE WHEN migration.created_at=1794182400066
                   THEN t.tgname='dictionary_members_truncated'
                        AND t.tgrelid=to_regclass('public.external_dictionary_members')
                   ELSE t.tgname='literal_groups_no_truncate'
                        AND t.tgrelid=to_regclass('public.external_literal_groups') END
        ) THEN
            RAISE EXCEPTION 'Supplier catalog ACL recovery truncate guard mismatch';
        END IF;
        IF migration.created_at=1794182400068 THEN
            REVOKE ALL ON public.external_literal_groups, public.external_literal_group_state,
                public.external_literal_group_source FROM PUBLIC;
        END IF;
    END LOOP;

    entries := 0;
    matches := 0;
    later_entry := false;
    IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
        SELECT count(*) FILTER (WHERE created_at=block_migration),
               count(*) FILTER (WHERE created_at=block_migration AND hash=block_hash),
               coalesce(bool_or(created_at>block_migration), false)
          INTO entries, matches, later_entry FROM drizzle.__drizzle_migrations;
    END IF;
    IF entries=0 AND NOT later_entry AND block_mark IS NULL
       AND NOT EXISTS (SELECT FROM unnest(block_tables) r(name) WHERE to_regclass(r.name) IS NOT NULL)
       AND NOT EXISTS (SELECT FROM unnest(block_functions) f(name) WHERE to_regprocedure(f.name) IS NOT NULL) THEN
        RETURN;
    END IF;
    IF entries<>1 OR matches<>1 OR EXISTS (
        SELECT FROM unnest(block_tables) r(name)
        LEFT JOIN pg_class c ON c.oid=to_regclass(r.name)
        WHERE c.relowner IS DISTINCT FROM owner_oid OR c.relkind IS DISTINCT FROM 'r'
    ) OR NOT EXISTS (
        SELECT FROM pg_type t WHERE t.oid=block_mark AND t.typowner=owner_oid AND t.typtype='c'
    ) THEN
        RAISE EXCEPTION '0069 recovery ledger, tables, or owner mismatch';
    END IF;
    IF EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
               AND (backend_type='client backend' OR backend_type IS NULL)) THEN
        RAISE EXCEPTION '0069 recovery requires an isolated database without application sessions';
    END IF;
    SELECT oid INTO restricted FROM pg_roles WHERE rolname::text=restriction AND NOT rolsuper;
    IF restricted IS NULL OR restricted=owner_oid OR pg_has_role(restricted,owner_oid,'MEMBER') THEN
        RAISE EXCEPTION '0069 recovery requires a distinct existing restricted role';
    END IF;
    FOR function_spec IN SELECT name, ordinal FROM unnest(block_functions) WITH ORDINALITY f(name, ordinal)
    LOOP
        signature := to_regprocedure(function_spec.name);
        IF NOT EXISTS (
            SELECT FROM pg_proc WHERE oid=signature AND proowner=owner_oid
                AND prokind=CASE WHEN function_spec.ordinal=9 THEN 'a' ELSE 'f' END::"char"
                AND prosecdef=(function_spec.ordinal<=6)
                AND CASE WHEN function_spec.ordinal IN (8,9) THEN proconfig IS NULL
                         ELSE 'search_path=pg_catalog'=ANY(proconfig) END
        ) THEN
            RAISE EXCEPTION '0069 recovery routine, owner, or security mode mismatch';
        END IF;
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', signature);
        IF has_function_privilege(restricted,signature,'EXECUTE') THEN
            RAISE EXCEPTION '0069 recovery retained prohibited EXECUTE';
        END IF;
    END LOOP;
    IF EXISTS (
        SELECT FROM unnest(ARRAY['public.external_catalog_filter','public.external_catalog_search']) source(name)
        CROSS JOIN (VALUES
            ('catalog_read_block_insert', 4, 1, NULL::text, 'new_rows'::text),
            ('catalog_read_block_update',16, 1, 'old_rows', 'new_rows'),
            ('catalog_read_block_delete', 8, 1, 'old_rows', NULL),
            ('catalog_read_block_reset', 32, 2, NULL, NULL)
        ) required(name, events, ordinal, old_rows, new_rows)
        WHERE NOT EXISTS (
            SELECT FROM pg_trigger t WHERE t.tgrelid=to_regclass(source.name) AND NOT t.tgisinternal
                AND t.tgname::text=required.name AND t.tgtype=required.events AND t.tgenabled='O'
                AND t.tgparentid=0 AND t.tgnargs=0 AND t.tgqual IS NULL
                AND t.tgfoid=to_regprocedure(block_functions[required.ordinal])
                AND t.tgoldtable::text IS NOT DISTINCT FROM required.old_rows
                AND t.tgnewtable::text IS NOT DISTINCT FROM required.new_rows
        )
    ) OR NOT EXISTS (
        SELECT FROM pg_trigger t WHERE t.tgrelid=to_regclass(block_tables[2]) AND NOT t.tgisinternal
            AND t.tgname='catalog_read_block_ledger_reset' AND t.tgtype=32 AND t.tgenabled='A'
            AND t.tgparentid=0 AND t.tgnargs=0 AND t.tgqual IS NULL AND t.tgfoid=to_regprocedure(block_functions[2])
    ) THEN
        RAISE EXCEPTION '0069 recovery catalog change triggers mismatch';
    END IF;
    REVOKE ALL ON public.external_catalog_read_block_state,public.external_catalog_read_block_versions FROM PUBLIC;
    SELECT epoch INTO restored_active_epoch FROM public.external_catalog_read_block_state WHERE singleton AND enabled;
    IF restored_active_epoch IS NOT NULL THEN
        -- A restored source must never accept files from its pre-restore epoch.
        PERFORM public.set_catalog_block_tracking(restored_active_epoch, false);
    END IF;
END
$supplier_restore$;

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
