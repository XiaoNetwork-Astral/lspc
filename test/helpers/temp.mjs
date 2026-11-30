/**
 * Temporary directories and file writes for tests that build small trees under
 * the OS temp directory. Each directory is removed when its test finishes.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Creates a temporary directory whose name starts with `prefix`, removed in `t.after`. */
export function temporaryDirectory(t, prefix = 'lspc-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Writes `text` to `file`, creating its parent directories first. */
export function writeFile(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
