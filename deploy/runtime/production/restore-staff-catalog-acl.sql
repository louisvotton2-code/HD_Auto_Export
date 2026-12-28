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
    predecessor_migration constant bigint := 1794182400070;
    predecessor_hash constant text := 'd08f5cea150430f23ee0804325314931eeb312c5257048f5b9d57f16ba23ff25';
    admission_migration constant bigint := 1794182400071;
    admission_hash constant text := '30e013bcc73b55806c910347f088a2e32b7eccc34d639fd2aaa72298c6175129';
    uncapped_migration constant bigint := 1794182400072;
    uncapped_hash constant text := 'b17cd3983527a2a7824512c0836e185e06b670fd8d4b8c7d47c9b28cb1f8d37b';
    reserve_function constant oid := to_regprocedure('public.reserve_external_formal_listing(text,text)');
    has_uncapped boolean;
    admission_function constant oid := to_regprocedure(
        'public.change_external_formal_expansion(uuid,uuid,uuid,text,bigint,bigint,bigint,text,text,text,bigint)');
    predecessor_function constant oid := to_regprocedure('public.retain_catalog_block_predecessors()');
    predecessor_trigger constant text := 'catalog_read_block_seal_predecessors';
    predecessor_columns constant text[] := ARRAY['prior_from','prior_ids','older_from','older_ids'];
    predecessor_checks constant text[] := ARRAY[
        'external_catalog_read_block_versions_prior_ids_check',
        'external_catalog_read_block_versions_older_ids_check',
        'external_catalog_read_block_versions_check'
    ];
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
                       migration.created_at=1794182400068 AND (
                           (created_at=block_migration AND hash IS NOT DISTINCT FROM block_hash) OR
                           (created_at=predecessor_migration AND hash IS NOT DISTINCT FROM predecessor_hash) OR
                           (created_at=admission_migration AND hash IS NOT DISTINCT FROM admission_hash) OR
                           (created_at=uncapped_migration AND hash IS NOT DISTINCT FROM uncapped_hash)
                       )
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
    IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
        SELECT count(*) INTO entries FROM drizzle.__drizzle_migrations WHERE created_at>=1794182400055;
    END IF;
    IF admission_function IS NOT NULL OR entries>0 THEN
        IF current_database()<>current_setting('hd.restore_database') OR EXISTS (
            SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
                AND (backend_type='client backend' OR backend_type IS NULL)
        ) THEN
            RAISE EXCEPTION 'Formal admission recovery requires the isolated database';
        END IF;
        SELECT oid INTO restricted FROM pg_roles WHERE rolname::text=restriction AND NOT rolsuper;
        IF restricted IS NULL OR restricted=owner_oid OR pg_has_role(restricted,owner_oid,'MEMBER') THEN
            RAISE EXCEPTION 'Formal admission recovery requires a distinct restricted role';
        END IF;
        SELECT count(*) FILTER (WHERE created_at=admission_migration),
               count(*) FILTER (WHERE created_at=admission_migration AND hash=admission_hash),
               coalesce(bool_or(created_at>admission_migration AND
                   (created_at<>uncapped_migration OR hash IS DISTINCT FROM uncapped_hash)), false),
               count(*) FILTER (WHERE created_at=uncapped_migration)=1
          INTO entries, matches, later_entry, has_uncapped FROM drizzle.__drizzle_migrations;
        IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at=uncapped_migration)>1
           OR (has_uncapped AND entries<>1) OR has_uncapped IS DISTINCT FROM EXISTS (
               SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.external_formal_admission_state')
                 AND attname='uncapped' AND NOT attisdropped
           ) THEN
            RAISE EXCEPTION 'Uncapped admission recovery ledger or policy mismatch';
        END IF;
        IF entries<>matches OR entries>1 OR later_entry OR NOT EXISTS (
                SELECT FROM drizzle.__drizzle_migrations
                WHERE created_at=1794182400055
                  AND hash='990db3c2135eabe9cf9727b2648f324416c990280ebb1c95e6f0bcec629a1878'
            ) OR (entries=1 AND NOT EXISTS (
                SELECT FROM drizzle.__drizzle_migrations
                 WHERE created_at=predecessor_migration AND hash=predecessor_hash
            )) OR NOT EXISTS (
                SELECT FROM pg_proc p WHERE p.oid=admission_function AND p.proowner=owner_oid
                  AND p.prokind='f' AND p.prorettype='jsonb'::regtype AND NOT p.prosecdef
                  AND p.proconfig=ARRAY['search_path=pg_catalog, public']
                  AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=
                      CASE WHEN entries=1 THEN '48cd2e086e00c5e9743fb7c57111640606ede8fd8af0b4aedc971b7a1dbf59da'
                           ELSE 'c7c2e7ffd4643093a580c5a492f0df01a0144c000e060ee83bac252aa4faa6ac' END
            ) THEN
            RAISE EXCEPTION 'Formal admission recovery ledger or function mismatch';
        END IF;
        REVOKE ALL ON FUNCTION public.change_external_formal_expansion(
            uuid,uuid,uuid,text,bigint,bigint,bigint,text,text,text,bigint) FROM PUBLIC;
        IF has_function_privilege(restricted,admission_function,'EXECUTE') THEN
            RAISE EXCEPTION 'Formal admission recovery retained prohibited EXECUTE';
        END IF;
        IF has_uncapped THEN
            IF EXISTS (
                SELECT FROM (VALUES
                    ('public.external_formal_admission_state','uncapped','jsonb',NULL),
                    ('public.external_formal_admission_state','admission_limit','bigint','150000'),
                    ('public.external_full_admission_replays','target_rows','bigint',NULL)
                ) expected(relation,column_name,column_type,default_value)
                WHERE NOT EXISTS (
                    SELECT FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
                    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
                    WHERE c.oid=to_regclass(expected.relation) AND c.relkind='r' AND c.relowner=owner_oid
                      AND a.attname=expected.column_name AND NOT a.attisdropped AND NOT a.attnotnull
                      AND a.atttypid=to_regtype(expected.column_type) AND a.attgenerated=''
                      AND pg_get_expr(d.adbin,d.adrelid) IS NOT DISTINCT FROM expected.default_value
                )
            ) OR EXISTS (
                SELECT FROM (VALUES
                    ('public.external_formal_admission_state','external_formal_admission_policy',
                        '49ab38b366e5a270f7716f7cd28fb05cf4d4dd3fd5edc9588287ad9dc5bad783'),
                    ('public.external_formal_admission_state','external_formal_admission_state_admission_limit_check',
                        'b66990497b3759a2fd2780fcfd3fc663ee0eb179c9ffb049563647630616bd73'),
                    ('public.external_full_admission_replays','external_full_admission_replays_target_rows_check',
                        'a9274ac922ccfa886e0150ce182b53d97e73cf7bb96f9d8457963c561ae99f90')
                ) expected(relation,constraint_name,digest)
                WHERE NOT EXISTS (
                    SELECT FROM pg_constraint c WHERE c.conrelid=to_regclass(expected.relation)
                      AND c.conname=expected.constraint_name AND c.contype='c' AND c.convalidated
                      AND encode(sha256(convert_to(pg_get_constraintdef(c.oid,false),'UTF8')),'hex')=expected.digest
                )
            ) OR NOT EXISTS (
                SELECT FROM pg_class v WHERE v.oid=to_regclass('public.external_full_admission_replay_reservations')
                  AND v.relkind='v' AND v.relowner=owner_oid AND v.reloptions IS NULL
                  AND encode(sha256(convert_to(pg_get_viewdef(v.oid,false),'UTF8')),'hex')=
                      '1c85ec00017ee870a1d5c452060222d0421323212beda2e1d251d0afeb644a42'
            ) OR NOT EXISTS (
                SELECT FROM pg_proc p WHERE p.oid=reserve_function AND p.proowner=owner_oid
                  AND p.prokind='f' AND p.prorettype='boolean'::regtype AND NOT p.prosecdef
                  AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
                  AND p.proconfig=ARRAY['search_path=pg_catalog, public']
                  AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=
                      'e21528757b89179f5d6d255d6e297318184452fe94573398184e172f8f11c8a3'
            ) THEN
                RAISE EXCEPTION 'Uncapped admission recovery schema mismatch';
            END IF;
            REVOKE ALL ON FUNCTION public.reserve_external_formal_listing(text,text) FROM PUBLIC;
            IF has_function_privilege(restricted,reserve_function,'EXECUTE') THEN
                RAISE EXCEPTION 'Uncapped admission recovery retained prohibited EXECUTE';
            END IF;
        END IF;
    END IF;

    entries := 0;
    matches := 0;
    later_entry := false;
    IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
        SELECT count(*) FILTER (WHERE created_at=block_migration),
               count(*) FILTER (WHERE created_at=block_migration AND hash=block_hash),
               coalesce(bool_or(created_at>block_migration), false)
          INTO entries, matches, later_entry FROM drizzle.__drizzle_migrations;
    END IF;
    IF entries=0 AND NOT later_entry AND block_mark IS NULL AND predecessor_function IS NULL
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

    SELECT count(*) FILTER (WHERE created_at=predecessor_migration),
           count(*) FILTER (WHERE created_at=predecessor_migration AND hash=predecessor_hash),
           coalesce(bool_or(created_at>predecessor_migration), false)
      INTO entries, matches, later_entry FROM drizzle.__drizzle_migrations;
    IF entries<>0 OR later_entry OR predecessor_function IS NOT NULL OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid=to_regclass(block_tables[2])
            AND a.attnum>0 AND NOT a.attisdropped AND a.attname::text=ANY(predecessor_columns)
    ) OR EXISTS (
        SELECT FROM pg_trigger t WHERE t.tgrelid=to_regclass(block_tables[2]) AND t.tgname::text=predecessor_trigger
    ) OR EXISTS (
        SELECT FROM pg_constraint c WHERE c.conrelid=to_regclass(block_tables[2]) AND c.conname::text=ANY(predecessor_checks)
    ) THEN
        IF entries<>1 OR matches<>1 OR EXISTS (
            SELECT FROM unnest(predecessor_columns, ARRAY['uuid','uuid[]','uuid','uuid[]']) AS c(name, kind)
            LEFT JOIN pg_attribute a ON a.attrelid=to_regclass(block_tables[2]) AND a.attname::text=c.name
                AND a.attnum>0 AND NOT a.attisdropped
            WHERE a.atttypid IS DISTINCT FROM to_regtype(c.kind) OR a.attnotnull OR a.atthasdef
        ) OR NOT EXISTS (
            SELECT FROM pg_proc p WHERE p.oid=predecessor_function AND p.proowner=owner_oid
                AND p.prokind='f' AND NOT p.prosecdef AND p.prorettype='trigger'::regtype
                AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
                AND p.proconfig=ARRAY['search_path=pg_catalog']
        ) OR EXISTS (
            SELECT FROM (VALUES
                (predecessor_function, 'e1b655a840607056e9509ef30efbc450fab760d6bff263a035d4661077f2c6e9'),
                (to_regprocedure(block_functions[2])::oid, '6e357b4f2e09c141bd606f5157af51b5d81b7954792782f179e1ce7a69c1fb8c'),
                (to_regprocedure(block_functions[6])::oid, '4b88fad7b45b99d44a046020003828319ed4ca487edbe6335cab531d3ba32111')
            ) AS f(id, source_sha256)
            LEFT JOIN pg_proc p ON p.oid=f.id
            WHERE encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') IS DISTINCT FROM f.source_sha256
        ) OR NOT EXISTS (
            SELECT FROM pg_trigger t WHERE t.tgrelid=to_regclass(block_tables[2])
                AND t.tgname::text=predecessor_trigger AND t.tgfoid=predecessor_function AND NOT t.tgisinternal
                AND t.tgtype=19 AND t.tgenabled='O' AND t.tgparentid=0 AND t.tgnargs=0 AND t.tgqual IS NOT NULL
                AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
                AND ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=t.tgrelid
                    AND a.attnum=ANY(t.tgattr::smallint[]) ORDER BY a.attname COLLATE "C")
                    = ARRAY['changed_ids','version','writer_epoch']
                -- Pretty deparsing keeps parentheses that change boolean precedence.
                AND regexp_replace(substring(lower(pg_get_triggerdef(t.oid,true))
                    FROM ' when [(](.+)[)] execute function '), '[[:space:]]+', ' ', 'g') IN (
                    'old.version is distinct from new.version or old.writer_epoch is distinct from new.writer_epoch or new.changed_ids is null and old.prior_ids is not null',
                    'old.version is distinct from new.version or old.writer_epoch is distinct from new.writer_epoch or (new.changed_ids is null and old.prior_ids is not null)'
                )
        ) THEN
            RAISE EXCEPTION '0070 recovery ledger, columns, function, or trigger mismatch';
        END IF;
        IF EXISTS (
            SELECT FROM unnest(predecessor_checks, ARRAY[
                'CHECK (((cardinality(prior_ids) >= 1) AND (cardinality(prior_ids) <= 32)))',
                'CHECK (((cardinality(older_ids) >= 1) AND (cardinality(older_ids) <= 32)))',
                'CHECK (((older_ids IS NULL) OR (prior_ids IS NOT NULL)))'
            ]) AS expected(name, definition)
            WHERE NOT EXISTS (
                SELECT FROM pg_constraint c WHERE c.conrelid=to_regclass(block_tables[2])
                    AND c.conname::text=expected.name AND c.contype='c' AND c.conenforced
                    AND c.conparentid=0 AND c.conislocal AND c.coninhcount=0 AND NOT c.connoinherit
                    AND pg_get_constraintdef(c.oid)=(expected.definition
                        || CASE WHEN c.convalidated THEN '' ELSE ' NOT VALID' END)
            )
        ) THEN
            RAISE EXCEPTION '0070 recovery predecessor check constraints mismatch';
        END IF;
        REVOKE EXECUTE ON FUNCTION public.retain_catalog_block_predecessors() FROM PUBLIC;
        IF has_function_privilege(restricted,predecessor_function,'EXECUTE') THEN
            RAISE EXCEPTION '0070 recovery retained prohibited EXECUTE';
        END IF;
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
