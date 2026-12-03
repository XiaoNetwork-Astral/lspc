import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { withPath } from './helpers/env.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const windows = process.platform === 'win32';
const shellScript = path.join(repoRoot, 'cleanup.sh');
const powershellScript = path.join(repoRoot, 'cleanup.ps1');

function findExecutable(name) {
  const extensions = windows
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension.toLowerCase());
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        return candidate;
      } catch {}
    }
  }
  return null;
}

const bashPath = findExecutable('bash');
const powershellPath = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const useBash =
  bashPath !== null && spawnSync(bashPath, ['--version'], { encoding: 'utf8' }).status === 0;
const powershellAvailable = windows && fs.existsSync(powershellPath);
const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
const currentUser = os.userInfo().username;

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lspc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = path.join(root, 'home');
  const prefix = path.join(home, 'npm-prefix');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(prefix, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  return { home, prefix, bin };
}

// Keep PATH restricted to the temporary launcher directory plus the tools the
// shell itself needs, so a real lspc command is never found or removed.
function environment(home, prefix, bin, bash = useBash) {
  const pathValue = bash
    ? [bin, path.join(prefix, 'bin'), '/usr/bin', '/bin'].join(':')
    : [bin, path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(';');

  return withPath(
    {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LSPC_HOME: path.join(home, 'lspc-home'),
      npm_config_prefix: prefix,
      NPM_CONFIG_PREFIX: prefix,
      NO_COLOR: '1',
      TERM: 'dumb',
    },
    pathValue,
  );
}

function runCleanup(home, prefix, bin, args = []) {
  if (useBash) {
    return spawnSync(bashPath, [shellScript, ...args], {
      env: environment(home, prefix, bin),
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
  }

  return runPowerShellCleanup(home, prefix, bin, args);
}

// Runs cleanup.ps1 with Windows PowerShell 5.1 even when the tests above use bash,
// so the PowerShell-only paths are covered on Windows machines that have bash.
function runPowerShellCleanup(home, prefix, bin, args = []) {
  return spawnSync(
    powershellPath,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      powershellScript,
      ...args,
    ],
    {
      env: environment(home, prefix, bin, false),
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    },
  );
}

function writeSkill(directory, name) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test skill\n---\n\nTest skill.\n`,
  );
}

function writeShim(file, target) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (windows) {
    fs.writeFileSync(file, `@ECHO off\r\nnode "%dp0%\\node_modules\\${target}" %*\r\n`);
  } else {
    fs.writeFileSync(file, `#!/usr/bin/env node\n// ${target}\n`);
  }
}

test('cleanup --help exits 0 and documents the removal rules', (t) => {
  const { home, prefix, bin } = profile(t);
  const result = runCleanup(home, prefix, bin, ['--help']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /cleanup\.(sh|ps1)/);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /~\/\.lspc/);
});

test('cleanup removes lspc skills and shims, keeps other skills, and leaves ~/.lspc in place', (t) => {
  const { home, prefix, bin } = profile(t);
  const claudeSkills = path.join(home, '.claude', 'skills');
  const codexSkills = path.join(home, '.agents', 'skills');
  const state = path.join(home, '.lspc');
  const realPrefix = path.join(prefix, 'lib', 'node_modules');
  const packageLink = path.join(realPrefix, 'lspc');

  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'install.json'), '{}\n');
  writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');
  writeSkill(path.join(claudeSkills, 'notes-to-self'), 'notes-to-self');
  writeSkill(path.join(codexSkills, 'lspc'), 'lspc');
  writeSkill(path.join(codexSkills, 'not-lspc'), 'some-other-skill');

  fs.mkdirSync(packageLink, { recursive: true });
  fs.writeFileSync(
    path.join(packageLink, 'package.json'),
    JSON.stringify({ name: 'lspc', version: '0.1.0' }),
  );
  writeShim(path.join(bin, windows ? 'lspc.cmd' : 'lspc'), 'lspc\\bin\\lspc.mjs');
  writeShim(path.join(bin, windows ? 'other.cmd' : 'other'), 'other/bin/thing.mjs');

  const result = runCleanup(home, prefix, bin);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  assert.equal(fs.existsSync(path.join(claudeSkills, 'lspc')), false);
  assert.equal(fs.existsSync(path.join(codexSkills, 'lspc')), false);
  assert.equal(fs.existsSync(path.join(claudeSkills, 'notes-to-self')), true);
  assert.equal(fs.existsSync(path.join(codexSkills, 'not-lspc')), true);
  assert.equal(fs.existsSync(path.join(bin, windows ? 'other.cmd' : 'other')), true);
  assert.equal(fs.existsSync(packageLink), false, 'the global lspc package link must be removed');
  assert.equal(
    fs.existsSync(path.join(state, 'install.json')),
    true,
    '~/.lspc must be left in place',
  );
  assert.match(result.stdout, /Removed Claude skill lspc/);
  assert.match(result.stdout, /Removed Codex skill lspc/);
  assert.match(result.stdout, /Left ~\/\.lspc in place/);
});

// Denies or restores read access. On Windows this uses icacls for the current
// user only; elsewhere it uses chmod, which root ignores, so those tests skip
// when running as root. Restoring puts back the mode the target had before.
const readModes = new Map();
// Git Bash reads through a deny entry when it runs elevated, as on CI runners, so the
// cleanup.sh denial tests run only where chmod works: POSIX, and not as root.
const canDenyRead = !windows && process.getuid?.() !== 0;
function setReadDenied(target, denied) {
  if (!windows) {
    if (denied) {
      readModes.set(target, fs.statSync(target).mode & 0o777);
      fs.chmodSync(target, 0o000);
    } else {
      fs.chmodSync(target, readModes.get(target));
      readModes.delete(target);
    }
    return;
  }
  const args = denied
    ? [target, '/deny', `${currentUser}:(RD)`]
    : [target, '/remove:d', currentUser];
  const result = spawnSync(icacls, args, { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test(
  'cleanup.ps1 keeps a skill folder when its backup cannot be written',
  { skip: !powershellAvailable },
  (t) => {
    const { home, prefix, bin } = profile(t);
    const claudeSkills = path.join(home, '.claude', 'skills');
    const state = path.join(home, '.lspc');
    writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');
    fs.mkdirSync(state, { recursive: true });
    // A file where the backups folder belongs makes the backup copy fail.
    fs.writeFileSync(path.join(state, 'backups'), 'not a folder\n');

    const result = runPowerShellCleanup(home, prefix, bin);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      fs.existsSync(path.join(claudeSkills, 'lspc', 'SKILL.md')),
      true,
      'a failed backup must never lead to the source being removed',
    );
    assert.doesNotMatch(result.stdout, /Removed Claude skill lspc/);
  },
);

test(
  'cleanup.ps1 reports an unreadable SKILL.md instead of calling the skill not lspc',
  { skip: !powershellAvailable },
  (t) => {
    const { home, prefix, bin } = profile(t);
    const claudeSkills = path.join(home, '.claude', 'skills');
    const skillFile = path.join(claudeSkills, 'lspc', 'SKILL.md');
    writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');

    setReadDenied(skillFile, true);
    try {
      const result = runPowerShellCleanup(home, prefix, bin);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Kept Claude skill lspc/);
      assert.match(result.stdout, /could not read SKILL\.md/);
      assert.doesNotMatch(result.stdout, /SKILL\.md name is not lspc/);
    } finally {
      setReadDenied(skillFile, false);
    }
    assert.equal(fs.existsSync(skillFile), true, 'an unreadable skill folder must be kept');
  },
);

test(
  'cleanup.ps1 reports a skills folder it cannot list instead of an empty listing',
  { skip: !powershellAvailable },
  (t) => {
    const { home, prefix, bin } = profile(t);
    const claudeSkills = path.join(home, '.claude', 'skills');
    writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');

    setReadDenied(claudeSkills, true);
    try {
      const result = runPowerShellCleanup(home, prefix, bin);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Kept Claude skills directory/);
      assert.match(result.stdout, /could not list/);
    } finally {
      setReadDenied(claudeSkills, false);
    }
    assert.equal(
      fs.existsSync(path.join(claudeSkills, 'lspc', 'SKILL.md')),
      true,
      'an unlistable skills folder must be left alone',
    );
  },
);

test(
  'cleanup.sh reports an unreadable SKILL.md instead of calling the skill not lspc',
  { skip: !useBash || !canDenyRead },
  (t) => {
    const { home, prefix, bin } = profile(t);
    const claudeSkills = path.join(home, '.claude', 'skills');
    const skillFile = path.join(claudeSkills, 'lspc', 'SKILL.md');
    writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');

    setReadDenied(skillFile, true);
    try {
      const result = runCleanup(home, prefix, bin);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Kept Claude skill lspc/);
      assert.match(result.stdout, /could not read SKILL\.md/);
      assert.doesNotMatch(result.stdout, /SKILL\.md name is not lspc/);
      assert.doesNotMatch(result.stderr, /Permission denied/);
    } finally {
      setReadDenied(skillFile, false);
    }
    assert.equal(fs.existsSync(skillFile), true, 'an unreadable skill folder must be kept');
  },
);

test(
  'cleanup.sh reports a skills folder it cannot list instead of an empty listing',
  { skip: !useBash || !canDenyRead },
  (t) => {
    const { home, prefix, bin } = profile(t);
    const claudeSkills = path.join(home, '.claude', 'skills');
    writeSkill(path.join(claudeSkills, 'lspc'), 'lspc');

    setReadDenied(claudeSkills, true);
    try {
      const result = runCleanup(home, prefix, bin);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Kept Claude skills directory/);
      assert.match(result.stdout, /could not list it/);
    } finally {
      setReadDenied(claudeSkills, false);
    }
    assert.equal(
      fs.existsSync(path.join(claudeSkills, 'lspc', 'SKILL.md')),
      true,
      'an unlistable skills folder must be left alone',
    );
  },
);
