/**
 * All-time visit totals for the public "N online · M visits" badge.
 *
 * The online number must be live; the totals must not. Every field here is a
 * full-table aggregate, so the result is cached in KV for a few minutes to keep
 * D1 row reads (and the poll's latency) negligible.
 */
export const LIVE_STATS_CACHE_TTL_SECONDS = 300;

const CACHE_KEY = 'analytics:live-stats:v1';

export type LiveStats = {
  /** All-time visits = sessions started. */
  visits: number;
  /** All-time unique visitors. */
  visitors: number;
  /** All-time page views. */
  pageViews: number;
  /** Sessions started in the last 24 h. */
  visitsToday: number;
  /** Unique visitors active in the last 24 h. */
  visitors24h: number;
};

type StatsStatement = { bind(...args: unknown[]): { all<T>(): Promise<{ results?: T[] }> } };
export type StatsD1 = { prepare(sql: string): StatsStatement };

type StatsKv = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

type TotalsRow = {
  visits: number | null;
  visitors: number | null;
  pageViews: number | null;
  visitsToday: number | null;
  visitors24h: number | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

const EMPTY_STATS: LiveStats = { visits: 0, visitors: 0, pageViews: 0, visitsToday: 0, visitors24h: 0 };

function toCount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/** Coerce whatever was cached or queried into a render-safe payload. */
export function normalizeLiveStats(input: unknown): LiveStats | null {
  if (!input || typeof input !== 'object') return null;
  const value = input as Partial<Record<keyof LiveStats, unknown>>;
  const stats: LiveStats = {
    visits: toCount(value.visits),
    visitors: toCount(value.visitors),
    pageViews: toCount(value.pageViews),
    visitsToday: toCount(value.visitsToday),
    visitors24h: toCount(value.visitors24h),
  };
  // A site with real traffic always has a non-zero total; all-zero means the
  // query shape did not match and the badge should hide instead of showing 0.
  return stats.visits > 0 || stats.visitors > 0 || stats.pageViews > 0 ? stats : null;
}

function kvFrom(env: unknown): StatsKv | null {
  try {
    const kv = (env as { CACHE?: StatsKv } | null | undefined)?.CACHE;
    return kv && typeof kv.get === 'function' && typeof kv.put === 'function' ? kv : null;
  } catch {
    return null;
  }
}

const TOTALS_SQL = `SELECT
  (SELECT COUNT(*) FROM analytics_sessions) AS visits,
  (SELECT COUNT(*) FROM analytics_visitors) AS visitors,
  (SELECT COUNT(*) FROM analytics_page_views) AS pageViews,
  (SELECT COUNT(*) FROM analytics_sessions WHERE started_at >= ?) AS visitsToday,
  (SELECT COUNT(DISTINCT visitor_id) FROM analytics_sessions WHERE last_seen_at >= ?) AS visitors24h`;

async function queryTotals(db: StatsD1, now: number): Promise<LiveStats | null> {
  try {
    const result = await db.prepare(TOTALS_SQL).bind(now - DAY_MS, now - DAY_MS).all<TotalsRow>();
    return normalizeLiveStats(result.results?.[0]);
  } catch {
    return null;
  }
}

/**
 * Read the cached totals, refreshing them from D1 at most once per TTL.
 * Returns null when D1 cannot answer, so the badge simply hides the visits part.
 */
export async function readLiveStats(
  env: unknown,
  db: StatsD1 | undefined,
  now = Date.now(),
): Promise<LiveStats | null> {
  const kv = kvFrom(env);

  if (kv) {
    try {
      const cached = await kv.get(CACHE_KEY);
      if (cached) {
        const parsed = normalizeLiveStats(JSON.parse(cached));
        if (parsed) return parsed;
      }
    } catch {
      // A broken cache read must not break the counter.
    }
  }

  if (!db) return null;
  const stats = await queryTotals(db, now);
  if (stats && kv) {
    try {
      await kv.put(CACHE_KEY, JSON.stringify(stats), { expirationTtl: LIVE_STATS_CACHE_TTL_SECONDS });
    } catch {
      // Caching is an optimisation only.
    }
  }
  return stats;
}

export { EMPTY_STATS };
