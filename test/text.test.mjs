/**
 * Tests for `lib/text.mjs`: BOM stripping, line splitting, code-point versus
 * UTF-16 position conversions, identifier search, end positions, and excerpts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  columnToUtf16,
  endPosition,
  excerpt,
  findIdentifier,
  lineText,
  splitLines,
  stripBom,
  utf16ToColumn,
} from '../lib/text.mjs';

test('stripBom removes only a leading BOM and reports whether it was present', () => {
  assert.deepEqual(stripBom('\uFEFFconst a = 1;'), { text: 'const a = 1;', hadBom: true });
  assert.deepEqual(stripBom('const a = 1;'), { text: 'const a = 1;', hadBom: false });
  assert.deepEqual(stripBom('\uFEFF'), { text: '', hadBom: true });
  assert.deepEqual(stripBom('a\uFEFF'), { text: 'a\uFEFF', hadBom: false });
});

test('splitLines splits CRLF, CR, and LF and keeps a trailing empty line', () => {
  assert.deepEqual(splitLines('one\ntwo\n'), ['one', 'two', '']);
  assert.deepEqual(splitLines('one\r\ntwo\rthree\nfour'), ['one', 'two', 'three', 'four']);
  assert.deepEqual(splitLines('one\r\n'), ['one', '']);
  assert.deepEqual(splitLines('a\r\r\nb'), ['a', '', 'b']);
  assert.deepEqual(splitLines(''), ['']);
  assert.deepEqual(splitLines('\n'), ['', '']);
});

test('lineText returns 0-based line content and undefined when out of range', () => {
  const text = 'alpha\r\nbeta\ngamma\r';
  assert.equal(lineText(text, 0), 'alpha');
  assert.equal(lineText(text, 1), 'beta');
  assert.equal(lineText(text, 2), 'gamma');
  assert.equal(lineText(text, 3), '');
  assert.equal(lineText(text, 4), undefined);
  assert.equal(lineText(text, -1), undefined);
});

test('columnToUtf16 maps ASCII code-point columns and clamps past the end', () => {
  assert.equal(columnToUtf16('abc', 1), 0);
  assert.equal(columnToUtf16('abc', 2), 1);
  assert.equal(columnToUtf16('abc', 4), 3);
  assert.equal(columnToUtf16('abc', 99), 3);
  assert.equal(columnToUtf16('', 1), 0);
  assert.equal(columnToUtf16('', 5), 0);
});

test('columnToUtf16 handles emoji surrogate pairs and CJK characters', () => {
  assert.equal(columnToUtf16('a😀b', 2), 1);
  assert.equal(columnToUtf16('a😀b', 3), 3);
  assert.equal(columnToUtf16('a😀b', 4), 4);
  assert.equal(columnToUtf16('😀', 2), 2);
  assert.equal(columnToUtf16('中文x', 2), 1);
  assert.equal(columnToUtf16('中文x', 3), 2);
  assert.equal(columnToUtf16('中文x', 4), 3);
});

test('columnToUtf16 rejects columns below one or non-integers', () => {
  assert.throws(() => columnToUtf16('abc', 0), RangeError);
  assert.throws(() => columnToUtf16('abc', -1), RangeError);
  assert.throws(() => columnToUtf16('abc', 1.5), RangeError);
});

test('utf16ToColumn maps offsets to code-point columns on ASCII lines', () => {
  assert.equal(utf16ToColumn('abc', 0), 1);
  assert.equal(utf16ToColumn('abc', 1), 2);
  assert.equal(utf16ToColumn('abc', 3), 4);
  assert.equal(utf16ToColumn('abc', 4), 5);
  assert.equal(utf16ToColumn('abc', 5), 6);
});

test('utf16ToColumn rounds surrogate-pair offsets down and counts past the end', () => {
  assert.equal(utf16ToColumn('a😀b', 0), 1);
  assert.equal(utf16ToColumn('a😀b', 1), 2);
  assert.equal(utf16ToColumn('a😀b', 2), 2);
  assert.equal(utf16ToColumn('a😀b', 3), 3);
  assert.equal(utf16ToColumn('a😀b', 4), 4);
  assert.equal(utf16ToColumn('a😀b', 5), 5);
  assert.equal(utf16ToColumn('😀', 1), 1);
  assert.equal(utf16ToColumn('😀', 3), 3);
});

test('utf16ToColumn handles CJK characters and empty lines', () => {
  assert.equal(utf16ToColumn('中文x', 0), 1);
  assert.equal(utf16ToColumn('中文x', 1), 2);
  assert.equal(utf16ToColumn('中文x', 3), 4);
  assert.equal(utf16ToColumn('', 0), 1);
  assert.equal(utf16ToColumn('', 2), 3);
});

test('utf16ToColumn rejects negative offsets or non-integers', () => {
  assert.throws(() => utf16ToColumn('abc', -1), RangeError);
  assert.throws(() => utf16ToColumn('abc', 1.5), RangeError);
});

test('findIdentifier requires whole-identifier boundaries', () => {
  assert.equal(findIdentifier('const foo = foo;', 'foo'), 6);
  assert.equal(findIdentifier('foo.bar', 'foo'), 0);
  assert.equal(findIdentifier('(foo)', 'foo'), 1);
  assert.equal(findIdentifier('foobar', 'foo'), -1);
  assert.equal(findIdentifier('$foo', 'foo'), -1);
  assert.equal(findIdentifier('foo$bar', 'foo'), -1);
  assert.equal(findIdentifier('_foo', 'foo'), -1);
  assert.equal(findIdentifier('变量foo', 'foo'), -1);
});

test('findIdentifier counts occurrences and supports Unicode names', () => {
  assert.equal(findIdentifier('foo foo foo', 'foo', 2), 4);
  assert.equal(findIdentifier('foo foo foo', 'foo', 3), 8);
  assert.equal(findIdentifier('foo foo foo', 'foo', 4), -1);
  assert.equal(findIdentifier('const foo = foo;', 'foo', 2), 12);
  assert.equal(findIdentifier('αβγ αβγ', 'αβγ', 2), 4);
  assert.equal(findIdentifier('😀foo', 'foo'), 2);
  assert.equal(findIdentifier('foo', 'foo', 0), -1);
  assert.equal(findIdentifier('foo', '', 1), -1);
});

test('findIdentifier treats regex metacharacters in the name literally', () => {
  assert.equal(findIdentifier('a+b a+b', 'a+b', 2), 4);
  assert.equal(findIdentifier('a.b axb', 'a.b'), 0);
  assert.equal(findIdentifier('a.b axb', 'a.b', 2), -1);
});

test('endPosition returns the position just past the last UTF-16 character', () => {
  assert.deepEqual(endPosition(''), { line: 0, character: 0 });
  assert.deepEqual(endPosition('abc'), { line: 0, character: 3 });
  assert.deepEqual(endPosition('a\nb'), { line: 1, character: 1 });
  assert.deepEqual(endPosition('a\r\n'), { line: 1, character: 0 });
  assert.deepEqual(endPosition('a\rb\r'), { line: 2, character: 0 });
  assert.deepEqual(endPosition('😀\n中'), { line: 1, character: 1 });
});

test('excerpt trims whitespace and replaces tabs with single spaces', () => {
  assert.equal(excerpt('  const x = 1;  '), 'const x = 1;');
  assert.equal(excerpt('\tfoo\t\tbar\t'), 'foo  bar');
});

test('excerpt truncates by code points and includes the ellipsis in the limit', () => {
  assert.equal(excerpt('abcdefghij', 5), 'abcd…');
  assert.equal(excerpt('abcde', 5), 'abcde');
  assert.equal(excerpt('abc', 1), '…');
  assert.equal(excerpt('abc', 0), '');
  assert.equal(excerpt('😀😀😀😀😀', 3), '😀😀…');
  assert.equal(Array.from(excerpt('😀'.repeat(10), 5)).length, 5);
  assert.equal(Array.from(excerpt('a'.repeat(200))).length, 160);
  assert.ok(excerpt('a'.repeat(200)).endsWith('…'));
});
