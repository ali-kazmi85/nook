// Files one "Decision:" triage issue for a run's DECISIONS item (#201), unless an issue
// with that title already exists, open or closed. The title and body arrive on stdin, so
// the coordinator writes them in a quoted heredoc and never shell-quotes them: quotes,
// backslashes, `$(\u2026)` and unicode in a title reach GitHub unchanged.
//
//   node factory/decision-issue.mjs [--area <area>] <<'END_DECISION'
//   Decision: <title>
//   <body: options, trade-off, default shipped, cost to change>
//   From #<n>.
//   END_DECISION
//
// Prints one JSON object: `{"action":"existing"|"filed","number":<k>,"title":\u2026}`, plus
// `"matched"` (the existing issue's title) when it differs from ours only in case,
// whitespace, quote or dash style or unicode form.
// It errs toward never filing a duplicate: an exact or near title match is used, never
// filed again, and anything it can't be sure of (gh failing, output it can't read, a list
// that may be truncated) exits 2 without filing, with the reason on stderr.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = "usage: decision-issue.mjs [--area <area>] <<'END_DECISION' (title line, body)";
export const PREFIX = 'Decision: ';
/** GitHub's limits on an issue title and body, in characters. */
export const TITLE_MAX = 256;
export const BODY_MAX = 65536;
/** Issues listed when checking for the title; a list this long may be truncated. */
export const LIST_LIMIT = 5000;
const AREA = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FROM = /^From #[1-9][0-9]*\.$/;
/** A control character other than tab, or a line or paragraph separator. @param {string} c */
const isControl = (c) => /\p{Cc}/u.test(c) ? c !== '\t' : c === '\u2028' || c === '\u2029';

/**
 * @typedef {{ status: number | null, stdout: string, stderr: string }} GhResult
 * @typedef {(args: string[], input?: string) => GhResult} Gh
 * @typedef {{ action: 'existing' | 'filed', number: number, title: string, matched?: string }} Outcome
 */

/**
 * Splits stdin into the title (first line) and the body (the rest), and checks both.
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
  // A body cut short (say, by a line equal to the heredoc's end marker) loses this line.
  if (!FROM.test(last)) throw new Error('the body must end with a "From #<n>." line');
  if (body.length > BODY_MAX) throw new Error(`the body is over ${BODY_MAX} characters`);
  return { title, body };
}

/**
 * A title folded so that spellings of the same title compare equal: unicode form, case,
 * runs of whitespace, and curly or straight quotes and dashes.
 * @param {string} title
 */
export function fold(title) {
  return title
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u00b4`]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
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

/** @param {string[]} argv */
export function parseArgs(argv) {
  if (argv.length === 0) return {};
  if (argv.length === 2 && argv[0] === '--area') return { area: argv[1] };
  throw new Error(USAGE);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { area } = parseArgs(process.argv.slice(2));
    const input = readFileSync(0, 'utf8');
    console.log(JSON.stringify(decisionIssue({ input, area, gh: runGh })));
  } catch (error) {
    console.error(`decision-issue: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
