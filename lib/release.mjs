/**
 * Release and checkout helpers shared by `lib/updater.mjs` (`lspc update`) and
 * `scripts/installer-core.mjs` (install and upgrade). Everything here is pure
 * apart from reading the file system for path identity: version parsing and
 * ordering, stable tag checks, the owner/repository slug of a GitHub URL, the
 * last line of command output, the tag list of `git ls-remote`, and the path
 * identity used to compare checkout locations. Callers validate versions before
 * comparing them and keep their own error types, messages, and git wrappers;
 * comparing something that is not a version is a programming error and throws
 * a RangeError.
 */

import fs from 'node:fs';
import path from 'node:path';

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const stableTagPattern = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(value) {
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

/**
 * Semver precedence, including prerelease ordering. Returns -1, 0 or 1. Both
 * arguments must already be valid versions, which callers check with
 * `parseVersion` before comparing.
 */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new RangeError(`Invalid version: ${!a ? left : right}`);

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

/**
 * Checks a release tag such as `v1.2.3`. Returns `{ version: '1.2.3' }` for a
 * stable release, or `{ problem }` where the problem is `'invalid'` for a value
 * that is not a version tag and `'prerelease'` for one with a prerelease suffix.
 */
export function checkStableTag(tag) {
  if (typeof tag !== 'string' || tag.length > 200 || !stableTagPattern.test(tag)) {
    return { problem: 'invalid' };
  }
  const parsed = parseVersion(tag.replace(/^v/i, ''));
  if (parsed.prerelease.length) return { problem: 'prerelease' };
  return { version: `${parsed.major}.${parsed.minor}.${parsed.patch}` };
}

/** The stable tag named by the first `refs/tags/` line of `git ls-remote` output, or null. */
export function stableTagFromListing(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /refs\/tags\/(v?\d+\.\d+\.\d+)$/.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

/** The last non-empty line of a command's output, or undefined. */
export function lastNonEmptyLine(text) {
  return String(text || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
}

/**
 * The owner/repository slug of a GitHub remote URL or `git+` package
 * repository value, or null for anything else.
 */
export function repositorySlug(value) {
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

function canonical(value) {
  if (!value) return null;
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  if (process.platform === 'win32') resolved = resolved.replace(/^\\\\\?\\/, '').toLowerCase();
  return resolved;
}

/**
 * True when both paths resolve to the same location. Symbolic links are
 * followed where they exist, and Windows comparisons ignore case.
 */
export function samePath(left, right) {
  return !!left && !!right && canonical(left) === canonical(right);
}
