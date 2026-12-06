#!/usr/bin/env node
/**
 * `npm run dev` — starts the Astro app and the presence Worker together.
 *
 * The app binds the `PresenceRoom` Durable Object by `script_name`, and in local
 * dev Cloudflare resolves that binding through its dev registry. If
 * `movie-presence` is not running, the beat fails with
 *
 *   Worker "movie-presence" not found  /  Network connection lost.
 *
 * and the live counter silently falls back to the D1 count. A registry entry
 * left behind by a killed dev server is the usual cause of the second message,
 * so this script:
 *
 *   1. reuses a presence Worker that already answers on a candidate port,
 *   2. otherwise clears a stale registry entry and starts one on a free port,
 *   3. waits until it really answers before starting Astro,
 *   4. stops both on Ctrl+C.
 *
 * Presence stays optional: if it cannot boot, the app still starts and the live
 * count keeps working from D1.
 */
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const isWindows = process.platform === 'win32';

const PRESENCE_WORKER = 'movie-presence';
const PORT_CANDIDATES = [8787, 8788, 8789, 8790];
const READY_TIMEOUT_MS = 60_000;
const ASTRO_ARGS = process.argv.slice(2);

const binPath = (...parts) => join(root, 'node_modules', ...parts);
const presenceEntry = [binPath('wrangler', 'bin', 'wrangler.js')].find((p) => existsSync(p)) ?? null;
const astroEntry = [binPath('astro', 'bin', 'astro.mjs')].find((p) => existsSync(p)) ?? null;

const children = [];
let shuttingDown = false;

/* ------------------------------------------------------------------ registry */

function registryDirs() {
  const dirs = [];
  if (process.env.XDG_CONFIG_HOME) dirs.push(join(process.env.XDG_CONFIG_HOME, '.wrangler', 'registry'));
  if (isWindows && process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'xdg.config', '.wrangler', 'registry'));
  dirs.push(join(homedir(), '.config', '.wrangler', 'registry'));
  dirs.push(join(homedir(), '.wrangler', 'registry'));
  return [...new Set(dirs)];
}

/** Drop the dev-registry record of a previous presence Worker we are replacing. */
function clearPresenceRegistry() {
  for (const dir of registryDirs()) {
    const file = join(dir, PRESENCE_WORKER);
    if (!existsSync(file)) continue;
    try {
      rmSync(file, { force: true });
      console.log(`[presence] cleared stale dev registry entry ${file}`);
    } catch {
      // Not fatal: the new Worker re-registers itself anyway.
    }
  }
}

/* ---------------------------------------------------------------- process io */

function pipeWithPrefix(stream, label) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) process.stdout.write(`${label} ${line}\n`);
  });
  stream.on('end', () => {
    if (buffer) process.stdout.write(`${label} ${buffer}\n`);
  });
  stream.on('error', () => {});
}

function start(name, label, args, onExit) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  pipeWithPrefix(child.stdout, label);
  pipeWithPrefix(child.stderr, label);
  child.on('exit', (code) => {
    const index = children.indexOf(child);
    if (index >= 0) children.splice(index, 1);
    if (shuttingDown) return;
    onExit(code);
  });
  return child;
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (isWindows) {
    // wrangler runs workerd as a grandchild; taskkill /T is the only reliable kill.
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // Fall through to the plain signal below.
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Already gone.
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child);
  // A hard kill can leave the registry entry behind; that is what makes the next
  // run fail with "Network connection lost."
  const finish = () => {
    setTimeout(clearPresenceRegistry, 800).unref?.();
    setTimeout(() => process.exit(code), 1200);
  };
  setTimeout(finish, 600);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
process.on('exit', () => {
  for (const child of children) killTree(child);
});

/* ------------------------------------------------------------------ probing */

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

/** A live presence Worker answers its own root with a snapshot. */
async function presenceAnswers(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) });
    const body = await response.json();
    return typeof body?.visitors === 'number';
  } catch {
    return false;
  }
}

async function waitForPresence(port, child) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    if (await presenceAnswers(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return false;
}

function startApp() {
  if (!astroEntry) {
    console.error('[app] Astro is not installed. Run `npm install` first.');
    shutdown(1);
    return;
  }
  start('app', '[app]', [astroEntry, 'dev', ...ASTRO_ARGS], (code) => {
    console.log(`[app] exited (code ${code ?? 'null'}). Shutting down.`);
    shutdown(Number(code) || 0);
  });
}

/* --------------------------------------------------------------------- main */

async function main() {
  if (!presenceEntry) {
    console.log('[presence] wrangler is not installed; the live count will use the D1 fallback.');
    startApp();
    return;
  }

  const requested = process.env.PRESENCE_PORT;
  const candidates = requested ? [Number(requested), ...PORT_CANDIDATES] : PORT_CANDIDATES;

  // 1. Reuse a presence Worker that is already running (e.g. `npm run dev:presence`).
  for (const port of candidates) {
    if (await presenceAnswers(port)) {
      console.log(`[presence] reusing the Worker already answering on http://127.0.0.1:${port}`);
      startApp();
      return;
    }
  }

  // 2. Start one on a port nothing is squatting on.
  let port = null;
  for (const candidate of candidates) {
    if (await isPortFree(candidate)) {
      port = candidate;
      break;
    }
    console.log(`[presence] port ${candidate} is busy but no presence Worker answered; trying the next one.`);
  }
  if (port === null) {
    console.log('[presence] no free port for the presence Worker; the live count will use the D1 fallback.');
    startApp();
    return;
  }

  clearPresenceRegistry();
  const child = start(
    'presence',
    '[presence]',
    [presenceEntry, 'dev', '--config', 'workers/presence/wrangler.toml', '--port', String(port), '--ip', '127.0.0.1'],
    (code) => {
      console.log(
        `[presence] exited (code ${code ?? 'null'}). The app keeps running and the live count ` +
          'falls back to the D1 count; restart `npm run dev` to get true presence back.',
      );
      clearPresenceRegistry();
    },
  );

  // 3. Only start Astro once the room actually answers, so the first heartbeat
  //    cannot fail against a half-registered Worker.
  const ready = await waitForPresence(port, child);
  if (!ready) {
    console.log(
      '[presence] did not answer in time; starting the app anyway (live count falls back to D1).',
    );
  } else {
    console.log(`[presence] ready on http://127.0.0.1:${port}`);
  }
  startApp();
}

main().catch((error) => {
  console.error('[app] failed to start:', error);
  shutdown(1);
});
