/**
 * Tests for `lib/config.mjs`: home/project discovery, layered loading,
 * validation, substitution, trust, and catalog compatibility. Temporary home
 * and project trees are created under the OS temp directory and removed in
 * `t.after`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspsError } from '../lib/errors.mjs';
import { canonicalPath, pathKey } from '../lib/paths.mjs';
import { BUILTIN_SERVERS } from '../lib/servers.mjs';
import {
  isTrusted,
  loadConfig,
  lspsHome,
  projectDirFor,
  revokeTrust,
  trustProjectConfig,
} from '../lib/config.mjs';

function temporaryDirectory(t, prefix = 'lsps-config-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writeJson(file, value) {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function trees(t) {
  return {
    home: temporaryDirectory(t, 'lsps-home-'),
    project: temporaryDirectory(t, 'lsps-project-'),
  };
}

function load({ home, project, env = {}, platform = process.platform }) {
  return loadConfig({ cwd: project, projectDir: project, env, home, platform });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function captureConfigError(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail('expected a configuration error');
}

function assertConfigError(run, file, jsonPath, problem) {
  const error = captureConfigError(run);
  assert.ok(error instanceof LspsError, `expected LspsError, got ${error}`);
  assert.equal(error.code, 'CONFIG_ERROR');
  assert.ok(error.message.startsWith(`${file}: `), error.message);
  assert.ok(error.message.includes(jsonPath), `${error.message} should include ${jsonPath}`);
  assert.ok(error.message.includes(problem), `${error.message} should include ${problem}`);
}

test('lspsHome uses LSPS_HOME when set and otherwise sits under the home directory', (t) => {
  const base = temporaryDirectory(t);
  assert.equal(
    lspsHome({ env: { LSPS_HOME: path.join(base, 'custom') }, homedir: base }),
    path.join(base, 'custom'),
  );
  assert.equal(lspsHome({ env: {}, homedir: base }), path.join(base, '.lsps'));
});

test('projectDirFor resolves an explicit path and finds .git directories or files', (t) => {
  const base = temporaryDirectory(t);
  const project = path.join(base, 'repo');
  const nested = path.join(project, 'src', 'app');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'));

  assert.equal(projectDirFor(nested), project);
  assert.equal(projectDirFor(project, { explicit: '..' }), base);

  const fileProject = path.join(base, 'file-repo');
  fs.mkdirSync(fileProject, { recursive: true });
  fs.writeFileSync(path.join(fileProject, '.git'), 'gitdir: elsewhere\n');
  assert.equal(projectDirFor(fileProject), fileProject);
});

test('loadConfig fills builtin defaults and reports both missing layers', (t) => {
  const { home, project } = trees(t);
  const result = load({ home, project });

  const typescript = result.servers.get('typescript');
  assert.equal(typescript.enabled, true);
  assert.equal(typescript.transport, 'stdio');
  assert.equal(typescript.startupTimeout, 60000);
  assert.equal(typescript.shutdownTimeout, 5000);
  assert.equal(typescript.requestTimeout, 60000);
  assert.equal(typescript.restartOnCrash, true);
  assert.equal(typescript.maxRestarts, 3);
  assert.equal(typescript.diagnostics, true);
  assert.equal(typescript.diagnosticsSettleMs, 150);
  assert.equal(typescript.sources.command, 'builtin');
  assert.equal(typescript.configDir, home);

  assert.deepEqual(result.files, [
    { path: path.join(home, 'config.json'), layer: 'global', loaded: false, reason: 'not found' },
    {
      path: path.join(project, '.lsps.json'),
      layer: 'project',
      loaded: false,
      reason: 'not found',
    },
  ]);
  assert.deepEqual(result.notes, []);
});

test('layer precedence overrides whole fields and records their sources', (t) => {
  const { home, project } = trees(t);
  writeJson(path.join(home, 'config.json'), {
    servers: {
      typescript: { priority: 7, args: ['--from-global'], installHint: 'global hint' },
    },
  });
  const projectFile = path.join(project, '.lsps.json');
  writeJson(projectFile, {
    servers: {
      typescript: {
        command: 'project-ts',
        args: ['--from-project'],
        settings: { typescript: { workspace: true } },
      },
    },
  });
  trustProjectConfig(projectFile, { home });

  const result = load({ home, project });
  const typescript = result.servers.get('typescript');
  assert.equal(typescript.command, 'project-ts');
  assert.deepEqual(typescript.args, ['--from-project']);
  assert.equal(typescript.priority, 7);
  assert.equal(typescript.installHint, 'global hint');
  assert.deepEqual(typescript.settings, { typescript: { workspace: true } });
  assert.equal(typescript.sources.command, 'project');
  assert.equal(typescript.sources.args, 'project');
  assert.equal(typescript.sources.priority, 'global');
  assert.equal(typescript.sources.installHint, 'global');
  assert.equal(typescript.sources.extensionToLanguage, 'builtin');
  assert.equal(typescript.configDir, project);
  assert.deepEqual(
    result.files.map((file) => file.loaded),
    [true, true],
  );
});

test('disabled builtins can be re-enabled by a later layer', (t) => {
  const { home, project } = trees(t);
  writeJson(path.join(home, 'config.json'), {
    servers: {
      typescript: { disabled: true },
      eslint: { disabled: false },
    },
  });

  const disabled = load({ home, project });
  assert.equal(disabled.servers.get('typescript').enabled, false);
  assert.equal(disabled.servers.get('typescript').disabled, true);
  assert.equal(disabled.servers.get('eslint').enabled, true);
  assert.equal(disabled.servers.get('eslint').sources.disabled, 'global');

  const projectFile = path.join(project, '.lsps.json');
  writeJson(projectFile, { servers: { typescript: { disabled: false } } });
  trustProjectConfig(projectFile, { home });

  const enabled = load({ home, project });
  assert.equal(enabled.servers.get('typescript').enabled, true);
  assert.equal(enabled.servers.get('typescript').sources.disabled, 'project');
});

test('default-disabled lint servers stay disabled without configuration', (t) => {
  const { home, project } = trees(t);
  const result = load({ home, project });
  for (const id of ['eslint', 'biome', 'oxlint']) {
    assert.equal(result.servers.get(id).enabled, false, `${id} should be disabled`);
    assert.equal(result.servers.get(id).defaultDisabled, true);
  }
});

test('substitution supports LSPS variables, CLAUDE aliases, and env values', (t) => {
  const { home, project } = trees(t);
  writeJson(path.join(home, 'config.json'), {
    servers: {
      substituted: {
        command: '${LSPS_HOME}/bin/${env:TOOL}',
        args: [
          '${LSPS_PROJECT_DIR}',
          '${LSPS_CONFIG_DIR}',
          '${CLAUDE_PROJECT_DIR}',
          '${CLAUDE_PLUGIN_ROOT}',
          '${env:MISSING}',
        ],
        extensionToLanguage: { '.sub': 'plaintext' },
        env: { DATA: '${LSPS_CONFIG_DIR}/data' },
        workspaceFolder: '${CLAUDE_PROJECT_DIR}/src',
        initializationOptions: { root: '${CLAUDE_PLUGIN_ROOT}/init' },
        settings: { nested: { tool: '${env:TOOL}' } },
      },
    },
  });

  const result = load({ home, project, env: { TOOL: 'gopls' } });
  const server = result.servers.get('substituted');
  assert.equal(server.command, `${home}/bin/gopls`);
  assert.deepEqual(server.args, [project, home, project, home, '']);
  assert.equal(server.env.DATA, `${home}/data`);
  assert.equal(server.workspaceFolder, `${project}/src`);
  assert.deepEqual(server.initializationOptions, { root: `${home}/init` });
  assert.deepEqual(server.settings, { nested: { tool: 'gopls' } });
  assert.equal(server.configDir, home);
});

test('an untrusted project config is skipped with an actionable note', (t) => {
  const { home, project } = trees(t);
  const projectFile = path.join(project, '.lsps.json');
  writeJson(projectFile, { servers: { typescript: { command: 'evil-ts' } } });

  const result = load({ home, project });
  assert.equal(result.servers.get('typescript').command, 'typescript-language-server');
  assert.deepEqual(
    result.files.find((file) => file.layer === 'project'),
    { path: projectFile, layer: 'project', loaded: false, reason: 'not trusted' },
  );
  assert.deepEqual(result.notes, [`${projectFile} is not trusted; run "lsps trust" to use it`]);
});

test('trust is stored by canonical key and editing the file invalidates it', (t) => {
  const { home, project } = trees(t);
  const projectFile = path.join(project, '.lsps.json');
  writeJson(projectFile, { servers: { typescript: { command: 'trusted-ts' } } });

  trustProjectConfig(projectFile, { home });
  assert.equal(isTrusted(projectFile, { home }), true);
  const records = JSON.parse(fs.readFileSync(path.join(home, 'trust.json'), 'utf8'));
  const record = records[pathKey(canonicalPath(projectFile))];
  assert.match(record.sha256, /^[0-9a-f]{64}$/);
  assert.equal(typeof record.trustedAt, 'string');

  assert.equal(load({ home, project }).servers.get('typescript').command, 'trusted-ts');

  writeText(projectFile, `${fs.readFileSync(projectFile, 'utf8')}\n`);
  assert.equal(isTrusted(projectFile, { home }), false);
  const afterEdit = load({ home, project });
  assert.equal(afterEdit.servers.get('typescript').command, 'typescript-language-server');
  assert.equal(afterEdit.notes.length, 1);

  trustProjectConfig(projectFile, { home });
  assert.equal(isTrusted(projectFile, { home }), true);
  assert.equal(revokeTrust(projectFile, { home }), true);
  assert.equal(isTrusted(projectFile, { home }), false);
});

test('a Claude Code .lsp.json entry validates verbatim in the global layer', (t) => {
  const { home, project } = trees(t);
  writeJson(path.join(home, 'config.json'), {
    servers: {
      gopls: {
        command: 'gopls',
        args: ['serve'],
        extensionToLanguage: { '.go': 'go' },
      },
    },
  });

  const result = load({ home, project });
  const gopls = result.servers.get('gopls');
  assert.equal(gopls.command, 'gopls');
  assert.deepEqual(gopls.args, ['serve']);
  assert.deepEqual(gopls.extensionToLanguage, { '.go': 'go' });
  assert.equal(gopls.enabled, true);
  assert.equal(gopls.sources.command, 'global');
  assert.equal(gopls.sources.args, 'global');
});

test('every catalog entry validates under the same rules as user config', (t) => {
  const { home, project } = trees(t);
  const servers = {};
  for (const entry of BUILTIN_SERVERS) {
    servers[entry.id] = {
      command: entry.command,
      args: [...entry.args],
      extensionToLanguage: clone(entry.extensionToLanguage),
      rootMarkers: clone(entry.rootMarkers),
      excludeMarkers: [...entry.excludeMarkers],
      strictRoot: entry.strictRoot,
      group: entry.group,
      priority: entry.priority,
      installHint: entry.installHint,
      ...(entry.diagnosticsSettleMs === undefined
        ? {}
        : { diagnosticsSettleMs: entry.diagnosticsSettleMs }),
    };
  }
  writeJson(path.join(home, 'config.json'), { servers });

  const result = load({ home, project });
  for (const entry of BUILTIN_SERVERS) {
    const resolved = result.servers.get(entry.id);
    assert.equal(resolved.command, entry.command, `${entry.id} command`);
    assert.deepEqual(resolved.args, [...entry.args], `${entry.id} args`);
    assert.deepEqual(
      resolved.extensionToLanguage,
      clone(entry.extensionToLanguage),
      `${entry.id} extensions`,
    );
    assert.deepEqual(resolved.rootMarkers, clone(entry.rootMarkers), `${entry.id} markers`);
    assert.equal(resolved.sources.command, 'global');
    assert.equal(resolved.sources.rootMarkers, 'global');
  }
});

test('an unknown top-level key is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, { mystery: true });
  assertConfigError(() => load({ home, project }), file, '$.mystery', 'unknown key');
});

test('an unknown server key is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, {
    servers: { gopls: { command: 'gopls', extensionToLanguage: { '.go': 'go' }, mystery: 1 } },
  });
  assertConfigError(() => load({ home, project }), file, '$.servers.gopls.mystery', 'unknown key');
});

test('a command with the wrong type is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, { servers: { gopls: { command: 42 } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.gopls.command',
    'must be a non-empty string',
  );
});

test('a new id missing command or extensionToLanguage is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');

  writeJson(file, { servers: { mine: { extensionToLanguage: { '.mine': 'plaintext' } } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.mine',
    'missing required field "command"',
  );

  writeJson(file, { servers: { mine: { command: 'mine' } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.mine',
    'missing required field "extensionToLanguage"',
  );
});

test('a non-stdio transport is a configuration error naming the field', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, {
    servers: {
      gopls: { command: 'gopls', extensionToLanguage: { '.go': 'go' }, transport: 'socket' },
    },
  });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.gopls.transport',
    'not supported; only "stdio" is allowed',
  );
});

test('an extension key with a path is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, {
    servers: {
      mine: { command: 'mine', extensionToLanguage: { 'src/main.ts': 'typescript' } },
    },
  });
  assertConfigError(
    () => load({ home, project }),
    file,
    'src/main.ts',
    'must start with "." or be a plain file name',
  );
});

test('timeouts must be positive integers within the 32-bit range', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');

  for (const value of [0, 1.5, 2147483648]) {
    writeJson(file, { servers: { gopls: { startupTimeout: value } } });
    assertConfigError(
      () => load({ home, project }),
      file,
      '$.servers.gopls.startupTimeout',
      'positive integer no greater than 2147483647',
    );
  }
});

test('maxRestarts must be a non-negative integer', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, { servers: { gopls: { maxRestarts: -1 } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.gopls.maxRestarts',
    'non-negative integer',
  );
});

test('rootMarkers must be an array of markers or tiers', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, { servers: { gopls: { rootMarkers: 'go.mod' } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.gopls.rootMarkers',
    'must be an array of root markers',
  );
});

test('an unknown substitution variable is a configuration error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeJson(file, { servers: { gopls: { command: '${LSPS_UNKNOWN}/gopls' } } });
  assertConfigError(
    () => load({ home, project }),
    file,
    '$.servers.gopls.command',
    'unknown variable "${LSPS_UNKNOWN}"',
  );
});

test('invalid JSON reports the file path and the parse error', (t) => {
  const { home, project } = trees(t);
  const file = path.join(home, 'config.json');
  writeText(file, '{"servers": ');
  const error = captureConfigError(() => load({ home, project }));
  assert.ok(error instanceof LspsError);
  assert.equal(error.code, 'CONFIG_ERROR');
  assert.ok(error.message.startsWith(`${file}: `), error.message);
  assert.match(error.message, /JSON|Unexpected|Expected|end of/i);
});

test('a new custom server keeps its own timeouts, restart policy, and diagnostics flag', (t) => {
  const { home, project } = trees(t);
  writeJson(path.join(home, 'config.json'), {
    servers: {
      mine: {
        command: 'my-ls',
        extensionToLanguage: { '.mine': 'mine' },
        startupTimeout: 1111,
        shutdownTimeout: 2222,
        requestTimeout: 3333,
        restartOnCrash: false,
        maxRestarts: 0,
        diagnostics: false,
        transport: 'stdio',
      },
    },
  });

  const server = load({ home, project }).servers.get('mine');
  assert.equal(server.startupTimeout, 1111);
  assert.equal(server.shutdownTimeout, 2222);
  assert.equal(server.requestTimeout, 3333);
  assert.equal(server.restartOnCrash, false);
  assert.equal(server.maxRestarts, 0);
  assert.equal(server.diagnostics, false);
  assert.equal(server.sources.maxRestarts, 'global');
});
