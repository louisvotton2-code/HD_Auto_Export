-- Optional supplier card search blocks. Installing this migration scans no
-- listings or documents. Background readers build from the public sources
-- only after explicit operator activation; normal requests never build.
SET LOCAL lock_timeout='250ms';
SET LOCAL statement_timeout='5s';
SELECT public.guard_external_keyword_term_writer();
--> statement-breakpoint
CREATE TABLE public.external_catalog_read_block_state(
  singleton boolean PRIMARY KEY CHECK(singleton), epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  enabled boolean NOT NULL DEFAULT false
);
INSERT INTO public.external_catalog_read_block_state(singleton) VALUES(true);
CREATE TABLE public.external_catalog_read_block_versions(
  lane text NOT NULL CHECK(lane IN ('*','zh','en','ru')),
  bucket smallint NOT NULL CHECK(bucket BETWEEN 0 AND 1023),
  version uuid NOT NULL, previous_version uuid, changed_ids uuid[] CHECK (cardinality(changed_ids) BETWEEN 1 AND 32),
  writer_epoch uuid NOT NULL, writer xid8 NOT NULL, PRIMARY KEY(lane,bucket)
) WITH(fillfactor=75);
--> statement-breakpoint
CREATE TYPE public.catalog_read_block_mark AS(lane text,bucket smallint,ids uuid[]);

-- Each transition key occurs only once per source statement. Retain an
-- explicit NULL on overflow; the aggregate never holds a large list of IDs.
CREATE FUNCTION public.collect_catalog_block_id(acc uuid[],item uuid) RETURNS uuid[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN cardinality(acc)<32 THEN array_append(acc,item) END
$$;
CREATE AGGREGATE public.bounded_catalog_block_ids(uuid) (
  SFUNC=public.collect_catalog_block_id, STYPE=uuid[], INITCOND='{}'
);
CREATE FUNCTION public.merge_catalog_block_ids(a uuid[],b uuid[]) RETURNS uuid[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN count(*)<=32 THEN array_agg(id ORDER BY id) END
  FROM (SELECT DISTINCT id FROM unnest(a||b) u(id)) merged
$$;
CREATE FUNCTION public.catalog_read_block_bucket(id uuid) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT (get_byte(uuid_send(id),0)*4+(get_byte(uuid_send(id),1)>>6))::smallint
$$;

-- Transition tables collect all statement rows. Group *before* materializing
-- the mark array: no per-car rows are retained, no block bodies read/written.
-- All pricing/eligibility/sort changes share one lane/bucket, all languages.
-- Public localized text is lane-specific. Hidden text changes are allowed to
-- conservatively invalidate; the builder filters visibility in its snapshot.
CREATE FUNCTION public.dirty_catalog_read_blocks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE keys public.catalog_read_block_mark[]; tracking_epoch uuid;
BEGIN
  -- At READ COMMITTED the operator's short source-table fence orders this
  -- check with activation. An older writer snapshot must observe a control
  -- row updated since its snapshot or encounter a serialization conflict.
  IF current_setting('transaction_isolation') IN ('read committed','read uncommitted') THEN
    SELECT epoch INTO tracking_epoch FROM public.external_catalog_read_block_state WHERE singleton AND enabled;
  ELSE
    -- Lock the singleton even if the old snapshot sees it disabled. Selecting
    -- only enabled records would skip a concurrently activated row entirely.
    SELECT CASE WHEN enabled THEN epoch END INTO tracking_epoch FROM public.external_catalog_read_block_state
      WHERE singleton FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tracking state unavailable to snapshot writer' USING ERRCODE='40001'; END IF;
  END IF;
  IF tracking_epoch IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='external_catalog_filter' THEN
    IF TG_OP='INSERT' THEN
      SELECT array_agg(ROW('*',b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT public.catalog_read_block_bucket(listing_id) b,public.bounded_catalog_block_ids(listing_id) affected
        FROM new_rows WHERE active AND locale_mask<>0 GROUP BY 1
      ) d;
    ELSIF TG_OP='DELETE' THEN
      SELECT array_agg(ROW('*',b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT public.catalog_read_block_bucket(listing_id) b,public.bounded_catalog_block_ids(listing_id) affected
        FROM old_rows WHERE active AND locale_mask<>0 GROUP BY 1
      ) d;
    ELSE
      SELECT array_agg(ROW('*',b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT public.catalog_read_block_bucket(coalesce(o.listing_id,n.listing_id)) b,
          public.bounded_catalog_block_ids(coalesce(o.listing_id,n.listing_id)) affected
        FROM old_rows o FULL JOIN new_rows n USING(listing_id)
        WHERE ((o.active AND o.locale_mask<>0) OR (n.active AND n.locale_mask<>0))
          AND ROW(o.listing_id,o.active,o.locale_mask,o.published_at,o.make_id,o.model_id,o.trim_id,o.generation_id,
                  o.powertrain,o.drivetrain,o.model_year,o.mileage_km,o.price_cny)
              IS DISTINCT FROM
              ROW(n.listing_id,n.active,n.locale_mask,n.published_at,n.make_id,n.model_id,n.trim_id,n.generation_id,
                  n.powertrain,n.drivetrain,n.model_year,n.mileage_km,n.price_cny) GROUP BY 1
      ) d;
    END IF;
  ELSIF TG_TABLE_NAME='external_catalog_search' THEN
    IF TG_OP='INSERT' THEN
      SELECT array_agg(ROW(locale,b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT locale,public.catalog_read_block_bucket(listing_id) b,public.bounded_catalog_block_ids(listing_id) affected
        FROM new_rows GROUP BY 1,2
      ) d;
    ELSIF TG_OP='DELETE' THEN
      SELECT array_agg(ROW(locale,b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT locale,public.catalog_read_block_bucket(listing_id) b,public.bounded_catalog_block_ids(listing_id) affected
        FROM old_rows GROUP BY 1,2
      ) d;
    ELSE
      SELECT array_agg(ROW(locale,b,affected)::public.catalog_read_block_mark) INTO keys FROM (
        SELECT coalesce(o.locale,n.locale) locale,public.catalog_read_block_bucket(coalesce(o.listing_id,n.listing_id)) b,
          public.bounded_catalog_block_ids(coalesce(o.listing_id,n.listing_id)) affected
        FROM old_rows o FULL JOIN new_rows n USING(listing_id,locale)
        WHERE ROW(o.listing_id,o.locale,o.stock_text,o.make_text,o.model_text,o.title_text)
              IS DISTINCT FROM ROW(n.listing_id,n.locale,n.stock_text,n.make_text,n.model_text,n.title_text) GROUP BY 1,2
      ) d;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unexpected catalog block owner';
  END IF;
  IF keys IS NOT NULL THEN
    INSERT INTO public.external_catalog_read_block_versions AS d(lane,bucket,version,changed_ids,writer_epoch,writer)
      SELECT k.lane,k.bucket,gen_random_uuid(),k.ids,tracking_epoch,pg_current_xact_id()
      FROM unnest(keys) k ORDER BY k.lane COLLATE "C",k.bucket
      ON CONFLICT(lane,bucket) DO UPDATE SET
        previous_version=CASE WHEN (d.writer_epoch,d.writer)=(excluded.writer_epoch,excluded.writer)
                               THEN d.previous_version ELSE d.version END,
        version=CASE WHEN (d.writer_epoch,d.writer)=(excluded.writer_epoch,excluded.writer)
                      THEN d.version ELSE excluded.version END,
        changed_ids=CASE WHEN (d.writer_epoch,d.writer)=(excluded.writer_epoch,excluded.writer)
                          THEN public.merge_catalog_block_ids(d.changed_ids,excluded.changed_ids) ELSE excluded.changed_ids END,
        writer_epoch=excluded.writer_epoch,writer=excluded.writer
      WHERE (d.writer_epoch,d.writer) IS DISTINCT FROM (excluded.writer_epoch,excluded.writer)
         OR (d.changed_ids IS NOT NULL AND (excluded.changed_ids IS NULL OR NOT d.changed_ids @> excluded.changed_ids));
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.reset_catalog_read_blocks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.external_catalog_read_block_state SET epoch=gen_random_uuid(),enabled=false WHERE singleton;
  RETURN NULL;
END $$;
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['external_catalog_filter','external_catalog_search'] LOOP
    EXECUTE format('CREATE TRIGGER catalog_read_block_insert AFTER INSERT ON public.%I REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.dirty_catalog_read_blocks()',rel);
    EXECUTE format('CREATE TRIGGER catalog_read_block_update AFTER UPDATE ON public.%I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.dirty_catalog_read_blocks()',rel);
    EXECUTE format('CREATE TRIGGER catalog_read_block_delete AFTER DELETE ON public.%I REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.dirty_catalog_read_blocks()',rel);
    EXECUTE format('CREATE TRIGGER catalog_read_block_reset AFTER TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.reset_catalog_read_blocks()',rel);
  END LOOP;
END $$;

-- The sparse dirty table is disposable. A truncated version ledger must
-- invalidate a previously untouched (NULL version) bucket too.
CREATE TRIGGER catalog_read_block_ledger_reset AFTER TRUNCATE ON public.external_catalog_read_block_versions
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_catalog_read_blocks();
ALTER TABLE public.external_catalog_read_block_versions ENABLE ALWAYS TRIGGER catalog_read_block_ledger_reset;
--> statement-breakpoint
-- This is an internal manifest, not a public API endpoint. Do not omit empty
-- buckets. The bounded vector is always exactly 1024 elements in bucket order.
CREATE FUNCTION public.catalog_block_manifest(lang text)
RETURNS TABLE(epoch uuid,policy integer,revision bigint,browse_generation bigint,global_versions uuid[],locale_versions uuid[])
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT c.epoch,1,s.revision,s.browse_generation,a.global_versions,a.locale_versions
  FROM public.external_catalog_read_block_state c JOIN public.public_catalog_state s ON s.id=1
  CROSS JOIN LATERAL (
    SELECT array_agg(g.version ORDER BY i) global_versions,array_agg(l.version ORDER BY i) locale_versions
    FROM generate_series(0,1023) i
    LEFT JOIN public.external_catalog_read_block_versions g ON g.bucket=i AND g.lane='*'
    LEFT JOIN public.external_catalog_read_block_versions l ON l.bucket=i AND l.lane=lang
  ) a WHERE c.singleton AND c.enabled AND lang IN ('zh','en','ru')
$$;

-- Keyset pages for one bucket may share a short RR transaction. A background
-- builder opening subsequent transactions must recheck this token before
-- combining pages. Two PK point lookups avoid rereading 1024 manifest entries.
CREATE FUNCTION public.catalog_block_version(lang text,number integer)
RETURNS TABLE(epoch uuid,global_version uuid,locale_version uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT c.epoch,g.version,l.version FROM public.external_catalog_read_block_state c
  LEFT JOIN public.external_catalog_read_block_versions g ON g.lane='*' AND g.bucket=number
  LEFT JOIN public.external_catalog_read_block_versions l ON l.lane=lang AND l.bucket=number
  WHERE c.singleton AND c.enabled AND lang IN ('en','ru','zh') AND number BETWEEN 0 AND 1023
$$;


-- Shared source locks are bounded and conflict with every relevant writer.
-- NOWAIT avoids waiting for a writer that is itself waiting for the supplier
-- writer advisory lock. Reuse existing row-lock order: source before marker.
-- A scoped restore may leave the derived state table empty. Only explicit
-- bootstrap to disabled with a NULL token may recreate the initial row.
CREATE FUNCTION public.set_catalog_block_tracking(expected_epoch uuid,want_enabled boolean)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE st public.external_catalog_read_block_state;
BEGIN
  IF want_enabled IS NULL THEN RAISE EXCEPTION 'Expected tracking state' USING ERRCODE='22023'; END IF;
  LOCK TABLE public.external_catalog_filter,public.external_catalog_search IN SHARE MODE NOWAIT;
  SELECT * INTO st FROM public.external_catalog_read_block_state WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    IF expected_epoch IS NOT NULL OR want_enabled THEN RAISE EXCEPTION 'Initialize missing tracking state disabled' USING ERRCODE='55000'; END IF;
    INSERT INTO public.external_catalog_read_block_state(singleton) VALUES(true) RETURNING * INTO st;
    RETURN st.epoch;
  END IF;
  IF st.epoch IS DISTINCT FROM expected_epoch THEN RAISE EXCEPTION 'Tracking epoch changed' USING ERRCODE='55000'; END IF;
  IF st.enabled IS DISTINCT FROM want_enabled THEN
    UPDATE public.external_catalog_read_block_state SET enabled=want_enabled,epoch=gen_random_uuid()
      WHERE singleton RETURNING * INTO st;
  END IF;
  RETURN st.epoch;
END $$;

--> statement-breakpoint
-- Both initial materialization and dirty overlays use this single whitelist.
-- At most 128 certified physical keys are resolved in the reader's snapshot.
CREATE FUNCTION public.catalog_block_current_members(lang text,source_ids uuid[])
RETURNS TABLE(usable boolean,missing_language_rows integer,rows jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
WITH facts AS MATERIALIZED (
  SELECT f.* FROM unnest(CASE WHEN cardinality($2)<=128 THEN $2 END) keys(id)
  CROSS JOIN LATERAL (
    SELECT f.listing_id,f.published_at,f.make_id,f.model_id,f.trim_id,f.generation_id,f.drivetrain,f.powertrain,
           f.model_year,f.mileage_km,f.price_cny FROM public.external_catalog_filter f
    WHERE f.listing_id=keys.id AND f.active AND (f.locale_mask & CASE $1 WHEN 'zh' THEN 1 WHEN 'en' THEN 2 WHEN 'ru' THEN 4 END)<>0 OFFSET 0
  ) f
), body AS MATERIALIZED (
  SELECT p.*,s.listing_id IS NOT NULL AS has_text,
     coalesce(octet_length(s.stock_text)::bigint+octet_length(s.make_text)+octet_length(s.model_text)+octet_length(s.title_text)
       +coalesce(octet_length(p.make_id),0)+coalesce(octet_length(p.model_id),0)
       +coalesce(octet_length(p.trim_id),0)+coalesce(octet_length(p.generation_id),0)
       +coalesce(octet_length(p.drivetrain),0)+coalesce(octet_length(p.powertrain),0)<=8192,false) AS within_cap,
     s.stock_text,s.make_text,s.model_text,s.title_text,s.search_document
  FROM facts p LEFT JOIN LATERAL (
    SELECT t.listing_id,t.stock_text,t.make_text,t.model_text,t.title_text,t.search_document
    FROM public.external_catalog_search t WHERE t.listing_id=p.listing_id AND t.locale=$1::text OFFSET 0
  ) s ON true
), normalized AS MATERIALIZED (
  SELECT b.*,
    CASE WHEN within_cap THEN ARRAY[lower(stock_text),lower(make_text),lower(model_text),lower(title_text)] END AS fields
  FROM body b
), checked AS MATERIALIZED (
  SELECT n.*,
     has_text AND within_cap AND isfinite(published_at)
       AND published_at BETWEEN '0001-01-01T00:00:00Z'::timestamptz AND '9999-12-31T23:59:59.999999Z'::timestamptz
       AND (price_cny IS NULL OR price_cny BETWEEN 0::numeric AND 99999999999999.99::numeric)
       AND (array_to_string(fields,E'\n') COLLATE "C" = search_document COLLATE "C") AS exact
  FROM normalized n
), items AS (
  SELECT bool_and(exact) AS complete, jsonb_agg(
    CASE WHEN exact THEN jsonb_build_object('id',listing_id,'fields',fields,
      'make',make_id,'model',model_id,'trim',trim_id,'generation',generation_id,'powertrain',powertrain,
      'drivetrain',drivetrain,'year',model_year,'mileage',mileage_km,'priceCnyCents',(price_cny*100)::bigint::text,
      'publishedAtMicros',(extract(epoch FROM published_at)*1000000)::bigint::text) END ORDER BY listing_id) rows
  FROM checked WHERE has_text
)
SELECT cardinality($2)<=128 AND coalesce(i.complete,true), (SELECT count(*)::int FROM body WHERE NOT has_text),
       CASE WHEN cardinality($2)<=128 AND coalesce(i.complete,true) THEN coalesce(i.rows,'[]'::jsonb) END
FROM items i;
$$;

-- Caller uses READ ONLY REPEATABLE READ, covering both PK scans and card
-- hydration. Position is the last physical source key examined, including a
-- legitimately missing or hidden locale. This never returns private text.
CREATE FUNCTION public.read_catalog_block_page(lang text,bucket_no integer,after_uuid uuid,batch_size integer DEFAULT 128)
RETURNS TABLE(usable boolean,scanned integer,missing_language_rows integer,after_id uuid,more boolean,rows jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
WITH bounds AS MATERIALIZED (
  SELECT (lpad(to_hex($2::int*4),3,'0')||'00000-0000-0000-0000-000000000000')::uuid lo,
         (lpad(to_hex($2::int*4+3),3,'0')||'fffff-ffff-ffff-ffff-ffffffffffff')::uuid hi
  FROM public.external_catalog_read_block_state WHERE singleton AND enabled AND $2::int BETWEEN 0 AND 1023 AND $4::int BETWEEN 1 AND 128 AND $1::text IN ('zh','en','ru')
), valid AS MATERIALIZED (
  SELECT * FROM bounds WHERE $3::uuid IS NULL OR $3::uuid BETWEEN lo AND hi
), candidates AS MATERIALIZED (
  SELECT p.* FROM valid v CROSS JOIN LATERAL (
    SELECT f.listing_id
    FROM public.external_catalog_filter f
    WHERE f.listing_id>=coalesce($3::uuid,v.lo) AND f.listing_id<=v.hi
      AND f.listing_id IS DISTINCT FROM $3::uuid
    ORDER BY f.listing_id LIMIT ($4::int+1)
  ) p
), page AS MATERIALIZED (
  SELECT * FROM candidates ORDER BY listing_id LIMIT greatest(0,least($4::int,128))
)
SELECT EXISTS(SELECT FROM valid) AND members.usable,
       (SELECT count(*)::int FROM page), members.missing_language_rows,
       (SELECT listing_id FROM page ORDER BY listing_id DESC LIMIT 1),
       (SELECT count(*)>$4::int FROM candidates),
       CASE WHEN EXISTS(SELECT FROM valid) THEN members.rows END
FROM public.catalog_block_current_members($1,ARRAY(SELECT listing_id FROM page)) members;
$$;
--> statement-breakpoint
CREATE FUNCTION public.read_catalog_block_delta(lang text,expected_epoch uuid,expected_dirty jsonb)
RETURNS TABLE(usable boolean,ids uuid[],rows jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE changed uuid[]; safe boolean;
  uuid_format CONSTANT text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  -- Reject ambiguous requests before any JSON-to-UUID/integer cast. Caller
  -- supplies the complete mismatched set from this same RR snapshot.
  IF lang IS NULL OR lang NOT IN ('en','zh','ru') OR expected_epoch IS NULL OR jsonb_typeof(expected_dirty) IS DISTINCT FROM 'array' THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  IF jsonb_array_length(expected_dirty) NOT BETWEEN 1 AND 64 OR
     NOT EXISTS(SELECT FROM public.external_catalog_read_block_state WHERE singleton AND enabled AND epoch=expected_epoch) THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  IF EXISTS(SELECT FROM jsonb_array_elements(expected_dirty) e WHERE jsonb_typeof(e)<>'object') THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  IF EXISTS(SELECT FROM jsonb_array_elements(expected_dirty) e
    WHERE NOT (e ?& ARRAY['bucket','globalVersion','localeVersion']) OR (e-ARRAY['bucket','globalVersion','localeVersion'])<>'{}'::jsonb
       OR jsonb_typeof(e->'bucket')<>'number' OR (e->>'bucket') !~ '^(0|[1-9][0-9]{0,3})$'
       OR NOT (e->'globalVersion'='null'::jsonb OR (jsonb_typeof(e->'globalVersion')='string' AND (e->>'globalVersion')~uuid_format))
       OR NOT (e->'localeVersion'='null'::jsonb OR (jsonb_typeof(e->'localeVersion')='string' AND (e->>'localeVersion')~uuid_format))) THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  WITH wanted AS MATERIALIZED (
    SELECT (e->>'bucket')::int bucket,(e->>'globalVersion')::uuid g,(e->>'localeVersion')::uuid l
    FROM jsonb_array_elements(expected_dirty) e
  ), lanes AS MATERIALIZED (
    SELECT w.bucket, a.previous IS DISTINCT FROM d.version stale,
           a.previous IS NOT DISTINCT FROM d.version OR
              (d.version IS NOT NULL AND d.writer_epoch=expected_epoch AND a.previous IS NOT DISTINCT FROM d.previous_version
               AND d.changed_ids IS NOT NULL) AS certified,
           d.changed_ids
    FROM wanted w CROSS JOIN LATERAL (VALUES ('*'::text,w.g),(lang,w.l)) a(lane,previous)
    LEFT JOIN public.external_catalog_read_block_versions d ON d.lane=a.lane AND d.bucket=w.bucket
  ), buckets AS (
    SELECT bucket,bool_or(stale) AND bool_and(certified) AS valid FROM lanes GROUP BY bucket
  ) SELECT count(*)=jsonb_array_length(expected_dirty) AND bool_and(b.valid AND b.bucket BETWEEN 0 AND 1023),
           ARRAY(SELECT DISTINCT u.id FROM lanes CROSS JOIN LATERAL unnest(changed_ids) u(id) WHERE stale ORDER BY u.id LIMIT 129)
    INTO safe,changed FROM buckets b;
  IF safe IS DISTINCT FROM true OR cardinality(changed) NOT BETWEEN 1 AND 128 THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  RETURN QUERY SELECT members.usable,CASE WHEN members.usable THEN changed END,members.rows
    FROM public.catalog_block_current_members(lang,changed) members;
END $$;

REVOKE ALL ON public.external_catalog_read_block_state,public.external_catalog_read_block_versions FROM PUBLIC;
REVOKE ALL ON FUNCTION public.catalog_read_block_bucket(uuid),public.dirty_catalog_read_blocks(),
  public.reset_catalog_read_blocks(),public.set_catalog_block_tracking(uuid,boolean),
  public.bounded_catalog_block_ids(uuid),public.collect_catalog_block_id(uuid[],uuid),public.merge_catalog_block_ids(uuid[],uuid[]),
  public.catalog_block_current_members(text,uuid[]),public.read_catalog_block_delta(text,uuid,jsonb),
  public.catalog_block_manifest(text),public.catalog_block_version(text,integer),
  public.read_catalog_block_page(text,integer,uuid,integer) FROM PUBLIC;
