-- A single bounded extension for the audited delta policy. Existing counts and receipts stay intact.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.external_formal_admission_state
  DROP CONSTRAINT external_formal_admission_state_admission_limit_check,
  ADD CONSTRAINT external_formal_admission_state_admission_limit_check CHECK (admission_limit BETWEEN 150000 AND 1050000);
ALTER TABLE public.external_full_admission_replays
  DROP CONSTRAINT external_full_admission_replays_target_rows_check,
  ADD CONSTRAINT external_full_admission_replays_target_rows_check CHECK (target_rows BETWEEN 1 AND 1050000);
ALTER TABLE public.external_formal_expansion_operations
  DROP CONSTRAINT external_formal_expansion_operations_prior_limit_check,
  DROP CONSTRAINT external_formal_expansion_operations_target_limit_check,
  DROP CONSTRAINT external_formal_expansion_operations_check1,
  ADD CONSTRAINT external_formal_expansion_operations_prior_limit_check CHECK (prior_limit BETWEEN 150000 AND 1050000),
  ADD CONSTRAINT external_formal_expansion_operations_target_limit_check CHECK (target_limit BETWEEN 150000 AND 1050000),
  ADD CONSTRAINT external_formal_expansion_operations_check1 CHECK (
    (rollback_of IS NULL AND capacity_receipt IS NOT NULL AND
      ((target_limit=1000000 AND target_limit>prior_limit) OR (prior_limit=1000000 AND target_limit=1050000)))
    OR (rollback_of IS NOT NULL AND target_limit<prior_limit AND closed_at IS NULL)
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.change_external_formal_expansion(
  operation_id uuid, previous_operation_id uuid, selected_snapshot_id uuid, selected_csv_sha256 text,
  expected_count bigint, expected_limit bigint, requested_limit bigint, operator_id text,
  operation_hash text, native_capacity_receipt text, expected_worker_fence bigint
)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  prior external_formal_expansion_operations%ROWTYPE;
  saved external_formal_expansion_operations%ROWTYPE;
  snapshot external_full_snapshots%ROWTYPE;
  admission external_formal_admission_state%ROWTYPE;
  sync external_full_sync%ROWTYPE;
  receipt jsonb;
  continuation boolean := requested_limit=1050000 OR expected_limit=1050000;
  original_id uuid;
BEGIN
  IF operation_id IS NULL OR selected_snapshot_id IS NULL OR operator_id IS NULL
     OR expected_count IS NULL OR expected_count NOT BETWEEN 0 AND 1050000
     OR expected_limit IS NULL OR expected_limit NOT BETWEEN 150000 AND 1050000
     OR requested_limit IS NULL OR requested_limit NOT BETWEEN 150000 AND 1050000
     OR (previous_operation_id IS NULL AND requested_limit NOT IN (1000000,1050000))
     OR (continuation AND NOT (
       (previous_operation_id IS NULL AND expected_limit=1000000 AND requested_limit=1050000)
       OR (previous_operation_id IS NOT NULL AND expected_limit=1050000 AND requested_limit=1000000)))
     OR expected_worker_fence IS NULL OR expected_worker_fence<0
     OR selected_csv_sha256 IS NULL OR selected_csv_sha256 !~ '^[a-f0-9]{64}$'
     OR operation_hash IS NULL OR operation_hash !~ '^[a-f0-9]{64}$'
     OR (native_capacity_receipt IS NULL AND previous_operation_id IS NULL)
     OR native_capacity_receipt !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE='HD551', MESSAGE='Invalid formal expansion operation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM staff WHERE id=operator_id AND role='admin' AND NOT banned FOR SHARE) THEN
    RAISE EXCEPTION USING ERRCODE='HD552', MESSAGE='An active administrator is required for formal expansion';
  END IF;

  -- Retrieving an already committed operation does not require stopping a worker.
  FOR lookup_attempt IN 1..2 LOOP
    SELECT * INTO saved FROM external_formal_expansion_operations WHERE id=operation_id;
    IF FOUND THEN
      IF saved.request_hash<>operation_hash OR saved.requested_by<>operator_id
         OR saved.rollback_of IS DISTINCT FROM previous_operation_id
         OR saved.snapshot_id<>selected_snapshot_id OR saved.csv_sha256<>selected_csv_sha256
         OR saved.admitted_count<>expected_count OR saved.prior_limit<>expected_limit
         OR saved.target_limit<>requested_limit OR saved.capacity_receipt IS DISTINCT FROM native_capacity_receipt
         OR saved.worker_fence<>expected_worker_fence THEN
        RAISE EXCEPTION USING ERRCODE='HD553', MESSAGE='Formal expansion operation ID conflicts with its original request';
      END IF;
      RETURN saved.result;
    END IF;
    IF lookup_attempt=1 THEN
      IF NOT pg_try_advisory_xact_lock(78291333) THEN
        RAISE EXCEPTION USING ERRCODE='HD554', MESSAGE='The full-sync worker must stop before changing its reservation';
      END IF;
      PERFORM pg_advisory_xact_lock(78291332);
    END IF;
  END LOOP;
  IF NOT pg_try_advisory_xact_lock_shared(78291335) OR EXISTS (SELECT FROM backup_gc_leases) THEN
    RAISE EXCEPTION USING ERRCODE='HD555', MESSAGE='An active backup lease prevents changing the reservation';
  END IF;
  SELECT * INTO sync FROM external_full_sync WHERE id=1 FOR UPDATE;
  IF NOT FOUND OR sync.worker_fence<>expected_worker_fence
     OR (previous_operation_id IS NULL AND (NOT sync.enabled OR sync.last_capacity_sample<=0 OR sync.disk_paused)) THEN
    RAISE EXCEPTION USING ERRCODE='HD556', MESSAGE='The full-sync worker or measured capacity has changed';
  END IF;
  SELECT * INTO admission FROM external_formal_admission_state WHERE id=1 FOR UPDATE;
  IF NOT FOUND OR admission.admitted_count<>expected_count OR admission.admission_limit<>expected_limit THEN
    RAISE EXCEPTION USING ERRCODE='HD557', MESSAGE='The formal admission count or ceiling has changed';
  END IF;
  SELECT * INTO snapshot FROM external_full_snapshots
    WHERE state<>'failed' ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR snapshot.id<>selected_snapshot_id
     OR snapshot.sha256 IS DISTINCT FROM selected_csv_sha256
     OR snapshot.state NOT IN ('verified','applying','complete')
     OR snapshot.archive_pruned_at IS NOT NULL OR snapshot.rows<=0 OR snapshot.staged<>snapshot.rows
     OR snapshot.bytes IS NULL OR snapshot.bytes<=0
     OR snapshot.apply_cursor<0 OR snapshot.apply_cursor>snapshot.rows
     OR (previous_operation_id IS NULL AND NOT continuation AND (snapshot.state<>'verified' OR snapshot.apply_cursor<>0))
     OR (snapshot.state='complete' AND snapshot.apply_cursor<>snapshot.rows)
     OR EXISTS (SELECT FROM external_full_snapshots WHERE id<>snapshot.id
       AND state IN ('downloading','staging','verified','applying'))
     OR NOT EXISTS (SELECT FROM external_full_stage WHERE snapshot_id=snapshot.id AND row_number=1)
     OR NOT EXISTS (SELECT FROM external_full_stage WHERE snapshot_id=snapshot.id AND row_number=snapshot.rows)
     OR EXISTS (SELECT FROM external_full_stage WHERE snapshot_id=snapshot.id AND row_number<1)
     OR EXISTS (SELECT FROM external_full_stage WHERE snapshot_id=snapshot.id AND row_number>snapshot.rows) THEN
    RAISE EXCEPTION USING ERRCODE='HD558', MESSAGE='The unchanged newest retained verified export is required';
  END IF;
  IF EXISTS (SELECT FROM external_full_admission_replays WHERE state IN ('pending','scheduled')) THEN
    RAISE EXCEPTION USING ERRCODE='HD559', MESSAGE='An active replay plan prevents changing the reservation';
  END IF;

  SELECT * INTO prior FROM external_formal_expansion_operations
    WHERE rollback_of IS NULL AND closed_at IS NULL FOR UPDATE;
  IF continuation THEN
    IF NOT FOUND OR prior.target_limit<>expected_limit OR snapshot.target_rows<>expected_limit
       OR snapshot.state<>'complete' OR sync.receive_cursor IS NULL
       OR NOT sync.enabled OR sync.paused OR sync.disk_paused
       OR sync.received_events<>sync.applied_events
       OR EXISTS (SELECT FROM external_full_events WHERE applied_at IS NULL)
       OR NOT EXISTS (SELECT FROM external_full_delta_policy p WHERE p.id=1
           AND p.phase='delta' AND p.snapshot_id=snapshot.id AND p.retained_snapshot_id=snapshot.id
           AND p.audit_cursor=snapshot.rows AND p.audit_missing=0 AND p.audit_capacity_excluded=0
           AND p.event_audit_cursor=p.high_water AND sync.receive_cursor>=p.high_water
           AND NOT p.cursor_invalid AND NOT p.recovery_pending_receive) THEN
      RAISE EXCEPTION USING ERRCODE='HD558', MESSAGE='Continuation requires an audited, settled delta snapshot';
    END IF;
    IF previous_operation_id IS NULL THEN
      IF sync.capacity_pending OR sync.last_capacity_sample<>10000
         OR sync.capacity_estimate->'allowed' IS DISTINCT FROM 'true'::jsonb
         OR sync.capacity_estimate->'sampleEvidenceSufficient' IS DISTINCT FROM 'true'::jsonb
         OR sync.capacity_estimate->>'snapshotId' IS DISTINCT FROM snapshot.id::text
         OR sync.capacity_estimate->'targetRows' IS DISTINCT FROM '1000000'::jsonb
         OR sync.capacity_estimate->'sampleRows' IS DISTINCT FROM '10000'::jsonb
         OR sync.capacity_estimate->'heavyWorkPausePercent' IS DISTINCT FROM '80'::jsonb
         OR sync.capacity_estimate->'projectedPeakPausePercent' IS DISTINCT FROM '90'::jsonb THEN
        RAISE EXCEPTION USING ERRCODE='HD556', MESSAGE='Current capacity approval required';
      END IF;
      original_id:=prior.id;
    ELSE
      original_id:=(prior.result->>'previousReservationId')::uuid;
      IF prior.id<>previous_operation_id OR prior.prior_limit<>requested_limit
         OR requested_limit<expected_count OR NOT EXISTS (
           SELECT FROM external_formal_expansion_operations old WHERE old.id=original_id
             AND old.rollback_of IS NULL AND old.target_limit=requested_limit AND old.closed_at IS NOT NULL
         ) THEN
        RAISE EXCEPTION USING ERRCODE='HD55B', MESSAGE='The original reservation cannot be safely restored';
      END IF;
    END IF;
    IF original_id::text IS DISTINCT FROM current_setting('hd.previous_formal_reservation',true)
       OR sync.receive_cursor::text IS DISTINCT FROM current_setting('hd.expected_formal_cursor',true) THEN
      RAISE EXCEPTION USING ERRCODE='HD557', MESSAGE='Reservation or receive cursor changed';
    END IF;
    -- Close the active operation before inserting a replacement into the unique active slot.
    UPDATE external_formal_expansion_operations SET closed_at=clock_timestamp() WHERE id=prior.id;
  ELSIF previous_operation_id IS NULL THEN
    IF FOUND OR requested_limit<=GREATEST(expected_limit,expected_count) THEN
      RAISE EXCEPTION USING ERRCODE='HD55A', MESSAGE='A higher ceiling with no active reservation is required';
    END IF;
  ELSIF NOT FOUND OR prior.id<>previous_operation_id OR prior.target_limit<>expected_limit
    OR prior.prior_limit<>requested_limit OR requested_limit<expected_count THEN
    RAISE EXCEPTION USING ERRCODE='HD55B', MESSAGE='The prior ceiling cannot be safely restored';
  END IF;

  receipt:=jsonb_build_object(
    'id',operation_id,'rollbackOf',previous_operation_id,'snapshotId',snapshot.id,'csvSha256',snapshot.sha256,
    'priorLimit',expected_limit,'targetRows',requested_limit,'admitted',expected_count,
    'receiveCursor',sync.receive_cursor::text,'applyCursor',snapshot.apply_cursor,'workerFence',sync.worker_fence::text,
    'capacityReceipt',native_capacity_receipt);
  IF continuation THEN
    receipt:=receipt||jsonb_build_object('previousReservationId',original_id,
      'closedAt',(SELECT closed_at FROM external_formal_expansion_operations WHERE id=prior.id));
  END IF;
  INSERT INTO external_formal_expansion_operations
    (id,rollback_of,snapshot_id,csv_sha256,requested_by,request_hash,capacity_receipt,prior_limit,target_limit,
     admitted_count,worker_fence,receive_cursor,apply_cursor,result)
    VALUES(operation_id,previous_operation_id,snapshot.id,snapshot.sha256,operator_id,operation_hash,
      native_capacity_receipt,expected_limit,requested_limit,expected_count,sync.worker_fence,
      sync.receive_cursor,snapshot.apply_cursor,receipt);
  IF continuation AND previous_operation_id IS NOT NULL THEN
    -- Retain the old operation and original admissions, and return future claims to its scope.
    UPDATE external_formal_expansion_operations SET closed_at=NULL WHERE id=original_id;
  ELSIF previous_operation_id IS NOT NULL THEN
    UPDATE external_formal_expansion_operations SET closed_at=clock_timestamp() WHERE id=previous_operation_id;
  END IF;
  UPDATE external_formal_admission_state SET admission_limit=requested_limit WHERE id=1;
  UPDATE external_full_snapshots SET target_rows=requested_limit WHERE id=snapshot.id;
  -- A live allow must be freshly read by the worker after the target change.
  UPDATE external_full_sync SET capacity_pending=true WHERE id=1;
  RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION public.change_external_formal_expansion(uuid,uuid,uuid,text,bigint,bigint,bigint,text,text,text,bigint) FROM PUBLIC;
