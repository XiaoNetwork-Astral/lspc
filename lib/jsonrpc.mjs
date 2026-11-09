/**
 * JSON-RPC 2.0 transport for LSPS.
 *
 * This module owns message framing (LSP `Content-Length` headers and
 * newline-delimited JSON), request/response correlation, per-request timeouts
 * and cancellation, and the handler tables for requests the peer sends us. It
 * deliberately knows nothing about language servers, process spawning,
 * documents, capabilities, or daemon lifecycles: callers supply a Readable and
 * a Writable and interpret the JSON values themselves.
 */

import { EventEmitter } from 'node:events';

/** JSON-RPC and LSP error codes this client understands or produces. */
export const ErrorCodes = Object.freeze({
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  RequestCancelled: -32800,
  ContentModified: -32801,
});

/** An error response, either received from the peer or destined for it. */
export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

/** A request that did not receive a response before its deadline. */
export class RpcTimeoutError extends Error {
  constructor(method, timeoutMs) {
    super(`Request ${method} timed out after ${timeoutMs} ms`);
    this.name = 'RpcTimeoutError';
    this.code = 'REQUEST_TIMEOUT';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** A request rejected because its connection closed. */
export class RpcClosedError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'RpcClosedError';
    this.code = 'CONNECTION_CLOSED';
    this.reason = reason;
  }
}

/** A malformed or over-limit frame. The stream position cannot be trusted afterwards. */
export class FramingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FramingError';
  }
}

const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const HEADER_SEPARATOR_LENGTH = HEADER_SEPARATOR.length;

/** Encode one JSON-RPC message as an LSP Content-Length frame. */
export function encodeLspFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

function encodeNdjson(message) {
  return Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
}

function parseContentLength(headerText, maxMessageBytes) {
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== 'content-length') continue;
    const value = line.slice(colon + 1).trim();
    const length = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(length)) {
      throw new FramingError(`Invalid Content-Length header: ${JSON.stringify(line)}`);
    }
    if (length > maxMessageBytes) {
      throw new FramingError(`Message length ${length} exceeds the ${maxMessageBytes}-byte limit`);
    }
    return length;
  }
  throw new FramingError('Missing Content-Length header');
}

/**
 * Streaming decoder for LSP base-protocol frames. `push` accepts arbitrary
 * chunk boundaries, including splits inside a multibyte UTF-8 body.
 */
export class LspFrameDecoder {
  #buffer = Buffer.alloc(0);
  #maxHeaderBytes;
  #maxMessageBytes;

  constructor({ maxHeaderBytes = 65_536, maxMessageBytes = 16_000_000 } = {}) {
    this.#maxHeaderBytes = maxHeaderBytes;
    this.#maxMessageBytes = maxMessageBytes;
  }

  push(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const messages = [];
    for (;;) {
      const step = this.#next();
      if (!step.ready) break;
      messages.push(step.message);
    }
    return messages;
  }

  #next() {
    const separator = this.#buffer.indexOf(HEADER_SEPARATOR);
    if (separator < 0) {
      if (this.#buffer.length > this.#maxHeaderBytes) {
        throw new FramingError(
          `Header exceeded ${this.#maxHeaderBytes} bytes without a terminator`,
        );
      }
      return { ready: false };
    }
    if (separator > this.#maxHeaderBytes) {
      throw new FramingError(`Header exceeded the ${this.#maxHeaderBytes}-byte limit`);
    }
    const headerText = this.#buffer.toString('utf8', 0, separator);
    const contentLength = parseContentLength(headerText, this.#maxMessageBytes);
    const bodyStart = separator + HEADER_SEPARATOR_LENGTH;
    const bodyEnd = bodyStart + contentLength;
    if (this.#buffer.length < bodyEnd) return { ready: false };
    const body = this.#buffer.toString('utf8', bodyStart, bodyEnd);
    this.#buffer = this.#buffer.subarray(bodyEnd);
    try {
      return { ready: true, message: JSON.parse(body) };
    } catch (error) {
      throw new FramingError(`Message body is not valid JSON: ${error.message}`);
    }
  }
}

/** Streaming decoder for one JSON value per newline-terminated line. */
export class NdjsonDecoder {
  #buffer = Buffer.alloc(0);
  #maxMessageBytes;

  constructor({ maxMessageBytes = 16_000_000 } = {}) {
    this.#maxMessageBytes = maxMessageBytes;
  }

  push(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const messages = [];
    for (;;) {
      const newline = this.#buffer.indexOf(0x0a);
      if (newline < 0) {
        if (this.#buffer.length > this.#maxMessageBytes) {
          throw new FramingError(
            `Line exceeds the ${this.#maxMessageBytes}-byte limit without a newline`,
          );
        }
        break;
      }
      let line = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      if (line.length > this.#maxMessageBytes) {
        throw new FramingError(`Line exceeds the ${this.#maxMessageBytes}-byte limit`);
      }
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
      const text = line.toString('utf8');
      if (text.trim() === '') continue;
      try {
        messages.push(JSON.parse(text));
      } catch (error) {
        throw new FramingError(`Line is not valid JSON: ${error.message}`);
      }
    }
    return messages;
  }
}

function abortError(reason) {
  const message =
    reason instanceof Error
      ? reason.message
      : reason === undefined
        ? 'Request aborted'
        : String(reason);
  const error = new Error(message, { cause: reason });
  error.code = 'ABORTED';
  return error;
}

/**
 * A JSON-RPC endpoint over one readable/writable pair. Writes preserve call
 * order and honor backpressure; responses for ids we no longer track are
 * ignored so cancellations and timeouts cannot leak late results.
 */
export class Connection extends EventEmitter {
  #input;
  #output;
  #framing;
  #decoder;
  #cancelMethod;
  #pending = new Map();
  #requestHandlers = new Map();
  #notificationHandlers = new Map();
  #handledRequests = new Map();
  #fallbackRequest = undefined;
  #fallbackNotification = undefined;
  #nextId = 1;
  #closed = false;
  #closeReason = '';
  #writes = [];
  #blocked = false;
  #drainListener = undefined;
  #onData;
  #onInputEnd;
  #onInputClose;
  #onInputError;
  #onOutputError;

  constructor({
    input,
    output,
    framing = 'lsp',
    maxHeaderBytes,
    maxMessageBytes,
    cancelMethod,
  } = {}) {
    super();
    if (framing !== 'lsp' && framing !== 'ndjson') {
      throw new TypeError(`Unknown framing: ${String(framing)}`);
    }
    this.#input = input;
    this.#output = output;
    this.#framing = framing;
    this.#decoder =
      framing === 'lsp'
        ? new LspFrameDecoder({ maxHeaderBytes, maxMessageBytes })
        : new NdjsonDecoder({ maxMessageBytes });
    this.#cancelMethod =
      cancelMethod === undefined ? (framing === 'lsp' ? '$/cancelRequest' : null) : cancelMethod;

    this.#onData = (chunk) => this.#receive(chunk);
    this.#onInputEnd = () => this.close('input ended');
    this.#onInputClose = () => this.close('input closed');
    this.#onInputError = (error) => this.close(`input error: ${error.message}`);
    this.#onOutputError = (error) => this.close(`output error: ${error.message}`);

    input.on('data', this.#onData);
    input.on('end', this.#onInputEnd);
    input.on('close', this.#onInputClose);
    input.on('error', this.#onInputError);
    output.on('error', this.#onOutputError);
  }

  /** Whether the connection has closed. */
  get closed() {
    return this.#closed;
  }

  /**
   * Send a request and resolve its result.
   * @param {string} method
   * @param {unknown} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  request(method, params, { timeoutMs, signal } = {}) {
    if (this.#closed) return Promise.reject(new RpcClosedError(this.#closeReason));
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));

    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const entry = { id, method, resolve, reject, timer: undefined, signal, onAbort: undefined };
      this.#pending.set(id, entry);
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(
          () => this.#failRequest(id, new RpcTimeoutError(method, timeoutMs)),
          timeoutMs,
        );
      }
      if (signal) {
        entry.onAbort = () => this.#failRequest(id, abortError(signal.reason));
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.#write({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
    });
  }

  /** Send a notification (no id, no response expected). */
  notify(method, params) {
    this.#write({
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  /** Register the handler for a request method sent by the peer. */
  onRequest(method, handler) {
    this.#requestHandlers.set(method, handler);
  }

  /** Register the handler for a notification method sent by the peer. */
  onNotification(method, handler) {
    this.#notificationHandlers.set(method, handler);
  }

  /** Set the handler for request methods without a specific handler. */
  setFallbackRequestHandler(handler) {
    this.#fallbackRequest = handler;
  }

  /** Set the handler for notification methods without a specific handler. */
  setFallbackNotificationHandler(handler) {
    this.#fallbackNotification = handler;
  }

  /** Close once: fail pending work, stop reading, end output, and emit `close`. */
  close(reason = 'closed') {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeReason = String(reason);

    this.#input.removeListener('data', this.#onData);
    this.#input.removeListener('end', this.#onInputEnd);
    this.#input.removeListener('close', this.#onInputClose);

    if (this.#drainListener) {
      this.#output.removeListener('drain', this.#drainListener);
      this.#drainListener = undefined;
    }
    this.#blocked = false;
    this.#writes.length = 0;

    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      this.#cleanupEntry(entry);
      entry.reject(new RpcClosedError(this.#closeReason));
    }

    for (const controller of this.#handledRequests.values()) {
      controller.abort(new RpcClosedError(this.#closeReason));
    }
    this.#handledRequests.clear();

    if (!this.#output.writableEnded && !this.#output.destroyed) {
      try {
        this.#output.end();
      } catch {
        // The output was already torn down between the checks; close is still complete.
      }
    }
    this.emit('close', this.#closeReason);
  }

  #receive(chunk) {
    if (this.#closed) return;
    let messages;
    try {
      messages = this.#decoder.push(chunk);
    } catch (error) {
      const framingError =
        error instanceof FramingError ? error : new FramingError(String(error?.message ?? error));
      try {
        if (this.listenerCount('error') > 0) this.emit('error', framingError);
      } finally {
        this.close(`framing error: ${framingError.message}`);
      }
      return;
    }
    for (const message of messages) this.#dispatch(message);
  }

  #dispatch(message) {
    if (Array.isArray(message)) {
      this.#writeError(null, ErrorCodes.InvalidRequest, 'Batch requests are not supported');
      return;
    }
    if (message === null || typeof message !== 'object') return;
    const hasMethod = typeof message.method === 'string';
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    if (hasMethod && hasId) {
      this.#handleRequest(message);
      return;
    }
    if (hasMethod) {
      this.#handleNotification(message);
      return;
    }
    if (hasId) this.#handleResponse(message);
  }

  #handleRequest(message) {
    const controller = new AbortController();
    this.#handledRequests.set(message.id, controller);
    void this.#answerRequest(message, controller)
      .catch(() => {})
      .finally(() => {
        this.#handledRequests.delete(message.id);
      });
  }

  async #answerRequest(message, controller) {
    const ctx = { id: message.id, signal: controller.signal };
    try {
      const specific = this.#requestHandlers.get(message.method);
      const handler = specific ?? this.#fallbackRequest;
      if (!handler) {
        this.#writeError(
          message.id,
          ErrorCodes.MethodNotFound,
          `Unhandled method ${message.method}`,
        );
        return;
      }
      const result = specific
        ? await specific(message.params, ctx)
        : await handler(message.method, message.params, ctx);
      if (this.#closed) return;
      this.#write({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      if (this.#closed) return;
      if (controller.signal.aborted) {
        this.#writeError(message.id, ErrorCodes.RequestCancelled, 'Request cancelled');
        return;
      }
      if (error instanceof RpcError) {
        this.#writeError(message.id, error.code, error.message, error.data);
        return;
      }
      this.#writeError(message.id, ErrorCodes.InternalError, String(error?.message ?? error));
    }
  }

  #handleNotification(message) {
    if (this.#cancelMethod !== null && message.method === this.#cancelMethod) {
      const id = message.params?.id;
      const controller = this.#handledRequests.get(id);
      if (controller) controller.abort(new Error('Request cancelled by the peer'));
      return;
    }
    const handler = this.#notificationHandlers.get(message.method) ?? this.#fallbackNotification;
    if (!handler) return;
    // A notification has no response channel; a failing listener, sync or async,
    // must not kill the transport or surface as an unhandled rejection.
    try {
      const result = handler(message.params);
      if (result && typeof result.then === 'function') result.then(undefined, () => {});
    } catch {
      // Swallowed for the same reason as above.
    }
  }

  #handleResponse(message) {
    const entry = this.#pending.get(message.id);
    if (!entry) return;
    this.#pending.delete(message.id);
    this.#cleanupEntry(entry);

    const error = message.error;
    if (error !== null && typeof error === 'object') {
      entry.reject(
        new RpcError(
          error.code,
          typeof error.message === 'string' ? error.message : 'JSON-RPC error',
          error.data,
        ),
      );
      return;
    }
    if (error !== undefined && error !== null) {
      entry.reject(new RpcError(ErrorCodes.InternalError, String(error)));
      return;
    }
    entry.resolve(message.result);
  }

  #failRequest(id, error) {
    const entry = this.#pending.get(id);
    if (!entry) return;
    this.#pending.delete(id);
    this.#cleanupEntry(entry);
    if (this.#cancelMethod !== null) this.notify(this.#cancelMethod, { id });
    entry.reject(error);
  }

  #cleanupEntry(entry) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = undefined;
    }
  }

  #writeError(id, code, message, data) {
    this.#write({
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  #write(message) {
    if (this.#closed) return;
    if (this.#output.writableEnded || this.#output.destroyed) return;
    const buffer = this.#framing === 'lsp' ? encodeLspFrame(message) : encodeNdjson(message);
    this.#writes.push(buffer);
    this.#flush();
  }

  #flush() {
    if (this.#closed || this.#blocked) return;
    while (this.#writes.length > 0) {
      const buffer = this.#writes.shift();
      let accepted;
      try {
        accepted = this.#output.write(buffer);
      } catch (error) {
        this.close(`write error: ${error.message}`);
        return;
      }
      if (accepted) continue;
      this.#blocked = true;
      this.#drainListener = () => {
        this.#drainListener = undefined;
        this.#blocked = false;
        this.#flush();
      };
      this.#output.once('drain', this.#drainListener);
      return;
    }
  }
}
