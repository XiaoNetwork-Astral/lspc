/**
 * CLI-to-daemon channel.
 *
 * This module owns the endpoint name, connecting to a running daemon,
 * auto-starting one detached when none is listening, and the `hello` version
 * handshake that replaces a daemon left over from another lspc version. It
 * knows nothing about commands or language servers: callers speak JSON-RPC
 * over the returned `Connection`.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { LspcError } from './errors.mjs';
import { Connection } from './jsonrpc.mjs';

const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
const MAX_SOCKET_PATH_BYTES = 100;
const START_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;
const CONNECT_TIMEOUT_MS = 1_000;
const HELLO_TIMEOUT_MS = 5_000;
// The daemon bounds its own server shutdown to 15 s; allow for process exit.
const STOP_WAIT_MS = 20_000;

// These codes mean "nothing is listening" rather than a real failure. EPIPE
// shows up on Windows when a pipe disappears between connect and write.
const ABSENT_ENDPOINT_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EPIPE',
  'ECONNRESET',
  'ETIMEDOUT',
]);

const BIN_PATH = fileURLToPath(new URL('../bin/lspc.mjs', import.meta.url));

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? 'user';
  }
}

/** Endpoint for one LSPC_HOME, per design.md §2. */
export function endpointPath({ home, platform = process.platform } = {}) {
  if (typeof home !== 'string' || home === '') {
    throw new TypeError('endpointPath requires home (LSPC_HOME)');
  }
  const hash = crypto
    .createHash('sha256')
    .update(`${home}${userName()}`)
    .digest('hex')
    .slice(0, 12);

  if (platform === 'win32') return `${WINDOWS_PIPE_PREFIX}lspc-${hash}`;

  const socket = path.posix.join(home, 'run', 'lspc.sock');
  if (Buffer.byteLength(socket, 'utf8') <= MAX_SOCKET_PATH_BYTES) return socket;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.posix.join(os.tmpdir(), `lspc-${uid}-${hash}.sock`);
}

/**
 * Connects to the endpoint and returns a `Connection`, or null when nothing
 * is listening. Other socket errors are real failures and are rethrown.
 */
export function connect(endpoint, { timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let settled = false;

    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', onError);
      if (error !== undefined) {
        socket.destroy();
        reject(error);
        return;
      }
      if (value === null) {
        socket.destroy();
        resolve(null);
        return;
      }
      resolve(value);
    };

    const onError = (error) => {
      if (ABSENT_ENDPOINT_CODES.has(error?.code)) finish(null);
      else finish(null, error);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    socket.once('error', onError);
    socket.once('connect', () => {
      if (settled) return;
      socket.setNoDelay(true);
      const connection = new Connection({ input: socket, output: socket, framing: 'ndjson' });
      finish(connection);
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function handshake(connection, version) {
  return connection.request('hello', { version }, { timeoutMs: HELLO_TIMEOUT_MS });
}

async function shutdownConnection(connection) {
  try {
    await connection.request('shutdown', undefined, { timeoutMs: HELLO_TIMEOUT_MS });
  } catch {
    // A daemon that cannot answer is already as good as gone.
  } finally {
    connection.close();
  }
}

/** Waits until connect() reports nothing listening, or the deadline passes. */
async function waitForEndpointGone(endpoint, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connection = await connect(endpoint, { timeoutMs: CONNECT_TIMEOUT_MS });
    if (connection === null) return true;
    connection.close();
    await delay(POLL_INTERVAL_MS);
  }
  return false;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM';
  }
}

/**
 * Asks the daemon for `home` to shut down and waits until its process has
 * exited, so its language servers are gone too; the daemon stops listening
 * first, so the endpoint alone says nothing about that. Resolves to
 * `{ running: false }` when no daemon is listening, else
 * `{ running: true, pid, exited }`. Channel failures are rethrown.
 */
export async function stopDaemon({ home, timeoutMs = STOP_WAIT_MS } = {}) {
  if (typeof home !== 'string' || home === '') {
    throw new TypeError('stopDaemon requires home (LSPC_HOME)');
  }
  const endpoint = endpointPath({ home });
  const connection = await connect(endpoint);
  if (connection === null) return { running: false };

  let pid;
  try {
    const answer = await connection.request('shutdown', undefined, {
      timeoutMs: HELLO_TIMEOUT_MS,
    });
    pid = answer?.pid;
  } finally {
    connection.close();
  }

  const deadline = Date.now() + timeoutMs;
  if (!Number.isInteger(pid) || pid <= 0) {
    const gone = await waitForEndpointGone(endpoint, timeoutMs);
    return { running: true, pid, exited: gone };
  }
  while (processAlive(pid)) {
    if (Date.now() >= deadline) return { running: true, pid, exited: false };
    await delay(POLL_INTERVAL_MS);
  }
  return { running: true, pid, exited: true };
}

function spawnDaemon(home, env) {
  const child = spawn(process.execPath, [BIN_PATH, 'daemon'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...env, LSPC_HOME: home },
  });
  child.unref();
}

function daemonLogPath(home) {
  return path.join(home, 'logs', 'daemon.log');
}

function startFailed(home) {
  return new LspcError('DAEMON_ERROR', 'could not start the lspc daemon', {
    details: [`log: ${daemonLogPath(home)}`],
  });
}

/**
 * Returns a connected, handshaken daemon. Version mismatches shut the old
 * daemon down first, because two versions cannot share one endpoint.
 */
export async function ensureDaemon({ home, version, env = process.env } = {}) {
  if (typeof home !== 'string' || home === '') {
    throw new TypeError('ensureDaemon requires home (LSPC_HOME)');
  }
  const endpoint = endpointPath({ home });

  const existing = await connect(endpoint);
  if (existing !== null) {
    try {
      const info = await handshake(existing, version);
      if (info?.version === version) return existing;
    } catch {
      // The process behind the endpoint did not complete a handshake; treat
      // it as replaceable just like a version mismatch.
    }
    await shutdownConnection(existing);
    await waitForEndpointGone(endpoint, START_TIMEOUT_MS);
  }

  spawnDaemon(home, env);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const connection = await connect(endpoint, { timeoutMs: CONNECT_TIMEOUT_MS });
    if (connection !== null) {
      try {
        const info = await handshake(connection, version);
        if (info?.version === version) return connection;
      } catch {
        // Another starter may still be replacing the daemon; keep polling.
      }
      await shutdownConnection(connection);
    }
    await delay(POLL_INTERVAL_MS);
  }

  throw startFailed(home);
}
