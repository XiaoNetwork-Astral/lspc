/**
 * Built-in language-server catalog. This module owns the static server
 * definitions, their default commands and markers, and the small hooks that
 * adjust a definition for a concrete workspace. It does not read user
 * configuration, resolve executables, spawn processes, or decide which server
 * wins for a file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { isInside, pathKey, platformPath } from './paths.mjs';
import { splitLines } from './text.mjs';
import {
  directoriesUpToProject,
  envValue,
  findRoot,
  isFile,
  pythonEnvironmentDirs,
} from './resolve.mjs';

function contextPlatform(ctx) {
  return ctx?.platform ?? process.platform;
}

function contextHome(ctx, platform) {
  if (typeof ctx?.home === 'string' && ctx.home !== '') return ctx.home;
  const fromEnv = envValue(ctx?.env, 'LSPC_HOME', platform);
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  if (typeof process.env.LSPC_HOME === 'string' && process.env.LSPC_HOME !== '') {
    return process.env.LSPC_HOME;
  }
  return platformPath(platform).join(os.homedir(), '.lspc');
}

/** Searches from the root toward the project boundary for TypeScript's lib. */
function findTypescriptLib(root, projectDir, platform) {
  if (typeof root !== 'string' || root === '') return null;
  const api = platformPath(platform);
  for (const directory of directoriesUpToProject(root, projectDir, { platform })) {
    const lib = api.join(directory, 'node_modules', 'typescript', 'lib');
    if (isFile(api.join(lib, 'tsserver.js'))) return lib;
  }
  return null;
}

function typescriptPrepare(ctx = {}) {
  const lib = findTypescriptLib(ctx.root, ctx.projectDir, ctx.platform ?? process.platform);
  // Without this, tsserver runs a separate syntax server that answers a
  // cross-file definition on the first query with the local import binding.
  // A single semantic server resolves the module before answering.
  const tsserver = { useSyntaxServer: 'never' };
  if (lib !== null) tsserver.path = lib;
  return { initializationOptions: { tsserver } };
}

function vtslsPrepare(ctx = {}) {
  const lib = findTypescriptLib(ctx.root, ctx.projectDir, ctx.platform ?? process.platform);
  const typescript = { tsserver: { useSyntaxServer: 'never' } };
  if (lib !== null) typescript.tsdk = lib;
  // VTSLS reads workspace/configuration, while other clients pass the same
  // preference as an initialization option, so both spellings are returned.
  return {
    initializationOptions: { typescript: { ...typescript } },
    settings: { typescript: { ...typescript } },
  };
}

function pythonInterpreter({ root, env, platform }) {
  if (typeof root !== 'string' || root === '') return null;
  const api = platformPath(platform);
  const executable = platform === 'win32' ? 'python.exe' : 'python';
  const scriptDir = platform === 'win32' ? 'Scripts' : 'bin';
  for (const directory of pythonEnvironmentDirs([root], { env, platform })) {
    const interpreter = api.join(directory, scriptDir, executable);
    if (isFile(interpreter)) return interpreter;
  }
  return null;
}

function pythonPrepare(ctx) {
  const platform = contextPlatform(ctx);
  const pythonPath = pythonInterpreter({ ...ctx, platform });
  if (pythonPath === null) return {};
  return { settings: { python: { pythonPath } } };
}

const GRADLE_REGISTRY_PROPERTY = '-Dorg.gradle.daemon.registry.base=';

/** The spelling under which ctx.env stores a variable; Windows names are case-insensitive. */
function envKey(env, name, platform) {
  if (platform !== 'win32') return name;
  const wanted = name.toLowerCase();
  return Object.keys(env ?? {}).find((key) => key.toLowerCase() === wanted) ?? name;
}

// The Java launcher strips one pair of surrounding quotes, so a path with spaces stays whole.
function gradleRegistryOption(registryDir) {
  const option = `${GRADLE_REGISTRY_PROPERTY}${registryDir}`;
  return /\s/.test(registryDir) ? `"${option}"` : option;
}

/**
 * Adds the Gradle registry option to the JDK_JAVA_OPTIONS value that jdtls inherits. A value
 * that already names a registry was chosen by the user and is returned unchanged.
 */
function javaOptionsWithRegistry(current, registryDir) {
  if (typeof current !== 'string' || current.trim() === '') {
    return gradleRegistryOption(registryDir);
  }
  if (current.includes(GRADLE_REGISTRY_PROPERTY)) return current;
  return `${current} ${gradleRegistryOption(registryDir)}`;
}

function jdtlsPrepare(ctx) {
  const platform = contextPlatform(ctx);
  const api = platformPath(platform);
  const rootKey = pathKey(ctx?.root ?? '', { platform });
  const hash = crypto.createHash('sha256').update(rootKey).digest('hex').slice(0, 12);
  const home = contextHome(ctx, platform);
  const dataDir = api.join(home, 'cache', 'jdtls', hash);
  // Point the Gradle Tooling API in jdtls at a registry of its own, so a command-line gradlew
  // build cannot reuse those daemons and end up under jdtls's process tree.
  const registryDir = api.join(home, 'cache', 'gradle-daemon');
  const name = envKey(ctx?.env, 'JDK_JAVA_OPTIONS', platform);
  const current = ctx?.env?.[name];
  return {
    args: ['-data', dataDir],
    env: { [name]: javaOptionsWithRegistry(current, registryDir) },
  };
}

function boundaryFor(file, projectDir, platform) {
  const api = platformPath(platform);
  if (typeof projectDir === 'string' && isInside(file, projectDir, { platform })) {
    return api.normalize(projectDir);
  }
  return api.parse(api.dirname(api.normalize(file))).root;
}

function nearestMarker(file, markers, boundary, platform) {
  return findRoot(file, { markers, boundary, strict: true, platform }).root;
}

/** A real TOML `[workspace]` table header, never a comment or a value. */
function hasWorkspaceTable(cargoToml) {
  if (!isFile(cargoToml)) return false;
  let text;
  try {
    text = fs.readFileSync(cargoToml, 'utf8');
  } catch {
    return false;
  }
  for (const line of splitLines(text)) {
    if (line.trimStart().startsWith('#')) continue;
    if (/^\s*\[\s*workspace\s*\]\s*(?:#.*)?$/.test(line)) return true;
  }
  return false;
}

function rustResolveRoot(file, ctx) {
  const platform = contextPlatform(ctx);
  const api = platformPath(platform);
  const boundary = boundaryFor(file, ctx?.projectDir, platform);
  const nearest = nearestMarker(file, ['Cargo.toml'], boundary, platform);
  if (nearest === null) return null;

  let result = nearest;
  let current = nearest;
  for (;;) {
    const parent = api.dirname(current);
    if (parent === current) break;
    if (!isInside(parent, boundary, { platform })) break;
    // Members need not sit directly under the workspace root: directories
    // between them often have no Cargo.toml, so every ancestor is checked and
    // the outermost workspace wins.
    if (hasWorkspaceTable(api.join(parent, 'Cargo.toml'))) result = parent;
    current = parent;
  }
  return result;
}

function normalizeModulePath(value) {
  let normalized = value.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized.replace(/\/+$/, '');
}

/** True when a parent POM lists the child directory in one of its modules. */
function pomListsModule(pomPath, childRelative) {
  if (!isFile(pomPath)) return false;
  let content;
  try {
    content = fs.readFileSync(pomPath, 'utf8');
  } catch {
    return false;
  }

  const wanted = normalizeModulePath(childRelative);
  if (wanted === '') return false;
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, '');
  for (const block of withoutComments.matchAll(/<modules>([\s\S]*?)<\/modules>/g)) {
    for (const module of block[1].matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
      if (normalizeModulePath(module[1]) === wanted) return true;
    }
  }
  return false;
}

function jdtlsResolveRoot(file, ctx) {
  const platform = contextPlatform(ctx);
  const api = platformPath(platform);
  const boundary = boundaryFor(file, ctx?.projectDir, platform);

  const settings = nearestMarker(
    file,
    ['settings.gradle', 'settings.gradle.kts'],
    boundary,
    platform,
  );
  if (settings !== null) return settings;

  const nearestPom = nearestMarker(file, ['pom.xml'], boundary, platform);
  if (nearestPom !== null) {
    let root = nearestPom;
    for (;;) {
      const parent = api.dirname(root);
      if (parent === root || !isInside(parent, boundary, { platform })) break;
      const relative = api.relative(parent, root);
      if (!pomListsModule(api.join(parent, 'pom.xml'), relative)) break;
      root = parent;
    }
    return root;
  }

  const build = nearestMarker(file, ['build.gradle', 'build.gradle.kts'], boundary, platform);
  if (build !== null) return build;

  return nearestMarker(file, ['.project'], boundary, platform);
}

const TS_EXTENSIONS = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
};

const NODE_PROJECT_MARKERS = [
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
];

const TYPESCRIPT_MARKERS = ['tsconfig.json', 'jsconfig.json', ...NODE_PROJECT_MARKERS];

const PYTHON_EXTENSIONS = { '.py': 'python', '.pyi': 'python' };

const RUBY_EXTENSIONS = {
  '.rb': 'ruby',
  '.rake': 'ruby',
  '.gemspec': 'ruby',
  '.ru': 'ruby',
};

const CSHARP_EXTENSIONS = { '.cs': 'csharp', '.csx': 'csharp' };

const CSHARP_MARKERS = ['*.sln', '*.slnx', '*.csproj', 'global.json'];

const PYTHON_MARKERS = [
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'Pipfile',
  'pyrightconfig.json',
];

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value);
  }
  return value;
}

function defineServer(entry) {
  const frozen = {
    id: entry.id,
    name: entry.name,
    group: entry.group,
    priority: entry.priority ?? 0,
    command: entry.command,
    args: Object.freeze([...(entry.args ?? [])]),
    extensionToLanguage: Object.freeze({ ...entry.extensionToLanguage }),
    rootMarkers: Object.freeze(
      (entry.rootMarkers ?? []).map((marker) =>
        Array.isArray(marker) ? Object.freeze([...marker]) : marker,
      ),
    ),
    excludeMarkers: Object.freeze([...(entry.excludeMarkers ?? [])]),
    strictRoot: entry.strictRoot ?? false,
    installHint: entry.installHint,
  };
  if (entry.localBin !== undefined) frozen.localBin = entry.localBin;
  if (entry.env !== undefined) frozen.env = deepFreeze({ ...entry.env });
  if (entry.initializationOptions !== undefined) {
    frozen.initializationOptions = deepFreeze(entry.initializationOptions);
  }
  if (entry.settings !== undefined) frozen.settings = deepFreeze(entry.settings);
  if (entry.defaultDisabled) frozen.defaultDisabled = true;
  if (entry.diagnosticsSettleMs !== undefined) {
    frozen.diagnosticsSettleMs = entry.diagnosticsSettleMs;
  }
  if (entry.prepare !== undefined) frozen.prepare = entry.prepare;
  if (entry.resolveRoot !== undefined) frozen.resolveRoot = entry.resolveRoot;
  return Object.freeze(frozen);
}

export const BUILTIN_SERVERS = Object.freeze([
  defineServer({
    id: 'typescript',
    name: 'TypeScript',
    group: 'typescript',
    priority: 0,
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensionToLanguage: TS_EXTENSIONS,
    rootMarkers: TYPESCRIPT_MARKERS,
    excludeMarkers: ['deno.json', 'deno.jsonc'],
    installHint: 'npm install -g typescript-language-server typescript',
    localBin: 'node',
    prepare: typescriptPrepare,
  }),
  defineServer({
    id: 'vtsls',
    name: 'VTSLS',
    group: 'typescript',
    priority: 1,
    command: 'vtsls',
    args: ['--stdio'],
    extensionToLanguage: TS_EXTENSIONS,
    rootMarkers: TYPESCRIPT_MARKERS,
    excludeMarkers: ['deno.json', 'deno.jsonc'],
    installHint: 'npm install -g @vtsls/language-server@latest',
    localBin: 'node',
    prepare: vtslsPrepare,
  }),
  defineServer({
    id: 'deno',
    name: 'Deno',
    group: 'deno',
    command: 'deno',
    args: ['lsp'],
    extensionToLanguage: {
      '.ts': 'typescript',
      '.tsx': 'typescriptreact',
      '.js': 'javascript',
      '.jsx': 'javascriptreact',
      '.mjs': 'javascript',
    },
    rootMarkers: ['deno.json', 'deno.jsonc'],
    strictRoot: true,
    installHint: 'Install Deno from https://docs.deno.com/runtime/getting_started/installation/',
  }),
  defineServer({
    id: 'pyright',
    name: 'Pyright',
    group: 'python',
    priority: 0,
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensionToLanguage: PYTHON_EXTENSIONS,
    rootMarkers: PYTHON_MARKERS,
    installHint: 'npm install -g pyright',
    localBin: 'python',
    prepare: pythonPrepare,
  }),
  defineServer({
    id: 'basedpyright',
    name: 'Basedpyright',
    group: 'python',
    priority: 1,
    command: 'basedpyright-langserver',
    args: ['--stdio'],
    extensionToLanguage: PYTHON_EXTENSIONS,
    rootMarkers: PYTHON_MARKERS,
    installHint: 'npm install -g basedpyright',
    localBin: 'python',
    prepare: pythonPrepare,
  }),
  defineServer({
    id: 'ty',
    name: 'ty',
    group: 'python',
    priority: 2,
    command: 'ty',
    args: ['server'],
    extensionToLanguage: PYTHON_EXTENSIONS,
    rootMarkers: PYTHON_MARKERS,
    installHint: 'uv tool install ty',
    localBin: 'python',
    prepare: pythonPrepare,
  }),
  defineServer({
    id: 'pylsp',
    name: 'Python LSP Server',
    group: 'python',
    priority: 3,
    command: 'pylsp',
    args: [],
    extensionToLanguage: PYTHON_EXTENSIONS,
    rootMarkers: PYTHON_MARKERS,
    installHint: 'pip install python-lsp-server',
    localBin: 'python',
    prepare: pythonPrepare,
  }),
  defineServer({
    id: 'gopls',
    name: 'gopls',
    group: 'go',
    command: 'gopls',
    args: [],
    extensionToLanguage: { '.go': 'go' },
    rootMarkers: [['go.work'], ['go.mod']],
    installHint: 'go install golang.org/x/tools/gopls@latest',
  }),
  defineServer({
    id: 'rust-analyzer',
    name: 'rust-analyzer',
    group: 'rust',
    command: 'rust-analyzer',
    args: [],
    extensionToLanguage: { '.rs': 'rust' },
    rootMarkers: ['Cargo.toml'],
    installHint: 'rustup component add rust-analyzer',
    resolveRoot: rustResolveRoot,
  }),
  defineServer({
    id: 'clangd',
    name: 'clangd',
    group: 'c',
    command: 'clangd',
    args: ['--background-index'],
    extensionToLanguage: {
      '.c': 'c',
      '.h': 'c',
      '.cpp': 'cpp',
      '.cc': 'cpp',
      '.cxx': 'cpp',
      '.c++': 'cpp',
      '.hpp': 'cpp',
      '.hh': 'cpp',
      '.hxx': 'cpp',
      '.h++': 'cpp',
    },
    rootMarkers: ['compile_commands.json', 'compile_flags.txt', '.clangd'],
    installHint: 'Install clangd from https://clangd.llvm.org/installation',
  }),
  defineServer({
    id: 'jdtls',
    name: 'Eclipse JDTLS',
    group: 'java',
    command: 'jdtls',
    args: [],
    extensionToLanguage: { '.java': 'java' },
    rootMarkers: [
      'settings.gradle',
      'settings.gradle.kts',
      'gradlew',
      'gradlew.bat',
      'build.gradle',
      'build.gradle.kts',
      'pom.xml',
      '.project',
    ],
    installHint: 'Install Eclipse JDTLS from https://github.com/eclipse-jdtls/eclipse.jdt.ls',
    prepare: jdtlsPrepare,
    resolveRoot: jdtlsResolveRoot,
  }),
  defineServer({
    id: 'kotlin-lsp',
    name: 'Kotlin LSP',
    group: 'kotlin',
    command: 'kotlin-lsp',
    args: ['--stdio'],
    extensionToLanguage: { '.kt': 'kotlin', '.kts': 'kotlin' },
    rootMarkers: [
      ['settings.gradle', 'settings.gradle.kts'],
      ['gradlew', 'gradlew.bat'],
      ['build.gradle', 'build.gradle.kts'],
      ['pom.xml'],
    ],
    installHint: 'Install Kotlin LSP from https://github.com/Kotlin/kotlin-lsp',
  }),
  defineServer({
    id: 'roslyn',
    name: 'Roslyn',
    group: 'csharp',
    priority: 0,
    command: 'roslyn-language-server',
    args: ['--stdio', '--autoLoadProjects'],
    extensionToLanguage: CSHARP_EXTENSIONS,
    rootMarkers: CSHARP_MARKERS,
    installHint: 'dotnet tool install --global roslyn-language-server --prerelease',
  }),
  defineServer({
    id: 'csharp-ls',
    name: 'C# LS',
    group: 'csharp',
    priority: 1,
    command: 'csharp-ls',
    args: [],
    extensionToLanguage: CSHARP_EXTENSIONS,
    rootMarkers: CSHARP_MARKERS,
    installHint: 'dotnet tool install --global csharp-ls',
  }),
  defineServer({
    id: 'fsautocomplete',
    name: 'F# Autocomplete',
    group: 'fsharp',
    command: 'fsautocomplete',
    args: [],
    extensionToLanguage: {
      '.fs': 'fsharp',
      '.fsi': 'fsharp',
      '.fsx': 'fsharp',
      '.fsscript': 'fsharp',
    },
    rootMarkers: ['*.fsproj', '*.sln'],
    installHint: 'dotnet tool install --global fsautocomplete',
  }),
  defineServer({
    id: 'lua-language-server',
    name: 'Lua Language Server',
    group: 'lua',
    command: 'lua-language-server',
    args: [],
    extensionToLanguage: { '.lua': 'lua' },
    rootMarkers: ['.luarc.json', '.luarc.jsonc', '.stylua.toml'],
    installHint: 'Install LuaLS from https://github.com/LuaLS/lua-language-server/releases',
  }),
  defineServer({
    id: 'bash-language-server',
    name: 'Bash Language Server',
    group: 'bash',
    command: 'bash-language-server',
    args: ['start'],
    extensionToLanguage: {
      '.sh': 'shellscript',
      '.bash': 'shellscript',
      '.zsh': 'shellscript',
      '.ksh': 'shellscript',
    },
    rootMarkers: [],
    installHint: 'npm install -g bash-language-server',
    localBin: 'node',
  }),
  defineServer({
    id: 'yaml-language-server',
    name: 'YAML Language Server',
    group: 'yaml',
    command: 'yaml-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.yaml': 'yaml', '.yml': 'yaml' },
    rootMarkers: [],
    installHint: 'npm install -g yaml-language-server',
    localBin: 'node',
  }),
  defineServer({
    id: 'vscode-json-language-server',
    name: 'JSON Language Server',
    group: 'json',
    command: 'vscode-json-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.json': 'json', '.jsonc': 'jsonc' },
    rootMarkers: [],
    installHint: 'npm install -g vscode-langservers-extracted',
    localBin: 'node',
  }),
  defineServer({
    id: 'vscode-css-language-server',
    name: 'CSS Language Server',
    group: 'css',
    command: 'vscode-css-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.css': 'css', '.scss': 'scss', '.less': 'less' },
    rootMarkers: [],
    installHint: 'npm install -g vscode-langservers-extracted',
    localBin: 'node',
  }),
  defineServer({
    id: 'vscode-html-language-server',
    name: 'HTML Language Server',
    group: 'html',
    command: 'vscode-html-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.html': 'html', '.htm': 'html' },
    rootMarkers: [],
    installHint: 'npm install -g vscode-langservers-extracted',
    localBin: 'node',
  }),
  defineServer({
    id: 'vue-language-server',
    name: 'Vue Language Server',
    group: 'vue',
    command: 'vue-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.vue': 'vue' },
    rootMarkers: NODE_PROJECT_MARKERS,
    installHint: 'npm install -g @vue/language-server',
    localBin: 'node',
  }),
  defineServer({
    id: 'svelte-language-server',
    name: 'Svelte Language Server',
    group: 'svelte',
    command: 'svelteserver',
    args: ['--stdio'],
    extensionToLanguage: { '.svelte': 'svelte' },
    rootMarkers: NODE_PROJECT_MARKERS,
    installHint: 'npm install -g svelte-language-server',
    localBin: 'node',
  }),
  defineServer({
    id: 'astro-language-server',
    name: 'Astro Language Server',
    group: 'astro',
    command: 'astro-ls',
    args: ['--stdio'],
    extensionToLanguage: { '.astro': 'astro' },
    rootMarkers: NODE_PROJECT_MARKERS,
    installHint: 'npm install -g @astrojs/language-server',
    localBin: 'node',
  }),
  defineServer({
    id: 'intelephense',
    name: 'Intelephense',
    group: 'php',
    command: 'intelephense',
    args: ['--stdio'],
    extensionToLanguage: { '.php': 'php' },
    rootMarkers: ['composer.json'],
    installHint: 'npm install -g intelephense',
    localBin: 'node',
    initializationOptions: { telemetry: { enabled: false } },
  }),
  defineServer({
    id: 'ruby-lsp',
    name: 'Ruby LSP',
    group: 'ruby',
    priority: 0,
    command: 'ruby-lsp',
    args: [],
    extensionToLanguage: RUBY_EXTENSIONS,
    rootMarkers: ['Gemfile'],
    installHint: 'gem install ruby-lsp',
  }),
  defineServer({
    id: 'solargraph',
    name: 'Solargraph',
    group: 'ruby',
    priority: 1,
    command: 'solargraph',
    args: ['stdio'],
    extensionToLanguage: RUBY_EXTENSIONS,
    rootMarkers: ['Gemfile'],
    installHint: 'gem install solargraph',
  }),
  defineServer({
    id: 'elixir-ls',
    name: 'ElixirLS',
    group: 'elixir',
    command: 'elixir-ls',
    args: [],
    extensionToLanguage: { '.ex': 'elixir', '.exs': 'elixir' },
    rootMarkers: ['mix.exs'],
    installHint: 'Install ElixirLS from https://github.com/elixir-lsp/elixir-ls',
  }),
  defineServer({
    id: 'zls',
    name: 'ZLS',
    group: 'zig',
    command: 'zls',
    args: [],
    extensionToLanguage: { '.zig': 'zig', '.zon': 'zig' },
    rootMarkers: ['build.zig'],
    installHint: 'Install ZLS from https://github.com/zigtools/zls/releases',
  }),
  defineServer({
    id: 'dart',
    name: 'Dart Language Server',
    group: 'dart',
    command: 'dart',
    args: ['language-server', '--protocol=lsp'],
    extensionToLanguage: { '.dart': 'dart' },
    rootMarkers: ['pubspec.yaml'],
    installHint: 'Install the Dart SDK from https://dart.dev/get-dart',
  }),
  defineServer({
    id: 'ocamllsp',
    name: 'OCaml LSP',
    group: 'ocaml',
    command: 'ocamllsp',
    args: [],
    extensionToLanguage: { '.ml': 'ocaml', '.mli': 'ocaml' },
    rootMarkers: ['dune-project', 'dune-workspace', '*.opam'],
    installHint: 'opam install ocaml-lsp-server',
  }),
  defineServer({
    id: 'haskell-language-server',
    name: 'Haskell Language Server',
    group: 'haskell',
    command: 'haskell-language-server-wrapper',
    args: ['--lsp'],
    extensionToLanguage: { '.hs': 'haskell', '.lhs': 'haskell' },
    rootMarkers: ['stack.yaml', 'cabal.project', 'hie.yaml', '*.cabal'],
    installHint: 'ghcup install hls',
  }),
  defineServer({
    id: 'sourcekit-lsp',
    name: 'SourceKit-LSP',
    group: 'swift',
    command: 'sourcekit-lsp',
    args: [],
    extensionToLanguage: { '.swift': 'swift' },
    rootMarkers: ['Package.swift', '*.xcodeproj', '*.xcworkspace'],
    installHint: 'Install the Swift toolchain from https://swift.org/install',
  }),
  defineServer({
    id: 'terraform-ls',
    name: 'Terraform LS',
    group: 'terraform',
    command: 'terraform-ls',
    args: ['serve'],
    extensionToLanguage: { '.tf': 'terraform', '.tfvars': 'terraform' },
    rootMarkers: ['.terraform.lock.hcl', '*.tf'],
    installHint: 'Install terraform-ls from https://github.com/hashicorp/terraform-ls/releases',
  }),
  defineServer({
    id: 'texlab',
    name: 'TexLab',
    group: 'latex',
    command: 'texlab',
    args: [],
    extensionToLanguage: { '.tex': 'latex', '.bib': 'bibtex' },
    rootMarkers: ['.latexmkrc', 'latexmkrc', '.texlabroot'],
    installHint: 'Install texlab from https://github.com/latex-lsp/texlab/releases',
  }),
  defineServer({
    id: 'docker-langserver',
    name: 'Dockerfile Language Server',
    group: 'dockerfile',
    command: 'docker-langserver',
    args: ['--stdio'],
    extensionToLanguage: {
      '.dockerfile': 'dockerfile',
      Dockerfile: 'dockerfile',
      Containerfile: 'dockerfile',
    },
    rootMarkers: [],
    installHint: 'npm install -g dockerfile-language-server-nodejs',
    localBin: 'node',
  }),
  defineServer({
    id: 'gleam',
    name: 'Gleam',
    group: 'gleam',
    command: 'gleam',
    args: ['lsp'],
    extensionToLanguage: { '.gleam': 'gleam' },
    rootMarkers: ['gleam.toml'],
    installHint: 'Install Gleam from https://gleam.run/getting-started/installing/',
  }),
  defineServer({
    id: 'clojure-lsp',
    name: 'Clojure LSP',
    group: 'clojure',
    command: 'clojure-lsp',
    args: ['listen'],
    extensionToLanguage: {
      '.clj': 'clojure',
      '.cljs': 'clojure',
      '.cljc': 'clojure',
      '.edn': 'clojure',
    },
    rootMarkers: ['deps.edn', 'project.clj', 'shadow-cljs.edn', 'bb.edn', 'build.boot'],
    installHint: 'Install clojure-lsp from https://clojure-lsp.io/installation/',
  }),
  defineServer({
    id: 'nixd',
    name: 'nixd',
    group: 'nix',
    command: 'nixd',
    args: [],
    extensionToLanguage: { '.nix': 'nix' },
    rootMarkers: ['flake.nix'],
    installHint: 'Install nixd from https://github.com/nix-community/nixd',
  }),
  defineServer({
    id: 'tinymist',
    name: 'Tinymist',
    group: 'typst',
    command: 'tinymist',
    args: [],
    extensionToLanguage: { '.typ': 'typst', '.typc': 'typst' },
    rootMarkers: ['typst.toml'],
    installHint: 'Install Tinymist from https://github.com/Myriad-Dreamin/tinymist',
  }),
  defineServer({
    id: 'marksman',
    name: 'Marksman',
    group: 'markdown',
    command: 'marksman',
    args: ['server'],
    extensionToLanguage: { '.md': 'markdown', '.markdown': 'markdown' },
    rootMarkers: ['.marksman.toml', '.markdownlint.json', 'mkdocs.yml', 'book.toml'],
    installHint: 'Install Marksman from https://github.com/artempyanykh/marksman',
  }),
  defineServer({
    id: 'taplo',
    name: 'Taplo',
    group: 'toml',
    command: 'taplo',
    args: ['lsp', 'stdio'],
    extensionToLanguage: { '.toml': 'toml' },
    rootMarkers: ['taplo.toml', '.taplo.toml'],
    installHint: 'cargo install taplo-cli --features lsp',
  }),
  defineServer({
    id: 'eslint',
    name: 'ESLint',
    group: 'lint',
    command: 'vscode-eslint-language-server',
    args: ['--stdio'],
    extensionToLanguage: {
      ...TS_EXTENSIONS,
      '.vue': 'vue',
    },
    rootMarkers: NODE_PROJECT_MARKERS,
    installHint:
      'Install the VS Code ESLint extension from https://github.com/microsoft/vscode-eslint',
    localBin: 'node',
    defaultDisabled: true,
  }),
  defineServer({
    id: 'biome',
    name: 'Biome',
    group: 'lint',
    command: 'biome',
    args: ['lsp-proxy'],
    extensionToLanguage: {
      ...TS_EXTENSIONS,
      '.json': 'json',
      '.jsonc': 'jsonc',
      '.vue': 'vue',
      '.astro': 'astro',
      '.svelte': 'svelte',
      '.css': 'css',
      '.html': 'html',
    },
    rootMarkers: ['biome.json', 'biome.jsonc', ...NODE_PROJECT_MARKERS],
    installHint: 'npm install -g @biomejs/biome',
    localBin: 'node',
    defaultDisabled: true,
  }),
  defineServer({
    id: 'oxlint',
    name: 'Oxlint',
    group: 'lint',
    command: 'oxlint',
    args: ['--lsp'],
    extensionToLanguage: {
      ...TS_EXTENSIONS,
      '.vue': 'vue',
      '.astro': 'astro',
      '.svelte': 'svelte',
    },
    rootMarkers: ['.oxlintrc.json', ...NODE_PROJECT_MARKERS],
    installHint: 'npm install -g oxlint',
    localBin: 'node',
    defaultDisabled: true,
  }),
]);
