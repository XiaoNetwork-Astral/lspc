/**
 * Server selection and instance management. This module owns which servers
 * exist for a file, which root each one runs at, which processes are alive,
 * and when they start, restart, go broken, or stop. It deliberately knows
 * nothing about LSP messages or how results are rendered: those belong to
 * `lsp-client.mjs` and `format.mjs`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, projectDirFor } from './config.mjs';
import { LspcError } from './errors.mjs';
import { LspClient } from './lsp-client.mjs';
import { canonicalPath, isInside, pathKey, toAbsolutePath } from './paths.mjs';
import { findExecutable, findRoot, launchPlan, localBinDirs } from './resolve.mjs';

const LAYER_RANK = Object.freeze({ builtin: 0, global: 1, project: 2 });

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = clonePlain(item);
    return copy;
  }
  return value;
}

/**
 * Merges `base` beneath `override`. Configured values always win, including a
 * whole array or a scalar, because a user's explicit value is not a default.
 */
function mergeDefaults(base, override) {
  if (!isPlainObject(base)) {
    return isPlainObject(override) ? clonePlain(override) : clonePlain(override ?? {});
  }
  if (!isPlainObject(override)) return clonePlain(base);
  const merged = clonePlain(base);
  for (const [key, value] of Object.entries(override)) {
    merged[key] = mergeDefaults(base[key], value);
  }
  return merged;
}

function describeExit(info) {
  if (info === null || info === undefined) return 'exited';
  const parts = [];
  if (info.code !== null && info.code !== undefined) parts.push(`code ${info.code}`);
  if (info.signal) parts.push(`signal ${info.signal}`);
  if (info.reason) parts.push(String(info.reason));
  return parts.length > 0 ? parts.join(', ') : 'exited';
}

/** The broken/retry clock is local time, the way a user reads it. */
function formatClock(timestamp) {
  if (!Number.isFinite(timestamp)) return 'unknown';
  const date = new Date(timestamp);
  const part = (value) => String(value).padStart(2, '0');
  return `${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`;
}

function fileLabel(file) {
  const base = path.basename(file);
  return path.extname(base).toLowerCase() || base;
}

/** LSP language ids come from the server's own extension map. */
function languageIdFor(extensionToLanguage, file) {
  const base = path.basename(file);
  if (Object.hasOwn(extensionToLanguage, base)) return extensionToLanguage[base];
  const extension = path.extname(base).toLowerCase();
  if (extension !== '' && Object.hasOwn(extensionToLanguage, extension)) {
    return extensionToLanguage[extension];
  }
  return undefined;
}

function markerPattern(marker) {
  const escaped = marker.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function markerMatches(entry, marker, platform) {
  if (typeof marker !== 'string' || marker === '') return false;
  const pattern = markerPattern(marker);
  return platform === 'win32' ? new RegExp(pattern.source, 'i').test(entry) : pattern.test(entry);
}

/**
 * `findRoot` reports only that an exclusion happened, but the status output has
 * to name the marker, so walk the same path and identify it.
 */
function excludedMarker(file, excludeMarkers, boundary, platform) {
  if (!Array.isArray(excludeMarkers) || excludeMarkers.length === 0) return null;
  const api = platform === 'win32' ? path.win32 : path.posix;
  const start = api.dirname(api.normalize(file));
  const hasBoundary = typeof boundary === 'string' && boundary !== '';
  const insideBoundary = hasBoundary && isInside(file, boundary, { platform });
  const stop = insideBoundary ? api.normalize(boundary) : api.parse(start).root || start;
  let current = start;

  for (;;) {
    let entries = [];
    try {
      entries = fs.readdirSync(current);
    } catch {
      // An unreadable directory cannot contain the marker that matched.
    }
    for (const marker of excludeMarkers) {
      for (const entry of entries) {
        if (markerMatches(entry, marker, platform)) return marker;
      }
    }
    if (pathKey(current, { platform }) === pathKey(stop, { platform })) break;
    const parent = api.dirname(current);
    if (parent === current) break;
    if (insideBoundary && !isInside(parent, boundary, { platform })) break;
    current = parent;
  }
  return null;
}

function isExplicitlyConfigured(server) {
  return Object.values(server.sources ?? {}).some(
    (layer) => layer === 'global' || layer === 'project',
  );
}

function highestSource(server) {
  let highest = 'builtin';
  for (const layer of Object.values(server.sources ?? {})) {
    if ((LAYER_RANK[layer] ?? -1) > (LAYER_RANK[highest] ?? -1)) highest = layer;
  }
  return highest;
}

function compareCandidates(left, right) {
  const group = String(left.group).localeCompare(String(right.group));
  if (group !== 0) return group;
  if (left.priority !== right.priority) return left.priority - right.priority;
  return String(left.id).localeCompare(String(right.id));
}

function matchServers(servers, file) {
  const base = path.basename(file);
  const byName = servers.filter((server) => Object.hasOwn(server.extensionToLanguage ?? {}, base));
  if (byName.length > 0) return byName;
  const extension = path.extname(base).toLowerCase();
  if (extension === '') return [];
  return servers.filter((server) => Object.hasOwn(server.extensionToLanguage ?? {}, extension));
}

function noServerError(label, file) {
  return new LspcError('NO_SERVER', `no language server is configured for ${label} files`, {
    details: [`run "lspc servers --file ${file}" to see the configured servers`],
  });
}

function hintFor(candidate) {
  return candidate.installHint || candidate.server.command;
}

function hintDetail(candidate) {
  return `${candidate.id}: ${hintFor(candidate)}`;
}

function failureNote(entry) {
  if (entry.kind === 'not-installed') {
    const hints = entry.candidates.map(hintFor).join('; ');
    return `${entry.id} is not installed: ${hints}`;
  }
  const error = entry.error;
  if (error.code === 'BROKEN') {
    const data = error.data ?? {};
    return `${entry.candidate.id} is broken until ${formatClock(data.brokenUntil)}: ${data.lastError}`;
  }
  return `${entry.candidate.id} failed to start: ${error.message}`;
}

function failureDetails(entry) {
  if (entry.kind === 'not-installed') return entry.candidates.map(hintDetail);
  const error = entry.error;
  if (error.code === 'BROKEN') {
    const data = error.data ?? {};
    return [
      `${entry.candidate.id} is broken until ${formatClock(data.brokenUntil)}: ${data.lastError}`,
    ];
  }
  return [`${entry.candidate.id} failed to start: ${error.message}`];
}

function uniqueLines(lines) {
  const seen = new Set();
  const unique = [];
  for (const line of lines) {
    if (typeof line !== 'string' || seen.has(line)) continue;
    seen.add(line);
    unique.push(line);
  }
  return unique;
}

function assertFileExists(file, original) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new LspcError('FILE_NOT_FOUND', `file not found: ${original}`);
  }
  if (!stat.isFile()) throw new LspcError('FILE_NOT_FOUND', `file not found: ${original}`);
}

export class Manager {
  #home;
  #clientVersion;
  #logDir;
  #idleServerMs;
  #brokenRetryMs;
  #restartWindowMs;
  #startClient;
  #now;
  #instances = new Map();
  #sweepTimer;

  constructor({
    home,
    clientVersion = '0.0.0',
    logDir = path.join(home ?? '', 'logs'),
    idleServerMs = 1_800_000,
    brokenRetryMs = 60_000,
    restartWindowMs = 600_000,
    sweepIntervalMs = 60_000,
    startClient = (options) => LspClient.start(options),
    now = () => Date.now(),
  } = {}) {
    if (typeof home !== 'string' || home === '') {
      throw new TypeError('Manager requires home (LSPC_HOME)');
    }
    this.#home = home;
    this.#clientVersion = clientVersion;
    this.#logDir = logDir;
    this.#idleServerMs = idleServerMs;
    this.#brokenRetryMs = brokenRetryMs;
    this.#restartWindowMs = restartWindowMs;
    this.#startClient = startClient;
    this.#now = now;

    // The sweep must never keep a short-lived process alive on its own.
    this.#sweepTimer = setInterval(() => {
      this.sweepIdle().catch(() => {});
    }, sweepIntervalMs);
    this.#sweepTimer.unref?.();
  }

  /**
   * Maps a file to its running servers, starting them lazily. Every call
   * reloads configuration; running instances keep the configuration they
   * started with, while new instances pick up edits immediately.
   */
  async clientsFor(file, { cwd = process.cwd(), projectDir, env } = {}) {
    const resolvedEnv = env ?? process.env;
    const absolute = toAbsolutePath(file, { cwd });
    const canonical = canonicalPath(absolute);
    assertFileExists(canonical, file);
    const project = this.#projectFor(cwd, projectDir);
    const config = loadConfig({
      cwd,
      projectDir: project,
      env: resolvedEnv,
      home: this.#home,
    });
    const notes = [...config.notes];

    const enabled = [...config.servers.values()].filter((server) => server.enabled);
    const matched = matchServers(enabled, canonical);
    const label = fileLabel(canonical);
    if (matched.length === 0) throw noServerError(label, file);

    const candidates = matched.map((server) =>
      this.#analyze(server, { file: canonical, projectDir: project, env: resolvedEnv }),
    );
    const outcomes = this.#selectGroups(candidates);
    const plan = this.#plan(outcomes);
    const starts = plan.filter((entry) => entry.kind === 'start');

    await Promise.all(
      starts.map(async (entry) => {
        try {
          entry.client = await this.#ensureClient(entry.candidate, {
            projectDir: project,
            env: resolvedEnv,
          });
        } catch (error) {
          entry.error = error;
        }
      }),
    );

    const clients = starts
      .filter((entry) => entry.client !== undefined)
      .map((entry) => entry.client);
    const failures = plan.filter((entry) => entry.kind === 'not-installed' || entry.error);

    if (clients.length > 0) {
      for (const entry of failures) notes.push(failureNote(entry));
      return { clients, notes };
    }

    const startFailures = starts.filter((entry) => entry.error !== undefined);
    if (startFailures.length > 0) {
      // "The first one" means the first selected candidate in group order, but
      // the details still explain every other candidate that could not run.
      const first = startFailures[0];
      const details = [...(first.error.details ?? [])];
      for (const entry of failures) {
        if (entry === first) continue;
        details.push(...failureDetails(entry));
      }
      for (const candidate of candidates) {
        if (candidate.rootError) details.push(`${candidate.id}: ${candidate.rootError}`);
      }
      if (first.error.code === 'START_FAILED') details.push(`log: ${first.candidate.logFile}`);
      throw new LspcError(first.error.code, first.error.message, {
        details: uniqueLines(details),
        data: first.error.data,
      });
    }

    if (failures.length > 0) {
      const details = [];
      for (const entry of failures) details.push(...failureDetails(entry));
      throw new LspcError('NOT_INSTALLED', `no language server is installed for ${label} files`, {
        details: uniqueLines(details),
      });
    }

    const reasons = candidates
      .filter((candidate) => candidate.rootError)
      .map((candidate) => `${candidate.id}: ${candidate.rootError}`);
    throw new LspcError('NO_SERVER', `no language server is configured for ${label} files`, {
      details: [...reasons, `run "lspc servers --file ${file}" to see the configured servers`],
    });
  }

  /** Running clients, optionally restricted to roots inside a project. */
  runningClients({ projectDir } = {}) {
    const clients = [];
    const boundary =
      typeof projectDir === 'string' && projectDir !== ''
        ? canonicalPath(toAbsolutePath(projectDir, { platform: process.platform }))
        : undefined;
    for (const record of this.#instances.values()) {
      if (record.client?.state !== 'running') continue;
      if (
        boundary !== undefined &&
        !isInside(record.root, boundary, { platform: process.platform })
      ) {
        continue;
      }
      clients.push(record.client);
    }
    return clients;
  }

  /**
   * One view of every configured server and every known instance. Without a
   * file this is inventory; with a file it is the decision for that file.
   */
  async status({ cwd = process.cwd(), projectDir, env, file } = {}) {
    const resolvedEnv = env ?? process.env;
    const project = this.#projectFor(cwd, projectDir);
    const config = loadConfig({
      cwd,
      projectDir: project,
      env: resolvedEnv,
      home: this.#home,
    });
    const notes = [...config.notes];
    const all = [...config.servers.values()];
    const enabled = all.filter((server) => server.enabled);
    const disabled = all.filter((server) => !server.enabled);

    if (file === undefined) {
      const servers = enabled.map((server) =>
        this.#serverStatus(server, {
          file: undefined,
          root: project,
          projectDir: project,
          env: resolvedEnv,
          candidate: undefined,
        }),
      );
      return {
        servers,
        disabled: disabled.map((server) => server.id),
        notes,
      };
    }

    const canonical = canonicalPath(toAbsolutePath(file, { cwd }));
    const enabledMatched = matchServers(enabled, canonical);
    const disabledMatched = matchServers(disabled, canonical);
    const candidates = new Map(
      enabledMatched.map((server) => [
        server,
        this.#analyze(server, { file: canonical, projectDir: project, env: resolvedEnv }),
      ]),
    );
    const selected = new Set();
    for (const outcome of this.#selectGroups([...candidates.values()])) {
      for (const candidate of outcome.chosen) selected.add(candidate);
    }
    const enabledSet = new Set(enabledMatched);
    const disabledSet = new Set(disabledMatched);

    const servers = [];
    for (const server of all) {
      if (enabledSet.has(server)) {
        servers.push(
          this.#serverStatus(server, {
            file: canonical,
            root: candidates.get(server).root,
            projectDir: project,
            env: resolvedEnv,
            candidate: candidates.get(server),
            selected: selected.has(candidates.get(server)),
          }),
        );
      } else if (disabledSet.has(server)) {
        servers.push(
          this.#serverStatus(server, {
            file: canonical,
            root: project,
            projectDir: project,
            env: resolvedEnv,
            candidate: undefined,
            disabledReason: 'disabled',
          }),
        );
      }
    }

    return {
      servers,
      disabled: disabled.map((server) => server.id),
      notes,
    };
  }

  /** Shuts matching instances down and forgets any broken state for them. */
  async restart(serverId) {
    const records = [...this.#instances.values()].filter(
      (record) => serverId === undefined || record.id === serverId,
    );
    let shutDown = 0;
    await Promise.all(
      records.map(async (record) => {
        if (record.client?.state === 'running') shutDown += 1;
        await this.#shutdownRecord(record);
      }),
    );
    return shutDown;
  }

  /** Stops instances unused for at least `idleServerMs`; they start lazily again. */
  async sweepIdle() {
    const now = this.#now();
    const tasks = [];
    for (const record of [...this.#instances.values()]) {
      const client = record.client;
      if (client === undefined) continue;
      if (now - record.lastUsed >= this.#idleServerMs) {
        if (client.state === 'running') tasks.push(this.#shutdownRecord(record));
        else this.#instances.delete(record.key);
      }
    }
    await Promise.all(tasks);
  }

  /** Shuts everything down and stops the background sweep. */
  async stopAll() {
    if (this.#sweepTimer !== undefined) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    const records = [...this.#instances.values()];
    await Promise.all(records.map((record) => this.#shutdownRecord(record)));
  }

  // --- internals -----------------------------------------------------------

  #projectFor(cwd, projectDir) {
    const absoluteCwd = toAbsolutePath(cwd ?? process.cwd(), { platform: process.platform });
    const project =
      typeof projectDir === 'string' && projectDir !== ''
        ? toAbsolutePath(projectDir, { cwd: absoluteCwd })
        : projectDirFor(absoluteCwd);
    return canonicalPath(project);
  }

  #logFileFor(id, root) {
    const digest = crypto.createHash('sha256').update(pathKey(root)).digest('hex').slice(0, 8);
    return path.join(this.#logDir, `${id}-${digest}.log`);
  }

  /** Resolves one server's root, executable, and selection inputs. */
  #analyze(server, { file, projectDir, env }) {
    const workspaceFolder =
      typeof server.workspaceFolder === 'string' && server.workspaceFolder !== ''
        ? canonicalPath(toAbsolutePath(server.workspaceFolder, { cwd: server.configDir }))
        : null;

    let root = null;
    let rootError = null;
    if (workspaceFolder !== null) {
      root = workspaceFolder;
    } else if (typeof server.resolveRoot === 'function') {
      const resolved = server.resolveRoot(file, {
        boundary: projectDir,
        platform: process.platform,
      });
      if (typeof resolved === 'string' && resolved !== '') {
        root = canonicalPath(toAbsolutePath(resolved, { cwd: projectDir }));
      } else {
        rootError = 'no root marker found';
      }
    } else {
      const result = findRoot(file, {
        markers: server.rootMarkers ?? [],
        excludeMarkers: server.excludeMarkers ?? [],
        boundary: projectDir,
        strict: server.strictRoot === true,
        platform: process.platform,
      });
      if (result.root === null) {
        if (result.excluded) {
          const marker =
            excludedMarker(file, server.excludeMarkers, projectDir, process.platform) ??
            'exclude marker';
          rootError = `excluded by ${marker}`;
        } else {
          rootError = 'no root marker found';
        }
      } else {
        root = canonicalPath(result.root);
      }
    }

    const execRoot = root ?? projectDir;
    const extraDirs = server.localBin
      ? localBinDirs(server.localBin, {
          root: execRoot,
          projectDir,
          env,
          platform: process.platform,
        })
      : [];
    const executable = findExecutable(server.command, {
      env,
      cwd: execRoot,
      extraDirs,
      platform: process.platform,
    });

    return {
      server,
      id: server.id,
      group: server.group ?? server.id,
      priority: server.priority ?? 0,
      explicit: isExplicitlyConfigured(server),
      root,
      rootError,
      workspaceFolder: workspaceFolder ?? undefined,
      executable,
      installHint: server.installHint ?? '',
      selected: false,
      chosenId: null,
      logFile: this.#logFileFor(server.id, execRoot),
    };
  }

  /** Groups alternatives and marks the members that should start for a file. */
  #selectGroups(candidates) {
    const applicable = candidates.filter((candidate) => candidate.root !== null);
    applicable.sort(compareCandidates);
    const groups = new Map();
    for (const candidate of applicable) {
      if (!groups.has(candidate.group)) groups.set(candidate.group, []);
      groups.get(candidate.group).push(candidate);
    }

    const outcomes = [];
    for (const [group, members] of groups) {
      const available = members.filter((candidate) => candidate.executable !== null);
      const chosen = [];
      if (available.length > 0) {
        chosen.push(available[0]);
        for (const candidate of available.slice(1)) {
          if (candidate.explicit) chosen.push(candidate);
        }
      }
      for (const candidate of members) {
        candidate.selected = chosen.includes(candidate);
        candidate.chosenId = chosen[0]?.id ?? null;
      }
      outcomes.push({ group, members, chosen, unavailable: available.length === 0 });
    }
    return outcomes;
  }

  /** Flattens group outcomes into ordered start and unavailability entries. */
  #plan(outcomes) {
    const plan = [];
    for (const outcome of outcomes) {
      if (outcome.unavailable) {
        plan.push({
          kind: 'not-installed',
          id: outcome.members[0].id,
          candidates: outcome.members,
          group: outcome.group,
        });
        continue;
      }
      for (const candidate of outcome.members) {
        if (candidate.selected) {
          plan.push({ kind: 'start', candidate });
        } else if (candidate.executable === null && candidate.explicit) {
          plan.push({
            kind: 'not-installed',
            id: candidate.id,
            candidates: [candidate],
            group: candidate.group,
          });
        }
      }
    }
    return plan;
  }

  async #ensureClient(candidate, { projectDir, env }) {
    const key = `${candidate.id}\0${pathKey(candidate.root)}`;
    const now = this.#now();
    let record = this.#instances.get(key);

    if (record !== undefined) {
      if (record.client?.state === 'running') {
        record.lastUsed = now;
        return record.client;
      }
      if (record.startPromise !== undefined) {
        record.lastUsed = now;
        return record.startPromise;
      }
      if (record.brokenUntil > now) throw this.#brokenError(record);
      if (record.brokenUntil !== 0) {
        // The retry window elapsed; forget the failed generation and try again.
        record.brokenUntil = 0;
        record.lastError = '';
        record.client = undefined;
      } else if (record.client !== undefined && record.client.state !== 'running') {
        const restarts = this.#recentRestarts(record, now);
        if (candidate.server.restartOnCrash && restarts.length < candidate.server.maxRestarts) {
          record.restarts = [...restarts, now];
          record.client = undefined;
        } else {
          this.#markBroken(record, record.lastError || describeExit(record.client.exitInfo), now);
          throw this.#brokenError(record);
        }
      }
    } else {
      record = {
        key,
        id: candidate.id,
        root: candidate.root,
        logFile: candidate.logFile,
        client: undefined,
        startPromise: undefined,
        lastUsed: now,
        restarts: [],
        brokenUntil: 0,
        lastError: '',
        shuttingDown: false,
      };
      this.#instances.set(key, record);
    }

    record.lastUsed = now;
    const promise = this.#startRecord(record, candidate, { projectDir, env });
    record.startPromise = promise;
    try {
      const client = await promise;
      record.startPromise = undefined;
      return client;
    } catch (error) {
      record.startPromise = undefined;
      const failure =
        error instanceof LspcError && error.code === 'START_FAILED'
          ? error
          : new LspcError('START_FAILED', error?.message ?? String(error), {
              details: error instanceof LspcError ? error.details : [],
              cause: error instanceof Error ? error : undefined,
            });
      this.#markBroken(record, failure.message, this.#now());
      record.client = undefined;
      throw failure;
    }
  }

  async #startRecord(record, candidate, { projectDir, env }) {
    const server = candidate.server;
    const prepared =
      server.prepare?.({
        root: candidate.root,
        projectDir,
        env,
        platform: process.platform,
        home: this.#home,
      }) ?? {};

    const preparedEnv = isPlainObject(prepared.env) ? prepared.env : {};
    const configuredEnv = isPlainObject(server.env) ? server.env : {};
    const childEnv = { ...env, ...preparedEnv, ...configuredEnv };
    const mergedInitializationOptions = mergeDefaults(
      prepared.initializationOptions,
      server.initializationOptions,
    );
    // `initialize` omits initializationOptions when there is nothing to send;
    // an empty object is not the same as absent for several servers.
    const initializationOptions =
      Object.keys(mergedInitializationOptions).length > 0 ? mergedInitializationOptions : undefined;
    const settings = mergeDefaults(prepared.settings, server.settings);
    const args =
      Array.isArray(prepared.args) && server.sources?.args === 'builtin'
        ? prepared.args
        : server.args;

    // Logs are best effort: a home that cannot hold them must not stop a server.
    try {
      fs.mkdirSync(this.#logDir, { recursive: true });
    } catch {
      // The server's log writer ignores the same failure.
    }
    const launch = launchPlan(candidate.executable, args);
    const client = await this.#startClient({
      id: server.id,
      root: candidate.root,
      launch,
      env: childEnv,
      initializationOptions,
      settings,
      workspaceFolder: candidate.workspaceFolder,
      startupTimeout: server.startupTimeout,
      requestTimeout: server.requestTimeout,
      shutdownTimeout: server.shutdownTimeout,
      diagnosticsSettleMs: server.diagnosticsSettleMs,
      logFile: record.logFile,
      clientVersion: this.#clientVersion,
      languageId: (file) => languageIdFor(server.extensionToLanguage, file),
    });

    record.shuttingDown = false;
    record.client = client;
    record.brokenUntil = 0;
    record.lastError = '';
    client.diagnosticsEnabled = server.diagnostics !== false;
    client.on('exit', (info) => this.#recordExit(record, client, info));
    if (client.state !== 'running') this.#recordExit(record, client, client.exitInfo);
    return client;
  }

  #recordExit(record, client, info) {
    if (record.shuttingDown) return;
    if (record.client !== client) return;
    record.lastError = describeExit(info);
    record.exitInfo = info;
  }

  #recentRestarts(record, now) {
    const cutoff = now - this.#restartWindowMs;
    return record.restarts.filter((timestamp) => timestamp > cutoff);
  }

  #markBroken(record, lastError, now) {
    record.brokenUntil = now + this.#brokenRetryMs;
    record.lastError = lastError || 'unknown error';
  }

  #brokenError(record) {
    const id = record.id;
    const until = record.brokenUntil;
    const lastError = record.lastError || 'unknown error';
    return new LspcError('BROKEN', `${id} is broken at ${record.root}: ${lastError}`, {
      details: [
        `last error: ${lastError}`,
        `next retry: ${formatClock(until)}`,
        `run "lspc restart ${id}" to retry now`,
      ],
      data: { serverId: id, root: record.root, brokenUntil: until, lastError },
    });
  }

  async #shutdownRecord(record) {
    record.shuttingDown = true;
    if (record.startPromise !== undefined) {
      try {
        await record.startPromise;
      } catch {
        // A failed start already leaves the record broken; shutdown still
        // removes that memory because the caller asked for a clean instance.
      }
    }
    const client = record.client;
    record.client = undefined;
    record.startPromise = undefined;
    this.#instances.delete(record.key);
    if (client !== undefined) {
      try {
        await client.shutdown();
      } catch {
        // Shutdown is best-effort: the process may already be gone.
      }
    }
  }

  #serverStatus(server, { file, root, projectDir, env, candidate, selected, disabledReason }) {
    let executable;
    if (candidate !== undefined) {
      executable = candidate.executable;
    } else {
      const extraDirs = server.localBin
        ? localBinDirs(server.localBin, {
            root,
            projectDir,
            env,
            platform: process.platform,
          })
        : [];
      executable = findExecutable(server.command, {
        env,
        cwd: root,
        extraDirs,
        platform: process.platform,
      });
    }

    const view = {
      id: server.id,
      name: server.name,
      group: server.group ?? server.id,
      enabled: server.enabled !== false,
      source: highestSource(server),
      executable: executable ?? null,
      installHint: server.installHint ?? '',
    };
    if (file !== undefined) view.applies = selected === true;
    if (disabledReason !== undefined) {
      view.reason = disabledReason;
    } else if (candidate !== undefined) {
      if (candidate.rootError) view.reason = candidate.rootError;
      else if (candidate.executable === null) view.reason = 'not installed';
      else if (!candidate.selected) {
        view.reason = `group ${candidate.group}: ${candidate.chosenId} chosen`;
      }
    }
    view.instances = [...this.#instances.values()]
      .filter((record) => record.id === server.id)
      .map((record) => this.#instanceStatus(record));
    return view;
  }

  #instanceStatus(record) {
    const client = record.client;
    const running = client?.state === 'running';
    const now = this.#now();
    const broken = !running && record.brokenUntil > now;
    return {
      root: record.root,
      pid: client?.pid ?? null,
      state: broken ? 'broken' : running ? 'running' : 'exited',
      startedAt: client?.startedAt ?? null,
      openDocuments: client?.openDocumentCount ?? 0,
      progress: client?.progressTitles() ?? [],
      restarts: record.restarts.length,
      logFile: record.logFile,
      brokenUntil: broken ? record.brokenUntil : null,
      lastError: record.lastError || null,
    };
  }
}
