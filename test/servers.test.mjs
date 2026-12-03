/**
 * Tests for `lib/servers.mjs`: catalog shape and coverage, marker behaviour,
 * custom root walks, and the per-server prepare hooks. Temporary trees live
 * under the OS temp directory and are removed in `t.after`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from '../lib/paths.mjs';
import { findRoot } from '../lib/resolve.mjs';
import { BUILTIN_SERVERS } from '../lib/servers.mjs';
import { temporaryDirectory, writeFile } from './helpers/temp.mjs';

const LANGUAGE_IDS = new Set([
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
  'python',
  'go',
  'rust',
  'c',
  'cpp',
  'java',
  'kotlin',
  'csharp',
  'fsharp',
  'lua',
  'shellscript',
  'yaml',
  'json',
  'jsonc',
  'css',
  'scss',
  'less',
  'html',
  'vue',
  'svelte',
  'astro',
  'php',
  'ruby',
  'elixir',
  'zig',
  'dart',
  'ocaml',
  'haskell',
  'swift',
  'terraform',
  'latex',
  'bibtex',
  'dockerfile',
  'gleam',
  'clojure',
  'nix',
  'typst',
  'markdown',
  'toml',
]);

const EXPECTED_IDS = [
  'typescript',
  'vtsls',
  'deno',
  'pyright',
  'basedpyright',
  'ty',
  'pylsp',
  'gopls',
  'rust-analyzer',
  'clangd',
  'jdtls',
  'kotlin-lsp',
  'roslyn',
  'csharp-ls',
  'fsautocomplete',
  'lua-language-server',
  'bash-language-server',
  'yaml-language-server',
  'vscode-json-language-server',
  'vscode-css-language-server',
  'vscode-html-language-server',
  'vue-language-server',
  'svelte-language-server',
  'astro-language-server',
  'intelephense',
  'ruby-lsp',
  'solargraph',
  'elixir-ls',
  'zls',
  'dart',
  'ocamllsp',
  'haskell-language-server',
  'sourcekit-lsp',
  'terraform-ls',
  'texlab',
  'docker-langserver',
  'gleam',
  'clojure-lsp',
  'nixd',
  'tinymist',
  'marksman',
  'taplo',
  'eslint',
  'biome',
  'oxlint',
];

const EXPECTED_GROUPS = [
  'typescript',
  'deno',
  'python',
  'go',
  'rust',
  'c',
  'java',
  'kotlin',
  'csharp',
  'fsharp',
  'lua',
  'bash',
  'yaml',
  'json',
  'css',
  'html',
  'vue',
  'svelte',
  'astro',
  'php',
  'ruby',
  'elixir',
  'zig',
  'dart',
  'ocaml',
  'haskell',
  'swift',
  'terraform',
  'latex',
  'dockerfile',
  'gleam',
  'clojure',
  'nix',
  'typst',
  'markdown',
  'toml',
  'lint',
];

function pythonExecutable(venv, platform) {
  return path.join(
    venv,
    platform === 'win32' ? 'Scripts' : 'bin',
    platform === 'win32' ? 'python.exe' : 'python',
  );
}

function serverById(id) {
  const server = BUILTIN_SERVERS.find((entry) => entry.id === id);
  assert.ok(server, `no catalog entry ${id}`);
  return server;
}

test('the catalog and every entry are frozen', () => {
  assert.equal(Object.isFrozen(BUILTIN_SERVERS), true);
  for (const server of BUILTIN_SERVERS) {
    assert.equal(Object.isFrozen(server), true, `${server.id} should be frozen`);
    assert.equal(Object.isFrozen(server.args), true);
    assert.equal(Object.isFrozen(server.extensionToLanguage), true);
    assert.equal(Object.isFrozen(server.rootMarkers), true);
    assert.equal(Object.isFrozen(server.excludeMarkers), true);
  }
});

test('no two catalog entries share an id', () => {
  const ids = BUILTIN_SERVERS.map((server) => server.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('the catalog covers every expected server id and group', () => {
  assert.deepEqual(BUILTIN_SERVERS.map((server) => server.id).sort(), [...EXPECTED_IDS].sort());
  const groups = new Set(BUILTIN_SERVERS.map((server) => server.group));
  for (const group of EXPECTED_GROUPS) assert.ok(groups.has(group), `missing group ${group}`);
});

test('every extension key is a dot extension or a plain file name', () => {
  for (const server of BUILTIN_SERVERS) {
    for (const key of Object.keys(server.extensionToLanguage)) {
      assert.ok(key !== '' && key !== '.' && key !== '..', `${server.id}: empty extension key`);
      assert.ok(!/[\\/]/.test(key), `${server.id}: ${key} contains a separator`);
      assert.ok(!/[*?<>|"]/.test(key), `${server.id}: ${key} is not a plain name`);
      if (key.startsWith('.')) {
        assert.ok(key.length > 1, `${server.id}: ${key} is only a dot`);
      }
    }
  }
});

test('every extension maps to an LSP language id', () => {
  for (const server of BUILTIN_SERVERS) {
    for (const [extension, languageId] of Object.entries(server.extensionToLanguage)) {
      assert.ok(
        LANGUAGE_IDS.has(languageId),
        `${server.id}: ${extension} maps to unknown language ${languageId}`,
      );
    }
  }
});

test('exactly the lint servers are disabled by default', () => {
  assert.deepEqual(
    BUILTIN_SERVERS.filter((server) => server.defaultDisabled === true).map((server) => server.id),
    ['eslint', 'biome', 'oxlint'],
  );
});

test('the gopls catalog tiers prefer a go.work above a nearer go.mod', (t) => {
  const project = temporaryDirectory(t);
  const nested = path.join(project, 'service');
  const file = path.join(nested, 'cmd', 'main.go');
  writeFile(path.join(project, 'go.work'), 'go 1.22\n');
  writeFile(path.join(nested, 'go.mod'), 'module example.com/service\n');
  writeFile(file, 'package main\n');

  const result = findRoot(file, {
    markers: serverById('gopls').rootMarkers,
    boundary: project,
    platform: process.platform,
  });
  assert.equal(result.root, project);
});

test('the roslyn glob markers find a csproj directory', (t) => {
  const project = temporaryDirectory(t);
  const file = path.join(project, 'src', 'Program.cs');
  writeFile(path.join(project, 'App.csproj'), '<Project />');
  writeFile(file, 'class Program {}\n');

  const result = findRoot(file, {
    markers: serverById('roslyn').rootMarkers,
    boundary: project,
    platform: process.platform,
  });
  assert.equal(result.root, project);
});

test('the typescript exclude markers skip a nearer deno project', (t) => {
  const project = temporaryDirectory(t);
  const denoProject = path.join(project, 'deno-app');
  const file = path.join(denoProject, 'src', 'main.ts');
  writeFile(path.join(project, 'package.json'), '{}');
  writeFile(path.join(denoProject, 'deno.json'), '{}');
  writeFile(file, '');

  const result = findRoot(file, {
    markers: serverById('typescript').rootMarkers,
    excludeMarkers: serverById('typescript').excludeMarkers,
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: null, excluded: true, excludeMarker: 'deno.json' });
});

test('the deno catalog entry is a strict root', (t) => {
  const project = temporaryDirectory(t);
  const file = path.join(project, 'src', 'main.ts');
  writeFile(file, '');

  const result = findRoot(file, {
    markers: serverById('deno').rootMarkers,
    strict: serverById('deno').strictRoot,
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: null, excluded: false, excludeMarker: null });
});

test('rust-analyzer climbs to an outer Cargo workspace', (t) => {
  const project = temporaryDirectory(t);
  const member = path.join(project, 'member');
  const file = path.join(member, 'src', 'main.rs');
  writeFile(path.join(project, 'Cargo.toml'), '[workspace]\nmembers = ["member"]\n');
  writeFile(path.join(member, 'Cargo.toml'), '[package]\nname = "member"\nversion = "0.1.0"\n');
  writeFile(file, 'fn main() {}\n');

  const root = serverById('rust-analyzer').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, project);
});

test('rust-analyzer crosses intermediate directories without a Cargo.toml', (t) => {
  const project = temporaryDirectory(t);
  const member = path.join(project, 'crates', 'member');
  const file = path.join(member, 'src', 'main.rs');
  writeFile(path.join(project, 'Cargo.toml'), '[workspace]\nmembers = ["crates/member"]\n');
  writeFile(path.join(member, 'Cargo.toml'), '[package]\nname = "member"\nversion = "0.1.0"\n');
  writeFile(file, 'fn main() {}\n');

  const root = serverById('rust-analyzer').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, project);
});

test('rust-analyzer ignores commented-out and dotted workspace tables', (t) => {
  const project = temporaryDirectory(t);
  const member = path.join(project, 'member');
  const file = path.join(member, 'src', 'main.rs');
  writeFile(
    path.join(project, 'Cargo.toml'),
    '# [workspace]\n[workspace.package]\nversion = "1.0.0"\n[package]\nname = "top"\n',
  );
  writeFile(path.join(member, 'Cargo.toml'), '[package]\nname = "member"\n');
  writeFile(file, 'fn main() {}\n');

  const root = serverById('rust-analyzer').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, member);
});

test('jdtls follows a nested Maven module chain to the outermost POM', (t) => {
  const project = temporaryDirectory(t);
  const services = path.join(project, 'services');
  const api = path.join(services, 'api');
  const file = path.join(api, 'src', 'main', 'java', 'App.java');
  writeFile(
    path.join(project, 'pom.xml'),
    '<project><modules><module>services</module></modules></project>\n',
  );
  writeFile(
    path.join(services, 'pom.xml'),
    '<project><modules><!-- <module>legacy</module> --><module>api</module></modules></project>\n',
  );
  writeFile(path.join(api, 'pom.xml'), '<project />\n');
  writeFile(file, 'class App {}\n');

  const root = serverById('jdtls').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, project);
});

test('jdtls stops the Maven chain when a parent does not list the child', (t) => {
  const project = temporaryDirectory(t);
  const service = path.join(project, 'service');
  const file = path.join(service, 'src', 'main', 'java', 'App.java');
  writeFile(path.join(project, 'pom.xml'), '<project />\n');
  writeFile(path.join(service, 'pom.xml'), '<project />\n');
  writeFile(file, 'class App {}\n');

  const root = serverById('jdtls').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, service);
});

test('jdtls prefers a Gradle settings file above a nearer build file', (t) => {
  const project = temporaryDirectory(t);
  const service = path.join(project, 'service');
  const file = path.join(service, 'src', 'main', 'java', 'App.java');
  writeFile(path.join(project, 'settings.gradle'), "rootProject.name = 'app'\n");
  writeFile(path.join(service, 'build.gradle'), "plugins { id 'java' }\n");
  writeFile(file, 'class App {}\n');

  const root = serverById('jdtls').resolveRoot(file, {
    projectDir: project,
    platform: process.platform,
  });
  assert.equal(root, project);
});

test('typescript and vtsls prepare hooks find the workspace TypeScript lib', (t) => {
  const project = temporaryDirectory(t);
  const root = path.join(project, 'packages', 'app');
  const lib = path.join(project, 'node_modules', 'typescript', 'lib');
  writeFile(path.join(lib, 'tsserver.js'), '');
  writeFile(path.join(root, 'src', 'index.ts'), '');

  const ctx = { root, projectDir: project, env: {}, platform: process.platform };
  const typescript = serverById('typescript').prepare(ctx).initializationOptions.tsserver;
  assert.equal(typescript.path, lib);
  assert.equal(typescript.useSyntaxServer, 'never');
  const vtsls = serverById('vtsls').prepare(ctx);
  assert.equal(vtsls.initializationOptions.typescript.tsdk, lib);
  assert.equal(vtsls.settings.typescript.tsdk, lib);
  assert.equal(vtsls.initializationOptions.typescript.tsserver.useSyntaxServer, 'never');
  assert.equal(vtsls.settings.typescript.tsserver.useSyntaxServer, 'never');
});

test('the typescript prepare hooks disable the syntax server without a workspace TypeScript', (t) => {
  const project = temporaryDirectory(t);
  const root = path.join(project, 'app');
  writeFile(path.join(root, 'main.mjs'), 'export const value = 1;\n');

  const ctx = { root, projectDir: project, env: {}, platform: process.platform };
  const initializationOptions = serverById('typescript').prepare(ctx).initializationOptions;
  assert.deepEqual(initializationOptions, { tsserver: { useSyntaxServer: 'never' } });

  const vtsls = serverById('vtsls').prepare(ctx);
  assert.deepEqual(vtsls.initializationOptions, {
    typescript: { tsserver: { useSyntaxServer: 'never' } },
  });
  assert.deepEqual(vtsls.settings, { typescript: { tsserver: { useSyntaxServer: 'never' } } });
});

test('python prepare hooks prefer VIRTUAL_ENV and fall back to a local venv', (t) => {
  const project = temporaryDirectory(t);
  const root = path.join(project, 'service');
  const virtualEnv = path.join(project, 'virtual');
  const localVenv = path.join(root, '.venv');
  const virtualPython = pythonExecutable(virtualEnv, process.platform);
  const localPython = pythonExecutable(localVenv, process.platform);
  writeFile(virtualPython, '');
  writeFile(localPython, '');
  writeFile(path.join(root, 'main.py'), '');

  const withVirtual = serverById('pyright').prepare({
    root,
    projectDir: project,
    env: { VIRTUAL_ENV: virtualEnv },
    platform: process.platform,
  });
  assert.equal(withVirtual.settings.python.pythonPath, virtualPython);

  const fallback = serverById('pylsp').prepare({
    root,
    projectDir: project,
    env: {},
    platform: process.platform,
  });
  assert.equal(fallback.settings.python.pythonPath, localPython);
});

test('the jdtls prepare hook derives a stable cache data directory', (t) => {
  const project = temporaryDirectory(t);
  const home = path.join(project, 'home');
  const root = path.join(project, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  const hash = crypto
    .createHash('sha256')
    .update(pathKey(root, { platform: process.platform }))
    .digest('hex')
    .slice(0, 12);

  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: project,
    env: {},
    platform: process.platform,
    home,
  });
  assert.deepEqual(overrides.args, ['-data', path.join(home, 'cache', 'jdtls', hash)]);
});

test('the jdtls prepare hook sets a Gradle daemon registry under the lspc home', () => {
  const home = path.join(path.sep, 'lspc-home');
  const root = path.join(path.sep, 'workspace');
  const hash = crypto
    .createHash('sha256')
    .update(pathKey(root, { platform: process.platform }))
    .digest('hex')
    .slice(0, 12);

  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: root,
    env: {},
    platform: process.platform,
    home,
  });
  const registry = path.join(home, 'cache', 'gradle-daemon');
  assert.deepEqual(overrides.env, {
    JDK_JAVA_OPTIONS: `-Dorg.gradle.daemon.registry.base=${registry}`,
  });
  assert.deepEqual(overrides.args, ['-data', path.join(home, 'cache', 'jdtls', hash)]);
});

test('the jdtls prepare hook appends the registry option to an existing JDK_JAVA_OPTIONS', () => {
  const home = path.join(path.sep, 'lspc-home');
  const root = path.join(path.sep, 'workspace');
  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: root,
    env: { JDK_JAVA_OPTIONS: '-Xmx2g -XX:+UseG1GC' },
    platform: process.platform,
    home,
  });
  const registry = path.join(home, 'cache', 'gradle-daemon');
  assert.equal(
    overrides.env.JDK_JAVA_OPTIONS,
    `-Xmx2g -XX:+UseG1GC -Dorg.gradle.daemon.registry.base=${registry}`,
  );
});

test('the jdtls prepare hook keeps a JDK_JAVA_OPTIONS that already names a Gradle registry', () => {
  const root = path.join(path.sep, 'workspace');
  const existing = '-Dorg.gradle.daemon.registry.base=/shared/registry -Xmx2g';
  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: root,
    env: { JDK_JAVA_OPTIONS: existing },
    platform: process.platform,
    home: path.join(path.sep, 'lspc-home'),
  });
  assert.deepEqual(overrides.env, { JDK_JAVA_OPTIONS: existing });
});

test('the jdtls prepare hook quotes a Gradle registry path that contains a space', () => {
  const home = path.join(path.sep, 'lspc home');
  const root = path.join(path.sep, 'workspace');
  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: root,
    env: {},
    platform: process.platform,
    home,
  });
  const registry = path.join(home, 'cache', 'gradle-daemon');
  assert.equal(overrides.env.JDK_JAVA_OPTIONS, `"-Dorg.gradle.daemon.registry.base=${registry}"`);
});

test('the jdtls prepare hook keeps the spelling of an existing Windows JDK_JAVA_OPTIONS', () => {
  const overrides = serverById('jdtls').prepare({
    root: 'C:\\workspace',
    projectDir: 'C:\\workspace',
    env: { Jdk_Java_Options: '-Xmx2g' },
    platform: 'win32',
    home: 'C:\\lspc-home',
  });
  assert.deepEqual(overrides.env, {
    Jdk_Java_Options:
      '-Xmx2g -Dorg.gradle.daemon.registry.base=C:\\lspc-home\\cache\\gradle-daemon',
  });
});

test('the jdtls prepare hook takes the registry from LSPC_HOME when no home is given', () => {
  const home = path.join(path.sep, 'lspc-env-home');
  const root = path.join(path.sep, 'workspace');
  const overrides = serverById('jdtls').prepare({
    root,
    projectDir: root,
    env: { LSPC_HOME: home },
    platform: process.platform,
  });
  const registry = path.join(home, 'cache', 'gradle-daemon');
  assert.equal(overrides.env.JDK_JAVA_OPTIONS, `-Dorg.gradle.daemon.registry.base=${registry}`);
  assert.equal(overrides.args[0], '-data');
  assert.equal(path.dirname(overrides.args[1]), path.join(home, 'cache', 'jdtls'));
});

test('intelephense disables telemetry in its initialization options', () => {
  const server = serverById('intelephense');
  assert.deepEqual(server.initializationOptions, { telemetry: { enabled: false } });
});
