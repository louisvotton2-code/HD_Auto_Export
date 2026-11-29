-- Prebuild concurrently on large catalogs, outside this migration transaction:
-- CREATE INDEX CONCURRENTLY external_catalog_filter_variant_cover_idx ON public.external_catalog_filter
--   (make_id, model_id, locale_mask) INCLUDE (trim_id, generation_id, label_order)
--   WHERE active AND locale_mask<>0 AND make_id IS NOT NULL AND model_id IS NOT NULL
--     AND (trim_id IS NOT NULL OR generation_id IS NOT NULL);
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '8s';
--> statement-breakpoint
DO $verify$
DECLARE
  lookup_index oid := to_regclass('public.external_catalog_filter_variant_cover_idx');
  previous_path text := current_setting('search_path');
  expected constant text := 'CREATE INDEX external_catalog_filter_variant_cover_idx ON public.external_catalog_filter USING btree (make_id, model_id, locale_mask) INCLUDE (trim_id, generation_id, label_order) WHERE (active AND (locale_mask <> 0) AND (make_id IS NOT NULL) AND (model_id IS NOT NULL) AND ((trim_id IS NOT NULL) OR (generation_id IS NOT NULL)))';
BEGIN
  PERFORM set_config('search_path','pg_catalog',true);
  IF lookup_index IS NULL THEN
    IF current_setting('hd.require_prebuilt_variant_facet_index',true)='on'
       OR EXISTS (SELECT 1 FROM public.external_catalog_filter OFFSET 10000 LIMIT 1) THEN
      RAISE EXCEPTION 'Variant facet index must be prebuilt concurrently before migration 0059';
    END IF;
    CREATE INDEX external_catalog_filter_variant_cover_idx ON public.external_catalog_filter
      (make_id, model_id, locale_mask) INCLUDE (trim_id, generation_id, label_order)
      WHERE active AND locale_mask<>0 AND make_id IS NOT NULL AND model_id IS NOT NULL
        AND (trim_id IS NOT NULL OR generation_id IS NOT NULL);
    lookup_index := 'public.external_catalog_filter_variant_cover_idx'::regclass;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index WHERE indexrelid=lookup_index AND indrelid='public.external_catalog_filter'::regclass
      AND indisvalid AND indisready AND indislive AND pg_get_indexdef(indexrelid)=expected
  ) THEN RAISE EXCEPTION 'Variant facet index definition or state does not match migration 0059'; END IF;
  PERFORM set_config('search_path',previous_path,true);
END
$verify$;
