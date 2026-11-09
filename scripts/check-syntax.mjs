// Runs `node --check` on every .mjs file the package ships or tests, so a
// syntax error fails `npm run check` without listing files by hand.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['bin', 'lib', 'scripts', 'test'];

function collect(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'fixtures') collect(full, out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const files = dirs.flatMap((dir) => collect(path.join(root, dir), [])).sort();
let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed++;
    process.stderr.write(`${path.relative(root, file)}\n${result.stderr}\n`);
  }
}
process.stdout.write(`checked ${files.length} files, ${failed} failed\n`);
process.exitCode = failed ? 1 : 0;
