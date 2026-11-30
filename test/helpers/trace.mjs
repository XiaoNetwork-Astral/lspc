/**
 * Reads the JSONL trace that `fake-lsp-server.mjs` appends to. The LSP client,
 * manager, operations, and fake-server tests all read it through here.
 */

import fs from 'node:fs';

/**
 * Returns the trace events written so far. A missing file has no events, and a
 * line that is still being appended does not parse yet; a later read sees it
 * complete.
 */
export function readTrace(tracePath) {
  let text;
  try {
    text = fs.readFileSync(tracePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // The last line can be mid-append; the next read sees it complete.
    }
  }
  return events;
}
