/**
 * End-to-end tests for the CLI-to-daemon channel.
 *
 * These tests spawn `bin/lspc.mjs` as a child process with a private
 * LSPC_HOME, so each one gets its own endpoint, and run real language-server
 * traffic through `test/helpers/fake-lsp-server.mjs`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { endpointPath, connect } from '../lib/ipc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'lspc.mjs');
const FAKE_SERVER = path.join(ROOT, 'test', 'helpers', 'fake-lsp-server.mjs');
const DAEMON_MODULE = pathToFileURL(path.join(ROOT, 'lib', 'daemon.mjs')).href;
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, { timeoutMs = 15_000, intervalMs = 50, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${message}`);
    await delay(intervalMs);
  }
}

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

async function daemonInfo(home, version = VERSION) {
  const connection = await connect(endpointPath({ home }));
  if (connection === null) return null;
  try {
    return await connection.request('hello', { version }, { timeoutMs: 2_000 });
  } catch {
    return null;
  } finally {
    connection.close();
  }
}

async function daemonIsGone(home) {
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

function instancePid(stdout) {
  const match = /\bpid (\d+)/.exec(stdout);
  assert.ok(match !== null, `no instance pid in:\n${stdout}`);
  return Number(match[1]);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createFixture(t, { idleSeconds = 30 } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const source = path.join(project, 'a.fake');
  fs.writeFileSync(source, 'alpha\nbeta gamma\ndelta\n');
  const target = path.join(project, 'target.fake');
  fs.writeFileSync(target, 'x\ny\nz\nfour\n');

  const fakeConfigFile = path.join(root, 'fake.json');
  const fakeConfig = {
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
    diagnostics: {
      pushOnOpen: [
        {
          items: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              severity: 1,
              code: 'FAKE1',
              message: 'fake error',
              source: 'fake',
            },
          ],
        },
      ],
    },
  };
  fs.writeFileSync(fakeConfigFile, JSON.stringify(fakeConfig));
  const traceFile = path.join(root, 'trace.jsonl');

  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      servers: {
        fake: {
          command: process.execPath,
          args: [FAKE_SERVER],
          extensionToLanguage: { '.fake': 'fake' },
          env: {
            LSPC_FAKE_CONFIG: fakeConfigFile,
            LSPC_FAKE_TRACE: traceFile,
          },
        },
      },
    }),
  );

  const env = {
    ...process.env,
    LSPC_HOME: home,
    LSPC_IDLE_TIMEOUT: String(idleSeconds),
  };

  t.after(async () => {
    try {
      await runCli(['stop'], { env, cwd: project, timeoutMs: 20_000 });
    } catch {
      // The daemon may already be gone; cleanup still removes the directory.
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, home, project, cwd: project, source, target, env };
}

function spawnDaemonWithVersion(fixture, version) {
  const script = [
    `import { runDaemon } from ${JSON.stringify(DAEMON_MODULE)};`,
    `await runDaemon({ home: ${JSON.stringify(fixture.home)}, version: ${JSON.stringify(version)} });`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fixture.project,
    env: fixture.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

test('definition auto-starts the daemon and prints the fake server location', async (t) => {
  const fixture = createFixture(t);

  const result = await runCli(['definition', 'a.fake:1:5'], fixture);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^target\.fake:4:5\s+four$/m);

  const log = fs.readFileSync(path.join(fixture.home, 'logs', 'daemon.log'), 'utf8');
  assert.match(log, /execute definition cwd=.* exit=0/);
  assert.match(log, /started pid \d+/);
});

test('a second command reuses the same daemon process', async (t) => {
  const fixture = createFixture(t);

  const firstStatus = await runCli(['servers'], fixture);
  assert.equal(firstStatus.code, 0, firstStatus.stderr);
  const firstPid = daemonPid(firstStatus.stdout);

  const definition = await runCli(['definition', 'a.fake:1:5'], fixture);
  assert.equal(definition.code, 0, definition.stderr);

  const secondStatus = await runCli(['servers'], fixture);
  assert.equal(secondStatus.code, 0, secondStatus.stderr);
  assert.equal(daemonPid(secondStatus.stdout), firstPid);

  const fileStatus = await runCli(['servers', '--file', 'a.fake'], fixture);
  assert.equal(fileStatus.code, 0, fileStatus.stderr);
  assert.match(fileStatus.stdout, /running/);
  assert.match(fileStatus.stdout, /pid \d+/);
});

test('diagnostics renders the fake server push diagnostics', async (t) => {
  const fixture = createFixture(t);

  const result = await runCli(['diagnostics', 'a.fake'], fixture);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^a\.fake$/m);
  assert.match(result.stdout, /fake error/);
  assert.match(result.stdout, /1 error, 0 warnings in 1 file/);
});

test('an unconfigured extension exits with code 2 and NO_SERVER', async (t) => {
  const fixture = createFixture(t);
  const plain = path.join(fixture.project, 'notes.txt');
  fs.writeFileSync(plain, 'nothing here\n');

  const result = await runCli(['definition', 'notes.txt:1:1'], fixture);

  assert.equal(result.code, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^error: NO_SERVER:/m);
});

test('a daemon running another version is replaced by a new process', async (t) => {
  const fixture = createFixture(t);
  const oldDaemon = spawnDaemonWithVersion(fixture, '0.0.0-old');
  await new Promise((resolve, reject) => {
    oldDaemon.once('spawn', resolve);
    oldDaemon.once('error', reject);
  });
  t.after(() => {
    if (oldDaemon.exitCode === null) oldDaemon.kill();
  });

  await waitFor(
    async () => {
      const info = await daemonInfo(fixture.home, '0.0.0-old');
      return info?.version === '0.0.0-old';
    },
    { message: 'the old daemon to answer hello' },
  );
  assert.equal(oldDaemon.pid !== undefined, true);

  const result = await runCli(['definition', 'a.fake:1:5'], fixture);
  assert.equal(result.code, 0, result.stderr);

  const replacement = await waitFor(
    async () => {
      const info = await daemonInfo(fixture.home);
      return info?.version === VERSION ? info : null;
    },
    { message: 'the replacement daemon' },
  );
  assert.notEqual(replacement.pid, oldDaemon.pid);
});

test('three concurrent first commands end up on one daemon', async (t) => {
  const fixture = createFixture(t);

  const results = await Promise.all([
    runCli(['definition', 'a.fake:1:5'], fixture),
    runCli(['definition', 'a.fake:1:5'], fixture),
    runCli(['definition', 'a.fake:1:5'], fixture),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /target\.fake:4:5/);
  }

  const status = await runCli(['servers'], fixture);
  assert.equal(status.code, 0, status.stderr);
  const pid = daemonPid(status.stdout);

  const log = fs.readFileSync(path.join(fixture.home, 'logs', 'daemon.log'), 'utf8');
  const starts = log.split('\n').filter((line) => line.includes('started pid'));
  assert.equal(starts.length, 1, log);
  assert.match(starts[0], new RegExp(`started pid ${pid}\\b`));
});

test('the daemon and its language server exit after the idle timeout', async (t) => {
  const fixture = createFixture(t, { idleSeconds: 0.5 });

  const definition = await runCli(['definition', 'a.fake:1:5'], fixture);
  assert.equal(definition.code, 0, definition.stderr);

  const status = await runCli(['servers', '--file', 'a.fake'], fixture);
  assert.equal(status.code, 0, status.stderr);
  const serverPid = instancePid(status.stdout);
  assert.equal(isProcessAlive(serverPid), true);

  await waitFor(() => daemonIsGone(fixture.home), { message: 'the idle daemon to exit' });
  await waitFor(() => !isProcessAlive(serverPid), {
    message: 'the fake language server to exit',
  });
});

test('stop reports that no daemon is running', async (t) => {
  const fixture = createFixture(t);

  const result = await runCli(['stop'], fixture);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'lspc daemon is not running\n');
});

test('stop shuts a running daemon down and reports its pid', async (t) => {
  const fixture = createFixture(t);
  const started = await runCli(['servers'], fixture);
  assert.equal(started.code, 0, started.stderr);
  const pid = daemonPid(started.stdout);

  const stopped = await runCli(['stop'], fixture);

  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(stopped.stdout, `stopped lspc daemon (pid ${pid})\n`);
  assert.equal(await daemonIsGone(fixture.home), true);

  const again = await runCli(['stop'], fixture);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, 'lspc daemon is not running\n');
});

test('trust notes that a running daemon needs a restart', async (t) => {
  const fixture = createFixture(t);
  const started = await runCli(['servers'], fixture);
  assert.equal(started.code, 0, started.stderr);

  const config = path.join(fixture.project, '.lspc.json');
  fs.writeFileSync(config, '{"servers":{}}\n');
  const result = await runCli(['trust', '--cwd', fixture.project], fixture);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    `trusted ${config}\nnote: run "lspc restart" so running servers pick it up\n`,
  );
});
