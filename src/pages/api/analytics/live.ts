import type { APIRoute } from 'astro';
import { envFromLocals } from '../../../lib/analytics-env';
import { createGa4RealtimeClient, type Ga4Config } from '../../../lib/ga4';
import { readLiveStats, type LiveStats } from '../../../lib/live-stats';
import {
  LIVE_PRESENCE_WINDOW_MS,
  normalizePresenceSnapshot,
  presenceFromEnv,
  PRESENCE_ROOM,
} from '../../../lib/presence';
import type { AnalyticsD1 } from './summary';

export const prerender = false;
export { LIVE_PRESENCE_WINDOW_MS };

type Ga4Client = { getActiveUsers(config: Ga4Config): Promise<number | null> };
type LiveEnv = {
  freemoviesuggestion_analytics?: AnalyticsD1;
  PRESENCE?: unknown;
  CACHE?: unknown;
  GA4_PROPERTY_ID?: string;
  GA4_CLIENT_EMAIL?: string;
  GA4_PRIVATE_KEY?: string;
  ga4?: Ga4Client;
};
type CountRow = { count: number };

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/**
 * Visit totals ride along with the live count so the badge can print
 * "N online · M visits" from a single request. They are cached in KV, never
 * allowed to fail the response, and omitted when D1 cannot answer.
 */
async function statsFor(env: LiveEnv, now: number): Promise<LiveStats | null> {
  try {
    return await readLiveStats(env, env.freemoviesuggestion_analytics, now);
  } catch {
    return null;
  }
}

export async function handleLiveRequest(request: Request, env: LiveEnv = {}): Promise<Response> {
  if (request.method !== 'GET') return json(405, { available: false });

  const now = Date.now();

  // The presence Durable Object is authoritative: it tracks the live window in
  // memory-backed storage and drops a session the moment its heartbeat stops.
  const presence = presenceFromEnv(env);
  if (presence) {
    try {
      const snapshot = normalizePresenceSnapshot(
        await presence.getByName(PRESENCE_ROOM).snapshotNow(),
      );
      return json(200, {
        available: true,
        liveVisitors: snapshot.visitors,
        source: 'durable-object',
        stats: await statsFor(env, now),
        generatedAt: now,
      });
    } catch {
      // Fall through to D1 so a presence outage never hides the counter.
    }
  }

  const ga4Config: Ga4Config = {
    propertyId: env.GA4_PROPERTY_ID ?? '',
    clientEmail: env.GA4_CLIENT_EMAIL ?? '',
    privateKey: env.GA4_PRIVATE_KEY ?? '',
  };
  const db = env.freemoviesuggestion_analytics;
  if (db) {
    try {
      const result = await db.prepare(
        'SELECT COUNT(DISTINCT visitor_id) AS count FROM analytics_sessions WHERE last_seen_at >= ? AND last_seen_at <= ?',
      ).bind(now - LIVE_PRESENCE_WINDOW_MS, now).all<CountRow>();
      const row = result.results?.[0];
      if (row && Number.isFinite(Number(row.count))) {
        return json(200, {
          available: true,
          liveVisitors: Number(row.count),
          source: 'd1',
          stats: await statsFor(env, now),
          generatedAt: now,
        });
      }
    } catch {
      // Continue to the GA4 fallback when D1 is unavailable.
    }
  }

  const ga4Configured = Boolean(ga4Config.propertyId && ga4Config.clientEmail && ga4Config.privateKey);
  if (env.ga4 || ga4Configured) {
    try {
      const ga4 = env.ga4 ?? createGa4RealtimeClient();
      const activeUsers = await ga4.getActiveUsers(ga4Config);
      if (activeUsers !== null) {
        return json(200, {
          available: true,
          liveVisitors: activeUsers,
          source: 'google-analytics',
          stats: await statsFor(env, now),
          generatedAt: now,
        });
      }
    } catch {
      // Continue to the unavailable response when both sources fail closed.
    }
    console.warn(JSON.stringify({ message: 'ga4_realtime_unavailable' }));
  }

  return json(503, { available: false });
}

export const GET: APIRoute = async ({ request, locals }) =>
  handleLiveRequest(request, await envFromLocals<LiveEnv>(locals));
