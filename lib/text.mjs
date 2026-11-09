/**
 * Text and position utilities. This module owns BOM handling, line splitting,
 * conversions between 1-based code-point columns and 0-based UTF-16 offsets,
 * identifier search, end-of-text positions, and short output excerpts.
 */

/** Removes a leading UTF-8 BOM and reports whether one was present. */
export function stripBom(text) {
  if (text.charCodeAt(0) === 0xfeff) return { text: text.slice(1), hadBom: true };
  return { text, hadBom: false };
}

/**
 * Splits text into line contents without terminators. A trailing terminator
 * produces a final empty line, matching LSP's line numbering.
 */
export function splitLines(text) {
  return text.split(/\r\n|\r|\n/);
}

/** Returns the 0-based line's content, or undefined when it is out of range. */
export function lineText(text, line0) {
  return splitLines(text)[line0];
}

/**
 * Converts a 1-based code-point column to a 0-based UTF-16 offset. Columns
 * past the end clamp to the line's UTF-16 length.
 */
export function columnToUtf16(lineText, column1) {
  if (!Number.isInteger(column1) || column1 < 1) {
    throw new RangeError(`column must be a positive integer, got ${column1}`);
  }

  let offset = 0;
  for (let column = 1; column < column1; column += 1) {
    if (offset >= lineText.length) break;
    offset += lineText.codePointAt(offset) > 0xffff ? 2 : 1;
  }
  return offset;
}

/**
 * Converts a 0-based UTF-16 offset to a 1-based code-point column. An offset
 * inside a surrogate pair rounds down to the pair's start, and offsets past
 * the end count each extra UTF-16 unit as one further column.
 */
export function utf16ToColumn(lineText, character0) {
  if (!Number.isInteger(character0) || character0 < 0) {
    throw new RangeError(`character must be a non-negative integer, got ${character0}`);
  }

  let offset = 0;
  let column = 1;
  while (offset < lineText.length && offset < character0) {
    const width = lineText.codePointAt(offset) > 0xffff ? 2 : 1;
    // An offset between a surrogate pair's halves names the pair's start.
    if (character0 < offset + width) return column;
    offset += width;
    column += 1;
  }
  if (character0 > offset) column += character0 - offset;
  return column;
}

const IDENTIFIER_CHAR = '[\\p{L}\\p{N}_$]';

/**
 * Returns the 0-based UTF-16 offset of the occurrence-th whole-identifier
 * match of `name`, or -1. Matches must not touch identifier characters.
 */
export function findIdentifier(lineText, name, occurrence = 1) {
  if (name === '' || !Number.isInteger(occurrence) || occurrence < 1) return -1;

  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<!${IDENTIFIER_CHAR})${literal}(?!${IDENTIFIER_CHAR})`, 'gu');
  let seen = 0;
  for (const match of lineText.matchAll(pattern)) {
    seen += 1;
    if (seen === occurrence) return match.index;
  }
  return -1;
}

/** Returns the LSP 0-based position just past the last character. */
export function endPosition(text) {
  const lines = splitLines(text);
  const line = lines.length - 1;
  return { line, character: lines[line].length };
}

/**
 * Trims an output excerpt, turns tabs into single spaces, and caps it at
 * `max` code points, including the trailing ellipsis when it is cut.
 */
export function excerpt(lineText, max = 160) {
  const trimmed = lineText.trim().replace(/\t/g, ' ');
  const characters = Array.from(trimmed);
  if (characters.length <= max) return trimmed;
  if (max <= 0) return '';
  return `${characters.slice(0, max - 1).join('')}…`;
}
