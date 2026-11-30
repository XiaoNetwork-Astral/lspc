/**
 * Path and location utilities. This module owns every conversion between the
 * path spellings agents use (native, relative, MSYS, and `file:` URIs), the
 * stable keys used for maps and comparisons, display paths, containment
 * checks, and parsing of `file:line:column` location specs.
 */
import fs from 'node:fs';
import path from 'node:path';

const DRIVE_PREFIX = /^[A-Za-z]:/;
const FILE_SCHEME = /^file:/i;
const MSYS_PATH = /^\/([A-Za-z])(?=\/|$)/;
const DIGITS = /^\d+$/;
const POSITION_ATTEMPT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/** A location spec that cannot be turned into a usable file/line/column. */
export class LocationError extends Error {
  code = 'BAD_LOCATION';

  constructor(message) {
    super(message);
    this.name = 'LocationError';
  }
}

/**
 * True when a file-system error means the path does not exist. ENOTDIR counts
 * too: it means a path segment is a regular file, so the path cannot exist.
 */
export function isMissingPath(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

/** The path API that matches a platform name: win32 rules on Windows, POSIX everywhere else. */
export function platformPath(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function trimTrailingSeparators(pathApi, value) {
  const { root } = pathApi.parse(value);
  const rootWithSeparator = root.endsWith(pathApi.sep) ? root : root + pathApi.sep;
  // Keep a volume/UNC root's trailing separator, but a plain directory is
  // addressed identically with or without one.
  if (value === root || value === rootWithSeparator) return value;
  return value.replace(/[\\/]+$/, '');
}

function upperCaseDrive(value) {
  if (process.platform !== 'win32') return value;
  return value.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
}

/**
 * Converts any agent-facing path spelling to an absolute native path.
 * `file:` URIs and, on win32, MSYS paths are converted first; relative paths
 * resolve against `cwd`. The result is normalized and has no trailing
 * separator unless it is a root.
 */
export function toAbsolutePath(input, { cwd = process.cwd(), platform = process.platform } = {}) {
  const pathApi = platformPath(platform);
  let value = input;

  if (FILE_SCHEME.test(value)) {
    const fromUri = uriToPath(value, { platform });
    if (fromUri === null) throw new LocationError(`Not a file URI: ${input}`);
    value = fromUri;
  }

  if (platform === 'win32') {
    const msys = MSYS_PATH.exec(value);
    if (msys !== null) {
      const drive = msys[1].toUpperCase();
      const rest = value.slice(2).replace(/\//g, '\\');
      value = rest === '' ? `${drive}:\\` : `${drive}:${rest}`;
    }
  }

  const resolved = pathApi.isAbsolute(value)
    ? pathApi.normalize(value)
    : pathApi.resolve(cwd, value);
  return trimTrailingSeparators(pathApi, resolved);
}

/**
 * Returns the on-disk canonical spelling of `absPath`. Missing trailing
 * segments are appended to the canonical spelling of their longest existing
 * ancestor, so a file that is about to be created still gets a stable key.
 */
export function canonicalPath(absPath) {
  const resolved = path.resolve(absPath);
  const missing = [];
  let current = resolved;

  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return upperCaseDrive(path.join(real, ...missing.reverse()));
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return upperCaseDrive(resolved);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** Returns a stable comparison/map key for `absPath` on the given platform. */
export function pathKey(absPath, { platform = process.platform } = {}) {
  const pathApi = platformPath(platform);
  const normalized = trimTrailingSeparators(pathApi, pathApi.normalize(absPath));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// `encodeURI` matches `url.pathToFileURL` for spaces, non-ASCII, brackets,
// and the other path characters, but it deliberately leaves `#`, `?`, and `~`.
function encodeUriSegment(segment) {
  return encodeURI(segment).replace(/[#?~]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

/**
 * Converts an absolute native path to a `file:` URI. Windows drive letters
 * are upper-cased, UNC authorities stay authorities, and each path segment is
 * percent-encoded the way `url.pathToFileURL` does it.
 */
export function pathToUri(absPath, { platform = process.platform } = {}) {
  if (platform === 'win32') {
    const normalized = path.win32.normalize(absPath);
    if (/^\\\\/.test(normalized)) {
      const [server, ...segments] = normalized.replace(/^\\\\/, '').split('\\');
      return `file://${encodeUriSegment(server)}/${segments.map(encodeUriSegment).join('/')}`;
    }

    const { root } = path.win32.parse(normalized);
    if (!/^[A-Za-z]:\\$/.test(root)) {
      throw new TypeError(`pathToUri requires an absolute path: ${absPath}`);
    }
    const drive = root[0].toUpperCase();
    const segments = normalized.slice(root.length).split('\\');
    return `file:///${drive}:/${segments.map(encodeUriSegment).join('/')}`;
  }

  const normalized = path.posix.normalize(absPath);
  if (!normalized.startsWith('/')) {
    throw new TypeError(`pathToUri requires an absolute path: ${absPath}`);
  }
  return `file://${normalized.split('/').map(encodeUriSegment).join('/')}`;
}

/**
 * Converts a `file:` URI to a native path. Other schemes return null. Windows
 * drive letters are upper-cased, backslashes replace slashes, and a URI
 * authority becomes a UNC server.
 */
export function uriToPath(uri, { platform = process.platform } = {}) {
  if (!FILE_SCHEME.test(uri)) return null;

  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new LocationError(`Invalid file URI: ${uri}`);
  }
  if (url.protocol !== 'file:') return null;

  let decoded;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    throw new LocationError(`Invalid percent-encoding in file URI: ${uri}`);
  }

  if (platform !== 'win32') return decoded;

  if (url.hostname !== '') {
    return `\\\\${url.hostname}${decoded.replace(/\//g, '\\')}`;
  }

  const drive = /^\/([A-Za-z]):(?:\/|$)/.exec(decoded);
  if (drive !== null) {
    const letter = drive[1].toUpperCase();
    const rest = decoded.slice(3);
    return rest === '' ? `${letter}:\\` : `${letter}:${rest.replace(/\//g, '\\')}`;
  }

  return decoded.replace(/\//g, '\\');
}

/** Returns true when `child` equals `parent` or lies below it. */
export function isInside(child, parent, { platform = process.platform } = {}) {
  const pathApi = platformPath(platform);
  const childKey = pathKey(child, { platform });
  const parentKey = pathKey(parent, { platform });
  if (childKey === parentKey) return true;
  const prefix = parentKey.endsWith(pathApi.sep) ? parentKey : parentKey + pathApi.sep;
  return childKey.startsWith(prefix);
}

/** Formats a path for output: cwd-relative with `/`, or absolute native. */
export function displayPath(absPath, cwd, { platform = process.platform } = {}) {
  const pathApi = platformPath(platform);
  if (!isInside(absPath, cwd, { platform })) return pathApi.normalize(absPath);
  const relative = pathApi.relative(cwd, absPath);
  return relative === '' ? '.' : relative.split(pathApi.sep).join('/');
}

function invalidPart(part, raw) {
  return new LocationError(`${part} "${raw}" is not a positive integer`);
}

function positiveInteger(raw, part) {
  const value = Number(raw);
  if (!DIGITS.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw invalidPart(part, raw);
  }
  return value;
}

/**
 * Parses `file`, `file:LINE`, or `file:LINE:COL`. The file is returned exactly
 * as written. A drive letter (even on POSIX, because Windows agents produce
 * such strings) is never mistaken for a position separator.
 */
export function parseLocation(spec) {
  const driveLength = DRIVE_PREFIX.test(spec) ? 2 : 0;
  const lastColon = spec.lastIndexOf(':');
  if (lastColon <= driveLength) {
    return { file: spec, line: undefined, column: undefined };
  }

  const lastPart = spec.slice(lastColon + 1);
  if (lastPart === '') {
    return { file: spec, line: undefined, column: undefined };
  }

  const beforeLast = spec.lastIndexOf(':', lastColon - 1);
  const previousPart = beforeLast > driveLength ? spec.slice(beforeLast + 1, lastColon) : null;

  if (DIGITS.test(lastPart)) {
    if (previousPart !== null && POSITION_ATTEMPT.test(previousPart)) {
      // A non-digit line such as `-1` or `1.5` throws here, naming the line.
      const line = positiveInteger(previousPart, 'line');
      const column = positiveInteger(lastPart, 'column');
      return { file: spec.slice(0, beforeLast), line, column };
    }
    const line = positiveInteger(lastPart, 'line');
    return { file: spec.slice(0, lastColon), line, column: undefined };
  }

  if (POSITION_ATTEMPT.test(lastPart)) {
    if (previousPart !== null && DIGITS.test(previousPart)) {
      positiveInteger(previousPart, 'line');
      throw invalidPart('column', lastPart);
    }
    throw invalidPart('line', lastPart);
  }

  return { file: spec, line: undefined, column: undefined };
}
