-- Optional, rebuildable text counts. Public reads never populate them. Use the
-- same read-committed writer fence as the verified source projections.
SET LOCAL lock_timeout='250ms';
SET LOCAL statement_timeout='5s';
SELECT public.guard_external_keyword_term_writer();
--> statement-breakpoint
CREATE TABLE public.external_literal_group_state (
  locale text PRIMARY KEY CHECK (locale IN ('zh','en','ru')),
  generation uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('fill','verify','reverse','ready','disabled')),
  after_id uuid, after_key bytea, disabled_reason text,
  source_rows bigint NOT NULL DEFAULT 0 CHECK (source_rows>=0),
  group_count integer NOT NULL DEFAULT 0 CHECK (group_count BETWEEN 0 AND 50000),
  key_bytes bigint NOT NULL DEFAULT 0 CHECK (key_bytes BETWEEN 0 AND 33554432),
  reverse_rows bigint NOT NULL DEFAULT 0,
  reverse_groups integer NOT NULL DEFAULT 0,
  reverse_bytes bigint NOT NULL DEFAULT 0
);
CREATE TABLE public.external_literal_groups (
  locale text NOT NULL REFERENCES public.external_literal_group_state(locale),
  group_key bytea NOT NULL CHECK (octet_length(group_key)=32),
  make_id text, model_id text, search_document text NOT NULL,
  row_count bigint NOT NULL CHECK (row_count>0),
  verified_count bigint NOT NULL CHECK (verified_count BETWEEN 0 AND row_count),
  PRIMARY KEY(locale,group_key)
) WITH (fillfactor=85);

-- Keep any nonmatching first field, including other vehicles' IDs. An empty
-- body is legal. The caller excludes needles that can match a removed UUID.
CREATE FUNCTION public.external_literal_group_document(target uuid, doc text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN octet_length(doc)>8233 THEN NULL
    WHEN left(doc,41) COLLATE "C"=('ext-'||target::text||E'\n') THEN substr(doc,42)
    WHEN doc COLLATE "C"=('ext-'||target::text) THEN '' ELSE doc END
$$;

CREATE TYPE public.external_literal_group_delta AS (
  make_id text, model_id text, doc text, n bigint, verified bigint
);
CREATE TYPE public.external_literal_group_edit AS (
  k bytea, make_id text, model_id text, doc text, bytes integer,
  old_n bigint, new_n bigint, new_verified bigint, same_key boolean
);

-- The bounded page (or a live row) is folded before it writes. The digest is
-- an address only: compare the entire bytewise tuple before changing counts.
CREATE FUNCTION public.apply_external_literal_group_deltas(lang text, changes public.external_literal_group_delta[])
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.external_literal_group_state; edits public.external_literal_group_edit[]; bad text;
        delta_n bigint; delta_groups integer; delta_bytes bigint; rev_n bigint; rev_groups integer; rev_bytes bigint;
BEGIN
  SELECT * INTO s FROM public.external_literal_group_state WHERE locale=lang AND phase<>'disabled';
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT FROM unnest(changes) x WHERE x.doc IS NULL OR
    octet_length(x.doc)::bigint+coalesce(octet_length(x.make_id),0)+coalesce(octet_length(x.model_id),0)+35>8192) THEN
    UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason='key_bytes' WHERE locale=lang;
    RETURN false;
  END IF;
  WITH folded AS (
    SELECT x.make_id COLLATE "C" AS make_id,x.model_id COLLATE "C" AS model_id,x.doc COLLATE "C" AS doc,
      sum(x.n)::bigint AS n,sum(x.verified)::bigint AS verified
    FROM unnest(changes) x GROUP BY 1,2,3 HAVING sum(x.n)<>0 OR sum(x.verified)<>0
  ), keyed AS MATERIALIZED (
    SELECT f.*,sha256(convert_to(jsonb_build_array(make_id,model_id,doc)::text,'UTF8')) AS k,
      octet_length(doc)+coalesce(octet_length(make_id),0)+coalesce(octet_length(model_id),0)+35 AS bytes
    FROM folded f
  ) SELECT array_agg(ROW(f.k,f.make_id,f.model_id,f.doc,f.bytes,coalesce(g.row_count,0),
      coalesce(g.row_count,0)+f.n,coalesce(g.verified_count,0)+f.verified,
      g.group_key IS NULL OR ROW(g.make_id COLLATE "C",g.model_id COLLATE "C",g.search_document COLLATE "C")
        IS NOT DISTINCT FROM ROW(f.make_id,f.model_id,f.doc))::public.external_literal_group_edit)
    INTO edits FROM keyed f LEFT JOIN public.external_literal_groups g ON g.locale=lang AND g.group_key=f.k;
  IF edits IS NULL THEN RETURN true; END IF;
  SELECT CASE WHEN count(*)<>count(DISTINCT e.k) OR NOT bool_and(e.same_key) THEN 'key_collision'
              WHEN NOT bool_and(e.new_n>=0 AND e.new_verified BETWEEN 0 AND e.new_n) THEN 'counts' END,
    sum(e.new_n-e.old_n),sum(d.groups),sum(e.bytes*d.groups),
    coalesce(sum(e.new_n-e.old_n) FILTER (WHERE e.k<=s.after_key),0),
    coalesce(sum(d.groups) FILTER (WHERE e.k<=s.after_key),0),
    coalesce(sum(e.bytes*d.groups) FILTER (WHERE e.k<=s.after_key),0)
    INTO bad,delta_n,delta_groups,delta_bytes,rev_n,rev_groups,rev_bytes
    FROM unnest(edits) e CROSS JOIN LATERAL (SELECT (e.new_n>0)::int-(e.old_n>0)::int AS groups) d;
  IF bad IS NULL AND (s.group_count+delta_groups NOT BETWEEN 0 AND 50000 OR
    s.key_bytes+delta_bytes NOT BETWEEN 0 AND 33554432 OR s.source_rows+delta_n<0) THEN bad:='capacity'; END IF;
  IF bad IS NOT NULL THEN
    UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason=bad WHERE locale=lang;
    RETURN false;
  END IF;
  DELETE FROM public.external_literal_groups g USING unnest(edits) e
    WHERE e.new_n=0 AND g.locale=lang AND g.group_key=e.k;
  INSERT INTO public.external_literal_groups AS g(locale,group_key,make_id,model_id,search_document,row_count,verified_count)
    SELECT lang,e.k,e.make_id,e.model_id,e.doc,e.new_n,e.new_verified FROM unnest(edits) e WHERE e.new_n>0
    ON CONFLICT(locale,group_key) DO UPDATE SET row_count=excluded.row_count,verified_count=excluded.verified_count;
  IF delta_n<>0 OR delta_groups<>0 OR delta_bytes<>0 OR rev_n<>0 OR rev_groups<>0 OR rev_bytes<>0 THEN
    UPDATE public.external_literal_group_state SET source_rows=source_rows+delta_n,group_count=group_count+delta_groups,
      key_bytes=key_bytes+delta_bytes,reverse_rows=reverse_rows+rev_n,reverse_groups=reverse_groups+rev_groups,
      reverse_bytes=reverse_bytes+rev_bytes WHERE locale=lang;
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION public.change_external_literal_group(lang text,target uuid,changes public.external_literal_group_delta[])
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.external_literal_group_state;
BEGIN
  SELECT * INTO s FROM public.external_literal_group_state WHERE locale=lang AND phase<>'disabled';
  IF NOT FOUND OR (s.phase='fill' AND (s.after_id IS NULL OR target>s.after_id)) THEN RETURN; END IF;
  IF s.phase IN ('ready','reverse') OR (s.phase='verify' AND target<=s.after_id) THEN
    SELECT array_agg(ROW(x.make_id,x.model_id,x.doc,x.n,x.n)::public.external_literal_group_delta)
      INTO changes FROM unnest(changes) x;
  END IF;
  PERFORM public.apply_external_literal_group_deltas(lang,changes);
END $$;

CREATE FUNCTION public.sync_external_literal_groups() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE prior public.external_literal_group_delta; incoming public.external_literal_group_delta;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF NOT EXISTS (SELECT FROM public.external_literal_group_state WHERE phase<>'disabled' AND
    (locale=CASE WHEN TG_OP<>'INSERT' THEN OLD.locale END OR locale=CASE WHEN TG_OP<>'DELETE' THEN NEW.locale END)) THEN RETURN NULL; END IF;
  IF TG_OP<>'INSERT' THEN
    prior:=ROW(OLD.make_id,OLD.model_id,public.external_literal_group_document(OLD.listing_id,OLD.search_document),-1,0);
  END IF;
  IF TG_OP<>'DELETE' THEN
    incoming:=ROW(NEW.make_id,NEW.model_id,public.external_literal_group_document(NEW.listing_id,NEW.search_document),1,0);
  END IF;
  IF TG_OP='UPDATE' AND (OLD.locale,OLD.listing_id)=(NEW.locale,NEW.listing_id) THEN
    IF prior.doc IS NOT NULL AND ROW(prior.make_id COLLATE "C",prior.model_id COLLATE "C",prior.doc COLLATE "C")
      IS NOT DISTINCT FROM ROW(incoming.make_id COLLATE "C",incoming.model_id COLLATE "C",incoming.doc COLLATE "C") THEN RETURN NULL; END IF;
    -- An edit counts one departure and one arrival. Fold them together so
    -- moves between existing groups do not rewrite the locale's row counter.
    PERFORM public.change_external_literal_group(NEW.locale,NEW.listing_id,ARRAY[prior,incoming]);
  ELSE
    IF TG_OP<>'INSERT' THEN PERFORM public.change_external_literal_group(OLD.locale,OLD.listing_id,ARRAY[prior]); END IF;
    IF TG_OP<>'DELETE' THEN PERFORM public.change_external_literal_group(NEW.locale,NEW.listing_id,ARRAY[incoming]); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER literal_groups_insert AFTER INSERT ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_literal_groups();
CREATE TRIGGER literal_groups_delete AFTER DELETE ON public.external_catalog_keyword_match
FOR EACH ROW EXECUTE FUNCTION public.sync_external_literal_groups();
CREATE TRIGGER literal_groups_update AFTER UPDATE ON public.external_catalog_keyword_match
FOR EACH ROW WHEN (ROW(OLD.locale,OLD.listing_id,OLD.make_id,OLD.model_id,OLD.search_document)
  IS DISTINCT FROM ROW(NEW.locale,NEW.listing_id,NEW.make_id,NEW.model_id,NEW.search_document))
EXECUTE FUNCTION public.sync_external_literal_groups();
CREATE TRIGGER literal_groups_zh_insert AFTER INSERT ON public.external_catalog_keyword_match_zh
FOR EACH ROW EXECUTE FUNCTION public.sync_external_literal_groups();
CREATE TRIGGER literal_groups_zh_delete AFTER DELETE ON public.external_catalog_keyword_match_zh
FOR EACH ROW EXECUTE FUNCTION public.sync_external_literal_groups();
CREATE TRIGGER literal_groups_zh_update AFTER UPDATE ON public.external_catalog_keyword_match_zh
FOR EACH ROW WHEN (ROW(OLD.locale,OLD.listing_id,OLD.make_id,OLD.model_id,OLD.search_document)
  IS DISTINCT FROM ROW(NEW.locale,NEW.listing_id,NEW.make_id,NEW.model_id,NEW.search_document))
EXECUTE FUNCTION public.sync_external_literal_groups();
--> statement-breakpoint
CREATE FUNCTION public.reset_external_literal_groups() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason='source_reset'
    WHERE phase<>'disabled' AND CASE
      WHEN TG_TABLE_NAME IN ('external_catalog_keyword_match_zh','external_catalog_keyword_match_zh_state') THEN locale='zh'
      WHEN TG_TABLE_NAME='external_catalog_keyword_match_en' THEN locale='en'
      WHEN TG_TABLE_NAME='external_catalog_keyword_match_ru' THEN locale='ru'
      ELSE locale IN ('en','ru') END;
  RETURN NULL;
END $$;
CREATE TRIGGER literal_groups_reset AFTER TRUNCATE ON public.external_catalog_keyword_match
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_en AFTER TRUNCATE ON public.external_catalog_keyword_match_en
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_ru AFTER TRUNCATE ON public.external_catalog_keyword_match_ru
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_zh AFTER TRUNCATE ON public.external_catalog_keyword_match_zh
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_source AFTER UPDATE ON public.external_catalog_keyword_match_state
FOR EACH ROW WHEN (OLD.ready AND NOT NEW.ready) EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_source_delete AFTER DELETE OR TRUNCATE ON public.external_catalog_keyword_match_state
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_zh_source AFTER UPDATE ON public.external_catalog_keyword_match_zh_state
FOR EACH ROW WHEN (OLD.ready AND NOT NEW.ready) EXECUTE FUNCTION public.reset_external_literal_groups();
CREATE TRIGGER literal_groups_reset_zh_source_delete AFTER DELETE OR TRUNCATE ON public.external_catalog_keyword_match_zh_state
FOR EACH STATEMENT EXECUTE FUNCTION public.reset_external_literal_groups();
-- TRUNCATE isn't MVCC-safe for a transaction that checked the gate but hasn't
-- opened the groups relation yet. Keep cleanup on ordinary, bounded DELETE.
CREATE TRIGGER literal_groups_no_truncate BEFORE TRUNCATE ON public.external_literal_groups
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_external_dictionary_truncate();
ALTER TABLE public.external_literal_groups ENABLE ALWAYS TRIGGER literal_groups_no_truncate;

CREATE FUNCTION public.begin_external_literal_groups(lang text,token uuid) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.external_literal_group_state;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF lang IS NULL OR lang NOT IN ('en','ru','zh') OR token IS NULL OR NOT public.external_keyword_term_source_ready(lang) THEN
    RAISE EXCEPTION 'Expected a ready source and a literal group generation' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM public.external_literal_group_state WHERE locale=lang;
  IF FOUND THEN
    IF s.generation<>token THEN RAISE EXCEPTION 'Clean previous literal group generation first' USING ERRCODE='55000'; END IF;
    RETURN s.phase;
  END IF;
  INSERT INTO public.external_literal_group_state(locale,generation,phase) VALUES(lang,token,'fill');
  RETURN 'fill';
END $$;

CREATE VIEW public.external_literal_group_source AS
  SELECT locale,listing_id,make_id,model_id,search_document FROM public.external_catalog_keyword_match
  UNION ALL SELECT 'zh',listing_id,make_id,model_id,search_document FROM public.external_catalog_keyword_match_zh;

CREATE FUNCTION public.step_external_literal_groups(lang text,token uuid,batch_size integer DEFAULT 128) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.external_literal_group_state; changes public.external_literal_group_delta[];
        last_id uuid; last_key bytea; n bigint; groups integer; bytes bigint; valid boolean; reason text;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'Expected 1..512 literal group entries' USING ERRCODE='22023';
  END IF;
  SELECT * INTO STRICT s FROM public.external_literal_group_state WHERE locale=lang AND generation=token FOR UPDATE;
  IF s.phase IN ('ready','disabled') THEN RETURN s.phase; END IF;
  IF NOT public.external_keyword_term_source_ready(lang) THEN
    UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason='source_reset' WHERE locale=lang;
    RETURN 'disabled';
  END IF;
  IF s.phase IN ('fill','verify') THEN
    WITH page AS MATERIALIZED (
      SELECT listing_id,make_id,model_id,search_document FROM public.external_literal_group_source
      WHERE locale=lang AND listing_id>=coalesce(s.after_id,'00000000-0000-0000-0000-000000000000'::uuid)
        AND listing_id IS DISTINCT FROM s.after_id ORDER BY listing_id LIMIT batch_size
    ) SELECT array_agg(ROW(
        CASE WHEN octet_length(make_id)<=8192 THEN make_id END,
        CASE WHEN octet_length(model_id)<=8192 THEN model_id END,
        CASE WHEN coalesce(octet_length(make_id),0)<=8192 AND coalesce(octet_length(model_id),0)<=8192
             THEN public.external_literal_group_document(listing_id,search_document) END,
        (s.phase='fill')::int,(s.phase='verify')::int)::public.external_literal_group_delta),
      (array_agg(listing_id ORDER BY listing_id DESC))[1] INTO changes,last_id FROM page;
    IF last_id IS NOT NULL THEN
      IF NOT public.apply_external_literal_group_deltas(lang,changes) THEN RETURN 'disabled'; END IF;
      UPDATE public.external_literal_group_state SET after_id=last_id WHERE locale=lang;
      RETURN s.phase;
    END IF;
    UPDATE public.external_literal_group_state SET phase=CASE s.phase WHEN 'fill' THEN 'verify' ELSE 'reverse' END,
      after_id=NULL WHERE locale=lang RETURNING phase INTO s.phase;
    RETURN s.phase;
  END IF;
  WITH page AS MATERIALIZED (
    SELECT g.* FROM public.external_literal_groups g WHERE g.locale=lang
      AND g.group_key>coalesce(s.after_key,''::bytea) ORDER BY g.group_key LIMIT batch_size
  ) SELECT (array_agg(group_key ORDER BY group_key DESC))[1],count(*),sum(row_count),
      sum(octet_length(search_document)+coalesce(octet_length(make_id),0)+coalesce(octet_length(model_id),0)+35),
      bool_and(row_count=verified_count AND group_key=sha256(convert_to(jsonb_build_array(make_id,model_id,search_document)::text,'UTF8')))
      INTO last_key,groups,n,bytes,valid FROM page;
  IF last_key IS NOT NULL THEN
    IF NOT valid THEN
      UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason='reverse_counts' WHERE locale=lang;
      RETURN 'disabled';
    END IF;
    UPDATE public.external_literal_group_state SET after_key=last_key,reverse_groups=reverse_groups+groups,
      reverse_rows=reverse_rows+n,reverse_bytes=reverse_bytes+bytes WHERE locale=lang;
    RETURN 'reverse';
  END IF;
  IF (s.source_rows,s.group_count,s.key_bytes) IS DISTINCT FROM (s.reverse_rows,s.reverse_groups,s.reverse_bytes)
    THEN reason:='reverse_totals';
  ELSIF s.source_rows<4::bigint*s.group_count THEN reason:='low_compression'; END IF;
  UPDATE public.external_literal_group_state SET phase=CASE WHEN reason IS NULL THEN 'ready' ELSE 'disabled' END,
    disabled_reason=reason,after_key=NULL WHERE locale=lang RETURNING phase INTO s.phase;
  RETURN s.phase;
END $$;

CREATE FUNCTION public.disable_external_literal_groups(lang text,token uuid) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  UPDATE public.external_literal_group_state SET phase='disabled',disabled_reason=coalesce(disabled_reason,'operator')
    WHERE locale=lang AND generation=token;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown literal group generation' USING ERRCODE='22023'; END IF;
  RETURN 'disabled';
END $$;

CREATE FUNCTION public.cleanup_external_literal_groups(lang text,token uuid,batch_size integer DEFAULT 128) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.external_literal_group_state; removed integer;
BEGIN
  PERFORM public.guard_external_keyword_term_writer();
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 512 OR token IS NULL THEN
    RAISE EXCEPTION 'Invalid literal group cleanup' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM public.external_literal_group_state WHERE locale=lang FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF s.generation<>token OR s.phase<>'disabled' THEN
    RAISE EXCEPTION 'Expected the disabled literal group generation' USING ERRCODE='55000';
  END IF;
  WITH page AS MATERIALIZED (SELECT group_key FROM public.external_literal_groups WHERE locale=lang ORDER BY group_key LIMIT batch_size)
    DELETE FROM public.external_literal_groups g USING page p WHERE g.locale=lang AND g.group_key=p.group_key;
  GET DIAGNOSTICS removed=ROW_COUNT;
  IF NOT EXISTS (SELECT FROM public.external_literal_groups WHERE locale=lang) THEN
    DELETE FROM public.external_literal_group_state WHERE locale=lang;
  END IF;
  RETURN removed;
END $$;
CREATE VIEW public.external_literal_group_scopes_ready AS
  SELECT s.locale,s.generation,s.source_rows,s.group_count,s.key_bytes FROM public.external_literal_group_state s
  WHERE s.phase='ready' AND s.source_rows>=4::bigint*s.group_count AND public.external_keyword_term_source_ready(s.locale);
CREATE VIEW public.external_literal_groups_ready AS
  SELECT g.locale,s.generation,g.make_id,g.model_id,g.search_document,g.row_count
  FROM public.external_literal_group_scopes_ready s JOIN public.external_literal_groups g USING(locale);

REVOKE ALL ON public.external_literal_groups,public.external_literal_group_state,public.external_literal_group_source FROM PUBLIC;
REVOKE ALL ON FUNCTION public.external_literal_group_document(uuid,text),
  public.apply_external_literal_group_deltas(text,public.external_literal_group_delta[]),
  public.change_external_literal_group(text,uuid,public.external_literal_group_delta[]),public.sync_external_literal_groups(),
  public.reset_external_literal_groups(),public.begin_external_literal_groups(text,uuid),
  public.step_external_literal_groups(text,uuid,integer),public.disable_external_literal_groups(text,uuid),
  public.cleanup_external_literal_groups(text,uuid,integer) FROM PUBLIC;
