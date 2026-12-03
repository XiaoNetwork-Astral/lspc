import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { LspcError } from '../lib/errors.mjs';
import {
  capOutput,
  flattenHoverContents,
  formatCalls,
  formatDefinition,
  formatDiagnostics,
  formatDuration,
  formatError,
  formatHover,
  formatLocationLine,
  formatReferences,
  formatRestart,
  formatServers,
  formatSymbols,
  formatWorkspaceSymbols,
  renderOutput,
  severityName,
  severityRank,
  symbolKindName,
} from '../lib/format.mjs';

// A stable fake project root that works on both Windows and POSIX.
const CWD = path.resolve(path.sep, 'lspc-format-test');

function file(...parts) {
  return path.join(CWD, ...parts);
}

function location(line, column, text = '') {
  return { path: file('src', 'a.ts'), line, column, endLine: line, endColumn: column + 1, text };
}

test('spells every LSP SymbolKind with the lowercase names the CLI prints', () => {
  const expected = {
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
  };
  for (const [kind, name] of Object.entries(expected)) {
    assert.equal(symbolKindName(Number(kind)), name);
  }
  assert.equal(symbolKindName(99), 'unknown');
});

test('names and ranks diagnostic severities', () => {
  assert.equal(severityName(1), 'error');
  assert.equal(severityName(2), 'warning');
  assert.equal(severityName(3), 'info');
  assert.equal(severityName(4), 'hint');
  assert.equal(severityRank('error'), 1);
  assert.equal(severityRank('hint'), 4);
  assert.equal(severityRank('nonsense'), undefined);
});

test('formats instance uptimes compactly', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(999), '0s');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(59_000), '59s');
  assert.equal(formatDuration(60_000), '1m');
  assert.equal(formatDuration(65_000), '1m 5s');
  assert.equal(formatDuration(3_600_000), '1h');
  assert.equal(formatDuration(3_660_000), '1h 1m');
  assert.equal(formatDuration(86_400_000), '1d');
  assert.equal(formatDuration(90_000_000), '1d 1h');
});

test('formats a location line with and without an excerpt', () => {
  assert.equal(
    formatLocationLine(location(4, 17, 'function parseArgs() {'), CWD),
    'src/a.ts:4:17  function parseArgs() {',
  );
  assert.equal(formatLocationLine(location(4, 17), CWD), 'src/a.ts:4:17');
});

test('renders definition results with a limit and the empty sentence', () => {
  assert.deepEqual(formatDefinition([], { cwd: CWD }), ['No definition found.']);
  assert.deepEqual(
    formatDefinition([location(4, 17, 'one'), location(8, 1, 'two'), location(9, 2, 'three')], {
      cwd: CWD,
      limit: 2,
    }),
    ['src/a.ts:4:17  one', 'src/a.ts:8:1  two', '… 1 more (raise --limit)'],
  );
});

test('renders references grouped by file with a full-result count', () => {
  const locations = [
    { ...location(4, 10, 'export function parseArgs'), path: file('src', 'util.ts') },
    { ...location(1, 10, "import { parseArgs } from './util';"), path: file('src', 'app.ts') },
    { ...location(2, 17, 'const options = parseArgs(argv);'), path: file('src', 'app.ts') },
  ];
  assert.deepEqual(formatReferences(locations, { cwd: CWD }), [
    '3 references in 2 files',
    'src/util.ts',
    '  4:10  export function parseArgs',
    'src/app.ts',
    "  1:10  import { parseArgs } from './util';",
    '  2:17  const options = parseArgs(argv);',
  ]);
  assert.deepEqual(formatReferences([], { cwd: CWD }), ['No references found.']);
});

test('flattens MarkupContent and MarkedString arrays to plain text', () => {
  assert.equal(
    flattenHoverContents({ kind: 'markdown', value: 'function parseArgs()' }),
    'function parseArgs()',
  );
  assert.equal(
    flattenHoverContents(['# parseArgs', { language: 'ts', value: 'function parseArgs()' }]),
    '# parseArgs\nfunction parseArgs()',
  );
  assert.equal(flattenHoverContents(null), '');
  assert.equal(flattenHoverContents({ language: 'ts', value: 'code' }), 'code');
});

test('joins hover results with a blank line and caps them at 40 lines', () => {
  assert.equal(formatHover(['one\ntwo', 'three']), 'one\ntwo\n\nthree');
  assert.equal(formatHover(['', '  ']), 'No hover information.');

  const lines = Array.from({ length: 45 }, (_unused, index) => `line ${index + 1}`);
  const rendered = formatHover([lines.join('\n')]);
  const renderedLines = rendered.split('\n');
  assert.equal(renderedLines.length, 41);
  assert.equal(renderedLines[39], 'line 40');
  assert.equal(renderedLines[40], '… 5 more lines');
});

test('renders a hierarchical symbol tree with depth and two-space indentation', () => {
  const result = {
    hierarchical: true,
    symbols: [
      {
        kind: 11,
        name: 'Options',
        startLine: 1,
        startColumn: 1,
        endLine: 3,
        endColumn: 2,
        children: [],
      },
      {
        kind: 12,
        name: 'parseArgs',
        startLine: 4,
        startColumn: 1,
        endLine: 7,
        endColumn: 2,
        children: [
          {
            kind: 13,
            name: 'result',
            startLine: 5,
            startColumn: 3,
            endLine: 5,
            endColumn: 20,
            children: [],
          },
        ],
      },
    ],
  };

  assert.deepEqual(formatSymbols(result, { limit: 50 }), [
    'interface Options  1:1-3:2',
    'function parseArgs  4:1-7:2',
    '  variable result  5:3',
  ]);
  assert.deepEqual(formatSymbols(result, { depth: 1, limit: 50 }), [
    'interface Options  1:1-3:2',
    'function parseArgs  4:1-7:2',
  ]);
  assert.deepEqual(formatSymbols(result, { depth: 2, limit: 50 }), [
    'interface Options  1:1-3:2',
    'function parseArgs  4:1-7:2',
    '  variable result  5:3',
  ]);
  assert.deepEqual(formatSymbols({ hierarchical: true, symbols: [] }), ['No symbols found.']);
});

test('renders flat symbols with their container name', () => {
  const result = {
    hierarchical: false,
    symbols: [
      {
        kind: 12,
        name: 'parseArgs',
        containerName: 'util',
        startLine: 4,
        startColumn: 10,
        endLine: 7,
        endColumn: 2,
      },
    ],
  };
  assert.deepEqual(formatSymbols(result, { limit: 50 }), ['function parseArgs  4:10-7:2  (util)']);
});

test('renders workspace symbols with positions, containers, and missing ranges', () => {
  const symbols = [
    {
      kind: 12,
      name: 'parseArgs',
      containerName: 'util',
      path: file('src', 'util.ts'),
      line: 4,
      column: 10,
      hasRange: true,
    },
    {
      kind: 13,
      name: 'options',
      containerName: null,
      path: file('src', 'app.ts'),
      hasRange: false,
    },
  ];
  assert.deepEqual(formatWorkspaceSymbols(symbols, { cwd: CWD }), [
    'function parseArgs  src/util.ts:4:10  (util)',
    'variable options  src/app.ts',
  ]);
  assert.deepEqual(formatWorkspaceSymbols([], { cwd: CWD }), ['No workspace symbols found.']);
});

test('renders incoming, outgoing, and empty call sections', () => {
  const sections = [
    {
      direction: 'incoming',
      kind: 'function',
      name: 'parseArgs',
      path: file('src', 'util.ts'),
      line: 4,
      column: 10,
      items: [{ name: 'main', path: file('src', 'app.ts'), line: 10, column: 1 }],
    },
    {
      direction: 'outgoing',
      kind: 'function',
      name: 'parseArgs',
      path: file('src', 'util.ts'),
      line: 4,
      column: 10,
      items: [],
    },
  ];
  assert.deepEqual(formatCalls(sections, { cwd: CWD }), [
    'incoming calls to function parseArgs (src/util.ts:4:10)',
    '  main  src/app.ts:10:1',
    'outgoing calls from function parseArgs (src/util.ts:4:10)',
    '  none',
  ]);
  assert.deepEqual(formatCalls([]), ['No calls found.']);
});

test('renders diagnostics with continuation lines, omitted fields, and a summary', () => {
  const files = [
    {
      path: file('src', 'app.ts'),
      items: [
        {
          line: 7,
          column: 3,
          severity: 1,
          code: 'TS2322',
          message: "Type 'number' is not assignable to type 'string'.\nMore detail here.",
          source: 'typescript',
        },
        {
          line: 2,
          column: 1,
          severity: 2,
          code: null,
          message: 'unused variable',
          source: null,
        },
        { line: 3, column: 1, severity: 3, code: 'I1', message: 'info here', source: 'ts' },
      ],
    },
    { path: file('src', 'util.ts'), items: [] },
  ];

  assert.deepEqual(formatDiagnostics(files, { cwd: CWD }), [
    'src/app.ts',
    "  7:3  error  TS2322  Type 'number' is not assignable to type 'string'.  (typescript)",
    '      More detail here.',
    '  2:1  warning  unused variable',
    '  3:1  info  I1  info here  (ts)',
    'src/util.ts: no diagnostics',
    '1 error, 1 warning, 1 info in 2 files',
  ]);
});

test('truncates diagnostics per file while keeping the summary', () => {
  const files = [
    {
      path: file('src', 'app.ts'),
      items: [
        { line: 1, column: 1, severity: 1, code: 'A', message: 'one', source: null },
        { line: 2, column: 1, severity: 1, code: 'B', message: 'two', source: null },
      ],
    },
  ];
  assert.deepEqual(formatDiagnostics(files, { cwd: CWD, limit: 1 }), [
    'src/app.ts',
    '  1:1  error  A  one',
    '  … 1 more (raise --limit)',
    '2 errors, 0 warnings in 1 file',
  ]);
});

test('renders a file that is not checked in place of its items, with a summary suffix', () => {
  const files = [
    {
      path: file('src', 'app.ts'),
      items: [],
      notChecked: [
        { server: 'typescript', titles: ['Indexing', 'Building'] },
        { server: 'eslint', titles: [] },
      ],
    },
    {
      path: file('src', 'util.ts'),
      items: [],
      notChecked: [{ server: 'typescript', titles: ['Indexing'] }],
    },
    { path: file('src', 'main.ts'), items: [] },
  ];

  assert.deepEqual(formatDiagnostics(files, { cwd: CWD }), [
    'src/app.ts: not checked (typescript is still busy: Indexing, Building; eslint is still busy)',
    'src/util.ts: not checked (typescript is still busy: Indexing)',
    'src/main.ts: no diagnostics',
    '0 errors, 0 warnings in 3 files, 2 not checked',
  ]);
});

test('renders the restart line with singular and plural instances', () => {
  assert.equal(formatRestart(1), 'restarted 1 instance');
  assert.equal(formatRestart(2, 'typescript'), 'restarted 2 instances of typescript');
});

test('renders server status without a file', () => {
  const daemon = { pid: 111, version: '0.1.0', startedAt: '2026-11-09T00:00:00.000Z' };
  const status = {
    servers: [
      {
        id: 'typescript',
        group: 'typescript',
        enabled: true,
        source: 'builtin',
        executable: 'tsserver',
        installHint: 'install typescript',
        instances: [
          {
            root: CWD,
            pid: 222,
            state: 'running',
            startedAt: Date.now() - 65_000,
            openDocuments: 2,
            progress: ['Indexing'],
            restarts: 2,
            logFile: 'typescript.log',
            brokenUntil: null,
            lastError: null,
          },
        ],
      },
      {
        id: 'eslint',
        group: 'lint',
        enabled: false,
        source: 'global',
        executable: 'eslint',
        installHint: 'install eslint',
        instances: [],
      },
    ],
    disabled: ['eslint'],
  };

  assert.deepEqual(formatServers(status, { cwd: CWD, daemon }), [
    'daemon  pid 111  version 0.1.0  started 2026-11-09T00:00:00.000Z',
    'typescript (typescript)  builtin  tsserver',
    '  running  .  pid 222  up 1m 5s  2 open  indexing: Indexing  restarts 2',
    '  log: typescript.log',
    'disabled: eslint',
  ]);
});

test('renders server status for one file with a not-used section', () => {
  const daemon = { pid: 111, version: '0.1.0', startedAt: '2026-11-09T00:00:00.000Z' };
  const status = {
    servers: [
      {
        id: 'typescript',
        group: 'typescript',
        enabled: true,
        source: 'builtin',
        executable: 'tsserver',
        installHint: 'install typescript',
        applies: true,
        reason: '',
        instances: [],
      },
      {
        id: 'deno',
        group: 'deno',
        enabled: true,
        source: 'global',
        executable: null,
        installHint: 'install deno',
        applies: false,
        reason: 'excluded by deno.json',
        instances: [],
      },
    ],
    disabled: [],
  };

  assert.deepEqual(formatServers(status, { cwd: CWD, file: file('src', 'a.ts'), daemon }), [
    'typescript (typescript)  builtin  tsserver',
    'not used:',
    '  deno: excluded by deno.json',
  ]);
});

test('names the missing install hint for a server that is not installed', () => {
  const status = {
    servers: [
      {
        id: 'deno',
        group: 'deno',
        enabled: true,
        source: 'global',
        executable: null,
        installHint: '',
        instances: [],
      },
    ],
    disabled: [],
  };

  assert.deepEqual(formatServers(status, { cwd: CWD }), [
    'daemon  not running',
    'deno (deno)  global  not installed: no install hint',
    'disabled: none',
  ]);
});

test('caps output at the character limit with a closing marker', () => {
  const text = `${'x'.repeat(100)}\n`.repeat(300);
  const capped = capOutput(text);
  assert.ok(capped.length <= 16_000);
  const lines = capped.split('\n');
  assert.equal(lines[lines.length - 2], '… output truncated (limit 16000 characters)');
  assert.equal(capOutput('short\n'), 'short\n');
});

test('appends deduplicated notes after the result lines', () => {
  const output = renderOutput(['one', 'two'], ['first', 'first', 'second']);
  assert.equal(output, 'one\ntwo\nnote: first\nnote: second\n');
  assert.equal(renderOutput([], ['only']), 'note: only\n');
});

test('renders an LspcError with indented details', () => {
  assert.equal(
    formatError(
      new LspcError('NO_SERVER', 'nothing applies', {
        details: ['install a server', 'run lspc servers'],
      }),
    ),
    'error: NO_SERVER: nothing applies\n  install a server\n  run lspc servers\n',
  );
});

test('reports any error that is not an LspcError as INTERNAL', () => {
  const error = Object.assign(new Error('boom'), { code: 'ENOENT' });
  assert.equal(formatError(error), 'error: INTERNAL: boom\n');
});
