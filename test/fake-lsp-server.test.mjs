/**
 * Integration tests that drive the scriptable fake LSP server over real
 * child-process pipes through the Connection. They deliberately test the fake
 * server's scripted behaviors, not the client's own framing limits.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Connection, RpcClosedError, RpcTimeoutError } from '../lib/jsonrpc.mjs';
import { readTrace } from './helpers/trace.mjs';

const fakeServerPath = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

async function startServer(t, config = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lspc-'));
  const configPath = path.join(dir, 'config.json');
  const tracePath = path.join(dir, 'trace.jsonl');
  await fsp.writeFile(configPath, JSON.stringify(config), 'utf8');

  let stderr = '';
  const child = spawn(process.execPath, [fakeServerPath], {
    cwd: dir,
    env: { ...process.env, LSPC_FAKE_CONFIG: configPath, LSPC_FAKE_TRACE: tracePath },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const connection = new Connection({ input: child.stdout, output: child.stdin });

  t.after(async () => {
    connection.close('test complete');
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await fsp.rm(dir, { recursive: true, force: true });
  });

  return { connection, child, exited, stderr: () => stderr, tracePath };
}

const DEFAULT_CAPABILITIES = {
  textDocumentSync: 1,
  hoverProvider: true,
  definitionProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
};

test('answers initialize with the default capabilities and server info', async (t) => {
  const server = await startServer(t);
  const result = await server.connection.request('initialize', { capabilities: {} });
  assert.deepEqual(result.capabilities, DEFAULT_CAPABILITIES);
  assert.deepEqual(result.serverInfo, { name: 'fake-lsp', version: '0.0.0' });
});

test('returns the first configured result entry whose match fields all fit', async (t) => {
  const server = await startServer(t, {
    results: {
      'textDocument/hover': [
        {
          match: { uriEndsWith: 'b.ts', line: 0, character: 3 },
          result: { contents: 'exact match' },
        },
        { match: { uriEndsWith: 'a.ts' }, result: { contents: 'uri match' } },
        { result: { contents: 'fallback' } },
      ],
      'textDocument/definition': [],
    },
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const matched = await connection.request('textDocument/hover', {
    textDocument: { uri: 'file:///tmp/a.ts' },
    position: { line: 0, character: 3 },
  });
  assert.deepEqual(matched, { contents: 'uri match' });

  const fallback = await connection.request('textDocument/hover', {
    textDocument: { uri: 'file:///tmp/c.ts' },
    position: { line: 4, character: 1 },
  });
  assert.deepEqual(fallback, { contents: 'fallback' });

  const unmatched = await connection.request('textDocument/definition', {
    textDocument: { uri: 'file:///tmp/a.ts' },
    position: { line: 0, character: 0 },
  });
  assert.equal(unmatched, null);
});

test('exits with code 3 after writing crash to stderr when crashOn receives its method', async (t) => {
  const server = await startServer(t, { crashOn: ['textDocument/hover'] });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const pending = connection.request('textDocument/hover', {
    textDocument: { uri: 'file:///tmp/a.ts' },
    position: { line: 0, character: 0 },
  });
  const rejection = assert.rejects(pending, RpcClosedError);
  const exit = await server.exited;

  assert.equal(exit.code, 3);
  assert.match(server.stderr(), /^crash$/m);
  await rejection;
});

test('records a client timeout as $/cancelRequest when the method hangs', async (t) => {
  const server = await startServer(t, { hangOn: ['textDocument/hover'] });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const pending = connection.request(
    'textDocument/hover',
    { textDocument: { uri: 'file:///tmp/a.ts' }, position: { line: 0, character: 0 } },
    { timeoutMs: 200 },
  );
  const rejection = assert.rejects(pending, RpcTimeoutError);
  await rejection;
  // shutdown is answered only after every earlier stdin message, so its reply proves the
  // server has already recorded the cancellation that the timeout sent.
  await connection.request('shutdown', null);

  const events = readTrace(server.tracePath);
  const hover = events.find(
    (event) => event.dir === 'in' && event.message?.method === 'textDocument/hover',
  );
  const cancel = events.find(
    (event) => event.dir === 'in' && event.message?.method === '$/cancelRequest',
  );
  assert.ok(hover);
  assert.ok(cancel);
  assert.deepEqual(cancel.message.params, { id: hover.message.id });
});

test('answers pull diagnostics with a full report and then an unchanged report', async (t) => {
  const item = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message: 'pulled diagnostic',
  };
  const server = await startServer(t, {
    diagnostics: {
      pull: { items: [item], resultId: 'r1', unchangedWhenPreviousResultId: true },
    },
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const full = await connection.request('textDocument/diagnostic', {
    textDocument: { uri: 'file:///tmp/a.ts' },
  });
  assert.deepEqual(full, { kind: 'full', resultId: 'r1', items: [item] });

  const unchanged = await connection.request('textDocument/diagnostic', {
    textDocument: { uri: 'file:///tmp/a.ts' },
    previousResultId: 'r1',
  });
  assert.deepEqual(unchanged, { kind: 'unchanged', resultId: 'r1' });
});

test('pushes diagnostics with the document version after didOpen', async (t) => {
  const item = {
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
    severity: 2,
    message: 'pushed diagnostic',
  };
  const server = await startServer(t, {
    diagnostics: { pushOnOpen: [{ delayMs: 0, items: [item], includeVersion: true }] },
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });
  const pushed = new Promise((resolve) => {
    connection.onNotification('textDocument/publishDiagnostics', resolve);
  });

  connection.notify('textDocument/didOpen', {
    textDocument: { uri: 'file:///tmp/a.ts', languageId: 'typescript', version: 3, text: '' },
  });

  assert.deepEqual(await pushed, {
    uri: 'file:///tmp/a.ts',
    version: 3,
    diagnostics: [item],
  });
});

test('pushes diagnostics for open documents right after progress ends', async (t) => {
  const item = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message: 'published at progress end',
  };
  const server = await startServer(t, {
    progressOnInitialized: { token: 'fake-progress', title: 'Indexing', durationMs: 20 },
    diagnostics: { pushOnProgressEnd: [{ items: [item] }] },
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });
  const events = [];
  // The fake server starts progress only after the client answers the create request.
  connection.onRequest('window/workDoneProgress/create', () => null);
  const pushed = new Promise((resolve) => {
    connection.onNotification('$/progress', (params) => {
      if (params.value.kind === 'end') events.push('progress end');
    });
    connection.onNotification('textDocument/publishDiagnostics', (params) => {
      events.push('publish');
      resolve(params);
    });
  });

  connection.notify('textDocument/didOpen', {
    textDocument: { uri: 'file:///tmp/a.ts', languageId: 'typescript', version: 2, text: '' },
  });
  connection.notify('initialized', {});

  assert.deepEqual(await pushed, {
    uri: 'file:///tmp/a.ts',
    version: 2,
    diagnostics: [item],
  });
  assert.deepEqual(events, ['progress end', 'publish']);
});

test('sends progress begin and end after the client answers the create request', async (t) => {
  const server = await startServer(t, {
    progressOnInitialized: { token: 'fake-progress', title: 'Indexing', durationMs: 20 },
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const created = new Promise((resolve) => {
    connection.onRequest('window/workDoneProgress/create', (params) => {
      resolve(params);
      return null;
    });
  });
  const updates = [];
  const ended = new Promise((resolve) => {
    connection.onNotification('$/progress', (params) => {
      updates.push(params);
      if (params.value.kind === 'end') resolve();
    });
  });

  connection.notify('initialized', {});
  assert.deepEqual(await created, { token: 'fake-progress' });
  await ended;

  assert.deepEqual(
    updates.map((update) => update.value.kind),
    ['begin', 'end'],
  );
  assert.equal(updates[0].token, 'fake-progress');
  assert.equal(updates[0].value.title, 'Indexing');
});

test('sends one client/registerCapability request after initialized', async (t) => {
  const server = await startServer(t, {
    registerCapabilities: [
      {
        id: 'fake-diagnostic',
        method: 'textDocument/diagnostic',
        registerOptions: { identifier: 'fake' },
      },
    ],
  });
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  const registered = new Promise((resolve) => {
    connection.onRequest('client/registerCapability', (params) => {
      resolve(params);
      return null;
    });
  });

  connection.notify('initialized', {});
  assert.deepEqual(await registered, {
    registrations: [
      {
        id: 'fake-diagnostic',
        method: 'textDocument/diagnostic',
        registerOptions: { identifier: 'fake' },
      },
    ],
  });
});

test('answers shutdown with null and exits with code 0 after the exit notification', async (t) => {
  const server = await startServer(t);
  const { connection } = server;
  await connection.request('initialize', { capabilities: {} });

  assert.equal(await connection.request('shutdown', null), null);
  connection.notify('exit');
  const exit = await server.exited;
  assert.equal(exit.code, 0);
});
