/**
 * Shared plumbing for the tests that drive the real `lspc` CLI in a child
 * process: the runner, the daemon checks, fixture copying, the temporary
 * workspace lifecycle, source-position lookup, and the devDependency/skip
 * checks. The real-language-server tests use all of it; the CLI test uses only
 * the runner, and the daemon and containment tests use the runner and the
 * daemon checks. It knows nothing about what each fixture declares or which LSP
 * features are expected.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { connect, endpointPath } from '../../lib/ipc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'lspc.mjs');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'e2e');

const LOCAL_BIN = path.join(ROOT, 'node_modules', '.bin');

/** The environment every CLI call gets: the fixture's home plus this repo's bins. */
function environment(home) {
  return {
    ...process.env,
    LSPC_HOME: home,
    LSPC_IDLE_TIMEOUT: '300',
    PATH: `${LOCAL_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
  };
}

/**
 * True when the server is absent from this repository's devDependencies bin
 * directory. A global installation does not count: these tests are about the
 * versions pinned in package.json.
 */
export function missingServer(command) {
  const extensions = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  return !extensions.some((extension) =>
    fs.existsSync(path.join(LOCAL_BIN, `${command}${extension}`)),
  );
}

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

/**
 * Creates a private LSPC_HOME and copies one fixture under `<root>/project`.
 * The caller removes it with `removeWorkspace` after stopping the daemon.
 */
export function createWorkspace(fixture) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.cpSync(path.join(FIXTURES, fixture), project, { recursive: true });
  return { root, project, env: environment(home) };
}

/** Copies a second fixture beside an existing workspace's project. */
export function addProject(workspace, fixture) {
  const project = path.join(workspace.root, fixture);
  fs.cpSync(path.join(FIXTURES, fixture), project, { recursive: true });
  return project;
}

/** Stops the workspace's daemon, then deletes its temporary tree. */
export async function removeWorkspace(workspace) {
  if (workspace === undefined) return;
  try {
    await runCli(['stop'], {
      cwd: workspace.project,
      env: workspace.env,
      timeoutMs: 20_000,
    });
  } catch {
    // A daemon that already exited needs no stop; the directory still goes.
  }
  fs.rmSync(workspace.root, { recursive: true, force: true });
}

/** Finds the 1-based line and code-point column of the first `snippet` in a project file. */
export function locate(project, relativeFile, snippet) {
  const file = path.join(project, relativeFile);
  const text = fs.readFileSync(file, 'utf8');
  const index = text.indexOf(snippet);
  if (index < 0) throw new Error(`${JSON.stringify(snippet)} is not in ${relativeFile}`);

  const before = text.slice(0, index);
  const line = before.split(/\r\n|\r|\n/).length;
  const lineStart = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
  const column = [...text.slice(lineStart, index)].length + 1;
  return { line, column, location: `${relativeFile}:${line}:${column}` };
}

/** Every `running ... pid N` line of `lspc servers --file`. */
export function instancePids(stdout) {
  const pids = [];
  for (const match of stdout.matchAll(/^\s+(?:running|exited|broken)\s+.*\bpid (\d+)\b/gm)) {
    pids.push(Number(match[1]));
  }
  return pids;
}

/** Waits until `pid` no longer exists; returns false when it outlives the 10 s deadline. */
export async function waitForProcessGone(pid) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await delay(50);
  }
}
