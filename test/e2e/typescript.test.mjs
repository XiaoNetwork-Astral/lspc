/**
 * End-to-end tests for the TypeScript and JavaScript catalog entries, driving
 * the real `lspc` CLI against the repository's typescript-language-server.
 *
 * The TypeScript fixture lives in a temporary copy with its own tsconfig; the
 * JavaScript fixture has no tsconfig or jsconfig and imports `.mjs` files, so
 * it pins the catalog's inferred-project behaviour. Both share one daemon.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  addProject,
  createWorkspace,
  instancePids,
  locate,
  missingServer,
  removeWorkspace,
  waitForProcessGone,
} from './helpers.mjs';
import { runCli } from '../helpers/cli.mjs';

const SERVER = 'typescript-language-server';
const skip = missingServer(SERVER)
  ? `${SERVER} is not installed; skipping the real TypeScript language server tests`
  : undefined;

describe('typescript-language-server end to end', { skip }, () => {
  let workspace;
  let jsProject;

  before(() => {
    workspace = createWorkspace('typescript');
    jsProject = addProject(workspace, 'javascript');
  });

  after(async () => {
    await removeWorkspace(workspace);
  });

  function cli(project, args) {
    return runCli(args, { cwd: project, env: workspace.env });
  }

  test('definition crosses files from a call site', async () => {
    const call = locate(workspace.project, 'src/index.ts', 'describeShape(circle)');
    const declaration = locate(workspace.project, 'src/geometry.ts', 'describeShape(shape: Shape)');

    const result = await cli(workspace.project, ['definition', call.location]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^src/geometry\\.ts:${declaration.line}:${declaration.column}\\b`, 'm'),
      result.stdout,
    );
  });

  test('type-definition resolves a value to the class that types it', async () => {
    const value = locate(workspace.project, 'src/index.ts', 'circle = new Circle');
    const target = locate(workspace.project, 'src/geometry.ts', 'Circle implements');

    const result = await cli(workspace.project, ['type-definition', value.location]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^src/geometry\\.ts:${target.line}:${target.column}\\b`, 'm'),
      result.stdout,
    );
  });

  test('implementation finds both classes that implement the interface', async () => {
    const circle = locate(workspace.project, 'src/geometry.ts', 'Circle implements');
    const square = locate(workspace.project, 'src/geometry.ts', 'Square implements');

    const result = await cli(workspace.project, [
      'implementation',
      'src/geometry.ts',
      '--symbol',
      'Shape',
    ]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^src/geometry\\.ts:${circle.line}:${circle.column}\\b`, 'm'),
      result.stdout,
    );
    assert.match(
      result.stdout,
      new RegExp(`^src/geometry\\.ts:${square.line}:${square.column}\\b`, 'm'),
      result.stdout,
    );
  });

  test('references include callers in two files and omit the declaration on request', async () => {
    const declaration = locate(workspace.project, 'src/geometry.ts', 'describeShape(shape: Shape)');
    const withDeclaration = await cli(workspace.project, [
      'references',
      'src/geometry.ts',
      '--symbol',
      'describeShape',
    ]);

    assert.equal(withDeclaration.code, 0, withDeclaration.stderr);
    assert.match(withDeclaration.stdout, /^src\/index\.ts$/m);
    assert.match(withDeclaration.stdout, /^src\/report\.ts$/m);
    assert.match(withDeclaration.stdout, /^src\/geometry\.ts$/m);
    assert.match(
      withDeclaration.stdout,
      new RegExp(`^  ${declaration.line}:${declaration.column}\\b`, 'm'),
      withDeclaration.stdout,
    );

    const withoutDeclaration = await cli(workspace.project, [
      'references',
      'src/geometry.ts',
      '--symbol',
      'describeShape',
      '--exclude-declaration',
    ]);

    assert.equal(withoutDeclaration.code, 0, withoutDeclaration.stderr);
    assert.match(withoutDeclaration.stdout, /^src\/index\.ts$/m);
    assert.match(withoutDeclaration.stdout, /^src\/report\.ts$/m);
    assert.doesNotMatch(withoutDeclaration.stdout, /export function describeShape/);
  });

  test('hover shows the function signature', async () => {
    const result = await cli(workspace.project, [
      'hover',
      'src/geometry.ts',
      '--symbol',
      'describeShape',
    ]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /function describeShape/);
    assert.match(result.stdout, /Shape/);
  });

  test('call hierarchy lists incoming callers and outgoing calls', async () => {
    const incoming = await cli(workspace.project, [
      'calls',
      'src/geometry.ts',
      '--symbol',
      'describeShape',
      '--incoming',
    ]);
    assert.equal(incoming.code, 0, incoming.stderr);
    assert.match(incoming.stdout, /incoming calls to function describeShape/);
    assert.match(incoming.stdout, /^\s+main\s+src\/index\.ts:\d+:\d+$/m);
    assert.match(incoming.stdout, /^\s+report\s+src\/report\.ts:\d+:\d+$/m);

    const outgoing = await cli(workspace.project, [
      'calls',
      'src/index.ts',
      '--symbol',
      'main',
      '--outgoing',
    ]);
    assert.equal(outgoing.code, 0, outgoing.stderr);
    assert.match(outgoing.stdout, /outgoing calls from function main/);
    assert.match(outgoing.stdout, /^\s+describeShape\s+src\/geometry\.ts:\d+:\d+$/m);
  });

  test('symbols list the interface, type alias, classes, and function', async () => {
    const result = await cli(workspace.project, ['symbols', 'src/geometry.ts']);

    assert.equal(result.code, 0, result.stderr);
    for (const expected of [
      'interface Shape',
      'ShapeName',
      'class Circle',
      'class Square',
      'function describeShape',
    ]) {
      assert.match(result.stdout, new RegExp(`\\b${expected}\\b`), result.stdout);
    }
  });

  test('workspace-symbols finds a declaration across the project', async () => {
    const declaration = locate(workspace.project, 'src/geometry.ts', 'interface Shape');

    const result = await cli(workspace.project, [
      'workspace-symbols',
      'Shape',
      '--file',
      'src/index.ts',
    ]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /interface Shape/);
    assert.match(
      result.stdout,
      new RegExp(`src/geometry\\.ts:${declaration.line}:`, 'm'),
      result.stdout,
    );
  });

  test('all three location forms reach the same declaration', async () => {
    const call = locate(workspace.project, 'src/index.ts', 'describeShape(circle)');
    const declaration = locate(workspace.project, 'src/geometry.ts', 'describeShape(shape: Shape)');
    const expected = new RegExp(
      `^src/geometry\\.ts:${declaration.line}:${declaration.column}\\b`,
      'm',
    );

    const byPosition = await cli(workspace.project, ['definition', call.location]);
    assert.equal(byPosition.code, 0, byPosition.stderr);
    assert.match(byPosition.stdout, expected, byPosition.stdout);

    const byLineSymbol = await cli(workspace.project, [
      'definition',
      `src/index.ts:${call.line}`,
      '--symbol',
      'describeShape',
    ]);
    assert.equal(byLineSymbol.code, 0, byLineSymbol.stderr);
    assert.match(byLineSymbol.stdout, expected, byLineSymbol.stdout);

    const byFileSymbol = await cli(workspace.project, [
      'definition',
      'src/index.ts',
      '--symbol',
      'describeShape',
    ]);
    assert.equal(byFileSymbol.code, 0, byFileSymbol.stderr);
    assert.match(byFileSymbol.stdout, expected, byFileSymbol.stdout);
    assert.match(byFileSymbol.stdout, /declares no "describeShape"; using its use at/);
  });

  test('diagnostics report a type error and disappear after the fix', async (t) => {
    const reportFile = path.join(workspace.project, 'src', 'report.ts');
    const original = fs.readFileSync(reportFile, 'utf8');
    t.after(() => fs.writeFileSync(reportFile, original));

    const broken = original.replace(
      'return `${name}: ${describeShape(shape)}`;',
      "const broken: number = 'not a number';\n  return `${name}: ${describeShape(shape)}`;",
    );
    assert.notEqual(broken, original, 'the fixture must contain the line the test edits');
    fs.writeFileSync(reportFile, broken);

    const withError = await cli(workspace.project, ['diagnostics', 'src/report.ts']);
    assert.equal(withError.code, 0, withError.stderr);
    assert.match(withError.stdout, /2322/, withError.stdout);
    assert.doesNotMatch(withError.stdout, /diagnostics may be stale/);

    fs.writeFileSync(reportFile, original);

    const fixed = await cli(workspace.project, ['diagnostics', 'src/report.ts']);
    assert.equal(fixed.code, 0, fixed.stderr);
    assert.match(fixed.stdout, /^src\/report\.ts: no diagnostics$/m, fixed.stdout);
    assert.doesNotMatch(fixed.stdout, /2322/);
    assert.doesNotMatch(fixed.stdout, /diagnostics may be stale/);
  });

  test('definition in a project without tsconfig follows an .mjs import across files', async () => {
    assert.equal(fs.existsSync(path.join(jsProject, 'tsconfig.json')), false);
    assert.equal(fs.existsSync(path.join(jsProject, 'jsconfig.json')), false);

    const call = locate(jsProject, 'main.mjs', 'add(1, 2)');
    const declaration = locate(jsProject, 'math.mjs', 'add(left, right)');

    const result = await cli(jsProject, ['definition', call.location]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^math\\.mjs:${declaration.line}:${declaration.column}\\b`, 'm'),
      result.stdout,
    );
    assert.doesNotMatch(result.stdout, /^main\.mjs:/m);
  });

  test('stop kills every server process and restart gives new pids that still answer', async () => {
    const tsCall = locate(workspace.project, 'src/index.ts', 'describeShape(circle)');
    const jsCall = locate(jsProject, 'main.mjs', 'add(1, 2)');

    assert.equal((await cli(workspace.project, ['definition', tsCall.location])).code, 0);
    assert.equal((await cli(jsProject, ['definition', jsCall.location])).code, 0);

    const beforeTs = instancePids(
      (await cli(workspace.project, ['servers', '--file', 'src/index.ts'])).stdout,
    );
    const beforeJs = instancePids((await cli(jsProject, ['servers', '--file', 'main.mjs'])).stdout);
    assert.ok(beforeTs.length > 0, 'the TypeScript instance should be running');
    assert.ok(beforeJs.length > 0, 'the JavaScript instance should be running');

    const restarted = await cli(workspace.project, ['restart']);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.match(restarted.stdout, /restarted 2 instances/);

    assert.equal((await cli(workspace.project, ['definition', tsCall.location])).code, 0);
    assert.equal((await cli(jsProject, ['definition', jsCall.location])).code, 0);

    const afterTs = instancePids(
      (await cli(workspace.project, ['servers', '--file', 'src/index.ts'])).stdout,
    );
    const afterJs = instancePids((await cli(jsProject, ['servers', '--file', 'main.mjs'])).stdout);
    assert.ok(afterTs.length > 0, 'the restarted TypeScript instance should be running');
    assert.ok(afterJs.length > 0, 'the restarted JavaScript instance should be running');
    for (const pid of [...afterTs, ...afterJs]) {
      assert.equal(beforeTs.includes(pid) || beforeJs.includes(pid), false, `pid ${pid} is old`);
    }

    const stopped = await cli(workspace.project, ['stop']);
    assert.equal(stopped.code, 0, stopped.stderr);
    for (const pid of [...afterTs, ...afterJs]) {
      assert.equal(await waitForProcessGone(pid), true, `language server pid ${pid} survived stop`);
    }
  });
});
