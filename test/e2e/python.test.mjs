/**
 * End-to-end tests for the pyright catalog entry, driving the real `lspc` CLI
 * against the repository's pyright-langserver. The fixture is a two-module
 * package with a class hierarchy; diagnostics are checked after editing a file
 * in both directions so a stale result cannot pass.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runCli } from '../helpers/cli.mjs';
import { createWorkspace, locate, missingServer, removeWorkspace } from './helpers.mjs';

const SERVER = 'pyright-langserver';
const skip = missingServer(SERVER)
  ? `${SERVER} is not installed; skipping the real Pyright language server tests`
  : undefined;

describe('pyright end to end', { skip }, () => {
  let workspace;

  before(() => {
    workspace = createWorkspace('python');
  });

  after(async () => {
    await removeWorkspace(workspace);
  });

  function cli(args) {
    return runCli(args, { cwd: workspace.project, env: workspace.env });
  }

  test('definition crosses modules from a call site', async () => {
    const call = locate(workspace.project, 'pkg/zoo.py', 'make_sound(animal)');
    const declaration = locate(workspace.project, 'pkg/animals.py', 'make_sound(animal: Animal)');

    const result = await cli(['definition', call.location]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^pkg/animals\\.py:${declaration.line}:${declaration.column}\\b`, 'm'),
      result.stdout,
    );
  });

  test('references include the other module and omit the declaration on request', async () => {
    const declaration = locate(workspace.project, 'pkg/animals.py', 'make_sound(animal: Animal)');

    const withDeclaration = await cli(['references', 'pkg/animals.py', '--symbol', 'make_sound']);
    assert.equal(withDeclaration.code, 0, withDeclaration.stderr);
    assert.match(withDeclaration.stdout, /^pkg\/zoo\.py$/m, withDeclaration.stdout);
    assert.match(withDeclaration.stdout, /^pkg\/animals\.py$/m, withDeclaration.stdout);
    assert.match(
      withDeclaration.stdout,
      new RegExp(`^  ${declaration.line}:${declaration.column}\\b`, 'm'),
      withDeclaration.stdout,
    );

    const withoutDeclaration = await cli([
      'references',
      'pkg/animals.py',
      '--symbol',
      'make_sound',
      '--exclude-declaration',
    ]);
    assert.equal(withoutDeclaration.code, 0, withoutDeclaration.stderr);
    assert.match(withoutDeclaration.stdout, /^pkg\/zoo\.py$/m, withoutDeclaration.stdout);
    assert.doesNotMatch(withoutDeclaration.stdout, /def make_sound/);
  });

  test('hover describes the function and its return type', async () => {
    const result = await cli(['hover', 'pkg/animals.py', '--symbol', 'make_sound']);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /make_sound/);
    assert.match(result.stdout, /str/);
  });

  test('symbols list the class hierarchy and its methods', async () => {
    const result = await cli(['symbols', 'pkg/animals.py']);

    assert.equal(result.code, 0, result.stderr);
    for (const expected of ['class Animal', 'class Dog', 'class Cat', 'function make_sound']) {
      assert.match(result.stdout, new RegExp(`\\b${expected}\\b`), result.stdout);
    }
    assert.match(result.stdout, /^\s+method speak\b/m, result.stdout);
  });

  test('workspace-symbols finds a class from another module', async () => {
    const declaration = locate(workspace.project, 'pkg/animals.py', 'class Animal');

    const result = await cli(['workspace-symbols', 'Animal', '--file', 'pkg/zoo.py']);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /class Animal/, result.stdout);
    assert.match(
      result.stdout,
      new RegExp(`pkg/animals\\.py:${declaration.line}:`, 'm'),
      result.stdout,
    );
  });

  test('call hierarchy lists the incoming caller when the server supports it', async (t) => {
    const result = await cli(['calls', 'pkg/animals.py', '--symbol', 'make_sound', '--incoming']);

    if (result.code === 3 && /UNSUPPORTED/.test(result.stderr)) {
      t.skip('this pyright build does not support call hierarchy');
      return;
    }
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /incoming calls to function make_sound/, result.stdout);
    assert.match(result.stdout, /^\s+feed\s+pkg\/zoo\.py:\d+:\d+$/m, result.stdout);
  });

  test('diagnostics report a type error and disappear after the fix', async (t) => {
    const zooFile = path.join(workspace.project, 'pkg', 'zoo.py');
    const original = fs.readFileSync(zooFile, 'utf8');
    t.after(() => fs.writeFileSync(zooFile, original));

    fs.writeFileSync(zooFile, `${original}\n\ndef broken() -> int:\n    return "not an int"\n`);

    const withError = await cli(['diagnostics', 'pkg/zoo.py']);
    assert.equal(withError.code, 0, withError.stderr);
    assert.match(withError.stdout, /reportReturnType|is not assignable/, withError.stdout);
    assert.doesNotMatch(withError.stdout, /diagnostics may be stale/);

    fs.writeFileSync(zooFile, original);

    const fixed = await cli(['diagnostics', 'pkg/zoo.py']);
    assert.equal(fixed.code, 0, fixed.stderr);
    assert.match(fixed.stdout, /^pkg\/zoo\.py: no diagnostics$/m, fixed.stdout);
    assert.doesNotMatch(fixed.stdout, /reportReturnType|is not assignable/);
    assert.doesNotMatch(fixed.stdout, /diagnostics may be stale/);
  });
});
