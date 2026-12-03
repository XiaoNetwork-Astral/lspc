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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = path.join(root, 'home');
  const prefix = path.join(home, 'npm-prefix');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(prefix, { recursive: true });
  return { home, prefix, state: path.join(home, '.lspc') };
}

// Redirect the user profile (install roots and state) and the npm global
// prefix, and skip every system-wide step so no test touches this machine or
// the network.
function environment(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LSPC_HOME: path.join(home, 'lspc-home'),
    npm_config_prefix: path.join(home, 'npm-prefix'),
    NPM_CONFIG_PREFIX: path.join(home, 'npm-prefix'),
    LSPC_INSTALLER_SKIP_SYSTEM: '1',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

function run(home, args) {
  return spawnSync(process.execPath, [installer, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120000,
    env: environment(home),
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertSkill(skillsRoot, present) {
  assert.equal(
    fs.existsSync(path.join(skillsRoot, 'lspc', 'SKILL.md')),
    present,
    path.join(skillsRoot, 'lspc'),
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
  assert.match(fs.readFileSync(path.join(skillsRoot, 'lspc', 'SKILL.md'), 'utf8'), /name: lspc/);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false, '.agents must be untouched');

  const manifest = path.join(state, 'manifests', 'installed-skills-claude.txt');
  assert.equal(fs.readFileSync(manifest, 'utf8').trim(), 'lspc');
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

test('reinstalling over an unowned lspc skill directory backs it up first', (t) => {
  const { home, state } = profile(t);
  const destination = path.join(home, '.claude', 'skills', 'lspc');
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(
    path.join(destination, 'SKILL.md'),
    '---\nname: lspc\ndescription: hand-written\n---\n\nLocal instructions.\n',
  );

  const result = run(home, ['install']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Backed up the existing Claude skill lspc/);
  assert.match(
    fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'),
    /Code intelligence with lspc/,
  );

  const backups = fs.readdirSync(path.join(state, 'backups'));
  const backup = backups.find((name) => name.endsWith('-claude-lspc'));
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
  assert.match(result.stdout, /checkout and LSPC_HOME contents are preserved/);
});

test('sync refreshes changed skill files for every recorded host', (t) => {
  const { home } = profile(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const installed = run(home, ['install']);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);

  const copied = path.join(home, '.claude', 'skills', 'lspc', 'SKILL.md');
  fs.writeFileSync(copied, 'locally edited instructions');

  const result = run(home, ['sync']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Claude skills updated/);
  assert.match(result.stdout, /Installed host skills synchronized/);
  assert.match(fs.readFileSync(copied, 'utf8'), /name: lspc/);
});

test('a default install with no detected host installs the command only', (t) => {
  const { home } = profile(t);
  const result = run(home, ['install']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /No host detected; installed the lspc command only/);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false);
});

const officialOrigin = 'https://github.com/XiaoNetwork-Astral/lspc.git';

function gitIn(cwd, args) {
  const result = spawnSync(
    'git',
    [
      '-c',
      `safe.directory=${cwd}`,
      '-c',
      'user.name=Installer test',
      '-c',
      'user.email=installer@example.invalid',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'tag.gpgSign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writePackage(dir, version) {
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'lspc',
        version,
        private: true,
        type: 'module',
        repository: { url: `git+${officialOrigin}` },
        bin: { lspc: 'bin/lspc.mjs' },
      },
      null,
      2,
    )}\n`,
  );
}

// A Git checkout shaped like an install, at release 0.1.0 and tagged v0.1.0.
// Its installer script runs against the checkout itself.
function releaseCheckout(t) {
  const { home } = profile(t);
  const checkout = path.join(home, 'checkout');
  for (const dir of ['lib', 'bin', 'skill']) {
    fs.cpSync(path.join(repoRoot, dir), path.join(checkout, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
  fs.copyFileSync(installer, path.join(checkout, 'scripts', 'installer-core.mjs'));
  fs.copyFileSync(
    path.join(repoRoot, 'scripts', 'host-presets.json'),
    path.join(checkout, 'scripts', 'host-presets.json'),
  );
  writePackage(checkout, '0.1.0');
  gitIn(checkout, ['init', '-b', 'main']);
  gitIn(checkout, ['remote', 'add', 'origin', officialOrigin]);
  gitIn(checkout, ['add', '.']);
  gitIn(checkout, ['commit', '-m', '0.1.0']);
  gitIn(checkout, ['tag', 'v0.1.0']);
  return { home, checkout };
}

// The release tag is taken from the local tag, so no network is needed.
function runUpgrade(home, checkout, tag) {
  return spawnSync(
    process.execPath,
    [path.join(checkout, 'scripts', 'installer-core.mjs'), 'upgrade'],
    {
      cwd: checkout,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...environment(home), LSPC_INSTALLER_TAG: tag },
    },
  );
}

test('upgrade refuses a release whose package.json version is not the tag version exactly', (t) => {
  const { home, checkout } = releaseCheckout(t);
  writePackage(checkout, '0.2.0-rc.1');
  gitIn(checkout, ['commit', '-am', '0.2.0-rc.1']);
  gitIn(checkout, ['tag', 'v0.2.0']);
  gitIn(checkout, ['reset', '--hard', 'v0.1.0']);

  const result = runUpgrade(home, checkout, 'v0.2.0');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /does not match the requested lspc release/);
  assert.equal(readJson(path.join(checkout, 'package.json')).version, '0.1.0');
});

test('upgrade reports a failed ancestry check with the git message, not as divergent history', (t) => {
  const { home, checkout } = releaseCheckout(t);
  writePackage(checkout, '0.1.1');
  gitIn(checkout, ['commit', '-am', '0.1.1']);
  const parent = gitIn(checkout, ['rev-parse', 'HEAD']);
  writePackage(checkout, '0.2.0');
  gitIn(checkout, ['commit', '-am', '0.2.0']);
  gitIn(checkout, ['tag', 'v0.2.0']);
  // Removing the parent commit object leaves HEAD readable but makes git fail
  // while walking the release history, which is not the divergent case.
  fs.rmSync(path.join(checkout, '.git', 'objects', parent.slice(0, 2), parent.slice(2)));
  gitIn(checkout, ['reset', '--hard', 'v0.1.0']);

  const result = runUpgrade(home, checkout, 'v0.2.0');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /git merge-base failed \(exit 128\): \S/);
  assert.doesNotMatch(result.stderr, /divergent/);
  assert.equal(readJson(path.join(checkout, 'package.json')).version, '0.1.0');
});

test('uninstall reports a manifest it cannot read, with its file and the reason', (t) => {
  const { home, state } = profile(t);
  // A directory where a manifest file is expected cannot be read as a file.
  const broken = path.join(state, 'manifests', 'installed-skills-broken.txt');
  fs.mkdirSync(broken, { recursive: true });

  const result = run(home, ['uninstall', '--all']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(`Cannot read ${broken}`), result.stderr);
  assert.match(result.stderr, /EISDIR/);
  assert.doesNotMatch(result.stdout, /Another host is still installed/);
});

test('uninstall keeps a skill whose SKILL.md cannot be read and says why', (t) => {
  const { home } = profile(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const installed = run(home, ['install']);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);

  const skillDir = path.join(home, '.claude', 'skills', 'lspc');
  const skillFile = path.join(skillDir, 'SKILL.md');
  fs.rmSync(skillFile);
  fs.mkdirSync(skillFile);

  const result = run(home, ['uninstall', '--all']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Kept Claude skill lspc; its SKILL\.md cannot be read: .*EISDIR/);
  assert.equal(fs.existsSync(skillDir), true);
});

// A stand-in for npm-cli.js: `prefix` reports the test prefix, and `unlink`
// fails with a fixed message when asked to.
const FAKE_NPM = [
  'const args = process.argv.slice(2);',
  "if (args[0] === 'prefix') process.stdout.write(process.env.FAKE_NPM_PREFIX + '\\n');",
  "if (args[0] === 'unlink' && process.env.FAKE_NPM_UNLINK_FAILS === '1') {",
  "  process.stderr.write('npm ERR! boom\\n');",
  '  process.exit(1);',
  '}',
].join('\n');

// Runs an installer command with the system steps enabled, against a fake npm
// and a temporary global prefix. The command defaults to install.
function runWithFakeNpm(home, prefix, { unlinkFails, command = ['install'] }) {
  const npmCli = path.join(home, 'fake-npm', 'npm-cli.js');
  fs.mkdirSync(path.dirname(npmCli), { recursive: true });
  fs.writeFileSync(npmCli, FAKE_NPM);
  return spawnSync(process.execPath, [installer, ...command], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...environment(home),
      LSPC_INSTALLER_SKIP_SYSTEM: '',
      npm_execpath: npmCli,
      FAKE_NPM_PREFIX: prefix,
      FAKE_NPM_UNLINK_FAILS: unlinkFails ? '1' : '0',
    },
  });
}

test('a failed npm unlink is reported at once with the link path and the npm reason', (t) => {
  const { home, prefix } = profile(t);
  const link = path.join(prefix, 'node_modules', 'lspc');
  fs.mkdirSync(link, { recursive: true });

  const result = runWithFakeNpm(home, prefix, { unlinkFails: true });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(`Cannot remove the existing global lspc link at ${link}`));
  assert.match(result.stderr, /npm ERR! boom/);
  assert.doesNotMatch(result.stderr, /did not create the expected global link/);
});

test('uninstall reports a failed npm unlink with the link path and the npm reason', (t) => {
  const { home, prefix } = profile(t);
  const link = path.join(prefix, 'node_modules', 'lspc');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  // Uninstall only unlinks a global lspc that points at this checkout.
  fs.symlinkSync(repoRoot, link, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    const result = runWithFakeNpm(home, prefix, {
      unlinkFails: true,
      command: ['uninstall', '--all'],
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(
      result.stderr.includes(`Cannot remove the global lspc link at ${link}`),
      result.stderr,
    );
    assert.match(result.stderr, /npm unlink exit 1/);
    assert.match(result.stderr, /npm ERR! boom/);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the link must stay when npm kept it');
  } finally {
    // Remove only the link itself, never the checkout it points at. A missing
    // link (ENOENT) is fine; anything else is a real problem and is reported.
    try {
      fs.unlinkSync(link);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
});

test(
  'a link path that cannot be removed is reported with its path and reason',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'needs POSIX permissions and a non-root user'
        : false,
  },
  (t) => {
    const { home, prefix } = profile(t);
    const link = path.join(prefix, 'node_modules', 'lspc');
    fs.mkdirSync(link, { recursive: true });
    fs.writeFileSync(path.join(link, 'index.js'), '');
    // A directory without write permission cannot lose its entries.
    fs.chmodSync(link, 0o555);
    try {
      const result = runWithFakeNpm(home, prefix, { unlinkFails: false });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.ok(result.stderr.includes(`Cannot remove ${link}`), result.stderr);
      assert.match(result.stderr, /EACCES|EPERM/);
      assert.doesNotMatch(result.stderr, /did not create the expected global link/);
    } finally {
      fs.chmodSync(link, 0o755);
    }
  },
);
