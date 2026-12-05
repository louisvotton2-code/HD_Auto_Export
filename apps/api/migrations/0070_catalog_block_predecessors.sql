-- Sparse, bounded, same-epoch predecessor history for 0069. Existing images
-- remain usable; we can retain only changes witnessed after installation.
SET LOCAL lock_timeout='250ms';
SET LOCAL statement_timeout='5s';
SELECT public.guard_external_keyword_term_writer();
--> statement-breakpoint
-- TRUNCATE can erase rows even for a repeatable-read snapshot that has not
-- opened the ledger yet. Every block reader, including 0069 readers, locks
-- the filter before its first SELECT. Fence the rare ledger reset against
-- that lock before commit. If a reader holds it, the whole TRUNCATE rolls back.
-- Ordinary sync writes and read-only requests use their existing lock modes.
CREATE OR REPLACE FUNCTION public.reset_catalog_read_blocks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_RELID='public.external_catalog_read_block_versions'::regclass THEN
    LOCK TABLE ONLY public.external_catalog_filter IN ACCESS EXCLUSIVE MODE NOWAIT;
  END IF;
  UPDATE public.external_catalog_read_block_state SET epoch=gen_random_uuid(),enabled=false WHERE singleton;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- A NULL predecessor is the genuine initial token. A present UUID list
-- certifies the edge to the immediately following version. A NULL list
-- means this predecessor was never observed or deliberately discarded.
ALTER TABLE public.external_catalog_read_block_versions
  ADD COLUMN prior_from uuid, ADD COLUMN prior_ids uuid[],
  ADD COLUMN older_from uuid, ADD COLUMN older_ids uuid[],
  ADD CHECK (cardinality(prior_ids) BETWEEN 1 AND 32) NOT VALID,
  ADD CHECK (cardinality(older_ids) BETWEEN 1 AND 32) NOT VALID,
  ADD CHECK (older_ids IS NULL OR prior_ids IS NOT NULL) NOT VALID;

-- Install history in the same row update that already records the 0069
-- transition. There is no second heap update, new index, or per-event log.
-- Same-transaction additions to changed_ids leave sealed edges alone unless
-- this transaction exceeds 32 identities, in which case it breaks the chain.
CREATE FUNCTION public.retain_catalog_block_predecessors() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.writer_epoch = OLD.writer_epoch AND NEW.version <> OLD.version
     AND NEW.changed_ids IS NOT NULL AND OLD.changed_ids IS NOT NULL THEN
    NEW.prior_from := OLD.previous_version;
    NEW.prior_ids := OLD.changed_ids;
    NEW.older_from := OLD.prior_from;
    NEW.older_ids := OLD.prior_ids;
  ELSE
    NEW.prior_from := NULL;
    NEW.prior_ids := NULL;
    NEW.older_from := NULL;
    NEW.older_ids := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER catalog_read_block_seal_predecessors
  BEFORE UPDATE OF changed_ids,version,writer_epoch ON public.external_catalog_read_block_versions
  FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version
    OR OLD.writer_epoch IS DISTINCT FROM NEW.writer_epoch
    OR (NEW.changed_ids IS NULL AND OLD.prior_ids IS NOT NULL))
  EXECUTE FUNCTION public.retain_catalog_block_predecessors();
REVOKE ALL ON FUNCTION public.retain_catalog_block_predecessors() FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.read_catalog_block_delta(lang text,expected_epoch uuid,expected_dirty jsonb)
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
           CASE
             WHEN a.previous IS NOT DISTINCT FROM d.version THEN '{}'::uuid[]
             WHEN d.writer_epoch IS DISTINCT FROM expected_epoch OR d.changed_ids IS NULL THEN NULL
             WHEN a.previous IS NOT DISTINCT FROM d.previous_version THEN d.changed_ids
             WHEN d.prior_ids IS NOT NULL AND a.previous IS NOT DISTINCT FROM d.prior_from
               THEN public.merge_catalog_block_ids(d.changed_ids,d.prior_ids)
             WHEN d.older_ids IS NOT NULL AND a.previous IS NOT DISTINCT FROM d.older_from
               THEN public.merge_catalog_block_ids(
                      public.merge_catalog_block_ids(d.changed_ids,d.prior_ids),d.older_ids)
           END AS certified_ids
    FROM wanted w CROSS JOIN LATERAL (VALUES ('*'::text,w.g),(lang,w.l)) a(lane,previous)
    LEFT JOIN public.external_catalog_read_block_versions d ON d.lane=a.lane AND d.bucket=w.bucket
  ), buckets AS (
    SELECT bucket,bool_or(stale) AND bool_and(certified_ids IS NOT NULL) AS valid FROM lanes GROUP BY bucket
  ) SELECT count(*)=jsonb_array_length(expected_dirty) AND bool_and(b.valid AND b.bucket BETWEEN 0 AND 1023),
           ARRAY(SELECT DISTINCT u.id FROM lanes CROSS JOIN LATERAL unnest(certified_ids) u(id) WHERE stale ORDER BY u.id LIMIT 129)
    INTO safe,changed FROM buckets b;
  IF safe IS DISTINCT FROM true OR cardinality(changed) NOT BETWEEN 1 AND 128 THEN
    RETURN QUERY SELECT false,NULL::uuid[],NULL::jsonb; RETURN;
  END IF;
  RETURN QUERY SELECT members.usable,CASE WHEN members.usable THEN changed END,members.rows
    FROM public.catalog_block_current_members(lang,changed) members;
END $$;
