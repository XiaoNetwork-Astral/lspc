/**
 * One running language server as seen by LSPC: its process, JSON-RPC
 * connection, document set, diagnostics caches, progress tokens, and exit
 * state. It deliberately does not decide which server or root to use, resolve
 * an executable, or restart a crashed process; lib/manager.mjs owns those
 * decisions and supplies a ready launch plan and a complete environment.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { Connection, RpcError, RpcTimeoutError, RpcClosedError } from './jsonrpc.mjs';
import { endPosition, splitLines, stripBom } from './text.mjs';
import { isPlainObject } from './config.mjs';
import { isMissingPath, pathToUri, uriToPath, pathKey } from './paths.mjs';
import { LspcError } from './errors.mjs';

const DEFAULT_STARTUP_TIMEOUT = 60_000;
const DEFAULT_REQUEST_TIMEOUT = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT = 5_000;
const DEFAULT_DIAGNOSTICS_SETTLE_MS = 150;
const DEFAULT_MAX_DOCUMENT_BYTES = 4_000_000;
const DEFAULT_MAX_OPEN_DOCUMENTS = 128;
const STDERR_TAIL_BYTES = 65_536;
const LOG_ROTATE_BYTES = 5_000_000;
const KILL_GRACE_MS = 2_000;
const EXIT_INFO_WAIT_MS = 500;
const SYMBOL_KINDS = Object.freeze(Array.from({ length: 26 }, (_unused, index) => index + 1));

// The effective capability and method for each feature `supports()` answers.
// A dynamic registration names the same LSP method as the static provider key.
const FEATURE_SPECS = Object.freeze({
  definition: { capability: 'definitionProvider', method: 'textDocument/definition' },
  typeDefinition: { capability: 'typeDefinitionProvider', method: 'textDocument/typeDefinition' },
  declaration: { capability: 'declarationProvider', method: 'textDocument/declaration' },
  implementation: {
    capability: 'implementationProvider',
    method: 'textDocument/implementation',
  },
  references: { capability: 'referencesProvider', method: 'textDocument/references' },
  hover: { capability: 'hoverProvider', method: 'textDocument/hover' },
  documentSymbol: {
    capability: 'documentSymbolProvider',
    method: 'textDocument/documentSymbol',
  },
  workspaceSymbol: { capability: 'workspaceSymbolProvider', method: 'workspace/symbol' },
  callHierarchy: {
    capability: 'callHierarchyProvider',
    method: 'textDocument/prepareCallHierarchy',
  },
  diagnosticPull: { capability: 'diagnosticProvider', method: 'textDocument/diagnostic' },
});

const REGISTRATION_CAPABILITIES = Object.freeze({
  'textDocument/definition': 'definitionProvider',
  'textDocument/typeDefinition': 'typeDefinitionProvider',
  'textDocument/declaration': 'declarationProvider',
  'textDocument/implementation': 'implementationProvider',
  'textDocument/references': 'referencesProvider',
  'textDocument/hover': 'hoverProvider',
  'textDocument/documentSymbol': 'documentSymbolProvider',
  'workspace/symbol': 'workspaceSymbolProvider',
  'textDocument/prepareCallHierarchy': 'callHierarchyProvider',
  'textDocument/diagnostic': 'diagnosticProvider',
});

// LSP didOpen requires a languageId; the manager only knows paths, so derive
// the common identifiers here and fall back to the extension name.
const LANGUAGE_IDS = Object.freeze({
  '.astro': 'astro',
  '.bash': 'shellscript',
  '.c': 'c',
  '.cc': 'cpp',
  '.clj': 'clojure',
  '.cljs': 'clojure',
  '.cpp': 'cpp',
  '.cs': 'csharp',
  '.css': 'css',
  '.cts': 'typescript',
  '.cxx': 'cpp',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.fs': 'fsharp',
  '.gleam': 'gleam',
  '.go': 'go',
  '.h': 'c',
  '.hpp': 'cpp',
  '.hs': 'haskell',
  '.htm': 'html',
  '.html': 'html',
  '.java': 'java',
  '.jl': 'julia',
  '.js': 'javascript',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.jsx': 'javascriptreact',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.less': 'less',
  '.lua': 'lua',
  '.md': 'markdown',
  '.mjs': 'javascript',
  '.ml': 'ocaml',
  '.mli': 'ocaml',
  '.mts': 'typescript',
  '.nix': 'nix',
  '.php': 'php',
  '.prisma': 'prisma',
  '.py': 'python',
  '.pyi': 'python',
  '.r': 'r',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.scala': 'scala',
  '.scss': 'scss',
  '.sh': 'shellscript',
  '.sql': 'sql',
  '.svelte': 'svelte',
  '.swift': 'swift',
  '.tex': 'latex',
  '.tf': 'terraform',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.typ': 'typst',
  '.vue': 'vue',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.zig': 'zig',
  '.zsh': 'shellscript',
});

function isProvider(value) {
  return value === true || isPlainObject(value);
}

function hasSettings(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function languageIdFor(file) {
  const extension = path.extname(file).toLowerCase();
  if (extension === '') return 'plaintext';
  return LANGUAGE_IDS[extension] ?? extension.slice(1);
}

function describeExit(info) {
  if (!info) return 'unknown';
  const parts = [];
  if (info.code !== null && info.code !== undefined) parts.push(`code ${info.code}`);
  if (info.signal) parts.push(`signal ${info.signal}`);
  if (info.reason) parts.push(String(info.reason));
  return parts.length > 0 ? parts.join(', ') : 'exited';
}

function diagnosticKey(item) {
  const range = isPlainObject(item?.range) ? item.range : {};
  return JSON.stringify([
    range.start?.line,
    range.start?.character,
    range.end?.line,
    range.end?.character,
    item?.severity ?? null,
    item?.code ?? null,
    item?.source ?? null,
    item?.message ?? null,
  ]);
}

function compareDiagnostics(left, right) {
  const a = left?.range?.start ?? {};
  const b = right?.range?.start ?? {};
  if ((a.line ?? 0) !== (b.line ?? 0)) return (a.line ?? 0) - (b.line ?? 0);
  if ((a.character ?? 0) !== (b.character ?? 0)) return (a.character ?? 0) - (b.character ?? 0);
  const aEnd = left?.range?.end ?? {};
  const bEnd = right?.range?.end ?? {};
  if ((aEnd.line ?? 0) !== (bEnd.line ?? 0)) return (aEnd.line ?? 0) - (bEnd.line ?? 0);
  if ((aEnd.character ?? 0) !== (bEnd.character ?? 0)) {
    return (aEnd.character ?? 0) - (bEnd.character ?? 0);
  }
  return String(left?.message ?? '').localeCompare(String(right?.message ?? ''));
}

// The process ended before initialize answered; kept distinct so start() can
// report the exit code and stderr tail instead of a generic race failure.
class StartupExitError extends Error {
  constructor(info) {
    super(`Server exited before initialize completed (${describeExit(info)})`);
    this.name = 'StartupExitError';
  }
}

export class LspClient extends EventEmitter {
  id;
  root;
  pid;
  startedAt;
  serverInfo;
  capabilities;

  #launch;
  #env;
  #initializationOptions;
  #settings;
  #workspaceFolder;
  #clientVersion;
  #languageId;
  #startupTimeout;
  #requestTimeout;
  #shutdownTimeout;
  #diagnosticsSettleMs;
  #maxDocumentBytes;
  #maxOpenDocuments;
  #logFile;

  #child;
  #connection;
  #state = 'running';
  #exitInfo = null;
  #exitEmitted = false;
  #exitResolved = false;
  #exitPromise;
  #resolveExit;
  #spawnError;
  #shuttingDown = false;
  #shutdownPromise;
  #killTimer;

  #stderrDecoder = new StringDecoder('utf8');
  #stderrBytes = Buffer.alloc(0);
  #stderrPartial = '';

  #documents = new Map();
  #syncQueues = new Map();

  #staticCapabilities = {};
  #registrations = new Map();

  #pushDiagnostics = new Map();
  // Arrival order of pushes. Freshness compares sequence numbers, not
  // timestamps: a push and the sync that follows it can share a millisecond.
  #pushSeq = 0;
  #pullResults = new Map();
  #relatedDiagnostics = new Map();
  #diagnosticWaiters = new Map();

  #progressTokens = new Map();
  #progressWaiters = new Set();

  constructor(options = {}) {
    super();
    if (options.id === undefined || options.id === '') {
      throw new TypeError('LspClient requires a server id');
    }
    if (typeof options.root !== 'string' || options.root === '') {
      throw new TypeError('LspClient requires a root directory');
    }
    if (!isPlainObject(options.launch) || typeof options.launch.file !== 'string') {
      throw new TypeError('LspClient requires launch.file');
    }

    this.id = String(options.id);
    this.root = path.resolve(options.root);
    this.pid = undefined;
    this.startedAt = 0;
    this.serverInfo = null;
    this.capabilities = {};

    this.#launch = {
      file: options.launch.file,
      args: Array.isArray(options.launch.args) ? options.launch.args : [],
      windowsVerbatimArguments: options.launch.windowsVerbatimArguments,
    };
    this.#env = options.env ?? process.env;
    this.#initializationOptions = options.initializationOptions;
    this.#settings = options.settings;
    this.#workspaceFolder =
      typeof options.workspaceFolder === 'string' && options.workspaceFolder !== ''
        ? path.resolve(options.workspaceFolder)
        : undefined;
    this.#clientVersion =
      typeof options.clientVersion === 'string' ? options.clientVersion : '0.0.0';
    // The manager passes the server's extensionToLanguage lookup; the small
    // built-in table only covers direct use of the client, as in tests.
    this.#languageId = typeof options.languageId === 'function' ? options.languageId : undefined;
    // A nonpositive timeout would make every handshake and request fail at
    // once; clamp instead of accepting a silently broken client.
    this.#startupTimeout = positive(options.startupTimeout, DEFAULT_STARTUP_TIMEOUT);
    this.#requestTimeout = positive(options.requestTimeout, DEFAULT_REQUEST_TIMEOUT);
    this.#shutdownTimeout = positive(options.shutdownTimeout, DEFAULT_SHUTDOWN_TIMEOUT);
    this.#diagnosticsSettleMs = Math.max(
      0,
      numberOr(options.diagnosticsSettleMs, DEFAULT_DIAGNOSTICS_SETTLE_MS),
    );
    this.#maxDocumentBytes = positive(options.maxDocumentBytes, DEFAULT_MAX_DOCUMENT_BYTES);
    this.#maxOpenDocuments = Math.max(
      1,
      Math.floor(positive(options.maxOpenDocuments, DEFAULT_MAX_OPEN_DOCUMENTS)),
    );
    this.#logFile = typeof options.logFile === 'string' ? options.logFile : undefined;

    this.#exitPromise = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });
  }

  /** Spawn the server and complete the initialize handshake. */
  static async start(options) {
    const client = new LspClient(options);
    await client.#start();
    return client;
  }

  get state() {
    return this.#state;
  }

  get exitInfo() {
    return this.#exitInfo;
  }

  get openDocumentCount() {
    return this.#documents.size;
  }

  /** Whether the server advertised, or dynamically registered, a feature. */
  supports(feature) {
    const spec = FEATURE_SPECS[feature];
    if (spec === undefined) return false;
    if (isProvider(this.capabilities?.[spec.capability])) return true;
    return this.#hasRegistration(spec.method);
  }

  /** Open or update a document from disk, serialized per file. */
  async sync(file) {
    if (this.#state !== 'running') throw this.#serverExitedError('textDocument/didOpen');
    const absolute = path.resolve(file);
    const key = pathKey(absolute);
    return this.#enqueue(key, () => this.#syncNow(absolute, key));
  }

  /** Re-read open documents whose mtime or size changed; close deleted ones. */
  async refreshOpenDocuments() {
    if (this.#state !== 'running') throw this.#serverExitedError('document refresh');
    const keys = [...this.#documents.keys()];
    await Promise.all(keys.map((key) => this.#enqueue(key, () => this.#refreshDocument(key))));
  }

  /** The last text sent for an open document, or undefined. */
  documentText(file) {
    const key = pathKey(path.resolve(file));
    return this.#documents.get(key)?.text;
  }

  /** Send a request bounded by `requestTimeout`, mapping transport errors. */
  async request(method, params, { timeoutMs } = {}) {
    if (this.#state !== 'running') throw this.#serverExitedError(method);
    const effective = timeoutMs === undefined ? this.#requestTimeout : numberOr(timeoutMs, 0);
    try {
      return await this.#connection.request(method, params, {
        timeoutMs: Math.max(1, effective),
      });
    } catch (error) {
      if (error instanceof RpcTimeoutError) {
        throw new LspcError(
          'REQUEST_TIMEOUT',
          `Request ${method} timed out after ${Math.max(1, effective)} ms`,
          {
            details: ['The server did not answer; LSPC sent $/cancelRequest.'],
            data: { method, timeoutMs: Math.max(1, effective) },
            cause: error,
          },
        );
      }
      if (error instanceof RpcError) {
        throw new LspcError(
          'SERVER_ERROR',
          `Server error ${error.code} for ${method}: ${error.message}`,
          {
            details: [`JSON-RPC code: ${error.code}`, `message: ${error.message}`],
            data: { method, code: error.code, data: error.data },
            cause: error,
          },
        );
      }
      if (error instanceof RpcClosedError) {
        if (this.#exitInfo === null) await this.#waitForExit(EXIT_INFO_WAIT_MS);
        throw this.#serverExitedError(method, error);
      }
      throw error;
    }
  }

  /**
   * Sync a document, then collect fresh push and pull diagnostics. The first
   * pass waits up to `timeoutMs` for a result for the current version; cached
   * items are returned whether or not one arrives.
   *
   * With `busyDeadline` (an absolute time on the Date.now() clock), a pass that
   * ends without a fresh result keeps waiting while work-done progress is
   * active. That wait ends when a fresh result arrives, when the progress ends
   * (one more `timeoutMs` is then allowed for the server to publish, and the
   * pull is re-issued the first time), when the server leaves the running
   * state, or when `busyDeadline` passes. Once a fresh result has arrived,
   * progress no longer matters, and further reports may extend the wait by at
   * most one `timeoutMs`.
   *
   * Returns `{ items, stale, busy, titles, version }`. `stale` is true when no
   * fresh result arrived. `busy` is true when that is because the server still
   * had active progress at the end, and `titles` then names that progress.
   */
  async diagnostics(file, { timeoutMs = 5000, busyDeadline } = {}) {
    if (this.#state !== 'running') throw this.#serverExitedError('textDocument/diagnostic');
    const limit = Math.max(0, numberOr(timeoutMs, 5000));
    const deadline = Date.now() + limit;
    // Freshness starts before the refresh pass: that pass may itself be the
    // sync that makes the file current, and its push arrives afterwards.
    const syncedAt = this.#pushSeq;
    await this.refreshOpenDocuments();
    const { uri, version } = await this.sync(file);
    const key = pathKey(path.resolve(file));
    // The wait may issue more pulls after progress ends, so every pull is
    // collected here and awaited before the result is returned.
    const pulls = [];
    const startPull = (pullDeadline) => {
      pulls.push(this.#pullDiagnostics(key, uri, version, pullDeadline));
    };
    const wait = this.#waitForFreshDiagnostics(key, {
      version,
      syncedAt,
      timeoutMs: limit,
      busyDeadline,
      startPull,
    });
    startPull(deadline);
    const { stale, busy, titles } = await wait;
    await Promise.all(pulls);
    return { items: this.#mergeDiagnostics(key), stale, busy, titles, version };
  }

  /** True while any work-done token is between begin and end. */
  isBusy() {
    for (const entry of this.#progressTokens.values()) {
      if (entry.active) return true;
    }
    return false;
  }

  /** Titles of the currently active progress tokens. */
  progressTitles() {
    const titles = [];
    for (const entry of this.#progressTokens.values()) {
      if (entry.active) titles.push(entry.title);
    }
    return titles;
  }

  /** Wait until no work-done progress is active, up to `timeoutMs`. */
  waitUntilReady({ timeoutMs = 15000 } = {}) {
    if (!this.isBusy()) return Promise.resolve({ ready: true, titles: [] });
    const limit = Math.max(0, numberOr(timeoutMs, 15000));
    return new Promise((resolve) => {
      let done = false;
      const finish = (ready) => {
        if (done) return;
        done = true;
        this.#progressWaiters.delete(check);
        clearTimeout(timer);
        resolve({ ready, titles: this.progressTitles() });
      };
      const check = () => {
        if (!this.isBusy()) finish(true);
      };
      this.#progressWaiters.add(check);
      const timer = setTimeout(() => finish(false), limit);
      // Progress can end between the caller's check and our registration.
      check();
    });
  }

  /** The last `lines` lines of the in-memory 64 KiB stderr tail. */
  stderrTail(lines = 20) {
    const text = this.#stderrBytes.toString('utf8');
    const parts = splitLines(text);
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    const count = Math.max(0, Math.floor(numberOr(lines, 20)));
    return count === 0 ? [] : parts.slice(-count);
  }

  /** Shut the server down gracefully, then kill the process tree if needed. */
  async shutdown() {
    if (this.#shutdownPromise === undefined) this.#shutdownPromise = this.#doShutdown();
    return this.#shutdownPromise;
  }

  // --- startup -------------------------------------------------------------

  async #start() {
    this.startedAt = Date.now();
    this.#state = 'running';

    let child;
    try {
      child = spawn(this.#launch.file, this.#launch.args, {
        cwd: this.root,
        env: this.#env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: this.#launch.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      this.#spawnError = error;
      this.#exitInfo = { code: null, signal: null, reason: `spawn error: ${error.message}` };
      this.#state = 'exited';
      this.#finishExit();
      throw this.#startFailed(error);
    }

    this.#child = child;
    this.pid = child.pid;
    this.#logInfo(`start: ${this.#launch.file} ${this.#launch.args.join(' ')}`.trim());

    child.on('error', (error) => this.#handleChildError(error));
    child.on('exit', (code, signal) => this.#handleChildExit(code, signal));
    child.stderr.on('data', (chunk) => this.#handleStderr(chunk));
    child.stderr.on('error', () => {});

    this.#connection = new Connection({
      input: child.stdout,
      output: child.stdin,
      framing: 'lsp',
    });
    this.#connection.on('error', (error) => this.#handleProtocolError(error));
    this.#connection.on('close', (reason) => this.#handleConnectionClose(reason));
    this.#registerHandlers();

    try {
      const result = await Promise.race([
        this.#connection.request('initialize', this.#initializeParams(), {
          timeoutMs: this.#startupTimeout,
        }),
        // Exiting before the answer is a startup failure even though the
        // process itself ended cleanly.
        this.#exitPromise.then((info) => {
          throw new StartupExitError(info);
        }),
      ]);
      if (!isPlainObject(result)) throw new Error('initialize returned no result object');

      const capabilities = isPlainObject(result.capabilities) ? result.capabilities : {};
      const encoding = capabilities.positionEncoding;
      if (encoding !== undefined && encoding !== null && encoding !== 'utf-16') {
        throw new Error(
          `Unsupported positionEncoding ${JSON.stringify(encoding)}; LSPC requires utf-16`,
        );
      }

      this.serverInfo = isPlainObject(result.serverInfo) ? result.serverInfo : null;
      this.#staticCapabilities = capabilities;
      this.#rebuildCapabilities();

      this.#connection.notify('initialized', {});
      if (hasSettings(this.#settings)) {
        this.#connection.notify('workspace/didChangeConfiguration', { settings: this.#settings });
      }
      this.#logInfo('initialized');
    } catch (error) {
      // The stdout stream often ends before the process exit event, so give
      // the exit one moment to surface its code and stderr tail.
      if (!this.#exitResolved && (error instanceof RpcClosedError || this.#state === 'exited')) {
        await this.#waitForExit(EXIT_INFO_WAIT_MS);
      }
      const message = this.#startFailureMessage(error);
      await this.#abortStartup();
      throw this.#startFailed(error, message);
    }
  }

  #startFailureMessage(error) {
    if (this.#spawnError !== undefined) return `spawn failed: ${this.#spawnError.message}`;
    if (error instanceof StartupExitError) return error.message;
    if (this.#state === 'exited' || this.#exitInfo !== null) {
      return `server exited before initialize completed (${describeExit(this.#exitInfo)})`;
    }
    if (error instanceof RpcTimeoutError) {
      return `initialize timed out after ${this.#startupTimeout} ms`;
    }
    if (error instanceof RpcError) {
      return `initialize failed with JSON-RPC error ${error.code}: ${error.message}`;
    }
    return error?.message ?? String(error);
  }

  #startFailed(error, message = this.#startFailureMessage(error)) {
    return new LspcError('START_FAILED', `Failed to start ${this.id} at ${this.root}: ${message}`, {
      details: [message, ...this.stderrTail(20).map((line) => `stderr: ${line}`)],
      cause: error instanceof Error ? error : undefined,
    });
  }

  async #abortStartup() {
    if (this.#connectionOpen()) {
      this.#connection.close('startup failed');
    }
    if (this.#isProcessAlive()) {
      this.#killTree();
      await this.#waitForExit(KILL_GRACE_MS + 500);
    }
  }

  #initializeParams() {
    const workspacePath = this.#workspaceFolder ?? this.root;
    const uri = pathToUri(workspacePath);
    const name = path.basename(workspacePath) || workspacePath;
    return {
      processId: process.pid,
      clientInfo: { name: 'lspc', version: this.#clientVersion },
      locale: 'en',
      rootUri: uri,
      rootPath: workspacePath,
      workspaceFolders: [{ uri, name }],
      ...(this.#initializationOptions === undefined
        ? {}
        : { initializationOptions: this.#initializationOptions }),
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        window: { workDoneProgress: true, showMessage: {}, showDocument: { support: false } },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          didChangeConfiguration: { dynamicRegistration: true },
          didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
          symbol: { dynamicRegistration: false, symbolKind: { valueSet: SYMBOL_KINDS } },
          applyEdit: false,
          workspaceEdit: { documentChanges: false },
          diagnostics: { refreshSupport: true },
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: false, willSave: false },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          implementation: { linkSupport: true },
          declaration: { linkSupport: true },
          references: {},
          documentSymbol: {
            hierarchicalDocumentSymbolSupport: true,
            symbolKind: { valueSet: SYMBOL_KINDS },
          },
          callHierarchy: { dynamicRegistration: false },
          publishDiagnostics: {
            relatedInformation: true,
            versionSupport: true,
            codeDescriptionSupport: true,
            dataSupport: false,
          },
          diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true },
        },
      },
    };
  }

  // --- process and connection lifecycle ------------------------------------

  #handleChildError(error) {
    if (this.#exitResolved) return;
    this.#spawnError ??= error;
    this.#flushStderrPartial();
    const reason = `spawn error: ${error.message}`;
    this.#exitInfo = { code: null, signal: null, reason };
    this.#state = this.#shuttingDown ? 'stopped' : 'exited';
    this.#logInfo(`exit: ${reason}`);
    if (this.#connectionOpen()) {
      this.#connection.close(reason);
    }
    this.#finishExit();
  }

  #handleChildExit(code, signal) {
    this.#flushStderrPartial();
    const reason = this.#shuttingDown ? 'shutdown' : (this.#exitInfo?.reason ?? 'exited');
    this.#exitInfo = { code, signal, reason };
    this.#state = this.#shuttingDown ? 'stopped' : 'exited';
    this.#logInfo(`exit: code=${code} signal=${signal} reason=${reason}`);
    if (this.#connectionOpen()) {
      this.#connection.close(`server exited (${describeExit(this.#exitInfo)})`);
    }
    this.#finishExit();
  }

  #finishExit() {
    if (this.#exitResolved) return;
    this.#exitResolved = true;
    // A diagnostics wait that is following progress must notice the exit.
    this.#notifyProgressWaiters();
    if (this.#killTimer !== undefined) {
      clearTimeout(this.#killTimer);
      this.#killTimer = undefined;
    }
    this.#flushStderrPartial();
    if (!this.#exitEmitted) {
      this.#exitEmitted = true;
      this.emit('exit', this.#exitInfo);
    }
    this.#resolveExit(this.#exitInfo);
  }

  #handleProtocolError(error) {
    this.#logInfo(`protocol error: ${error.message}`);
  }

  #handleConnectionClose(reason) {
    if (this.#exitResolved || this.#shuttingDown) return;
    if (this.#state !== 'running') return;
    this.#state = 'exited';
    this.#exitInfo ??= { code: null, signal: null, reason: `connection closed: ${reason}` };
    this.#logInfo(`connection closed: ${reason}`);
    this.#notifyProgressWaiters();
    // A framing or write failure leaves protocol state untrustworthy, so the
    // process must go; a plain input end means the server is already leaving.
    if (
      /framing error|write error|output error|input error/.test(reason) &&
      this.#isProcessAlive()
    ) {
      this.#killTree();
    }
  }

  #connectionOpen() {
    return this.#connection !== undefined && !this.#connection.closed;
  }

  #isProcessAlive() {
    const child = this.#child;
    if (child === undefined || child.pid === undefined) return false;
    return child.exitCode === null && child.signalCode === null;
  }

  #killTree() {
    const child = this.#child;
    if (child === undefined || child.pid === undefined) return;
    if (!this.#isProcessAlive()) return;
    this.#logInfo(`kill: pid ${child.pid}`);
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      // taskkill failures (already gone, access denied) must not surface.
      killer.on('error', () => {});
      return;
    }
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if (error.code === 'ESRCH') return;
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // The process is already gone or cannot be signalled; the grace
        // timer below still issues SIGKILL to the group.
      }
    }
    this.#killTimer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') {
          try {
            process.kill(child.pid, 'SIGKILL');
          } catch {
            // Nothing left to kill.
          }
        }
      }
    }, KILL_GRACE_MS);
  }

  #waitForExit(ms) {
    if (this.#exitResolved) return Promise.resolve(true);
    // The timer is cleared as soon as the process exits, so a short-lived
    // caller such as direct mode is not held open for the rest of the grace.
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(this.#exitResolved), Math.max(0, ms));
    });
    return Promise.race([this.#exitPromise.then(() => true), timeout]).finally(() =>
      clearTimeout(timer),
    );
  }

  async #doShutdown() {
    this.#shuttingDown = true;
    if (this.#state === 'exited' || this.#state === 'stopped') {
      if (this.#isProcessAlive()) {
        this.#killTree();
        await this.#waitForExit(KILL_GRACE_MS + 500);
      }
      return;
    }

    const deadline = Date.now() + this.#shutdownTimeout;
    if (this.#connectionOpen()) {
      try {
        await this.#connection.request('shutdown', undefined, {
          timeoutMs: Math.max(1, deadline - Date.now()),
        });
      } catch (error) {
        this.#logInfo(`shutdown request failed: ${error.code ?? error.message}`);
      }
      // Send exit even when the shutdown answer never came: servers that
      // ignore the request often still honor the notification.
      if (!this.#connection.closed) this.#connection.notify('exit');
    }

    if (this.#isProcessAlive()) {
      const gone = await this.#waitForExit(Math.max(0, deadline - Date.now()));
      if (!gone) {
        this.#killTree();
        await this.#waitForExit(KILL_GRACE_MS + 500);
      }
    }

    if (this.#state === 'running') {
      // The process vanished without an exit event (for example it was
      // reaped elsewhere); make shutdown's contract still hold.
      this.#state = 'stopped';
      this.#exitInfo ??= { code: null, signal: null, reason: 'shutdown' };
      this.#finishExit();
    }
    if (this.#connectionOpen()) {
      this.#connection.close('shutdown');
    }
  }

  #serverExitedError(method, cause) {
    const info = this.#exitInfo ?? { code: null, signal: null, reason: 'connection closed' };
    return new LspcError(
      'SERVER_EXITED',
      `Server ${this.id} is not running (${describeExit(info)}); cannot send ${method}`,
      {
        details: [
          `exit: ${describeExit(info)}`,
          ...this.stderrTail(20).map((line) => `stderr: ${line}`),
        ],
        data: { method, ...info },
        cause: cause instanceof Error ? cause : undefined,
      },
    );
  }

  // --- logging -------------------------------------------------------------

  #logInfo(text) {
    this.#appendLog('info', text);
  }

  #appendLog(category, text) {
    if (this.#logFile === undefined) return;
    try {
      this.#rotateLogIfNeeded();
      const stamp = new Date().toISOString();
      const lines = splitLines(String(text));
      let payload = '';
      for (const line of lines) payload += `${stamp} [${category}] ${line}\n`;
      fs.appendFileSync(this.#logFile, payload, 'utf8');
    } catch {
      // Logging is diagnostic only; it must never break protocol handling.
    }
  }

  #rotateLogIfNeeded() {
    try {
      if (fs.statSync(this.#logFile).size <= LOG_ROTATE_BYTES) return;
    } catch {
      return;
    }
    try {
      fs.renameSync(this.#logFile, `${this.#logFile}.1`);
    } catch {
      try {
        fs.unlinkSync(`${this.#logFile}.1`);
        fs.renameSync(this.#logFile, `${this.#logFile}.1`);
      } catch {
        // Keep appending to the current file when rotation is impossible.
      }
    }
  }

  #handleStderr(chunk) {
    this.#stderrBytes = Buffer.concat([this.#stderrBytes, chunk]);
    if (this.#stderrBytes.length > STDERR_TAIL_BYTES) {
      this.#stderrBytes = this.#stderrBytes.subarray(-STDERR_TAIL_BYTES);
    }
    const text = this.#stderrDecoder.write(chunk);
    if (text === '') return;
    this.#stderrPartial += text;
    const lines = splitLines(this.#stderrPartial);
    this.#stderrPartial = lines.pop() ?? '';
    for (const line of lines) this.#appendLog('stderr', line);
  }

  #flushStderrPartial() {
    if (this.#stderrPartial === '') return;
    this.#appendLog('stderr', this.#stderrPartial);
    this.#stderrPartial = '';
  }

  // --- server-to-client handlers -------------------------------------------

  #registerHandlers() {
    const connection = this.#connection;
    connection.onRequest('workspace/configuration', (params) => this.#configuration(params));
    connection.onRequest('client/registerCapability', (params) => this.#register(params));
    connection.onRequest('client/unregisterCapability', (params) => this.#unregister(params));
    connection.onRequest('window/workDoneProgress/create', (params) => {
      this.#recordProgressToken(params?.token);
      return null;
    });
    connection.onRequest('window/showMessageRequest', () => null);
    connection.onRequest('window/showDocument', () => ({ success: false }));
    connection.onRequest('workspace/workspaceFolders', () => [this.#workspaceFolderEntry()]);
    connection.onRequest('workspace/applyEdit', () => ({
      applied: false,
      failureReason: 'lspc is a read-only client',
    }));
    connection.onRequest('workspace/diagnostic/refresh', () => {
      this.#clearPullResults();
      return null;
    });
    connection.onRequest('workspace/semanticTokens/refresh', () => null);
    connection.onRequest('workspace/inlayHint/refresh', () => null);
    connection.onRequest('workspace/codeLens/refresh', () => null);

    connection.onNotification('$/progress', (params) => this.#handleProgress(params));
    connection.onNotification('textDocument/publishDiagnostics', (params) =>
      this.#handlePublishDiagnostics(params),
    );
    const logMessage = (params) => this.#appendLog('log', params?.message ?? '');
    connection.onNotification('window/logMessage', logMessage);
    connection.onNotification('window/showMessage', logMessage);
    connection.onNotification('telemetry/event', () => {});
  }

  #workspaceFolderEntry() {
    const workspacePath = this.#workspaceFolder ?? this.root;
    return { uri: pathToUri(workspacePath), name: path.basename(workspacePath) || workspacePath };
  }

  #configuration(params) {
    const items = Array.isArray(params?.items) ? params.items : [];
    return items.map((item) => {
      const section = item?.section;
      if (section === undefined || section === null || section === '') {
        return this.#settings ?? null;
      }
      return lookupSection(this.#settings, String(section));
    });
  }

  #register(params) {
    const registrations = Array.isArray(params?.registrations) ? params.registrations : [];
    for (const registration of registrations) {
      if (!isPlainObject(registration)) continue;
      if (registration.id === undefined || typeof registration.method !== 'string') continue;
      this.#registrations.set(String(registration.id), {
        id: String(registration.id),
        method: registration.method,
        registerOptions: registration.registerOptions,
      });
    }
    this.#rebuildCapabilities();
    return null;
  }

  #unregister(params) {
    // The LSP specification spells this field "unregisterations"; also accept the
    // correctly spelled "unregistrations".
    const list = Array.isArray(params?.unregisterations)
      ? params.unregisterations
      : Array.isArray(params?.unregistrations)
        ? params.unregistrations
        : [];
    for (const registration of list) {
      if (!isPlainObject(registration)) continue;
      this.#registrations.delete(String(registration.id));
    }
    this.#rebuildCapabilities();
    return null;
  }

  #hasRegistration(method) {
    for (const registration of this.#registrations.values()) {
      if (registration.method === method) return true;
    }
    return false;
  }

  #rebuildCapabilities() {
    const next = { ...this.#staticCapabilities };
    for (const registration of this.#registrations.values()) {
      const capability = REGISTRATION_CAPABILITIES[registration.method];
      if (capability === undefined) continue;
      next[capability] = isPlainObject(registration.registerOptions)
        ? registration.registerOptions
        : true;
    }
    this.capabilities = next;
  }

  #recordProgressToken(token) {
    const key = progressKey(token);
    if (key === undefined || this.#progressTokens.has(key)) return;
    this.#progressTokens.set(key, { active: false, title: '', message: '', percentage: undefined });
  }

  #handleProgress(params) {
    const key = progressKey(params?.token);
    const value = params?.value;
    if (key === undefined || !isPlainObject(value)) return;
    if (value.kind === 'begin') {
      this.#progressTokens.set(key, {
        active: true,
        title: typeof value.title === 'string' ? value.title : 'working',
        message: typeof value.message === 'string' ? value.message : '',
        percentage: typeof value.percentage === 'number' ? value.percentage : undefined,
      });
    } else if (value.kind === 'report') {
      const entry = this.#progressTokens.get(key) ?? {
        active: false,
        title: 'working',
        message: '',
        percentage: undefined,
      };
      if (typeof value.message === 'string') entry.message = value.message;
      if (typeof value.percentage === 'number') entry.percentage = value.percentage;
      if (typeof value.title === 'string') entry.title = value.title;
      this.#progressTokens.set(key, entry);
    } else if (value.kind === 'end') {
      this.#progressTokens.delete(key);
    } else {
      return;
    }
    this.#notifyProgressWaiters();
  }

  // Waiters re-check progress and the server state; a snapshot is iterated
  // because a waiter may remove itself while it runs.
  #notifyProgressWaiters() {
    for (const waiter of [...this.#progressWaiters]) waiter();
  }

  #handlePublishDiagnostics(params) {
    if (typeof params?.uri !== 'string') return;
    const key = this.#keyForUri(params.uri);
    if (key === undefined) return;
    const items = Array.isArray(params.diagnostics) ? params.diagnostics : [];
    const version = typeof params.version === 'number' ? params.version : null;
    this.#pushDiagnostics.set(key, { version, seq: ++this.#pushSeq, items });
    this.#notifyDiagnosticWaiters(key);
  }

  // --- document sync -------------------------------------------------------

  #enqueue(key, task) {
    const previous = this.#syncQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#syncQueues.set(key, tail);
    void tail.then(() => {
      if (this.#syncQueues.get(key) === tail) this.#syncQueues.delete(key);
    });
    return run;
  }

  async #readDocument(absolute) {
    let stat;
    try {
      stat = await fs.promises.stat(absolute);
    } catch (error) {
      if (isMissingPath(error)) {
        throw new LspcError('FILE_NOT_FOUND', `File not found: ${absolute}`, { cause: error });
      }
      throw error;
    }
    if (!stat.isFile()) {
      throw new LspcError('FILE_NOT_FOUND', `Not a file: ${absolute}`);
    }
    if (stat.size > this.#maxDocumentBytes) {
      throw new LspcError(
        'FILE_TOO_LARGE',
        `File is too large for ${this.id}: ${absolute} has ${stat.size} bytes ` +
          `(limit ${this.#maxDocumentBytes})`,
        { data: { path: absolute, size: stat.size, maxDocumentBytes: this.#maxDocumentBytes } },
      );
    }
    let raw;
    try {
      raw = await fs.promises.readFile(absolute, 'utf8');
    } catch (error) {
      if (isMissingPath(error)) {
        throw new LspcError('FILE_NOT_FOUND', `File not found: ${absolute}`, { cause: error });
      }
      throw error;
    }
    return { text: stripBom(raw), mtimeMs: stat.mtimeMs, size: stat.size };
  }

  async #syncNow(absolute, key) {
    const { text, mtimeMs, size } = await this.#readDocument(absolute);
    if (this.#state !== 'running') throw this.#serverExitedError('textDocument/didChange');

    const uri = pathToUri(absolute);
    const document = this.#documents.get(key);
    if (document === undefined) {
      this.#evictIfNeeded();
      const record = {
        path: absolute,
        uri,
        version: 1,
        text,
        mtimeMs,
        size,
        languageId: this.#languageId?.(absolute) || languageIdFor(absolute),
      };
      this.#documents.set(key, record);
      this.#connection.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: record.languageId,
          version: record.version,
          text: record.text,
        },
      });
      this.#notifyWatched(uri, 1);
      return { uri, version: record.version, text: record.text };
    }

    document.mtimeMs = mtimeMs;
    document.size = size;
    this.#touch(key);
    if (document.text === text) {
      return { uri: document.uri, version: document.version, text: document.text };
    }

    const version = this.#replaceText(document, text);
    return { uri: document.uri, version, text };
  }

  // Stores the next version of a document's text and tells the server about it.
  #replaceText(document, text) {
    const oldText = document.text;
    document.text = text;
    document.version += 1;
    this.#connection.notify('textDocument/didChange', {
      textDocument: { uri: document.uri, version: document.version },
      contentChanges: [this.#contentChange(oldText, text)],
    });
    this.#notifyWatched(document.uri, 2);
    return document.version;
  }

  #contentChange(oldText, newText) {
    if (this.#syncKind() === 2) {
      // Incremental servers still accept one replacement spanning the old
      // text; this keeps a re-read file simple without diffing.
      return {
        range: { start: { line: 0, character: 0 }, end: endPosition(oldText) },
        text: newText,
      };
    }
    return { text: newText };
  }

  #syncKind() {
    const sync = this.capabilities?.textDocumentSync;
    if (typeof sync === 'number') return sync;
    if (isPlainObject(sync) && typeof sync.change === 'number') return sync.change;
    return 1;
  }

  #touch(key) {
    const document = this.#documents.get(key);
    if (document === undefined) return;
    this.#documents.delete(key);
    this.#documents.set(key, document);
  }

  #evictIfNeeded() {
    while (this.#documents.size >= this.#maxOpenDocuments) {
      const oldest = this.#documents.keys().next().value;
      if (oldest === undefined) return;
      this.#closeDocument(oldest, false);
    }
  }

  #closeDocument(key, deleted) {
    const document = this.#documents.get(key);
    if (document === undefined) return;
    this.#documents.delete(key);
    if (this.#connectionOpen()) {
      this.#connection.notify('textDocument/didClose', { textDocument: { uri: document.uri } });
      if (deleted) this.#notifyWatched(document.uri, 3);
    }
    this.#pushDiagnostics.delete(key);
    this.#pullResults.delete(key);
    this.#relatedDiagnostics.delete(key);
  }

  async #refreshDocument(key) {
    if (this.#state !== 'running') return;
    const document = this.#documents.get(key);
    if (document === undefined) return;

    let stat;
    try {
      stat = await fs.promises.stat(document.path);
    } catch (error) {
      if (isMissingPath(error)) {
        this.#closeDocument(key, true);
        return;
      }
      throw error;
    }
    if (stat.mtimeMs === document.mtimeMs && stat.size === document.size) return;

    let read;
    try {
      read = await this.#readDocument(document.path);
    } catch (error) {
      if (error.code === 'FILE_NOT_FOUND') {
        this.#closeDocument(key, true);
        return;
      }
      throw error;
    }
    document.mtimeMs = read.mtimeMs;
    document.size = read.size;
    if (read.text === document.text) return;
    if (this.#state !== 'running') return;

    this.#replaceText(document, read.text);
  }

  #notifyWatched(uri, type) {
    if (!this.#hasRegistration('workspace/didChangeWatchedFiles')) return;
    if (!this.#connectionOpen()) return;
    this.#connection.notify('workspace/didChangeWatchedFiles', { changes: [{ uri, type }] });
  }

  // --- diagnostics ---------------------------------------------------------

  #keyForUri(uri) {
    try {
      const file = uriToPath(uri);
      return file === null ? undefined : pathKey(file);
    } catch {
      return undefined;
    }
  }

  #pullTargets() {
    const targets = new Map();
    // Only the server's own static capability is the "static provider"; a
    // dynamic registration is requested with its identifier below.
    if (isProvider(this.#staticCapabilities?.diagnosticProvider)) targets.set('static', undefined);
    for (const registration of this.#registrations.values()) {
      if (registration.method !== 'textDocument/diagnostic') continue;
      const identifier = registration.registerOptions?.identifier;
      const key =
        typeof identifier === 'string'
          ? `identifier:${identifier}`
          : `registration:${registration.id}`;
      if (!targets.has(key)) targets.set(key, identifier);
    }
    return [...targets.entries()].map(([idKey, identifier]) => ({ idKey, identifier }));
  }

  async #pullDiagnostics(key, uri, version, deadline) {
    const targets = this.#pullTargets();
    if (targets.length === 0) return;
    await Promise.all(
      targets.map(async ({ idKey, identifier }) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const cached = this.#pullResults.get(key)?.get(idKey);
        const params = { textDocument: { uri } };
        if (identifier !== undefined) params.identifier = identifier;
        if (cached?.resultId !== undefined) params.previousResultId = cached.resultId;
        try {
          const result = await this.#connection.request('textDocument/diagnostic', params, {
            timeoutMs: remaining,
          });
          this.#storePullReport(key, idKey, result, version);
        } catch (error) {
          // Push diagnostics may still be valid, so a failed pull only loses
          // one source rather than failing the whole command.
          this.#logInfo(`pull diagnostics failed for ${this.id}: ${error.code ?? error.message}`);
        }
      }),
    );
  }

  #storePullReport(key, idKey, report, version) {
    if (!isPlainObject(report)) return;
    let results = this.#pullResults.get(key);
    if (results === undefined) {
      results = new Map();
      this.#pullResults.set(key, results);
    }
    const previous = results.get(idKey);
    if (report.kind === 'unchanged') {
      results.set(idKey, {
        items: previous?.items ?? [],
        resultId: report.resultId ?? previous?.resultId,
        version,
      });
    } else {
      results.set(idKey, {
        items: Array.isArray(report.items) ? report.items : [],
        resultId: report.resultId,
        version,
      });
    }
    if (isPlainObject(report.relatedDocuments)) {
      for (const [uri, related] of Object.entries(report.relatedDocuments)) {
        const relatedKey = this.#keyForUri(uri);
        if (relatedKey === undefined) continue;
        this.#relatedDiagnostics.set(
          relatedKey,
          Array.isArray(related?.items) ? related.items : [],
        );
      }
    }
    this.#notifyDiagnosticWaiters(key);
  }

  #clearPullResults() {
    this.#pullResults.clear();
    this.#relatedDiagnostics.clear();
  }

  #hasFreshDiagnostics(key, version, syncedAt) {
    const pull = this.#pullResults.get(key);
    if (pull !== undefined) {
      for (const entry of pull.values()) {
        if (entry.version === version) return true;
      }
    }
    const push = this.#pushDiagnostics.get(key);
    if (push === undefined) return false;
    if (push.seq <= syncedAt) return false;
    return push.version === null || push.version === version;
  }

  /**
   * Waits for a push or pull result for `version` that arrived after
   * `syncedAt`, and resolves `{ stale, busy, titles }` as `diagnostics()`
   * describes. Without `busyDeadline` it is a single `timeoutMs` wait. With it,
   * the wait also follows work-done progress through the busy phases. Every
   * timer and registration is released before the promise resolves, whichever
   * event ended the wait.
   */
  #waitForFreshDiagnostics(key, { version, syncedAt, timeoutMs, busyDeadline, startPull }) {
    const busyMode = Number.isFinite(busyDeadline);
    return new Promise((resolve) => {
      // 'first' is the first pass, which progress does not end. 'busy' waits
      // for the progress to end, but no longer than busyDeadline. 'settle' is
      // the one extra timeoutMs after progress ends.
      let phase = 'first';
      let phaseTimer;
      let freshTimer;
      let done = false;
      let wasBusy = busyMode && this.isBusy();
      let freshSeen = false;
      let repulled = false;

      const finish = (fresh) => {
        if (done) return;
        done = true;
        if (phaseTimer !== undefined) clearTimeout(phaseTimer);
        if (freshTimer !== undefined) clearTimeout(freshTimer);
        const waiters = this.#diagnosticWaiters.get(key);
        waiters?.delete(notify);
        if (waiters !== undefined && waiters.size === 0) this.#diagnosticWaiters.delete(key);
        this.#progressWaiters.delete(onProgress);
        if (fresh) {
          resolve({ stale: false, busy: false, titles: [] });
          return;
        }
        // Only a server that is still running can be busy: after it exits,
        // its progress tokens are never closed, so they are not evidence.
        const busy = busyMode && this.#state === 'running' && this.isBusy();
        resolve({ stale: true, busy, titles: busy ? this.progressTitles() : [] });
      };

      const armPhase = (until) => {
        if (phaseTimer !== undefined) clearTimeout(phaseTimer);
        phaseTimer = setTimeout(onPhaseEnd, Math.max(0, until - Date.now()));
      };

      const enterBusy = () => {
        phase = 'busy';
        if (Date.now() >= busyDeadline) finish(false);
        else armPhase(busyDeadline);
      };

      const onPhaseEnd = () => {
        if (phase === 'busy') finish(false);
        else if (busyMode && this.#state === 'running' && this.isBusy()) enterBusy();
        else finish(false);
      };

      // Runs on every progress begin and end, and on exit, because exits wake
      // the progress waiters too.
      const onProgress = () => {
        // After a fresh result, progress is no longer followed: some servers
        // report progress for the very pull this wait would re-issue.
        if (done || freshSeen) return;
        if (this.#state !== 'running') {
          // The first pass keeps its own timer, as it always has.
          if (phase !== 'first') finish(false);
          return;
        }
        const busyNow = this.isBusy();
        if (busyNow === wasBusy) return;
        wasBusy = busyNow;
        if (busyNow) {
          // Progress that starts again during the settle window is waited on.
          if (phase === 'settle') enterBusy();
          return;
        }
        const settleUntil = Math.min(Date.now() + timeoutMs, busyDeadline);
        // One re-issued pull recovers a pull that failed or ran before the
        // work finished; more could feed a loop of pull-triggered progress.
        if (!repulled) {
          repulled = true;
          startPull(settleUntil);
        }
        phase = 'settle';
        if (Date.now() >= busyDeadline) finish(false);
        else armPhase(settleUntil);
      };

      const notify = () => {
        if (done) return;
        if (!this.#hasFreshDiagnostics(key, version, syncedAt)) return;
        if (busyMode && !freshSeen) {
          // The phases end here: later reports may extend the settle below,
          // but the wait ends as fresh within one more timeoutMs.
          clearTimeout(phaseTimer);
          phaseTimer = setTimeout(() => finish(true), Math.max(0, timeoutMs));
        }
        freshSeen = true;
        if (freshTimer !== undefined) clearTimeout(freshTimer);
        freshTimer = setTimeout(() => finish(true), this.#diagnosticsSettleMs);
      };

      let waiters = this.#diagnosticWaiters.get(key);
      if (waiters === undefined) {
        waiters = new Set();
        this.#diagnosticWaiters.set(key, waiters);
      }
      waiters.add(notify);
      if (busyMode) this.#progressWaiters.add(onProgress);
      phaseTimer = setTimeout(onPhaseEnd, Math.max(0, timeoutMs));
      notify();
    });
  }

  #notifyDiagnosticWaiters(key) {
    const waiters = this.#diagnosticWaiters.get(key);
    if (waiters === undefined) return;
    for (const waiter of [...waiters]) waiter();
  }

  #mergeDiagnostics(key) {
    const merged = [];
    const push = this.#pushDiagnostics.get(key);
    if (push !== undefined) merged.push(...push.items);
    const pull = this.#pullResults.get(key);
    if (pull !== undefined) {
      for (const entry of pull.values()) merged.push(...entry.items);
    }
    const related = this.#relatedDiagnostics.get(key);
    if (related !== undefined) merged.push(...related);

    const unique = new Map();
    for (const item of merged) {
      if (!isPlainObject(item)) continue;
      const itemKey = diagnosticKey(item);
      if (!unique.has(itemKey)) unique.set(itemKey, item);
    }
    return [...unique.values()].sort(compareDiagnostics);
  }
}

function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function progressKey(token) {
  if (typeof token === 'string') return `s:${token}`;
  if (typeof token === 'number' && Number.isFinite(token)) return `n:${token}`;
  return undefined;
}

function lookupSection(settings, section) {
  if (!isPlainObject(settings)) return null;
  let current = settings;
  for (const part of section.split('.')) {
    if (!isPlainObject(current) || !Object.hasOwn(current, part)) return null;
    current = current[part];
  }
  return current === undefined ? null : current;
}
