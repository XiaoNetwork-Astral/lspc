#!/usr/bin/env node
/**
 * The `lspc` command entry point.
 *
 * This module owns the process boundary: it parses argv, runs the commands
 * that must not need a daemon (help, version, daemon, trust, stop),
 * forwards everything else over the CLI-to-daemon channel, and turns returned
 * text, errors, and exit codes into process output. When the daemon cannot be
 * used, or LSPC_DAEMON=off asks for it, the command runs in this process with
 * the same output. Notes about a killed or unstartable daemon follow the output.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { commandHelp, parse, rootHelp } from '../lib/cli.mjs';
import { lspcHome, projectDirFor, revokeTrust, trustProjectConfig } from '../lib/config.mjs';
import { runDaemon } from '../lib/daemon.mjs';
import { LspcError, exitCodeFor } from '../lib/errors.mjs';
import { connect, endpointPath, ensureDaemon, stopDaemon } from '../lib/ipc.mjs';
import { Manager } from '../lib/manager.mjs';
import { execute } from '../lib/operations.mjs';
import { runUpdate } from '../lib/updater.mjs';

const PACKAGE_FILE = fileURLToPath(new URL('../package.json', import.meta.url));
const version = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8')).version;

function effectiveCwd(options) {
  const base = process.cwd();
  return options.cwd === undefined ? base : path.resolve(base, options.cwd);
}

function formatError(error) {
  const code = error instanceof LspcError ? error.code : 'INTERNAL';
  const lines = [`error: ${code}: ${error?.message ?? String(error)}`];
  for (const detail of error?.details ?? []) lines.push(`  ${detail}`);
  return `${lines.join('\n')}\n`;
}

function daemonError(error, home) {
  if (error instanceof LspcError && error.code === 'DAEMON_ERROR') return error;
  return new LspcError('DAEMON_ERROR', error?.message ?? String(error), {
    details: [`log: ${path.join(home, 'logs', 'daemon.log')}`],
    cause: error,
  });
}

// --- local commands --------------------------------------------------------

async function isDaemonRunning(home) {
  const connection = await connect(endpointPath({ home }));
  if (connection === null) return false;
  try {
    await connection.request('ping', undefined, { timeoutMs: 1_000 });
    return true;
  } catch {
    return false;
  } finally {
    connection.close();
  }
}

async function runTrust(options) {
  const cwd = effectiveCwd(options);
  const projectDir = projectDirFor(cwd, { explicit: options.project });
  const file = path.join(projectDir, '.lspc.json');
  if (!fs.existsSync(file)) {
    throw new LspcError('USAGE', `no .lspc.json in ${projectDir}`);
  }

  const home = lspcHome();
  if (options.revoke === true) {
    revokeTrust(file, { home });
    process.stdout.write(`trust revoked for ${file}\n`);
    return;
  }

  trustProjectConfig(file, { home });
  process.stdout.write(`trusted ${file}\n`);
  if (await isDaemonRunning(home)) {
    process.stdout.write('note: run "lspc restart" so running servers pick it up\n');
  }
}

async function runStop() {
  const home = lspcHome();
  let outcome;
  try {
    outcome = await stopDaemon({ home });
  } catch (error) {
    throw daemonError(error, home);
  }
  if (!outcome.running) {
    process.stdout.write('lspc daemon is not running\n');
    return;
  }
  if (!outcome.exited) {
    throw daemonError(
      new LspcError('DAEMON_ERROR', `lspc daemon (pid ${outcome.pid}) did not exit in time`, {
        details: [`log: ${path.join(home, 'logs', 'daemon.log')}`],
      }),
      home,
    );
  }
  process.stdout.write(`stopped lspc daemon (pid ${outcome.pid})\n`);
}

// --- forwarding ------------------------------------------------------------

function forwardedOptions(options) {
  const { cwd, project, ...rest } = options;
  return rest;
}

function writeResult(result) {
  if (typeof result?.stdout === 'string') process.stdout.write(result.stdout);
  if (typeof result?.stderr === 'string') process.stderr.write(result.stderr);
  process.exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : 0;
}

function writeNotes(notes) {
  for (const note of notes) process.stdout.write(`${note}\n`);
}

function killedDaemonNote(pid) {
  return `note: the previous lspc daemon (pid ${pid}) was killed instead of stopping; if this host ends background processes when a command finishes, keep "lspc daemon" running as a long-lived background command so language servers stay warm`;
}

function unstartedDaemonNote(reason) {
  return `note: the lspc daemon could not start (${reason}); ran without it, so language servers started from scratch`;
}

/** Runs the request in this process with a private manager, as the daemon would. */
async function runDirect(request, notes) {
  const manager = new Manager({ home: lspcHome(), clientVersion: version });
  let result;
  try {
    result = await execute(manager, request);
  } finally {
    await manager.stopAll();
  }
  writeResult(result);
  writeNotes(notes);
}

async function runForward(parsed) {
  const home = lspcHome();
  const cwd = effectiveCwd(parsed.options);
  const projectDir = projectDirFor(cwd, { explicit: parsed.options.project });
  const request = {
    command: parsed.command,
    cwd,
    projectDir,
    env: process.env,
    positionals: parsed.positionals,
    options: forwardedOptions(parsed.options),
  };

  if (process.env.LSPC_DAEMON === 'off') {
    await runDirect(request, []);
    return;
  }

  let started;
  try {
    started = await ensureDaemon({ home, version, env: process.env });
  } catch (error) {
    const failure = daemonError(error, home);
    const notes = [];
    if (Number.isInteger(failure.data?.killedPid)) {
      notes.push(killedDaemonNote(failure.data.killedPid));
    }
    notes.push(unstartedDaemonNote(failure.data?.reason ?? failure.message));
    await runDirect(request, notes);
    return;
  }

  const { connection, killedPid } = started;
  const notes = killedPid === null ? [] : [killedDaemonNote(killedPid)];
  try {
    const result = await connection.request('execute', request);
    writeResult(result);
    writeNotes(notes);
  } catch (error) {
    throw daemonError(error, home);
  } finally {
    connection.close();
  }
}

// --- main ------------------------------------------------------------------

async function main() {
  let parsed;
  try {
    parsed = parse(process.argv.slice(2));
  } catch (error) {
    if (error instanceof LspcError && error.code === 'USAGE') {
      process.stderr.write(`error: USAGE: ${error.message}\nrun "lspc help" for usage\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  if (parsed.action === 'help') {
    const text = parsed.command === null ? rootHelp() : commandHelp(parsed.command);
    process.stdout.write(`${text}\n`);
    return;
  }
  if (parsed.action === 'version') {
    process.stdout.write(`${version}\n`);
    return;
  }

  switch (parsed.command) {
    case 'daemon': {
      const outcome = await runDaemon({ version });
      if (outcome?.alreadyRunning === true) {
        process.stdout.write(`lspc daemon is already running (pid ${outcome.pid})\n`);
      }
      return;
    }
    case 'trust':
      await runTrust(parsed.options);
      return;
    case 'stop':
      await runStop();
      return;
    case 'update':
      await runUpdate({ check: parsed.options.check === true });
      return;
    default:
      await runForward(parsed);
  }
}

main().catch((error) => {
  process.stderr.write(formatError(error));
  process.exitCode = exitCodeFor(error instanceof LspcError ? error.code : 'INTERNAL');
});
