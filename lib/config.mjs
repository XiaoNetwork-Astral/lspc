/**
 * Configuration loading. This module owns LSPC_HOME and project discovery,
 * layer loading and merging, validation, variable substitution, and project
 * trust records. It does not resolve executables, build launch plans, or start
 * servers; those concerns live in `resolve.mjs` and the manager.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspcError } from './errors.mjs';
import { canonicalPath, pathKey, toAbsolutePath } from './paths.mjs';
import { BUILTIN_SERVERS } from './servers.mjs';

const MAX_TIMEOUT = 2147483647;

const SERVER_KEYS = new Set([
  'command',
  'args',
  'extensionToLanguage',
  'transport',
  'env',
  'initializationOptions',
  'settings',
  'workspaceFolder',
  'startupTimeout',
  'shutdownTimeout',
  'requestTimeout',
  'restartOnCrash',
  'maxRestarts',
  'diagnostics',
  'diagnosticsSettleMs',
  'rootMarkers',
  'excludeMarkers',
  'strictRoot',
  'disabled',
  'group',
  'priority',
  'installHint',
]);

const TOP_LEVEL_KEYS = new Set(['$schema', 'servers']);

const DEFAULTS = Object.freeze({
  startupTimeout: 60000,
  shutdownTimeout: 5000,
  requestTimeout: 60000,
  restartOnCrash: true,
  maxRestarts: 3,
  diagnostics: true,
  diagnosticsSettleMs: 150,
  transport: 'stdio',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(file, jsonPath, problem) {
  throw new LspcError('CONFIG_ERROR', `${file}: ${jsonPath}: ${problem}`);
}

function childPath(parent, key) {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item);
    return copy;
  }
  return value;
}

function isExtensionKey(key) {
  if (key === '' || key === '.' || key === '..') return false;
  if (/[\\/]/.test(key)) return false;
  if (/[*?<>|"\0]/.test(key)) return false;
  if (key.startsWith('.')) return key.length > 1;
  return true;
}

function isTimeout(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT;
}

function isDelay(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT;
}

/** LSPC_HOME is explicit when set; otherwise it sits beside the user's home. */
export function lspcHome({ env = process.env, homedir = os.homedir() } = {}) {
  if (typeof env?.LSPC_HOME === 'string' && env.LSPC_HOME !== '') return env.LSPC_HOME;
  return path.join(homedir, '.lspc');
}

/** Finds the project boundary used for config and root detection. */
export function projectDirFor(cwd, { explicit } = {}) {
  const platform = process.platform;
  const start = toAbsolutePath(cwd ?? process.cwd(), { platform });
  if (typeof explicit === 'string' && explicit !== '') {
    return toAbsolutePath(explicit, { cwd: start, platform });
  }

  let current = start;
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

// ---------------------------------------------------------------------------
// Validation

function validateTopLevel(data, file) {
  if (!isPlainObject(data)) fail(file, '$', 'expected a JSON object');
  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_KEYS.has(key)) fail(file, childPath('$', key), `unknown key "${key}"`);
  }
  if ('$schema' in data && typeof data.$schema !== 'string') {
    fail(file, '$.$schema', 'must be a string');
  }
  if ('servers' in data && !isPlainObject(data.servers)) {
    fail(file, '$.servers', 'must be an object');
  }
}

function validateMarkers(value, { file, jsonPath, label }) {
  const plural = `${label}s`;
  if (!Array.isArray(value)) fail(file, jsonPath, `must be an array of ${plural}`);
  const hasTiers = value.some((marker) => Array.isArray(marker));
  const hasFlatMarkers = value.some((marker) => typeof marker === 'string');
  if (hasTiers && hasFlatMarkers) {
    fail(file, jsonPath, `must be either a flat array of ${plural} or an array of tiers`);
  }
  value.forEach((marker, index) => {
    const markerPath = `${jsonPath}[${index}]`;
    if (typeof marker === 'string') {
      if (marker === '') fail(file, markerPath, `${plural} must not be empty`);
      return;
    }
    if (Array.isArray(marker)) {
      marker.forEach((inner, innerIndex) => {
        if (typeof inner !== 'string' || inner === '') {
          fail(file, `${markerPath}[${innerIndex}]`, `${plural} must not be empty`);
        }
      });
      return;
    }
    fail(file, markerPath, `must be a ${label} or an array of ${plural}`);
  });
}

function validateServerEntry(entry, { file, jsonPath, newId }) {
  if (!isPlainObject(entry)) fail(file, jsonPath, 'must be an object');

  for (const key of Object.keys(entry)) {
    if (!SERVER_KEYS.has(key)) fail(file, childPath(jsonPath, key), `unknown key "${key}"`);
  }

  if (newId && !('command' in entry)) {
    fail(file, childPath(jsonPath, 'command'), 'missing required field "command"');
  }
  if (newId && !('extensionToLanguage' in entry)) {
    fail(
      file,
      childPath(jsonPath, 'extensionToLanguage'),
      'missing required field "extensionToLanguage"',
    );
  }

  if ('command' in entry && (typeof entry.command !== 'string' || entry.command === '')) {
    fail(file, childPath(jsonPath, 'command'), 'must be a non-empty string');
  }

  if ('args' in entry) {
    if (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== 'string')) {
      fail(file, childPath(jsonPath, 'args'), 'must be an array of strings');
    }
  }

  if ('extensionToLanguage' in entry) {
    const map = entry.extensionToLanguage;
    const mapPath = childPath(jsonPath, 'extensionToLanguage');
    if (!isPlainObject(map)) fail(file, mapPath, 'must be an object');
    const keys = Object.keys(map);
    if (newId && keys.length === 0) fail(file, mapPath, 'must define at least one extension');
    for (const key of keys) {
      if (!isExtensionKey(key)) {
        fail(file, childPath(mapPath, key), 'must start with "." or be a plain file name');
      }
      if (typeof map[key] !== 'string' || map[key] === '') {
        fail(file, childPath(mapPath, key), 'must map to a non-empty language id');
      }
    }
  }

  if ('rootMarkers' in entry) {
    validateMarkers(entry.rootMarkers, {
      file,
      jsonPath: childPath(jsonPath, 'rootMarkers'),
      label: 'root marker',
    });
  }

  if ('excludeMarkers' in entry) {
    const markerPath = childPath(jsonPath, 'excludeMarkers');
    if (
      !Array.isArray(entry.excludeMarkers) ||
      entry.excludeMarkers.some((marker) => typeof marker !== 'string' || marker === '')
    ) {
      fail(file, markerPath, 'must be an array of non-empty marker names');
    }
  }

  for (const key of ['strictRoot', 'restartOnCrash', 'diagnostics', 'disabled']) {
    if (key in entry && typeof entry[key] !== 'boolean') {
      fail(file, childPath(jsonPath, key), 'must be a boolean');
    }
  }

  if ('transport' in entry) {
    if (typeof entry.transport !== 'string') {
      fail(file, childPath(jsonPath, 'transport'), 'must be "stdio"');
    }
    if (entry.transport !== 'stdio') {
      fail(
        file,
        childPath(jsonPath, 'transport'),
        `"${entry.transport}" is not supported; only "stdio" is allowed`,
      );
    }
  }

  if ('env' in entry) {
    const envPath = childPath(jsonPath, 'env');
    if (!isPlainObject(entry.env)) fail(file, envPath, 'must be an object');
    for (const [key, value] of Object.entries(entry.env)) {
      if (key === '') fail(file, envPath, 'environment names must not be empty');
      if (typeof value !== 'string') {
        fail(file, childPath(envPath, key), 'must be a string');
      }
    }
  }

  for (const key of ['initializationOptions', 'settings']) {
    if (key in entry && !isPlainObject(entry[key])) {
      fail(file, childPath(jsonPath, key), 'must be an object');
    }
  }

  if ('workspaceFolder' in entry) {
    const workspaceFolder = entry.workspaceFolder;
    if (
      workspaceFolder !== null &&
      (typeof workspaceFolder !== 'string' || workspaceFolder === '')
    ) {
      fail(file, childPath(jsonPath, 'workspaceFolder'), 'must be a non-empty string or null');
    }
  }

  for (const key of ['startupTimeout', 'shutdownTimeout', 'requestTimeout']) {
    if (key in entry && !isTimeout(entry[key])) {
      fail(
        file,
        childPath(jsonPath, key),
        `must be a positive integer no greater than ${MAX_TIMEOUT}`,
      );
    }
  }

  if ('maxRestarts' in entry && !isDelay(entry.maxRestarts)) {
    fail(
      file,
      childPath(jsonPath, 'maxRestarts'),
      `must be a non-negative integer no greater than ${MAX_TIMEOUT}`,
    );
  }

  if ('diagnosticsSettleMs' in entry && !isDelay(entry.diagnosticsSettleMs)) {
    fail(
      file,
      childPath(jsonPath, 'diagnosticsSettleMs'),
      `must be a non-negative integer no greater than ${MAX_TIMEOUT}`,
    );
  }

  if ('priority' in entry && !Number.isInteger(entry.priority)) {
    fail(file, childPath(jsonPath, 'priority'), 'must be an integer');
  }

  if ('group' in entry && (typeof entry.group !== 'string' || entry.group === '')) {
    fail(file, childPath(jsonPath, 'group'), 'must be a non-empty string');
  }
  if ('installHint' in entry && typeof entry.installHint !== 'string') {
    fail(file, childPath(jsonPath, 'installHint'), 'must be a string');
  }
}

// ---------------------------------------------------------------------------
// Variable substitution

function substituteString(value, { file, jsonPath, env, home, projectDir, configDir }) {
  return value.replace(/\$\{([^}]*)\}/g, (whole, name) => {
    switch (name) {
      case 'LSPC_HOME':
        return home;
      case 'LSPC_PROJECT_DIR':
      case 'CLAUDE_PROJECT_DIR':
        return projectDir;
      case 'LSPC_CONFIG_DIR':
      case 'CLAUDE_PLUGIN_ROOT':
        return configDir;
      default:
        break;
    }
    if (name.startsWith('env:') && name.length > 4) {
      const variable = name.slice(4);
      return env?.[variable] ?? '';
    }
    fail(file, jsonPath, `unknown variable "${whole}"`);
  });
}

function substituteValue(value, context, jsonPath) {
  if (typeof value === 'string') return substituteString(value, { ...context, jsonPath });
  if (Array.isArray(value)) {
    return value.map((item, index) => substituteValue(item, context, `${jsonPath}[${index}]`));
  }
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = substituteValue(item, context, childPath(jsonPath, key));
    }
    return copy;
  }
  return value;
}

function substituteEntry(entry, context) {
  const jsonPath = context.jsonPath;
  if (typeof entry.command === 'string') {
    entry.command = substituteString(entry.command, {
      ...context,
      jsonPath: childPath(jsonPath, 'command'),
    });
  }
  if (Array.isArray(entry.args)) {
    entry.args = entry.args.map((arg, index) =>
      substituteString(arg, { ...context, jsonPath: `${childPath(jsonPath, 'args')}[${index}]` }),
    );
  }
  if (typeof entry.workspaceFolder === 'string') {
    entry.workspaceFolder = substituteString(entry.workspaceFolder, {
      ...context,
      jsonPath: childPath(jsonPath, 'workspaceFolder'),
    });
  }
  if (isPlainObject(entry.env)) {
    const envPath = childPath(jsonPath, 'env');
    for (const [key, value] of Object.entries(entry.env)) {
      entry.env[key] = substituteString(value, {
        ...context,
        jsonPath: childPath(envPath, key),
      });
    }
  }
  for (const key of ['initializationOptions', 'settings']) {
    if (isPlainObject(entry[key])) {
      entry[key] = substituteValue(entry[key], context, childPath(jsonPath, key));
    }
  }
}

// ---------------------------------------------------------------------------
// Resolved servers

const RUNTIME_FIELDS = Object.freeze([
  'startupTimeout',
  'shutdownTimeout',
  'requestTimeout',
  'restartOnCrash',
  'maxRestarts',
  'diagnostics',
  'transport',
]);

function resolvedDefaults(disabled) {
  return {
    startupTimeout: DEFAULTS.startupTimeout,
    shutdownTimeout: DEFAULTS.shutdownTimeout,
    requestTimeout: DEFAULTS.requestTimeout,
    restartOnCrash: DEFAULTS.restartOnCrash,
    maxRestarts: DEFAULTS.maxRestarts,
    diagnostics: DEFAULTS.diagnostics,
    diagnosticsSettleMs: DEFAULTS.diagnosticsSettleMs,
    transport: DEFAULTS.transport,
    disabled,
    enabled: !disabled,
  };
}

function createBuiltinResolved(entry, home) {
  const disabled = entry.defaultDisabled === true;
  const resolved = {
    id: entry.id,
    name: entry.name,
    group: entry.group,
    priority: entry.priority ?? 0,
    command: entry.command,
    args: cloneValue(entry.args ?? []),
    extensionToLanguage: cloneValue(entry.extensionToLanguage),
    rootMarkers: cloneValue(entry.rootMarkers ?? []),
    excludeMarkers: cloneValue(entry.excludeMarkers ?? []),
    strictRoot: entry.strictRoot ?? false,
    installHint: entry.installHint ?? '',
    env: cloneValue(entry.env ?? {}),
    initializationOptions: cloneValue(entry.initializationOptions ?? {}),
    settings: cloneValue(entry.settings ?? {}),
    workspaceFolder: entry.workspaceFolder ?? null,
    ...resolvedDefaults(disabled),
    diagnosticsSettleMs: entry.diagnosticsSettleMs ?? DEFAULTS.diagnosticsSettleMs,
    defaultDisabled: entry.defaultDisabled === true,
    sources: {},
    configDir: home,
  };
  if (entry.localBin !== undefined) resolved.localBin = entry.localBin;
  if (entry.prepare !== undefined) resolved.prepare = entry.prepare;
  if (entry.resolveRoot !== undefined) resolved.resolveRoot = entry.resolveRoot;

  for (const key of Object.keys(resolved)) {
    if (key === 'sources' || key === 'enabled' || key === 'configDir') continue;
    resolved.sources[key] = 'builtin';
  }
  return resolved;
}

function createCustomResolved(id, entry, layer, configDir) {
  const disabled = entry.disabled === true;
  const resolved = {
    id,
    name: id,
    group: entry.group ?? id,
    priority: entry.priority ?? 0,
    command: entry.command,
    args: cloneValue(entry.args ?? []),
    extensionToLanguage: cloneValue(entry.extensionToLanguage ?? {}),
    rootMarkers: cloneValue(entry.rootMarkers ?? []),
    excludeMarkers: cloneValue(entry.excludeMarkers ?? []),
    strictRoot: entry.strictRoot ?? false,
    installHint: entry.installHint ?? '',
    env: cloneValue(entry.env ?? {}),
    initializationOptions: cloneValue(entry.initializationOptions ?? {}),
    settings: cloneValue(entry.settings ?? {}),
    workspaceFolder: entry.workspaceFolder ?? null,
    ...resolvedDefaults(disabled),
    diagnosticsSettleMs: entry.diagnosticsSettleMs ?? DEFAULTS.diagnosticsSettleMs,
    defaultDisabled: false,
    sources: {},
    configDir,
  };
  // The defaults above are only fallbacks: a new server's own runtime settings
  // (timeouts, restart policy, diagnostics, transport) must survive.
  for (const key of RUNTIME_FIELDS) {
    if (entry[key] !== undefined) resolved[key] = cloneValue(entry[key]);
  }
  // Defaults are not layer values, so only fields the file actually supplied
  // are recorded here; a later layer fills in the rest.
  for (const key of Object.keys(entry)) resolved.sources[key] = layer;
  return resolved;
}

function applyLayerEntry(server, entry, layer, configDir) {
  for (const [key, value] of Object.entries(entry)) {
    server[key] = cloneValue(value);
    server.sources[key] = layer;
  }
  server.configDir = configDir;
  server.enabled = server.disabled !== true;
}

// ---------------------------------------------------------------------------
// Files and trust

function trustRecordPath(home) {
  return path.join(home, 'trust.json');
}

function readTrustRecords(home) {
  try {
    const text = fs.readFileSync(trustRecordPath(home), 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(text);
    return isPlainObject(data) ? data : {};
  } catch {
    return {};
  }
}

function writeTrustRecords(home, records) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(trustRecordPath(home), `${JSON.stringify(records, null, 2)}\n`);
}

function trustKeyFor(file) {
  return pathKey(canonicalPath(toAbsolutePath(file, { platform: process.platform })));
}

function digestFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resolvedHome(home) {
  return typeof home === 'string' && home !== '' ? home : lspcHome();
}

/** Records the file's current content as trusted, creating the home directory. */
export function trustProjectConfig(file, { home } = {}) {
  const target = toAbsolutePath(file, { platform: process.platform });
  const digest = digestFile(target);
  const key = trustKeyFor(target);
  const records = readTrustRecords(resolvedHome(home));
  records[key] = { sha256: digest, trustedAt: new Date().toISOString() };
  writeTrustRecords(resolvedHome(home), records);
  return records[key];
}

/** Removes a trust record. Returns whether a record existed. */
export function revokeTrust(file, { home } = {}) {
  const key = trustKeyFor(toAbsolutePath(file, { platform: process.platform }));
  const directory = resolvedHome(home);
  const records = readTrustRecords(directory);
  if (!(key in records)) return false;
  delete records[key];
  writeTrustRecords(directory, records);
  return true;
}

/** Trust is valid only while the file's bytes still match the record. */
export function isTrusted(file, { home } = {}) {
  const target = toAbsolutePath(file, { platform: process.platform });
  const record = readTrustRecords(resolvedHome(home))[trustKeyFor(target)];
  if (!isPlainObject(record) || typeof record.sha256 !== 'string') return false;
  try {
    return record.sha256 === digestFile(target);
  } catch {
    return false;
  }
}

function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw new LspcError('CONFIG_ERROR', `${file}: ${error.message}`);
  }

  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new LspcError('CONFIG_ERROR', `${file}: ${error.message}`);
  }
}

function applyConfigFile({ file, layer, servers, env, home, projectDir, platform }) {
  const data = readJsonFile(file);
  if (data === undefined) return false;
  validateTopLevel(data, file);

  const configDir = path.dirname(file);
  for (const [id, rawEntry] of Object.entries(data.servers ?? {})) {
    if (id === '') fail(file, '$.servers', 'server ids must not be empty');
    const jsonPath = childPath('$.servers', id);
    const newId = !servers.has(id);
    validateServerEntry(rawEntry, { file, jsonPath, newId });

    const entry = cloneValue(rawEntry);
    substituteEntry(entry, { file, jsonPath, env, home, projectDir, configDir, platform });

    const existing = servers.get(id);
    if (existing === undefined) {
      servers.set(id, createCustomResolved(id, entry, layer, configDir));
    } else {
      applyLayerEntry(existing, entry, layer, configDir);
    }
  }
  return true;
}

/**
 * Loads the built-in catalog and the global/project layers. The project layer
 * is skipped with a note until its bytes match a trust record.
 */
export function loadConfig({
  cwd = process.cwd(),
  projectDir,
  env = process.env,
  home,
  platform = process.platform,
} = {}) {
  const resolvedProjectDir =
    typeof projectDir === 'string' && projectDir !== ''
      ? toAbsolutePath(projectDir, { cwd, platform })
      : projectDirFor(cwd);
  const resolvedHomeDir = toAbsolutePath(
    typeof home === 'string' && home !== '' ? home : lspcHome({ env }),
    { cwd, platform },
  );

  const servers = new Map();
  for (const entry of BUILTIN_SERVERS) {
    servers.set(entry.id, createBuiltinResolved(entry, resolvedHomeDir));
  }

  const files = [];
  const notes = [];

  const globalFile = path.join(resolvedHomeDir, 'config.json');
  const globalLoaded = applyConfigFile({
    file: globalFile,
    layer: 'global',
    servers,
    env,
    home: resolvedHomeDir,
    projectDir: resolvedProjectDir,
    platform,
  });
  files.push(
    globalLoaded
      ? { path: globalFile, layer: 'global', loaded: true }
      : { path: globalFile, layer: 'global', loaded: false, reason: 'not found' },
  );

  const projectFile = path.join(resolvedProjectDir, '.lspc.json');
  if (!fs.existsSync(projectFile)) {
    files.push({ path: projectFile, layer: 'project', loaded: false, reason: 'not found' });
  } else if (!isTrusted(projectFile, { home: resolvedHomeDir })) {
    files.push({ path: projectFile, layer: 'project', loaded: false, reason: 'not trusted' });
    notes.push(`${projectFile} is not trusted; run "lspc trust" to use it`);
  } else {
    applyConfigFile({
      file: projectFile,
      layer: 'project',
      servers,
      env,
      home: resolvedHomeDir,
      projectDir: resolvedProjectDir,
      platform,
    });
    files.push({ path: projectFile, layer: 'project', loaded: true });
  }

  return { servers, files, notes };
}
