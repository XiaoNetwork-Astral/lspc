/**
 * Unit tests for the JSON-RPC transport: both framings, correlation, handler
 * error mapping, timeouts, cancellation, backpressure, and close behavior.
 * They deliberately use in-memory streams; spawned-server integration lives in
 * fake-lsp-server.test.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  Connection,
  ErrorCodes,
  FramingError,
  LspFrameDecoder,
  NdjsonDecoder,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
  encodeLspFrame,
} from '../lib/jsonrpc.mjs';

function createPair(t, options = {}) {
  const toConnection = new PassThrough();
  const fromConnection = new PassThrough();
  const framing = options.framing ?? 'lsp';
  const connection = new Connection({
    input: toConnection,
    output: fromConnection,
    ...options,
  });
  const decoder = framing === 'lsp' ? new LspFrameDecoder() : new NdjsonDecoder();
  const received = [];
  const waiters = [];

  fromConnection.on('data', (chunk) => {
    for (const message of decoder.push(chunk)) {
      received.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });

  t.after(() => connection.close('test complete'));

  return {
    connection,
    received,
    send(message) {
      const frame =
        framing === 'lsp'
          ? encodeLspFrame(message)
          : Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
      toConnection.write(frame);
    },
    endInput() {
      toConnection.end();
    },
    writeRaw(chunk) {
      toConnection.write(chunk);
    },
    waitFor(predicate, timeoutMs = 2000) {
      const found = received.find(predicate);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject, timer: undefined };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('timed out waiting for a peer message'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

test('encodeLspFrame prefixes the utf-8 byte length of the JSON body', () => {
  const message = { jsonrpc: '2.0', method: 'x', params: { text: 'é' } };
  const body = JSON.stringify(message);
  assert.equal(
    encodeLspFrame(message).toString('utf8'),
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
});

test('LspFrameDecoder reassembles a multibyte message split at every byte boundary', () => {
  const message = {
    jsonrpc: '2.0',
    method: 'textDocument/hover',
    params: { text: 'héllo 世界 🚀' },
  };
  const frame = encodeLspFrame(message);
  for (let cut = 0; cut <= frame.length; cut++) {
    const decoder = new LspFrameDecoder();
    const messages = [
      ...decoder.push(frame.subarray(0, cut)),
      ...decoder.push(frame.subarray(cut)),
    ];
    assert.deepEqual(messages, [message]);
  }
});

test('LspFrameDecoder reassembles a multibyte message delivered one byte at a time', () => {
  const message = { jsonrpc: '2.0', id: 1, result: { text: 'naïve 世界 🚀' } };
  const frame = encodeLspFrame(message);
  const decoder = new LspFrameDecoder();
  const messages = [];
  for (let index = 0; index < frame.length; index++) {
    messages.push(...decoder.push(frame.subarray(index, index + 1)));
  }
  assert.deepEqual(messages, [message]);
});

test('LspFrameDecoder returns several frames from one chunk and ignores extra headers', () => {
  const first = Buffer.from(
    `content-length: 7\r\nContent-Type: application/vscode-jsonrpc\r\n\r\n{"a":1}`,
    'utf8',
  );
  const second = encodeLspFrame({ b: 2 });
  const decoder = new LspFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.concat([first, second])), [{ a: 1 }, { b: 2 }]);
});

test('LspFrameDecoder rejects a header section over the byte limit without a terminator', () => {
  const decoder = new LspFrameDecoder({ maxHeaderBytes: 32 });
  assert.throws(
    () => decoder.push(Buffer.from(`X-Fill: ${'a'.repeat(40)}`, 'ascii')),
    FramingError,
  );
});

test('LspFrameDecoder rejects a terminated header section over the byte limit', () => {
  const decoder = new LspFrameDecoder({ maxHeaderBytes: 32 });
  const frame = Buffer.from(`Content-Length: 2\r\nX-Fill: ${'a'.repeat(40)}\r\n\r\n{}`, 'ascii');
  assert.throws(() => decoder.push(frame), FramingError);
});

test('LspFrameDecoder rejects a declared body over the message byte limit', () => {
  const decoder = new LspFrameDecoder({ maxMessageBytes: 4 });
  assert.throws(() => decoder.push(encodeLspFrame({ big: true })), FramingError);
});

test('LspFrameDecoder rejects a missing or invalid Content-Length header', () => {
  assert.throws(
    () => new LspFrameDecoder().push(Buffer.from('X-Test: 1\r\n\r\n{}', 'ascii')),
    FramingError,
  );
  assert.throws(
    () => new LspFrameDecoder().push(Buffer.from('Content-Length: nope\r\n\r\n{}', 'ascii')),
    FramingError,
  );
});

test('LspFrameDecoder rejects a body that is not valid JSON', () => {
  const body = 'not json';
  const frame = Buffer.from(`Content-Length: ${body.length}\r\n\r\n${body}`, 'utf8');
  assert.throws(() => new LspFrameDecoder().push(frame), FramingError);
});

test('NdjsonDecoder reads CRLF lines, blank lines, and a final line without a newline', () => {
  const decoder = new NdjsonDecoder();
  assert.deepEqual(decoder.push(Buffer.from('{"id":1}\r\n\r\n{"id":2}\n', 'utf8')), [
    { id: 1 },
    { id: 2 },
  ]);
  assert.deepEqual(decoder.push(Buffer.from('{"id":3}', 'utf8')), []);
  assert.deepEqual(decoder.push(Buffer.from('\n', 'utf8')), [{ id: 3 }]);
});

test('NdjsonDecoder tolerates a value split across chunks', () => {
  const decoder = new NdjsonDecoder();
  assert.deepEqual(decoder.push(Buffer.from('{"text":"hé', 'utf8')), []);
  assert.deepEqual(decoder.push(Buffer.from('llo 世界"}\r', 'utf8')), []);
  assert.deepEqual(decoder.push(Buffer.from('\n', 'utf8')), [{ text: 'héllo 世界' }]);
});

test('NdjsonDecoder rejects an over-limit line and invalid JSON', () => {
  assert.throws(
    () => new NdjsonDecoder({ maxMessageBytes: 4 }).push(Buffer.from('{"a":1}\n', 'utf8')),
    FramingError,
  );
  assert.throws(
    () => new NdjsonDecoder({ maxMessageBytes: 4 }).push(Buffer.from('12345', 'utf8')),
    FramingError,
  );
  assert.throws(() => new NdjsonDecoder().push(Buffer.from('not json\n', 'utf8')), FramingError);
});

test('correlates interleaved responses by id regardless of arrival order', async (t) => {
  const pair = createPair(t);
  const first = pair.connection.request('first', {});
  const second = pair.connection.request('second', {});
  const firstMessage = await pair.waitFor((message) => message.method === 'first');
  const secondMessage = await pair.waitFor((message) => message.method === 'second');

  pair.send({ jsonrpc: '2.0', id: secondMessage.id, result: 'second result' });
  pair.send({ jsonrpc: '2.0', id: firstMessage.id, result: 'first result' });

  assert.equal(await first, 'first result');
  assert.equal(await second, 'second result');
});

test('rejects a request with RpcError when the peer returns an error response', async (t) => {
  const pair = createPair(t);
  const pending = pair.connection.request('explode', {});
  const request = await pair.waitFor((message) => message.method === 'explode');
  pair.send({
    jsonrpc: '2.0',
    id: request.id,
    error: { code: ErrorCodes.InvalidParams, message: 'bad params', data: { field: 'x' } },
  });

  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.code, ErrorCodes.InvalidParams);
    assert.equal(error.message, 'bad params');
    assert.deepEqual(error.data, { field: 'x' });
    return true;
  });
});

test('ignores a response for an unknown id and keeps serving later requests', async (t) => {
  const pair = createPair(t);
  pair.send({ jsonrpc: '2.0', id: 999, result: 'stray' });
  const pending = pair.connection.request('after', {});
  const request = await pair.waitFor((message) => message.method === 'after');
  pair.send({ jsonrpc: '2.0', id: request.id, result: 'ok' });
  assert.equal(await pending, 'ok');
});

test('maps a thrown RpcError to that error response', async (t) => {
  const pair = createPair(t);
  pair.connection.onRequest('fail', () => {
    throw new RpcError(ErrorCodes.InvalidParams, 'nope', { field: 'x' });
  });
  pair.send({ jsonrpc: '2.0', id: 7, method: 'fail', params: {} });

  const response = await pair.waitFor((message) => message.id === 7);
  assert.deepEqual(response.error, {
    code: ErrorCodes.InvalidParams,
    message: 'nope',
    data: { field: 'x' },
  });
});

test('maps a thrown plain Error to an InternalError response with its message', async (t) => {
  const pair = createPair(t);
  pair.connection.onRequest('fail', () => {
    throw new Error('handler exploded');
  });
  pair.send({ jsonrpc: '2.0', id: 8, method: 'fail', params: {} });

  const response = await pair.waitFor((message) => message.id === 8);
  assert.deepEqual(response.error, {
    code: ErrorCodes.InternalError,
    message: 'handler exploded',
  });
});

test('answers an unhandled request with MethodNotFound by default', async (t) => {
  const pair = createPair(t);
  pair.send({ jsonrpc: '2.0', id: 5, method: 'missing/method', params: {} });

  const response = await pair.waitFor((message) => message.id === 5);
  assert.equal(response.error.code, ErrorCodes.MethodNotFound);
  assert.equal(response.error.message, 'Unhandled method missing/method');
});

test('routes requests through the fallback handler when no specific handler exists', async (t) => {
  const pair = createPair(t);
  pair.connection.setFallbackRequestHandler((method, params, ctx) => ({
    method,
    params,
    id: ctx.id,
  }));
  pair.send({ jsonrpc: '2.0', id: 6, method: 'fallback/method', params: { a: 1 } });

  const response = await pair.waitFor((message) => message.id === 6);
  assert.deepEqual(response.result, {
    method: 'fallback/method',
    params: { a: 1 },
    id: 6,
  });
});

test('dispatches notifications to their handler', async (t) => {
  const pair = createPair(t);
  const seen = new Promise((resolve) => {
    pair.connection.onNotification('note', (params) => resolve(params));
  });
  pair.send({ jsonrpc: '2.0', method: 'note', params: { text: 'hello' } });
  assert.deepEqual(await seen, { text: 'hello' });
});

test('times out a request and sends $/cancelRequest to the peer', async (t) => {
  const pair = createPair(t);
  const pending = pair.connection.request('slow', { a: 1 }, { timeoutMs: 50 });
  const rejected = assert.rejects(pending, (error) => {
    assert.ok(error instanceof RpcTimeoutError);
    assert.equal(error.code, 'REQUEST_TIMEOUT');
    assert.equal(error.method, 'slow');
    assert.equal(error.timeoutMs, 50);
    return true;
  });

  const request = await pair.waitFor((message) => message.method === 'slow');
  const cancel = await pair.waitFor((message) => message.method === '$/cancelRequest');
  await rejected;
  assert.deepEqual(cancel.params, { id: request.id });
});

test('aborting a request rejects with ABORTED and sends $/cancelRequest', async (t) => {
  const pair = createPair(t);
  const controller = new AbortController();
  const pending = pair.connection.request('slow', {}, { signal: controller.signal });
  const request = await pair.waitFor((message) => message.method === 'slow');

  controller.abort(new Error('caller gave up'));

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'ABORTED');
    assert.equal(error.message, 'caller gave up');
    return true;
  });
  const cancel = await pair.waitFor((message) => message.method === '$/cancelRequest');
  assert.deepEqual(cancel.params, { id: request.id });
});

test('peer cancellation aborts the handler signal and answers RequestCancelled', async (t) => {
  const pair = createPair(t);
  let handlerSignal;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  pair.connection.onRequest('work', (params, ctx) => {
    handlerSignal = ctx.signal;
    started();
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted handler')), {
        once: true,
      });
    });
  });

  pair.send({ jsonrpc: '2.0', id: 9, method: 'work', params: {} });
  await entered;
  pair.send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 9 } });

  const response = await pair.waitFor((message) => message.id === 9);
  assert.equal(handlerSignal.aborted, true);
  assert.equal(response.error.code, ErrorCodes.RequestCancelled);
});

test('close rejects pending requests and emits close once with the reason', async (t) => {
  const pair = createPair(t);
  const pending = pair.connection.request('never', {});
  await pair.waitFor((message) => message.method === 'never');
  const rejection = assert.rejects(
    pending,
    (error) => error instanceof RpcClosedError && error.reason === 'test reason',
  );
  const reasons = [];
  pair.connection.on('close', (reason) => reasons.push(reason));

  pair.connection.close('test reason');

  await rejection;
  assert.equal(pair.connection.closed, true);
  pair.connection.close('ignored reason');
  assert.deepEqual(reasons, ['test reason']);
  await assert.rejects(
    pair.connection.request('after'),
    (error) => error instanceof RpcClosedError && error.reason === 'test reason',
  );
});

test('an input end closes the connection with a descriptive reason', async (t) => {
  const pair = createPair(t);
  const closed = new Promise((resolve) => pair.connection.once('close', resolve));
  pair.endInput();
  assert.match(await closed, /input ended/);
  assert.equal(pair.connection.closed, true);
});

test('a framing error emits error and closes the connection', async (t) => {
  const pair = createPair(t);
  const pending = pair.connection.request('never', {});
  await pair.waitFor((message) => message.method === 'never');
  const rejection = assert.rejects(pending, RpcClosedError);
  const errorEvent = new Promise((resolve) => pair.connection.once('error', resolve));
  const closeEvent = new Promise((resolve) => pair.connection.once('close', resolve));

  pair.writeRaw(Buffer.from('Content-Length: nope\r\n\r\n{}', 'ascii'));

  const error = await errorEvent;
  assert.ok(error instanceof FramingError);
  assert.match(await closeEvent, /framing error/);
  await rejection;
});

test('replies to a JSON-RPC batch with InvalidRequest', async (t) => {
  const pair = createPair(t);
  pair.send([{ jsonrpc: '2.0', id: 1, method: 'x', params: {} }]);
  const response = await pair.waitFor((message) => message.id === null);
  assert.equal(response.error.code, ErrorCodes.InvalidRequest);
});

test('writes messages in call order while the output applies backpressure', (t) => {
  const output = new EventEmitter();
  output.writes = [];
  output.writableEnded = false;
  output.destroyed = false;
  output.write = (buffer) => {
    output.writes.push(buffer);
    return false;
  };
  output.end = () => {
    output.writableEnded = true;
  };

  const connection = new Connection({ input: new PassThrough(), output });
  t.after(() => connection.close('test complete'));

  connection.notify('first', {});
  connection.notify('second', {});
  assert.equal(output.writes.length, 1);

  output.emit('drain');
  assert.equal(output.writes.length, 2);

  const decoder = new LspFrameDecoder();
  const messages = output.writes.flatMap((chunk) => decoder.push(chunk));
  assert.deepEqual(
    messages.map((message) => message.method),
    ['first', 'second'],
  );
});

test('ndjson framing correlates responses and sends no cancellation by default', async (t) => {
  const pair = createPair(t, { framing: 'ndjson' });
  const pending = pair.connection.request('ping', { a: 1 });
  const request = await pair.waitFor((message) => message.method === 'ping');
  pair.send({ jsonrpc: '2.0', id: request.id, result: 'pong' });
  assert.equal(await pending, 'pong');

  await assert.rejects(
    pair.connection.request('slow', {}, { timeoutMs: 20 }),
    (error) => error instanceof RpcTimeoutError,
  );
  assert.equal(
    pair.received.some((message) => message.method === '$/cancelRequest'),
    false,
  );
});

test('an async notification handler that rejects causes no unhandled rejection and keeps the connection usable', async (t) => {
  const { connection, send, waitFor } = createPair(t);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  connection.onNotification('fail/async', async () => {
    throw new Error('listener failed');
  });
  connection.onRequest('ping', () => 'pong');

  send({ jsonrpc: '2.0', method: 'fail/async', params: {} });
  send({ jsonrpc: '2.0', id: 7, method: 'ping' });
  const reply = await waitFor((message) => message.id === 7);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(reply.result, 'pong');
  assert.deepEqual(unhandled, []);
  assert.equal(connection.closed, false);
});
