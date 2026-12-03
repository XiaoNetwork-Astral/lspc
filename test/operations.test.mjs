import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { LspcError } from '../lib/errors.mjs';
import { execute } from '../lib/operations.mjs';
import { pathToUri } from '../lib/paths.mjs';
import { createFixture, traceMessages } from './helpers/stub-manager.mjs';
import { waitFor } from './helpers/wait.mjs';

const UTIL_SOURCE = [
  'interface Options {',
  '  verbose: boolean;',
  '}',
  'function parseArgs(argv: string[]): Options {',
  '  const result = { verbose: false };',
  '  return result;',
  '}',
  'const 😀😀 = parseArgs([]);',
  '',
].join('\n');

const APP_SOURCE = [
  "import { parseArgs } from './util';",
  'const options = parseArgs(process.argv.slice(2));',
  'parseArgs([]);',
  '',
  'function main(argv: string[]): void {',
  '  const x = 1;',
  '  let name: string = x;',
  '  console.log(name, argv);',
  '}',
  'main(process.argv.slice(2));',
  '',
].join('\n');

// The fake server replaces its default capabilities wholesale, so every test
// config starts from the synchronization capability it needs.
function fakeConfig({ capabilities = {}, results = {}, ...rest } = {}) {
  return { capabilities: { textDocumentSync: 1, ...capabilities }, results, ...rest };
}

function request(fixture, command, positionals = [], options = {}) {
  return {
    command,
    cwd: fixture.dir,
    projectDir: fixture.dir,
    env: {},
    positionals,
    options,
  };
}

function run(fixture, command, positionals = [], options = {}) {
  return execute(fixture.manager, request(fixture, command, positionals, options));
}

function range(startLine, startCharacter, endLine = startLine, endCharacter = startCharacter + 1) {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}

function location(uri, startLine, startCharacter, endLine, endCharacter) {
  return {
    uri: pathToUri(uri),
    range: range(startLine, startCharacter, endLine, endCharacter),
  };
}

test('renders a LocationLink definition with one-based positions and an excerpt', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: {
        'textDocument/definition': [
          {
            match: { uriEndsWith: 'app.ts', line: 1, character: 16 },
            result: [
              {
                targetUri: pathToUri(util),
                targetSelectionRange: range(3, 9, 3, 18),
                targetRange: range(3, 0, 6, 1),
              },
            ],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'src/util.ts:4:10  function parseArgs(argv: string[]): Options {\n');

  const [definition] = traceMessages(client, 'textDocument/definition');
  assert.deepEqual(definition.params.position, { line: 1, character: 16 });
});

test('renders references grouped by file and sends the declaration flag', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { referencesProvider: true },
      results: {
        'textDocument/references': [
          {
            match: { uriEndsWith: 'util.ts', line: 3, character: 9 },
            result: [
              location(util, 3, 9, 3, 18),
              location(app, 0, 9, 0, 18),
              location(app, 1, 16, 1, 25),
            ],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);
  fixture.manager.setFile(util, [client]);

  const included = await run(fixture, 'references', ['src/util.ts:4:10']);
  assert.equal(included.exitCode, 0);
  assert.equal(
    included.stdout,
    [
      '3 references in 2 files',
      'src/app.ts',
      "  1:10  import { parseArgs } from './util';",
      '  2:17  const options = parseArgs(process.argv.slice(2));',
      'src/util.ts',
      '  4:10  function parseArgs(argv: string[]): Options {',
      '',
    ].join('\n'),
  );

  const excluded = await run(fixture, 'references', ['src/util.ts:4:10'], {
    excludeDeclaration: true,
  });
  assert.equal(excluded.exitCode, 0);

  const messages = traceMessages(client, 'textDocument/references');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].params.context.includeDeclaration, true);
  assert.equal(messages[1].params.context.includeDeclaration, false);
});

test('renders hover with MarkupContent', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { hoverProvider: true },
      results: {
        'textDocument/hover': [
          {
            result: {
              contents: {
                kind: 'markdown',
                value:
                  'function parseArgs(argv: string[]): Options\nParses command line arguments.',
              },
            },
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'hover', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    'function parseArgs(argv: string[]): Options\nParses command line arguments.\n',
  );
});

test('renders hover with a MarkedString array flattened to text', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { hoverProvider: true },
      results: {
        'textDocument/hover': [
          {
            result: {
              contents: ['# parseArgs', { language: 'ts', value: 'function parseArgs()' }],
            },
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'hover', ['src/app.ts:2:17']);
  assert.equal(result.stdout, '# parseArgs\nfunction parseArgs()\n');
});

test('joins hover results from two servers with a blank line', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const first = await fixture.server(
    fakeConfig({
      capabilities: { hoverProvider: true },
      results: { 'textDocument/hover': [{ result: { contents: 'from typescript' } }] },
    }),
    { id: 'typescript' },
  );
  const second = await fixture.server(
    fakeConfig({
      capabilities: { hoverProvider: true },
      results: { 'textDocument/hover': [{ result: { contents: 'from deno' } }] },
    }),
    { id: 'deno' },
  );
  fixture.manager.setFile(app, [first, second]);

  const result = await run(fixture, 'hover', ['src/app.ts:2:17']);
  assert.equal(result.stdout, 'from typescript\n\nfrom deno\n');
});

test('renders a symbols tree and honours --depth', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const symbols = [
    {
      name: 'Options',
      kind: 11,
      range: range(0, 0, 2, 1),
      selectionRange: range(0, 10, 0, 17),
      children: [],
    },
    {
      name: 'parseArgs',
      kind: 12,
      range: range(3, 0, 6, 1),
      selectionRange: range(3, 9, 3, 18),
      children: [
        {
          name: 'result',
          kind: 13,
          range: range(4, 2, 4, 33),
          selectionRange: range(4, 8, 4, 14),
          children: [],
        },
      ],
    },
  ];
  const client = await fixture.server(
    fakeConfig({
      capabilities: { documentSymbolProvider: true },
      results: { 'textDocument/documentSymbol': [{ result: symbols }] },
    }),
  );
  fixture.manager.setFile(util, [client]);

  const full = await run(fixture, 'symbols', ['src/util.ts']);
  assert.equal(full.exitCode, 0);
  assert.equal(
    full.stdout,
    [
      'interface Options  1:1-3:2',
      'function parseArgs  4:1-7:2',
      '  variable result  5:3',
      '',
    ].join('\n'),
  );

  const depth = await run(fixture, 'symbols', ['src/util.ts'], { depth: 1 });
  assert.equal(depth.stdout, 'interface Options  1:1-3:2\nfunction parseArgs  4:1-7:2\n');
});

test('renders flat SymbolInformation results with the container name', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { documentSymbolProvider: true },
      results: {
        'textDocument/documentSymbol': [
          {
            result: [
              {
                name: 'parseArgs',
                kind: 12,
                containerName: 'util',
                location: location(util, 3, 9, 6, 1),
              },
            ],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(util, [client]);

  const result = await run(fixture, 'symbols', ['src/util.ts']);
  assert.equal(result.stdout, 'function parseArgs  4:10-7:2  (util)\n');
});

test('renders workspace symbols from running servers', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { workspaceSymbolProvider: true },
      results: {
        'workspace/symbol': [
          {
            match: { query: 'parse' },
            result: [
              {
                name: 'parseArgs',
                kind: 12,
                containerName: 'util',
                location: location(util, 3, 9, 3, 18),
              },
              { name: 'options', kind: 13, location: location(app, 1, 16, 1, 25) },
            ],
          },
        ],
      },
    }),
    { id: 'typescript' },
  );
  fixture.manager.setRunning([client]);

  const result = await run(fixture, 'workspace-symbols', ['parse']);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    ['function parseArgs  src/util.ts:4:10  (util)', 'variable options  src/app.ts:2:17', ''].join(
      '\n',
    ),
  );

  fixture.manager.setFile(app, [client]);
  const byFile = await run(fixture, 'workspace-symbols', ['parse'], { file: 'src/app.ts' });
  assert.equal(byFile.stdout, result.stdout);
  assert.equal(fixture.manager.clientsForCalls.length, 1);
});

test('filters workspace symbol servers by --language', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const python = await fixture.server(
    fakeConfig({
      capabilities: { workspaceSymbolProvider: true },
      results: {
        'workspace/symbol': [
          {
            result: [{ name: 'py_parse', kind: 12, location: location(util, 3, 9, 3, 18) }],
          },
        ],
      },
    }),
    { id: 'pyright' },
  );
  fixture.manager.setRunning([python]);
  fixture.manager.setStatus({
    servers: [{ id: 'pyright', group: 'python' }],
    disabled: [],
    notes: [],
  });

  const result = await run(fixture, 'workspace-symbols', ['parse'], { language: 'python' });
  assert.equal(result.stdout, 'function py_parse  src/util.ts:4:10\n');

  const missing = await run(fixture, 'workspace-symbols', ['parse'], { language: 'go' });
  assert.equal(missing.exitCode, 2);
  assert.equal(
    missing.stderr,
    'error: NO_SERVER: No running language server for language "go"\n' +
      '  pass --file <any file of that language> to start its server\n',
  );
});

test('resolves --language against the server group from status', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  // The client only carries its id; the group is available from status().
  const client = await fixture.server(
    fakeConfig({
      capabilities: { workspaceSymbolProvider: true },
      results: {
        'workspace/symbol': [
          {
            result: [{ name: 'grouped', kind: 12, location: location(util, 3, 9, 3, 18) }],
          },
        ],
      },
    }),
    { id: 'vtsls' },
  );
  fixture.manager.setRunning([client]);
  fixture.manager.setStatus({
    servers: [{ id: 'vtsls', group: 'typescript' }],
    disabled: [],
    notes: [],
  });

  const result = await run(fixture, 'workspace-symbols', ['parse'], { language: 'typescript' });
  assert.equal(result.stdout, 'function grouped  src/util.ts:4:10\n');
  assert.equal(fixture.manager.statusCalls.length, 1);
});

test('a status error while matching --language is reported instead of NO_SERVER', async (t) => {
  const fixture = await createFixture(t);
  const client = await fixture.server(
    fakeConfig({ capabilities: { workspaceSymbolProvider: true } }),
    { id: 'pyright' },
  );
  fixture.manager.setRunning([client]);
  fixture.manager.setStatus(() => {
    throw new LspcError('CONFIG_ERROR', 'invalid .lspc.json at project root');
  });

  const result = await run(fixture, 'workspace-symbols', ['parse'], { language: 'go' });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, 'error: CONFIG_ERROR: invalid .lspc.json at project root\n');
  assert.equal(fixture.manager.statusCalls.length, 1);
});

test('fails workspace symbols with NO_SERVER and a --file hint when nothing runs', async (t) => {
  const fixture = await createFixture(t);
  fixture.manager.setRunning([]);

  const result = await run(fixture, 'workspace-symbols', ['anything']);
  assert.equal(result.exitCode, 2);
  assert.equal(
    result.stderr,
    'error: NO_SERVER: No running language server\n' +
      '  pass --file <any file of that language> to start its server\n',
  );
});

function callHierarchyConfig(util, app) {
  return fakeConfig({
    capabilities: { callHierarchyProvider: true },
    results: {
      'textDocument/prepareCallHierarchy': [
        {
          match: { uriEndsWith: 'util.ts', line: 3, character: 9 },
          result: [
            {
              name: 'parseArgs',
              kind: 12,
              uri: pathToUri(util),
              range: range(3, 0, 6, 1),
              selectionRange: range(3, 9, 3, 18),
            },
          ],
        },
      ],
      'callHierarchy/incomingCalls': [
        {
          result: [
            {
              from: {
                name: 'main',
                kind: 12,
                uri: pathToUri(app),
                range: range(9, 0, 9, 4),
                selectionRange: range(9, 0, 9, 4),
              },
              fromRanges: [range(9, 0, 9, 4)],
            },
          ],
        },
      ],
      'callHierarchy/outgoingCalls': [
        {
          result: [
            {
              to: {
                name: 'result',
                kind: 13,
                uri: pathToUri(util),
                range: range(4, 2, 4, 33),
                selectionRange: range(4, 8, 4, 14),
              },
              fromRanges: [range(4, 2, 4, 14)],
            },
          ],
        },
      ],
    },
  });
}

test('renders incoming calls', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(callHierarchyConfig(util, app));
  fixture.manager.setFile(util, [client]);

  const result = await run(fixture, 'calls', ['src/util.ts:4:10']);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    'incoming calls to function parseArgs (src/util.ts:4:10)\n  main  src/app.ts:10:1\n',
  );
});

test('renders outgoing calls', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(callHierarchyConfig(util, app));
  fixture.manager.setFile(util, [client]);

  const result = await run(fixture, 'calls', ['src/util.ts:4:10'], { outgoing: true });
  assert.equal(
    result.stdout,
    'outgoing calls from function parseArgs (src/util.ts:4:10)\n  result  src/util.ts:5:9\n',
  );
});

test('renders both call directions with --both', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(callHierarchyConfig(util, app));
  fixture.manager.setFile(util, [client]);

  const result = await run(fixture, 'calls', ['src/util.ts:4:10'], { both: true });
  assert.equal(
    result.stdout,
    [
      'incoming calls to function parseArgs (src/util.ts:4:10)',
      '  main  src/app.ts:10:1',
      'outgoing calls from function parseArgs (src/util.ts:4:10)',
      '  result  src/util.ts:5:9',
      '',
    ].join('\n'),
  );
});

const APP_DIAGNOSTICS = [
  {
    range: range(6, 2, 6, 5),
    severity: 1,
    code: 'TS2322',
    source: 'typescript',
    message: "Type 'number' is not assignable to type 'string'.\nMore detail here.",
  },
  {
    range: range(1, 0, 1, 5),
    severity: 2,
    message: 'unused variable',
  },
  {
    range: range(2, 0, 2, 3),
    severity: 3,
    code: 'I1',
    source: 'ts',
    message: 'info here',
  },
];

test('renders diagnostics for several files with a summary', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const appClient = await fixture.server(
    fakeConfig({
      capabilities: {},
      diagnostics: { pushOnOpen: [{ items: APP_DIAGNOSTICS }] },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  const utilClient = await fixture.server(
    fakeConfig({
      capabilities: {},
      diagnostics: { pushOnOpen: [{ items: [] }] },
    }),
    { id: 'eslint', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [appClient]);
  fixture.manager.setFile(util, [utilClient]);

  const result = await run(fixture, 'diagnostics', ['src/app.ts', 'src/util.ts']);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'src/app.ts',
      '  2:1  warning  unused variable',
      '  3:1  info  I1  info here  (ts)',
      "  7:3  error  TS2322  Type 'number' is not assignable to type 'string'.  (typescript)",
      '      More detail here.',
      'src/util.ts: no diagnostics',
      '1 error, 1 warning, 1 info in 2 files',
      '',
    ].join('\n'),
  );
});

test('filters diagnostics by minimum severity', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {},
      diagnostics: { pushOnOpen: [{ items: APP_DIAGNOSTICS }] },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'diagnostics', ['src/app.ts'], { severity: 'warning' });
  assert.equal(
    result.stdout,
    [
      'src/app.ts',
      '  2:1  warning  unused variable',
      "  7:3  error  TS2322  Type 'number' is not assignable to type 'string'.  (typescript)",
      '      More detail here.',
      '1 error, 1 warning in 1 file',
      '',
    ].join('\n'),
  );
});

test('adds a stale note when diagnostics do not arrive in time', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(fakeConfig({ capabilities: {} }), {
    id: 'typescript',
    clientOptions: { diagnosticsSettleMs: 10 },
  });
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'diagnostics', ['src/app.ts'], { timeout: 50 });
  assert.equal(
    result.stdout,
    [
      'src/app.ts: no diagnostics',
      '0 errors, 0 warnings in 1 file',
      'note: src/app.ts: diagnostics may be stale (typescript did not report within 50 ms; use --timeout to wait longer)',
      '',
    ].join('\n'),
  );
});

test('waits for progress to end before reporting diagnostics published at its end', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {},
      progressOnInitialized: { title: 'Indexing', durationMs: 600 },
      diagnostics: { pushOnProgressEnd: [{ items: APP_DIAGNOSTICS }] },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'diagnostics', ['src/app.ts'], { timeout: 150 });
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'src/app.ts',
      '  2:1  warning  unused variable',
      '  3:1  info  I1  info here  (ts)',
      "  7:3  error  TS2322  Type 'number' is not assignable to type 'string'.  (typescript)",
      '      More detail here.',
      '1 error, 1 warning, 1 info in 1 file',
      '',
    ].join('\n'),
  );
});

test('reports a file as not checked when its server is still busy at the limit', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {},
      progressOnInitialized: { title: 'Indexing', durationMs: 60_000 },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [client]);

  const started = Date.now();
  const result = await run(fixture, 'diagnostics', ['src/app.ts'], {
    timeout: 100,
    diagnosticsBusyLimitMs: 600,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.exitCode, 3);
  assert.equal(
    result.stdout,
    [
      'src/app.ts: not checked (typescript is still busy: Indexing)',
      '0 errors, 0 warnings in 1 file, 1 not checked',
      '',
    ].join('\n'),
  );
  assert.ok(elapsed >= 500 && elapsed < 3000, `the busy wait took ${elapsed} ms`);
});

test('prints diagnostics that arrive during progress without waiting for it to end', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {},
      progressOnInitialized: { title: 'Indexing', durationMs: 60_000 },
      diagnostics: { pushOnOpen: [{ items: APP_DIAGNOSTICS }] },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [client]);

  const started = Date.now();
  const result = await run(fixture, 'diagnostics', ['src/app.ts'], { timeout: 5000 });
  const elapsed = Date.now() - started;
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'src/app.ts',
      '  2:1  warning  unused variable',
      '  3:1  info  I1  info here  (ts)',
      "  7:3  error  TS2322  Type 'number' is not assignable to type 'string'.  (typescript)",
      '      More detail here.',
      '1 error, 1 warning, 1 info in 1 file',
      '',
    ].join('\n'),
  );
  assert.ok(elapsed < 3000, `the call took ${elapsed} ms`);
});

test('reports a second file as not checked without another busy wait', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {},
      progressOnInitialized: { title: 'Indexing', durationMs: 60_000 },
    }),
    { id: 'typescript', clientOptions: { diagnosticsSettleMs: 10 } },
  );
  fixture.manager.setFile(app, [client]);
  fixture.manager.setFile(util, [client]);

  const started = Date.now();
  const result = await run(fixture, 'diagnostics', ['src/app.ts', 'src/util.ts'], {
    timeout: 200,
    diagnosticsBusyLimitMs: 1000,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.exitCode, 3);
  assert.equal(
    result.stdout,
    [
      'src/app.ts: not checked (typescript is still busy: Indexing)',
      'src/util.ts: not checked (typescript is still busy: Indexing)',
      '0 errors, 0 warnings in 2 files, 2 not checked',
      '',
    ].join('\n'),
  );
  // The first file waits out the limit; the second, whose server is still
  // busy after it, is not even opened, so it costs no further wait.
  const opened = traceMessages(client, 'textDocument/didOpen').map(
    (message) => message.params.textDocument.uri,
  );
  assert.deepEqual(opened, [pathToUri(app)]);
  assert.ok(elapsed < 1800, `the call took ${elapsed} ms`);
});

test('finds the second occurrence of --symbol on a line', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const twice = await fixture.write('src/twice.ts', 'parseArgs(parseArgs([]));\n');
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: {
        'textDocument/definition': [
          {
            match: { uriEndsWith: 'twice.ts', line: 0, character: 10 },
            result: [location(util, 3, 9, 3, 18)],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(twice, [client]);

  const result = await run(fixture, 'definition', ['src/twice.ts:1'], {
    symbol: 'parseArgs',
    occurrence: 2,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'src/util.ts:4:10  function parseArgs(argv: string[]): Options {\n');

  const [definition] = traceMessages(client, 'textDocument/definition');
  assert.deepEqual(definition.params.position, { line: 0, character: 10 });
});

const SYMBOLS_SOURCE = [
  'class Widget {',
  '  method parse() {}',
  '}',
  '',
  'function helper() {}',
  '',
  'function other() {}',
  '',
  'function parse() {}',
  '',
].join('\n');

function symbolLookupConfig(util) {
  return fakeConfig({
    capabilities: { definitionProvider: true, documentSymbolProvider: true },
    results: {
      'textDocument/documentSymbol': [
        {
          result: [
            {
              name: 'Widget',
              kind: 5,
              range: range(0, 0, 2, 1),
              selectionRange: range(0, 6, 0, 12),
              children: [
                {
                  name: 'parse',
                  kind: 6,
                  range: range(1, 2, 1, 20),
                  selectionRange: range(1, 9, 1, 14),
                  children: [],
                },
              ],
            },
            {
              name: 'parse',
              kind: 12,
              range: range(8, 0, 8, 22),
              selectionRange: range(8, 9, 8, 14),
              children: [],
            },
          ],
        },
      ],
      'textDocument/definition': [
        {
          match: { uriEndsWith: 'symbols.ts', line: 0, character: 6 },
          result: [location(util, 3, 9, 3, 18)],
        },
      ],
    },
  });
}

test('finds --symbol through documentSymbol and reports ambiguity', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const file = await fixture.write('src/symbols.ts', SYMBOLS_SOURCE);
  const client = await fixture.server(symbolLookupConfig(util));
  fixture.manager.setFile(file, [client]);

  const ambiguous = await run(fixture, 'definition', ['src/symbols.ts'], { symbol: 'parse' });
  assert.equal(ambiguous.exitCode, 1);
  assert.equal(
    ambiguous.stderr,
    [
      'error: AMBIGUOUS_SYMBOL: symbol "parse" is ambiguous in src/symbols.ts',
      '  method parse 2:10',
      '  function parse 9:10',
      '',
    ].join('\n'),
  );

  const found = await run(fixture, 'definition', ['src/symbols.ts'], { symbol: 'widget' });
  assert.equal(found.exitCode, 0);
  assert.equal(found.stdout, 'src/util.ts:4:10  function parseArgs(argv: string[]): Options {\n');

  const missing = await run(fixture, 'definition', ['src/symbols.ts'], { symbol: 'nope' });
  assert.equal(missing.exitCode, 1);
  assert.equal(
    missing.stderr,
    'error: SYMBOL_NOT_FOUND: symbol "nope" not found in src/symbols.ts\n',
  );
});

test('falls back to the first use of --symbol when the file only imports it', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const file = await fixture.write(
    'src/uses.ts',
    "import { parseArgs } from './util';\nconst options = parseArgs([]);\n",
  );
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true, documentSymbolProvider: true },
      results: {
        'textDocument/documentSymbol': [
          {
            result: [
              {
                name: 'options',
                kind: 14,
                range: range(1, 6, 1, 29),
                selectionRange: range(1, 6, 1, 13),
                children: [],
              },
            ],
          },
        ],
        'textDocument/definition': [
          {
            match: { uriEndsWith: 'uses.ts', line: 0, character: 9 },
            result: [location(util, 3, 9, 3, 18)],
          },
          {
            match: { uriEndsWith: 'uses.ts', line: 1, character: 16 },
            result: [location(util, 3, 9, 3, 18)],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(file, [client]);

  const first = await run(fixture, 'definition', ['src/uses.ts'], { symbol: 'parseArgs' });
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(
    first.stdout,
    'src/util.ts:4:10  function parseArgs(argv: string[]): Options {\n' +
      'note: src/uses.ts declares no "parseArgs"; using its use at 1:10\n',
  );

  const second = await run(fixture, 'definition', ['src/uses.ts'], {
    symbol: 'parseArgs',
    occurrence: 2,
  });
  assert.equal(second.exitCode, 0, second.stderr);
  assert.match(second.stdout, /using its use at 2:17\n$/);

  const missing = await run(fixture, 'definition', ['src/uses.ts'], {
    symbol: 'parseArgs',
    occurrence: 3,
  });
  assert.equal(missing.exitCode, 1);
  assert.equal(
    missing.stderr,
    'error: SYMBOL_NOT_FOUND: symbol "parseArgs" (occurrence 3) not found in src/uses.ts\n',
  );
});

test('reports BAD_LOCATION when a position command has no column or symbol', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  fixture.manager.setFile(app, []);

  const result = await run(fixture, 'definition', ['src/app.ts:2']);
  assert.equal(result.exitCode, 1);
  assert.equal(
    result.stderr,
    'error: BAD_LOCATION: location src/app.ts:2 has no column\n' + '  add :COL or --symbol NAME\n',
  );
});

test('converts columns around an emoji both into and out of the server', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const emoji = await fixture.write('src/emoji.ts', 'const 😀😀 = parseArgs([]);\n');
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: {
        'textDocument/definition': [
          {
            match: { uriEndsWith: 'emoji.ts', line: 0, character: 13 },
            result: [
              {
                targetUri: pathToUri(util),
                targetSelectionRange: range(7, 13, 7, 22),
                targetRange: range(7, 0, 7, 30),
              },
            ],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(emoji, [client]);

  const result = await run(fixture, 'definition', ['src/emoji.ts:1:12']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'src/util.ts:8:12  const 😀😀 = parseArgs([]);\n');

  const [definition] = traceMessages(client, 'textDocument/definition');
  assert.deepEqual(definition.params.position, { line: 0, character: 13 });
});

test('merges and deduplicates definitions from two servers', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const first = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: {
        'textDocument/definition': [{ result: [location(util, 3, 9, 3, 18)] }],
      },
    }),
    { id: 'typescript' },
  );
  const second = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: {
        'textDocument/definition': [
          { result: [location(util, 3, 9, 3, 18), location(app, 1, 16, 1, 25)] },
        ],
      },
    }),
    { id: 'deno' },
  );
  fixture.manager.setFile(app, [first, second]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(
    result.stdout,
    [
      'src/app.ts:2:17  const options = parseArgs(process.argv.slice(2));',
      'src/util.ts:4:10  function parseArgs(argv: string[]): Options {',
      '',
    ].join('\n'),
  );
});

test('skips a server that lacks the capability and fails when none has it', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const capable = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: { 'textDocument/definition': [{ result: [location(util, 3, 9, 3, 18)] }] },
    }),
    { id: 'typescript' },
  );
  const incapable = await fixture.server(fakeConfig({ capabilities: {} }), { id: 'lint' });
  fixture.manager.setFile(app, [capable, incapable]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'src/util.ts:4:10  function parseArgs(argv: string[]): Options {\n');

  fixture.manager.setFile(app, [incapable]);
  const unsupported = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(unsupported.exitCode, 2);
  assert.equal(unsupported.stderr, 'error: UNSUPPORTED: lint does not support definition\n');
});

test('turns one client request failure into a note', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const good = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: { 'textDocument/definition': [{ result: [location(util, 3, 9, 3, 18)] }] },
    }),
    { id: 'good' },
  );
  const bad = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      errors: { 'textDocument/definition': { code: -32603, message: 'boom' } },
    }),
    { id: 'bad' },
  );
  fixture.manager.setFile(app, [good, bad]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'src/util.ts:4:10  function parseArgs(argv: string[]): Options {',
      'note: bad: SERVER_ERROR: Server error -32603 for textDocument/definition: boom',
      '',
    ].join('\n'),
  );
});

test('reports the first error when every client fails', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const bad = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      errors: { 'textDocument/definition': { code: -32603, message: 'boom' } },
    }),
    { id: 'bad' },
  );
  fixture.manager.setFile(app, [bad]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 3);
  assert.match(
    result.stderr,
    /^error: SERVER_ERROR: Server error -32603 for textDocument\/definition: boom\n/,
  );
});

test('adds a readiness note while the server is still indexing', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { referencesProvider: true },
      progressOnInitialized: { title: 'Indexing', durationMs: 60_000 },
      results: {
        'textDocument/references': [{ result: [location(util, 3, 9, 3, 18)] }],
      },
    }),
    { id: 'typescript' },
  );
  fixture.manager.setFile(util, [client]);

  await waitFor(() => client.isBusy(), { label: 'progress begin' });

  const result = await run(fixture, 'references', ['src/util.ts:4:10'], {
    readinessTimeoutMs: 20,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      '1 reference in 1 file',
      'src/util.ts',
      '  4:10  function parseArgs(argv: string[]): Options {',
      'note: typescript is still indexing (Indexing); results may be incomplete',
      '',
    ].join('\n'),
  );
});

test('truncates results with --limit and says how many remain', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { referencesProvider: true },
      results: {
        'textDocument/references': [
          {
            result: [
              location(util, 3, 9, 3, 18),
              location(app, 0, 9, 0, 18),
              location(app, 1, 16, 1, 25),
            ],
          },
        ],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);
  fixture.manager.setFile(util, [client]);

  const result = await run(fixture, 'references', ['src/util.ts:4:10'], { limit: 2 });
  assert.equal(
    result.stdout,
    [
      '3 references in 2 files',
      'src/app.ts',
      "  1:10  import { parseArgs } from './util';",
      '  2:17  const options = parseArgs(process.argv.slice(2));',
      '… 1 more (raise --limit)',
      '',
    ].join('\n'),
  );
});

test('caps the whole stdout at 16000 characters', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const definitions = Array.from({ length: 300 }, (_unused, index) => ({
    targetUri: pathToUri(util),
    targetSelectionRange: range(3, index, 3, index + 1),
  }));
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: { 'textDocument/definition': [{ result: definitions }] },
    }),
  );
  fixture.manager.setFile(app, [client]);

  const result = await run(fixture, 'definition', ['src/app.ts:2:17'], { limit: 1_000 });
  assert.ok(result.stdout.length <= 16_000, `stdout was ${result.stdout.length} characters`);
  assert.equal(
    result.stdout.trimEnd().split('\n').at(-1),
    '… output truncated (limit 16000 characters)',
  );
});

test('prints the notes returned by clientsFor once', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: { definitionProvider: true },
      results: { 'textDocument/definition': [{ result: [location(util, 3, 9, 3, 18)] }] },
    }),
  );
  fixture.manager.setFile(
    app,
    [client],
    ['project config is untrusted', 'project config is untrusted'],
  );

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(
    result.stdout,
    [
      'src/util.ts:4:10  function parseArgs(argv: string[]): Options {',
      'note: project config is untrusted',
      '',
    ].join('\n'),
  );
});

test('maps NO_SERVER from the manager to exit code 2 with details', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  fixture.manager.setError(
    app,
    new LspcError('NO_SERVER', 'No server for TypeScript', {
      details: ['install typescript-language-server'],
    }),
  );

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 2);
  assert.equal(
    result.stderr,
    'error: NO_SERVER: No server for TypeScript\n  install typescript-language-server\n',
  );
});

test('maps an unexpected failure to INTERNAL with exit code 3', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  fixture.manager.setError(app, new Error('boom'));

  const result = await run(fixture, 'definition', ['src/app.ts:2:17']);
  assert.equal(result.exitCode, 3);
  assert.equal(result.stderr, 'error: INTERNAL: boom\n');
});

test('prints the empty result sentence for commands without matches', async (t) => {
  const fixture = await createFixture(t);
  const util = await fixture.write('src/util.ts', UTIL_SOURCE);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const client = await fixture.server(
    fakeConfig({
      capabilities: {
        definitionProvider: true,
        typeDefinitionProvider: true,
        implementationProvider: true,
        referencesProvider: true,
        hoverProvider: true,
        documentSymbolProvider: true,
        workspaceSymbolProvider: true,
      },
      results: {
        'textDocument/definition': [{ result: null }],
        'textDocument/typeDefinition': [{ result: null }],
        'textDocument/implementation': [{ result: null }],
        'textDocument/references': [{ result: null }],
        'textDocument/hover': [{ result: null }],
        'textDocument/documentSymbol': [{ result: [] }],
        'workspace/symbol': [{ result: [] }],
      },
    }),
  );
  fixture.manager.setFile(app, [client]);
  fixture.manager.setFile(util, [client]);
  fixture.manager.setRunning([client]);

  assert.equal(
    (await run(fixture, 'definition', ['src/app.ts:2:17'])).stdout,
    'No definition found.\n',
  );
  assert.equal(
    (await run(fixture, 'type-definition', ['src/app.ts:2:17'])).stdout,
    'No type definition found.\n',
  );
  assert.equal(
    (await run(fixture, 'implementation', ['src/app.ts:2:17'])).stdout,
    'No implementation found.\n',
  );
  assert.equal(
    (await run(fixture, 'references', ['src/app.ts:2:17'])).stdout,
    'No references found.\n',
  );
  assert.equal(
    (await run(fixture, 'hover', ['src/app.ts:2:17'])).stdout,
    'No hover information.\n',
  );
  assert.equal((await run(fixture, 'symbols', ['src/util.ts'])).stdout, 'No symbols found.\n');
  assert.equal(
    (await run(fixture, 'workspace-symbols', ['nothing'])).stdout,
    'No workspace symbols found.\n',
  );
});

test('renders servers without --file from a hand-written status object', async (t) => {
  const fixture = await createFixture(t);
  const status = {
    servers: [
      {
        id: 'typescript',
        name: 'TypeScript',
        group: 'typescript',
        enabled: true,
        source: 'builtin',
        executable: 'C:\\tools\\tsserver.cmd',
        installHint: 'npm i -g typescript-language-server',
        applies: true,
        reason: '',
        instances: [
          {
            root: fixture.dir,
            pid: 222,
            state: 'running',
            startedAt: Date.now() - 65_000,
            openDocuments: 2,
            progress: ['Indexing'],
            restarts: 2,
            logFile: 'C:\\logs\\typescript.log',
            brokenUntil: null,
            lastError: null,
          },
        ],
      },
      {
        id: 'deno',
        name: 'Deno',
        group: 'deno',
        enabled: true,
        source: 'global',
        executable: null,
        installHint: 'install deno',
        applies: false,
        reason: 'deno.json excludes TypeScript',
        instances: [],
      },
      {
        id: 'eslint',
        name: 'ESLint',
        group: 'lint',
        enabled: false,
        source: 'global',
        executable: 'eslint',
        installHint: 'npm i -g eslint',
        applies: false,
        reason: 'disabled',
        instances: [],
      },
    ],
    disabled: ['eslint'],
    notes: ['one status note'],
  };
  fixture.manager.setStatus(status);

  // The daemon line comes from the request, which the daemon fills in, not from the status.
  const result = await execute(fixture.manager, {
    ...request(fixture, 'servers'),
    daemon: { pid: 111, version: '0.1.0', startedAt: '2026-11-09T00:00:00.000Z' },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'daemon  pid 111  version 0.1.0  started 2026-11-09T00:00:00.000Z',
      'typescript (typescript)  builtin  C:\\tools\\tsserver.cmd',
      '  running  .  pid 222  up 1m 5s  2 open  indexing: Indexing  restarts 2',
      '  log: C:\\logs\\typescript.log',
      'deno (deno)  global  not installed: install deno',
      'disabled: eslint',
      'note: one status note',
      '',
    ].join('\n'),
  );
});

test('renders servers for one file with a not-used section', async (t) => {
  const fixture = await createFixture(t);
  const app = await fixture.write('src/app.ts', APP_SOURCE);
  const status = {
    servers: [
      {
        id: 'typescript',
        name: 'TypeScript',
        group: 'typescript',
        enabled: true,
        source: 'builtin',
        executable: 'C:\\tools\\tsserver.cmd',
        installHint: 'npm i -g typescript-language-server',
        applies: true,
        reason: '',
        instances: [
          {
            root: fixture.dir,
            pid: 222,
            state: 'running',
            startedAt: Date.now() - 65_000,
            openDocuments: 2,
            progress: ['Indexing'],
            restarts: 2,
            logFile: 'C:\\logs\\typescript.log',
            brokenUntil: null,
            lastError: null,
          },
        ],
      },
      {
        id: 'deno',
        name: 'Deno',
        group: 'deno',
        enabled: true,
        source: 'global',
        executable: null,
        installHint: 'install deno',
        applies: false,
        reason: 'deno.json excludes TypeScript',
        instances: [],
      },
    ],
    disabled: ['eslint'],
    notes: [],
  };
  fixture.manager.setStatus(status);

  const result = await run(fixture, 'servers', [], { file: 'src/app.ts' });
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    [
      'typescript (typescript)  builtin  C:\\tools\\tsserver.cmd',
      '  running  .  pid 222  up 1m 5s  2 open  indexing: Indexing  restarts 2',
      '  log: C:\\logs\\typescript.log',
      'not used:',
      '  deno: deno.json excludes TypeScript',
      '',
    ].join('\n'),
  );
  assert.equal(fixture.manager.statusCalls[0].file, path.resolve(app));
});

test('renders the restart result and passes the server id through', async (t) => {
  const fixture = await createFixture(t);
  fixture.manager.setRestart(2);

  const result = await run(fixture, 'restart', ['typescript']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'restarted 2 instances of typescript\n');
  assert.deepEqual(fixture.manager.restartCalls, ['typescript']);

  fixture.manager.setRestart(1);
  const all = await run(fixture, 'restart');
  assert.equal(all.stdout, 'restarted 1 instance\n');
});
