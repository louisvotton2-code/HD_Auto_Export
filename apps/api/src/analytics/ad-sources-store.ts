import { analyticsEventBatchLimit, AnalyticsAdSourcesResponseSchema, type AnalyticsAdSourcesQuery } from '@hd/contracts/analytics';
import type { PoolClient } from 'pg';
import type { Database } from '../db/index.js';

type VisitOutcome = 'counted' | 'duplicate' | 'expired' | 'expired_write';
type CoverageStatus = 'complete' | 'partial';
type AdBehavior = { adCode: string; occurredAt: Date | string; metric: 'detail' | 'whatsapp' | 'telegram' };

const timeZone = "'Asia/Shanghai'";
const visitWindow = "interval '60 minutes'";
const deliveryWindow = "interval '2 minutes'";
const beijingDay = (at: string) => `((${at} AT TIME ZONE ${timeZone})::date)`;
const dayStart = (day: string) => `((${day})::timestamp AT TIME ZONE ${timeZone})`;
const retainedDay = (clock: string) => `(${beijingDay(clock)} - 89)`;
const freshAt = (observed: string, clock: string) => `${observed} BETWEEN (${clock} - ${deliveryWindow}) AND ${clock}`;
const closedAt = (hour: string) => `(${hour} + interval '1 hour' + ${deliveryWindow})`;

// Normally the evidence is newer than the existing row, so writes to independent ads need not lock a shared singleton.
const noteCollection = (evidence: string) => `
  INSERT INTO analytics_ad_collection AS c(id,started_at)
  SELECT 1,evidence.at FROM (${evidence}) evidence
  WHERE evidence.at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM analytics_ad_collection existing WHERE existing.id=1 AND existing.started_at<=evidence.at
  )
  ON CONFLICT (id) DO UPDATE SET started_at=excluded.started_at WHERE excluded.started_at<c.started_at
  RETURNING started_at`;

const visitSql = `
  WITH eligible AS MATERIALIZED (
    SELECT $1::bytea AS digest,$2::timestamptz AS observed_at
    WHERE ${freshAt('$2::timestamptz', 'coalesce($4::timestamptz, statement_timestamp())')}
  ), claimed AS (
    INSERT INTO analytics_ad_visit_keys AS k(digest,accepted_at,expires_at)
    SELECT digest,observed_at,observed_at+${visitWindow}+${deliveryWindow} FROM eligible
    ON CONFLICT (digest) DO UPDATE SET accepted_at=excluded.accepted_at,expires_at=excluded.expires_at
    WHERE excluded.accepted_at>=k.accepted_at+${visitWindow}
    RETURNING accepted_at
  ), counted AS (
    INSERT INTO analytics_ad_daily AS d(day,ad_code,landing_visits)
    SELECT ${beijingDay('accepted_at')},$3::text,1 FROM claimed
    ON CONFLICT (day,ad_code) DO UPDATE SET landing_visits=d.landing_visits+1
    RETURNING 1
  ), collection AS (
    ${noteCollection('SELECT accepted_at AS at FROM claimed CROSS JOIN counted')}
  )
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM eligible) THEN 'expired'
    WHEN NOT EXISTS (SELECT 1 FROM counted) THEN 'duplicate'
    WHEN ${freshAt('coalesce((SELECT started_at FROM collection),$2::timestamptz)',
      'coalesce($4::timestamptz, clock_timestamp())')} THEN 'counted'
    ELSE 'expired_write' END AS outcome`;

/** The caller sets transaction limits and rolls back expired_write, including the digest and collection evidence. */
export async function recordAdVisit(tx: PoolClient, digest: Buffer, adCode: string, observedAt: Date | string,
  testClock?: Date): Promise<VisitOutcome> {
  if (digest.length !== 32) throw new Error('Expected a 32-byte ad visit digest');
  const result = await tx.query<{ outcome: VisitOutcome }>(visitSql, [digest, observedAt, adCode, testClock ?? null]);
  return result.rows[0]!.outcome;
}

const coverageSql = `
  WITH eligible AS MATERIALIZED (
    SELECT $1::timestamptz AS hour,$2::text AS status
    FROM (SELECT coalesce($3::timestamptz,statement_timestamp()) AS now) clock
    WHERE $1::timestamptz=date_trunc('hour',$1::timestamptz,${timeZone})
      AND ${closedAt('$1::timestamptz')}<=clock.now
      AND $1::timestamptz>=${dayStart(retainedDay('clock.now'))}
  ), sealed AS (
    INSERT INTO analytics_ad_landing_coverage AS c(hour,status)
    SELECT hour,status FROM eligible
    ON CONFLICT (hour) DO UPDATE SET status='partial'
    WHERE excluded.status='partial' AND c.status='complete'
    RETURNING hour
  ), collection AS (
    ${noteCollection('SELECT hour AS at FROM sealed')}
  )
  SELECT EXISTS(SELECT 1 FROM eligible) AS accepted`;

/** Ad coverage is independent of site-wide IP coverage. A partial seal cannot turn into complete on replay. */
export async function recordAdCoverage(tx: PoolClient, hour: Date | string, status: CoverageStatus,
  testClock?: Date): Promise<'accepted' | 'expired'> {
  const result = await tx.query<{ accepted: boolean }>(coverageSql, [hour, status, testClock ?? null]);
  return result.rows[0]!.accepted ? 'accepted' : 'expired';
}

const behaviorSql = `
  WITH input AS MATERIALIZED (
    SELECT "adCode" AS ad_code,"occurredAt" AS occurred_at,metric
    FROM jsonb_to_recordset($1::jsonb) AS entry("adCode" text,"occurredAt" timestamptz,metric text)
  ), increments AS (
    SELECT ${beijingDay('occurred_at')} AS day,ad_code,
      count(*) FILTER (WHERE metric='detail') AS detail_views,
      count(*) FILTER (WHERE metric='whatsapp') AS whatsapp_clicks,
      count(*) FILTER (WHERE metric='telegram') AS telegram_clicks
    FROM input GROUP BY 1,2
  ), counted AS (
    INSERT INTO analytics_ad_daily AS d(day,ad_code,detail_views,whatsapp_clicks,telegram_clicks)
    SELECT day,ad_code,detail_views,whatsapp_clicks,telegram_clicks
    FROM increments ORDER BY day,ad_code
    ON CONFLICT (day,ad_code) DO UPDATE SET detail_views=d.detail_views+excluded.detail_views,
      whatsapp_clicks=d.whatsapp_clicks+excluded.whatsapp_clicks,telegram_clicks=d.telegram_clicks+excluded.telegram_clicks
    RETURNING 1
  )
  ${noteCollection('SELECT min(occurred_at) AS at FROM input WHERE EXISTS (SELECT 1 FROM counted)')}`;

/** Add only accepted behavior, inside the same transaction as its existing receipt or anonymous count. */
export async function addAdBehavior(tx: PoolClient, entries: readonly AdBehavior[]): Promise<void> {
  if (entries.length === 0) return;
  if (entries.length > analyticsEventBatchLimit) throw new Error('Too many ad behavior entries');
  await tx.query(behaviorSql, [JSON.stringify(entries)]);
}

const reportSql = `
  WITH clock AS (
    SELECT coalesce($3::timestamptz,statement_timestamp()) AS now
  ), bounds AS (
    SELECT now,${retainedDay('now')} AS retained_day,${beijingDay('now')} AS today FROM clock
  ), totals AS (
    SELECT ad_code,sum(landing_visits) AS landing,sum(detail_views) AS detail,
      sum(whatsapp_clicks) AS whatsapp,sum(telegram_clicks) AS telegram
    FROM analytics_ad_daily CROSS JOIN bounds
    WHERE day>=greatest($1::date,retained_day) AND day<=least($2::date,today)
    GROUP BY ad_code
  ), seals AS (
    SELECT count(*) AS observed,count(*) FILTER (WHERE status='complete') AS complete
    FROM analytics_ad_landing_coverage CROSS JOIN bounds
    WHERE hour>=${dayStart('greatest($1::date,retained_day)')} AND hour<${dayStart('$2::date+1')}
      AND ${closedAt('hour')}<=now
  ), quality AS (
    SELECT CASE WHEN complete=24*($2::date-$1::date+1) THEN 'complete'
      WHEN observed>0 OR EXISTS (SELECT 1 FROM totals) THEN 'partial'
      ELSE 'not_collected' END AS coverage
    FROM seals
  )
  SELECT jsonb_build_object(
    'timeZone',${timeZone},'startDate',$1::text,'endDate',$2::text,
    'collectionStartedAt',to_char(c.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'coverage',q.coverage,'items',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'adCode',a.ad_code,
        'landingVisits',CASE WHEN a.landing>0 OR q.coverage='complete' THEN a.landing END,
        'detailViews',nullif(a.detail,0),'whatsappClicks',nullif(a.whatsapp,0),'telegramClicks',nullif(a.telegram,0))
        ORDER BY nullif(a.landing,0) DESC NULLS LAST,a.ad_code)
      FROM totals a
    ),'[]'::jsonb)
  ) AS data FROM quality q LEFT JOIN analytics_ad_collection c ON c.id=1`;

export async function getAdSources(db: Database, query: AnalyticsAdSourcesQuery, now?: Date) {
  return db.transaction(async tx => {
    await tx.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout='2500ms'; SET LOCAL lock_timeout='250ms'");
    const result = await tx.query<{ data: unknown }>(reportSql, [query.startDate, query.endDate, now ?? null]);
    return AnalyticsAdSourcesResponseSchema.shape.data.parse(result.rows[0]!.data);
  });
}

const pruneLimit = 10_000;
const pruneClock = 'coalesce($1::timestamptz,statement_timestamp())';
const pruneSql = `
  WITH keys AS (
    DELETE FROM analytics_ad_visit_keys WHERE ctid=ANY(ARRAY(
      SELECT ctid FROM analytics_ad_visit_keys WHERE expires_at<=${pruneClock}
      ORDER BY expires_at LIMIT ${pruneLimit} FOR UPDATE SKIP LOCKED
    )) RETURNING 1
  ), daily AS (
    DELETE FROM analytics_ad_daily WHERE ctid=ANY(ARRAY(
      SELECT ctid FROM analytics_ad_daily WHERE day<${retainedDay(pruneClock)}
      ORDER BY day,ad_code LIMIT ${pruneLimit} FOR UPDATE SKIP LOCKED
    )) RETURNING 1
  ), coverage AS (
    DELETE FROM analytics_ad_landing_coverage WHERE ctid=ANY(ARRAY(
      SELECT ctid FROM analytics_ad_landing_coverage WHERE hour<${dayStart(retainedDay(pruneClock))}
      ORDER BY hour LIMIT ${pruneLimit} FOR UPDATE SKIP LOCKED
    )) RETURNING 1
  )
  SELECT greatest((SELECT count(*) FROM keys),(SELECT count(*) FROM daily),(SELECT count(*) FROM coverage))>=${pruneLimit} AS backlog`;

export async function pruneAdSources(tx: PoolClient, testClock?: Date): Promise<boolean> {
  const result = await tx.query<{ backlog: boolean }>(pruneSql, [testClock ?? null]);
  return result.rows[0]!.backlog;
}
