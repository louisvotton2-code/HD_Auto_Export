-- Empty, rebuildable read projections. The operator seeds only selected model
-- ranges. Regular API reads never populate or repair a scope.
SET LOCAL lock_timeout='220ms';
SET LOCAL statement_timeout='4s';
SELECT pg_advisory_xact_lock(78291332);
--> statement-breakpoint
CREATE TABLE public.external_variant_scopes (
  make_id text NOT NULL, model_id text NOT NULL, generation uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('fill','verify','reverse','ready','disabled')),
  mask smallint NOT NULL DEFAULT 1 CHECK(mask BETWEEN 1 AND 7),
  last_published_at timestamptz, last_id uuid,
  PRIMARY KEY(make_id,model_id)
);
CREATE TABLE public.external_variant_members (
  listing_id uuid PRIMARY KEY, make_id text NOT NULL, model_id text NOT NULL, generation uuid NOT NULL,
  locale_mask smallint NOT NULL, label_order text NOT NULL,
  trim_id text, generation_id text, trim_names text[] NOT NULL, generation_names text[] NOT NULL
) WITH (fillfactor=85);
CREATE INDEX external_variant_members_scope ON public.external_variant_members(make_id,model_id,generation,listing_id);

-- The source filter determines eligibility and counts even if a historical
-- search row has no display name. Restricted repair paths can clear a label
-- independently of its ID. Keep those nulls through aggregation.
CREATE FUNCTION public.read_external_variant_member(target uuid)
RETURNS SETOF public.external_variant_members LANGUAGE sql STABLE AS $$
  SELECT f.listing_id,f.make_id,f.model_id,scope.generation,f.locale_mask,f.label_order,
    f.trim_id,f.generation_id,names.trims,names.generations
  FROM public.external_catalog_filter f
  JOIN public.external_variant_scopes scope USING (make_id,model_id)
  CROSS JOIN LATERAL (
    SELECT array_agg(CASE
      WHEN s.listing_id IS NULL THEN NULL
      WHEN extra.name IS NULL OR extra.name COLLATE "C" IS NOT DISTINCT FROM s.trim_label THEN s.trim_label
      WHEN EXISTS (SELECT FROM public.external_listing_overrides o WHERE o.listing_id=target AND o.data->'facts' ? 'trim')
        OR EXISTS (SELECT FROM public.external_catalog c WHERE c.listing_id=target
          AND c.localized->lang.locale->'display'->'trim'->>'provenance'='human') THEN s.trim_label
      ELSE extra.name END ORDER BY lang.idx) AS trims,
      array_agg(s.generation_label ORDER BY lang.idx) AS generations
    FROM unnest(ARRAY['zh','en','ru']) WITH ORDINALITY AS lang(locale,idx)
    LEFT JOIN public.external_catalog_search s ON s.listing_id=target AND s.locale=lang.locale
      AND (f.locale_mask & (1 << (lang.idx::int-1)))<>0
    LEFT JOIN LATERAL (
      SELECT e.data->'names'->'trim'->>'text' AS name FROM public.external_vehicle_extras e
      WHERE e.listing_id=target AND e.locale=lang.locale AND s.listing_id IS NOT NULL AND f.trim_id IS NOT NULL
      LIMIT 1
    ) extra ON true
  ) names
  WHERE f.listing_id=target AND f.active AND f.locale_mask<>0 AND scope.phase<>'disabled'
    AND (f.trim_id IS NOT NULL OR f.generation_id IS NOT NULL)
$$;

CREATE FUNCTION public.refresh_external_variant_member(target uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE desired public.external_variant_members;
BEGIN
  SELECT * INTO desired FROM public.read_external_variant_member(target);
  IF NOT FOUND THEN
    DELETE FROM public.external_variant_members WHERE listing_id=target;
  ELSIF NOT EXISTS (SELECT FROM public.external_variant_members m WHERE m.listing_id=target AND m IS NOT DISTINCT FROM desired) THEN
    INSERT INTO public.external_variant_members AS m SELECT (desired).*
    ON CONFLICT(listing_id) DO UPDATE SET
      make_id=excluded.make_id,model_id=excluded.model_id,generation=excluded.generation,locale_mask=excluded.locale_mask,
      label_order=excluded.label_order,trim_id=excluded.trim_id,generation_id=excluded.generation_id,
      trim_names=excluded.trim_names,generation_names=excluded.generation_names;
  END IF;
END
$$;

CREATE FUNCTION public.sync_external_variant_source() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE target uuid; prior_id uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM public.external_variant_scopes WHERE phase<>'disabled') THEN RETURN NULL; END IF;
  IF TG_OP IN ('UPDATE','DELETE') THEN prior_id:=OLD.listing_id; END IF;
  IF TG_OP IN ('UPDATE','INSERT') THEN target:=NEW.listing_id; END IF;
  IF prior_id IS NOT NULL AND prior_id IS DISTINCT FROM target THEN PERFORM public.refresh_external_variant_member(prior_id); END IF;
  IF target IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM public.external_variant_members WHERE listing_id=target)
    AND NOT EXISTS (SELECT FROM public.external_catalog_filter f JOIN public.external_variant_scopes s USING(make_id,model_id)
      WHERE f.listing_id=target AND s.phase<>'disabled' AND f.active AND f.locale_mask<>0 AND
        (f.trim_id IS NOT NULL OR f.generation_id IS NOT NULL)) THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND target=prior_id THEN
    CASE TG_TABLE_NAME
      WHEN 'external_catalog' THEN
        IF NOT EXISTS (SELECT FROM unnest(ARRAY['zh','en','ru']) l
          WHERE ((NEW.localized->l->'display'->'trim'->>'provenance'='human') IS TRUE) IS DISTINCT FROM
                ((OLD.localized->l->'display'->'trim'->>'provenance'='human') IS TRUE)) THEN RETURN NULL; END IF;
      WHEN 'external_vehicle_extras' THEN
        IF NEW.locale=OLD.locale AND (NEW.data#>>'{names,trim,text}') IS NOT DISTINCT FROM
          (OLD.data#>>'{names,trim,text}') THEN RETURN NULL; END IF;
      WHEN 'external_listing_overrides' THEN
        IF coalesce(OLD.data->'facts' ? 'trim',false)=coalesce(NEW.data->'facts' ? 'trim',false) THEN RETURN NULL; END IF;
      ELSE NULL;
    END CASE;
  END IF;
  PERFORM public.refresh_external_variant_member(target);
  RETURN NULL;
END
$$;

-- 0054 already takes the common writer lock before the filter, catalog and
-- ordinary search writes. Reject old transaction snapshots on those paths too:
-- they could miss a scope enrolled after their snapshot, even with no members
-- visible in the old snapshot. 0058 provides the same guard for overrides.
CREATE FUNCTION public.check_variant_source_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'Variant projection writes require read committed' USING ERRCODE='0A000';
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER variant_filter_snapshot BEFORE INSERT OR UPDATE OF listing_id,active,locale_mask,make_id,model_id,
  trim_id,generation_id,published_at OR DELETE ON public.external_catalog_filter FOR EACH STATEMENT
  EXECUTE FUNCTION public.check_variant_source_snapshot();
CREATE TRIGGER variant_catalog_snapshot BEFORE INSERT OR UPDATE OF listing_id,localized OR DELETE
  ON public.external_catalog FOR EACH STATEMENT EXECUTE FUNCTION public.check_variant_source_snapshot();
-- No pre-existing writer guard covers a trim/generation-only search update,
-- or all extras mutations. Include language changes and direct inserts/deletes.

CREATE TRIGGER variant_extra_guard BEFORE INSERT OR UPDATE OF listing_id,locale,data OR DELETE
  ON public.external_vehicle_extras FOR EACH STATEMENT EXECUTE FUNCTION public.lock_external_market_quote_inputs();
CREATE TRIGGER variant_search_guard BEFORE INSERT OR UPDATE OF listing_id,locale,trim_label,generation_label OR DELETE ON public.external_catalog_search
  FOR EACH STATEMENT EXECUTE FUNCTION public.lock_external_market_quote_inputs();

CREATE TRIGGER zz_variant_filter_id AFTER INSERT OR DELETE ON public.external_catalog_filter
  FOR EACH ROW EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_filter_update AFTER UPDATE ON public.external_catalog_filter FOR EACH ROW
  WHEN (ROW(NEW.listing_id,NEW.active,NEW.locale_mask,NEW.make_id,NEW.model_id,NEW.trim_id,NEW.generation_id,NEW.published_at)
    IS DISTINCT FROM ROW(OLD.listing_id,OLD.active,OLD.locale_mask,OLD.make_id,OLD.model_id,OLD.trim_id,OLD.generation_id,OLD.published_at))
  EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_search_id AFTER INSERT OR DELETE ON public.external_catalog_search
  FOR EACH ROW EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_search_update AFTER UPDATE ON public.external_catalog_search FOR EACH ROW
  WHEN (ROW(NEW.listing_id,NEW.locale,NEW.trim_label,NEW.generation_label)
    IS DISTINCT FROM ROW(OLD.listing_id,OLD.locale,OLD.trim_label,OLD.generation_label))
  EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_extra AFTER INSERT OR UPDATE OF listing_id,locale,data OR DELETE ON public.external_vehicle_extras
  FOR EACH ROW EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_override AFTER INSERT OR UPDATE OF listing_id,data OR DELETE ON public.external_listing_overrides
  FOR EACH ROW EXECUTE FUNCTION public.sync_external_variant_source();
CREATE TRIGGER zz_variant_catalog AFTER INSERT OR UPDATE OF listing_id,localized OR DELETE ON public.external_catalog
  FOR EACH ROW EXECUTE FUNCTION public.sync_external_variant_source();

CREATE FUNCTION public.invalidate_external_variant_scopes() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'Variant invalidation requires read committed' USING ERRCODE='0A000';
  END IF;
  IF NOT pg_try_advisory_xact_lock(78291332) THEN RAISE EXCEPTION 'Variant projection writer active' USING ERRCODE='55P03'; END IF;
  UPDATE public.external_variant_scopes SET phase='disabled' WHERE phase<>'disabled';
  RETURN NULL;
END
$$;
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_catalog_filter FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_variant_scopes();
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_catalog_search FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_variant_scopes();
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_catalog FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_variant_scopes();
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_vehicle_extras FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_variant_scopes();
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_listing_overrides FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_variant_scopes();
-- A repeatable-read request may have selected its ready scope but not yet
-- opened the members relation. TRUNCATE would empty that older snapshot too.
-- DELETE in the disabled scope's bounded cleanup preserves its visible tuples.
CREATE FUNCTION public.reject_external_variant_member_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Disable the variant scope and use bounded cleanup to remove members' USING ERRCODE='55000';
END
$$;
CREATE TRIGGER variant_truncate BEFORE TRUNCATE ON public.external_variant_members
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_external_variant_member_truncate();
ALTER TABLE public.external_variant_members ENABLE ALWAYS TRIGGER variant_truncate;
--> statement-breakpoint
-- One action per short transaction. All writers of the five source inputs and
-- this range walk share the catalogue writer lock, including direct SQL updates.
-- A row inserted/moved behind the keyset during a walk is maintained by its
-- source trigger. A second walk checks source→copy, then reverse checks extras.
CREATE FUNCTION public.maintain_external_variant_scope(action text,maker text,model text,token uuid,maximum integer)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE scope public.external_variant_scopes; item record; desired public.external_variant_members;
  copied public.external_variant_members; n integer:=0;
BEGIN
  IF action IS NULL OR action NOT IN ('start','step','disable','cleanup') OR maker IS NULL OR model IS NULL OR
    length(maker) NOT BETWEEN 1 AND 160 OR length(model) NOT BETWEEN 1 AND 160 OR token IS NULL OR
    maximum IS NULL OR maximum NOT BETWEEN 1 AND 128 OR current_setting('transaction_isolation')<>'read committed'
    OR (SELECT setting::bigint NOT BETWEEN 1 AND 1500 FROM pg_settings WHERE name='statement_timeout')
  THEN RAISE EXCEPTION 'Expected a scoped, bounded read-committed maintenance operation' USING ERRCODE='22023'; END IF;
  IF NOT pg_try_advisory_xact_lock(78291332) THEN RAISE EXCEPTION 'Catalogue writer busy' USING ERRCODE='55P03'; END IF;
  SELECT * INTO scope FROM public.external_variant_scopes s WHERE s.make_id=maker AND s.model_id=model FOR UPDATE;
  IF action='start' THEN
    IF scope.generation=token AND scope.phase<>'disabled' THEN RETURN scope.phase; END IF;
    IF scope.phase IS NOT NULL AND (scope.phase<>'disabled' OR scope.generation=token) THEN
      RAISE EXCEPTION 'Disable the active variant generation before starting a distinct one';
    END IF;
    INSERT INTO public.external_variant_scopes(make_id,model_id,generation,phase) VALUES(maker,model,token,'fill')
    ON CONFLICT(make_id,model_id) DO UPDATE SET generation=excluded.generation,phase='fill',mask=1,last_published_at=NULL,last_id=NULL;
    RETURN 'fill';
  END IF;
  IF scope.generation IS DISTINCT FROM token THEN RAISE EXCEPTION 'Unknown variant scope generation'; END IF;
  IF action='disable' THEN
    UPDATE public.external_variant_scopes SET phase='disabled' WHERE make_id=maker AND model_id=model;
    RETURN 'disabled';
  END IF;
  IF action='cleanup' THEN
    IF scope.phase<>'disabled' THEN RAISE EXCEPTION 'Cleanup requires a disabled scope'; END IF;
    DELETE FROM public.external_variant_members WHERE listing_id IN (SELECT m.listing_id FROM public.external_variant_members m
      WHERE m.make_id=maker AND m.model_id=model ORDER BY generation,listing_id LIMIT maximum);
    RETURN 'disabled';
  END IF;
  IF scope.phase IN ('disabled','ready') THEN RETURN scope.phase; END IF;
  IF scope.phase='reverse' THEN
    FOR item IN SELECT m.listing_id FROM public.external_variant_members m WHERE m.make_id=maker AND m.model_id=model
      AND m.generation=token AND m.listing_id>=coalesce(scope.last_id,'00000000-0000-0000-0000-000000000000'::uuid)
      AND m.listing_id IS DISTINCT FROM scope.last_id ORDER BY m.listing_id LIMIT maximum
    LOOP
      SELECT * INTO desired FROM public.read_external_variant_member(item.listing_id);
      SELECT * INTO STRICT copied FROM public.external_variant_members WHERE listing_id=item.listing_id;
      IF copied IS DISTINCT FROM desired THEN RAISE EXCEPTION 'Variant member reverse check failed'; END IF;
      n:=n+1;scope.last_id:=item.listing_id;
    END LOOP;
    IF n<maximum THEN scope.phase:='ready';scope.last_id:=NULL; END IF;
  ELSE
    -- Each arm follows (make,model,mask,published_at DESC,listing_id); tied
    -- timestamps seek by UUID, never rescan the front of a dense timestamp.
    FOR item IN
      SELECT * FROM (
        (SELECT f.listing_id,f.published_at FROM public.external_catalog_filter f
          WHERE f.make_id=maker AND f.model_id=model AND f.active AND f.locale_mask<>0 AND f.locale_mask=scope.mask
            AND scope.last_published_at IS NOT NULL AND f.published_at=scope.last_published_at AND f.listing_id>scope.last_id
          ORDER BY f.published_at DESC,f.listing_id LIMIT maximum)
        UNION ALL
        (SELECT f.listing_id,f.published_at FROM public.external_catalog_filter f
          WHERE f.make_id=maker AND f.model_id=model AND f.active AND f.locale_mask<>0 AND f.locale_mask=scope.mask
            AND f.published_at<coalesce(scope.last_published_at,'infinity'::timestamptz)
          ORDER BY f.published_at DESC,f.listing_id LIMIT maximum)
      ) seek ORDER BY published_at DESC,listing_id LIMIT maximum
    LOOP
      IF scope.phase='fill' THEN PERFORM public.refresh_external_variant_member(item.listing_id);
      ELSE
        SELECT * INTO desired FROM public.read_external_variant_member(item.listing_id);
        SELECT * INTO copied FROM public.external_variant_members WHERE listing_id=item.listing_id;
        IF copied IS DISTINCT FROM desired THEN RAISE EXCEPTION 'Variant member forward check failed'; END IF;
      END IF;
      n:=n+1;scope.last_id:=item.listing_id;scope.last_published_at:=item.published_at;
    END LOOP;
    IF n<maximum THEN
      scope.last_id:=NULL;scope.last_published_at:=NULL;
      IF scope.mask<7 THEN scope.mask:=scope.mask+1;
      ELSE
        scope.phase:=CASE WHEN scope.phase='fill' THEN 'verify' ELSE 'reverse' END;scope.mask:=1;
      END IF;
    END IF;
  END IF;
  UPDATE public.external_variant_scopes SET phase=scope.phase,mask=scope.mask,last_id=scope.last_id,last_published_at=scope.last_published_at
    WHERE make_id=maker AND model_id=model;
  RETURN scope.phase;
END
$$;
REVOKE ALL ON FUNCTION public.refresh_external_variant_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.maintain_external_variant_scope(text,text,text,uuid,integer) FROM PUBLIC;
