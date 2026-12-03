import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const officialOrigin = 'https://github.com/XiaoNetwork-Astral/lspc.git';

function git(cwd, args) {
  const result = spawnSync(
    'git',
    [
      '-c',
      `safe.directory=${cwd}`,
      '-c',
      'user.name=Updater test',
      '-c',
      'user.email=updater@example.invalid',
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

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const checkout = path.join(root, 'checkout');
  const remote = path.join(root, 'remote.git');
  const home = path.join(root, 'home');
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, checkout, remote, home };
}

function writePackage(checkout, version) {
  fs.writeFileSync(
    path.join(checkout, 'package.json'),
    `${JSON.stringify(
      {
        name: 'lspc',
        version,
        private: true,
        type: 'module',
        repository: { url: `git+${officialOrigin}` },
        engines: { node: '>=22' },
        bin: { lspc: 'bin/lspc.mjs' },
      },
      null,
      2,
    )}\n`,
  );
}

function commitVersion(checkout, version) {
  writePackage(checkout, version);
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-m', version]);
}

// A throwaway checkout shaped like a real lspc install, plus a bare Git
// repository that stands in for the official remote. `url.<bare>.insteadOf`
// makes Git read that local repository even though origin uses the official
// https URL, so the updater sees the official origin and still stays offline.
function checkoutWithReleases(t) {
  const fixture = profile(t);
  const { checkout, remote } = fixture;

  fs.cpSync(path.join(repoRoot, 'lib'), path.join(checkout, 'lib'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'bin'), path.join(checkout, 'bin'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'skill'), path.join(checkout, 'skill'), { recursive: true });
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, 'scripts', 'installer-core.mjs'),
    path.join(checkout, 'scripts', 'installer-core.mjs'),
  );
  fs.copyFileSync(
    path.join(repoRoot, 'scripts', 'host-presets.json'),
    path.join(checkout, 'scripts', 'host-presets.json'),
  );

  writePackage(checkout, '0.1.0');
  git(checkout, ['init', '-b', 'main']);
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-m', '0.1.0']);
  git(checkout, ['tag', 'v0.1.0']);

  git(fixture.root, ['init', '--bare', remote]);
  git(checkout, ['remote', 'add', 'origin', officialOrigin]);
  git(checkout, ['config', `url.${pathToFileURL(remote).href}.insteadOf`, officialOrigin]);
  git(checkout, ['push', 'origin', 'main', '--tags']);

  commitVersion(checkout, '0.2.0');
  git(checkout, ['tag', 'v0.2.0']);
  git(checkout, ['push', 'origin', 'main', '--tags']);

  // Start from the old release and forget the new local tag, so the update
  // path has to fetch it from origin.
  git(checkout, ['reset', '--hard', 'v0.1.0']);
  git(checkout, ['tag', '-d', 'v0.2.0']);

  return fixture;
}

function runUpdateCli(fixture, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    LSPC_HOME: path.join(fixture.home, '.lspc'),
    LSPC_INSTALLER_SKIP_SYSTEM: '1',
    LSPC_UPDATE_TAG: 'v0.2.0',
    npm_config_prefix: path.join(fixture.home, 'npm-prefix'),
    NPM_CONFIG_PREFIX: path.join(fixture.home, 'npm-prefix'),
    NO_COLOR: '1',
    TERM: 'dumb',
    ...extraEnv,
  };

  return spawnSync(process.execPath, [path.join(fixture.checkout, 'bin', 'lspc.mjs'), ...args], {
    cwd: fixture.checkout,
    encoding: 'utf8',
    timeout: 120000,
    env,
  });
}

function versionOf(checkout) {
  return JSON.parse(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8')).version;
}

test('update --check reports the current and latest releases without changing the checkout', (t) => {
  const fixture = checkoutWithReleases(t);

  const result = runUpdateCli(fixture, ['update', '--check']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /lspc 0\.1\.0; latest release v0\.2\.0/);
  assert.match(result.stdout, /run "lspc update" to install it/);
  assert.equal(versionOf(fixture.checkout), '0.1.0');
});

test('update fast-forwards a clean checkout to the newest release tag', (t) => {
  const fixture = checkoutWithReleases(t);

  const result = runUpdateCli(fixture, ['update']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /updated lspc 0\.1\.0 → 0\.2\.0/);
  assert.equal(versionOf(fixture.checkout), '0.2.0');
  assert.equal(
    git(fixture.checkout, ['rev-parse', 'HEAD']),
    git(fixture.checkout, ['rev-parse', 'v0.2.0']),
  );

  const again = runUpdateCli(fixture, ['update', '--check']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /up to date/);
});

test('update refuses a dirty checkout and prints the fix command', (t) => {
  const fixture = checkoutWithReleases(t);
  fs.writeFileSync(path.join(fixture.checkout, 'notes.txt'), 'local data\n');

  const result = runUpdateCli(fixture, ['update']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local changes|untracked/);
  assert.match(result.stderr, /status --short/);
  assert.equal(versionOf(fixture.checkout), '0.1.0');
});

test('update refuses diverged history and prints the fix command', (t) => {
  const fixture = checkoutWithReleases(t);
  commitVersion(fixture.checkout, '0.1.1');

  const result = runUpdateCli(fixture, ['update']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an ancestor|divergent/);
  assert.match(result.stderr, /log --oneline --graph --all/);
  assert.equal(versionOf(fixture.checkout), '0.1.1');
});

test('update reports a failed ancestry check with the git message, not as divergent history', (t) => {
  const fixture = checkoutWithReleases(t);

  // A tag that does not exist makes git merge-base exit 128 instead of 1.
  const result = runUpdateCli(fixture, ['update'], { LSPC_UPDATE_TAG: 'v0.9.9' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /git merge-base failed \(exit 128\): \S/);
  assert.doesNotMatch(result.stderr, /divergent/);
  assert.equal(versionOf(fixture.checkout), '0.1.0');
});
