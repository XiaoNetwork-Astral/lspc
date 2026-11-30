/**
 * CLI-to-daemon channel.
 *
 * This module owns the endpoint name, connecting to a running daemon,
 * auto-starting one detached when none is listening, the `hello` version
 * handshake that replaces a daemon left over from another lspc version, and
 * the run record that lets a later start tell a killed daemon from one that
 * stopped in order. It knows nothing about commands or language servers:
 * callers speak JSON-RPC over the returned `Connection`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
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
// shows up on Windows when a pipe disappears between connect and write, and
// ENOTDIR when the endpoint sits under a path that is not a directory.
const ABSENT_ENDPOINT_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EPIPE',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTDIR',
]);

const BIN_PATH = fileURLToPath(new URL('../bin/lspc.mjs', import.meta.url));

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? 'user';
  }
}

/**
 * Endpoint for one LSPC_HOME: a named pipe on Windows, otherwise a Unix socket
 * under `home/run`, or under the temp directory when that path is too long.
 */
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
 * Record a daemon writes once it listens and removes when it stops in order.
 * A record that names a dead process means the host killed that daemon.
 */
export function daemonRecordPath(home) {
  return path.join(home, 'run', 'daemon.json');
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

function shortReason(error) {
  return error?.code ?? error?.message ?? String(error);
}

function exitReason(exit) {
  if (exit.error) return shortReason(exit.error);
  if (exit.signal) return `exited on signal ${exit.signal}`;
  return `exited with code ${exit.code}`;
}

/** The daemon's log file for one LSPC_HOME. */
export function daemonLogPath(home) {
  return path.join(home, 'logs', 'daemon.log');
}

/**
 * Starts the daemon detached. Its output goes to the daemon log when that file
 * can be opened; a home that cannot hold logs still gets a daemon. The returned
 * object reports how the child ended, so the caller can stop waiting for it.
 */
function spawnDaemon(home, env) {
  let logFd;
  try {
    fs.mkdirSync(path.dirname(daemonLogPath(home)), { recursive: true });
    logFd = fs.openSync(daemonLogPath(home), 'a');
  } catch {
    logFd = undefined;
  }

  let child;
  try {
    child = spawn(process.execPath, [BIN_PATH, 'daemon'], {
      detached: true,
      windowsHide: true,
      stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
      env: { ...env, LSPC_HOME: home },
    });
  } finally {
    if (logFd !== undefined) fs.closeSync(logFd);
  }

  const exit = { exited: false, code: null, signal: null, error: null };
  child.once('exit', (code, signal) => {
    Object.assign(exit, { exited: true, code, signal });
  });
  child.once('error', (error) => {
    Object.assign(exit, { exited: true, error });
  });
  child.unref();
  return exit;
}

/**
 * Consumes the run record of a daemon that is no longer alive. A daemon removes
 * its record on every orderly stop, so a record whose pid is dead means the host
 * killed that process. Returns the dead pid, or null when there is nothing to
 * report.
 */
function takeKilledDaemonPid(home) {
  const file = daemonRecordPath(home);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const pid = record?.pid;
  if (!Number.isInteger(pid) || pid <= 0 || processAlive(pid)) return null;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // A record that stays behind is reported again on the next start.
  }
  return pid;
}

function startFailed(home, reason, killedPid = null) {
  return new LspcError('DAEMON_ERROR', 'could not start the lspc daemon', {
    details: [`log: ${daemonLogPath(home)}`],
    data: { reason, killedPid },
  });
}

/** Connects and completes `hello` for `version`; anything else yields null. */
async function answeringConnection(endpoint, version) {
  const connection = await connect(endpoint, { timeoutMs: CONNECT_TIMEOUT_MS });
  if (connection === null) return null;
  try {
    const info = await handshake(connection, version);
    if (info?.version === version) return connection;
  } catch {
    // Another starter may still be replacing the daemon; treat it as not ready.
  }
  await shutdownConnection(connection);
  return null;
}

/**
 * Returns `{ connection, killedPid }`: a connected, handshaken daemon, and the
 * pid of a previous daemon that was killed instead of stopping (null when none
 * was found). Version mismatches shut the old daemon down first, because two
 * versions cannot share one endpoint. A spawned daemon that exits before its
 * endpoint answers fails the call at once. Failures are LspcError
 * `DAEMON_ERROR` with `data.reason` and `data.killedPid`.
 */
export async function ensureDaemon({ home, version, env = process.env } = {}) {
  if (typeof home !== 'string' || home === '') {
    throw new TypeError('ensureDaemon requires home (LSPC_HOME)');
  }
  const endpoint = endpointPath({ home });

  let existing;
  try {
    existing = await connect(endpoint);
  } catch (error) {
    throw startFailed(home, shortReason(error));
  }
  if (existing !== null) {
    try {
      const info = await handshake(existing, version);
      if (info?.version === version) return { connection: existing, killedPid: null };
    } catch {
      // The process behind the endpoint did not complete a handshake; treat
      // it as replaceable just like a version mismatch.
    }
    await shutdownConnection(existing);
    await waitForEndpointGone(endpoint, START_TIMEOUT_MS);
  }

  const killedPid = takeKilledDaemonPid(home);
  const child = spawnDaemon(home, env);
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const connection = await answeringConnection(endpoint, version);
    if (connection !== null) return { connection, killedPid };
    if (child.exited) {
      // A racing starter's daemon can answer just after the spawned one exits,
      // because the spawned one exits when it finds that daemon already running.
      const late = await answeringConnection(endpoint, version);
      if (late !== null) return { connection: late, killedPid };
      throw startFailed(home, exitReason(child), killedPid);
    }
    if (Date.now() >= deadline) {
      throw startFailed(home, `no answer within ${START_TIMEOUT_MS / 1000} s`, killedPid);
    }
    await delay(POLL_INTERVAL_MS);
  }
}
