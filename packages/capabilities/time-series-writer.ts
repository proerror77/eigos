import { Conflict } from '../core/identity.js';
import type { Crs } from '../ontology/geospatial.js';
import { latestCommit } from '../runtime/change-feed.js';
import type { Database } from '../runtime/database.js';
import type { Objects } from '../runtime/objects.js';

export interface TelemetryPoint {
  ts: string;
  value?: number | null;
  valueStr?: string | null;
  lat?: number | null;
  lng?: number | null;
  altitude?: number | null;
  speed?: number | null;
  crs?: Crs | null;
  observedAt?: string;
}

/**
 * Atomically appends provider-verified telemetry points into `time_series_points` inside an
 * already-authorized Action edit transaction (`graph.client`). Enforces owner RLS context and
 * single-CRS invariants per `(owner, projection, sync, seriesId)` without any parallel store.
 */
export async function recordTimeSeriesPoints(
  db: Database,
  graph: Objects,
  input: { sync: string; seriesId: string; points: readonly TelemetryPoint[] },
): Promise<number> {
  if (!input.points.length) return 0;
  const crsSet = new Set(input.points.flatMap(p => (p.crs ? [p.crs] : [])));
  if (crsSet.size > 1) {
    throw new Conflict('Cross-CRS geotemporal series points are forbidden within one batch');
  }
  const incomingCrs = [...crsSet][0];
  const client = graph.client;
  const owner = graph.owner;
  const projection = graph.model.projection;
  await db.setOwner(client, owner);
  await db.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [db.lockKey('time-series-crs', owner, projection, input.sync, input.seriesId)],
    client,
  );
  if (incomingCrs) {
    const priorCrs = (
      await db.query<{ crs: string }>(
        `SELECT crs FROM ${db.schema}.time_series_points
          WHERE owner=$1 AND projection=$2 AND sync=$3 AND series_id=$4 AND crs IS NOT NULL LIMIT 1`,
        [owner, projection, input.sync, input.seriesId],
        client,
      )
    ).rows[0]?.crs;
    if (priorCrs && priorCrs !== incomingCrs) {
      throw new Conflict(`Cross-CRS geotemporal series points are forbidden: stored ${priorCrs} vs incoming ${incomingCrs}`);
    }
  }
  const commitSeq = await latestCommit(db, owner, client);
  const now = new Date().toISOString();
  const rows = input.points.map(p => ({
    ts: p.ts,
    value_num: p.value ?? null,
    value_str: p.valueStr ?? null,
    lat: p.lat ?? null,
    lng: p.lng ?? null,
    altitude: p.altitude ?? null,
    speed: p.speed ?? null,
    crs: p.crs ?? null,
    observed_at: p.observedAt ?? now,
  }));
  await db.query(
    `INSERT INTO ${db.schema}.time_series_points(
        owner,projection,sync,series_id,ts,value_num,value_str,lat,lng,altitude,speed,crs,observed_at,commit_seq)
      SELECT $1,$2,$3,$4,r.ts,r.value_num,r.value_str,r.lat,r.lng,r.altitude,r.speed,r.crs,r.observed_at,$5::bigint
      FROM jsonb_to_recordset($6::jsonb) AS r(
        ts timestamptz,value_num double precision,value_str text,lat double precision,lng double precision,
        altitude double precision,speed double precision,crs text,observed_at timestamptz)
      ON CONFLICT (owner,projection,sync,series_id,ts) DO UPDATE SET
        value_num=excluded.value_num,value_str=excluded.value_str,lat=excluded.lat,lng=excluded.lng,
        altitude=excluded.altitude,speed=excluded.speed,crs=excluded.crs,
        observed_at=excluded.observed_at,recorded_at=clock_timestamp(),commit_seq=excluded.commit_seq`,
    [owner, projection, input.sync, input.seriesId, commitSeq, JSON.stringify(rows)],
    client,
  );
  return rows.length;
}
