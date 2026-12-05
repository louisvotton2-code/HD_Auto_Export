-- Small inputs for staff catalogue matching. Publication revisions and their
-- optional localization are separately immutable; either can arrive first
-- relative to a maintenance pass. Retain the independently versioned sources.
SET LOCAL lock_timeout = '250ms';
SET LOCAL statement_timeout = '5s';
CREATE TABLE public.staff_catalog_publications (
  publication_id uuid PRIMARY KEY REFERENCES public.vehicle_publications(id) ON DELETE CASCADE,
  data jsonb NOT NULL
);
CREATE TABLE public.staff_catalog_localizations (
  publication_id uuid PRIMARY KEY REFERENCES public.publication_localizations(publication_id) ON DELETE CASCADE,
  data jsonb NOT NULL,
  projections jsonb NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION public.staff_catalog_publication_input(doc jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object(
    'source',jsonb_build_object('kind',doc#>'{source,kind}'),
    'facts',jsonb_build_object('mileageKm',doc#>'{facts,mileageKm}','modelYear',doc#>'{facts,modelYear}',
                 'powertrain',doc#>'{facts,powertrain}') ||
      (SELECT jsonb_object_agg(ref,jsonb_build_object('id',doc#>ARRAY['facts',ref,'id'],
                  'name',doc#>ARRAY['facts',ref,'name']))
       FROM unnest(ARRAY['make','model','trim','generation']) ref),
    'price',jsonb_build_object('money',jsonb_build_object('amount',doc#>'{price,money,amount}',
                                          'currency',doc#>'{price,money,currency}')),
    'exportStatus',doc->'exportStatus',
    'content',jsonb_build_object('title',jsonb_build_object('translations',
      (SELECT jsonb_object_agg(lang,jsonb_build_object('text',doc#>ARRAY['content','title','translations',lang,'text']))
       FROM unnest(ARRAY['zh','en','ru']) lang)))
  )
$$;
CREATE FUNCTION public.staff_catalog_localization_input(doc jsonb, projected jsonb)
RETURNS TABLE(data jsonb,projections jsonb)
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object(
    'facts',jsonb_build_object('generation',jsonb_build_object('id',doc#>'{facts,generation,id}'),
                               'drivetrain',doc#>'{facts,drivetrain}'),
    'fields',coalesce((SELECT jsonb_agg(jsonb_build_object('ref',field->'ref','translations',
      (SELECT jsonb_object_agg(lang,jsonb_build_object('text',field#>ARRAY['translations',lang,'text']))
       FROM unnest(ARRAY['zh','en','ru']) lang)) ORDER BY ord)
      FROM jsonb_array_elements(doc->'fields') WITH ORDINALITY AS f(field,ord)
      WHERE field->>'ref' IN ('make','model','trim','generation')),'[]'::jsonb)
  ), jsonb_build_object('policyVersion',projected->'policyVersion') ||
    (SELECT jsonb_object_agg(lang,jsonb_build_object('display',
       (SELECT jsonb_object_agg(ref,jsonb_build_object('text',projected#>ARRAY[lang,'display',ref,'text']))
        FROM unnest(ARRAY['make','model','trim','generation']) ref)))
     FROM unnest(ARRAY['zh','en','ru']) lang)
$$;
--> statement-breakpoint
CREATE FUNCTION public.insert_staff_catalog_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.staff_catalog_publications(publication_id,data)
    VALUES (NEW.id,public.staff_catalog_publication_input(NEW.data));
  RETURN NULL;
END $$;
CREATE FUNCTION public.insert_staff_catalog_localization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.staff_catalog_localizations(publication_id,data,projections)
    SELECT NEW.publication_id,i.* FROM public.staff_catalog_localization_input(NEW.data,NEW.projections) i;
  RETURN NULL;
END $$;
CREATE TRIGGER staff_catalog_publication_insert AFTER INSERT ON public.vehicle_publications
  FOR EACH ROW EXECUTE FUNCTION public.insert_staff_catalog_publication();
CREATE TRIGGER staff_catalog_localization_insert AFTER INSERT ON public.publication_localizations
  FOR EACH ROW EXECUTE FUNCTION public.insert_staff_catalog_localization();
REVOKE ALL ON FUNCTION public.insert_staff_catalog_publication() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.insert_staff_catalog_localization() FROM PUBLIC;
--> statement-breakpoint
-- One keyset slice, independently retryable. The current pointer is checked at
-- read time; a concurrently replaced revision is harmless. A late translation
-- inserts via its own trigger. Never fetch historical snapshots on a request.
CREATE FUNCTION public.fill_staff_catalog_inputs(after_vehicle uuid, batch_size integer)
RETURNS TABLE(next_vehicle uuid,examined integer) LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Staff catalogue batch size must be 1..128' USING ERRCODE='22023';
  END IF;
  RETURN QUERY WITH picked AS MATERIALIZED (
    SELECT v.id,v.published_revision_id AS revision FROM public.vehicles v
    WHERE v.id >= coalesce(after_vehicle,'00000000-0000-0000-0000-000000000000'::uuid)
      AND v.id IS DISTINCT FROM after_vehicle ORDER BY v.id LIMIT batch_size
  ), publications AS (
    INSERT INTO public.staff_catalog_publications(publication_id,data)
    SELECT p.id,public.staff_catalog_publication_input(p.data) FROM picked
    JOIN public.vehicle_publications p ON p.id=picked.revision
    WHERE NOT EXISTS(SELECT FROM public.staff_catalog_publications i WHERE i.publication_id=p.id)
    ON CONFLICT DO NOTHING
  ), localizations AS (
    INSERT INTO public.staff_catalog_localizations(publication_id,data,projections)
    SELECT l.publication_id,i.* FROM picked JOIN public.publication_localizations l ON l.publication_id=picked.revision
    CROSS JOIN LATERAL public.staff_catalog_localization_input(l.data,l.projections) i
    WHERE NOT EXISTS(SELECT FROM public.staff_catalog_localizations s WHERE s.publication_id=l.publication_id)
    ON CONFLICT DO NOTHING
  ) SELECT (SELECT id FROM picked ORDER BY id DESC LIMIT 1),count(*)::int FROM picked;
END $$;
REVOKE ALL ON FUNCTION public.fill_staff_catalog_inputs(uuid,integer) FROM PUBLIC;
