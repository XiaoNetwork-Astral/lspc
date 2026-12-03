/**
 * Tests for `lib/manager.mjs`, using the scriptable fake LSP server as a
 * configured language server. Temporary homes and projects are created under
 * the OS temp directory, removed in `t.after`, and every manager is stopped.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Manager } from '../lib/manager.mjs';
import { LspClient } from '../lib/lsp-client.mjs';
import { withPathFirst } from './helpers/env.mjs';
import { readTrace } from './helpers/trace.mjs';
import { waitFor } from './helpers/wait.mjs';

const fakeServerPath = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function incoming(trace, method) {
  return trace
    .filter((event) => event.dir === 'in' && event.message?.method === method)
    .map((event) => event.message);
}

function waitForTrace(tracePath, method) {
  return waitFor(
    () => {
      const messages = incoming(readTrace(tracePath), method);
      return messages.length > 0 ? messages[messages.length - 1] : undefined;
    },
    { label: `${method} in trace` },
  );
}

/**
 * A fake server definition plus its own config and trace files. Tests can call
 * `configure` again to change the server's behaviour for the next process.
 */
function fakeServer(root, id, { config = {} } = {}) {
  const configPath = path.join(root, `${id}.fake-config.json`);
  const tracePath = path.join(root, `${id}.fake-trace.jsonl`);
  writeJson(configPath, config);
  return {
    configPath,
    tracePath,
    configure(next) {
      writeJson(configPath, next);
    },
    entry(overrides = {}) {
      const env = {
        LSPC_FAKE_CONFIG: configPath,
        LSPC_FAKE_TRACE: tracePath,
        ...(overrides.env ?? {}),
      };
      return {
        command: process.execPath,
        args: [fakeServerPath],
        extensionToLanguage: { '.fake': 'fake' },
        rootMarkers: [],
        ...overrides,
        env,
      };
    },
  };
}

/** A PATH shim so built-in commands resolve without installing anything. */
function makeCommand(binDir, name) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const file = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(file, `@echo off\r\n"${process.execPath}" "${fakeServerPath}" %*\r\n`, 'utf8');
    return file;
  }
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${fakeServerPath}" "$@"\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  fs.chmodSync(file, 0o755);
  return file;
}

function makeWorld(t, managerOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-manager-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  const manager = new Manager({ home, ...managerOptions });
  t.after(async () => {
    try {
      await manager.stopAll();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const world = {
    root,
    home,
    project,
    manager,
    env: { ...process.env },
    setServers(servers) {
      writeJson(path.join(home, 'config.json'), { servers });
    },
    fake(id, options) {
      return fakeServer(root, id, options);
    },
    write(relative, content = '') {
      const file = path.isAbsolute(relative) ? relative : path.join(project, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    },
    context(extra = {}) {
      return { cwd: project, projectDir: project, env: world.env, ...extra };
    },
  };
  return world;
}

/** Sends didOpen (which this fake crashes on) and waits for the exit event. */
async function crash(client, file) {
  const exited = once(client, 'exit');
  client.sync(file).catch(() => {});
  await exited;
}

function statusEntry(status, id) {
  return status.servers.find((server) => server.id === id);
}

test('starts a server lazily and reuses the process for a second call', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry() });
  const file = world.write('src/a.fake');

  const first = await world.manager.clientsFor(file, world.context());
  assert.equal(first.clients.length, 1);
  const second = await world.manager.clientsFor(file, world.context());
  assert.equal(second.clients.length, 1);
  assert.equal(second.clients[0], first.clients[0]);
  assert.equal(second.clients[0].pid, first.clients[0].pid);

  const status = await world.manager.status(world.context());
  assert.equal(statusEntry(status, 'alpha').instances.length, 1);
});

test('concurrent calls for one server and root share a single start', async (t) => {
  let starts = 0;
  const world = makeWorld(t, {
    startClient: async (options) => {
      starts += 1;
      return LspClient.start(options);
    },
  });
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry() });
  const file = world.write('src/a.fake');

  const [left, right] = await Promise.all([
    world.manager.clientsFor(file, world.context()),
    world.manager.clientsFor(file, world.context()),
  ]);
  assert.equal(starts, 1);
  assert.equal(left.clients[0], right.clients[0]);
});

test('two files under different root markers get two instances', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry({ rootMarkers: ['fake.root'] }) });
  world.write('a/fake.root');
  world.write('b/fake.root');
  const fileA = world.write('a/one.fake');
  const fileB = world.write('b/two.fake');

  const a = await world.manager.clientsFor(fileA, world.context());
  const b = await world.manager.clientsFor(fileB, world.context());
  assert.equal(a.clients.length, 1);
  assert.equal(b.clients.length, 1);
  assert.notEqual(a.clients[0].pid, b.clients[0].pid);
  assert.equal(path.basename(a.clients[0].root), 'a');
  assert.equal(path.basename(b.clients[0].root), 'b');

  const status = await world.manager.status(world.context());
  assert.equal(statusEntry(status, 'alpha').instances.length, 2);
});

test('a group skips a missing member and starts its explicitly configured member', async (t) => {
  const world = makeWorld(t);
  const missing = world.fake('missing');
  const alpha = world.fake('alpha');
  const beta = world.fake('beta');
  world.setServers({
    missing: missing.entry({
      command: 'lspc-definitely-missing-command',
      group: 'fake-group',
      priority: 0,
      installHint: 'install the missing member',
    }),
    alpha: alpha.entry({ group: 'fake-group', priority: 1 }),
    beta: beta.entry({ group: 'fake-group', priority: 2 }),
  });
  const file = world.write('src/a.fake');

  const result = await world.manager.clientsFor(file, world.context());
  assert.deepEqual(result.clients.map((client) => client.id).sort(), ['alpha', 'beta']);
  assert.ok(
    result.notes.some((note) => note === 'missing is not installed: install the missing member'),
  );
});

test('a missing executable reports NOT_INSTALLED with its install hint', async (t) => {
  const world = makeWorld(t);
  const missing = world.fake('missing');
  world.setServers({
    missing: missing.entry({
      command: 'lspc-definitely-missing-command',
      installHint: 'install the missing fake',
    }),
  });
  const file = world.write('src/a.fake');

  await assert.rejects(world.manager.clientsFor(file, world.context()), (error) => {
    assert.equal(error.code, 'NOT_INSTALLED');
    assert.ok(error.details.some((line) => line.includes('install the missing fake')));
    return true;
  });
});

test('a file with no matching server reports NO_SERVER with a servers hint', async (t) => {
  const world = makeWorld(t);
  world.setServers({});
  const file = world.write('src/notes.zzz');

  await assert.rejects(world.manager.clientsFor(file, world.context()), (error) => {
    assert.equal(error.code, 'NO_SERVER');
    assert.match(error.message, /\.zzz/);
    assert.ok(error.details[0].includes('lspc servers --file'));
    assert.ok(error.details[0].includes(file));
    return true;
  });
});

test('a file matched by a basename key starts its server', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('docker');
  world.setServers({
    docker: fake.entry({ extensionToLanguage: { Dockerfile: 'dockerfile' } }),
  });
  const file = world.write('Dockerfile', 'FROM scratch\n');

  const result = await world.manager.clientsFor(file, world.context());
  assert.equal(result.clients.length, 1);
  assert.equal(result.clients[0].id, 'docker');

  const status = await world.manager.status(world.context({ file }));
  assert.equal(statusEntry(status, 'docker').applies, true);
});

test('a start failure becomes BROKEN and is retried after brokenRetryMs', async (t) => {
  let clock = 1_000_000;
  let starts = 0;
  const world = makeWorld(t, {
    now: () => clock,
    startClient: async (options) => {
      starts += 1;
      return LspClient.start(options);
    },
  });
  const fake = world.fake('flaky', { config: { exitBeforeInitialize: true } });
  world.setServers({ flaky: fake.entry() });
  const file = world.write('src/a.fake');

  await assert.rejects(
    world.manager.clientsFor(file, world.context()),
    (error) => error.code === 'START_FAILED',
  );
  assert.equal(starts, 1);

  await assert.rejects(world.manager.clientsFor(file, world.context()), (error) => {
    assert.equal(error.code, 'BROKEN');
    assert.ok(error.details.some((line) => line.includes('run "lspc restart flaky"')));
    return true;
  });
  assert.equal(starts, 1);

  const brokenStatus = await world.manager.status(world.context());
  const broken = statusEntry(brokenStatus, 'flaky').instances[0];
  assert.equal(broken.state, 'broken');
  assert.ok(broken.brokenUntil > clock);

  fake.configure({});
  clock += 60_001;
  const retried = await world.manager.clientsFor(file, world.context());
  assert.equal(retried.clients.length, 1);
  assert.equal(starts, 2);
});

test('a crashing server restarts to maxRestarts, becomes BROKEN, and restart clears it', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('crashing', { config: { crashOn: ['textDocument/didOpen'] } });
  // A catalog id is used so the global layer replaces runtime fields such as
  // maxRestarts; the process behind it is still the fake server.
  world.setServers({ gopls: fake.entry({ maxRestarts: 2 }) });
  const file = world.write('src/crash.fake');

  let client = (await world.manager.clientsFor(file, world.context())).clients[0];
  for (let count = 1; count <= 2; count += 1) {
    const previous = client;
    await crash(previous, file);
    client = (await world.manager.clientsFor(file, world.context())).clients[0];
    assert.notEqual(client, previous);
    const status = await world.manager.status(world.context());
    assert.equal(statusEntry(status, 'gopls').instances[0].restarts, count);
  }

  await crash(client, file);
  await assert.rejects(world.manager.clientsFor(file, world.context()), (error) => {
    assert.equal(error.code, 'BROKEN');
    return true;
  });
  const brokenStatus = await world.manager.status(world.context());
  assert.equal(statusEntry(brokenStatus, 'gopls').instances[0].state, 'broken');

  const shutDown = await world.manager.restart('gopls');
  assert.equal(shutDown, 0);
  const recovered = await world.manager.clientsFor(file, world.context());
  assert.equal(recovered.clients[0].state, 'running');
});

test('the idle sweep stops and forgets an instance, which starts again lazily', async (t) => {
  let clock = 5_000_000;
  const world = makeWorld(t, { now: () => clock, idleServerMs: 1000 });
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry() });
  const file = world.write('src/a.fake');

  const first = await world.manager.clientsFor(file, world.context());
  assert.equal(first.clients.length, 1);
  assert.equal(world.manager.runningClients().length, 1);

  clock += 1001;
  await world.manager.sweepIdle();
  assert.equal(world.manager.runningClients().length, 0);
  const status = await world.manager.status(world.context());
  assert.equal(statusEntry(status, 'alpha').instances.length, 0);

  const again = await world.manager.clientsFor(file, world.context());
  assert.equal(again.clients.length, 1);
  assert.equal(world.manager.runningClients().length, 1);
});

test('an infinite idleServerMs keeps a server running however long it is unused', async (t) => {
  let clock = 5_000_000;
  const world = makeWorld(t, { now: () => clock, idleServerMs: Infinity });
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry() });
  const file = world.write('src/a.fake');

  const first = await world.manager.clientsFor(file, world.context());
  assert.equal(first.clients.length, 1);

  clock += 5 * 24 * 60 * 60 * 1000;
  await world.manager.sweepIdle();
  const second = await world.manager.clientsFor(file, world.context());
  assert.equal(second.clients[0], first.clients[0]);
  assert.equal(world.manager.runningClients().length, 1);
});

test('languageId for didOpen comes from the configured extension map', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('lang');
  world.setServers({
    lang: fake.entry({ extensionToLanguage: { '.fake': 'fake-language' } }),
  });
  const file = world.write('src/a.fake');

  const result = await world.manager.clientsFor(file, world.context());
  await result.clients[0].sync(file);
  const didOpen = await waitForTrace(fake.tracePath, 'textDocument/didOpen');
  assert.equal(didOpen.params.textDocument.languageId, 'fake-language');
});

test('diagnosticsEnabled follows the diagnostics configuration', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('quiet');
  // As above, a catalog id makes the global layer's diagnostics value stick.
  world.setServers({ gopls: fake.entry({ diagnostics: false }) });
  const file = world.write('src/a.fake');

  const result = await world.manager.clientsFor(file, world.context());
  assert.equal(result.clients[0].diagnosticsEnabled, false);
});

test('a running server and an unavailable one produce a client and a note', async (t) => {
  const world = makeWorld(t);
  const good = world.fake('good');
  const missing = world.fake('missing');
  world.setServers({
    good: good.entry(),
    missing: missing.entry({
      command: 'lspc-definitely-missing-command',
      installHint: 'install the missing fake',
    }),
  });
  const file = world.write('src/a.fake');

  const result = await world.manager.clientsFor(file, world.context());
  assert.equal(result.clients.length, 1);
  assert.equal(result.clients[0].id, 'good');
  assert.ok(
    result.notes.some((note) => note === 'missing is not installed: install the missing fake'),
  );
});

test('runningClients omits roots outside the requested project directory', async (t) => {
  const world = makeWorld(t);
  const fake = world.fake('alpha');
  world.setServers({ alpha: fake.entry() });
  const file = world.write('src/a.fake');
  await world.manager.clientsFor(file, world.context());

  assert.equal(world.manager.runningClients().length, 1);
  assert.equal(world.manager.runningClients({ projectDir: world.project }).length, 1);
  const outside = path.join(world.root, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  assert.equal(world.manager.runningClients({ projectDir: outside }).length, 0);
});

test('status without a file lists servers and their running instances', async (t) => {
  const world = makeWorld(t);
  const alpha = world.fake('alpha');
  const off = world.fake('off');
  world.setServers({
    alpha: alpha.entry({ installHint: 'install alpha' }),
    off: off.entry({ disabled: true }),
  });
  const file = world.write('src/a.fake');
  const started = await world.manager.clientsFor(file, world.context());

  const status = await world.manager.status(world.context());
  const entry = statusEntry(status, 'alpha');
  assert.equal(entry.name, 'alpha');
  assert.equal(entry.group, 'alpha');
  assert.equal(entry.enabled, true);
  assert.equal(entry.source, 'global');
  assert.equal(entry.executable, process.execPath);
  assert.equal(entry.installHint, 'install alpha');
  assert.ok(!('applies' in entry));
  assert.ok(status.disabled.includes('off'));
  assert.ok(Array.isArray(status.notes));

  assert.equal(entry.instances.length, 1);
  const instance = entry.instances[0];
  assert.equal(instance.state, 'running');
  assert.equal(instance.pid, started.clients[0].pid);
  assert.equal(instance.openDocuments, 0);
  assert.deepEqual(instance.progress, []);
  assert.equal(instance.restarts, 0);
  assert.ok(instance.startedAt > 0);
  assert.ok(instance.logFile.endsWith('.log'));
  assert.equal(instance.brokenUntil, null);
});

test('status with a file explains exclusion, strict roots, installs, and disabled servers', async (t) => {
  const world = makeWorld(t);
  const alpha = world.fake('alpha');
  const excluded = world.fake('excluded');
  const strict = world.fake('strict');
  const missing = world.fake('missing');
  const off = world.fake('off');
  world.setServers({
    alpha: alpha.entry({ rootMarkers: ['fake.root'] }),
    excluded: excluded.entry({
      rootMarkers: ['fake.root'],
      excludeMarkers: ['exclude.marker'],
    }),
    strict: strict.entry({ rootMarkers: ['strict.root'], strictRoot: true }),
    missing: missing.entry({ command: 'lspc-definitely-missing-command' }),
    off: off.entry({ disabled: true }),
  });
  world.write('src/fake.root');
  world.write('src/exclude.marker');
  const file = world.write('src/a.fake');

  const status = await world.manager.status(world.context({ file }));
  assert.equal(statusEntry(status, 'alpha').applies, true);
  assert.equal(statusEntry(status, 'alpha').reason, undefined);
  assert.equal(statusEntry(status, 'excluded').applies, false);
  assert.equal(statusEntry(status, 'excluded').reason, 'excluded by exclude.marker');
  assert.equal(statusEntry(status, 'strict').applies, false);
  assert.equal(statusEntry(status, 'strict').reason, 'no root marker found');
  assert.equal(statusEntry(status, 'missing').reason, 'not installed');
  assert.equal(statusEntry(status, 'off').enabled, false);
  assert.equal(statusEntry(status, 'off').reason, 'disabled');
});

test('status with a file names the group alternative that was chosen', async (t) => {
  const world = makeWorld(t);
  world.setServers({});
  const bin = path.join(world.root, 'bin');
  makeCommand(bin, 'typescript-language-server');
  makeCommand(bin, 'vtsls');
  world.env = withPathFirst(world.env, bin);
  world.write('package.json', '{}');
  const file = world.write('src/app.ts', 'const value = 1;\n');

  const status = await world.manager.status(world.context({ file }));
  assert.equal(statusEntry(status, 'typescript').applies, true);
  assert.equal(statusEntry(status, 'vtsls').applies, false);
  assert.equal(statusEntry(status, 'vtsls').reason, 'group typescript: typescript chosen');
});

test('an untrusted project .lspc.json adds a note', async (t) => {
  const world = makeWorld(t);
  world.setServers({});
  const projectOnly = world.fake('project-only');
  world.write(
    '.lspc.json',
    `${JSON.stringify({ servers: { 'project-only': projectOnly.entry() } }, null, 2)}\n`,
  );

  const status = await world.manager.status(world.context());
  assert.ok(
    status.notes.some((note) => note.includes('.lspc.json') && note.includes('is not trusted')),
  );
  assert.equal(statusEntry(status, 'project-only'), undefined);
});

test('rust-analyzer looks for Cargo.toml no higher than the project directory', async (t) => {
  const world = makeWorld(t);
  world.setServers({});
  const bin = path.join(world.root, 'bin');
  makeCommand(bin, 'rust-analyzer');
  world.env = withPathFirst(world.env, bin);
  // A workspace above the project directory must not be chosen as the root.
  world.write(
    path.join(world.root, 'Cargo.toml'),
    '[package]\nname = "outside"\nversion = "0.1.0"\n',
  );
  const file = world.write('src/main.rs', 'fn main() {}\n');

  const outside = await world.manager.status(world.context({ file }));
  assert.equal(statusEntry(outside, 'rust-analyzer').applies, false);
  assert.equal(statusEntry(outside, 'rust-analyzer').reason, 'no root marker found');

  world.write('Cargo.toml', '[package]\nname = "inside"\nversion = "0.1.0"\n');
  const inside = await world.manager.status(world.context({ file }));
  assert.equal(statusEntry(inside, 'rust-analyzer').applies, true);
});

/** Starts the built-in typescript id with the given initializationOptions and returns what the client received. */
async function initializationOptionsFor(t, initializationOptions) {
  const captured = [];
  const world = makeWorld(t, {
    startClient: async (options) => {
      captured.push(options);
      return LspClient.start(options);
    },
  });
  // The typescript id keeps its built-in prepare hook, which supplies tsserver options.
  const fake = world.fake('typescript');
  world.setServers({ typescript: fake.entry({ initializationOptions }) });
  const file = world.write('src/a.fake');
  await world.manager.clientsFor(file, world.context());
  return captured[0].initializationOptions;
}

for (const [label, value] of [
  ['null', null],
  ['a scalar', 'off'],
  ['an array', ['off']],
]) {
  test(`configured ${label} replaces a built-in object in initializationOptions`, async (t) => {
    const options = await initializationOptionsFor(t, { tsserver: value });
    assert.deepEqual(options, { tsserver: value });
  });
}

test('a configured null for a key with no built-in value is kept', async (t) => {
  const options = await initializationOptionsFor(t, { extra: null });
  assert.equal(options.extra, null);
});

test('a stat failure other than a missing path is reported as is', async (t) => {
  const world = makeWorld(t);
  world.setServers({});
  const file = world.write('src/a.fake');
  t.mock.method(fs, 'statSync', () => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });

  await assert.rejects(world.manager.clientsFor(file, world.context()), (error) => {
    assert.equal(error.code, 'EACCES');
    return true;
  });
});
