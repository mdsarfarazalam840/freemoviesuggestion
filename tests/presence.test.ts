import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { beforeEach, test } from 'node:test';

const {
  LIVE_PRESENCE_WINDOW_MS,
  PRESENCE_ROOM,
  normalizePresenceSnapshot,
  presenceFromEnv,
} = await import('../src/lib/presence');
const { handleLiveRequest } = await import('../src/pages/api/analytics/live');
const { handleTrackRequest, resetPresenceHealth, resetTrackRateLimits } = await import('../src/pages/api/analytics/track');
const { handleLiveStreamRequest } = await import('../src/pages/api/analytics/live/stream');

beforeEach(() => {
  resetTrackRateLimits();
  resetPresenceHealth();
});

const valid = {
  visitorId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  path: '/movie/test-live',
  event: 'page_view' as const,
  timestamp: Date.now(),
};

function fakePresence(options: { fail?: boolean; snapshot?: unknown } = {}) {
  const calls: Array<{ method: string; name: string; arg?: unknown }> = [];
  const snapshot = options.snapshot ?? { visitors: 7, sessions: 9, paths: [{ path: '/movies', count: 4 }] };
  const stub = {
    async snapshotNow() {
      calls.push({ method: 'snapshotNow', name: PRESENCE_ROOM });
      if (options.fail) throw new Error('presence unavailable');
      return snapshot;
    },
    async beat(arg: unknown) {
      calls.push({ method: 'beat', name: PRESENCE_ROOM, arg });
      if (options.fail) throw new Error('presence unavailable');
      return snapshot;
    },
  };
  return {
    calls,
    namespace: {
      getByName(name: string) {
        calls.push({ method: 'getByName', name });
        return stub;
      },
    },
  };
}

function fakeD1(rows: unknown[] = []) {
  return {
    prepare(_sql: string) {
      const statement = {
        bind(..._args: unknown[]) { return statement; },
        async all<T>() { return { results: rows as T[] }; },
      };
      return statement;
    },
  };
}

test('resolves the presence binding defensively and keeps one shared window', () => {
  assert.equal(presenceFromEnv(undefined), null);
  assert.equal(presenceFromEnv({}), null);
  assert.equal(presenceFromEnv({ PRESENCE: { notANamespace: true } }), null);
  const { namespace } = fakePresence();
  assert.equal(presenceFromEnv({ PRESENCE: namespace }), namespace);
  assert.equal(LIVE_PRESENCE_WINDOW_MS, 45_000);
});

test('normalizes a presence snapshot so bad values cannot reach the UI', () => {
  assert.deepEqual(normalizePresenceSnapshot(null), { visitors: 0, sessions: 0, paths: [] });
  assert.deepEqual(normalizePresenceSnapshot({ visitors: -3, sessions: 'x', paths: 'nope' }), {
    visitors: 0, sessions: 0, paths: [],
  });
  const normalized = normalizePresenceSnapshot({
    visitors: 3.9,
    sessions: 4,
    paths: [
      ...Array.from({ length: 8 }, (_, index) => ({ path: `/p${index}`, count: index + 1 })),
      { path: '', count: 9 },
      { path: '/bad', count: 0 },
      { count: 5 },
    ],
  });
  assert.equal(normalized.visitors, 3);
  assert.equal(normalized.sessions, 4);
  assert.equal(normalized.paths.length, 5);
  assert.equal(normalized.paths[0]!.path, '/p0');
  assert.equal(normalized.paths[4]!.path, '/p4');
  assert.equal(normalized.paths.some((entry) => entry.path === '' || entry.count <= 0), false);
});

test('serves the live count from the Durable Object before D1', async () => {
  const { namespace, calls } = fakePresence();
  const response = await handleLiveRequest(new Request('https://example.test/api/analytics/live'), {
    PRESENCE: namespace,
    freemoviesuggestion_analytics: fakeD1([{ count: 99 }]),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as any;
  assert.deepEqual(Object.keys(payload).sort(), ['available', 'generatedAt', 'liveVisitors', 'source', 'stats']);
  assert.equal(payload.liveVisitors, 7);
  assert.equal(payload.source, 'durable-object');
  assert.equal(payload.stats, null);
  assert.equal(calls[0]!.method, 'getByName');
  assert.equal(calls[0]!.name, PRESENCE_ROOM);
});

test('falls back to D1 when the presence room throws', async () => {
  const { namespace } = fakePresence({ fail: true });
  const response = await handleLiveRequest(new Request('https://example.test/api/analytics/live'), {
    PRESENCE: namespace,
    freemoviesuggestion_analytics: fakeD1([{ count: 5 }]),
  });
  const payload = await response.json() as any;
  assert.equal(response.status, 200);
  assert.equal(payload.liveVisitors, 5);
  assert.equal(payload.source, 'd1');
});

test('attaches cached visit totals so the badge can print online and visits', async () => {
  const totals = { visits: 25931, visitors: 25917, pageViews: 25979, visitsToday: 42, visitors24h: 884 };
  const { namespace } = fakePresence();
  const response = await handleLiveRequest(new Request('https://example.test/api/analytics/live'), {
    PRESENCE: namespace,
    freemoviesuggestion_analytics: fakeD1([totals]),
  });
  const payload = await response.json() as any;
  assert.equal(response.status, 200);
  assert.deepEqual(payload.stats, totals);

  // A second request is answered from the KV cache instead of D1.
  const store = new Map<string, string>();
  const cache = {
    async get(key: string) { return store.get(key) ?? null; },
    async put(key: string, value: string) { store.set(key, value); },
  };
  const first = await handleLiveRequest(new Request('https://example.test/api/analytics/live'), {
    PRESENCE: namespace, CACHE: cache, freemoviesuggestion_analytics: fakeD1([totals]),
  });
  assert.deepEqual((await first.json() as any).stats, totals);
  assert.equal(store.size, 1);

  const second = await handleLiveRequest(new Request('https://example.test/api/analytics/live'), {
    PRESENCE: namespace, CACHE: cache, freemoviesuggestion_analytics: fakeD1([]),
  });
  assert.deepEqual((await second.json() as any).stats, totals);
});

test('backs off instead of retrying a broken presence room on every heartbeat', async () => {
  const { namespace, calls } = fakePresence({ fail: true });
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (line: unknown) => { warnings.push(String(line)); };
  try {
    for (let index = 0; index < 5; index += 1) {
      const hex = String(index + 1).padStart(8, '0');
      const response = await handleTrackRequest(new Request('https://example.test/api/analytics/track', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...valid,
          visitorId: `${hex}-1111-4111-8111-111111111111`,
          sessionId: `${hex}-2222-4222-8222-222222222222`,
          timestamp: Date.now() + index,
        }),
      }), { PRESENCE: namespace });
      // A broken room must never fail or slow the beacon.
      assert.equal(response.status, 202);
    }
  } finally {
    console.warn = original;
  }
  // One attempt, then the cooldown suppresses both the call and the log line.
  assert.equal(calls.filter((call) => call.method === 'beat').length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /presence_beat_failed/);
});

test('mirrors every accepted beacon into the presence room without exposing identifiers', async () => {
  const { namespace, calls } = fakePresence();
  const response = await handleTrackRequest(new Request('https://example.test/api/analytics/track', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(valid),
  }), { PRESENCE: namespace });
  assert.equal(response.status, 202);
  const beat = calls.find((call) => call.method === 'beat');
  assert.ok(beat, 'expected a presence beat');
  assert.deepEqual(Object.keys(beat.arg as object).sort(), ['at', 'path', 'sessionId', 'visitorId']);
  assert.equal((beat.arg as any).path, '/movie/test-live');
  assert.equal((beat.arg as any).sessionId, valid.sessionId);
});

test('a failing presence room never fails the beacon', async () => {
  const { namespace } = fakePresence({ fail: true });
  const response = await handleTrackRequest(new Request('https://example.test/api/analytics/track', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(valid),
  }), { PRESENCE: namespace });
  assert.equal(response.status, 202);
});

test('protects the live stream with the admin secret', async () => {
  const noSecret = await handleLiveStreamRequest(
    new Request('https://example.test/api/analytics/live/stream'),
    { ANALYTICS_ADMIN_SECRET: 'secret', freemoviesuggestion_analytics: fakeD1() },
  );
  assert.equal(noSecret.status, 401);
  const unauthorised = await handleLiveStreamRequest(
    new Request('https://example.test/api/analytics/live/stream', { headers: { 'x-analytics-admin-secret': 'nope' } }),
    { ANALYTICS_ADMIN_SECRET: 'secret', freemoviesuggestion_analytics: fakeD1() },
  );
  assert.equal(unauthorised.status, 401);
  const post = await handleLiveStreamRequest(
    new Request('https://example.test/api/analytics/live/stream', {
      method: 'POST', headers: { 'x-analytics-admin-secret': 'secret' },
    }),
    { ANALYTICS_ADMIN_SECRET: 'secret', freemoviesuggestion_analytics: fakeD1() },
  );
  assert.equal(post.status, 405);
  const unavailable = await handleLiveStreamRequest(
    new Request('https://example.test/api/analytics/live/stream', { headers: { 'x-analytics-admin-secret': 'secret' } }),
    { ANALYTICS_ADMIN_SECRET: 'secret' },
  );
  assert.equal(unavailable.status, 503);
});

test('streams presence frames and closes the reader cleanly', async () => {
  const { namespace } = fakePresence();
  const response = await handleLiveStreamRequest(
    new Request('https://example.test/api/analytics/live/stream', { headers: { 'x-analytics-admin-secret': 'secret' } }),
    { ANALYTICS_ADMIN_SECRET: 'secret', PRESENCE: namespace },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/x-ndjson/);
  assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  const frame = JSON.parse(new TextDecoder().decode(first.value).trim());
  assert.equal(frame.type, 'presence');
  assert.equal(frame.visitors, 7);
  assert.equal(frame.source, 'durable-object');
  await reader.cancel();
});

test('keeps the dashboard wired to the stream and the summary endpoint', async () => {
  const page = await readFile(new URL('../src/pages/admin/live.astro', import.meta.url), 'utf8');
  assert.match(page, /\/api\/analytics\/live\/stream/);
  assert.match(page, /\/api\/analytics\/summary/);
  assert.match(page, /x-analytics-admin-secret/);
  assert.match(page, /noindex/);
  assert.match(page, /peakLiveToday/);
  assert.match(page, /peakLiveAllTime/);
  assert.match(page, /liveSamples/);
  assert.match(page, /avgPagesPerSession/);
  const middleware = await readFile(new URL('../src/middleware.ts', import.meta.url), 'utf8');
  assert.match(middleware, /'\/api\/analytics\/live'/);
});
