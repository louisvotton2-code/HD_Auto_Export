SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- Staff-only files share the private disk root with gallery files, but never
-- inhabit the gallery asset table. UUIDv7 keys occupy a different namespace
-- from the UUIDv4 gallery upload keys.
CREATE TABLE public.vehicle_internal_note_media (
  id uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) IS NOT DISTINCT FROM 7),
  vehicle_id uuid NOT NULL REFERENCES public.vehicles(id),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','uploaded','ready','deleted')),
  content_type text NOT NULL CHECK(content_type IN ('image/jpeg','image/png','image/webp')),
  width integer,
  height integer,
  expected_size integer NOT NULL CHECK(expected_size BETWEEN 1 AND 10485760),
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
  created_at timestamptz NOT NULL DEFAULT now(),
  position smallint CHECK(position IS NULL OR (position BETWEEN 0 AND 9 AND state='ready')),
  UNIQUE(vehicle_id,position)
);

CREATE INDEX vehicle_internal_note_media_expiry_idx ON public.vehicle_internal_note_media(expires_at,id)
  WHERE position IS NULL;
