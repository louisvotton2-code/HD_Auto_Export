-- Sparse indexes for operator-configured literal terms. Ordinary query text
-- cannot create registry rows. Both the registry and postings start empty.
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '10s';

CREATE TABLE public.external_keyword_terms (
  term_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  locale text NOT NULL CHECK (locale IN ('en','ru','zh')),
  literal text COLLATE "C" NOT NULL CHECK (
    char_length(literal) BETWEEN 2 AND 100 AND literal=btrim(literal)
    AND literal=lower(literal COLLATE "default") COLLATE "C"
    AND literal !~ '[[:cntrl:]]' AND literal !~ '^hx[0-9]+$'
  ),
  phase text NOT NULL DEFAULT 'building' CHECK (phase IN ('building','verifying','ready','disabled')),
  ready boolean GENERATED ALWAYS AS (phase='ready') STORED,
  member_count bigint NOT NULL DEFAULT 0 CHECK (member_count>=0),
  scan_after uuid,
  verify_after uuid,
  verified_count bigint NOT NULL DEFAULT 0 CHECK (verified_count>=0),
  UNIQUE (locale,literal)
);

CREATE TABLE public.external_keyword_term_members (
  term_id integer NOT NULL REFERENCES public.external_keyword_terms(term_id),
  listing_id uuid NOT NULL,
  published_at timestamptz NOT NULL,
  PRIMARY KEY (term_id,listing_id)
);

CREATE INDEX external_keyword_term_members_order_idx ON public.external_keyword_term_members
  (term_id,published_at DESC,listing_id);

CREATE FUNCTION public.external_keyword_term_pattern(term text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
  SELECT '%' || replace(replace(replace(term,chr(92),chr(92)||chr(92)),
    '%',chr(92)||'%'),'_',chr(92)||'_') || '%'
$$;

CREATE FUNCTION public.external_keyword_term_source_ready(source_locale text) RETURNS boolean
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce(CASE
    WHEN source_locale='zh' THEN (SELECT ready FROM public.external_catalog_keyword_match_zh_state WHERE id=1)
    WHEN source_locale IN ('en','ru') THEN (SELECT ready FROM public.external_catalog_keyword_match_state WHERE id=1)
  END,false)
$$;

CREATE VIEW public.external_keyword_terms_ready AS
  SELECT t.term_id,t.locale,t.literal,t.member_count
  FROM public.external_keyword_terms t
  WHERE t.ready AND public.external_keyword_term_source_ready(t.locale);

CREATE FUNCTION public.guard_external_keyword_term_writer() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'Term posting maintenance requires read committed writes' USING ERRCODE='0A000';
  END IF;
  -- Projection triggers already hold their relation locks. Do not wait for a
  -- writer that may need those relations. Source writes normally own this lock.
  IF NOT pg_try_advisory_xact_lock(78291332) THEN
    RAISE EXCEPTION 'Keyword match writer is active' USING ERRCODE='55P03';
  END IF;
END;
$$;

CREATE FUNCTION public.begin_external_keyword_term_postings(source_locale text, search_literal text) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  normalized text := lower(btrim(search_literal));
  target public.external_keyword_terms%ROWTYPE;
BEGIN
  IF source_locale IS NULL OR source_locale NOT IN ('en','ru','zh') OR normalized IS NULL
     OR char_length(normalized) NOT BETWEEN 2 AND 100 OR normalized ~ '[[:cntrl:]]'
     OR normalized ~ '^hx[0-9]+$' THEN
    RAISE EXCEPTION 'Invalid configured keyword term' USING ERRCODE='22023';
  END IF;
  PERFORM public.guard_external_keyword_term_writer();
  IF NOT public.external_keyword_term_source_ready(source_locale) THEN
    RAISE EXCEPTION 'The requested locale keyword projection is not ready' USING ERRCODE='55000';
  END IF;
  SELECT * INTO target FROM public.external_keyword_terms
    WHERE locale=source_locale AND literal=normalized COLLATE "C";
  IF FOUND THEN
    IF target.phase='disabled' THEN
      RAISE EXCEPTION 'Clean up the disabled keyword term first' USING ERRCODE='55000';
    END IF;
    RETURN target.term_id;
  END IF;
  -- Disabled rows must finish cleanup before freeing a slot, bounding the
  -- registry and independent verification even with abandoned operations.
  IF (SELECT count(*) FROM public.external_keyword_terms)>=24 THEN
    RAISE EXCEPTION 'At most 24 keyword terms may be registered' USING ERRCODE='54000';
  END IF;
  INSERT INTO public.external_keyword_terms(locale,literal) VALUES (source_locale,normalized)
  RETURNING * INTO target;
  RETURN target.term_id;
END;
$$;

-- Two short, indexable source ID ranges. The text lookup only follows a
-- selected ID, even when the literal hits a large part of the catalog.
CREATE FUNCTION public.external_keyword_term_source_ids(source_locale text, after_id uuid, batch_size integer)
RETURNS TABLE(listing_id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT picked.listing_id FROM (
    (SELECT s.listing_id FROM public.external_catalog_keyword_match_zh s
     WHERE source_locale='zh' AND s.listing_id>=coalesce(after_id,'00000000-0000-0000-0000-000000000000'::uuid)
       AND s.listing_id IS DISTINCT FROM after_id
     ORDER BY s.listing_id LIMIT batch_size)
    UNION ALL
    (SELECT s.listing_id FROM public.external_catalog_keyword_match s
     WHERE source_locale IN ('en','ru') AND s.locale=source_locale
       AND s.listing_id>=coalesce(after_id,'00000000-0000-0000-0000-000000000000'::uuid)
       AND s.listing_id IS DISTINCT FROM after_id
     ORDER BY s.listing_id LIMIT batch_size)
  ) picked
$$;

CREATE FUNCTION public.external_keyword_term_match_id(source_locale text, source_listing uuid, term_pattern text)
RETURNS timestamptz
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT found.published_at FROM (
    (SELECT s.published_at,s.search_document FROM public.external_catalog_keyword_match_zh s
     WHERE source_locale='zh' AND s.listing_id=source_listing OFFSET 0)
    UNION ALL
    (SELECT s.published_at,s.search_document FROM public.external_catalog_keyword_match s
     WHERE source_locale IN ('en','ru') AND s.locale=source_locale AND s.listing_id=source_listing OFFSET 0)
  ) found WHERE found.search_document LIKE term_pattern ESCAPE E'\\'
$$;

CREATE FUNCTION public.advance_external_keyword_term_postings(target_term integer, batch_size integer DEFAULT 128) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  target public.external_keyword_terms%ROWTYPE;
  cursor_id uuid;
  processed integer;
  matched bigint;
  mismatch boolean;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Keyword term batch must be 1 through 128' USING ERRCODE='22023';
  END IF;
  PERFORM public.guard_external_keyword_term_writer();
  SELECT * INTO STRICT target FROM public.external_keyword_terms WHERE term_id=target_term FOR UPDATE;
  IF target.phase='disabled' OR NOT public.external_keyword_term_source_ready(target.locale) THEN
    RAISE EXCEPTION 'The term or source projection is unavailable' USING ERRCODE='55000';
  END IF;
  IF target.phase='ready' THEN RETURN 'ready'; END IF;

  IF target.phase='building' THEN
    WITH page AS MATERIALIZED (
      SELECT listing_id FROM public.external_keyword_term_source_ids(target.locale,target.scan_after,batch_size)
    ), expected AS MATERIALIZED (
      SELECT listing_id,public.external_keyword_term_match_id(target.locale,listing_id,
        public.external_keyword_term_pattern(target.literal)) AS published_at FROM page
    ), inserted AS (
      INSERT INTO public.external_keyword_term_members(term_id,listing_id,published_at)
      SELECT target_term,listing_id,published_at FROM expected WHERE published_at IS NOT NULL
      ON CONFLICT (term_id,listing_id) DO NOTHING
      RETURNING listing_id
    )
    SELECT (SELECT listing_id FROM page ORDER BY listing_id DESC LIMIT 1),
      (SELECT count(*)::int FROM page),(SELECT count(*) FROM inserted)
    INTO cursor_id,processed,matched;
    UPDATE public.external_keyword_terms
    SET scan_after=coalesce(cursor_id,scan_after),member_count=member_count+matched,
      phase=CASE WHEN processed<batch_size THEN 'verifying' ELSE 'building' END
    WHERE term_id=target_term RETURNING * INTO target;
  ELSE
    -- A union of the next ID ranges notices both missing matches and extra
    -- postings, including IDs which no longer exist in either source leaf.
    WITH posting_ids AS MATERIALIZED (
      SELECT m.listing_id FROM public.external_keyword_term_members m WHERE m.term_id=target_term
        AND m.listing_id>=coalesce(target.verify_after,'00000000-0000-0000-0000-000000000000'::uuid)
        AND m.listing_id IS DISTINCT FROM target.verify_after
      ORDER BY m.listing_id LIMIT batch_size
    ), page AS MATERIALIZED (
      SELECT listing_id FROM (
        SELECT listing_id FROM public.external_keyword_term_source_ids(target.locale,target.verify_after,batch_size)
        UNION SELECT listing_id FROM posting_ids
      ) keys ORDER BY listing_id LIMIT batch_size
    ), checks AS MATERIALIZED (
      SELECT p.listing_id,m.published_at AS posted,
        public.external_keyword_term_match_id(target.locale,p.listing_id,
          public.external_keyword_term_pattern(target.literal)) AS expected
      FROM page p LEFT JOIN public.external_keyword_term_members m
        ON m.term_id=target_term AND m.listing_id=p.listing_id
    )
    SELECT (SELECT listing_id FROM page ORDER BY listing_id DESC LIMIT 1),
      count(*)::int,count(posted),coalesce(bool_or(posted IS DISTINCT FROM expected),false)
    INTO cursor_id,processed,matched,mismatch FROM checks;
    IF mismatch OR (processed<batch_size AND target.verified_count+matched<>target.member_count) THEN
      RAISE EXCEPTION 'Keyword term verification found divergent membership or count' USING ERRCODE='55000';
    END IF;
    UPDATE public.external_keyword_terms
    SET verify_after=coalesce(cursor_id,verify_after),verified_count=verified_count+matched,
      phase=CASE WHEN processed<batch_size THEN 'ready' ELSE 'verifying' END
    WHERE term_id=target_term RETURNING * INTO target;
  END IF;
  IF NOT public.external_keyword_term_source_ready(target.locale) THEN
    RAISE EXCEPTION 'Keyword projection changed readiness during maintenance' USING ERRCODE='55000';
  END IF;
  RETURN target.phase;
END;
$$;

CREATE FUNCTION public.disable_external_keyword_term_postings(target_term integer) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_keyword_terms SET phase='disabled' WHERE term_id=target_term AND phase<>'disabled';
END;
$$;

CREATE FUNCTION public.cleanup_external_keyword_term_postings(target_term integer, batch_size integer DEFAULT 128) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  target_phase text;
  removed integer;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Keyword term batch must be 1 through 128' USING ERRCODE='22023';
  END IF;
  PERFORM public.guard_external_keyword_term_writer();
  SELECT phase INTO target_phase FROM public.external_keyword_terms WHERE term_id=target_term FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF target_phase<>'disabled' THEN
    RAISE EXCEPTION 'Disable the keyword term before cleanup' USING ERRCODE='55000';
  END IF;
  WITH page AS MATERIALIZED (
    SELECT listing_id FROM public.external_keyword_term_members WHERE term_id=target_term
    ORDER BY listing_id LIMIT batch_size
  )
  DELETE FROM public.external_keyword_term_members m USING page p
  WHERE m.term_id=target_term AND m.listing_id=p.listing_id;
  GET DIAGNOSTICS removed=ROW_COUNT;
  IF NOT EXISTS (SELECT FROM public.external_keyword_term_members WHERE term_id=target_term) THEN
    DELETE FROM public.external_keyword_terms WHERE term_id=target_term;
  END IF;
  RETURN removed;
END;
$$;

CREATE FUNCTION public.apply_external_keyword_term_postings(
  source_locale text, source_listing uuid, current_document text, current_published_at timestamptz
) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  WITH targets AS MATERIALIZED (
    SELECT t.term_id,coalesce(current_document LIKE public.external_keyword_term_pattern(t.literal) ESCAPE E'\\',false) AS wanted
    FROM public.external_keyword_terms t WHERE t.locale=source_locale AND t.phase<>'disabled'
  ), prior AS MATERIALIZED (
    SELECT m.term_id,m.published_at FROM targets t JOIN public.external_keyword_term_members m
      ON m.term_id=t.term_id AND m.listing_id=source_listing
  ), removed AS (
    DELETE FROM public.external_keyword_term_members m USING targets t
    WHERE m.term_id=t.term_id AND m.listing_id=source_listing AND NOT t.wanted
    RETURNING m.term_id
  ), upserted AS (
    INSERT INTO public.external_keyword_term_members AS current_member(term_id,listing_id,published_at)
    SELECT t.term_id,source_listing,current_published_at FROM targets t
    WHERE t.wanted AND NOT EXISTS (
      SELECT FROM prior p WHERE p.term_id=t.term_id AND p.published_at=current_published_at
    )
    ON CONFLICT (term_id,listing_id) DO UPDATE SET published_at=excluded.published_at
      WHERE current_member.published_at IS DISTINCT FROM excluded.published_at
    RETURNING term_id
  ), changes AS (
    SELECT term_id,-1 AS delta FROM removed
    UNION ALL
    SELECT u.term_id,1 FROM upserted u WHERE NOT EXISTS (SELECT FROM prior p WHERE p.term_id=u.term_id)
  )
  UPDATE public.external_keyword_terms t
  SET member_count=t.member_count+c.delta,
    verified_count=t.verified_count+
      CASE WHEN t.phase='verifying' AND source_listing<=t.verify_after THEN c.delta ELSE 0 END
  FROM changes c WHERE t.term_id=c.term_id;
END;
$$;

CREATE FUNCTION public.sync_external_keyword_term_postings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    PERFORM public.apply_external_keyword_term_postings(OLD.locale,OLD.listing_id,NULL,NULL);
  ELSE
    IF TG_OP='UPDATE' AND ROW(OLD.locale,OLD.listing_id) IS DISTINCT FROM ROW(NEW.locale,NEW.listing_id) THEN
      PERFORM public.apply_external_keyword_term_postings(OLD.locale,OLD.listing_id,NULL,NULL);
    END IF;
    PERFORM public.apply_external_keyword_term_postings(NEW.locale,NEW.listing_id,NEW.search_document,NEW.published_at);
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.reset_external_keyword_term_postings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_keyword_terms
  SET phase='disabled'
  WHERE phase<>'disabled' AND
    ((TG_ARGV[0]='zh' AND locale='zh') OR (TG_ARGV[0]='en-ru' AND locale IN ('en','ru')));
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_external_keyword_term_writer() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.begin_external_keyword_term_postings(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.external_keyword_term_source_ids(text,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.external_keyword_term_match_id(text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.advance_external_keyword_term_postings(integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.disable_external_keyword_term_postings(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_external_keyword_term_postings(integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_external_keyword_term_postings(text,uuid,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_external_keyword_term_postings() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reset_external_keyword_term_postings() FROM PUBLIC;

-- A migrating session never waits behind the supplier writer while holding
-- relation locks. Trigger creation scans no vehicle rows.
SELECT public.guard_external_keyword_term_writer();

CREATE TRIGGER external_keyword_term_sync_insert AFTER INSERT ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_keyword_term_postings();
CREATE TRIGGER external_keyword_term_sync_delete AFTER DELETE ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_keyword_term_postings();
CREATE TRIGGER external_keyword_term_sync_update AFTER UPDATE ON public.external_catalog_keyword_match
FOR EACH ROW WHEN (
  ROW(OLD.locale,OLD.listing_id,OLD.search_document,OLD.published_at)
    IS DISTINCT FROM ROW(NEW.locale,NEW.listing_id,NEW.search_document,NEW.published_at)
) EXECUTE FUNCTION public.sync_external_keyword_term_postings();
CREATE TRIGGER external_keyword_term_zh_sync_insert AFTER INSERT ON public.external_catalog_keyword_match_zh
FOR EACH ROW EXECUTE FUNCTION public.sync_external_keyword_term_postings();
CREATE TRIGGER external_keyword_term_zh_sync_delete AFTER DELETE ON public.external_catalog_keyword_match_zh
FOR EACH ROW EXECUTE FUNCTION public.sync_external_keyword_term_postings();
CREATE TRIGGER external_keyword_term_zh_sync_update AFTER UPDATE ON public.external_catalog_keyword_match_zh
FOR EACH ROW WHEN (
  ROW(OLD.locale,OLD.listing_id,OLD.search_document,OLD.published_at)
    IS DISTINCT FROM ROW(NEW.locale,NEW.listing_id,NEW.search_document,NEW.published_at)
) EXECUTE FUNCTION public.sync_external_keyword_term_postings();

CREATE TRIGGER external_keyword_term_state_reset AFTER UPDATE ON public.external_catalog_keyword_match_state
FOR EACH ROW WHEN (OLD.ready AND NOT NEW.ready)
EXECUTE FUNCTION public.reset_external_keyword_term_postings('en-ru');
CREATE TRIGGER external_keyword_term_state_delete AFTER DELETE OR TRUNCATE ON public.external_catalog_keyword_match_state
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('en-ru');
CREATE TRIGGER external_keyword_term_zh_state_reset AFTER UPDATE ON public.external_catalog_keyword_match_zh_state
FOR EACH ROW WHEN (OLD.ready AND NOT NEW.ready)
EXECUTE FUNCTION public.reset_external_keyword_term_postings('zh');
CREATE TRIGGER external_keyword_term_zh_state_delete AFTER DELETE OR TRUNCATE ON public.external_catalog_keyword_match_zh_state
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('zh');
CREATE TRIGGER external_keyword_term_reset AFTER TRUNCATE ON public.external_catalog_keyword_match
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('en-ru');
CREATE TRIGGER external_keyword_term_en_reset AFTER TRUNCATE ON public.external_catalog_keyword_match_en
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('en-ru');
CREATE TRIGGER external_keyword_term_ru_reset AFTER TRUNCATE ON public.external_catalog_keyword_match_ru
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('en-ru');
CREATE TRIGGER external_keyword_term_zh_reset AFTER TRUNCATE ON public.external_catalog_keyword_match_zh
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_keyword_term_postings('zh');
