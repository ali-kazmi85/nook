// Files one "Decision:" triage issue for a run's DECISIONS item (#201), unless an issue
// with that title already exists, open or closed. The coordinator writes the title and
// body to a file with its Write tool, so no shell ever reads them: quotes, backslashes,
// backticks, `$(...)` and unicode reach GitHub unchanged, and nothing in them runs.
//
//   node factory/decision-issue.mjs [--area <area>] --file <absolute path>
//
// The file: `Decision: <title>` on the first line, then the body (options, trade-off,
// default shipped, cost to change), ending with a `From #<n>.` line.
// Prints one JSON object: `{"action":"existing"|"filed","number":<k>,"title":...}`, plus
// `"matched"` (the existing issue's title) when it differs from ours only in case,
// whitespace, quote or dash style, width, invisible format characters or unicode form.
// It errs toward never filing a duplicate: an exact or near title match is used, never
// filed again, and anything it can't be sure of (gh failing, output it can't read, a list
// that may be truncated) exits 2 without filing, with the reason on stderr.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: decision-issue.mjs [--area <area>] --file <absolute path>';
export const PREFIX = 'Decision: ';
/** GitHub's limits on an issue title and body, in characters. */
export const TITLE_MAX = 256;
export const BODY_MAX = 65536;
/** The largest file read, in bytes: a full title and body at 4 UTF-8 bytes a character. */
export const FILE_MAX = 4 * (TITLE_MAX + BODY_MAX + 2);
/** Issues listed when checking for the title; a list this long may be truncated. */
export const LIST_LIMIT = 5000;
const AREA = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FROM = /^From #[1-9][0-9]*\.$/;
// A plain absolute path: nothing a shell would expand or split, and no `..` segment.
const PATH = /^\/[A-Za-z0-9._/-]{1,1023}$/;
/** A control character other than tab, or a line or paragraph separator. @param {string} c */
const isControl = (c) => /\p{Cc}/u.test(c) ? c !== '\t' : c === ' ' || c === ' ';

/**
 * @typedef {{ status: number | null, stdout: string, stderr: string }} GhResult
 * @typedef {(args: string[], input?: string) => GhResult} Gh
 * @typedef {{ action: 'existing' | 'filed', number: number, title: string, matched?: string }} Outcome
 */

/**
 * Splits the file's text into the title (first line) and the body (the rest), and checks both.
 * @param {string} text
 * @returns {{ title: string, body: string }}
 */
export function parseInput(text) {
  const lines = text.split(/\r?\n/);
  const title = (lines[0] ?? '').trim();
  // Trimmed, a title blank after the prefix is "Decision:", so this refuses it too.
  if (!title.startsWith(PREFIX)) {
    throw new Error(`the first line must start with "${PREFIX}" and name the decision`);
  }
  if ([...title].some(isControl)) throw new Error('the title holds a control character');
  if ([...title].length > TITLE_MAX) throw new Error(`the title is over ${TITLE_MAX} characters`);
  const body = lines.slice(1).join('\n').trim();
  const last = body.split('\n').at(-1) ?? '';
  // The line that shows the body is whole, not cut short or left unfinished.
  if (!FROM.test(last)) throw new Error('the body must end with a "From #<n>." line');
  if (body.length > BODY_MAX) throw new Error(`the body is over ${BODY_MAX} characters`);
  return { title, body };
}

/**
 * A title folded so that spellings of the same title compare equal: composed or decomposed
 * accents (NFC, not NFKC, which would make `10\u00b2` equal `102`), fullwidth ASCII,
 * invisible format characters (zero-width spaces and joiners), curly or straight quotes and
 * dashes, runs of whitespace, and case. Backticks stay distinct from quotes.
 * @param {string} title
 */
export function fold(title) {
  return title
    .normalize('NFC')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The issue to use instead of filing: the lowest-numbered exact title match, else the
 * lowest-numbered near match. Throws on a list it can't trust.
 * @param {unknown} list parsed `gh issue list --json number,title`
 * @param {string} title
 * @returns {{ number: number, title: string } | undefined}
 */
export function findExisting(list, title) {
  if (!Array.isArray(list)) throw new Error('gh issue list did not print a JSON array');
  if (list.length >= LIST_LIMIT) {
    throw new Error(`gh issue list returned ${list.length} issues, so it may be truncated`);
  }
  const issues = list.map((item) => {
    const { number, title: t } = /** @type {{ number?: unknown, title?: unknown }} */ (item ?? {});
    if (!Number.isInteger(number) || typeof t !== 'string') {
      throw new Error(`gh issue list printed an entry without a number and title: ${JSON.stringify(item)}`);
    }
    return { number: /** @type {number} */ (number), title: t };
  });
  issues.sort((a, b) => a.number - b.number);
  const folded = fold(title);
  return (
    issues.find((i) => i.title.trim() === title) ?? issues.find((i) => fold(i.title) === folded)
  );
}

/**
 * Finds the decision's issue, or files it.
 * @param {{ input: string, area?: string | undefined, gh: Gh }} options
 * @returns {Outcome}
 */
export function decisionIssue({ input, area, gh }) {
  if (area !== undefined && !AREA.test(area)) throw new Error(`bad --area: ${JSON.stringify(area)}`);
  const { title, body } = parseInput(input);
  const listed = gh(['issue', 'list', '--state', 'all', '--limit', String(LIST_LIMIT), '--json', 'number,title']);
  if (listed.status !== 0) throw new Error(`gh issue list failed: ${listed.stderr.trim()}`);
  /** @type {unknown} */
  let list;
  try {
    list = JSON.parse(listed.stdout);
  } catch {
    throw new Error('gh issue list printed output that is not JSON');
  }
  const existing = findExisting(list, title);
  if (existing) {
    return {
      action: 'existing',
      number: existing.number,
      title,
      ...(existing.title.trim() === title ? {} : { matched: existing.title }),
    };
  }
  const labels = ['factory', 'factory:triage', ...(area ? [`area:${area}`] : [])].join(',');
  const made = gh(['issue', 'create', '--label', labels, '--title', title, '--body-file', '-'], body);
  if (made.status !== 0) throw new Error(`gh issue create failed: ${made.stderr.trim()}`);
  const number = /\/issues\/([1-9][0-9]*)\s*$/.exec(made.stdout)?.[1];
  if (number === undefined) {
    // It may have been filed: a rerun finds it by title instead of filing it again.
    throw new Error(`gh issue create printed no issue URL: ${made.stdout.trim()}`);
  }
  return { action: 'filed', number: Number(number), title };
}

/**
 * Reads the decision file: a plain absolute path to a regular file (a symlink is refused,
 * so the path names the file the coordinator wrote), at most FILE_MAX bytes of UTF-8.
 * @param {string} path
 */
export function readDecisionFile(path) {
  if (!PATH.test(path) || path.split('/').includes('..')) {
    throw new Error(`--file must be a plain absolute path (letters, digits, . _ - /, no ..): ${JSON.stringify(path)}`);
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error).code;
    const reason = code === 'ELOOP' ? `--file is a symlink: ${path}` : `can't open --file ${path}: ${code}`;
    throw new Error(reason, { cause: error });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`--file is not a regular file: ${path}`);
    if (stat.size > FILE_MAX) throw new Error(`--file is over ${FILE_MAX} bytes: ${path}`);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
    } catch {
      throw new Error(`--file is not UTF-8 text: ${path}`);
    }
  } finally {
    closeSync(fd);
  }
}

/** @type {Gh} */
function runGh(args, input) {
  try {
    const stdout = execFileSync('gh', args, {
      input: input ?? '',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const e = /** @type {{ status?: number | null, stdout?: string, stderr?: string, message?: string }} */ (error);
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr || e.message || '' };
  }
}

/**
 * `--file <path>`, and `--area <area>` if given, each once, in either order.
 * @param {string[]} argv
 * @returns {{ file: string, area?: string }}
 */
export function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [name = '', value] = [argv[i], argv[i + 1]];
    if (!['--file', '--area'].includes(name) || value === undefined || name in opts) {
      throw new Error(USAGE);
    }
    opts[name] = value;
  }
  const file = opts['--file'];
  if (file === undefined) throw new Error(USAGE);
  const area = opts['--area'];
  return area === undefined ? { file } : { file, area };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { file, area } = parseArgs(process.argv.slice(2));
    const input = readDecisionFile(file);
    console.log(JSON.stringify(decisionIssue({ input, area, gh: runGh })));
  } catch (error) {
    console.error(`decision-issue: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
