/**
 * Test doubles for lib/operations.mjs.
 *
 * This module owns two things:
 * - `StubManager`, the manager interface from the j6 brief over a per-file map
 *   of clients, with optional thrown errors, a hand-written status object, and
 *   restart results.
 * - `createFixture`, which makes a temp directory and starts real `LspClient`
 *   instances against `fake-lsp-server.mjs`, shutting every one down after the
 *   test.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LspsError } from '../../lib/errors.mjs';
import { LspClient } from '../../lib/lsp-client.mjs';
import { pathKey } from '../../lib/paths.mjs';

const fakeServerPath = fileURLToPath(new URL('./fake-lsp-server.mjs', import.meta.url));

/** Reads the fake server's JSONL trace, tolerating a not-yet-created file. */
export function readTrace(tracePath) {
  let text;
  try {
    text = fs.readFileSync(tracePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

/** Returns the requests of one method that a fake server received. */
export function traceMessages(client, method) {
  return client
    .trace()
    .filter((event) => event.dir === 'in' && event.message?.method === method)
    .map((event) => event.message);
}

export class StubManager {
  #files = new Map();
  #running = [];
  #status;
  #restart;
  clientsForCalls = [];
  runningCalls = [];
  statusCalls = [];
  restartCalls = [];

  /** Maps `file` to the clients a real manager would return for it. */
  setFile(file, clients, notes = []) {
    this.#files.set(pathKey(path.resolve(file)), { clients, notes });
    return this;
  }

  /** Makes `clientsFor(file)` throw, for NO_SERVER-style tests. */
  setError(file, error) {
    this.#files.set(pathKey(path.resolve(file)), { error });
    return this;
  }

  setRunning(clients) {
    this.#running = clients;
    return this;
  }

  setStatus(status) {
    this.#status = status;
    return this;
  }

  /** A function receives the status context; a number is the restart count. */
  setRestart(restart) {
    this.#restart = restart;
    return this;
  }

  async clientsFor(file, context) {
    this.clientsForCalls.push({ file, context });
    const entry = this.#files.get(pathKey(path.resolve(file)));
    if (entry === undefined) {
      throw new LspsError('NO_SERVER', `No language server applies to ${file}`);
    }
    if (entry.error !== undefined) throw entry.error;
    return { clients: entry.clients, notes: [...entry.notes] };
  }

  runningClients(context) {
    this.runningCalls.push(context);
    return this.#running;
  }

  async status(context) {
    this.statusCalls.push(context);
    if (typeof this.#status === 'function') return this.#status(context);
    if (this.#status === undefined) throw new Error('StubManager.status was not configured');
    return this.#status;
  }

  async restart(serverId) {
    this.restartCalls.push(serverId);
    if (typeof this.#restart === 'function') return this.#restart(serverId);
    return this.#restart ?? 0;
  }
}

/**
 * Creates a temp project directory plus a manager stub. Servers started via
 * `server()` use that directory as their root and are shut down in `t.after`.
 */
export async function createFixture(t) {
  const created = await fsp.mkdtemp(path.join(os.tmpdir(), 'lsps-'));
  // On Windows os.tmpdir() can be an 8.3 short path; canonicalPath() expands
  // it, so the fixture root must be the real path or file keys will not match.
  const dir = await fsp.realpath(created);
  const clients = [];
  const manager = new StubManager();

  t.after(async () => {
    for (const client of clients) {
      try {
        await client.shutdown();
      } catch {
        // The test already observed whatever failure mattered to it.
      }
    }
    await fsp.rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    manager,

    path(name) {
      return path.join(dir, name);
    },

    async write(name, text) {
      const file = path.join(dir, name);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, text, 'utf8');
      return file;
    },

    async read(name) {
      return fsp.readFile(path.join(dir, name), 'utf8');
    },

    /**
     * Starts a real LspClient over the fake server. Each call gets its own
     * config and trace file so two servers can answer differently.
     */
    async server(config = {}, { id = 'fake', group, root = dir, clientOptions = {} } = {}) {
      const index = clients.length;
      const configPath = path.join(dir, `fake-config-${index}.json`);
      const tracePath = path.join(dir, `fake-trace-${index}.jsonl`);
      await fsp.writeFile(configPath, JSON.stringify(config), 'utf8');

      const env = {
        ...process.env,
        LSPS_FAKE_CONFIG: configPath,
        LSPS_FAKE_TRACE: tracePath,
      };
      const client = await LspClient.start({
        id,
        root,
        launch: { file: process.execPath, args: [fakeServerPath] },
        env,
        clientVersion: '0.1.0',
        ...clientOptions,
      });
      if (group !== undefined) client.group = group;
      client.trace = () => readTrace(tracePath);
      clients.push(client);
      return client;
    },
  };
}
