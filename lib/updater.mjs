/**
 * `lspc update` and release discovery.
 *
 * This module owns locating the installed checkout from the running package,
 * verifying that it is the official Git checkout, reading the latest stable
 * tag, refusing unsafe local state, fast-forwarding the checkout, re-syncing
 * the installed host skills, and stopping a running daemon so the next command
 * starts the new version. Every failure that a user can correct is reported as
 * `LspcError('USAGE', ...)` with the command that fixes it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { lspcHome } from './config.mjs';
import { LspcError } from './errors.mjs';
import { stopDaemon } from './ipc.mjs';

const packageFile = fileURLToPath(new URL('../package.json', import.meta.url));
const checkoutRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function usage(message, fix) {
  return new LspcError('USAGE', message, { details: fix ? [fix] : [] });
}

function canonical(value) {
  if (!value) return null;
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  if (process.platform === 'win32') resolved = resolved.replace(/^\\\\\?\\/, '').toLowerCase();
  return resolved;
}

function samePath(left, right) {
  return !!left && !!right && canonical(left) === canonical(right);
}

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = versionPattern.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw usage(`Invalid version: ${!a ? left : right}`, 'Use a version such as 0.1.0');

  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;

  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference) return difference < 0 ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function stableTagVersion(tag) {
  if (
    typeof tag !== 'string' ||
    tag.length > 200 ||
    !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(tag)
  ) {
    throw usage(
      `Release has an invalid version tag: ${tag}`,
      'Publish a stable v<major>.<minor>.<patch> GitHub Release',
    );
  }

  const parsed = parseVersion(tag.replace(/^v/i, ''));
  if (!parsed || parsed.prerelease.length) {
    throw usage(
      `Only stable semantic-version releases can be installed: ${tag}`,
      'Publish a stable release, or update the checkout manually with git',
    );
  }

  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

// --- repository identity ----------------------------------------------------

function repositorySlug(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^git\+/i, '');
  const scp = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(text);
  if (scp) return `${scp[1]}/${scp[2]}`;

  try {
    const url = new URL(text);
    if (
      !['https:', 'ssh:'].includes(url.protocol) ||
      url.hostname.toLowerCase() !== 'github.com' ||
      url.port ||
      url.search ||
      url.hash
    )
      return null;

    if (url.protocol === 'ssh:') {
      if (url.username !== 'git' || url.password) return null;
    } else if (url.username || url.password) return null;

    const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url.pathname);
    return match ? `${match[1]}/${match[2]}` : null;
  } catch {
    return null;
  }
}

/** The official owner/repo, read from this package's own package.json. */
function officialRepository(file = packageFile) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw usage(
      `Cannot read the package metadata needed to find updates: ${error.message}`,
      'Reinstall lspc with the installer',
    );
  }

  const value = typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url;
  const slug = repositorySlug(value);
  if (!slug) {
    throw usage(
      'package.json does not name the official GitHub repository',
      'Reinstall lspc with the installer',
    );
  }
  return slug;
}

/** True when origin is one of the supported official repository forms. */
function officialOrigin(origin, repo = officialRepository()) {
  return (
    !/^git\+/i.test(origin ?? '') && repositorySlug(origin)?.toLowerCase() === repo.toLowerCase()
  );
}

// --- local state ------------------------------------------------------------

/** Options shared by every external command: UTF-8 output, a timeout, and a size cap. */
const COMMAND_OPTIONS = Object.freeze({
  encoding: 'utf8',
  windowsHide: true,
  timeout: 120000,
  maxBuffer: 4 * 1024 * 1024,
});

/** The last non-empty line of stderr, or of stdout when stderr is empty. */
function lastOutputLine(result) {
  return String(result.stderr || result.stdout || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
}

function git(root, args, { allowFailure = false, network = false } = {}) {
  const result = spawnSync('git', ['-c', `safe.directory=${root}`, ...args], {
    ...COMMAND_OPTIONS,
    cwd: root,
  });

  if (result.error) {
    throw usage(
      `Cannot run git: ${result.error.message}`,
      'Install Git and reopen the terminal, then run "lspc update --check"',
    );
  }

  if (!allowFailure && result.status !== 0) {
    const detail = lastOutputLine(result);
    const message = network
      ? `Cannot reach the release remote; check network access${
          detail ? `: ${detail.slice(0, 300)}` : ''
        }`
      : `git ${args[0]} failed (exit ${result.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`;
    throw usage(message, `git -C "${root}" ${args.join(' ')}`);
  }

  return result;
}

/**
 * Locates the checkout containing this package and verifies that it is a Git
 * checkout of the official repository at its own root.
 */
function locateCheckout({ root = checkoutRoot } = {}) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch (error) {
    throw usage(
      `Cannot read the installed package at ${root}: ${error.message}`,
      'Reinstall lspc with the installer from https://github.com/XiaoNetwork-Astral/lspc',
    );
  }
  if (pkg?.name !== 'lspc' || typeof pkg.version !== 'string' || !parseVersion(pkg.version)) {
    throw usage(
      `The installed package at ${root} is not a valid lspc package`,
      'Reinstall lspc with the installer from https://github.com/XiaoNetwork-Astral/lspc',
    );
  }

  const inside = git(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (inside.status !== 0 || String(inside.stdout).trim() !== 'true') {
    throw usage(
      `${root} is not a Git checkout, so it cannot be updated`,
      'Reinstall lspc with the installer from https://github.com/XiaoNetwork-Astral/lspc',
    );
  }

  const top = String(git(root, ['rev-parse', '--show-toplevel']).stdout).trim();
  if (!samePath(top, root)) {
    throw usage(
      `The update root must be the Git checkout root: ${root}; Git reported ${top}`,
      'Reinstall lspc with the installer, or update the checkout manually with git',
    );
  }

  const official = officialRepository(path.join(root, 'package.json'));
  const origins = String(git(root, ['config', '--get-all', 'remote.origin.url']).stdout)
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (origins.length !== 1 || !officialOrigin(origins[0], official)) {
    throw usage(
      `origin must point to the official ${official} repository to receive updates; ` +
        'reinstall lspc with the installer, or run the suggested command',
      `git -C "${root}" remote set-url origin https://github.com/${official}.git`,
    );
  }

  return { root, current: pkg.version, official };
}

// --- release discovery ------------------------------------------------------

function stableTagFromListing(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /refs\/tags\/(v?\d+\.\d+\.\d+)$/.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

/**
 * The latest stable release tag. The test seam wins; the GitHub releases API
 * is primary and `git ls-remote --tags` is the offline fallback.
 */
async function latestStableTag({
  root = checkoutRoot,
  fetchImpl = globalThis.fetch,
  override = process.env.LSPC_UPDATE_TAG,
  timeoutMs = 8000,
} = {}) {
  if (override) return override;

  const official = officialRepository(path.join(root, 'package.json'));
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('GitHub release check timed out')),
    timeoutMs,
  );

  try {
    const response = await fetchImpl(`https://api.github.com/repos/${official}/releases/latest`, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'lspc-updater' },
    });

    if (response.ok) {
      const text = await response.text();
      if (Buffer.byteLength(text) <= 1024 * 1024) {
        const release = JSON.parse(text);
        if (
          release.draft === false &&
          release.prerelease === false &&
          typeof release.tag_name === 'string'
        )
          return release.tag_name;
      }
    }
  } catch {
    // Fall through to the local tag listing.
  } finally {
    clearTimeout(timer);
  }

  const listing = git(
    root,
    ['ls-remote', '--tags', '--refs', '--sort=-version:refname', 'origin'],
    {
      allowFailure: true,
    },
  );
  const tag = listing.status === 0 ? stableTagFromListing(listing.stdout) : null;
  if (!tag) {
    throw usage(
      'Cannot determine the latest lspc release; check network access and retry',
      `git -C "${root}" ls-remote --tags origin`,
    );
  }
  return tag;
}

// --- apply ------------------------------------------------------------------

function synchronizeSkills(root) {
  const core = path.join(root, 'scripts', 'installer-core.mjs');
  const result = spawnSync(process.execPath, [core, 'sync'], {
    ...COMMAND_OPTIONS,
    cwd: root,
    env: process.env,
  });

  if (result.error) {
    throw usage(
      `lspc was updated, but its skills could not be synchronized: ${result.error.message}`,
      `node "${core}" sync`,
    );
  }
  if (result.status !== 0) {
    const detail = lastOutputLine(result);
    throw usage(
      `lspc was updated, but synchronizing its skills failed${
        detail ? `: ${detail.slice(0, 300)}` : ''
      }`,
      `node "${core}" sync`,
    );
  }

  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

/**
 * Checks for or applies a stable release. `--check` only reports; otherwise a
 * clean, non-diverged checkout is fast-forwarded, its skills are re-synced,
 * and a running daemon is stopped so the next command starts the new version.
 */
export async function runUpdate({ check = false } = {}) {
  const { root, current } = locateCheckout();
  const tag = await latestStableTag({ root });
  const target = stableTagVersion(tag);
  const upToDate = compareVersions(target, current) <= 0;

  if (check) {
    process.stdout.write(`lspc ${current}; latest release ${tag}\n`);
    process.stdout.write(upToDate ? 'up to date\n' : 'run "lspc update" to install it\n');
    return;
  }

  if (upToDate) {
    process.stdout.write(`lspc ${current}; latest release ${tag}\nup to date\n`);
    return;
  }

  const status = String(
    git(root, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
  ).trim();
  if (status) {
    throw usage(
      'The lspc checkout has local changes or untracked files; commit or move them before updating',
      `git -C "${root}" status --short`,
    );
  }

  git(root, ['fetch', '--tags', 'origin'], { network: true });

  const tagRef = `refs/tags/${tag}`;
  const ancestor = git(root, ['merge-base', '--is-ancestor', 'HEAD', tagRef], {
    allowFailure: true,
  });
  if (ancestor.status !== 0) {
    throw usage(
      `Current HEAD is not an ancestor of ${tag}; divergent history requires manual review`,
      `git -C "${root}" log --oneline --graph --all`,
    );
  }

  let tagged;
  try {
    tagged = JSON.parse(String(git(root, ['show', `${tagRef}:package.json`]).stdout));
  } catch (error) {
    if (error instanceof LspcError) throw error;
    throw usage(`Cannot read package.json at ${tag}`, `git -C "${root}" show ${tag}:package.json`);
  }
  if (tagged.name !== 'lspc' || tagged.version !== target) {
    throw usage(
      'The release package name or version does not match the requested lspc release',
      `git -C "${root}" show ${tag}:package.json`,
    );
  }

  git(root, ['merge', '--ff-only', tagRef]);
  synchronizeSkills(root);

  try {
    await stopDaemon({ home: lspcHome() });
  } catch (error) {
    throw usage(
      `lspc ${target} is installed, but the running daemon could not be stopped: ${
        error?.message ?? String(error)
      }`,
      'lspc stop',
    );
  }

  process.stdout.write(`updated lspc ${current} → ${target}\n`);
}
