/**
 * Runs the real `lspc` CLI in a child process and inspects its daemon from
 * outside. `runCli` collects output without waiting forever, `daemonPid`
 * reads the daemon pid from `lspc servers` output, and `endpointIsAbsent`
 * reports whether nothing is listening for a home. The unit tests for the CLI,
 * the daemon, and containment use these, and so do the real-language-server
 * tests under `test/e2e/`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect, endpointPath } from '../../lib/ipc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'lspc.mjs');

/** Runs `bin/lspc.mjs` and collects its output without ever waiting forever. */
export function runCli(args, { env, cwd = ROOT, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(`lspc ${args.join(' ')} timed out after ${timeoutMs} ms\n${stdout}${stderr}`),
      );
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** The pid on the `daemon pid N` line of `lspc servers` output. */
export function daemonPid(stdout) {
  const match = /^daemon\s+pid (\d+)/m.exec(stdout);
  assert.ok(match !== null, `no daemon pid in:\n${stdout}`);
  return Number(match[1]);
}

/** True when nothing is listening on the endpoint of `home`. */
export async function endpointIsAbsent(home) {
  const connection = await connect(endpointPath({ home }));
  if (connection === null) return true;
  connection.close();
  return false;
}
