/**
 * High-level LSPC operations. This module owns the command logic that runs
 * inside the daemon: resolving `file:line:column` and `--symbol` addresses,
 * fanning a request out to every applicable language server, merging and
 * normalizing what comes back, and turning it into CLI text, rendered by
 * lib/format.mjs.
 *
 * It never touches process state and never throws: `execute()` turns expected
 * failures into the `error: CODE: message` stderr form and an exit code.
 */

import fs from 'node:fs';

import { ExitCodes, LspcError, exitCodeFor } from './errors.mjs';
import {
  canonicalPath,
  displayPath,
  isMissingPath,
  parseLocation,
  pathKey,
  toAbsolutePath,
  uriToPath,
} from './paths.mjs';
import {
  columnToUtf16,
  excerpt,
  findIdentifier,
  splitLines,
  stripBom,
  utf16ToColumn,
} from './text.mjs';
import {
  flattenHoverContents,
  formatCalls,
  formatDefinition,
  formatDiagnostics,
  formatError,
  formatHover,
  formatReferences,
  formatRestart,
  formatServers,
  formatSymbols,
  formatWorkspaceSymbols,
  renderOutput,
  severityRank,
  symbolKindName,
} from './format.mjs';

const DEFAULT_LIMIT = 50;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 5_000;
// Upper bound on how long one diagnostics command waits for busy servers,
// counted from the start of the command. Common agent hosts stop a command
// after two minutes, so the limit stays below that.
const DIAGNOSTICS_BUSY_LIMIT_MS = 90_000;
const READINESS_TIMEOUT_MS = 15_000;
// Only a young instance is waited for; an old busy one is presumably doing
// incremental work that the request can share.
const INDEXING_FRESH_MS = 120_000;

const POSITION_COMMANDS = Object.freeze({
  definition: {
    feature: 'definition',
    method: 'textDocument/definition',
    empty: 'No definition found.',
  },
  'type-definition': {
    feature: 'typeDefinition',
    method: 'textDocument/typeDefinition',
    empty: 'No type definition found.',
  },
  implementation: {
    feature: 'implementation',
    method: 'textDocument/implementation',
    empty: 'No implementation found.',
    readiness: true,
  },
  references: {
    feature: 'references',
    method: 'textDocument/references',
    readiness: true,
  },
  hover: {
    feature: 'hover',
    method: 'textDocument/hover',
  },
});

// --- small shared helpers -------------------------------------------------

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === 'object') return [value];
  return [];
}

function badLocation(message, details) {
  return new LspcError('BAD_LOCATION', message, { details });
}

function normalizeOptions(raw = {}) {
  const occurrence = raw.occurrence === undefined ? 1 : Number(raw.occurrence);
  if (!Number.isInteger(occurrence) || occurrence < 1) {
    throw new LspcError('USAGE', '--occurrence must be a positive integer');
  }

  const limit = raw.limit === undefined ? DEFAULT_LIMIT : Number(raw.limit);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new LspcError('USAGE', '--limit must be a non-negative integer');
  }

  let depth;
  if (raw.depth !== undefined) {
    depth = Number(raw.depth);
    if (!Number.isInteger(depth) || depth < 1) {
      throw new LspcError('USAGE', '--depth must be a positive integer');
    }
  }

  let timeout;
  if (raw.timeout !== undefined) {
    timeout = Number(raw.timeout);
    if (!Number.isInteger(timeout) || timeout < 0) {
      throw new LspcError('USAGE', '--timeout must be a non-negative integer');
    }
  }

  let readinessTimeoutMs = READINESS_TIMEOUT_MS;
  if (raw.readinessTimeoutMs !== undefined) {
    readinessTimeoutMs = Number(raw.readinessTimeoutMs);
    if (!Number.isInteger(readinessTimeoutMs) || readinessTimeoutMs < 0) {
      throw new LspcError('USAGE', 'readiness timeout must be a non-negative integer');
    }
  }

  // Internal option for tests, like readinessTimeoutMs: no CLI flag sets it.
  let diagnosticsBusyLimitMs = DIAGNOSTICS_BUSY_LIMIT_MS;
  if (raw.diagnosticsBusyLimitMs !== undefined) {
    diagnosticsBusyLimitMs = Number(raw.diagnosticsBusyLimitMs);
    if (!Number.isInteger(diagnosticsBusyLimitMs) || diagnosticsBusyLimitMs < 0) {
      throw new LspcError('USAGE', 'diagnostics busy limit must be a non-negative integer');
    }
  }

  let severity;
  if (raw.severity !== undefined) {
    severity = String(raw.severity).toLowerCase();
    if (severityRank(severity) === undefined) {
      throw new LspcError('USAGE', '--severity must be one of error, warning, info, hint');
    }
  }

  return {
    symbol: raw.symbol === undefined ? undefined : String(raw.symbol),
    occurrence,
    limit,
    depth,
    timeout,
    readinessTimeoutMs,
    diagnosticsBusyLimitMs,
    excludeDeclaration: raw.excludeDeclaration === true,
    outgoing: raw.outgoing === true,
    both: raw.both === true,
    severity,
    file: raw.file === undefined ? undefined : String(raw.file),
    language: raw.language === undefined ? undefined : String(raw.language),
  };
}

function createContext(manager, request) {
  const cwd = request.cwd ?? process.cwd();
  return {
    manager,
    request,
    command: request.command,
    cwd,
    projectDir: request.projectDir ?? cwd,
    env: request.env ?? {},
    positionals: Array.isArray(request.positionals) ? request.positionals : [],
    options: normalizeOptions(request.options ?? {}),
    notes: [],
    // One cache per command: target files are read once and every column
    // conversion in the result uses the same text.
    textCache: new Map(),
  };
}

function managerContext(ctx) {
  return { cwd: ctx.cwd, projectDir: ctx.projectDir, env: ctx.env };
}

function requestOptions(ctx) {
  return ctx.options.timeout === undefined ? {} : { timeoutMs: ctx.options.timeout };
}

/** The clients for `file`, with the manager's notes carried into the result. */
async function clientsForFile(ctx, file) {
  const found = await ctx.manager.clientsFor(file, managerContext(ctx));
  ctx.notes.push(...(found.notes ?? []));
  return found.clients ?? [];
}

function parseSpec(ctx) {
  const spec = ctx.positionals[0];
  if (typeof spec !== 'string' || spec === '') {
    throw new LspcError('USAGE', `${ctx.command} requires a location or file`);
  }
  return parseLocationSpec(spec);
}

/** Parses a location argument, mapping its syntax error to BAD_LOCATION. */
function parseLocationSpec(spec) {
  try {
    return parseLocation(spec);
  } catch (error) {
    // LocationError is not an LspcError; convert it here so execute() maps it
    // to the BAD_LOCATION exit code instead of reporting INTERNAL.
    throw badLocation(error.message);
  }
}

/**
 * Resolves a location without asking a server. A bare `--symbol` with no line
 * is left undefined, so the server finds the symbol after the clients are known.
 */
function localPosition(ctx, parsed, file) {
  if (ctx.options.symbol !== undefined && parsed.line === undefined) return undefined;
  return resolveLocalPosition(ctx, parsed, file);
}

function resolveFilePath(fileSpec, cwd) {
  try {
    return canonicalPath(toAbsolutePath(fileSpec, { cwd }));
  } catch (error) {
    if (error?.code === 'BAD_LOCATION') throw badLocation(error.message);
    throw error;
  }
}

function readSource(file, cwd) {
  try {
    return stripBom(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (isMissingPath(error) || error.code === 'EISDIR') {
      throw new LspcError('FILE_NOT_FOUND', `File not found: ${displayPath(file, cwd)}`);
    }
    throw error;
  }
}

function pathFromUri(uri) {
  if (typeof uri !== 'string') return null;
  let file;
  try {
    file = uriToPath(uri);
  } catch {
    return null;
  }
  if (file === null || file === undefined) return null;
  try {
    return canonicalPath(file);
  } catch {
    return null;
  }
}

// --- address resolution ---------------------------------------------------

/**
 * Resolves a line-based location locally. With `--symbol` the identifier is
 * searched in the line (1-based code-point columns); otherwise the column is
 * converted from code points to the UTF-16 offset the LSP request needs.
 */
function resolveLocalPosition(ctx, parsed, file) {
  const display = displayPath(file, ctx.cwd);
  if (parsed.line === undefined) {
    throw badLocation(`location ${display} has no column`, ['add :COL or --symbol NAME']);
  }

  const lines = splitLines(readSource(file, ctx.cwd));
  const line = lines[parsed.line - 1];
  if (line === undefined) {
    throw badLocation(`line ${parsed.line} is outside ${display}`, [
      `the file has ${lines.length} line(s)`,
    ]);
  }

  if (ctx.options.symbol !== undefined) {
    const offset = findIdentifier(line, ctx.options.symbol, ctx.options.occurrence);
    if (offset < 0) {
      const occurrence =
        ctx.options.occurrence > 1 ? ` (occurrence ${ctx.options.occurrence})` : '';
      throw new LspcError(
        'SYMBOL_NOT_FOUND',
        `symbol "${ctx.options.symbol}"${occurrence} not found on ${display}:${parsed.line}`,
        { details: [`line: ${excerpt(line, 160)}`] },
      );
    }
    return { line: parsed.line - 1, character: offset };
  }

  if (parsed.column === undefined) {
    throw badLocation(`location ${display}:${parsed.line} has no column`, [
      'add :COL or --symbol NAME',
    ]);
  }
  return { line: parsed.line - 1, character: columnToUtf16(line, parsed.column) };
}

/** Finds `--symbol` through documentSymbol and returns its selection start. */
async function resolveSymbolPosition(ctx, clients, file) {
  const supporting = clients.filter((client) => client.supports('documentSymbol'));
  if (supporting.length === 0) throw unsupportedError(clients, 'documentSymbol');

  const client = supporting[0];
  const synced = await prepareClient(client, file);
  const result = await client.request(
    'textDocument/documentSymbol',
    { textDocument: { uri: synced.uri } },
    requestOptions(ctx),
  );

  const candidates = collectSymbolCandidates(ctx, client, file, result);
  const exact = candidates.filter((candidate) => candidate.name === ctx.options.symbol);
  const matches =
    exact.length > 0
      ? exact
      : candidates.filter(
          (candidate) => candidate.name.toLowerCase() === ctx.options.symbol.toLowerCase(),
        );

  if (matches.length === 0) return firstUsePosition(ctx, file);
  if (matches.length > 1) {
    throw new LspcError(
      'AMBIGUOUS_SYMBOL',
      `symbol "${ctx.options.symbol}" is ambiguous in ${displayPath(file, ctx.cwd)}`,
      {
        details: matches.map(
          (match) => `${match.kindName} ${match.name} ${match.line}:${match.column}`,
        ),
      },
    );
  }
  return matches[0].position;
}

/**
 * Fallback for `path --symbol NAME` when the file declares no NAME: an
 * imported or global name is still a useful anchor, so use its K-th whole
 * identifier occurrence in the file (an import line resolves to the source).
 */
function firstUsePosition(ctx, file) {
  const name = ctx.options.symbol;
  const wanted = ctx.options.occurrence;
  const display = displayPath(file, ctx.cwd);
  const lines = splitLines(readSource(file, ctx.cwd));
  let seen = 0;
  for (let index = 0; index < lines.length; index += 1) {
    for (let nth = 1; ; nth += 1) {
      const offset = findIdentifier(lines[index], name, nth);
      if (offset < 0) break;
      seen += 1;
      if (seen === wanted) {
        const column = utf16ToColumn(lines[index], offset);
        ctx.notes.push(`${display} declares no "${name}"; using its use at ${index + 1}:${column}`);
        return { line: index, character: offset };
      }
    }
  }
  const occurrence = wanted > 1 ? ` (occurrence ${wanted})` : '';
  throw new LspcError('SYMBOL_NOT_FOUND', `symbol "${name}"${occurrence} not found in ${display}`);
}

function collectSymbolCandidates(ctx, client, file, result) {
  const candidates = [];
  const add = (node, range) => {
    if (!range?.start) return;
    candidates.push({
      name: typeof node.name === 'string' ? node.name : '',
      kindName: symbolKindName(node.kind),
      line: range.start.line + 1,
      column: columnFor(ctx, client, file, range.start),
      position: { line: range.start.line, character: range.start.character },
    });
  };

  const walk = (nodes) => {
    for (const node of nodes) {
      if (node === null || typeof node !== 'object') continue;
      if (node.location !== undefined) add(node, node.location?.range);
      else add(node, node.selectionRange ?? node.range);
      walk(Array.isArray(node.children) ? node.children : []);
    }
  };
  walk(toArray(result));
  return candidates;
}

// --- per-client plumbing --------------------------------------------------

async function prepareClient(client, file) {
  await client.refreshOpenDocuments();
  if (file === undefined) return undefined;
  return client.sync(file);
}

async function waitForReadiness(ctx, client) {
  if (!client.isBusy()) return;
  if (Date.now() - client.startedAt >= INDEXING_FRESH_MS) return;

  const { ready, titles } = await client.waitUntilReady({
    timeoutMs: ctx.options.readinessTimeoutMs,
  });
  if (!ready) {
    ctx.notes.push(
      `${client.id} is still indexing (${titles.join(', ')}); results may be incomplete`,
    );
  }
}

function unsupportedError(clients, feature) {
  const ids = clients.map((client) => client.id).join(', ') || 'no server';
  return new LspcError('UNSUPPORTED', `${ids} does not support ${feature}`);
}

/**
 * Runs `task` on every client that supports `feature`. One failure among
 * several becomes a note; when every client fails the first error is thrown.
 */
async function runOnClients(ctx, clients, feature, file, task, { readiness = false } = {}) {
  const supporting = clients.filter((client) => client.supports(feature));
  if (supporting.length === 0) throw unsupportedError(clients, feature);

  const values = [];
  const failures = [];
  for (const client of supporting) {
    try {
      const synced = await prepareClient(client, file);
      if (readiness) await waitForReadiness(ctx, client);
      values.push({ client, value: await task(client, synced) });
    } catch (error) {
      failures.push({ client, error });
    }
  }

  if (values.length === 0) throw failures[0].error;
  for (const { client, error } of failures) {
    ctx.notes.push(`${client.id}: ${error.code ?? 'INTERNAL'}: ${error.message}`);
  }
  return values;
}

// --- text and location normalization --------------------------------------

/**
 * Returns the line table for `file`, preferring the text the issuing client
 * last sent (it may be ahead of disk) and reading the file only once.
 */
function documentInfo(ctx, client, file) {
  const key = pathKey(file);
  if (ctx.textCache.has(key)) return ctx.textCache.get(key);

  let text;
  if (client && typeof client.documentText === 'function') {
    try {
      text = client.documentText(file);
    } catch {
      text = undefined;
    }
  }
  if (text === undefined) {
    try {
      text = stripBom(fs.readFileSync(file, 'utf8'));
    } catch {
      text = null;
    }
  }

  const info = text === null ? null : { lines: splitLines(text) };
  ctx.textCache.set(key, info);
  return info;
}

/** Start and end of an LSP range; a missing range reads as the origin. */
function boundsOf(range) {
  const start = range?.start ?? { line: 0, character: 0 };
  return { start, end: range?.end ?? start };
}

function columnFor(ctx, client, file, position) {
  const info = documentInfo(ctx, client, file);
  const line = info?.lines[position.line];
  if (line === undefined) return position.character + 1;
  return utf16ToColumn(line, position.character);
}

function excerptFor(ctx, client, file, position) {
  const info = documentInfo(ctx, client, file);
  const line = info?.lines[position.line];
  return line === undefined ? '' : excerpt(line, 160);
}

function normalizeLocation(ctx, client, raw) {
  if (raw === null || typeof raw !== 'object') return null;

  const link = typeof raw.targetUri === 'string';
  const uri = link ? raw.targetUri : raw.uri;
  const range = link ? (raw.targetSelectionRange ?? raw.targetRange ?? raw.range) : raw.range;
  if (typeof uri !== 'string' || !range?.start || !range?.end) return null;

  const file = pathFromUri(uri);
  if (file === null) return null;

  return {
    path: file,
    line: range.start.line + 1,
    column: columnFor(ctx, client, file, range.start),
    endLine: range.end.line + 1,
    endColumn: columnFor(ctx, client, file, range.end),
    text: excerptFor(ctx, client, file, range.start),
  };
}

function compareLocations(left, right) {
  const leftKey = pathKey(left.path);
  const rightKey = pathKey(right.path);
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  if (left.line !== right.line) return left.line - right.line;
  if (left.column !== right.column) return left.column - right.column;
  if (left.endLine !== right.endLine) return left.endLine - right.endLine;
  return left.endColumn - right.endColumn;
}

/** Deduplicates by path key and range, then sorts by path and position. */
function mergeLocations(locations) {
  const unique = new Map();
  for (const location of locations) {
    const key = [
      pathKey(location.path),
      location.line,
      location.column,
      location.endLine,
      location.endColumn,
    ].join('\0');
    if (!unique.has(key)) unique.set(key, location);
  }
  return [...unique.values()].sort(compareLocations);
}

// --- commands -------------------------------------------------------------

async function positionCommand(ctx) {
  const spec = POSITION_COMMANDS[ctx.command];
  const parsed = parseSpec(ctx);
  const file = resolveFilePath(parsed.file, ctx.cwd);

  // Local resolution runs first so a usage error never depends on which
  // servers happen to be installed.
  let position = localPosition(ctx, parsed, file);

  const clients = await clientsForFile(ctx, file);

  if (position === undefined) position = await resolveSymbolPosition(ctx, clients, file);

  const values = await runOnClients(
    ctx,
    clients,
    spec.feature,
    file,
    (client, synced) => {
      const params = { textDocument: { uri: synced.uri }, position };
      if (ctx.command === 'references') {
        params.context = { includeDeclaration: !ctx.options.excludeDeclaration };
      }
      return client.request(spec.method, params, requestOptions(ctx));
    },
    { readiness: spec.readiness === true },
  );

  if (ctx.command === 'hover') {
    const texts = values
      .map(({ value }) => flattenHoverContents(value?.contents))
      .filter((text) => text !== '');
    return { lines: formatHover(texts).split('\n'), notes: ctx.notes };
  }

  const locations = mergeLocations(
    values.flatMap(({ client, value }) =>
      toArray(value)
        .map((raw) => normalizeLocation(ctx, client, raw))
        .filter((location) => location !== null),
    ),
  );

  const lines =
    ctx.command === 'references'
      ? formatReferences(locations, { cwd: ctx.cwd, limit: ctx.options.limit })
      : formatDefinition(locations, {
          cwd: ctx.cwd,
          limit: ctx.options.limit,
          empty: spec.empty,
        });
  return { lines, notes: ctx.notes };
}

function isFlatSymbol(item) {
  return item?.location !== undefined && item?.range === undefined;
}

/**
 * Merges documentSymbol arrays from several servers. Identical top-level
 * symbols are kept once, so two servers answering the same file do not print
 * the tree twice. When the first server returns SymbolInformation the command
 * stays in flat mode and ignores hierarchical answers from the others.
 */
function mergeSymbolValues(values) {
  const nonEmpty = values.filter(({ value }) => Array.isArray(value) && value.length > 0);
  if (nonEmpty.length === 0) return { hierarchical: true, entries: [] };

  const hierarchical = !nonEmpty[0].value.some((item) => isFlatSymbol(item));
  const seen = new Set();
  const entries = [];
  for (const { client, value } of nonEmpty) {
    for (const item of value) {
      if (item === null || typeof item !== 'object') continue;
      if (isFlatSymbol(item) === hierarchical) continue;
      const range = item.range ?? item.location?.range;
      const key = JSON.stringify([item.kind, item.name, range?.start, range?.end]);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ client, item });
    }
  }
  return { hierarchical, entries };
}

function normalizeHierarchicalSymbol(ctx, client, file, node) {
  const { start, end } = boundsOf(node.range ?? node.selectionRange);
  return {
    kind: node.kind,
    name: typeof node.name === 'string' ? node.name : '',
    startLine: start.line + 1,
    startColumn: columnFor(ctx, client, file, start),
    endLine: end.line + 1,
    endColumn: columnFor(ctx, client, file, end),
    children: (Array.isArray(node.children) ? node.children : []).map((child) =>
      normalizeHierarchicalSymbol(ctx, client, file, child),
    ),
  };
}

function normalizeFlatSymbol(ctx, client, file, item) {
  const location = item.location ?? {};
  const path = pathFromUri(location.uri) ?? file;
  const { start, end } = boundsOf(location.range);
  return {
    kind: item.kind,
    name: typeof item.name === 'string' ? item.name : '',
    containerName: item.containerName ?? null,
    startLine: start.line + 1,
    startColumn: columnFor(ctx, client, path, start),
    endLine: end.line + 1,
    endColumn: columnFor(ctx, client, path, end),
  };
}

async function symbolsCommand(ctx) {
  const parsed = parseSpec(ctx);
  const file = resolveFilePath(parsed.file, ctx.cwd);

  const clients = await clientsForFile(ctx, file);

  const values = await runOnClients(ctx, clients, 'documentSymbol', file, (client, synced) =>
    client.request(
      'textDocument/documentSymbol',
      { textDocument: { uri: synced.uri } },
      requestOptions(ctx),
    ),
  );

  const merged = mergeSymbolValues(values);
  const symbols = merged.entries.map(({ client, item }) =>
    merged.hierarchical
      ? normalizeHierarchicalSymbol(ctx, client, file, item)
      : normalizeFlatSymbol(ctx, client, file, item),
  );

  return {
    lines: formatSymbols(
      { hierarchical: merged.hierarchical, symbols },
      { depth: ctx.options.depth, limit: ctx.options.limit },
    ),
    notes: ctx.notes,
  };
}

function normalizeWorkspaceSymbol(ctx, client, item) {
  if (item === null || typeof item !== 'object') return null;
  const base = {
    kind: item.kind,
    name: typeof item.name === 'string' ? item.name : '',
    containerName: item.containerName ?? null,
    path: null,
    hasRange: false,
  };

  const location = item.location;
  if (location === null || typeof location !== 'object') return base;
  const path = pathFromUri(location.uri);
  if (path === null) return null;
  base.path = path;
  if (!location.range?.start) return base;

  return {
    ...base,
    hasRange: true,
    line: location.range.start.line + 1,
    column: columnFor(ctx, client, path, location.range.start),
  };
}

async function workspaceSymbolsCommand(ctx) {
  const query = ctx.positionals[0] ?? '';

  let clients;
  let anchor;
  if (ctx.options.file !== undefined) {
    anchor = resolveFilePath(ctx.options.file, ctx.cwd);
    clients = await clientsForFile(ctx, anchor);
  } else {
    clients = ctx.manager.runningClients({ projectDir: ctx.projectDir }) ?? [];
    if (ctx.options.language !== undefined) {
      const language = ctx.options.language;
      let matched = clients.filter((client) => client.id === language);
      // LspClient does not carry its server group, so a group name that is not
      // also a server id is resolved through the manager's inventory. This is
      // best effort: an unavailable status must not hide id matches.
      if (matched.length === 0) {
        try {
          const status = await ctx.manager.status(managerContext(ctx));
          const groups = new Map(
            (status?.servers ?? []).map((server) => [server.id, server.group]),
          );
          matched = clients.filter((client) => groups.get(client.id) === language);
        } catch {
          matched = [];
        }
      }
      clients = matched;
    }
    if (clients.length === 0) {
      const language =
        ctx.options.language === undefined ? '' : ` for language "${ctx.options.language}"`;
      throw new LspcError('NO_SERVER', `No running language server${language}`, {
        details: ['pass --file <any file of that language> to start its server'],
      });
    }
  }

  const values = await runOnClients(
    ctx,
    clients,
    'workspaceSymbol',
    anchor,
    (client) => client.request('workspace/symbol', { query }, requestOptions(ctx)),
    { readiness: true },
  );

  const symbols = values.flatMap(({ client, value }) =>
    toArray(value)
      .map((item) => normalizeWorkspaceSymbol(ctx, client, item))
      .filter((symbol) => symbol !== null),
  );

  return {
    lines: formatWorkspaceSymbols(symbols, { cwd: ctx.cwd, limit: ctx.options.limit }),
    notes: ctx.notes,
  };
}

function normalizeCallHeader(ctx, client, item) {
  const range = item.selectionRange ?? item.range;
  const path = pathFromUri(item.uri);
  if (path === null || !range?.start) return null;
  return {
    kind: symbolKindName(item.kind),
    name: typeof item.name === 'string' ? item.name : '',
    path,
    line: range.start.line + 1,
    column: columnFor(ctx, client, path, range.start),
  };
}

function callItem(ctx, client, item, range) {
  const path = pathFromUri(item?.uri);
  if (path === null || !range?.start) return null;
  return {
    name: typeof item.name === 'string' ? item.name : '',
    path,
    line: range.start.line + 1,
    column: columnFor(ctx, client, path, range.start),
  };
}

function dedupeCalls(items) {
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    if (item === null) continue;
    const key = [pathKey(item.path), item.line, item.column, item.name].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

function incomingItems(ctx, client, calls) {
  return dedupeCalls(
    calls.map((call) => {
      const from = call?.from;
      if (from === null || from === undefined) return null;
      const ranges = Array.isArray(call.fromRanges) ? call.fromRanges : [];
      return callItem(ctx, client, from, ranges[0] ?? from.selectionRange ?? from.range);
    }),
  );
}

function outgoingItems(ctx, client, calls) {
  return dedupeCalls(
    calls.map((call) => {
      const to = call?.to;
      if (to === null || to === undefined) return null;
      return callItem(ctx, client, to, to.selectionRange ?? to.range);
    }),
  );
}

async function callsCommand(ctx) {
  const parsed = parseSpec(ctx);
  const file = resolveFilePath(parsed.file, ctx.cwd);

  let position = localPosition(ctx, parsed, file);

  const clients = await clientsForFile(ctx, file);

  if (position === undefined) position = await resolveSymbolPosition(ctx, clients, file);

  const directions = ctx.options.both
    ? ['incoming', 'outgoing']
    : ctx.options.outgoing
      ? ['outgoing']
      : ['incoming'];

  const values = await runOnClients(
    ctx,
    clients,
    'callHierarchy',
    file,
    async (client, synced) => {
      const prepared = toArray(
        await client.request(
          'textDocument/prepareCallHierarchy',
          { textDocument: { uri: synced.uri }, position },
          requestOptions(ctx),
        ),
      );

      const sections = [];
      for (const item of prepared) {
        if (item === null || typeof item !== 'object') continue;
        const header = normalizeCallHeader(ctx, client, item);
        if (header === null) continue;

        for (const direction of directions) {
          const method =
            direction === 'incoming'
              ? 'callHierarchy/incomingCalls'
              : 'callHierarchy/outgoingCalls';
          const calls = toArray(await client.request(method, { item }, requestOptions(ctx)));
          sections.push({
            direction,
            ...header,
            items:
              direction === 'incoming'
                ? incomingItems(ctx, client, calls)
                : outgoingItems(ctx, client, calls),
          });
        }
      }
      return sections;
    },
    { readiness: true },
  );

  return {
    lines: formatCalls(
      values.flatMap(({ value }) => value),
      {
        cwd: ctx.cwd,
        limit: ctx.options.limit,
      },
    ),
    notes: ctx.notes,
  };
}

function normalizeDiagnostic(ctx, client, file, raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const { start, end } = boundsOf(raw.range);
  return {
    line: start.line + 1,
    column: columnFor(ctx, client, file, start),
    endLine: end.line + 1,
    endColumn: columnFor(ctx, client, file, end),
    severity: Number.isInteger(raw.severity) ? raw.severity : 1,
    code: raw.code ?? null,
    message: typeof raw.message === 'string' ? raw.message : String(raw.message ?? ''),
    source: raw.source ?? null,
  };
}

function mergeDiagnostics(items) {
  const unique = new Map();
  for (const item of items) {
    const key = JSON.stringify([
      item.line,
      item.column,
      item.endLine,
      item.endColumn,
      item.severity,
      item.code,
      item.message,
    ]);
    if (!unique.has(key)) unique.set(key, item);
  }
  return [...unique.values()].sort((left, right) => {
    if (left.line !== right.line) return left.line - right.line;
    if (left.column !== right.column) return left.column - right.column;
    if (left.severity !== right.severity) return left.severity - right.severity;
    return String(left.code ?? '').localeCompare(String(right.code ?? ''));
  });
}

async function diagnosticsCommand(ctx) {
  const specs = [...ctx.positionals];
  if (specs.length === 0 && ctx.options.file !== undefined) specs.push(ctx.options.file);
  if (specs.length === 0) {
    throw new LspcError('USAGE', 'diagnostics requires at least one file');
  }

  const minimum = ctx.options.severity === undefined ? 4 : severityRank(ctx.options.severity);
  const timeoutMs = ctx.options.timeout ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS;
  // One deadline for the whole command, so the busy wait of an early file
  // also bounds the files after it instead of adding to them.
  const busyDeadline = Date.now() + ctx.options.diagnosticsBusyLimitMs;
  const files = [];

  for (const spec of specs) {
    const parsed = parseLocationSpec(spec);
    const file = resolveFilePath(parsed.file, ctx.cwd);
    const display = displayPath(file, ctx.cwd);

    const clients = (await clientsForFile(ctx, file)).filter(
      (client) => client.diagnosticsEnabled !== false,
    );

    const outcomes = [];
    for (const client of clients) {
      // Past the deadline, a server that is still busy gets no further wait,
      // not even a first pass.
      const result =
        Date.now() >= busyDeadline && client.isBusy()
          ? { items: [], stale: true, busy: true, titles: client.progressTitles() }
          : await client.diagnostics(file, { timeoutMs, busyDeadline });
      outcomes.push({ client, result });
    }

    const busy = outcomes.filter(({ result }) => result.busy);
    if (busy.length > 0) {
      // The file is not checked at all: items from its other servers are
      // left out, so no partial list reads as this file's result.
      files.push({
        path: file,
        items: [],
        notChecked: busy.map(({ client, result }) => ({
          server: client.id,
          titles: result.titles.filter(Boolean),
        })),
      });
      continue;
    }

    const items = [];
    for (const { client, result } of outcomes) {
      if (result?.stale) {
        ctx.notes.push(
          `${display}: diagnostics may be stale (${client.id} did not report within ${timeoutMs} ms; use --timeout to wait longer)`,
        );
      }
      for (const raw of Array.isArray(result?.items) ? result.items : []) {
        const item = normalizeDiagnostic(ctx, client, file, raw);
        if (item !== null) items.push(item);
      }
    }

    files.push({
      path: file,
      items: mergeDiagnostics(items).filter((item) => item.severity <= minimum),
    });
  }

  const notChecked = files.filter((file) => file.notChecked !== undefined).length;
  return {
    lines: formatDiagnostics(files, { cwd: ctx.cwd, limit: ctx.options.limit }),
    notes: ctx.notes,
    exitCode: notChecked > 0 ? ExitCodes.SERVER : ExitCodes.OK,
  };
}

async function serversCommand(ctx) {
  const file =
    ctx.options.file === undefined ? undefined : resolveFilePath(ctx.options.file, ctx.cwd);

  const status = await ctx.manager.status({
    ...managerContext(ctx),
    ...(file === undefined ? {} : { file }),
  });

  return {
    lines: formatServers(status, {
      cwd: ctx.cwd,
      file,
      daemon: ctx.request.daemon,
    }),
    notes: Array.isArray(status?.notes) ? status.notes : [],
  };
}

async function restartCommand(ctx) {
  const serverId = ctx.positionals[0];
  const count = await ctx.manager.restart(serverId);
  return { lines: [formatRestart(count, serverId)], notes: [] };
}

async function dispatch(ctx) {
  if (Object.hasOwn(POSITION_COMMANDS, ctx.command)) return positionCommand(ctx);
  switch (ctx.command) {
    case 'symbols':
      return symbolsCommand(ctx);
    case 'workspace-symbols':
      return workspaceSymbolsCommand(ctx);
    case 'calls':
      return callsCommand(ctx);
    case 'diagnostics':
      return diagnosticsCommand(ctx);
    case 'servers':
      return serversCommand(ctx);
    case 'restart':
      return restartCommand(ctx);
    default:
      throw new LspcError('USAGE', `Unknown command: ${ctx.command}`);
  }
}

/**
 * Runs one command and returns `{ stdout, stderr, exitCode }`. A command may set
 * its own exit code through the `exitCode` of its result; otherwise it is 0.
 * This is the only entry point the daemon uses, and it never throws.
 */
export async function execute(manager, request) {
  let ctx;
  try {
    ctx = createContext(manager, request);
    const { lines, notes, exitCode } = await dispatch(ctx);
    return { stdout: renderOutput(lines, notes), stderr: '', exitCode: exitCode ?? 0 };
  } catch (error) {
    if (error instanceof LspcError) {
      return { stdout: '', stderr: formatError(error), exitCode: exitCodeFor(error.code) };
    }
    return { stdout: '', stderr: formatError(error), exitCode: 3 };
  }
}
