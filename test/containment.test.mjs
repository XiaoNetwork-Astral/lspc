/**
 * Containment tests: lspc must still answer when the host ends the processes a
 * command started, when the daemon cannot start, and after a daemon was killed
 * instead of stopped.
 *
 * Each test gets a private LSPC_HOME. The language server is the fake server
 * from `test/helpers/fake-lsp-server.mjs`, reached through a
 * `typescript-language-server` shim placed first on PATH, so a home that cannot
 * be written (and so has no config.json) can still reach it.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { connect, daemonRecordPath, endpointPath } from '../lib/ipc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'lspc.mjs');
const FAKE_SERVER = path.join(ROOT, 'test', 'helpers', 'fake-lsp-server.mjs');
const IS_WINDOWS = process.platform === 'win32';
const KILLED_NOTE = 'was killed instead of stopping';

function runCli(args, { env, cwd, timeoutMs = 40_000 }) {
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
      reject(new Error(`lspc ${args.join(' ')} timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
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

async function endpointIsAbsent(home) {
  const connection = await connect(endpointPath({ home }));
  if (connection === null) return true;
  connection.close();
  return false;
}

function daemonPid(stdout) {
  const match = /^daemon\s+pid (\d+)/m.exec(stdout);
  assert.ok(match !== null, `no daemon pid in:\n${stdout}`);
  return Number(match[1]);
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function envWithPathFirst(env, directory) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: `${directory}${path.delimiter}${env[key] ?? ''}` };
}

/** A `typescript-language-server` command that runs the fake server. */
function writeServerShim(binDirectory) {
  fs.mkdirSync(binDirectory, { recursive: true });
  if (IS_WINDOWS) {
    fs.writeFileSync(
      path.join(binDirectory, 'typescript-language-server.cmd'),
      `@echo off\r\n"${process.execPath}" "${FAKE_SERVER}" %*\r\n`,
    );
    return;
  }
  const shim = path.join(binDirectory, 'typescript-language-server');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
}

/**
 * Creates a project with `a.ts` and `target.ts`, a fake server that answers
 * `a.ts` definitions with `target.ts:4:5`, and a private LSPC_HOME. With
 * `blockHome`, LSPC_HOME sits below a regular file so no directory can be made
 * there. Cleanup stops any daemon for that home and removes the temp tree.
 */
function createFixture(t, { blockHome = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-')));
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(project, { recursive: true });
  writeServerShim(bin);

  let home = path.join(root, 'home');
  if (blockHome) {
    fs.writeFileSync(path.join(root, 'home'), 'a regular file\n');
    home = path.join(root, 'home', 'lspc');
  } else {
    fs.mkdirSync(home, { recursive: true });
  }

  fs.writeFileSync(path.join(project, 'a.ts'), 'alpha\nbeta gamma\ndelta\n');
  const target = path.join(project, 'target.ts');
  fs.writeFileSync(target, 'x\ny\nz\nfour\n');

  const fakeConfigFile = path.join(root, 'fake.json');
  fs.writeFileSync(
    fakeConfigFile,
    JSON.stringify({
      capabilities: {
        textDocumentSync: 1,
        definitionProvider: true,
        hoverProvider: true,
        referencesProvider: true,
        documentSymbolProvider: true,
      },
      results: {
        'textDocument/definition': [
          {
            result: [
              {
                uri: pathToFileURL(target).href,
                range: {
                  start: { line: 3, character: 4 },
                  end: { line: 3, character: 8 },
                },
              },
            ],
          },
        ],
      },
    }),
  );

  const baseEnv = { ...process.env, LSPC_HOME: home, LSPC_FAKE_CONFIG: fakeConfigFile };
  delete baseEnv.LSPC_DAEMON;
  baseEnv.LSPC_IDLE_TIMEOUT = '30';
  const env = envWithPathFirst(baseEnv, bin);

  t.after(async () => {
    try {
      await runCli(['stop'], { env, cwd: project, timeoutMs: 20_000 });
    } catch {
      // The daemon may already be gone; cleanup still removes the directory.
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, home, project, env };
}

test('LSPC_DAEMON=off answers a definition in the CLI process and leaves no daemon', async (t) => {
  const fixture = createFixture(t);
  const env = { ...fixture.env, LSPC_DAEMON: 'off' };
  // A long shutdown grace makes any timer that outlives the server's exit show
  // up as a command that takes about that long.
  fs.mkdirSync(fixture.home, { recursive: true });
  fs.writeFileSync(
    path.join(fixture.home, 'config.json'),
    JSON.stringify({ servers: { typescript: { shutdownTimeout: 30_000 } } }),
  );

  const startedAt = Date.now();
  const result = await runCli(['definition', 'a.ts:1:1'], { env, cwd: fixture.project });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^target\.ts:4:5\s+four$/m);
  assert.doesNotMatch(result.stdout, /^note:/m);
  assert.ok(elapsedMs < 15_000, `direct mode took ${elapsedMs} ms`);
  assert.equal(await endpointIsAbsent(fixture.home), true);
  assert.equal(fs.existsSync(daemonRecordPath(fixture.home)), false);
});

test('a home below a regular file still answers a definition', async (t) => {
  const fixture = createFixture(t, { blockHome: true });
  const started = Date.now();

  const result = await runCli(['definition', 'a.ts:1:1'], {
    env: fixture.env,
    cwd: fixture.project,
  });
  const elapsed = Date.now() - started;

  if (IS_WINDOWS) {
    // The named pipe does not depend on LSPC_HOME, so a daemon starts and answers.
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^target\.ts:4:5\s+four$/m);
    return;
  }
  assert.match(
    result.stdout,
    /^note: the lspc daemon could not start \(.+\); ran without it, so language servers started from scratch$/m,
  );
  assert.ok(elapsed < 5_000, `the command took ${elapsed} ms`);
});

test('a run record of a dead daemon yields the killed note once', async (t) => {
  const fixture = createFixture(t);
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.mkdirSync(path.dirname(daemonRecordPath(fixture.home)), { recursive: true });
  fs.writeFileSync(
    daemonRecordPath(fixture.home),
    `${JSON.stringify({ pid: deadPid, version: '0.0.0-old', startedAt: new Date().toISOString() })}\n`,
  );

  const first = await runCli(['definition', 'a.ts:1:1'], {
    env: fixture.env,
    cwd: fixture.project,
  });

  assert.equal(first.code, 0, first.stderr);
  assert.equal(countOccurrences(first.stdout, KILLED_NOTE), 1, first.stdout);
  assert.match(
    first.stdout,
    new RegExp(`^note: the previous lspc daemon \\(pid ${deadPid}\\) ${KILLED_NOTE}`, 'm'),
  );

  const second = await runCli(['definition', 'a.ts:1:1'], {
    env: fixture.env,
    cwd: fixture.project,
  });

  assert.equal(second.code, 0, second.stderr);
  assert.equal(countOccurrences(second.stdout, KILLED_NOTE), 0, second.stdout);
});

test('stop removes the run record of the daemon it stopped', async (t) => {
  const fixture = createFixture(t);
  const started = await runCli(['servers'], { env: fixture.env, cwd: fixture.project });
  assert.equal(started.code, 0, started.stderr);
  const pid = daemonPid(started.stdout);
  const record = JSON.parse(fs.readFileSync(daemonRecordPath(fixture.home), 'utf8'));
  assert.equal(record.pid, pid);

  const stopped = await runCli(['stop'], { env: fixture.env, cwd: fixture.project });

  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(fs.existsSync(daemonRecordPath(fixture.home)), false);
});

test('lspc daemon reports a running daemon and exits with code 0', async (t) => {
  const fixture = createFixture(t);
  const started = await runCli(['servers'], { env: fixture.env, cwd: fixture.project });
  assert.equal(started.code, 0, started.stderr);
  const pid = daemonPid(started.stdout);

  const result = await runCli(['daemon'], { env: fixture.env, cwd: fixture.project });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `lspc daemon is already running (pid ${pid})\n`);
});
