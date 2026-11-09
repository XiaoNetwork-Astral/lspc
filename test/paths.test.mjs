/**
 * Tests for `lib/paths.mjs`: every platform-aware helper is exercised with
 * explicit win32 and POSIX arguments so one Windows run covers both worlds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LocationError,
  canonicalPath,
  displayPath,
  isInside,
  parseLocation,
  pathKey,
  pathToUri,
  toAbsolutePath,
  uriToPath,
} from '../lib/paths.mjs';

function upperDrive(value) {
  if (process.platform !== 'win32') return value;
  return value.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
}

function assertBadLocation(spec, part, options) {
  assert.throws(
    () => parseLocation(spec, options),
    (error) =>
      error instanceof LocationError &&
      error.code === 'BAD_LOCATION' &&
      error.message.includes(part),
  );
}

test('toAbsolutePath resolves a relative win32 path against the supplied cwd', () => {
  assert.equal(
    toAbsolutePath(String.raw`src\a.ts`, { cwd: String.raw`C:\work`, platform: 'win32' }),
    String.raw`C:\work\src\a.ts`,
  );
  assert.equal(
    toAbsolutePath('src/a.ts', { cwd: String.raw`C:\work`, platform: 'win32' }),
    String.raw`C:\work\src\a.ts`,
  );
  assert.equal(
    toAbsolutePath('C:/work/src/a.ts', { platform: 'win32' }),
    String.raw`C:\work\src\a.ts`,
  );
});

test('toAbsolutePath resolves a relative POSIX path against the supplied cwd', () => {
  assert.equal(toAbsolutePath('src/a.ts', { cwd: '/work', platform: 'posix' }), '/work/src/a.ts');
  assert.equal(toAbsolutePath('../a.ts', { cwd: '/work/src', platform: 'posix' }), '/work/a.ts');
  assert.equal(toAbsolutePath('.', { cwd: '/work', platform: 'posix' }), '/work');
});

test('toAbsolutePath converts MSYS drive paths on win32', () => {
  assert.equal(
    toAbsolutePath('/d/project/a.ts', { platform: 'win32' }),
    String.raw`D:\project\a.ts`,
  );
  assert.equal(toAbsolutePath('/c', { platform: 'win32' }), 'C:\\');
  assert.equal(toAbsolutePath('/e/', { platform: 'win32' }), 'E:\\');
  assert.equal(
    toAbsolutePath('/d/with space/é.ts', { platform: 'win32' }),
    String.raw`D:\with space\é.ts`,
  );
});

test('toAbsolutePath leaves MSYS-looking paths alone on POSIX', () => {
  assert.equal(toAbsolutePath('/d/project/a.ts', { platform: 'posix' }), '/d/project/a.ts');
  assert.equal(toAbsolutePath('/c/Users/x', { platform: 'posix' }), '/c/Users/x');
});

test('toAbsolutePath keeps UNC paths on win32', () => {
  assert.equal(
    toAbsolutePath('//server/share/x.ts', { platform: 'win32' }),
    String.raw`\\server\share\x.ts`,
  );
  assert.equal(
    toAbsolutePath(String.raw`\\server\share\x.ts`, { platform: 'win32' }),
    String.raw`\\server\share\x.ts`,
  );
});

test('toAbsolutePath removes trailing separators except at a root', () => {
  assert.equal(toAbsolutePath('C:\\work\\src\\', { platform: 'win32' }), String.raw`C:\work\src`);
  assert.equal(toAbsolutePath('C:\\', { platform: 'win32' }), 'C:\\');
  assert.equal(toAbsolutePath('/work/src/', { platform: 'posix' }), '/work/src');
  assert.equal(toAbsolutePath('/', { platform: 'posix' }), '/');
});

test('toAbsolutePath accepts file URIs on both platforms', () => {
  assert.equal(
    toAbsolutePath('file:///d%3A/work/a%20b.ts', { platform: 'win32' }),
    String.raw`D:\work\a b.ts`,
  );
  assert.equal(toAbsolutePath('file:///home/a%20b.ts', { platform: 'posix' }), '/home/a b.ts');
});

test('canonicalPath resolves a real temp directory and appends a missing child', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sub = path.join(root, 'sub');
  const file = path.join(sub, 'a.ts');
  fs.mkdirSync(sub);
  fs.writeFileSync(file, 'const a = 1;\n');

  assert.equal(canonicalPath(sub), upperDrive(fs.realpathSync.native(sub)));
  assert.equal(canonicalPath(file), upperDrive(fs.realpathSync.native(file)));

  const realRoot = fs.realpathSync.native(root);
  const missing = path.join(root, 'missing', 'file.ts');
  assert.equal(canonicalPath(missing), upperDrive(path.join(realRoot, 'missing', 'file.ts')));
});

test('pathKey normalizes, lowercases, and uses backslashes on win32', () => {
  assert.equal(pathKey('C:/Work/Src/A.TS', { platform: 'win32' }), String.raw`c:\work\src\a.ts`);
  assert.equal(pathKey('C:\\Work\\Src\\', { platform: 'win32' }), String.raw`c:\work\src`);
  assert.equal(pathKey('C:\\', { platform: 'win32' }), 'c:\\');
  assert.equal(
    pathKey(String.raw`\\Server\Share\A.TS`, { platform: 'win32' }),
    String.raw`\\server\share\a.ts`,
  );
});

test('pathKey normalizes while preserving case on POSIX', () => {
  assert.equal(pathKey('/Work//Src/', { platform: 'posix' }), '/Work/Src');
  assert.equal(pathKey('/', { platform: 'posix' }), '/');
});

test('pathToUri encodes a win32 drive path with spaces, #, %, and non-ASCII', () => {
  assert.equal(
    pathToUri(String.raw`D:\x\a b#c%é.ts`, { platform: 'win32' }),
    'file:///D:/x/a%20b%23c%25%C3%A9.ts',
  );
  assert.equal(pathToUri(String.raw`c:\x\a.ts`, { platform: 'win32' }), 'file:///C:/x/a.ts');
  assert.equal(pathToUri('D:\\', { platform: 'win32' }), 'file:///D:/');
});

test('pathToUri encodes a POSIX path with spaces, #, %, and non-ASCII', () => {
  assert.equal(
    pathToUri('/home/a b#c%é.ts', { platform: 'posix' }),
    'file:///home/a%20b%23c%25%C3%A9.ts',
  );
  assert.equal(pathToUri('/', { platform: 'posix' }), 'file:///');
});

test('pathToUri turns win32 UNC paths into authority-based URIs', () => {
  assert.equal(
    pathToUri(String.raw`\\server\share\x y.ts`, { platform: 'win32' }),
    'file://server/share/x%20y.ts',
  );
});

test('pathToUri and uriToPath round-trip win32 paths with special characters', () => {
  const paths = [
    String.raw`D:\x\a b.ts`,
    String.raw`D:\x\a#b.ts`,
    String.raw`D:\x\a%b.ts`,
    String.raw`D:\x\日本語.ts`,
    String.raw`D:\x\a b#c%é.ts`,
  ];
  for (const before of paths) {
    const after = uriToPath(pathToUri(before, { platform: 'win32' }), { platform: 'win32' });
    assert.equal(after, before);
  }
});

test('pathToUri and uriToPath round-trip POSIX paths with special characters', () => {
  const paths = ['/home/x/a b.ts', '/home/x/a#b.ts', '/home/x/a%b.ts', '/home/x/日本語.ts'];
  for (const before of paths) {
    const after = uriToPath(pathToUri(before, { platform: 'posix' }), { platform: 'posix' });
    assert.equal(after, before);
  }
});

test('uriToPath decodes a lowercase drive letter and an escaped colon on win32', () => {
  assert.equal(uriToPath('file:///d%3A/x/a.ts', { platform: 'win32' }), String.raw`D:\x\a.ts`);
  assert.equal(uriToPath('file:///D:/x/a%20b.ts', { platform: 'win32' }), String.raw`D:\x\a b.ts`);
  assert.equal(uriToPath('file:///c%3A', { platform: 'win32' }), 'C:\\');
});

test('uriToPath builds a win32 UNC path from the URI authority', () => {
  assert.equal(
    uriToPath('file://server/share/x%20y.ts', { platform: 'win32' }),
    String.raw`\\server\share\x y.ts`,
  );
  assert.equal(uriToPath('file://localhost/c%3A/x', { platform: 'win32' }), String.raw`C:\x`);
});

test('uriToPath decodes percent escapes but keeps POSIX path shape on POSIX', () => {
  assert.equal(uriToPath('file:///home/a%3Ab.ts', { platform: 'posix' }), '/home/a:b.ts');
  assert.equal(uriToPath('file:///d%3A/x', { platform: 'posix' }), '/d:/x');
  assert.equal(uriToPath('file:///home/a%20b.ts', { platform: 'posix' }), '/home/a b.ts');
});

test('uriToPath returns null for non-file schemes', () => {
  assert.equal(uriToPath('https://example.com/a.ts'), null);
  assert.equal(uriToPath('untitled:Untitled-1'), null);
  assert.equal(uriToPath('mailto:dev@example.com', { platform: 'posix' }), null);
});

test('isInside is segment-aware and case-insensitive on win32', () => {
  assert.equal(
    isInside(String.raw`C:\Work\Src\a.ts`, String.raw`c:\work`, { platform: 'win32' }),
    true,
  );
  assert.equal(
    isInside(String.raw`C:\work\src2\a.ts`, String.raw`C:\work\src`, { platform: 'win32' }),
    false,
  );
  assert.equal(
    isInside(String.raw`C:\work\src\a.ts`, String.raw`C:\work\src`, { platform: 'win32' }),
    true,
  );
  assert.equal(isInside(String.raw`C:\work`, 'C:\\', { platform: 'win32' }), true);
  assert.equal(
    isInside(String.raw`D:\work\a.ts`, String.raw`C:\work`, { platform: 'win32' }),
    false,
  );
});

test('isInside respects segment boundaries on POSIX and handles the root', () => {
  assert.equal(isInside('/a/b/c', '/a/b', { platform: 'posix' }), true);
  assert.equal(isInside('/a/bc', '/a/b', { platform: 'posix' }), false);
  assert.equal(isInside('/a/b', '/a/b', { platform: 'posix' }), true);
  assert.equal(isInside('/a/b/', '/a/b', { platform: 'posix' }), true);
  assert.equal(isInside('/a', '/', { platform: 'posix' }), true);
  assert.equal(isInside('/', '/', { platform: 'posix' }), true);
});

test('isInside handles UNC shares as segment boundaries', () => {
  assert.equal(
    isInside(String.raw`\\server\share\a.ts`, String.raw`\\server\share`, { platform: 'win32' }),
    true,
  );
  assert.equal(
    isInside(String.raw`\\server\share2\a.ts`, String.raw`\\server\share`, {
      platform: 'win32',
    }),
    false,
  );
});

test('displayPath shows cwd-relative paths with slashes and keeps outsiders absolute', () => {
  assert.equal(
    displayPath(String.raw`C:\work\src\a.ts`, String.raw`C:\work`, { platform: 'win32' }),
    'src/a.ts',
  );
  assert.equal(displayPath(String.raw`C:\work`, 'C:\\work\\', { platform: 'win32' }), '.');
  assert.equal(
    displayPath(String.raw`D:\other\a.ts`, String.raw`C:\work`, { platform: 'win32' }),
    String.raw`D:\other\a.ts`,
  );
});

test('displayPath handles POSIX paths and the root cwd', () => {
  assert.equal(displayPath('/work/src/a.ts', '/work', { platform: 'posix' }), 'src/a.ts');
  assert.equal(displayPath('/work', '/work', { platform: 'posix' }), '.');
  assert.equal(displayPath('/other/a.ts', '/work', { platform: 'posix' }), '/other/a.ts');
  assert.equal(displayPath('/work/a.ts', '/', { platform: 'posix' }), 'work/a.ts');
});

test('parseLocation accepts file, file:line, and file:line:column forms', () => {
  assert.deepEqual(parseLocation('src/a.ts'), {
    file: 'src/a.ts',
    line: undefined,
    column: undefined,
  });
  assert.deepEqual(parseLocation('src/a.ts:12'), {
    file: 'src/a.ts',
    line: 12,
    column: undefined,
  });
  assert.deepEqual(parseLocation('src/a.ts:12:9'), {
    file: 'src/a.ts',
    line: 12,
    column: 9,
  });
  assert.deepEqual(parseLocation('/tmp/a:b/c.ts:2:3'), {
    file: '/tmp/a:b/c.ts',
    line: 2,
    column: 3,
  });
});

test('parseLocation does not mistake win32 drive prefixes for separators', () => {
  assert.deepEqual(parseLocation(String.raw`C:\a.ts:3:4`, { platform: 'win32' }), {
    file: String.raw`C:\a.ts`,
    line: 3,
    column: 4,
  });
  assert.deepEqual(parseLocation('C:/a.ts:3', { platform: 'win32' }), {
    file: 'C:/a.ts',
    line: 3,
    column: undefined,
  });
  assert.deepEqual(parseLocation('c:a.ts', { platform: 'win32' }), {
    file: 'c:a.ts',
    line: undefined,
    column: undefined,
  });
  assert.deepEqual(parseLocation('c:a.ts:3', { platform: 'win32' }), {
    file: 'c:a.ts',
    line: 3,
    column: undefined,
  });
});

test('parseLocation applies the drive-prefix rule on POSIX too', () => {
  assert.deepEqual(parseLocation(String.raw`C:\a.ts:3:4`, { platform: 'posix' }), {
    file: String.raw`C:\a.ts`,
    line: 3,
    column: 4,
  });
  assert.deepEqual(parseLocation('c:a.ts', { platform: 'posix' }), {
    file: 'c:a.ts',
    line: undefined,
    column: undefined,
  });
});

test('parseLocation rejects zero, negative, and non-integer lines and columns', () => {
  assertBadLocation('a.ts:0', 'line');
  assertBadLocation('a.ts:-1', 'line');
  assertBadLocation('a.ts:1.5', 'line');
  assertBadLocation('a.ts:0:4', 'line');
  assertBadLocation('a.ts:9007199254740992', 'line');
  assertBadLocation('a.ts:3:0', 'column');
  assertBadLocation('a.ts:3:-2', 'column');
  assertBadLocation('a.ts:3:1.2', 'column');
  assertBadLocation('a.ts:1.5:2', 'line');
});
