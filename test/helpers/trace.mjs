/**
 * Reads the JSONL trace that `fake-lsp-server.mjs` appends to. The LSP client,
 * manager, operations, and fake-server tests all read it through here.
 */

import fs from 'node:fs';

/**
 * Returns the trace events written so far. A missing file has no events, and a
 * final line that is still being appended is skipped until it is complete;
 * any other line that does not parse is an error.
 */
export function readTrace(tracePath) {
  let text;
  try {
    text = fs.readFileSync(tracePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const lines = text.split('\n');
  // Text after the last newline may still be mid-append, so it waits for a
  // later read; every complete line must parse.
  const pending = lines.pop();
  const events = lines.filter((line) => line !== '').map((line) => JSON.parse(line));
  if (pending !== '') {
    try {
      events.push(JSON.parse(pending));
    } catch {
      // Not complete yet.
    }
  }
  return events;
}
