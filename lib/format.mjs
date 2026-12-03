/**
 * Text renderers for LSPC command results. This module owns the exact output
 * shapes of the CLI: locations, references grouped by file, hover blocks,
 * symbol trees, workspace symbols, call hierarchies, diagnostics, server
 * status, notes, and the stdout character cap.
 *
 * It performs no LSP requests and reads no files. Callers hand in positions
 * already normalized to 1-based code-point columns, so every function here is
 * a pure transformation of its arguments and can be unit-tested directly.
 *
 * Normalized shapes used by the callers:
 * - location: { path, line, column, endLine, endColumn, text }
 * - hierarchical symbol: { kind, name, startLine, startColumn, endLine, endColumn, children }
 * - flat symbol: { kind, name, containerName, startLine, startColumn, endLine, endColumn }
 * - workspace symbol: { kind, name, containerName, path, line, column, hasRange }
 * - call section: { direction: 'incoming'|'outgoing', kind, name, path, line,
 *   column, items: [{ name, path, line, column }] }
 * - diagnostic file: { path, items: [{ line, column, severity, code, message,
 *   source }], notChecked?: [{ server, titles }] }
 */

import { LspcError } from './errors.mjs';
import { displayPath, pathKey } from './paths.mjs';
import { splitLines } from './text.mjs';

const DEFAULT_LIMIT = 50;
const OUTPUT_LIMIT = 16_000;
const HOVER_LINE_LIMIT = 40;
const ELLIPSIS = '…';

// LSP SymbolKind values 1..26, with the lowercase names the CLI prints.
const SYMBOL_KIND_NAMES = Object.freeze({
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enum-member',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'type-parameter',
});

const SEVERITY_NAMES = Object.freeze({
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint',
});

/** Returns the lowercase name of an LSP SymbolKind, or `unknown`. */
export function symbolKindName(kind) {
  return SYMBOL_KIND_NAMES[kind] ?? 'unknown';
}

/** Returns the lowercase text name of an LSP DiagnosticSeverity. */
export function severityName(severity) {
  return SEVERITY_NAMES[severity] ?? 'error';
}

/** Returns the numeric rank used to filter by minimum severity. */
export function severityRank(name) {
  for (const [rank, candidate] of Object.entries(SEVERITY_NAMES)) {
    if (candidate === name) return Number(rank);
  }
  return undefined;
}

/**
 * Formats a duration the way instance uptimes read: 5s, 1m 5s, 2h 3m, 1d 2h.
 * Sub-second durations round down so a freshly started instance reads `0s`.
 */
export function formatDuration(milliseconds) {
  const total = Number.isFinite(milliseconds) ? Math.max(0, Math.floor(milliseconds / 1000)) : 0;
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

/** Formats one normalized location as `<display>:<line>:<col>  <excerpt>`. */
export function formatLocationLine(location, cwd = process.cwd()) {
  const position = positionText(location.path, location.line, location.column, cwd);
  return location.text ? `${position}  ${location.text}` : position;
}

function truncationLine(remaining, indent = '') {
  return `${indent}${ELLIPSIS} ${remaining} more (raise --limit)`;
}

function count(noun, value) {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

/** `<display path>:<line>:<column>`, the position form every command prints. */
function positionText(filePath, line, column, cwd) {
  return `${displayPath(filePath, cwd)}:${line}:${column}`;
}

/**
 * Renders a definition-style result: one line per location. An empty result
 * uses the command's own sentence, e.g. `No definition found.`
 */
export function formatDefinition(
  locations,
  { cwd = process.cwd(), limit = DEFAULT_LIMIT, empty = 'No definition found.' } = {},
) {
  if (locations.length === 0) return [empty];

  const lines = locations.slice(0, limit).map((location) => formatLocationLine(location, cwd));
  if (locations.length > limit) lines.push(truncationLine(locations.length - limit));
  return lines;
}

/**
 * Renders references with a leading count and one group per file. The count
 * always describes the full result, even when `--limit` truncates the list.
 */
export function formatReferences(locations, { cwd = process.cwd(), limit = DEFAULT_LIMIT } = {}) {
  if (locations.length === 0) return ['No references found.'];

  const files = new Set(locations.map((location) => pathKey(location.path)));
  const lines = [`${count('reference', locations.length)} in ${count('file', files.size)}`];

  const groups = new Map();
  for (const location of locations.slice(0, limit)) {
    const key = pathKey(location.path);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [location]);
    else group.push(location);
  }

  for (const group of groups.values()) {
    lines.push(displayPath(group[0].path, cwd));
    for (const location of group) {
      const text = location.text ? `  ${location.text}` : '';
      lines.push(`  ${location.line}:${location.column}${text}`);
    }
  }

  if (locations.length > limit) lines.push(truncationLine(locations.length - limit));
  return lines;
}

function markedStringText(value) {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return '';
  // MarkupContent and MarkedString both carry their text in `value`; a marked
  // string's `language` only labels the code block, so it is not printed.
  if (typeof value.value === 'string') return value.value;
  return '';
}

/**
 * Flattens Hover.contents, which may be a MarkupContent, a MarkedString, or an
 * array of either, into plain text.
 */
export function flattenHoverContents(contents) {
  if (contents === null || contents === undefined) return '';
  if (Array.isArray(contents)) {
    return contents
      .map((entry) => markedStringText(entry))
      .filter((text) => text !== '')
      .join('\n');
  }
  return markedStringText(contents);
}

/**
 * Joins per-server hover texts with a blank line, trims them, and caps the
 * result at 40 lines. A truncated result keeps the marker as an extra line.
 */
export function formatHover(texts) {
  const joined = texts
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n\n');
  if (joined === '') return 'No hover information.';

  const lines = splitLines(joined);
  if (lines.length <= HOVER_LINE_LIMIT) return lines.join('\n');
  const remaining = lines.length - HOVER_LINE_LIMIT;
  return [...lines.slice(0, HOVER_LINE_LIMIT), `${ELLIPSIS} ${remaining} more lines`].join('\n');
}

function symbolRangeText(node) {
  const start = `${node.startLine}:${node.startColumn}`;
  if (node.startLine === node.endLine) return start;
  return `${start}-${node.endLine}:${node.endColumn}`;
}

function symbolText(node, indent, container = '') {
  return `${indent}${symbolKindName(node.kind)} ${node.name}  ${symbolRangeText(node)}${container}`;
}

function symbolLines(hierarchical, symbols, depth) {
  if (!hierarchical) {
    return symbols.map((node) =>
      symbolText(node, '', node.containerName ? `  (${node.containerName})` : ''),
    );
  }

  // Walk depth-first so the output reads like the source tree. `depth` counts
  // displayed levels from 1, so depth 1 shows the roots and nothing below.
  const entries = [];
  const walk = (nodes, level) => {
    for (const node of nodes) {
      entries.push({ node, level });
      if (depth === undefined || level + 1 < depth) walk(node.children ?? [], level + 1);
    }
  };
  walk(symbols, 0);

  return entries.map(({ node, level }) => symbolText(node, '  '.repeat(level)));
}

/**
 * Renders document symbols. Hierarchical DocumentSymbol trees are indented two
 * spaces per level; flat SymbolInformation lists lose the tree but keep their
 * container name in parentheses.
 */
export function formatSymbols(result, { depth, limit = DEFAULT_LIMIT } = {}) {
  const symbols = result?.symbols ?? [];
  if (symbols.length === 0) return ['No symbols found.'];

  const lines = symbolLines(result?.hierarchical === true, symbols, depth);
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, limit), truncationLine(lines.length - limit)];
}

/** Renders WorkspaceSymbol results, including symbols without a range. */
export function formatWorkspaceSymbols(
  symbols,
  { cwd = process.cwd(), limit = DEFAULT_LIMIT } = {},
) {
  if (symbols.length === 0) return ['No workspace symbols found.'];

  const lines = symbols.slice(0, limit).map((symbol) => {
    const kind = symbolKindName(symbol.kind);
    let position = '';
    if (symbol.path !== undefined && symbol.path !== null) {
      const display = displayPath(symbol.path, cwd);
      position = symbol.hasRange ? `  ${display}:${symbol.line}:${symbol.column}` : `  ${display}`;
    }
    const container = symbol.containerName ? `  (${symbol.containerName})` : '';
    return `${kind} ${symbol.name}${position}${container}`;
  });

  if (symbols.length > limit) lines.push(truncationLine(symbols.length - limit));
  return lines;
}

/**
 * Renders call hierarchy sections. Each section is one header plus the calls
 * in that direction; `--both` simply passes two sections per prepared item.
 */
export function formatCalls(sections, { cwd = process.cwd(), limit = DEFAULT_LIMIT } = {}) {
  if (sections.length === 0) return ['No calls found.'];

  const lines = [];
  for (const section of sections) {
    const verb = section.direction === 'outgoing' ? 'outgoing calls from' : 'incoming calls to';
    const position = positionText(section.path, section.line, section.column, cwd);
    lines.push(`${verb} ${section.kind} ${section.name} (${position})`);

    if (section.items.length === 0) {
      lines.push('  none');
      continue;
    }
    for (const item of section.items.slice(0, limit)) {
      const itemPosition = positionText(item.path, item.line, item.column, cwd);
      lines.push(`  ${item.name}  ${itemPosition}`);
    }
    if (section.items.length > limit) {
      lines.push(truncationLine(section.items.length - limit, '  '));
    }
  }
  return lines;
}

function diagnosticLine(item) {
  let line = `  ${item.line}:${item.column}  ${severityName(item.severity)}`;
  if (item.code !== null && item.code !== undefined && item.code !== '') {
    line += `  ${item.code}`;
  }

  const messageLines = splitLines(String(item.message ?? ''));
  while (messageLines.length > 1 && messageLines[messageLines.length - 1] === '') {
    messageLines.pop();
  }
  if (messageLines[0] !== '') line += `  ${messageLines[0]}`;
  if (item.source) line += `  (${item.source})`;

  const lines = [line.trimEnd()];
  for (const continuation of messageLines.slice(1)) lines.push(`      ${continuation}`);
  return lines;
}

function busyServerText({ server, titles }) {
  if (titles.length === 0) return `${server} is still busy`;
  return `${server} is still busy: ${titles.join(', ')}`;
}

/**
 * Renders diagnostics grouped by file, followed by the severity summary. The
 * summary counts everything that passed the severity filter; `--limit` only
 * truncates the printed lines. A file with `notChecked` servers prints no items
 * in place of its result and is counted in a `not checked` summary suffix.
 */
export function formatDiagnostics(files, { cwd = process.cwd(), limit = DEFAULT_LIMIT } = {}) {
  const lines = [];
  const totals = { 1: 0, 2: 0, 3: 0, 4: 0 };
  let notChecked = 0;

  for (const file of files) {
    const display = displayPath(file.path, cwd);
    if (file.notChecked !== undefined) {
      notChecked += 1;
      const parts = file.notChecked.map(busyServerText);
      lines.push(`${display}: not checked (${parts.join('; ')})`);
      continue;
    }
    for (const item of file.items) totals[item.severity] += 1;

    if (file.items.length === 0) {
      lines.push(`${display}: no diagnostics`);
      continue;
    }

    lines.push(display);
    for (const item of file.items.slice(0, limit)) lines.push(...diagnosticLine(item));
    if (file.items.length > limit) {
      lines.push(truncationLine(file.items.length - limit, '  '));
    }
  }

  let summary = `${count('error', totals[1])}, ${count('warning', totals[2])}`;
  if (totals[3] > 0) summary += `, ${totals[3]} info`;
  if (totals[4] > 0) summary += `, ${count('hint', totals[4])}`;
  summary += ` in ${count('file', files.length)}`;
  if (notChecked > 0) summary += `, ${notChecked} not checked`;
  lines.push(summary);
  return lines;
}

function toMillis(value) {
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') return Date.parse(value);
  return Number.NaN;
}

function isoTime(value) {
  const millis = toMillis(value);
  if (!Number.isFinite(millis)) return String(value);
  return new Date(millis).toISOString();
}

function instanceLine(instance, cwd, now) {
  const parts = [instance.state ?? 'unknown'];
  if (instance.root) parts.push(displayPath(instance.root, cwd));
  if (instance.pid !== undefined && instance.pid !== null) parts.push(`pid ${instance.pid}`);
  const startedAt = toMillis(instance.startedAt);
  const uptime = Number.isFinite(startedAt) ? formatDuration(now - startedAt) : 'unknown';
  parts.push(`up ${uptime}`);
  parts.push(`${instance.openDocuments ?? 0} open`);

  let line = `  ${parts.join('  ')}`;
  const progress = (Array.isArray(instance.progress) ? instance.progress : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.title))
    .filter((title) => typeof title === 'string' && title !== '');
  if (progress.length > 0) line += `  indexing: ${progress.join(', ')}`;
  if (instance.restarts > 0) line += `  restarts ${instance.restarts}`;
  if (instance.brokenUntil !== undefined && instance.brokenUntil !== null) {
    line += `  broken until ${isoTime(instance.brokenUntil)}: ${instance.lastError ?? 'unknown error'}`;
  }

  const lines = [line];
  if (instance.logFile) lines.push(`  log: ${instance.logFile}`);
  return lines;
}

function serverHeader(server) {
  const source = server.source ?? 'unknown';
  const executable = server.executable
    ? server.executable
    : `not installed: ${server.installHint ?? 'no install hint'}`;
  return `${server.id} (${server.group ?? 'unknown'})  ${source}  ${executable}`;
}

function serverBlock(server, cwd, now) {
  const lines = [serverHeader(server)];
  for (const instance of server.instances ?? []) lines.push(...instanceLine(instance, cwd, now));
  return lines;
}

/**
 * Renders `lspc servers`. Without a file it shows the daemon, every enabled
 * server and its instances, then the disabled ids. With a file it shows the
 * servers that apply plus a `not used:` section explaining the rest.
 */
export function formatServers(
  status,
  { cwd = process.cwd(), file, daemon, now = Date.now() } = {},
) {
  const servers = Array.isArray(status?.servers) ? status.servers : [];
  const lines = [];

  if (file === undefined) {
    const info = status?.daemon ?? daemon;
    if (info) {
      const parts = ['daemon'];
      if (info.pid !== undefined) parts.push(`pid ${info.pid}`);
      if (info.version !== undefined) parts.push(`version ${info.version}`);
      if (info.startedAt !== undefined) parts.push(`started ${isoTime(info.startedAt)}`);
      lines.push(parts.join('  '));
    } else {
      lines.push('daemon  not running');
    }

    for (const server of servers) {
      if (server.enabled === false) continue;
      lines.push(...serverBlock(server, cwd, now));
    }

    const disabled = Array.isArray(status?.disabled) ? status.disabled : [];
    lines.push(`disabled: ${disabled.length > 0 ? disabled.join(', ') : 'none'}`);
    return lines;
  }

  const notUsed = [];
  for (const server of servers) {
    if (server.applies === true) lines.push(...serverBlock(server, cwd, now));
    else notUsed.push(`  ${server.id}: ${server.reason ?? 'does not apply'}`);
  }

  if (notUsed.length > 0) {
    lines.push('not used:');
    lines.push(...notUsed);
  }
  return lines;
}

/** Renders the one-line result of `lspc restart`. */
export function formatRestart(restarted, serverId) {
  return `restarted ${count('instance', restarted)}${serverId ? ` of ${serverId}` : ''}`;
}

/**
 * Caps stdout at OUTPUT_LIMIT characters. The closing marker replaces the tail,
 * so a caller can rely on `output.length <= OUTPUT_LIMIT` always holding.
 */
export function capOutput(text) {
  if (text.length <= OUTPUT_LIMIT) return text;

  const marker = `${ELLIPSIS} output truncated (limit ${OUTPUT_LIMIT} characters)`;
  const room = Math.max(0, OUTPUT_LIMIT - marker.length - 2);
  let body = text.slice(0, room);
  // Cutting mid-line reads worse than dropping the partial line; keeping the
  // last complete line also proves in tests that the cut happened on a line.
  const lastNewline = body.lastIndexOf('\n');
  if (lastNewline > 0) body = body.slice(0, lastNewline);
  return `${body}\n${marker}\n`;
}

/**
 * Joins result lines and deduplicated notes, then applies the stdout cap.
 * Notes always come last, each prefixed with `note: `.
 */
export function renderOutput(lines, notes = []) {
  const parts = [...lines];
  const seen = new Set();
  for (const note of notes) {
    if (seen.has(note)) continue;
    seen.add(note);
    parts.push(`note: ${note}`);
  }

  const text = parts.join('\n');
  return capOutput(text === '' ? '' : `${text}\n`);
}

/**
 * Renders an error as `error: CODE: message` plus indented details. Only an
 * LspcError keeps its code; any other error is reported as INTERNAL.
 */
export function formatError(error) {
  const code = error instanceof LspcError ? error.code : 'INTERNAL';
  const lines = [`error: ${code}: ${error?.message ?? String(error)}`];
  const details = Array.isArray(error?.details) ? error.details : [];
  for (const detail of details) lines.push(`  ${detail}`);
  return `${lines.join('\n')}\n`;
}
