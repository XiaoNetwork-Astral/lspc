/**
 * Shared error type and exit-code mapping for LSPC.
 *
 * Every failure that reaches the agent carries a stable `code` so the CLI can
 * pick an exit code and the agent can react to the kind of failure without
 * parsing prose. Modules throw `LspcError` for expected failures; anything else
 * is treated as an internal error.
 */

export const ExitCodes = Object.freeze({
  OK: 0,
  USAGE: 1,
  NO_SERVER: 2,
  SERVER: 3,
  DAEMON: 4,
});

// A code missing from this table maps to SERVER: an unexpected code most
// likely came from a misbehaving server or process rather than from the agent.
const EXIT_BY_CODE = {
  USAGE: ExitCodes.USAGE,
  CONFIG_ERROR: ExitCodes.USAGE,
  BAD_LOCATION: ExitCodes.USAGE,
  FILE_NOT_FOUND: ExitCodes.USAGE,
  FILE_TOO_LARGE: ExitCodes.USAGE,
  SYMBOL_NOT_FOUND: ExitCodes.USAGE,
  AMBIGUOUS_SYMBOL: ExitCodes.USAGE,
  NO_SERVER: ExitCodes.NO_SERVER,
  NOT_INSTALLED: ExitCodes.NO_SERVER,
  UNSUPPORTED: ExitCodes.NO_SERVER,
  START_FAILED: ExitCodes.SERVER,
  BROKEN: ExitCodes.SERVER,
  SERVER_EXITED: ExitCodes.SERVER,
  REQUEST_TIMEOUT: ExitCodes.SERVER,
  SERVER_ERROR: ExitCodes.SERVER,
  DAEMON_ERROR: ExitCodes.DAEMON,
};

export class LspcError extends Error {
  /**
   * @param {string} code stable machine-readable code, e.g. 'NOT_INSTALLED'
   * @param {string} message one-line human-readable summary
   * @param {{ details?: string[], data?: object, cause?: unknown }} [extra]
   *   details: extra lines shown under the error (install hint, stderr tail, log path)
   *   data: structured fields a caller can read without parsing the message
   */
  constructor(code, message, { details = [], data, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LspcError';
    this.code = code;
    this.details = details;
    if (data !== undefined) this.data = data;
  }
}

export function exitCodeFor(code) {
  return EXIT_BY_CODE[code] ?? ExitCodes.SERVER;
}

/** The code an error reports: an LspcError keeps its code, anything else is INTERNAL. */
export function codeOf(error) {
  return error instanceof LspcError ? error.code : 'INTERNAL';
}
