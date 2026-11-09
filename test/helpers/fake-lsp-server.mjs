/**
 * Scriptable fake LSP server over stdio for LSPS tests.
 *
 * This module owns a standalone server process: Content-Length framing, canned
 * results, scripted diagnostics/progress/server-to-client requests, and an
 * optional JSONL trace of what it received. It deliberately imports nothing
 * from `lib/` so tests can use it to check the client's framing independently;
 * it is also not a general language server and implements only the behaviors
 * named in its config file.
 *
 * The config keys from `.claude/temp/brief/j1-jsonrpc.md` still apply. These
 * optional keys were added for the LSP-client tests:
 * - `exitBeforeInitialize`: exit with code 7 when `initialize` arrives,
 *   without answering it (startup-failure tests).
 * - `diagnostics.pushOnInitialized`: array of `{ uri, items, version = 1,
 *   includeVersion = true, delayMs = 0 }`, published after `initialized`
 *   (push diagnostics that exist before the first document sync).
 * - `unregisterCapabilities`: array of `{ id, method }`, sent as one
 *   `client/unregisterCapability` request after the registration request is
 *   answered, so the client records the registration first.
 */

import fs from 'node:fs';

const DEFAULT_CAPABILITIES = {
  textDocumentSync: 1,
  hoverProvider: true,
  definitionProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
};

const configPath = process.env.LSPS_FAKE_CONFIG;
const tracePath = process.env.LSPS_FAKE_TRACE;

let config = {};
if (configPath !== undefined) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    fs.writeSync(2, `fake-lsp: cannot read config ${configPath}: ${error.message}\n`);
    process.exit(2);
  }
}
if (config === null || typeof config !== 'object' || Array.isArray(config)) config = {};

const capabilities = config.capabilities ?? DEFAULT_CAPABILITIES;
const serverInfo = config.serverInfo ?? { name: 'fake-lsp', version: '0.0.0' };
const results = config.results ?? {};
const errors = config.errors ?? {};
const hangOn = new Set(Array.isArray(config.hangOn) ? config.hangOn : []);
const crashOn = new Set(Array.isArray(config.crashOn) ? config.crashOn : []);
const delays = config.delayMs ?? {};
const diagnostics = config.diagnostics ?? {};
const progressConfig = config.progressOnInitialized;
const serverRequestSpecs = Array.isArray(config.serverRequests) ? config.serverRequests : [];
const registerCapabilities = Array.isArray(config.registerCapabilities)
  ? config.registerCapabilities
  : undefined;
const logMessages = Array.isArray(config.logMessages) ? config.logMessages : [];
const initializeDelayMs = config.initializeDelayMs ?? 0;

const openDocuments = new Map();
const pendingServerRequests = new Map();
let nextServerId = 1;
let shutdownReceived = false;
let initializedSeen = false;
let buffer = Buffer.alloc(0);

for (const line of Array.isArray(config.stderrLines) ? config.stderrLines : []) {
  fs.writeSync(2, `${line}\n`);
}

function trace(event) {
  if (tracePath === undefined) return;
  try {
    fs.appendFileSync(tracePath, `${JSON.stringify(event)}\n`);
  } catch {
    // Tracing is a test convenience; a write failure must not break protocol behavior.
  }
}

function encode(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

function send(message, callback) {
  if (callback === undefined) {
    process.stdout.write(encode(message));
    return;
  }
  process.stdout.write(encode(message), callback);
}

function sendNotification(method, params) {
  send({ method, params });
}

function sendServerRequest(method, params, onReply) {
  const id = nextServerId++;
  pendingServerRequests.set(id, onReply);
  send({ id, method, params });
  return id;
}

function methodDelay(method) {
  const value = delays[method];
  return typeof value === 'number' ? value : 0;
}

function respond(id, method, payload) {
  const delay = methodDelay(method);
  if (delay > 0) {
    setTimeout(() => send({ id, ...payload }), delay);
    return;
  }
  send({ id, ...payload });
}

function matches(entryMatch, params) {
  if (entryMatch === undefined) return true;
  if (entryMatch.uriEndsWith !== undefined) {
    const uri = params?.textDocument?.uri;
    if (typeof uri !== 'string' || !uri.endsWith(entryMatch.uriEndsWith)) return false;
  }
  if (entryMatch.line !== undefined && params?.position?.line !== entryMatch.line) return false;
  if (entryMatch.character !== undefined && params?.position?.character !== entryMatch.character) {
    return false;
  }
  if (entryMatch.query !== undefined && params?.query !== entryMatch.query) return false;
  return true;
}

function resultFor(method, params) {
  const entries = results[method];
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (matches(entry?.match, params)) return entry.result ?? null;
  }
  return null;
}

function publishAfter(uri, pushes) {
  const version = openDocuments.get(uri);
  for (const push of Array.isArray(pushes) ? pushes : []) {
    const sendPush = () => {
      const params = { uri, diagnostics: push.items ?? [] };
      if (push.includeVersion !== false) params.version = version;
      sendNotification('textDocument/publishDiagnostics', params);
    };
    const delay = push.delayMs ?? 0;
    if (delay > 0) setTimeout(sendPush, delay);
    else sendPush();
  }
}

function requestAt(point) {
  for (const spec of serverRequestSpecs) {
    if (spec?.after !== point) continue;
    sendServerRequest(spec.method, spec.params);
  }
}

function startProgress() {
  const token = progressConfig.token ?? 'fake-progress';
  const title = progressConfig.title ?? 'Indexing';
  const durationMs = progressConfig.durationMs ?? 100;
  sendServerRequest('window/workDoneProgress/create', { token }, (message) => {
    if (message.error !== undefined) return;
    sendNotification('$/progress', { token, value: { kind: 'begin', title } });
    setTimeout(() => {
      sendNotification('$/progress', { token, value: { kind: 'end' } });
    }, durationMs);
  });
}

function sendUnregistrations() {
  const specs = Array.isArray(config.unregisterCapabilities) ? config.unregisterCapabilities : [];
  if (specs.length === 0) return;
  const unregisterations = specs.map((registration, index) => ({
    id: registration?.id ?? `registration-${index}`,
    method: registration?.method ?? 'textDocument/diagnostic',
  }));
  sendServerRequest('client/unregisterCapability', { unregisterations });
}

function sendRegistrations() {
  if (registerCapabilities === undefined || registerCapabilities.length === 0) return;
  const registrations = registerCapabilities.map((registration, index) => ({
    id: registration?.id ?? `registration-${index}`,
    method: registration?.method ?? 'textDocument/diagnostic',
    registerOptions: registration?.registerOptions ?? {},
  }));
  // Unregister only after the client answered the registration, so a test can
  // never observe the removal overtaking the addition.
  sendServerRequest('client/registerCapability', { registrations }, sendUnregistrations);
}

function publishInitialDiagnostics() {
  const pushes = Array.isArray(diagnostics.pushOnInitialized) ? diagnostics.pushOnInitialized : [];
  for (const push of pushes) {
    if (typeof push?.uri !== 'string') continue;
    const sendPush = () => {
      const params = { uri: push.uri, diagnostics: push.items ?? [] };
      if (push.includeVersion !== false) params.version = push.version ?? 1;
      sendNotification('textDocument/publishDiagnostics', params);
    };
    const delay = push.delayMs ?? 0;
    if (delay > 0) setTimeout(sendPush, delay);
    else sendPush();
  }
}

function pullDiagnostics(message) {
  const pull = diagnostics.pull;
  if (pull === undefined) return false;
  const resultId = pull.resultId ?? 'r1';
  const unchanged =
    pull.unchangedWhenPreviousResultId === true && message.params?.previousResultId === resultId;
  const result = unchanged
    ? { kind: 'unchanged', resultId }
    : { kind: 'full', resultId, items: Array.isArray(pull.items) ? pull.items : [] };
  const delay = pull.delayMs ?? 0;
  if (delay > 0) setTimeout(() => respond(message.id, message.method, { result }), delay);
  else respond(message.id, message.method, { result });
  return true;
}

function answerInitialize(message) {
  const payload = { result: { capabilities, serverInfo } };
  const reply = () => {
    if (config.exitAfterInitialize === true) {
      const frame = encode({ id: message.id, ...payload });
      const garbage =
        config.garbageAfterInitialize === true
          ? Buffer.from('Content-Length: not-a-number\r\n\r\n{}', 'ascii')
          : Buffer.alloc(0);
      process.stdout.write(Buffer.concat([frame, garbage]), () => process.exit(0));
      return;
    }
    send({ id: message.id, ...payload });
    if (config.garbageAfterInitialize === true) {
      process.stdout.write(Buffer.from('Content-Length: not-a-number\r\n\r\n{}', 'ascii'));
    }
  };
  if (initializeDelayMs > 0) setTimeout(reply, initializeDelayMs);
  else reply();
}

function handleMessage(message) {
  trace({ dir: 'in', message });
  if (message === null || typeof message !== 'object') return;

  if (typeof message.method !== 'string') {
    const pending = pendingServerRequests.get(message.id);
    if (pending !== undefined || pendingServerRequests.has(message.id)) {
      pendingServerRequests.delete(message.id);
      trace({
        dir: 'reply',
        id: message.id,
        ...(message.error !== undefined
          ? { error: message.error }
          : { result: message.result ?? null }),
      });
      if (typeof pending === 'function') pending(message);
    }
    return;
  }

  const method = message.method;
  if (crashOn.has(method)) {
    fs.writeSync(2, 'crash\n');
    process.exit(3);
  }
  if (hangOn.has(method)) return;

  if (method === 'initialize') {
    if (config.exitBeforeInitialize === true) process.exit(7);
    answerInitialize(message);
    return;
  }
  if (method === 'shutdown') {
    shutdownReceived = true;
    respond(message.id, method, { result: null });
    return;
  }
  if (method === 'exit') {
    process.exit(shutdownReceived ? 0 : 1);
  }
  if (method === 'initialized') {
    if (initializedSeen) return;
    initializedSeen = true;
    if (progressConfig !== undefined) startProgress();
    sendRegistrations();
    for (const text of logMessages) {
      sendNotification('window/logMessage', { type: 3, message: String(text) });
    }
    publishInitialDiagnostics();
    requestAt('initialized');
    return;
  }
  if (method === 'textDocument/didOpen') {
    const document = message.params?.textDocument;
    if (document !== undefined) {
      openDocuments.set(document.uri, document.version ?? 1);
      publishAfter(document.uri, diagnostics.pushOnOpen);
      requestAt('didOpen');
    }
    return;
  }
  if (method === 'textDocument/didChange') {
    const document = message.params?.textDocument;
    if (document !== undefined) {
      const previous = openDocuments.get(document.uri);
      const version = document.version ?? (previous === undefined ? 1 : previous + 1);
      openDocuments.set(document.uri, version);
      publishAfter(document.uri, diagnostics.pushOnChange);
    }
    return;
  }
  if (method === 'textDocument/didClose') {
    const document = message.params?.textDocument;
    if (document !== undefined) openDocuments.delete(document.uri);
    return;
  }

  if (errors[method] !== undefined) {
    const error = errors[method];
    respond(message.id, method, {
      error: { code: error.code ?? -32603, message: error.message ?? 'fake server error' },
    });
    return;
  }
  if (method === 'textDocument/diagnostic' && diagnostics.pull !== undefined) {
    pullDiagnostics(message);
    return;
  }
  if (Object.hasOwn(results, method)) {
    respond(message.id, method, { result: resultFor(method, message.params) });
    return;
  }
  if (message.id !== undefined) {
    respond(message.id, method, {
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

process.stdin.on('data', (chunk) => {
  buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
  for (;;) {
    const separator = buffer.indexOf('\r\n\r\n');
    if (separator < 0) break;
    const header = buffer.toString('ascii', 0, separator);
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (match === null) {
      buffer = buffer.subarray(separator + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = separator + 4;
    if (buffer.length < bodyStart + length) break;
    const body = buffer.toString('utf8', bodyStart, bodyStart + length);
    buffer = buffer.subarray(bodyStart + length);
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      continue;
    }
    handleMessage(message);
  }
});

process.stdin.on('end', () => process.exit(0));
