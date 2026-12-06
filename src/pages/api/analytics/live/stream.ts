import type { APIRoute } from 'astro';
import { envFromLocals } from '../../../../lib/analytics-env';
import {
  LIVE_PRESENCE_WINDOW_MS,
  normalizePresenceSnapshot,
  presenceFromEnv,
  PRESENCE_ROOM,
  type PresenceSnapshot,
} from '../../../../lib/presence';
import { isAnalyticsAdminAuthorized, type AnalyticsD1 } from '../summary';

export const prerender = false;

/**
 * Streaming feed for the live dashboard.
 *
 * NDJSON over `fetch` rather than `EventSource`, because the dashboard
 * authenticates with the `x-analytics-admin-secret` header and EventSource cannot
 * send custom headers. One connection replaces a poll loop and is closed by the
 * client (or the deadline below) so no stream outlives its tab.
 */
const POLL_INTERVAL_MS = 3_000;
const MAX_STREAM_MS = 5 * 60_000;

type StreamEnv = {
  PRESENCE?: unknown;
  freemoviesuggestion_analytics?: AnalyticsD1;
  ANALYTICS_ADMIN_SECRET?: string;
};
type CountRow = { count: number };

const encoder = new TextEncoder();

export async function handleLiveStreamRequest(request: Request, env: StreamEnv = {}): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }
  if (!isAnalyticsAdminAuthorized(request, env.ANALYTICS_ADMIN_SECRET)) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  const presence = presenceFromEnv(env);
  const db = env.freemoviesuggestion_analytics;
  if (!presence && !db) {
    return new Response(JSON.stringify({ available: false, error: 'presence_unavailable' }), {
      status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  async function readSnapshot(): Promise<{ snapshot: PresenceSnapshot; source: string }> {
    if (presence) {
      try {
        const snapshot = normalizePresenceSnapshot(await presence.getByName(PRESENCE_ROOM).snapshotNow());
        return { snapshot, source: 'durable-object' };
      } catch {
        // Fall through to D1 below.
      }
    }
    if (db) {
      const now = Date.now();
      const result = await db
        .prepare('SELECT COUNT(DISTINCT visitor_id) AS count FROM analytics_sessions WHERE last_seen_at >= ? AND last_seen_at <= ?')
        .bind(now - LIVE_PRESENCE_WINDOW_MS, now)
        .all<CountRow>();
      const count = Number(result.results?.[0]?.count);
      return {
        snapshot: { visitors: Number.isFinite(count) && count > 0 ? count : 0, sessions: 0, paths: [] },
        source: 'd1',
      };
    }
    throw new Error('presence_unavailable');
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const stop = () => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearInterval(timer);
        if (deadline !== undefined) clearTimeout(deadline);
        try { controller.close(); } catch { /* already closed */ }
      };
      const push = (payload: Record<string, unknown>) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
          return true;
        } catch {
          stop();
          return false;
        }
      };
      const tick = async () => {
        if (closed) return;
        try {
          const { snapshot, source } = await readSnapshot();
          push({ type: 'presence', source, ...snapshot, generatedAt: Date.now() });
        } catch {
          if (!push({ type: 'error', available: false, generatedAt: Date.now() })) return;
        }
      };

      // Send the current reading immediately so the dashboard renders without a 3s wait.
      await tick();
      if (closed) return;
      timer = setInterval(() => { void tick(); }, POLL_INTERVAL_MS);
      deadline = setTimeout(stop, MAX_STREAM_MS);
    },
    cancel() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      if (deadline !== undefined) clearTimeout(deadline);
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}

export const GET: APIRoute = async ({ request, locals }) =>
  handleLiveStreamRequest(request, await envFromLocals<StreamEnv>(locals));
