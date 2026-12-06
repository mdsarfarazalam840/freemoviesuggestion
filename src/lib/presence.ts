/**
 * Presence contract shared by the Astro app and the presence Durable Object.
 *
 * The Durable Object owns "who is here right now" and the Astro routes only read
 * a snapshot from it, so both sides must agree on one shape and one window.
 */
export const LIVE_PRESENCE_WINDOW_MS = 45 * 1000;

/** Single global room: presence is site-wide, not per page. */
export const PRESENCE_ROOM = 'global';

export type PresencePath = { path: string; count: number };

export type PresenceSnapshot = {
  visitors: number;
  sessions: number;
  paths: PresencePath[];
};

export type PresenceBeat = {
  sessionId: string;
  visitorId: string;
  path: string;
  at: number;
};

export type PresenceStub = {
  snapshotNow(): Promise<PresenceSnapshot>;
  beat(beat: PresenceBeat): Promise<PresenceSnapshot>;
};

export type PresenceNamespace = { getByName(name: string): PresenceStub };

const EMPTY: PresenceSnapshot = { visitors: 0, sessions: 0, paths: [] };

export function emptyPresenceSnapshot(): PresenceSnapshot {
  return { ...EMPTY, paths: [] };
}

/**
 * Resolve the binding defensively: it is absent in `astro dev` (a Durable Object
 * defined in another Worker cannot be resolved locally) and in Node tests, and
 * every caller must keep working without it by falling back to D1.
 */
export function presenceFromEnv(env: unknown): PresenceNamespace | null {
  try {
    const namespace = (env as { PRESENCE?: PresenceNamespace } | null | undefined)?.PRESENCE;
    return namespace && typeof namespace.getByName === 'function' ? namespace : null;
  } catch {
    return null;
  }
}

/** Coerce whatever the Durable Object returned into a render-safe snapshot. */
export function normalizePresenceSnapshot(input: unknown): PresenceSnapshot {
  const value = (input ?? {}) as Partial<PresenceSnapshot>;
  const visitors = Number(value.visitors);
  const sessions = Number(value.sessions);
  const paths = Array.isArray(value.paths)
    ? value.paths
        .filter((row): row is PresencePath => Boolean(row) && typeof row.path === 'string')
        .filter((row) => Number.isFinite(Number(row.count)) && Number(row.count) > 0)
        .slice(0, 5)
        .map((row) => ({ path: row.path.slice(0, 256), count: Number(row.count) }))
    : [];
  return {
    visitors: Number.isFinite(visitors) && visitors > 0 ? Math.floor(visitors) : 0,
    sessions: Number.isFinite(sessions) && sessions > 0 ? Math.floor(sessions) : 0,
    paths,
  };
}
