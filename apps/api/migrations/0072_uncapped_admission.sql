-- The schema upgrade alone never activates a new admission policy.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.external_formal_admission_state
  ADD COLUMN uncapped jsonb,
  ALTER COLUMN admission_limit DROP NOT NULL,
  ADD CONSTRAINT external_formal_admission_policy CHECK (
    (admission_limit IS NOT NULL AND uncapped IS NULL) OR
    (admission_limit IS NULL AND uncapped IS NOT NULL AND jsonb_typeof(uncapped)='object'
      AND uncapped ?& ARRAY['id','reservationId','snapshotId','csvSha256','receiveCursor','actor',
        'requestHash','capacityReceipt','admitted','forecastTargetRows','activatedAt'])
  );
ALTER TABLE public.external_full_admission_replays ALTER COLUMN target_rows DROP NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE VIEW public.external_full_admission_replay_reservations AS
WITH latest AS MATERIALIZED (
  SELECT id,state,sha256,target_rows,archive_pruned_at
  FROM public.external_full_snapshots WHERE state<>'failed' ORDER BY created_at DESC,id DESC LIMIT 1
)
SELECT i.replay_id,i.event_id,i.source,i.external_id
FROM public.external_full_admission_replays r JOIN latest s ON s.id=r.snapshot_id
JOIN public.external_formal_admission_state cap ON cap.id=1 AND cap.admission_limit IS NOT DISTINCT FROM r.target_rows
JOIN public.external_full_admission_replay_items i ON i.replay_id=r.id
JOIN public.external_full_events denial ON denial.event_id=i.event_id
WHERE r.state IN ('pending','scheduled') AND s.state='complete' AND s.archive_pruned_at IS NULL
  AND s.sha256=r.csv_sha256 AND (s.target_rows=r.target_rows OR (r.target_rows IS NULL AND cap.uncapped IS NOT NULL
    AND r.coverage->>'reference'='INV-1228' AND r.coverage#>>'{csv,reservationId}'=cap.uncapped->>'reservationId'
    AND r.snapshot_id::text=cap.uncapped->>'snapshotId' AND r.csv_sha256=cap.uncapped->>'csvSha256'))
  AND i.state IN ('pending','scheduled')
  AND NOT EXISTS (SELECT 1 FROM public.external_formal_admissions a WHERE a.source=i.source AND a.external_id=i.external_id)
  AND NOT EXISTS (SELECT 1 FROM public.external_full_events newer WHERE newer.source=i.source
     AND newer.external_id=i.external_id AND newer.event_id>i.event_id)
  AND NOT EXISTS (SELECT 1 FROM public.external_ingestion_identity_state w
    WHERE w.provider='chinacarapi' AND w.source=i.source AND w.external_id=i.external_id AND w.withdrawn
      AND NOT (denial.operation='relist' AND denial.event_id>w.business_order AND denial.business_at>=w.business_at))
  AND (i.state='pending' OR EXISTS (
    SELECT 1 FROM public.external_full_work w JOIN public.external_full_members m USING(source,external_id)
    WHERE w.source=i.source AND w.external_id=i.external_id AND w.kind='detail'
      AND w.generation=i.detail_generation AND w.attempts<5 AND m.desired_generation=i.detail_generation
      AND (m.state<>'withdrawn' OR (denial.operation='relist'
        AND denial.event_id>m.event_order AND denial.business_at>=m.business_at))));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.reserve_external_formal_listing(listing_source text, listing_id text)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  reserved_slots bigint;
  uncapped_policy jsonb;
  active_reservation_id uuid;
  active_reservation_limit bigint;
  snapshot external_full_snapshots%ROWTYPE;
  context jsonb;
  context_basis text;
  context_event numeric(30,0);
  context_replay uuid;
BEGIN
  IF EXISTS (SELECT FROM external_formal_admissions WHERE source=listing_source AND external_id=listing_id) THEN
    RETURN true;
  END IF;
  SELECT uncapped INTO uncapped_policy FROM external_formal_admission_state WHERE id=1 FOR UPDATE;
  IF EXISTS (SELECT FROM external_formal_admissions WHERE source=listing_source AND external_id=listing_id) THEN
    RETURN true;
  END IF;
  SELECT id,target_limit INTO active_reservation_id,active_reservation_limit
   FROM external_formal_expansion_operations WHERE rollback_of IS NULL AND closed_at IS NULL;
  IF uncapped_policy IS NOT NULL AND (active_reservation_id IS NULL
      OR active_reservation_id::text IS DISTINCT FROM uncapped_policy->>'reservationId') THEN RETURN false; END IF;
  IF active_reservation_id IS NOT NULL THEN
    -- A mixed-version or indirect writer may still refresh an admitted identity.
    -- It cannot allocate a new slot without verifiable evidence for the actual batch.
    context:=NULLIF(current_setting('hd.external_formal_admission_context',true),'')::jsonb;
    IF uncapped_policy IS NOT NULL AND context->>'admissionMode' IS DISTINCT FROM 'uncapped' THEN RETURN false; END IF;
    context_basis:=context->>'basis';
    IF context_basis IS NULL OR context_basis NOT IN ('csv','incremental','replay') THEN RETURN false; END IF;
    SELECT * INTO snapshot FROM external_full_snapshots WHERE state<>'failed'
      ORDER BY created_at DESC,id DESC LIMIT 1;
    IF NOT FOUND OR (uncapped_policy IS NULL AND snapshot.target_rows IS DISTINCT FROM active_reservation_limit)
       OR snapshot.archive_pruned_at IS NOT NULL OR snapshot.sha256 IS NULL OR snapshot.sha256 !~ '^[a-f0-9]{64}$'
       OR snapshot.staged<>snapshot.rows OR snapshot.rows<=0 OR snapshot.bytes IS NULL OR snapshot.bytes<=0 THEN
      RETURN false;
    END IF;
    IF context_basis='csv' THEN
      IF snapshot.id::text IS DISTINCT FROM context->>'snapshotId' OR snapshot.state NOT IN ('verified','applying')
        OR NOT EXISTS (SELECT FROM external_full_stage s WHERE s.snapshot_id=snapshot.id
          AND s.source=listing_source AND s.external_id=listing_id) THEN RETURN false; END IF;
    ELSE
      IF snapshot.state<>'complete' OR snapshot.apply_cursor<>snapshot.rows
         OR (context->>'eventId' ~ '^[1-9][0-9]{0,29}$') IS NOT TRUE THEN RETURN false; END IF;
      context_event:=(context->>'eventId')::numeric;
      IF context_basis='incremental' THEN
        IF NOT EXISTS (SELECT FROM external_full_events e WHERE e.event_id=context_event
          AND e.source=listing_source AND e.external_id=listing_id AND e.applied_at IS NULL
          AND e.operation IN ('upsert','relist')) THEN RETURN false; END IF;
      ELSE
        IF context->>'replayId' IS DISTINCT FROM current_setting('hd.external_full_admission_replay',true)
          OR NOT EXISTS (SELECT FROM external_full_admission_replay_reservations r
            JOIN external_full_admission_replay_items i USING(replay_id,event_id)
            WHERE r.replay_id::text=context->>'replayId' AND r.source=listing_source AND r.external_id=listing_id
              AND r.event_id=context_event AND i.state='scheduled') THEN RETURN false; END IF;
        context_replay:=(context->>'replayId')::uuid;
      END IF;
    END IF;
  END IF;
  IF uncapped_policy IS NOT NULL THEN
    -- Capacity approval is independent of the historic identity ledger. The
    -- projected target is an input to the byte model, never an admission quota.
    UPDATE external_formal_admission_state
    SET admitted_count=admitted_count+1
    WHERE id=1 AND admission_limit IS NULL AND current_setting('hd.external_full_sync_admission',true)='on'
      AND EXISTS (SELECT FROM external_full_sync w WHERE w.id=1 AND w.enabled AND NOT w.paused
       AND NOT w.disk_paused AND NOT w.capacity_pending AND w.last_capacity_sample>0
       AND w.capacity_estimate->>'admissionMode'='uncapped' AND w.capacity_estimate->>'snapshotId'=snapshot.id::text
       AND w.capacity_estimate @> '{"allowed":true,"sampleEvidenceSufficient":true,
         "heavyWorkPausePercent":80,"projectedPeakPausePercent":90}'::jsonb
       AND w.capacity_estimate->'sampleRows'=to_jsonb(w.last_capacity_sample)
       AND w.capacity_estimate->'decision'->>'admissionMode'='uncapped'
       AND w.capacity_estimate->'decision'->'targetRows'=w.capacity_estimate->'targetRows'
       AND (w.capacity_estimate->>'targetRows')::bigint>admitted_count
       AND w.capacity_estimate->'decision'->>'decision'='allow'
       AND w.capacity_estimate->'decision'->>'evidenceHash'=w.capacity_estimate->>'evidenceHash'
       AND (w.capacity_estimate->'decision'->>'expiresAt')::timestamptz>clock_timestamp());
  ELSE
    SELECT count(*) INTO reserved_slots FROM external_full_admission_replay_reservations r
     WHERE NOT (r.source=listing_source AND r.external_id=listing_id
       AND (r.replay_id::text=current_setting('hd.external_full_admission_replay',true)) IS TRUE);
    UPDATE external_formal_admission_state
    SET admitted_count=admitted_count+1
    WHERE id=1 AND admitted_count<admission_limit-reserved_slots
      AND (active_reservation_id IS NULL OR admission_limit=active_reservation_limit)
      AND (admitted_count<100000 OR NOT EXISTS (
        SELECT 1 FROM external_full_sync
        WHERE id=1 AND enabled AND (paused OR disk_paused OR capacity_pending)
      ))
      AND ((active_reservation_id IS NULL AND admitted_count<150000)
        OR (current_setting('hd.external_full_sync_admission',true)='on' AND EXISTS (
        SELECT 1 FROM external_full_sync
        WHERE id=1 AND enabled AND last_capacity_sample>0 AND NOT (paused OR disk_paused OR capacity_pending)
          AND admission_limit=(
            SELECT s.target_rows FROM external_full_snapshots s
            WHERE s.state IN ('verified','applying','complete')
            ORDER BY s.created_at DESC,s.id DESC LIMIT 1
          )
      )));
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO external_formal_admissions(source,external_id) VALUES(listing_source,listing_id);
  IF active_reservation_id IS NOT NULL THEN
    INSERT INTO external_formal_expansion_admissions
      (reservation_id,snapshot_id,csv_sha256,source,external_id,basis,event_id,replay_id)
      VALUES(active_reservation_id,snapshot.id,snapshot.sha256,listing_source,listing_id,context_basis,context_event,context_replay);
  END IF;
  RETURN true;
END;
$$;
