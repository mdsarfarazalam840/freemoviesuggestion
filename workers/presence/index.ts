import { DurableObject } from 'cloudflare:workers';
import {
  LIVE_PRESENCE_WINDOW_MS,
  normalizePresenceSnapshot,
  type PresenceBeat,
  type PresenceSnapshot,
} from '../../src/lib/presence';

/** How often the room sweeps expired sessions, samples to D1, and re-arms itself. */
const SAMPLE_INTERVAL_MS = 30_000;
/** While nobody is present the alarm backs off instead of stopping. */
const IDLE_INTERVAL_MS = 5 * 60_000;

type PresenceEnv = {
  PRESENCE: DurableObjectNamespace;
  freemoviesuggestion_analytics?: D1Database;
};

export class PresenceRoom extends DurableObject<PresenceEnv> {
  constructor(ctx: DurableObjectState, env: PresenceEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS presence (
          session_id TEXT PRIMARY KEY,
          visitor_id TEXT NOT NULL,
          path TEXT,
          last_seen INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS idx_presence_last_seen ON presence (last_seen)',
      );
    });
  }

  /** Refresh this session's heartbeat and return the site-wide snapshot. */
  async beat(beat: PresenceBeat): Promise<PresenceSnapshot> {
    const now = Date.now();
    // Never let a client move presence further than the ingest window allows.
    const at = Math.min(Math.max(Number(beat.at) || now, now - 24 * 60 * 60 * 1000), now);
    this.ctx.storage.sql.exec(
      `INSERT INTO presence (session_id, visitor_id, path, last_seen)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_seen = excluded.last_seen,
         path = excluded.path`,
      String(beat.sessionId),
      String(beat.visitorId),
      String(beat.path).slice(0, 256),
      at,
    );
    await this.ensureAlarm();
    return this.read(now);
  }

  /** Current presence snapshot without touching storage state. */
  async snapshotNow(): Promise<PresenceSnapshot> {
    return this.read(Date.now());
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM presence WHERE last_seen < ?', now - LIVE_PRESENCE_WINDOW_MS);
    const remaining = this.ctx.storage.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM presence')
      .one();
    const total = Number(remaining?.n) || 0;
    if (total > 0) await this.sample(now, this.read(now));
    await this.ctx.storage.setAlarm(now + (total > 0 ? SAMPLE_INTERVAL_MS : IDLE_INTERVAL_MS));
  }

  /** Plain JSON view so the worker can be probed with curl during local dev. */
  async fetch(): Promise<Response> {
    return Response.json(await this.snapshotNow(), {
      headers: { 'cache-control': 'no-store' },
    });
  }

  private read(now: number): PresenceSnapshot {
    const since = now - LIVE_PRESENCE_WINDOW_MS;
    const counts = this.ctx.storage.sql
      .exec<{ visitors: number; sessions: number }>(
        `SELECT COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions
         FROM presence WHERE last_seen >= ?`,
        since,
      )
      .one();
    const paths = this.ctx.storage.sql
      .exec<{ path: string; count: number }>(
        `SELECT path, COUNT(*) AS count
         FROM presence WHERE last_seen >= ? AND path IS NOT NULL AND path <> ''
         GROUP BY path ORDER BY count DESC, path ASC LIMIT 5`,
        since,
      )
      .toArray();
    return normalizePresenceSnapshot({
      visitors: counts?.visitors,
      sessions: counts?.sessions,
      paths: paths.map((row) => ({ path: row.path, count: row.count })),
    });
  }

  private async ensureAlarm(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) await this.ctx.storage.setAlarm(Date.now() + SAMPLE_INTERVAL_MS);
  }

  /**
   * Persist one aggregate sample per minute. `MAX` on conflict keeps the peak of
   * the minute rather than the last reading, which is what a "peak live" chart
   * should show.
   */
  private async sample(now: number, snapshot: PresenceSnapshot): Promise<void> {
    const db = this.env.freemoviesuggestion_analytics;
    if (!db) return;
    const bucket = Math.floor(now / 60_000) * 60_000;
    try {
      await db
        .prepare(
          `INSERT INTO analytics_live_samples (sampled_at, live_visitors, live_sessions)
           VALUES (?, ?, ?)
           ON CONFLICT(sampled_at) DO UPDATE SET
             live_visitors = MAX(analytics_live_samples.live_visitors, excluded.live_visitors),
             live_sessions = MAX(analytics_live_samples.live_sessions, excluded.live_sessions)`,
        )
        .bind(bucket, snapshot.visitors, snapshot.sessions)
        .run();
    } catch (error) {
      console.warn(JSON.stringify({ message: 'live_sample_failed', error: String(error) }));
    }
  }
}

export default {
  async fetch(request: Request, env: PresenceEnv): Promise<Response> {
    const stub = env.PRESENCE.getByName('global');
    return stub.fetch(request);
  },
};
