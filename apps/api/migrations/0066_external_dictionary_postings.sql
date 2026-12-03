-- One immutable spelling dictionary per language. No request starts a build.
SET LOCAL lock_timeout='250ms';
SET LOCAL statement_timeout='5s';
SELECT public.guard_external_keyword_term_writer();
--> statement-breakpoint
CREATE TABLE public.external_dictionary_state (
  locale text PRIMARY KEY CHECK (locale IN ('en','ru')),
  generation uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('fill','verify','ready','disabled')),
  after_id uuid,
  disabled_reason text
);
CREATE TABLE public.external_dictionary_terms (
  term_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  locale text NOT NULL REFERENCES public.external_dictionary_state(locale),
  literal text COLLATE "C" NOT NULL,
  anchor text COLLATE "C" GENERATED ALWAYS AS (left(literal,3)) STORED,
  member_count integer NOT NULL DEFAULT 0 CHECK (member_count>=0),
  verified_count integer NOT NULL DEFAULT 0 CHECK (verified_count>=0),
  UNIQUE(locale,literal),
  UNIQUE(term_id,locale)
) WITH (fillfactor=80);
CREATE INDEX external_dictionary_anchor_idx ON public.external_dictionary_terms(locale,anchor);
CREATE TABLE public.external_dictionary_members (
  locale text NOT NULL,
  listing_id uuid NOT NULL,
  term_id integer NOT NULL,
  published_at timestamptz NOT NULL,
  PRIMARY KEY(locale,listing_id,term_id),
  FOREIGN KEY(term_id,locale) REFERENCES public.external_dictionary_terms(term_id,locale)
);
CREATE INDEX external_dictionary_order_idx ON public.external_dictionary_members(term_id,locale,published_at DESC,listing_id);

-- A LIKE literal can match only if its first three characters occur. The
-- document is already lowercased by the source projection. strpos verifies
-- the whole spelling, including duplicate, overlapping and cross-brand hits.
CREATE FUNCTION public.external_dictionary_matches(lang text, doc text) RETURNS integer[]
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
  SELECT coalesce(array_agg(t.term_id ORDER BY t.term_id),'{}'::integer[])
  FROM public.external_dictionary_terms t WHERE t.locale=lang AND
    t.anchor=ANY(ARRAY(SELECT DISTINCT substr(doc,i,3) COLLATE "C" FROM generate_series(1,char_length(doc)-2) i))
    AND strpos(doc COLLATE "C",t.literal)>0
$$;

CREATE FUNCTION public.refresh_external_dictionary_member(lang text, target uuid, doc text, published timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE state public.external_dictionary_state; wanted integer[]:='{}'; checked boolean;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  SELECT * INTO state FROM public.external_dictionary_state WHERE locale=lang AND phase<>'disabled';
  IF NOT FOUND THEN RETURN; END IF;
  -- Preserve source writes even if an exceptional document exceeds the
  -- bounded matcher. Readers in this transaction immediately use the old path.
  IF octet_length(doc)>8192 THEN
    UPDATE public.external_dictionary_state SET phase='disabled',disabled_reason='document_bytes' WHERE locale=lang;
    RETURN;
  END IF;
  IF doc IS NOT NULL THEN wanted:=public.external_dictionary_matches(lang,doc); END IF;
  IF cardinality(wanted)>64 THEN
    UPDATE public.external_dictionary_state SET phase='disabled',disabled_reason='document_fanout' WHERE locale=lang;
    RETURN;
  END IF;
  checked:=state.phase='verify' AND target<=state.after_id;
  WITH removed AS (
    DELETE FROM public.external_dictionary_members m WHERE m.locale=lang AND m.listing_id=target
      AND NOT(m.term_id=ANY(wanted)) RETURNING m.term_id
  ), added AS (
    INSERT INTO public.external_dictionary_members(locale,listing_id,term_id,published_at)
    SELECT lang,target,w,published FROM unnest(wanted) w
    WHERE NOT EXISTS (SELECT FROM public.external_dictionary_members m WHERE (m.locale,m.listing_id,m.term_id)=(lang,target,w))
    RETURNING term_id
  ), changes AS (SELECT term_id,1 AS delta FROM added UNION ALL SELECT term_id,-1 FROM removed)
  UPDATE public.external_dictionary_terms t SET member_count=t.member_count+c.delta,
    verified_count=t.verified_count+CASE WHEN checked THEN c.delta ELSE 0 END FROM changes c WHERE t.term_id=c.term_id;
  UPDATE public.external_dictionary_members m SET published_at=published
    WHERE m.locale=lang AND m.listing_id=target AND m.published_at IS DISTINCT FROM published AND m.term_id=ANY(wanted);
END $$;

CREATE FUNCTION public.sync_external_dictionary_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN PERFORM public.refresh_external_dictionary_member(OLD.locale,OLD.listing_id,NULL,NULL);
  ELSE
    IF TG_OP='UPDATE' AND (OLD.locale,OLD.listing_id) IS DISTINCT FROM (NEW.locale,NEW.listing_id) THEN
      PERFORM public.refresh_external_dictionary_member(OLD.locale,OLD.listing_id,NULL,NULL);
    END IF;
    PERFORM public.refresh_external_dictionary_member(NEW.locale,NEW.listing_id,NEW.search_document,NEW.published_at);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER dictionary_member_insert AFTER INSERT ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_dictionary_member();
CREATE TRIGGER dictionary_member_delete AFTER DELETE ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_dictionary_member();
CREATE TRIGGER dictionary_member_update AFTER UPDATE ON public.external_catalog_keyword_match
FOR EACH ROW WHEN ((NEW.locale,NEW.listing_id,NEW.search_document,NEW.published_at)
  IS DISTINCT FROM (OLD.locale,OLD.listing_id,OLD.search_document,OLD.published_at))
EXECUTE FUNCTION public.sync_external_dictionary_member();

CREATE FUNCTION public.invalidate_external_dictionary() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_dictionary_state SET phase='disabled',disabled_reason='source_reset' WHERE phase<>'disabled';
  RETURN NULL;
END $$;
-- TRUNCATE is not MVCC-safe. A prior reader may have read the term count
-- without touching members yet. Disabled generations must use bounded DELETE.
CREATE FUNCTION public.reject_external_dictionary_truncate() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'Use disabled dictionary cleanup to preserve in-flight readers' USING ERRCODE='55000'; END $$;
CREATE TRIGGER dictionary_members_truncated BEFORE TRUNCATE ON public.external_dictionary_members
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_external_dictionary_truncate();
ALTER TABLE public.external_dictionary_members ENABLE ALWAYS TRIGGER dictionary_members_truncated;
CREATE TRIGGER dictionary_reset AFTER TRUNCATE ON public.external_catalog_keyword_match FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_dictionary();
CREATE TRIGGER dictionary_reset_en AFTER TRUNCATE ON public.external_catalog_keyword_match_en FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_dictionary();
CREATE TRIGGER dictionary_reset_ru AFTER TRUNCATE ON public.external_catalog_keyword_match_ru FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_dictionary();
CREATE TRIGGER dictionary_reset_state AFTER UPDATE ON public.external_catalog_keyword_match_state FOR EACH ROW WHEN(OLD.ready AND NOT NEW.ready) EXECUTE FUNCTION public.invalidate_external_dictionary();
CREATE TRIGGER dictionary_reset_state_delete AFTER DELETE OR TRUNCATE ON public.external_catalog_keyword_match_state FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_external_dictionary();
--> statement-breakpoint
CREATE FUNCTION public.begin_external_dictionary(lang text, token uuid, spellings text[]) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE words text[]; current_phase text;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF token IS NULL OR lang IS NULL OR lang NOT IN ('en','ru') OR NOT public.external_keyword_term_source_ready(lang)
    OR spellings IS NULL OR cardinality(spellings) NOT BETWEEN 1 AND 4096
    OR EXISTS (SELECT FROM unnest(spellings) w WHERE w IS NULL OR char_length(w) NOT BETWEEN 3 AND 100
      OR w<>btrim(w) OR w ~ '[[:cntrl:]]') THEN RAISE EXCEPTION 'Invalid keyword source or dictionary' USING ERRCODE='22023'; END IF;
  SELECT array_agg(word ORDER BY word COLLATE "C") INTO words FROM (SELECT DISTINCT lower(w) COLLATE "C" AS word FROM unnest(spellings) w) n;
  SELECT phase INTO current_phase FROM public.external_dictionary_state WHERE locale=lang;
  IF FOUND THEN
    IF current_phase='disabled' OR NOT EXISTS (SELECT FROM public.external_dictionary_state WHERE locale=lang AND generation=token) OR words IS DISTINCT FROM (SELECT array_agg(literal ORDER BY literal COLLATE "C") FROM public.external_dictionary_terms WHERE locale=lang) THEN
      RAISE EXCEPTION 'Disable and clean the prior dictionary before replacement' USING ERRCODE='55000'; END IF;
    RETURN current_phase;
  END IF;
  INSERT INTO public.external_dictionary_state(locale,generation,phase) VALUES(lang,token,'fill');
  INSERT INTO public.external_dictionary_terms(locale,literal) SELECT lang,w FROM unnest(words) w;
  RETURN 'fill';
END $$;
CREATE FUNCTION public.step_external_dictionary(lang text, token uuid, batch_size integer DEFAULT 32) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE state public.external_dictionary_state; ids uuid[]; target uuid; doc text; stamp timestamptz;
        expected integer[]; seen integer[]; wrong_order boolean;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'Invalid dictionary batch size' USING ERRCODE='22023'; END IF;
  SELECT * INTO STRICT state FROM public.external_dictionary_state WHERE locale=lang AND generation=token FOR UPDATE;
  IF state.phase IN ('ready','disabled') THEN RETURN state.phase; END IF;
  IF NOT public.external_keyword_term_source_ready(lang) THEN RAISE EXCEPTION 'Keyword source is unavailable' USING ERRCODE='55000'; END IF;
  SELECT array_agg(listing_id ORDER BY listing_id) INTO ids FROM (
    SELECT listing_id FROM (
      (SELECT listing_id FROM public.external_catalog_keyword_match WHERE locale=lang
        AND listing_id>=coalesce(state.after_id,'00000000-0000-0000-0000-000000000000'::uuid)
        AND listing_id IS DISTINCT FROM state.after_id ORDER BY listing_id LIMIT batch_size)
      UNION
      (SELECT DISTINCT listing_id FROM public.external_dictionary_members WHERE state.phase='verify' AND locale=lang
        AND listing_id>=coalesce(state.after_id,'00000000-0000-0000-0000-000000000000'::uuid)
        AND listing_id IS DISTINCT FROM state.after_id ORDER BY listing_id LIMIT batch_size)
    ) keys ORDER BY listing_id LIMIT batch_size
  ) selected;
  FOREACH target IN ARRAY coalesce(ids,'{}'::uuid[]) LOOP
    SELECT search_document,published_at INTO doc,stamp FROM public.external_catalog_keyword_match WHERE locale=lang AND listing_id=target;
    IF state.phase='fill' THEN
      PERFORM public.refresh_external_dictionary_member(lang,target,doc,stamp);
    ELSE
      IF octet_length(doc)>8192 THEN RAISE EXCEPTION 'Oversize dictionary source' USING ERRCODE='55000'; END IF;
      expected:=coalesce(public.external_dictionary_matches(lang,doc),'{}'::integer[]);
      SELECT coalesce(array_agg(term_id ORDER BY term_id),'{}'::integer[]),bool_or(published_at IS DISTINCT FROM stamp)
        INTO seen,wrong_order FROM public.external_dictionary_members WHERE locale=lang AND listing_id=target;
      IF expected<>seen OR wrong_order THEN RAISE EXCEPTION 'Dictionary membership or order mismatch' USING ERRCODE='55000'; END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM public.external_dictionary_state WHERE locale=lang AND phase='disabled') THEN RETURN 'disabled'; END IF;
  IF state.phase='verify' AND cardinality(ids)>0 THEN
    WITH checked AS (SELECT term_id,count(*)::int AS n FROM public.external_dictionary_members
      WHERE locale=lang AND listing_id=ANY(ids) GROUP BY term_id)
    UPDATE public.external_dictionary_terms t SET verified_count=t.verified_count+c.n FROM checked c WHERE t.term_id=c.term_id;
  END IF;
  IF coalesce(cardinality(ids),0)<batch_size THEN
    IF state.phase='verify' AND EXISTS(SELECT FROM public.external_dictionary_terms WHERE locale=lang AND member_count<>verified_count) THEN
      RAISE EXCEPTION 'Dictionary total mismatch' USING ERRCODE='55000'; END IF;
    UPDATE public.external_dictionary_state SET phase=CASE phase WHEN 'fill' THEN 'verify' ELSE 'ready' END,after_id=NULL
      WHERE locale=lang RETURNING phase INTO state.phase;
  ELSE
    UPDATE public.external_dictionary_state SET after_id=ids[cardinality(ids)] WHERE locale=lang;
  END IF;
  RETURN state.phase;
END $$;
CREATE FUNCTION public.disable_external_dictionary(lang text, token uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_dictionary_state SET phase='disabled',disabled_reason='operator' WHERE locale=lang AND generation=token;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown dictionary generation' USING ERRCODE='55000'; END IF;
END $$;
CREATE FUNCTION public.clean_external_dictionary(lang text, token uuid, batch_size integer DEFAULT 128) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE removed integer;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 128 OR NOT EXISTS (SELECT FROM public.external_dictionary_state WHERE locale=lang AND generation=token AND phase='disabled') THEN
    RAISE EXCEPTION 'Expected bounded cleanup of a disabled dictionary' USING ERRCODE='55000'; END IF;
  WITH page AS MATERIALIZED (SELECT listing_id,term_id FROM public.external_dictionary_members WHERE locale=lang ORDER BY listing_id,term_id LIMIT batch_size)
  DELETE FROM public.external_dictionary_members m USING page p WHERE (m.locale,m.listing_id,m.term_id)=(lang,p.listing_id,p.term_id);
  GET DIAGNOSTICS removed=ROW_COUNT;
  IF removed<batch_size THEN DELETE FROM public.external_dictionary_terms WHERE locale=lang; DELETE FROM public.external_dictionary_state WHERE locale=lang; END IF;
  RETURN removed;
END $$;
CREATE VIEW public.external_dictionary_terms_ready AS
  SELECT t.term_id,t.locale,t.literal,t.member_count FROM public.external_dictionary_state s JOIN public.external_dictionary_terms t USING(locale)
  WHERE s.phase='ready' AND public.external_keyword_term_source_ready(s.locale);
REVOKE ALL ON FUNCTION public.refresh_external_dictionary_member(text,uuid,text,timestamptz),public.sync_external_dictionary_member(),
  public.invalidate_external_dictionary(),public.begin_external_dictionary(text,uuid,text[]),public.step_external_dictionary(text,uuid,integer),
  public.disable_external_dictionary(text,uuid),public.clean_external_dictionary(text,uuid,integer) FROM PUBLIC;
