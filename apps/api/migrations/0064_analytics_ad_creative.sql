SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- Keep the legacy aggregate readable by the v2.1.7 binary after rollback.
CREATE TABLE public.analytics_ad_creative_daily (
  day date NOT NULL,
  ad_code text COLLATE "C" NOT NULL CHECK (ad_code ~ '^S(0|[1-9][0-9]?)_video$'),
  landing_visits bigint NOT NULL DEFAULT 0 CHECK (landing_visits >= 0),
  detail_views bigint NOT NULL DEFAULT 0 CHECK (detail_views >= 0),
  whatsapp_clicks bigint NOT NULL DEFAULT 0 CHECK (whatsapp_clicks >= 0),
  telegram_clicks bigint NOT NULL DEFAULT 0 CHECK (telegram_clicks >= 0),
  PRIMARY KEY (day, ad_code)
);
