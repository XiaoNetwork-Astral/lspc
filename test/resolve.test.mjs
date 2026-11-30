/**
 * Tests for `lib/resolve.mjs`: executable lookup, local bin directories,
 * npm/pnpm shim parsing, Windows launch plans, and marker root detection. Every
 * temporary tree is created under the OS temp directory and removed afterwards.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findExecutable,
  findRoot,
  launchPlan,
  localBinDirs,
  parseNpmCmdShim,
} from '../lib/resolve.mjs';
import { temporaryDirectory, writeFile } from './helpers/temp.mjs';

// These tests use real Windows executables and npm .cmd shims, which only
// exist on a Windows file system.
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'needs a Windows file system';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test(
  'findExecutable finds a PATHEXT executable in a temporary directory',
  { skip: WINDOWS_ONLY },
  (t) => {
    const directory = temporaryDirectory(t);
    const tool = path.join(directory, 'tool.cmd');
    fs.writeFileSync(tool, '@echo off\r\n');
    const found = findExecutable('tool', {
      env: { PATH: directory, PATHEXT: '.cmd' },
      cwd: directory,
      platform: 'win32',
    });
    assert.equal(found, tool);
  },
);

test(
  'findExecutable uses the default PATHEXT list when PATHEXT is absent',
  { skip: WINDOWS_ONLY },
  (t) => {
    const directory = temporaryDirectory(t);
    const tool = path.join(directory, 'tool.cmd');
    fs.writeFileSync(tool, '@echo off\r\n');
    const found = findExecutable('tool', {
      env: { PATH: directory },
      cwd: directory,
      platform: 'win32',
    });
    assert.equal(found, tool);
  },
);

test('findExecutable searches extraDirs before PATH', { skip: WINDOWS_ONLY }, (t) => {
  const base = temporaryDirectory(t);
  const extra = path.join(base, 'extra');
  const fromPath = path.join(base, 'path');
  fs.mkdirSync(extra, { recursive: true });
  fs.mkdirSync(fromPath, { recursive: true });
  fs.writeFileSync(path.join(extra, 'tool.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(fromPath, 'tool.cmd'), '@echo off\r\n');

  const found = findExecutable('tool', {
    env: { PATH: fromPath, PATHEXT: '.cmd' },
    cwd: base,
    extraDirs: [extra],
    platform: 'win32',
  });
  assert.equal(found, path.join(extra, 'tool.cmd'));
});

test(
  'findExecutable tries the bare name after every PATHEXT extension',
  { skip: WINDOWS_ONLY },
  (t) => {
    const directory = temporaryDirectory(t);
    const bare = path.join(directory, 'tool');
    fs.writeFileSync(bare, '');
    const found = findExecutable('tool', {
      env: { PATH: directory, PATHEXT: '.cmd' },
      cwd: directory,
      platform: 'win32',
    });
    assert.equal(found, bare);
  },
);

test(
  'findExecutable resolves an explicit relative path against cwd',
  { skip: WINDOWS_ONLY },
  (t) => {
    const directory = temporaryDirectory(t);
    const tool = path.join(directory, 'bin', 'tool.cmd');
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.writeFileSync(tool, '@echo off\r\n');
    const found = findExecutable('bin\\tool.cmd', {
      env: {},
      cwd: directory,
      platform: 'win32',
    });
    assert.equal(found, tool);
  },
);

test('findExecutable skips empty PATH segments', { skip: WINDOWS_ONLY }, (t) => {
  const directory = temporaryDirectory(t);
  const tool = path.join(directory, 'tool.cmd');
  fs.writeFileSync(tool, '@echo off\r\n');
  const found = findExecutable('tool', {
    env: { PATH: `;${directory};;`, PATHEXT: '.cmd' },
    cwd: directory,
    platform: 'win32',
  });
  assert.equal(found, tool);
});

test('localBinDirs lists node_modules bin directories from root to project', (t) => {
  const project = temporaryDirectory(t);
  const root = path.join(project, 'packages', 'app');
  const rootBin = path.join(root, 'node_modules', '.bin');
  const projectBin = path.join(project, 'node_modules', '.bin');
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(projectBin, { recursive: true });

  const directories = localBinDirs('node', {
    root,
    projectDir: project,
    platform: process.platform,
  });
  assert.deepEqual(directories, [rootBin, projectBin]);
});

test('localBinDirs lists python environments in priority order', (t) => {
  const project = temporaryDirectory(t);
  const root = path.join(project, 'service');
  const virtualEnv = path.join(project, '.virtualenv');
  const scriptDir = process.platform === 'win32' ? 'Scripts' : 'bin';

  const virtualBin = path.join(virtualEnv, scriptDir);
  const rootBin = path.join(root, '.venv', scriptDir);
  const projectBin = path.join(project, 'venv', scriptDir);
  fs.mkdirSync(virtualBin, { recursive: true });
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(projectBin, { recursive: true });

  const directories = localBinDirs('python', {
    root,
    projectDir: project,
    env: { VIRTUAL_ENV: virtualEnv },
    platform: process.platform,
  });
  assert.deepEqual(directories, [virtualBin, rootBin, projectBin]);
});

test(
  'parseNpmCmdShim resolves the real npm prettier shim to its JavaScript entry',
  { skip: WINDOWS_ONLY },
  () => {
    const shim = path.join(projectRoot, 'node_modules', '.bin', 'prettier.cmd');
    const text = fs.readFileSync(shim, 'utf8');
    const target = parseNpmCmdShim(text, shim, { platform: process.platform });
    assert.equal(target, path.join(projectRoot, 'node_modules', 'prettier', 'bin', 'prettier.cjs'));
  },
);

test('parseNpmCmdShim understands pnpm-style shims', () => {
  const shim = path.win32.join('C:\\project', 'node_modules', '.bin', 'tool.cmd');
  const text = [
    '@SETLOCAL',
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\..\\tool\\bin\\cli.js" %*',
    ') ELSE (',
    '  node  "%~dp0\\..\\tool\\bin\\cli.js" %*',
    ')',
  ].join('\r\n');
  const target = parseNpmCmdShim(text, shim, { platform: 'win32' });
  assert.equal(target, path.win32.join('C:\\project', 'node_modules', 'tool', 'bin', 'cli.js'));
});

test('parseNpmCmdShim rejects a shim whose target is not JavaScript', () => {
  const shim = path.win32.join('C:\\project', 'node_modules', '.bin', 'native.cmd');
  const text = '@echo off\r\n"%~dp0\\..\\bin\\native.exe" %*\r\n';
  assert.equal(parseNpmCmdShim(text, shim, { platform: 'win32' }), null);
});

test(
  'launchPlan runs a JavaScript npm shim with the current Node executable',
  { skip: WINDOWS_ONLY },
  () => {
    const shim = path.join(projectRoot, 'node_modules', '.bin', 'prettier.cmd');
    const target = path.join(projectRoot, 'node_modules', 'prettier', 'bin', 'prettier.cjs');
    const plan = launchPlan(shim, ['--check', 'a b'], { platform: 'win32' });
    assert.equal(plan.file, process.execPath);
    assert.deepEqual(plan.args, [target, '--check', 'a b']);
    assert.equal(plan.windowsVerbatimArguments, false);
  },
);

test('launchPlan sends a non-node batch file through cmd.exe with cmd escaping', (t) => {
  const directory = temporaryDirectory(t);
  const shim = path.join(directory, 'my tool.cmd');
  fs.writeFileSync(shim, '@echo off\r\n"%~dp0\\native.exe" %*\r\n');

  const plan = launchPlan(shim, ['a b', 'x&y'], { platform: 'win32' });
  assert.equal(plan.file, process.env.ComSpec || 'cmd.exe');
  assert.equal(plan.windowsVerbatimArguments, true);
  assert.deepEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
  const commandLine = plan.args[3];
  assert.match(commandLine, /^".*"$/);
  assert.ok(commandLine.includes('my tool.cmd'));
  assert.ok(commandLine.includes('^"a b^"'));
  assert.ok(commandLine.includes('^"x^&y^"'));
});

test('findRoot returns the nearest marker within the boundary', (t) => {
  const project = temporaryDirectory(t);
  const nested = path.join(project, 'packages', 'app');
  const file = path.join(nested, 'src', 'index.ts');
  writeFile(path.join(project, 'package.json'), '{}');
  writeFile(path.join(nested, 'package.json'), '{}');
  writeFile(file, '');

  const result = findRoot(file, {
    markers: ['package.json'],
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: nested, excluded: false, excludeMarker: null });
});

test('findRoot finishes a whole tier before starting the next one', (t) => {
  const project = temporaryDirectory(t);
  const nested = path.join(project, 'service');
  const file = path.join(nested, 'cmd', 'main.go');
  writeFile(path.join(project, 'go.work'), 'go 1.22\n');
  writeFile(path.join(nested, 'go.mod'), 'module example.com/service\n');
  writeFile(file, 'package main\n');

  const tiered = findRoot(file, {
    markers: [['go.work'], ['go.mod']],
    boundary: project,
    platform: process.platform,
  });
  assert.equal(tiered.root, project);

  const flat = findRoot(file, {
    markers: ['go.mod', 'go.work'],
    boundary: project,
    platform: process.platform,
  });
  assert.equal(flat.root, nested);
});

test('findRoot matches simple glob markers against directory entries', (t) => {
  const project = temporaryDirectory(t);
  const file = path.join(project, 'src', 'Program.cs');
  writeFile(path.join(project, 'App.csproj'), '<Project />');
  writeFile(file, 'class Program {}');

  const result = findRoot(file, {
    markers: ['*.csproj'],
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: project, excluded: false, excludeMarker: null });
});

test('findRoot stops with excluded when an exclude marker is nearer', (t) => {
  const project = temporaryDirectory(t);
  const denoProject = path.join(project, 'app');
  const file = path.join(denoProject, 'src', 'main.ts');
  writeFile(path.join(project, 'package.json'), '{}');
  writeFile(path.join(denoProject, 'deno.json'), '{}');
  writeFile(file, '');

  const result = findRoot(file, {
    markers: ['package.json'],
    excludeMarkers: ['deno.json', 'deno.jsonc'],
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: null, excluded: true, excludeMarker: 'deno.json' });
});

test('findRoot falls back to the project directory unless the root is strict', (t) => {
  const project = temporaryDirectory(t);
  const file = path.join(project, 'src', 'main.ts');
  writeFile(file, '');

  assert.deepEqual(
    findRoot(file, { markers: ['tsconfig.json'], boundary: project, platform: process.platform }),
    { root: project, excluded: false, excludeMarker: null },
  );
  assert.deepEqual(
    findRoot(file, {
      markers: ['tsconfig.json'],
      boundary: project,
      strict: true,
      platform: process.platform,
    }),
    { root: null, excluded: false, excludeMarker: null },
  );
});

test('findRoot falls back to the file directory when the file is outside the boundary', (t) => {
  const base = temporaryDirectory(t);
  const project = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  const file = path.join(outside, 'src', 'main.ts');
  fs.mkdirSync(project, { recursive: true });
  writeFile(file, '');

  const result = findRoot(file, {
    markers: ['lspc-marker-that-does-not-exist-anywhere'],
    boundary: project,
    platform: process.platform,
  });
  assert.deepEqual(result, { root: path.dirname(file), excluded: false, excludeMarker: null });
});
