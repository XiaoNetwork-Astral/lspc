import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const installer = path.join(repoRoot, 'scripts', 'installer-core.mjs');
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = path.join(root, 'home');
  const prefix = path.join(home, 'npm-prefix');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(prefix, { recursive: true });
  return { root, home, prefix, state: path.join(home, '.lsps') };
}

// Redirect the user profile (install roots and state) and the npm global
// prefix, and skip every system-wide step so no test touches this machine or
// the network.
function environment(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LSPS_HOME: path.join(home, 'lsps-home'),
    npm_config_prefix: path.join(home, 'npm-prefix'),
    NPM_CONFIG_PREFIX: path.join(home, 'npm-prefix'),
    LSPS_INSTALLER_SKIP_SYSTEM: '1',
    NO_COLOR: '1',
    TERM: 'dumb',
    ...extra,
  };
}

function run(home, args, { extraEnv = {} } = {}) {
  return spawnSync(process.execPath, [installer, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120000,
    env: environment(home, extraEnv),
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertSkill(skillsRoot, present) {
  assert.equal(
    fs.existsSync(path.join(skillsRoot, 'lsps', 'SKILL.md')),
    present,
    path.join(skillsRoot, 'lsps'),
  );
}

test('--help exits 0 and lists the commands and options', (t) => {
  const { home } = profile(t);
  const result = run(home, ['--help']);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  for (const text of [
    'install',
    'upgrade',
    'uninstall',
    'sync',
    '--target',
    '--skills',
    '--all',
    '--help',
    'other',
  ]) {
    assert.ok(result.stdout.includes(text), `help must mention ${text}`);
  }
});

test('install auto-detects Claude, copies the skill, and writes the manifest and record', (t) => {
  const { home, state } = profile(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const result = run(home, ['install']);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const skillsRoot = path.join(home, '.claude', 'skills');
  assertSkill(skillsRoot, true);
  assert.match(fs.readFileSync(path.join(skillsRoot, 'lsps', 'SKILL.md'), 'utf8'), /name: lsps/);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false, '.agents must be untouched');

  const manifest = path.join(state, 'manifests', 'installed-skills-claude.txt');
  assert.equal(fs.readFileSync(manifest, 'utf8').trim(), 'lsps');
  const host = readJson(path.join(state, 'manifests', 'installed-skills-claude.host.json'));
  assert.equal(host.target, 'claude');
  assert.equal(fs.realpathSync.native(host.root), fs.realpathSync.native(skillsRoot));

  const record = readJson(path.join(state, 'install.json'));
  assert.equal(record.version, packageJson.version);
  assert.equal(fs.realpathSync.native(record.root), fs.realpathSync.native(repoRoot));
  assert.equal(typeof record.installedAt, 'string');
  assert.match(result.stdout, /Install record written/);

  const second = run(home, ['install']);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /Claude skills up to date/);
  const backups = fs.existsSync(path.join(state, 'backups'))
    ? fs.readdirSync(path.join(state, 'backups'))
    : [];
  assert.deepEqual(backups, [], 'a healthy re-install must not create backups');
});

test('install --target other copies the skill into the given absolute skills directory', (t) => {
  const { home, state } = profile(t);
  const destination = path.join(home, 'custom host', 'skills');

  const result = run(home, ['install', '--target', 'OTHER', '--skills', destination]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assertSkill(destination, true);

  const manifests = fs.readdirSync(path.join(state, 'manifests'));
  assert.ok(
    manifests.some((name) => /^installed-skills-other-[A-F0-9]{16}\.txt$/.test(name)),
    manifests.join(', '),
  );
  const recordFile = manifests.find((name) => name.endsWith('.host.json'));
  const host = readJson(path.join(state, 'manifests', recordFile));
  assert.equal(host.target, 'other');
  assert.equal(fs.realpathSync.native(host.root), fs.realpathSync.native(destination));
});

test('reinstalling over an unowned lsps skill directory backs it up first', (t) => {
  const { home, state } = profile(t);
  const destination = path.join(home, '.claude', 'skills', 'lsps');
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(
    path.join(destination, 'SKILL.md'),
    '---\nname: lsps\ndescription: hand-written\n---\n\nLocal instructions.\n',
  );

  const result = run(home, ['install']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Backed up the existing Claude skill lsps/);
  assert.match(
    fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'),
    /Code intelligence with lsps/,
  );

  const backups = fs.readdirSync(path.join(state, 'backups'));
  const backup = backups.find((name) => name.endsWith('-claude-lsps'));
  assert.ok(backup, backups.join(', '));
  assert.match(
    fs.readFileSync(path.join(state, 'backups', backup, 'SKILL.md'), 'utf8'),
    /Local instructions/,
  );
});

test('uninstall removes only owned skills and leaves an unrelated skill intact', (t) => {
  const { home, state, prefix } = profile(t);
  const skillsRoot = path.join(home, '.claude', 'skills');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const installed = run(home, ['install']);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);

  const unrelated = path.join(skillsRoot, 'handwritten');
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(unrelated, 'SKILL.md'), '---\nname: handwritten\n---\n');

  const result = run(home, ['uninstall', '--all']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assertSkill(skillsRoot, false);
  assert.equal(fs.existsSync(path.join(unrelated, 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(state, 'install.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'manifests', 'installed-skills-claude.txt')), false);
  assert.equal(fs.existsSync(path.join(prefix, 'node_modules')), false);
  assert.ok(result.stdout.includes(repoRoot), 'uninstall prints the checkout path');
  assert.match(result.stdout, /checkout and LSPS_HOME contents are preserved/);
});

test('sync refreshes changed skill files for every recorded host', (t) => {
  const { home } = profile(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const installed = run(home, ['install']);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);

  const copied = path.join(home, '.claude', 'skills', 'lsps', 'SKILL.md');
  fs.writeFileSync(copied, 'locally edited instructions');

  const result = run(home, ['sync']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Claude skills updated/);
  assert.match(result.stdout, /Installed host skills synchronized/);
  assert.match(fs.readFileSync(copied, 'utf8'), /name: lsps/);
});

test('a default install with no detected host installs the command only', (t) => {
  const { home } = profile(t);
  const result = run(home, ['install']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /No host detected; installed the lsps command only/);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false);
});
