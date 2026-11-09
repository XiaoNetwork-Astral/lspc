import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
const script = useBash ? shellScript : powershellScript;

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = path.join(root, 'home');
  const prefix = path.join(home, 'npm-prefix');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(prefix, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  return { root, home, prefix, bin };
}

// Keep PATH restricted to the temporary launcher directory plus the tools the
// shell itself needs, so a real lsps command is never found or removed.
function environment(home, prefix, bin) {
  const pathValue = useBash
    ? [bin, path.join(prefix, 'bin'), '/usr/bin', '/bin'].join(':')
    : [bin, path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(';');

  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LSPS_HOME: path.join(home, 'lsps-home'),
    npm_config_prefix: prefix,
    NPM_CONFIG_PREFIX: prefix,
    NO_COLOR: '1',
    TERM: 'dumb',
    PATH: pathValue,
  };
}

function runCleanup(home, prefix, bin, args = []) {
  const env = environment(home, prefix, bin);

  if (useBash) {
    return spawnSync(bashPath, [script, ...args], {
      env,
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
  }

  return spawnSync(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { env, encoding: 'utf8', timeout: 120000, windowsHide: true },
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
  assert.match(result.stdout, /~\/\.lsps/);
});

test('cleanup removes lsps skills and shims, keeps other skills, and leaves ~/.lsps in place', (t) => {
  const { home, prefix, bin } = profile(t);
  const claudeSkills = path.join(home, '.claude', 'skills');
  const codexSkills = path.join(home, '.agents', 'skills');
  const state = path.join(home, '.lsps');
  const realPrefix = path.join(prefix, 'lib', 'node_modules');
  const packageLink = path.join(realPrefix, 'lsps');

  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'install.json'), '{}\n');
  writeSkill(path.join(claudeSkills, 'lsps'), 'lsps');
  writeSkill(path.join(claudeSkills, 'notes-to-self'), 'notes-to-self');
  writeSkill(path.join(codexSkills, 'lsps'), 'lsps');
  writeSkill(path.join(codexSkills, 'not-lsps'), 'some-other-skill');

  fs.mkdirSync(packageLink, { recursive: true });
  fs.writeFileSync(
    path.join(packageLink, 'package.json'),
    JSON.stringify({ name: 'lsps', version: '0.1.0' }),
  );
  writeShim(path.join(bin, windows ? 'lsps.cmd' : 'lsps'), 'lsps\\bin\\lsps.mjs');
  writeShim(path.join(bin, windows ? 'other.cmd' : 'other'), 'other/bin/thing.mjs');

  const result = runCleanup(home, prefix, bin);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  assert.equal(fs.existsSync(path.join(claudeSkills, 'lsps')), false);
  assert.equal(fs.existsSync(path.join(codexSkills, 'lsps')), false);
  assert.equal(fs.existsSync(path.join(claudeSkills, 'notes-to-self')), true);
  assert.equal(fs.existsSync(path.join(codexSkills, 'not-lsps')), true);
  assert.equal(fs.existsSync(path.join(bin, windows ? 'other.cmd' : 'other')), true);
  assert.equal(fs.existsSync(packageLink), false, 'the global lsps package link must be removed');
  assert.equal(
    fs.existsSync(path.join(state, 'install.json')),
    true,
    '~/.lsps must be left in place',
  );
  assert.match(result.stdout, /Removed Claude skill lsps/);
  assert.match(result.stdout, /Removed Codex skill lsps/);
  assert.match(result.stdout, /Left ~\/\.lsps in place/);
});
