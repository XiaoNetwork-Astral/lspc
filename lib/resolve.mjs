/**
 * Executable and root resolution. This module owns PATH/PATHEXT lookup,
 * project-local bin directories, npm/pnpm `.cmd` shim parsing, Windows launch
 * plans, and marker-based root detection. It does not read LSPC configuration,
 * decide which servers apply to a file, or start processes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isInside, pathKey, platformPath } from './paths.mjs';

const DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];
// cross-spawn treats all of these as cmd metacharacters. `;`, `,`, `*`, and
// `?` are deliberately left out of this set, so they are not escaped.
const CMD_META = /[()%!^"<>&|]/g;

export function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(file, platform) {
  if (!isFile(file)) return false;
  if (platform === 'win32') return true;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// PATHEXT is conventionally uppercase, but the file on disk usually is not.
// Returning the real spelling keeps spawn paths and user-facing output tidy.
function actualCasePath(file, platform) {
  if (platform !== 'win32') return file;
  const api = path.win32;
  try {
    const directory = api.dirname(file);
    const name = api.basename(file);
    const match = fs
      .readdirSync(directory)
      .find((entry) => entry.toLowerCase() === name.toLowerCase());
    return match === undefined ? file : api.join(directory, match);
  } catch {
    return file;
  }
}

/** Windows environment names are case-insensitive; POSIX names are not. */
export function envValue(env, name, platform) {
  if (platform !== 'win32') return env?.[name];
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env ?? {})) {
    if (key.toLowerCase() === wanted) return env[key];
  }
  return undefined;
}

function hasSeparator(value, platform) {
  return platform === 'win32' ? /[\\/]/.test(value) : value.includes('/');
}

function usablePathEntries(value, platform) {
  const separator = platform === 'win32' ? ';' : ':';
  return String(value ?? '')
    .split(separator)
    .filter((entry) => entry !== '')
    .map((entry) => entry.replace(/^"(.*)"$/, '$1'));
}

function pathExtensions(env, platform) {
  if (platform !== 'win32') return [''];
  const configured = envValue(env, 'PATHEXT', platform);
  const entries =
    configured === undefined
      ? DEFAULT_PATHEXT
      : String(configured)
          .split(';')
          .filter((entry) => entry !== '')
          .map((entry) => entry.replace(/^"(.*)"$/, '$1'));
  return entries.map((entry) => (entry.startsWith('.') ? entry : `.${entry}`));
}

/**
 * Finds an executable the way a shell would. Absolute and explicit relative
 * paths are taken literally; a bare name is searched in `extraDirs` before
 * PATH, with PATHEXT expansion on win32. Returns null when nothing matches.
 */
export function findExecutable(
  command,
  { env = process.env, cwd = process.cwd(), extraDirs = [], platform = process.platform } = {},
) {
  if (typeof command !== 'string' || command === '') return null;
  const api = platformPath(platform);

  if (api.isAbsolute(command)) {
    const absolute = api.normalize(command);
    return isExecutable(absolute, platform) ? actualCasePath(absolute, platform) : null;
  }

  if (hasSeparator(command, platform)) {
    const resolved = api.resolve(cwd, command);
    return isExecutable(resolved, platform) ? actualCasePath(resolved, platform) : null;
  }

  const nameHasExtension = api.extname(command) !== '';
  const extensions = nameHasExtension ? [''] : [...pathExtensions(env, platform), ''];
  const directories = [
    ...extraDirs,
    ...usablePathEntries(envValue(env, 'PATH', platform), platform),
  ];

  for (const directory of directories) {
    if (typeof directory !== 'string' || directory === '') continue;
    for (const extension of extensions) {
      const candidate = api.resolve(cwd, directory, `${command}${extension}`);
      if (isExecutable(candidate, platform)) return actualCasePath(candidate, platform);
    }
  }
  return null;
}

/**
 * Lists `root` and its ancestors, nearest first, up to `projectDir` when `root`
 * is inside it; otherwise only `root` itself.
 */
export function directoriesUpToProject(root, projectDir, { platform = process.platform } = {}) {
  const api = platformPath(platform);
  const insideProject = typeof projectDir === 'string' && isInside(root, projectDir, { platform });
  const stop = insideProject ? projectDir : root;
  const directories = [];
  let current = api.normalize(root);
  for (;;) {
    directories.push(current);
    if (pathKey(current, { platform }) === pathKey(stop, { platform })) break;
    const parent = api.dirname(current);
    if (parent === current) break;
    // Containment also stops the walk when the same project directory is
    // spelled differently, so the walk never climbs above it.
    if (insideProject && !isInside(parent, stop, { platform })) break;
    current = parent;
  }
  return directories;
}

/**
 * Python environment directories in the order the Python servers expect:
 * `VIRTUAL_ENV`, then `.venv` and `venv` under each base directory.
 */
export function pythonEnvironmentDirs(bases, { env, platform = process.platform } = {}) {
  const api = platformPath(platform);
  const directories = [];
  const virtualEnv = envValue(env, 'VIRTUAL_ENV', platform);
  if (typeof virtualEnv === 'string' && virtualEnv !== '') directories.push(virtualEnv);
  for (const base of bases) {
    if (typeof base !== 'string' || base === '') continue;
    directories.push(api.join(base, '.venv'), api.join(base, 'venv'));
  }
  return directories;
}

/**
 * Lists project-local bin directories that actually exist. Node dependencies
 * are searched from the root up to the project boundary; Python environments
 * are searched in the order the Python servers expect.
 */
export function localBinDirs(
  kind,
  { root, projectDir, env = process.env, platform = process.platform } = {},
) {
  if (typeof root !== 'string' || root === '') return [];
  const api = platformPath(platform);
  const candidates = [];

  if (kind === 'node') {
    for (const directory of directoriesUpToProject(root, projectDir, { platform })) {
      candidates.push(api.join(directory, 'node_modules', '.bin'));
    }
  } else if (kind === 'python') {
    const scriptDir = platform === 'win32' ? 'Scripts' : 'bin';
    for (const directory of pythonEnvironmentDirs([root, projectDir], { env, platform })) {
      candidates.push(api.join(directory, scriptDir));
    }
  }

  const seen = new Set();
  const found = [];
  for (const candidate of candidates) {
    const key = pathKey(candidate, { platform });
    if (seen.has(key)) continue;
    seen.add(key);
    if (isDirectory(candidate)) found.push(candidate);
  }
  return found;
}

function shimRunsWithNode(text) {
  if (/%_prog%/i.test(text)) return true;
  return /(?:^|[\s"'\\/])node(?:\.exe)?(?:[\s"'\\/]|$)/im.test(text);
}

/**
 * Extracts the JavaScript entry point from an npm cmd-shim or pnpm shim.
 * Both write the target relative to the shim (`%dp0%` / `%~dp0`) and pass the
 * user arguments through `%*`. Non-JavaScript targets return null.
 */
export function parseNpmCmdShim(text, shimPath, { platform = process.platform } = {}) {
  if (typeof text !== 'string' || typeof shimPath !== 'string') return null;
  const match = /%(?:dp0%|~dp0)[\\/]([^"\r\n]+?)["']?\s+%\*/i.exec(text);
  if (match === null) return null;

  const relative = match[1].trim();
  if (relative === '') return null;

  const api = platformPath(platform);
  const target = api.normalize(api.resolve(api.dirname(shimPath), relative));
  const extension = api.extname(target).toLowerCase();
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') return target;
  if (shimRunsWithNode(text)) return target;
  return null;
}

// Windows argument quoting: backslashes that precede a quote are doubled, and
// trailing backslashes are doubled before the closing quote, so CreateProcess
// reproduces the original argument exactly.
function quoteWindowsArgument(value) {
  const text = String(value);
  if (text === '') return '""';

  let quoted = '"';
  let backslashes = 0;
  for (const character of text) {
    if (character === '\\') {
      quoted += '\\';
      backslashes += 1;
    } else if (character === '"') {
      quoted += `${'\\'.repeat(backslashes)}\\"`;
      backslashes = 0;
    } else {
      quoted += character;
      backslashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(backslashes)}"`;
}

function escapeCmdMetacharacters(value) {
  return value.replace(CMD_META, '^$&');
}

function escapeWindowsArgument(value) {
  return escapeCmdMetacharacters(quoteWindowsArgument(value));
}

/**
 * Builds the spawn arguments for an executable. npm shims that point at
 * JavaScript run under Node directly; any other batch file goes through
 * cmd.exe with cross-spawn-style escaping. `shell: true` is never needed.
 */
export function launchPlan(executable, args, { platform = process.platform } = {}) {
  const api = platformPath(platform);
  const direct = {
    file: executable,
    args: [...args],
    windowsVerbatimArguments: false,
  };

  if (platform !== 'win32') return direct;
  const extension = api.extname(executable).toLowerCase();
  if (extension !== '.cmd' && extension !== '.bat') return direct;

  let text = '';
  try {
    text = String(fs.readFileSync(executable, 'utf8'));
  } catch {
    // An unreadable shim still has to run, so fall through to cmd.exe.
  }

  const target = parseNpmCmdShim(text, executable, { platform });
  if (target !== null) {
    return {
      file: process.execPath,
      args: [target, ...args],
      windowsVerbatimArguments: false,
    };
  }

  const commandLine = [
    escapeCmdMetacharacters(String(executable)),
    ...args.map(escapeWindowsArgument),
  ].join(' ');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

function normalizeTiers(markers) {
  if (!Array.isArray(markers) || markers.length === 0) return [[]];
  return markers.every((marker) => Array.isArray(marker)) ? markers : [markers];
}

function markerPattern(marker) {
  const escaped = marker.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesMarker(entry, marker, platform) {
  if (typeof marker !== 'string' || marker === '') return false;
  const pattern = markerPattern(marker);
  return platform === 'win32' ? new RegExp(pattern.source, 'i').test(entry) : pattern.test(entry);
}

/** The first marker, in marker order, that matches any entry; null when none does. */
function matchingMarker(entries, markers, platform) {
  if (!Array.isArray(markers)) return null;
  for (const marker of markers) {
    for (const entry of entries) {
      if (matchesMarker(entry, marker, platform)) return marker;
    }
  }
  return null;
}

/**
 * Finds the nearest root directory for a file. Markers are literal names or
 * simple `*` globs; markers may be tiered, in which case each whole tier is
 * searched before the next. Exclude markers end the search with `excluded`,
 * and `excludeMarker` names the exclude marker that matched.
 */
export function findRoot(
  file,
  { markers = [], excludeMarkers = [], boundary, strict = false, platform = process.platform } = {},
) {
  const api = platformPath(platform);
  const start = api.dirname(api.normalize(file));
  const hasBoundary = typeof boundary === 'string' && boundary !== '';
  const insideBoundary = hasBoundary && isInside(file, boundary, { platform });
  const stop = insideBoundary ? api.normalize(boundary) : api.parse(start).root || start;
  const readCache = new Map();

  const entriesAt = (directory) => {
    const key = pathKey(directory, { platform });
    if (readCache.has(key)) return readCache.get(key);
    let entries = [];
    try {
      entries = fs.readdirSync(directory);
    } catch {
      // A missing or unreadable directory simply has no markers.
    }
    readCache.set(key, entries);
    return entries;
  };

  for (const tier of normalizeTiers(markers)) {
    let current = start;
    for (;;) {
      const entries = entriesAt(current);
      const excludeMarker = matchingMarker(entries, excludeMarkers, platform);
      if (excludeMarker !== null) {
        return { root: null, excluded: true, excludeMarker };
      }
      if (matchingMarker(entries, tier, platform) !== null) {
        return { root: current, excluded: false, excludeMarker: null };
      }
      if (pathKey(current, { platform }) === pathKey(stop, { platform })) break;
      const parent = api.dirname(current);
      if (parent === current) break;
      if (insideBoundary && !isInside(parent, boundary, { platform })) break;
      current = parent;
    }
  }

  if (strict) return { root: null, excluded: false, excludeMarker: null };
  return {
    root: insideBoundary ? api.normalize(boundary) : start,
    excluded: false,
    excludeMarker: null,
  };
}
