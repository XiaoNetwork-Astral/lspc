/**
 * Command line surface for lspc.
 *
 * This module owns the declarative command table, argv parsing (commands,
 * aliases, positionals, options, and integer/severity validation), and the
 * help text. It never reads process.argv, touches the filesystem, or writes
 * output, so the entry point and tests can drive it directly.
 */

import { LspcError } from './errors.mjs';

const SEVERITIES = Object.freeze(['error', 'warning', 'info', 'hint']);

const SYMBOL_OPTION = Object.freeze({
  long: '--symbol',
  short: '-s',
  value: 'NAME',
  description:
    'Find NAME as a whole identifier on the given line; with no line, among the file declarations, then its first use',
});

const OCCURRENCE_OPTION = Object.freeze({
  long: '--occurrence',
  short: '-k',
  value: 'K',
  description: 'Which occurrence of --symbol to use (default: 1)',
});

const GLOBAL_OPTIONS = Object.freeze([
  Object.freeze({
    long: '--cwd',
    short: '-C',
    value: 'DIR',
    description: 'Directory that relative paths resolve against (default: current directory)',
  }),
  Object.freeze({
    long: '--project',
    short: '-p',
    value: 'DIR',
    description: 'Project directory for configuration and root detection',
  }),
  Object.freeze({
    long: '--limit',
    short: '-n',
    value: 'N',
    description: 'Maximum number of result items (default: 50)',
  }),
  Object.freeze({
    long: '--timeout',
    short: '-t',
    value: 'MS',
    description: 'Request timeout in milliseconds',
  }),
]);

const HELP_OPTION = Object.freeze({
  long: '--help',
  short: '-h',
  description: 'Print help',
});

const VERSION_OPTION = Object.freeze({
  long: '--version',
  short: '-v',
  description: 'Print version',
});

const LOCATION_DESCRIPTION =
  'Location: path:LINE:COL, path:LINE --symbol NAME, or path --symbol NAME';

function positionCommand(name, aliases, summary) {
  return {
    name,
    aliases,
    summary,
    usage: `lspc ${name} <loc> [OPTIONS]`,
    positionals: [{ name: 'loc', description: LOCATION_DESCRIPTION, required: true }],
    options: [SYMBOL_OPTION, OCCURRENCE_OPTION],
  };
}

/** The public command table. */
export const COMMANDS = Object.freeze([
  positionCommand('definition', ['def'], 'Where a symbol is defined'),
  positionCommand('type-definition', ['typedef'], 'Where the type of a symbol is defined'),
  positionCommand('implementation', ['impl'], 'Implementations of an interface or abstract member'),
  {
    ...positionCommand('references', ['refs'], 'Every reference to a symbol, grouped by file'),
    options: [
      SYMBOL_OPTION,
      OCCURRENCE_OPTION,
      {
        long: '--exclude-declaration',
        short: '-x',
        description: 'Omit the declaration from the references',
      },
    ],
  },
  positionCommand('hover', [], 'Type signature and documentation for a symbol'),
  {
    ...positionCommand('calls', [], 'Callers or callees of a function'),
    options: [
      SYMBOL_OPTION,
      OCCURRENCE_OPTION,
      { long: '--incoming', short: '-i', description: 'Show callers (default)' },
      { long: '--outgoing', short: '-o', description: 'Show callees' },
      { long: '--both', short: '-b', description: 'Show callers and callees' },
    ],
  },
  {
    name: 'symbols',
    aliases: [],
    summary: 'Declarations in one file, as a tree',
    usage: 'lspc symbols <file> [OPTIONS]',
    positionals: [{ name: 'file', description: 'File to list symbols for', required: true }],
    options: [
      {
        long: '--depth',
        short: '-d',
        value: 'N',
        description: 'Limit the nesting levels shown',
      },
    ],
  },
  {
    name: 'workspace-symbols',
    aliases: ['wsym'],
    summary: 'Search declarations across the project',
    usage: 'lspc workspace-symbols <query> [OPTIONS]',
    positionals: [
      { name: 'query', description: 'Symbol query; pass "" to list everything', required: true },
    ],
    options: [
      {
        long: '--file',
        short: '-f',
        value: 'F',
        description: 'Any file of the language to search; starts its server when needed',
      },
      {
        long: '--language',
        short: '-l',
        value: 'ID',
        description: 'Only query servers whose id or group matches ID',
      },
    ],
  },
  {
    name: 'diagnostics',
    aliases: ['diag'],
    summary: 'Errors and warnings for one or more files',
    usage: 'lspc diagnostics <file...> [OPTIONS]',
    positionals: [
      {
        name: 'file',
        description: 'File to check; repeat for several',
        required: true,
        variadic: true,
      },
    ],
    options: [
      {
        long: '--severity',
        short: '-s',
        value: 'LEVEL',
        description:
          'Minimum severity: error, warning, info, or hint (a prefix such as w also works; default: hint)',
      },
    ],
  },
  {
    name: 'servers',
    aliases: [],
    summary: 'Which servers exist, are installed, apply, and are running',
    usage: 'lspc servers [--file F]',
    positionals: [],
    options: [
      {
        long: '--file',
        short: '-f',
        value: 'F',
        description: 'Only show the servers that apply to this file',
      },
    ],
  },
  {
    name: 'restart',
    aliases: [],
    summary: 'Restart one server or every server',
    usage: 'lspc restart [serverId]',
    positionals: [{ name: 'serverId', description: 'Server id to restart', required: false }],
    options: [],
  },
  {
    name: 'stop',
    aliases: [],
    summary: 'Stop the background daemon and its language servers',
    usage: 'lspc stop',
    positionals: [],
    options: [],
  },
  {
    name: 'trust',
    aliases: [],
    summary: 'Trust or revoke the project .lspc.json',
    usage: 'lspc trust [--revoke]',
    positionals: [],
    options: [{ long: '--revoke', description: 'Remove the trust record instead of adding it' }],
  },
  {
    name: 'update',
    aliases: [],
    summary: 'Update the installed checkout to the latest stable release',
    usage: 'lspc update [--check]',
    positionals: [],
    options: [{ long: '--check', description: 'Only report whether a newer release is available' }],
  },
  {
    name: 'daemon',
    aliases: [],
    summary: 'Run the daemon in the foreground until it is idle or stopped',
    description:
      "For hosts that end background processes after each command. Start it once as the host's own long-lived background command, and later lspc calls reuse it instead of starting every language server again. LSPC_IDLE_TIMEOUT sets how many seconds the daemon and its language servers stay up without requests (default 1800; 0 keeps them until lspc stop).",
    usage: 'lspc daemon',
    positionals: [],
    options: [],
  },
  {
    name: 'help',
    aliases: [],
    summary: 'Print help for a command',
    usage: 'lspc help [command]',
    positionals: [{ name: 'command', description: 'Command to describe', required: false }],
    options: [],
  },
]);

const COMMANDS_BY_NAME = new Map();
for (const command of COMMANDS) {
  COMMANDS_BY_NAME.set(command.name, command);
  for (const alias of command.aliases ?? []) COMMANDS_BY_NAME.set(alias, command);
}

const OPTIONS_BY_COMMAND = new Map(
  COMMANDS.map((command) => {
    const map = new Map();
    for (const option of [...command.options, ...GLOBAL_OPTIONS, HELP_OPTION, VERSION_OPTION]) {
      map.set(option.long, option);
      if (option.short) map.set(option.short, option);
    }
    return [command.name, map];
  }),
);

const INTEGER_OPTIONS = new Map([
  ['--limit', { min: 0, description: 'a non-negative integer' }],
  ['--timeout', { min: 0, description: 'a non-negative integer' }],
  ['--occurrence', { min: 1, description: 'a positive integer' }],
  ['--depth', { min: 1, description: 'a positive integer' }],
]);

function usage(message) {
  return new LspcError('USAGE', message);
}

function optionKey(option) {
  return option.long.slice(2).replace(/-([a-z])/g, (_, character) => character.toUpperCase());
}

function positionalsFor(command) {
  let minimum = 0;
  let maximum = 0;
  for (const positional of command.positionals) {
    if (positional.variadic) {
      if (positional.required) minimum += 1;
      maximum = Infinity;
    } else {
      maximum += 1;
      if (positional.required) minimum += 1;
    }
  }
  return { minimum, maximum };
}

function positionalSyntax(positional) {
  const name = positional.variadic ? `${positional.name}...` : positional.name;
  return positional.required ? `<${name}>` : `[${name}]`;
}

function editDistance(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}

function unknownCommand(name) {
  let best = null;
  for (const command of COMMANDS) {
    for (const candidate of [command.name, ...(command.aliases ?? [])]) {
      const distance = editDistance(name, candidate);
      if (distance <= 2 && (best === null || distance < best.distance)) {
        best = { command, distance };
      }
    }
  }
  const hint = best === null ? '' : `; did you mean "${best.command.name}"?`;
  return usage(`unknown command "${name}"${hint}`);
}

function unknownOption(command, token) {
  return usage(`unknown option "${token}" for command "${command.name}"`);
}

function missingValue(option) {
  return usage(`option ${option} requires a value`);
}

/**
 * Validates and converts a value for the long option `name`. `label` is the token the
 * user typed (possibly a short form), so error messages name what they wrote.
 */
function convertOptionValue(name, value, label = name) {
  const integer = INTEGER_OPTIONS.get(name);
  if (integer !== undefined) {
    if (!/^-?\d+$/.test(value)) throw usage(`${label} must be ${integer.description}`);
    const number = Number(value);
    if (!Number.isInteger(number) || number < integer.min) {
      throw usage(`${label} must be ${integer.description}`);
    }
    return number;
  }
  if (name === '--severity') {
    // A case-insensitive prefix is accepted when it names exactly one level.
    const wanted = value.toLowerCase();
    const matches = SEVERITIES.filter((level) => level.startsWith(wanted));
    if (matches.length !== 1) {
      throw usage(`${label} must be one of ${SEVERITIES.join(', ')} (a unique prefix also works)`);
    }
    return matches[0];
  }
  return value;
}

function parseCommandOptions(command, tokens) {
  const optionMap = OPTIONS_BY_COMMAND.get(command.name);
  const options = {};
  const positionals = [];
  let positionalsOnly = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (positionalsOnly) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      positionalsOnly = true;
      continue;
    }
    if (token === '-h' || token === '--help') return { action: 'help', command: command.name };
    if (token === '-v' || token === '--version') return { action: 'version' };

    if (token.startsWith('-') && token.length > 1) {
      // Only a long option takes an inline value after '='. A short option is matched as a
      // whole token, so bundled flags (-xb), attached values (-n100) and -n=5 are unknown.
      const equals = token.startsWith('--') ? token.indexOf('=') : -1;
      const name = equals === -1 ? token : token.slice(0, equals);
      const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);
      const option = optionMap.get(name);
      if (option === undefined) throw unknownOption(command, name);

      if (!option.value) {
        if (inlineValue !== undefined) {
          throw usage(`option ${name} does not take a value`);
        }
        options[optionKey(option)] = true;
        continue;
      }

      let value = inlineValue;
      if (value === undefined) {
        const next = tokens[index + 1];
        if (next === undefined || next === '' || next.startsWith('--')) throw missingValue(name);
        value = next;
        index += 1;
      } else if (value === '') {
        throw missingValue(name);
      }
      options[optionKey(option)] = convertOptionValue(option.long, value, name);
      continue;
    }

    positionals.push(token);
  }

  const { minimum, maximum } = positionalsFor(command);
  if (positionals.length < minimum) {
    const missing = command.positionals[positionals.length] ?? command.positionals.at(-1);
    const name = missing?.name ?? 'argument';
    throw usage(`missing required argument <${name}> for command "${command.name}"`);
  }
  if (positionals.length > maximum) {
    throw usage(`unexpected argument "${positionals[maximum]}" for command "${command.name}"`);
  }

  if (options.incoming === true && options.outgoing === true) {
    throw usage('--incoming and --outgoing cannot be combined');
  }

  return { action: 'run', command: command.name, positionals, options };
}

function helpAction(command) {
  return { action: 'help', command: command ?? null, positionals: [], options: {} };
}

function parseHelp(tokens) {
  if (tokens.length === 0) return helpAction(null);
  const first = tokens[0];
  if (first === '-h' || first === '--help') return helpAction(null);
  if (first === '-v' || first === '--version')
    return { action: 'version', command: null, positionals: [], options: {} };
  if (first.startsWith('-')) throw usage(`unknown option "${first}" for command "help"`);
  const command = COMMANDS_BY_NAME.get(first);
  if (command === undefined) throw unknownCommand(first);
  if (tokens.length > 1) throw usage(`unexpected argument "${tokens[1]}" for command "help"`);
  return helpAction(command.name);
}

/**
 * Parses an argv array (without the node and script paths). Throws
 * `LspcError('USAGE', ...)` for anything the user can correct.
 */
export function parse(argv) {
  if (!Array.isArray(argv)) throw new TypeError('parse expects an array of arguments');
  if (argv.length === 0) return helpAction(null);

  const [first, ...rest] = argv;
  if (first === '-h' || first === '--help') return helpAction(null);
  if (first === '-v' || first === '--version')
    return { action: 'version', command: null, positionals: [], options: {} };
  if (first === 'help') return parseHelp(rest);

  const command = COMMANDS_BY_NAME.get(first);
  if (command === undefined) {
    if (first.startsWith('-')) throw usage(`unknown option "${first}"`);
    throw unknownCommand(first);
  }
  return parseCommandOptions(command, rest);
}

// --- help rendering --------------------------------------------------------

function wrapWords(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (line === '') {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines.length > 0 ? lines : [''];
}

/** Renders aligned left/description rows and wraps descriptions at `width`. */
function renderRows(rows, width) {
  const indent = 2;
  const gap = 2;
  const leftWidth = Math.max(...rows.map((row) => row.left.length));
  const descriptionColumn = indent + leftWidth + gap;
  const descriptionWidth = Math.max(20, width - descriptionColumn);
  const lines = [];
  for (const row of rows) {
    const wrapped = wrapWords(row.description, descriptionWidth);
    lines.push(
      `${' '.repeat(indent)}${row.left}${' '.repeat(leftWidth - row.left.length + gap)}${wrapped[0]}`,
    );
    for (const continuation of wrapped.slice(1)) {
      lines.push(`${' '.repeat(descriptionColumn)}${continuation}`);
    }
  }
  return lines;
}

function optionLeft(option) {
  const prefix = option.short ? `${option.short}, ` : '    ';
  return `${prefix}${option.long}${option.value ? ` <${option.value}>` : ''}`;
}

function optionRows(options) {
  return options.map((option) => ({
    left: optionLeft(option),
    description: option.description,
  }));
}

function commandLeft(command) {
  const suffix = command.positionals.map(positionalSyntax).join(' ');
  return suffix === '' ? command.name : `${command.name} ${suffix}`;
}

function commandRow(command) {
  const aliases = command.aliases ?? [];
  const alias = aliases.length > 0 ? ` (alias: ${aliases.join(', ')})` : '';
  return { left: commandLeft(command), description: `${command.summary}${alias}` };
}

/** Renders the top-level help. */
export function rootHelp() {
  const width = 100;
  const lines = [
    'lspc — code intelligence from real language servers',
    '',
    'Usage: lspc <COMMAND> [OPTIONS]',
    '',
    'Commands:',
    ...renderRows(COMMANDS.map(commandRow), width),
    '',
    'Location forms:',
    '  path:LINE:COL',
    '  path:LINE --symbol NAME',
    '  path --symbol NAME',
    '',
    'Options:',
    ...renderRows(optionRows([...GLOBAL_OPTIONS, HELP_OPTION, VERSION_OPTION]), width),
  ];
  return lines.join('\n');
}

/** Renders help for one command; accepts an alias or the canonical name. */
export function commandHelp(name) {
  const command = COMMANDS_BY_NAME.get(name);
  if (command === undefined) throw unknownCommand(name);
  const width = 100;
  const lines = [command.summary, ''];
  if (command.description !== undefined) {
    lines.push(...wrapWords(command.description, width), '');
  }
  lines.push(`Usage: ${command.usage}`, '');

  if (command.positionals.length > 0) {
    lines.push(
      'Arguments:',
      ...renderRows(
        command.positionals.map((positional) => ({
          left: positionalSyntax(positional).toUpperCase(),
          description: positional.description,
        })),
        width,
      ),
      '',
    );
  }

  lines.push(
    'Options:',
    ...renderRows(
      optionRows([...command.options, ...GLOBAL_OPTIONS, HELP_OPTION, VERSION_OPTION]),
      width,
    ),
  );
  return lines.join('\n');
}
