/**
 * Builds child-process environments with a changed PATH. Windows keeps the
 * variable under whatever case the parent used (often `Path`), and a copied
 * environment is a plain object, so writing `PATH` beside an existing `Path`
 * would leave two entries and an unpredictable winner. These helpers always
 * write the name the environment already uses.
 */

import path from 'node:path';

function pathKeyOf(env) {
  return Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
}

/** A copy of `env` whose PATH is exactly `value`. */
export function withPath(env, value) {
  return { ...env, [pathKeyOf(env)]: value };
}

/** A copy of `env` that searches `directory` before its current PATH. */
export function withPathFirst(env, directory) {
  const key = pathKeyOf(env);
  return { ...env, [key]: `${directory}${path.delimiter}${env[key] ?? ''}` };
}
