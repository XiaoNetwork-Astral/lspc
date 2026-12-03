/**
 * Tests for one running language server, driven by the scriptable fake LSP
 * server over real stdio pipes. They assert on the fake server's JSONL trace
 * wherever the wire format is the behavior under test, and they always shut
 * down every client they start.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LspClient } from '../lib/lsp-client.mjs';
import { pathToUri } from '../lib/paths.mjs';
import { readTrace } from './helpers/trace.mjs';
import { waitFor } from './helpers/wait.mjs';

const fakeServerPath = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

function incoming(trace, method) {
  return trace
    .filter((event) => event.dir === 'in' && event.message?.method === method)
    .map((event) => event.message);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Most tests need one round trip to prove the server consumed the preceding
// notifications; these canned answers make that barrier available.
function withBarrier(config = {}) {
  return {
    ...config,
    results: {
      'textDocument/hover': [{ result: null }],
      'textDocument/definition': [{ result: null }],
      ...(config.results ?? {}),
    },
  };
}

async function roundTrip(client) {
  await client.request('textDocument/hover', {
    textDocument: { uri: 'file:///lspc-barrier' },
    position: { line: 0, character: 0 },
  });
}

async function makeFixture(t, config = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lspc-'));
  const configPath = path.join(dir, 'config.json');
  const tracePath = path.join(dir, 'trace.jsonl');
  await fsp.writeFile(configPath, JSON.stringify(withBarrier(config)), 'utf8');

  const state = { client: undefined };
  const env = { ...process.env, LSPC_FAKE_CONFIG: configPath, LSPC_FAKE_TRACE: tracePath };
  const launch = { file: process.execPath, args: [fakeServerPath] };

  t.after(async () => {
    if (state.client !== undefined) {
      try {
        await state.client.shutdown();
      } catch {
        // The test already observed the failure it cared about.
      }
    }
    await fsp.rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    trace: () => readTrace(tracePath),
    file(name) {
      return path.join(dir, name);
    },
    async write(name, text) {
      await fsp.writeFile(path.join(dir, name), text, 'utf8');
      return path.join(dir, name);
    },
    async configure(nextConfig) {
      await fsp.writeFile(configPath, JSON.stringify(withBarrier(nextConfig)), 'utf8');
    },
    async start(options = {}) {
      const client = await LspClient.start({
        id: 'fake',
        root: dir,
        launch,
        env,
        clientVersion: '9.9.9',
        ...options,
      });
      state.client = client;
      return client;
    },
  };
}

const ITEM_A = {
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
  severity: 1,
  code: 'A',
  source: 'fake',
  message: 'first diagnostic',
};
const ITEM_B = {
  range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
  severity: 2,
  code: 'B',
  source: 'fake',
  message: 'second diagnostic',
};

test('sends the documented initialize params and client capabilities', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({
    initializationOptions: { sample: true },
  });
  const [initialize] = await waitFor(
    () => {
      const found = incoming(fixture.trace(), 'initialize');
      return found.length > 0 ? found : undefined;
    },
    { label: 'initialize request' },
  );

  assert.deepEqual(initialize.params.clientInfo, { name: 'lspc', version: '9.9.9' });
  assert.equal(initialize.params.processId, process.pid);
  assert.equal(initialize.params.locale, 'en');
  assert.equal(initialize.params.rootUri, pathToUri(fixture.dir));
  assert.equal(initialize.params.rootPath, fixture.dir);
  assert.deepEqual(initialize.params.workspaceFolders, [
    { uri: pathToUri(fixture.dir), name: path.basename(fixture.dir) },
  ]);
  assert.deepEqual(initialize.params.initializationOptions, { sample: true });

  const capabilities = initialize.params.capabilities;
  assert.deepEqual(capabilities.general.positionEncodings, ['utf-16']);
  assert.equal(capabilities.window.workDoneProgress, true);
  assert.deepEqual(capabilities.window.showDocument, { support: false });
  assert.equal(capabilities.workspace.configuration, true);
  assert.equal(capabilities.workspace.workspaceFolders, true);
  assert.equal(capabilities.workspace.applyEdit, false);
  assert.deepEqual(capabilities.workspace.workspaceEdit, { documentChanges: false });
  assert.deepEqual(capabilities.workspace.diagnostics, { refreshSupport: true });
  assert.equal(capabilities.workspace.symbol.dynamicRegistration, false);
  assert.equal(capabilities.workspace.symbol.symbolKind.valueSet.length, 26);
  assert.deepEqual(capabilities.textDocument.synchronization, {
    dynamicRegistration: false,
    didSave: false,
    willSave: false,
  });
  assert.deepEqual(capabilities.textDocument.definition, { linkSupport: true });
  assert.deepEqual(capabilities.textDocument.hover.contentFormat, ['markdown', 'plaintext']);
  assert.equal(capabilities.textDocument.documentSymbol.hierarchicalDocumentSymbolSupport, true);
  assert.equal(capabilities.textDocument.publishDiagnostics.versionSupport, true);
  assert.equal(capabilities.textDocument.diagnostic.dynamicRegistration, true);
  assert.equal(client.serverInfo.name, 'fake-lsp');
  assert.equal(client.supports('definition'), true);
  assert.equal(client.supports('callHierarchy'), false);
});

test('workspaceFolder overrides root for rootUri and workspaceFolders', async (t) => {
  const fixture = await makeFixture(t);
  const workspace = path.join(fixture.dir, 'workspace');
  await fsp.mkdir(workspace);
  const client = await fixture.start({ workspaceFolder: workspace });

  const [initialize] = await waitFor(
    () => {
      const found = incoming(fixture.trace(), 'initialize');
      return found.length > 0 ? found : undefined;
    },
    { label: 'initialize request' },
  );
  assert.equal(initialize.params.rootUri, pathToUri(workspace));
  assert.deepEqual(initialize.params.workspaceFolders, [
    { uri: pathToUri(workspace), name: 'workspace' },
  ]);
  assert.equal(client.root, fixture.dir);
});

test('sends initialized without didChangeConfiguration when settings are empty', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({ settings: {} });
  await waitFor(() => incoming(fixture.trace(), 'initialized').length === 1, {
    label: 'initialized notification',
  });
  // The barrier request is answered only after the server consumed every
  // message written before it, so an absent configuration notification is final.
  await roundTrip(client);
  const trace = fixture.trace();
  assert.equal(incoming(trace, 'workspace/didChangeConfiguration').length, 0);
});

test('sends didChangeConfiguration after initialized when settings are non-empty', async (t) => {
  const fixture = await makeFixture(t);
  const settings = { typescript: { preferences: { quoteStyle: 'single' } } };
  const client = await fixture.start({ settings });
  await waitFor(() => incoming(fixture.trace(), 'workspace/didChangeConfiguration').length === 1, {
    label: 'didChangeConfiguration notification',
  });
  await roundTrip(client);
  const trace = fixture.trace();
  const initialized = trace.findIndex(
    (event) => event.dir === 'in' && event.message?.method === 'initialized',
  );
  const changed = trace.findIndex(
    (event) => event.dir === 'in' && event.message?.method === 'workspace/didChangeConfiguration',
  );
  assert.ok(initialized >= 0);
  assert.ok(changed > initialized);
  assert.deepEqual(incoming(trace, 'workspace/didChangeConfiguration')[0].params, { settings });
});

test('fails startup with START_FAILED and the stderr tail when initialize times out', async (t) => {
  const fixture = await makeFixture(t, {
    initializeDelayMs: 3000,
    stderrLines: ['fake: boot failed'],
  });
  const started = Date.now();
  await assert.rejects(fixture.start({ startupTimeout: 200 }), (error) => {
    assert.equal(error.code, 'START_FAILED');
    assert.ok(error.details.some((line) => line.includes('timed out')));
    assert.ok(error.details.some((line) => line.includes('fake: boot failed')));
    return true;
  });
  assert.ok(Date.now() - started < 2000, 'the startup timeout must win over the delayed answer');
});

test('fails startup with START_FAILED when the process exits before initialize completes', async (t) => {
  const fixture = await makeFixture(t, {
    exitBeforeInitialize: true,
    stderrLines: ['fake: missing configuration'],
  });
  await assert.rejects(fixture.start({ startupTimeout: 5000 }), (error) => {
    assert.equal(error.code, 'START_FAILED');
    assert.match(error.message, /exited before initialize completed/i);
    assert.ok(error.details.some((line) => line.includes('fake: missing configuration')));
    return true;
  });
});

test('fails startup with START_FAILED for an unsupported positionEncoding', async (t) => {
  const fixture = await makeFixture(t, {
    capabilities: { positionEncoding: 'utf-32', textDocumentSync: 1 },
  });
  await assert.rejects(fixture.start(), (error) => {
    assert.equal(error.code, 'START_FAILED');
    assert.match(error.message, /positionEncoding/i);
    assert.match(error.message, /utf-32/);
    return true;
  });
});

test('opens a document at version 1 and only changes it when the text differs', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start();
  const file = await fixture.write('a.ts', 'const value = 1;\n');

  const opened = await client.sync(file);
  assert.deepEqual(opened, { uri: pathToUri(file), version: 1, text: 'const value = 1;\n' });
  await roundTrip(client);
  const open = incoming(fixture.trace(), 'textDocument/didOpen')[0];
  assert.equal(open.params.textDocument.version, 1);
  assert.equal(open.params.textDocument.languageId, 'typescript');
  assert.equal(open.params.textDocument.text, 'const value = 1;\n');

  const unchanged = await client.sync(file);
  assert.equal(unchanged.version, 1);
  await roundTrip(client);
  assert.equal(incoming(fixture.trace(), 'textDocument/didChange').length, 0);

  await fixture.write('a.ts', 'const value = 2;\n');
  const changed = await client.sync(file);
  assert.equal(changed.version, 2);
  await roundTrip(client);
  const change = incoming(fixture.trace(), 'textDocument/didChange')[0];
  assert.equal(change.params.textDocument.version, 2);
  assert.deepEqual(change.params.contentChanges, [{ text: 'const value = 2;\n' }]);
});

test('sends a whole-range change to an incremental-sync server', async (t) => {
  const fixture = await makeFixture(t, {
    capabilities: { textDocumentSync: 2, hoverProvider: true },
  });
  const client = await fixture.start();
  const file = await fixture.write('a.ts', 'first\nsecond\n');
  await client.sync(file);

  await fixture.write('a.ts', 'first\nsecond\nthird\n');
  await client.sync(file);
  await roundTrip(client);

  const change = incoming(fixture.trace(), 'textDocument/didChange')[0];
  assert.deepEqual(change.params.contentChanges, [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
      text: 'first\nsecond\nthird\n',
    },
  ]);
});

test('strips a UTF-8 BOM before sending the document', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start();
  const file = await fixture.write('bom.ts', '\uFEFFconst bom = true;\n');

  const synced = await client.sync(file);
  assert.equal(synced.text, 'const bom = true;\n');
  await roundTrip(client);
  const open = incoming(fixture.trace(), 'textDocument/didOpen')[0];
  assert.equal(open.params.textDocument.text, 'const bom = true;\n');
});

test('rejects a missing file with FILE_NOT_FOUND and an oversized one with FILE_TOO_LARGE', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({ maxDocumentBytes: 10 });
  const missing = fixture.file('missing.ts');
  await assert.rejects(client.sync(missing), (error) => error.code === 'FILE_NOT_FOUND');

  const large = await fixture.write('large.ts', 'x'.repeat(20));
  await assert.rejects(client.sync(large), (error) => {
    assert.equal(error.code, 'FILE_TOO_LARGE');
    assert.match(error.message, /limit 10/);
    return true;
  });
});

test('closes the least recently used document beyond maxOpenDocuments', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({ maxOpenDocuments: 2 });
  const a = await fixture.write('a.ts', 'a\n');
  const b = await fixture.write('b.ts', 'b\n');
  const c = await fixture.write('c.ts', 'c\n');

  await client.sync(a);
  await client.sync(b);
  await client.sync(c);
  await roundTrip(client);

  assert.equal(client.openDocumentCount, 2);
  assert.equal(client.documentText(a), undefined);
  const trace = fixture.trace();
  assert.deepEqual(
    incoming(trace, 'textDocument/didOpen').map((message) => message.params.textDocument.uri),
    [pathToUri(a), pathToUri(b), pathToUri(c)],
  );
  assert.deepEqual(
    incoming(trace, 'textDocument/didClose').map((message) => message.params.textDocument.uri),
    [pathToUri(a)],
  );
});

test('refreshOpenDocuments changes an edited file and closes a deleted one', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start();
  const edited = await fixture.write('edited.ts', 'const a = 1;\n');
  const removed = await fixture.write('removed.ts', 'const b = 2;\n');
  await client.sync(edited);
  await client.sync(removed);

  // A same-size rewrite must not produce a didChange.
  await fixture.write('edited.ts', 'const a = 1;\n');
  await client.refreshOpenDocuments();
  await roundTrip(client);
  assert.equal(incoming(fixture.trace(), 'textDocument/didChange').length, 0);

  await fixture.write('edited.ts', 'const a = 111;\n');
  await fsp.rm(removed);
  await client.refreshOpenDocuments();

  await waitFor(
    () =>
      incoming(fixture.trace(), 'textDocument/didChange').length === 1 &&
      incoming(fixture.trace(), 'textDocument/didClose').length === 1,
    { label: 'refresh didChange and didClose' },
  );
  const change = incoming(fixture.trace(), 'textDocument/didChange')[0];
  assert.equal(change.params.textDocument.uri, pathToUri(edited));
  assert.equal(change.params.textDocument.version, 2);
  assert.deepEqual(change.params.contentChanges, [{ text: 'const a = 111;\n' }]);
  assert.equal(client.documentText(edited), 'const a = 111;\n');
  assert.equal(incoming(fixture.trace(), 'textDocument/didClose').length, 1);
  assert.equal(
    incoming(fixture.trace(), 'textDocument/didClose')[0].params.textDocument.uri,
    pathToUri(removed),
  );
  assert.equal(client.openDocumentCount, 1);
});

test('a refresh whose document is evicted while it waits sends no didChange for it', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({ maxOpenDocuments: 1 });
  const a = await fixture.write('a.ts', 'a\n');
  const b = await fixture.write('b.ts', 'b\n');
  await client.sync(a);
  await fixture.write('a.ts', 'a changed on disk\n');

  // The refresh of a waits in its stat call. Opening b there evicts a, so the
  // refresh finds its document already closed when the new text arrives.
  const realStat = fsp.stat;
  let opened = false;
  fsp.stat = async (target, ...rest) => {
    if (!opened && path.resolve(String(target)) === path.resolve(a)) {
      opened = true;
      await client.sync(b);
    }
    return realStat(target, ...rest);
  };
  try {
    await client.refreshOpenDocuments();
  } finally {
    fsp.stat = realStat;
  }
  await roundTrip(client);

  const trace = fixture.trace();
  assert.equal(opened, true);
  assert.deepEqual(
    incoming(trace, 'textDocument/didClose').map((message) => message.params.textDocument.uri),
    [pathToUri(a)],
  );
  assert.deepEqual(incoming(trace, 'textDocument/didChange'), []);
  assert.equal(client.openDocumentCount, 1);
  assert.equal(client.documentText(b), 'b\n');
});

test('notifies didChangeWatchedFiles for open, change, and deletion when watchers are registered', async (t) => {
  const fixture = await makeFixture(t, {
    registerCapabilities: [
      {
        id: 'watchers',
        method: 'workspace/didChangeWatchedFiles',
        registerOptions: { watchers: [{ globPattern: '**/*.ts' }] },
      },
    ],
  });
  const client = await fixture.start();
  await waitFor(() => fixture.trace().some((event) => event.dir === 'reply'), {
    label: 'watcher registration reply',
  });

  const file = await fixture.write('watched.ts', 'const a = 1;\n');
  await client.sync(file);
  await waitFor(() => incoming(fixture.trace(), 'workspace/didChangeWatchedFiles').length === 1, {
    label: 'watched-file Created',
  });

  await fixture.write('watched.ts', 'const a = 22;\n');
  await client.sync(file);
  await waitFor(() => incoming(fixture.trace(), 'workspace/didChangeWatchedFiles').length === 2, {
    label: 'watched-file Changed',
  });

  await fsp.rm(file);
  await client.refreshOpenDocuments();
  const notifications = await waitFor(
    () => {
      const found = incoming(fixture.trace(), 'workspace/didChangeWatchedFiles');
      return found.length === 3 ? found : undefined;
    },
    { label: 'watched-file Deleted' },
  );
  assert.deepEqual(notifications[0].params.changes, [{ uri: pathToUri(file), type: 1 }]);
  assert.deepEqual(notifications[1].params.changes, [{ uri: pathToUri(file), type: 2 }]);
  assert.deepEqual(notifications[2].params.changes, [{ uri: pathToUri(file), type: 3 }]);
});

test('answers workspace/configuration from settings by dotted section', async (t) => {
  const settings = {
    typescript: { preferences: { strict: true }, name: 'ts' },
    python: { venv: '.venv' },
  };
  const fixture = await makeFixture(t, {
    serverRequests: [
      {
        after: 'initialized',
        method: 'workspace/configuration',
        params: {
          items: [
            { section: 'typescript' },
            { section: 'missing' },
            { section: 'typescript.preferences' },
            {},
          ],
        },
      },
    ],
  });
  await fixture.start({ settings });

  const reply = await waitFor(
    () => fixture.trace().find((event) => event.dir === 'reply' && Array.isArray(event.result)),
    { label: 'workspace/configuration reply' },
  );
  assert.deepEqual(reply.result, [settings.typescript, null, { strict: true }, settings]);
});

test('a textDocument/diagnostic registration enables pull diagnostics', async (t) => {
  const fixture = await makeFixture(t, {
    registerCapabilities: [
      {
        id: 'dynamic-diagnostic',
        method: 'textDocument/diagnostic',
        registerOptions: { identifier: 'fake', interFileDependencies: false },
      },
    ],
    diagnostics: { pull: { items: [ITEM_A], resultId: 'r1' } },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  await waitFor(() => client.supports('diagnosticPull'), { label: 'dynamic pull support' });
  assert.deepEqual(client.capabilities.diagnosticProvider, {
    identifier: 'fake',
    interFileDependencies: false,
  });

  const file = await fixture.write('a.ts', 'const a = 1;\n');
  const result = await client.diagnostics(file);
  assert.equal(result.stale, false);
  assert.deepEqual(result.items, [ITEM_A]);
  const pull = incoming(fixture.trace(), 'textDocument/diagnostic')[0];
  assert.equal(pull.params.identifier, 'fake');
});

test('unregistering the diagnostic capability removes pull support', async (t) => {
  const fixture = await makeFixture(t, {
    registerCapabilities: [
      { id: 'dynamic-diagnostic', method: 'textDocument/diagnostic', registerOptions: {} },
    ],
    unregisterCapabilities: [{ id: 'dynamic-diagnostic', method: 'textDocument/diagnostic' }],
  });
  const client = await fixture.start();
  await waitFor(() => fixture.trace().filter((event) => event.dir === 'reply').length >= 2, {
    label: 'register and unregister replies',
  });
  await waitFor(() => client.supports('diagnosticPull') === false, {
    label: 'pull support removal',
  });
  // Both registrations were answered: the server only sends the unregister
  // after the registration reply, so two replies prove the ordering.
  const trace = fixture.trace();
  assert.equal(trace.filter((event) => event.dir === 'reply').length, 2);
  assert.equal(client.capabilities.diagnosticProvider, undefined);
});

test('refuses workspace/applyEdit and reports the read-only client reason', async (t) => {
  const fixture = await makeFixture(t, {
    serverRequests: [
      {
        after: 'initialized',
        method: 'workspace/applyEdit',
        params: { edit: { changes: {} } },
      },
    ],
  });
  await fixture.start();
  const reply = await waitFor(
    () => fixture.trace().find((event) => event.dir === 'reply' && event.result?.applied === false),
    { label: 'applyEdit reply' },
  );
  assert.deepEqual(reply.result, {
    applied: false,
    failureReason: 'lspc is a read-only client',
  });
});

test('answers an unknown server request with JSON-RPC -32601', async (t) => {
  const fixture = await makeFixture(t, {
    serverRequests: [{ after: 'initialized', method: 'custom/unknown', params: { value: 1 } }],
  });
  await fixture.start();
  const reply = await waitFor(
    () => fixture.trace().find((event) => event.dir === 'reply' && event.error?.code === -32601),
    { label: 'unknown request reply' },
  );
  assert.equal(reply.error.code, -32601);
});

test('waits for a fresh push diagnostic after a change', async (t) => {
  const fixture = await makeFixture(t, {
    diagnostics: { pushOnChange: [{ delayMs: 40, items: [ITEM_A] }] },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await client.sync(file);
  await fixture.write('a.ts', 'const a = 2;\n');

  const result = await client.diagnostics(file, { timeoutMs: 3000 });
  assert.equal(result.stale, false);
  assert.equal(result.version, 2);
  assert.deepEqual(result.items, [ITEM_A]);
});

test('ignores a push that arrived before the sync', async (t) => {
  const fixture = await makeFixture(t);
  const file = path.join(fixture.dir, 'a.ts');
  await fixture.configure({
    diagnostics: {
      pushOnInitialized: [{ uri: pathToUri(file), items: [ITEM_A], version: 1 }],
    },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  await roundTrip(client);
  await fsp.writeFile(file, 'const a = 2;\n', 'utf8');

  const result = await client.diagnostics(file, { timeoutMs: 120 });
  assert.equal(result.stale, true);
  assert.equal(result.version, 1);
  // The old push is still returned as cached data, but it never counted as
  // fresh for this sync.
  assert.deepEqual(result.items, [ITEM_A]);
});

test('waits through two quick pushes and settles on the last one', async (t) => {
  const fixture = await makeFixture(t, {
    diagnostics: {
      pushOnChange: [
        { delayMs: 0, items: [ITEM_A] },
        { delayMs: 35, items: [ITEM_B] },
      ],
    },
  });
  // The settle window is far wider than the gap between pushes so a loaded
  // machine cannot deliver the second push after the window closed.
  const client = await fixture.start({ diagnosticsSettleMs: 400 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await client.sync(file);
  await fixture.write('a.ts', 'const a = 2;\n');

  const result = await client.diagnostics(file, { timeoutMs: 3000 });
  assert.equal(result.stale, false);
  assert.deepEqual(result.items, [ITEM_B]);
});

test('returns cached diagnostics with stale true when no fresh result arrives', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start();
  const file = await fixture.write('a.ts', 'const a = 1;\n');

  const result = await client.diagnostics(file, { timeoutMs: 100 });
  assert.equal(result.stale, true);
  assert.deepEqual(result.items, []);
  assert.equal(result.version, 1);
});

test('reuses cached pull items for an unchanged report', async (t) => {
  const fixture = await makeFixture(t, {
    capabilities: { textDocumentSync: 1, diagnosticProvider: {} },
    diagnostics: {
      pull: { items: [ITEM_A], resultId: 'r1', unchangedWhenPreviousResultId: true },
    },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');

  const first = await client.diagnostics(file);
  assert.equal(first.stale, false);
  assert.deepEqual(first.items, [ITEM_A]);

  const second = await client.diagnostics(file);
  assert.equal(second.stale, false);
  assert.deepEqual(second.items, [ITEM_A]);

  await roundTrip(client);
  const pulls = incoming(fixture.trace(), 'textDocument/diagnostic');
  assert.equal(pulls.length, 2);
  assert.equal(pulls[0].params.previousResultId, undefined);
  assert.equal(pulls[1].params.previousResultId, 'r1');
});

test('merges and deduplicates push and pull diagnostics', async (t) => {
  const fixture = await makeFixture(t, {
    capabilities: { textDocumentSync: 1, diagnosticProvider: {} },
    diagnostics: {
      pushOnOpen: [{ items: [ITEM_A] }],
      pull: { items: [ITEM_A, ITEM_B], resultId: 'r1' },
    },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');

  const result = await client.diagnostics(file);
  assert.equal(result.stale, false);
  assert.deepEqual(result.items, [ITEM_A, ITEM_B]);
});

test('isBusy and waitUntilReady follow work-done progress begin and end', async (t) => {
  const fixture = await makeFixture(t, {
    // Long enough that polling cannot miss the busy window on a loaded machine.
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 1000 },
  });
  const client = await fixture.start();
  await waitFor(() => client.isBusy(), { label: 'progress begin' });
  assert.deepEqual(client.progressTitles(), ['Indexing']);

  const ready = await client.waitUntilReady({ timeoutMs: 3000 });
  assert.deepEqual(ready, { ready: true, titles: [] });
  assert.equal(client.isBusy(), false);
});

test('waitUntilReady times out while progress is still active', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 3000 },
  });
  const client = await fixture.start();
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const ready = await client.waitUntilReady({ timeoutMs: 80 });
  assert.deepEqual(ready, { ready: false, titles: ['Indexing'] });
  assert.equal(client.isBusy(), true);
});

test('without busyDeadline, progress does not extend a wait that gets no report', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 3000 },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const started = Date.now();
  const result = await client.diagnostics(file, { timeoutMs: 100 });
  const elapsed = Date.now() - started;
  assert.equal(result.stale, true);
  assert.equal(result.busy, false);
  assert.deepEqual(result.titles, []);
  assert.ok(elapsed < 1000, `the wait took ${elapsed} ms`);
});

test('a push that arrives while progress is active ends the busy wait as fresh', async (t) => {
  // The push comes 400 ms after the sync, well after the 100 ms first pass and
  // well before the 3 s progress ends.
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 3000 },
    diagnostics: { pushOnOpen: [{ items: [ITEM_A], delayMs: 400 }] },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const result = await client.diagnostics(file, {
    timeoutMs: 100,
    busyDeadline: Date.now() + 10_000,
  });
  assert.equal(result.stale, false);
  assert.equal(result.busy, false);
  assert.deepEqual(result.items, [ITEM_A]);
  assert.equal(result.version, 1);
});

test('a report published when progress ends is fresh after the first pass timed out', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 600 },
    diagnostics: { pushOnProgressEnd: [{ items: [ITEM_A] }] },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  // Open the document before the progress ends, so the report reaches it.
  await client.sync(file);
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const result = await client.diagnostics(file, {
    timeoutMs: 100,
    busyDeadline: Date.now() + 10_000,
  });
  assert.equal(result.stale, false);
  assert.equal(result.busy, false);
  assert.deepEqual(result.items, [ITEM_A]);
});

test('a busy wait ends at busyDeadline and reports the active progress titles', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 3000 },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const started = Date.now();
  const result = await client.diagnostics(file, {
    timeoutMs: 100,
    busyDeadline: Date.now() + 400,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.stale, true);
  assert.equal(result.busy, true);
  assert.deepEqual(result.titles, ['Indexing']);
  assert.ok(elapsed >= 350 && elapsed < 2000, `the busy wait took ${elapsed} ms`);
});

test('with busyDeadline already past, the call takes no longer than the first pass', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 3000 },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const started = Date.now();
  const result = await client.diagnostics(file, { timeoutMs: 100, busyDeadline: Date.now() - 1 });
  const elapsed = Date.now() - started;
  assert.equal(result.stale, true);
  assert.equal(result.busy, true);
  assert.deepEqual(result.titles, ['Indexing']);
  assert.ok(elapsed < 1000, `the call took ${elapsed} ms`);
});

test('a server that exits during the busy wait ends the wait as stale and not busy', async (t) => {
  const fixture = await makeFixture(t, {
    progressOnInitialized: { token: 'indexing', title: 'Indexing', durationMs: 60_000 },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');
  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  // The 100 ms first pass is over by the time shutdown starts, so the exit
  // arrives during the busy wait rather than during the first pass.
  const shutdown = new Promise((resolve) => setTimeout(resolve, 400)).then(() => client.shutdown());
  const started = Date.now();
  const result = await client.diagnostics(file, {
    timeoutMs: 100,
    busyDeadline: Date.now() + 10_000,
  });
  const elapsed = Date.now() - started;
  await shutdown;
  assert.equal(result.stale, true);
  assert.equal(result.busy, false);
  assert.ok(elapsed < 3000, `the wait took ${elapsed} ms after the exit`);
});

test('a pull that the server wraps in progress ends the wait instead of repeating', async (t) => {
  const fixture = await makeFixture(t, {
    capabilities: { textDocumentSync: 1, diagnosticProvider: {} },
    diagnostics: { pull: { items: [ITEM_A], resultId: 'r1', progressTitle: 'Checking' } },
  });
  const client = await fixture.start({ diagnosticsSettleMs: 20 });
  const file = await fixture.write('a.ts', 'const a = 1;\n');

  const started = Date.now();
  const result = await client.diagnostics(file, {
    timeoutMs: 1000,
    busyDeadline: Date.now() + 10_000,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.stale, false);
  assert.equal(result.busy, false);
  assert.deepEqual(result.items, [ITEM_A]);
  assert.ok(elapsed < 3000, `the wait took ${elapsed} ms`);
  // The first pull, and at most the one re-issued when its progress ended.
  assert.ok(incoming(fixture.trace(), 'textDocument/diagnostic').length <= 2);
});

test('maps a request timeout to REQUEST_TIMEOUT and stays usable afterwards', async (t) => {
  const fixture = await makeFixture(t, { hangOn: ['textDocument/hover'] });
  const client = await fixture.start();
  const params = {
    textDocument: { uri: 'file:///lspc-timeout' },
    position: { line: 0, character: 0 },
  };

  await assert.rejects(
    client.request('textDocument/hover', params, { timeoutMs: 100 }),
    (error) => {
      assert.equal(error.code, 'REQUEST_TIMEOUT');
      assert.match(error.message, /textDocument\/hover/);
      return true;
    },
  );

  assert.equal(await client.request('textDocument/definition', params), null);
  const trace = fixture.trace();
  const hover = incoming(trace, 'textDocument/hover')[0];
  const cancel = incoming(trace, '$/cancelRequest')[0];
  assert.ok(hover);
  assert.ok(cancel);
  assert.deepEqual(cancel.params, { id: hover.id });
  assert.equal(client.state, 'running');
});

test('reports SERVER_EXITED and emits exit when the server crashes on a request', async (t) => {
  const fixture = await makeFixture(t, { crashOn: ['textDocument/hover'] });
  const client = await fixture.start();
  const exitEvent = once(client, 'exit');

  const pending = client.request('textDocument/hover', {
    textDocument: { uri: 'file:///lspc-crash' },
    position: { line: 0, character: 0 },
  });
  const rejection = assert.rejects(pending, (error) => {
    assert.equal(error.code, 'SERVER_EXITED');
    assert.ok(error.details.some((line) => line.includes('crash')));
    return true;
  });
  const [exit] = await exitEvent;
  await rejection;

  assert.equal(exit.code, 3);
  assert.equal(client.state, 'exited');
  assert.equal(client.exitInfo.code, 3);
});

test('shutdown sends shutdown then exit and leaves no process behind', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start();
  const pid = client.pid;

  await client.shutdown();
  await client.shutdown();

  assert.equal(client.state, 'stopped');
  assert.equal(client.exitInfo.code, 0);
  assert.equal(client.exitInfo.reason, 'shutdown');
  assert.equal(isAlive(pid), false);

  const trace = fixture.trace();
  const shutdown = trace.findIndex(
    (event) => event.dir === 'in' && event.message?.method === 'shutdown',
  );
  const exit = trace.findIndex((event) => event.dir === 'in' && event.message?.method === 'exit');
  assert.ok(shutdown >= 0);
  assert.ok(exit > shutdown);
});

test('shutdown falls back to killing a server that ignores shutdown and exit', async (t) => {
  const fixture = await makeFixture(t, { hangOn: ['shutdown', 'exit'] });
  const client = await fixture.start({ shutdownTimeout: 250 });
  const pid = client.pid;

  const started = Date.now();
  await client.shutdown();
  const elapsed = Date.now() - started;

  assert.ok(elapsed >= 200, `shutdown waited only ${elapsed} ms`);
  assert.ok(elapsed < 250 + 2500, `shutdown took ${elapsed} ms`);
  assert.equal(client.state, 'stopped');
  assert.equal(isAlive(pid), false);
  assert.ok(incoming(fixture.trace(), 'shutdown').length >= 1);
});

test('logs stderr and window/logMessage lines to the instance log file', async (t) => {
  const fixture = await makeFixture(t, {
    stderrLines: ['fake stderr line'],
    logMessages: ['fake log message'],
  });
  const logFile = path.join(fixture.dir, 'fake.log');
  const client = await fixture.start({ logFile });

  const content = await waitFor(
    async () => {
      try {
        const text = await fsp.readFile(logFile, 'utf8');
        return text.includes('fake stderr line') && text.includes('fake log message')
          ? text
          : undefined;
      } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    { label: 'log file contents' },
  );

  assert.match(content, /^\S+ \[stderr\] fake stderr line$/m);
  assert.match(content, /^\S+ \[log\] fake log message$/m);
  assert.ok(client.stderrTail(5).includes('fake stderr line'));
});

test('didOpen uses the languageId callback when one is given', async (t) => {
  const fixture = await makeFixture(t);
  const client = await fixture.start({
    languageId: (file) => (file.endsWith('.tpl') ? 'html' : undefined),
  });
  const template = await fixture.write('page.tpl', '<p></p>\n');
  const script = await fixture.write('main.ts', 'const a = 1;\n');
  await client.sync(template);
  await client.sync(script);
  await roundTrip(client);

  const opened = incoming(fixture.trace(), 'textDocument/didOpen').map(
    (message) => message.params.textDocument.languageId,
  );
  // The callback wins; when it has no answer the built-in table still applies.
  assert.deepEqual(opened, ['html', 'typescript']);
});
