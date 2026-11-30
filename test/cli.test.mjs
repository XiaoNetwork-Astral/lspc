/**
 * Parser, help, and local command tests.
 *
 * The parser is exercised directly because it must never touch process state.
 * Help, version, and trust are exercised through the real entry point so the
 * tested behaviour is the one an agent sees.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { COMMANDS, commandHelp, parse, rootHelp } from '../lib/cli.mjs';
import { isTrusted } from '../lib/config.mjs';
import { LspcError } from '../lib/errors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'lspc.mjs');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function runCli(args, { env = process.env, cwd = ROOT, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`lspc ${args.join(' ')} timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function assertUsage(callback, pattern) {
  assert.throws(callback, (error) => {
    assert.equal(error instanceof LspcError, true);
    assert.equal(error.code, 'USAGE');
    assert.match(error.message, pattern);
    return true;
  });
}

function visibleCommands() {
  return COMMANDS.filter((command) => command.hidden !== true);
}

test('every alias parses to its canonical command', () => {
  const aliases = new Map([
    ['def', 'definition'],
    ['typedef', 'type-definition'],
    ['impl', 'implementation'],
    ['refs', 'references'],
    ['wsym', 'workspace-symbols'],
    ['diag', 'diagnostics'],
  ]);

  for (const [alias, canonical] of aliases) {
    let argv;
    if (canonical === 'workspace-symbols') argv = [alias, 'Query'];
    else if (canonical === 'diagnostics') argv = [alias, 'a.fake'];
    else argv = [alias, 'a.fake:1:1'];

    const parsed = parse(argv);
    assert.equal(parsed.action, 'run', alias);
    assert.equal(parsed.command, canonical, alias);
  }
});

test('--name=value works for strings and validated integers', () => {
  const parsed = parse([
    'definition',
    'a.fake:1:1',
    '--symbol=parse',
    '--occurrence=2',
    '--limit=10',
    '--cwd=src',
  ]);

  assert.deepEqual(parsed.options, {
    symbol: 'parse',
    occurrence: 2,
    limit: 10,
    cwd: 'src',
  });

  const server = parse(['servers', '--file=a.fake']);
  assert.equal(server.options.file, 'a.fake');
});

test('an unknown option is a usage error', () => {
  assertUsage(() => parse(['definition', 'a.fake:1:1', '--bogus']), /unknown option "--bogus"/);
  assertUsage(
    () => parse(['references', 'a', '--exclude-declaration=yes']),
    /does not take a value/,
  );
  assertUsage(() => parse(['definition', 'a', '--symbol']), /requires a value/);
});

test('an unknown command suggests the closest command name', () => {
  assertUsage(() => parse(['refrences', 'a']), /unknown command "refrences".*"references"/);
  assertUsage(() => parse(['zzzzzz']), /unknown command "zzzzzz"/);
  assertUsage(() => parse(['skill', 'install']), /unknown command "skill"/);
});

test('missing and extra positionals are usage errors', () => {
  assertUsage(() => parse(['definition']), /missing required argument <loc>/);
  assertUsage(() => parse(['symbols']), /missing required argument <file>/);
  assertUsage(() => parse(['diagnostics']), /missing required argument <file>/);
  assertUsage(() => parse(['servers', 'extra']), /unexpected argument "extra"/);
  assertUsage(() => parse(['restart', 'one', 'two']), /unexpected argument "two"/);
});

test('update parses with and without --check and rejects extra arguments', () => {
  assert.deepEqual(parse(['update']), {
    action: 'run',
    command: 'update',
    positionals: [],
    options: {},
  });
  assert.deepEqual(parse(['update', '--check']), {
    action: 'run',
    command: 'update',
    positionals: [],
    options: { check: true },
  });
  assertUsage(() => parse(['update', '--check=yes']), /does not take a value/);
  assertUsage(() => parse(['update', 'now']), /unexpected argument "now"/);
});

test('--incoming combined with --outgoing is a usage error', () => {
  assertUsage(
    () => parse(['calls', 'a.fake:1:1', '--incoming', '--outgoing']),
    /cannot be combined/,
  );
});

test('invalid integers and severities are usage errors', () => {
  assertUsage(() => parse(['symbols', 'a', '--depth=0']), /--depth must be a positive integer/);
  assertUsage(() => parse(['definition', 'a', '--occurrence=x']), /--occurrence/);
  assertUsage(() => parse(['servers', '--limit=1.5']), /--limit/);
  assertUsage(() => parse(['servers', '--timeout=-1']), /--timeout/);
  assertUsage(() => parse(['diagnostics', 'a', '--severity=fatal']), /--severity must be one of/);
  assert.equal(parse(['diagnostics', 'a', '--severity=ERROR']).options.severity, 'error');
});

test('root help lists every non-hidden command and the location forms', () => {
  const help = rootHelp();
  for (const command of visibleCommands()) {
    const pattern = new RegExp(`^  ${command.name}\\b`, 'm');
    assert.match(help, pattern, command.name);
  }
  assert.match(help, /path:LINE:COL/);
  assert.match(help, /path:LINE --symbol NAME/);
  assert.match(help, /path --symbol NAME/);
  for (const line of help.split('\n')) assert.ok(line.length <= 100, line);
});

test('daemon is a visible command whose help says when to run it', () => {
  const daemon = COMMANDS.find((command) => command.name === 'daemon');
  assert.equal(daemon.hidden, undefined);
  assert.match(rootHelp(), /^  daemon\b/m);

  const help = commandHelp('daemon').replace(/\s+/g, ' ');
  assert.match(
    help,
    /^Run the daemon in the foreground until it is idle or stopped For hosts that end background processes after each command\./,
  );
  assert.match(help, /LSPC_IDLE_TIMEOUT sets the idle exit in seconds \(default 1800\)\./);
});

test('daemon parses as a run command that takes no arguments', () => {
  assert.deepEqual(parse(['daemon']), {
    action: 'run',
    command: 'daemon',
    positionals: [],
    options: {},
  });
  assertUsage(() => parse(['daemon', 'extra']), /unexpected argument "extra"/);
});

test('command help describes every command and aliases', () => {
  for (const command of COMMANDS) {
    const help = commandHelp(command.name);
    assert.match(help, new RegExp(`^Usage: `, 'm'));
    assert.match(help, new RegExp(`lspc ${command.name}`));
    for (const line of help.split('\n')) assert.ok(line.length <= 100, line);
  }
  assert.equal(commandHelp('def'), commandHelp('definition'));
  assertUsage(() => commandHelp('nope'), /unknown command "nope"/);
});

test('help and version parse into local actions', () => {
  assert.deepEqual(parse([]), { action: 'help', command: null, positionals: [], options: {} });
  assert.equal(parse(['help']).action, 'help');
  assert.equal(parse(['help', 'def']).command, 'definition');
  assert.equal(parse(['definition', '--help']).action, 'help');
  assert.equal(parse(['definition', '-h']).command, 'definition');
  assert.equal(parse(['--version']).action, 'version');
  assert.equal(parse(['servers', '--version']).action, 'version');
  assertUsage(() => parse(['help', 'nope']), /unknown command "nope"/);
  assertUsage(() => parse(['help', 'definition', 'extra']), /unexpected argument "extra"/);
});

test('the entry point prints the package version', async () => {
  const result = await runCli(['--version']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${VERSION}\n`);
});

test('the entry point prints root and command help', async () => {
  const root = await runCli(['help']);
  assert.equal(root.code, 0, root.stderr);
  assert.equal(root.stdout, `${rootHelp()}\n`);

  const command = await runCli(['help', 'definition']);
  assert.equal(command.code, 0, command.stderr);
  assert.equal(command.stdout, `${commandHelp('definition')}\n`);
});

test('a usage error prints the hint and exits with code 1', async () => {
  const result = await runCli(['definiton']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^error: USAGE: unknown command "definiton"/m);
  assert.match(result.stderr, /run "lspc help" for usage\n$/);
});

test('trust records the project config and revoke removes it', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const config = path.join(project, '.lspc.json');
  fs.writeFileSync(config, '{"servers":{}}\n');
  const env = { ...process.env, LSPC_HOME: home };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const trusted = await runCli(['trust', '--cwd', project], { env });
  assert.equal(trusted.code, 0, trusted.stderr);
  assert.equal(trusted.stdout, `trusted ${config}\n`);
  assert.equal(isTrusted(config, { home }), true);

  const revoked = await runCli(['trust', '--cwd', project, '--revoke'], { env });
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal(revoked.stdout, `trust revoked for ${config}\n`);
  assert.equal(isTrusted(config, { home }), false);
});

test('trust without a project config is a usage error', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env, LSPC_HOME: home };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const result = await runCli(['trust', '--cwd', project], { env });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /^error: USAGE: no \.lspc\.json in /m);
});
