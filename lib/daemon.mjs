/**
 * The lspc daemon.
 *
 * This module owns one long-lived process per LSPC_HOME: the endpoint server,
 * the ndjson session on each client connection, request dispatch into
 * `operations.execute`, the idle timer, daemon logging, the run record that
 * names this process while it runs, and orderly shutdown of every language
 * server on exit. It knows nothing about argv or text output.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { lspcHome } from './config.mjs';
import { ExitCodes, LspcError } from './errors.mjs';
import { formatError } from './format.mjs';
import { connect, daemonLogPath, daemonRecordPath, endpointPath } from './ipc.mjs';
import { Connection } from './jsonrpc.mjs';
import { Manager } from './manager.mjs';
import { execute } from './operations.mjs';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const STOP_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_SECONDS = 1800;

/**
 * Reads LSPC_IDLE_TIMEOUT, in seconds, and returns milliseconds. Zero means the
 * daemon never exits for being idle, so it returns Infinity. Unset, blank,
 * negative and non-numeric values fall back to the default.
 */
function idleTimeoutMs(env) {
  const raw = env?.LSPC_IDLE_TIMEOUT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_SECONDS * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_IDLE_SECONDS * 1000;
  if (seconds === 0) return Infinity;
  return seconds * 1000;
}

/** Appends timestamped lines, rotating the file once at 5 MB. */
function createLogger(home) {
  const file = daemonLogPath(home);
  // Logging is best effort: a home that cannot hold logs still gets a daemon.
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    // The appends below fail quietly in the same case.
  }

  const rotate = () => {
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size < MAX_LOG_BYTES) return;
    const backup = `${file}.1`;
    try {
      fs.rmSync(backup, { force: true });
      fs.renameSync(file, backup);
    } catch {
      // Rotation is best effort; losing the old log is worse than not rotating.
    }
  };

  return {
    file,
    write(message) {
      rotate();
      try {
        fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
      } catch {
        // Logging must never take the daemon down.
      }
    },
  };
}

function listenOnce(server, endpoint) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });
}

/** The hello answer of a daemon already listening on `endpoint`, or null. */
async function anotherDaemonAnswers(endpoint, version) {
  const connection = await connect(endpoint);
  if (connection === null) return null;
  try {
    return (await connection.request('hello', { version }, { timeoutMs: 2_000 })) ?? {};
  } catch {
    return null;
  } finally {
    connection.close();
  }
}

/** Writes the run record for this process; best effort, as the daemon serves without it. */
function writeRunRecord(file, info) {
  try {
    const record = { pid: info.pid, version: info.version, startedAt: info.startedAt };
    fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
  } catch {
    // Without a record a killed daemon is simply not reported as killed.
  }
}

/** Removes the run record, but only while it still names this process. */
function removeRunRecord(file, pid) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record?.pid === pid) fs.rmSync(file, { force: true });
  } catch {
    // A missing or unreadable record holds nothing of this process.
  }
}

/**
 * Runs the daemon in the foreground. The returned promise is only kept alive
 * by the listening server; shutdown paths end the process explicitly. When
 * another daemon already answers on the endpoint, this call returns
 * `{ alreadyRunning: true, pid }` without listening.
 */
export async function runDaemon({ home = lspcHome(), version } = {}) {
  const logger = createLogger(home);
  const endpoint = endpointPath({ home });
  const recordFile = daemonRecordPath(home);
  const info = { version, pid: process.pid, startedAt: new Date().toISOString() };
  // One idle limit governs both the daemon's idle exit and the Manager's reclaim of
  // servers unused for that long, so raising it also keeps slow-starting servers warm.
  const idleMs = idleTimeoutMs(process.env);
  const manager = new Manager({ home, clientVersion: version, idleServerMs: idleMs });

  const sockets = new Set();
  let server;
  let stopping = false;
  let inFlight = 0;
  let lastActivity = Date.now();

  const touch = () => {
    lastActivity = Date.now();
  };

  // With an infinite limit (LSPC_IDLE_TIMEOUT=0) the daemon never exits for being
  // idle, so no idle timer is created.
  let idleTimer;
  if (Number.isFinite(idleMs)) {
    const idleCheckMs = Math.max(25, Math.min(1_000, Math.floor(idleMs / 10)));
    idleTimer = setInterval(() => {
      if (stopping || inFlight > 0) return;
      if (Date.now() - lastActivity >= idleMs) void stop(0, 'idle');
    }, idleCheckMs);
    idleTimer.unref();
  }

  async function stop(exitCode, reason) {
    if (stopping) return;
    stopping = true;
    clearInterval(idleTimer);
    logger.write(`stopping (${reason})`);

    // Stop listening before the servers shut down, which can take seconds:
    // a replacement daemon (after an upgrade, say) can then bind the endpoint
    // at once, and no new request can start a server behind stopAll's back.
    // Closing the listener also unlinks a POSIX socket file; unlinking it again
    // later could delete the replacement's socket.
    const listenerClosed =
      server === undefined
        ? Promise.resolve()
        : new Promise((resolve) => {
            const timer = setTimeout(resolve, 2_000);
            try {
              server.close(() => {
                clearTimeout(timer);
                resolve();
              });
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });

    try {
      await Promise.race([manager.stopAll(), delay(STOP_TIMEOUT_MS)]);
    } catch (error) {
      logger.write(`error stopping servers: ${error?.stack ?? String(error)}`);
    }

    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    sockets.clear();
    await listenerClosed;

    removeRunRecord(recordFile, info.pid);
    logger.write(`stopped pid ${process.pid}`);
    process.exit(exitCode);
  }

  const fatal = (error) => {
    logger.write(`fatal: ${error?.stack ?? String(error)}`);
    void stop(1, 'fatal');
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  process.on('SIGINT', () => void stop(0, 'SIGINT'));
  process.on('SIGTERM', () => void stop(0, 'SIGTERM'));

  function handleConnection(socket) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const connection = new Connection({ input: socket, output: socket, framing: 'ndjson' });

    connection.onRequest('hello', () => {
      touch();
      return info;
    });
    connection.onRequest('ping', () => {
      touch();
      return 'pong';
    });
    connection.onRequest('execute', async (params) => {
      touch();
      if (stopping) {
        return {
          stdout: '',
          stderr: formatError(
            new LspcError(
              'DAEMON_ERROR',
              'the lspc daemon is shutting down; run the command again',
            ),
          ),
          exitCode: ExitCodes.DAEMON,
        };
      }
      inFlight += 1;
      const request = { ...params, daemon: { ...info } };
      try {
        const result = await execute(manager, request);
        logger.write(`execute ${request.command} cwd=${request.cwd} exit=${result.exitCode}`);
        return result;
      } finally {
        inFlight -= 1;
        touch();
      }
    });
    connection.onRequest('shutdown', () => {
      touch();
      // The answer is written after this handler resolves; give it a moment to
      // reach the caller before the process exits.
      setTimeout(() => void stop(0, 'shutdown'), 50);
      return { pid: info.pid };
    });
  }

  const createServer = () => net.createServer((socket) => handleConnection(socket));

  // The run directory holds the socket on POSIX and the run record everywhere.
  // Creating it is best effort: a directory that cannot be made fails the listen.
  const runDirectory = path.join(home, 'run');
  try {
    fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  } catch {
    // Listening reports the problem if the socket cannot be created.
  }
  if (process.platform !== 'win32' && endpoint === path.join(runDirectory, 'lspc.sock')) {
    try {
      fs.chmodSync(runDirectory, 0o700);
    } catch {
      // A pre-existing directory owned by us is normally already 0700.
    }
  }

  try {
    server = await listenOnce(createServer(), endpoint);
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') {
      logger.write(`fatal: cannot listen on ${endpoint}: ${error?.stack ?? String(error)}`);
      process.exit(1);
    }

    const other = await anotherDaemonAnswers(endpoint, version);
    if (other !== null) {
      logger.write(`another daemon is already listening on ${endpoint}`);
      return { alreadyRunning: true, pid: other.pid };
    }

    if (process.platform !== 'win32') {
      try {
        fs.rmSync(endpoint, { force: true });
      } catch {
        // Racing cleaners are fine.
      }
      try {
        server = await listenOnce(createServer(), endpoint);
      } catch (retryError) {
        logger.write(
          `fatal: cannot listen on ${endpoint}: ${retryError?.stack ?? String(retryError)}`,
        );
        process.exit(1);
      }
    } else {
      logger.write(`fatal: endpoint ${endpoint} is busy and does not answer`);
      process.exit(1);
    }
  }

  server.on('error', (error) => {
    logger.write(`server error: ${error?.stack ?? String(error)}`);
  });

  writeRunRecord(recordFile, info);
  logger.write(`started pid ${process.pid} version ${version} endpoint ${endpoint}`);
}
