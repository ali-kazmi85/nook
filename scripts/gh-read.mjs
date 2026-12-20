// Read-only GitHub REST reads for factory agents (#165). The builder and reviewer check
// integration assumptions against real data, and their gh token can write, so this is the
// lock: it accepts one narrow form, and runs `gh api --method GET …` with an argument array
// (no shell). Everything else is refused before gh starts. Background: gh switches a call to
// POST as soon as any -f/-F/--field/--raw-field/--input parameter is added.
//
//   node scripts/gh-read.mjs <path> [--jq <expr> | -q <expr>] [--paginate]
//
// <path> is `repos/{owner}/{repo}` (gh fills both from the current checkout's remote),
// optionally followed by `/<segment>…` and a `?query`. Segments use only letters, digits
// and `._~-` (never `.` or `..`); the query only letters, digits and `._~%=&,+:-`. So
// no other host, no other repository, no whitespace, control or non-ASCII characters.
// Each flag at most once; `--jq` takes the next argument as its value.
// Exit codes: gh's own, or 2 for a refused call (gh never started).
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const USAGE =
  'usage: node scripts/gh-read.mjs repos/{owner}/{repo}[/<segment>…][?<query>] [--jq <expr> | -q <expr>] [--paginate]';

const PREFIX = 'repos/{owner}/{repo}';
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
const QUERY = /^[A-Za-z0-9._~%=&,+:-]*$/;

/**
 * Why `path` is refused, or undefined when it's allowed.
 * @param {string} path
 */
export function pathError(path) {
  const q = path.indexOf('?');
  const route = q === -1 ? path : path.slice(0, q);
  const query = q === -1 ? '' : path.slice(q + 1);
  if (route !== PREFIX && !route.startsWith(`${PREFIX}/`)) {
    return `the path must start with ${PREFIX}`;
  }
  const rest = route.slice(PREFIX.length + 1);
  if (route !== PREFIX) {
    for (const segment of rest.split('/')) {
      if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
        return `bad path segment ${JSON.stringify(segment)}`;
      }
    }
  }
  if (!QUERY.test(query)) return `bad query string ${JSON.stringify(query)}`;
  return undefined;
}

/**
 * The gh arguments for `argv` (this script's arguments), or why they're refused.
 * @param {readonly string[]} argv
 * @returns {{ ok: true, args: string[] } | { ok: false, error: string }}
 */
export function ghArgs(argv) {
  /** @type {string | undefined} */
  let path;
  /** @type {string | undefined} */
  let jq;
  let paginate = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--jq' || arg === '-q') {
      if (jq !== undefined) return { ok: false, error: 'repeated --jq' };
      const value = argv[i + 1];
      if (value === undefined || value === '') return { ok: false, error: `${arg} needs a value` };
      jq = value;
      i++;
    } else if (arg === '--paginate') {
      if (paginate) return { ok: false, error: 'repeated --paginate' };
      paginate = true;
    } else if (arg.startsWith('-')) {
      return { ok: false, error: `flag not allowed: ${JSON.stringify(arg)}` };
    } else if (path !== undefined) {
      return { ok: false, error: 'more than one path' };
    } else {
      const error = pathError(arg);
      if (error) return { ok: false, error };
      path = arg;
    }
  }
  if (path === undefined) return { ok: false, error: 'no path' };
  // `--jq=<expr>` as one argument, so gh can never read the expression as a flag.
  const args = ['api', '--method', 'GET', path];
  if (jq !== undefined) args.push(`--jq=${jq}`);
  if (paginate) args.push('--paginate');
  return { ok: true, args };
}

/** @param {readonly string[]} argv @returns {number} */
function main(argv) {
  const parsed = ghArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`gh-read: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const run = spawnSync('gh', parsed.args, { stdio: 'inherit' });
  if (run.error) {
    process.stderr.write(`gh-read: could not run gh: ${run.error.message}\n`);
    return 1;
  }
  return run.status ?? 1;
}

// Compare real paths on both sides: argv[1] is only made absolute, and import.meta.url keeps a
// symlink under --preserve-symlinks-main (also via NODE_OPTIONS) but not otherwise (macOS's /tmp
// is one). A mismatch would skip main and exit 0 silently.
const entry = process.argv[1];
if (entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
