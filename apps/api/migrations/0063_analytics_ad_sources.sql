SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

CREATE TABLE public.analytics_ad_daily (
  day date NOT NULL,
  ad_code text COLLATE "C" NOT NULL CHECK (ad_code ~ '^S[0-9]{2}$'),
  landing_visits bigint NOT NULL DEFAULT 0 CHECK (landing_visits >= 0),
  detail_views bigint NOT NULL DEFAULT 0 CHECK (detail_views >= 0),
  whatsapp_clicks bigint NOT NULL DEFAULT 0 CHECK (whatsapp_clicks >= 0),
  telegram_clicks bigint NOT NULL DEFAULT 0 CHECK (telegram_clicks >= 0),
  PRIMARY KEY (day, ad_code)
);

CREATE TABLE public.analytics_ad_visit_keys (
  digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
  accepted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at = accepted_at + interval '62 minutes')
);

CREATE INDEX analytics_ad_visit_keys_expires_idx ON public.analytics_ad_visit_keys(expires_at);

CREATE TABLE public.analytics_ad_landing_coverage (
  hour timestamptz PRIMARY KEY CHECK (hour = date_trunc('hour', hour, 'Asia/Shanghai')),
  status text NOT NULL CHECK (status IN ('complete', 'partial'))
);

CREATE TABLE public.analytics_ad_collection (
  id smallint PRIMARY KEY CHECK (id = 1),
  started_at timestamptz NOT NULL
);
