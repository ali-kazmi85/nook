// What a lanes run does after a lane closes (#277, #305), read from `.claude/lanes/lanes.log`
// (one `<UTC ISO time> [#<n> | -] <event> <detail>` line per event, appended across runs):
//   - the checkpoint: take one once CHECKPOINT_LANES lanes (`checkpoint_lanes=<k>` on the run's
//     `run` line overrides it) have closed, or CHECKPOINT_WALL_MIN minutes have passed, since
//     the run's last `checkpoint` line, or since its `run` line if it has none. A checkpoint
//     never stops refills: it writes the report, digest and reflection, and re-reads the skill;
//   - the digest refresh: post the triage digest again once the open `factory:triage` count
//     has grown by DIGEST_GROWTH or more since the run's last `digest triage=<count>` line,
//     or else since the `triage=<count>` on its `run` line;
//   - the clean-start check: which PRs merged into the checkout's `main` since the run started
//     (`main=<sha>` on its `run` line) a running coordinator can't pick up, so it stops refilling.
// The current run starts at the last `run lanes=<N> …` line.
//
//   node factory/lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]
//   node factory/lane-close.mjs --clean-start --log <lanes.log>
// The second runs `git log` in the current directory (the main checkout) and `gh pr view`
// (GET only) for each commit. Each prints one JSON object. Exit codes: 0 done, 2 a usage
// error or input it can't trust: a log with no `run lanes=` line, or a bad time or
// `checkpoint_lanes=` on the last one, or a bad time on this run's last `checkpoint` line
// (never an earlier run's or checkpoint's line); for the clean-start check, also no `main=`
// on the run line, a git or gh failure, or a commit it can't match to its merged PR.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Default lanes closed between checkpoints: merged, awaiting-human and blocked lanes all count. */
export const CHECKPOINT_LANES = 6;
/** Default wall time between checkpoints, from the last `checkpoint` (or the `run`) line, in minutes. */
export const CHECKPOINT_WALL_MIN = 240;
/** Triage growth since the last digest that posts it again at a lane close. */
export const DIGEST_GROWTH = 10;

const USAGE = [
  'usage: lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]',
  '       lane-close.mjs --clean-start --log <lanes.log>',
].join('\n');
const COUNT = /^(0|[1-9][0-9]{0,5})$/;
const LANES = /^[1-9][0-9]?$/;
/** A `run lanes=` line, whatever its time (even one split by a space): up to 3 tokens first. */
const RUN_LINE = /^\s*(?:\S+\s+){1,3}run\s+lanes=/;
/** A `checkpoint` line, likewise. */
const CHECKPOINT_LINE = /^\s*(?:\S+\s+){1,3}checkpoint(?:\s|$)/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * @typedef {{ time: string, issue: number | undefined, event: string, detail: string }} Line
 * @typedef {{
 *   run_started: string, since: string, since_event: 'run' | 'checkpoint',
 *   closed: number, checkpoint_lanes: number, elapsed_min: number, checkpoint_wall_min: number,
 *   checkpoint: boolean, checkpoint_reason: string | null,
 *   triage: number, triage_base: number | null, digest: boolean
 * }} Verdict
 * @typedef {{ run_main: string, checked: number, clean_start: number[] }} CleanStart
 */

/** @param {string} raw @returns {Line | undefined} */
function parse(raw) {
  const m = /^(\S+)\s+(?:(?:#(\d+)|-)\s+)?(\S+)\s*(.*)$/.exec(raw.trim());
  if (!m) return undefined;
  const [, time = '', issue, event = '', detail = ''] = m;
  if (!ISO.test(time)) return undefined;
  return { time, issue: issue === undefined ? undefined : Number(issue), event, detail };
}

/** `key=<value>` in a detail, as a token. @param {string} detail @param {string} key */
function field(detail, key) {
  return new RegExp(`(?:^|\\s)${key}=(\\S*)`).exec(detail)?.[1];
}

/**
 * The time of a line found by event or by raw text, or throw.
 * @param {Line | undefined} line @param {string} raw @param {'run' | 'checkpoint'} what
 */
function timeOf(line, raw, what) {
  const ms = line === undefined ? NaN : Date.parse(line.time);
  if (Number.isNaN(ms)) throw new Error(`bad time on the ${what} line: ${raw.trim()}`);
  return ms;
}

/** `240` → `4 h`, `90` → `90 min`. @param {number} min */
function duration(min) {
  return min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}

/**
 * The current run: its `run lanes=` line, or throw rather than fall back to an earlier one.
 * @param {string} log
 */
function currentRun(log) {
  const raw = log.split(/\r?\n/);
  // A line that parses starts a run only as a `run lanes=…` event (a checkpoint only as a
  // `checkpoint` event); one that doesn't (a bad time) is matched on its raw text, so it
  // fails below instead of being skipped in favour of an earlier run's or checkpoint's.
  const lines = raw.map(parse);
  const start = lines.findLastIndex((l, i) =>
    l === undefined ? RUN_LINE.test(raw[i] ?? '') : l.event === 'run' && /^lanes=/.test(l.detail),
  );
  if (start === -1) throw new Error('no `run lanes=…` line in the log');
  const run = lines[start];
  const startedMs = timeOf(run, raw[start] ?? '', 'run');
  return { raw, lines, start, run: /** @type {Line} */ (run), startedMs };
}

/**
 * @param {string} log the whole of lanes.log
 * @param {{ triage: number, now: Date }} at
 * @returns {Verdict}
 */
export function laneClose(log, { triage, now }) {
  const { raw, lines, start, run, startedMs } = currentRun(log);
  const lanesText = field(run.detail, 'checkpoint_lanes');
  if (lanesText !== undefined && !LANES.test(lanesText)) {
    throw new Error(`bad checkpoint_lanes on the run line: checkpoint_lanes=${lanesText} (want 1 to 99)`);
  }
  const every = lanesText === undefined ? CHECKPOINT_LANES : Number(lanesText);
  const checkpoint = lines.findLastIndex(
    (l, i) =>
      i > start &&
      (l === undefined ? CHECKPOINT_LINE.test(raw[i] ?? '') : l.event === 'checkpoint'),
  );
  const base = checkpoint === -1 ? start : checkpoint;
  const baseMs =
    checkpoint === -1 ? startedMs : timeOf(lines[checkpoint], raw[checkpoint] ?? '', 'checkpoint');
  const closed = new Set(
    lines
      .slice(base + 1)
      .filter((l) => l !== undefined && l.issue !== undefined && /^closed\b/.test(l.event))
      .map((l) => l?.issue),
  ).size;
  const elapsedMin = Math.floor((now.getTime() - baseMs) / 60000);
  const reasons = [
    closed >= every ? `${every} closed lanes` : '',
    elapsedMin >= CHECKPOINT_WALL_MIN ? `${duration(CHECKPOINT_WALL_MIN)} wall time` : '',
  ].filter(Boolean);
  const bases = [run, ...lines.slice(start + 1).filter((l) => l?.event === 'digest')]
    .map((l) => field(l?.detail ?? '', 'triage'))
    .filter((t) => t !== undefined && COUNT.test(t));
  const triageBase = bases.length === 0 ? null : Number(bases[bases.length - 1]);
  return {
    run_started: new Date(startedMs).toISOString(),
    since: new Date(baseMs).toISOString(),
    since_event: checkpoint === -1 ? 'run' : 'checkpoint',
    closed,
    checkpoint_lanes: every,
    elapsed_min: elapsedMin,
    checkpoint_wall_min: CHECKPOINT_WALL_MIN,
    checkpoint: reasons.length > 0,
    checkpoint_reason: reasons.length === 0 ? null : reasons.join(' and '),
    triage,
    triage_base: triageBase,
    digest: triageBase !== null && triage - triageBase >= DIGEST_GROWTH,
  };
}

/** Step 4's factory paths, plus the run lock: a PR touching one needs a clean start unless its body says `no`. */
const FACTORY_PATH = /^(\.claude\/|factory\/|\.github\/|CLAUDE\.md$|docs\/factory\.md$|scripts\/run-lock\.mjs$)/i;
const SHA = /^[0-9a-f]{7,40}$/;

/**
 * Spans whose text a reader doesn't see as written: HTML comments, struck-through text. Each
 * may run across lines; a `~~` span ends with its paragraph at the latest.
 * @type {{ open: RegExp, close: (m: RegExpExecArray) => RegExp, paragraph?: boolean }[]}
 */
const HIDDEN = [
  { open: /<!--/, close: () => /-->/ },
  { open: /<(s|del|strike)\b[^>]*>/i, close: (m) => new RegExp(`</${m[1]}\\s*>`, 'i') },
  { open: /~~/, close: () => /~~/, paragraph: true },
];

/**
 * What a PR body says about a clean start: `yes`, `no`, or `null` with no marker line. A
 * marker line reads `Needs clean start: <value>` (any case) once HTML comments, struck-through
 * text (`~~…~~`, `~…~`, `<s>`, `<del>`, `<strike>`), then HTML tags, backticks, `*`, `_` and
 * `~` are dropped, and list (`-`, `+`, `1.`, `1)`), heading and quote markers before it are
 * stripped. Lines in fenced or indented code blocks don't count. Only a value whose first
 * word is `no` means no, so a typo or an empty value errs towards draining, and a `yes` line
 * anywhere wins.
 * @param {string} body
 * @returns {'yes' | 'no' | null}
 */
export function cleanStartMarker(body) {
  /** @type {'yes' | 'no' | null} */
  let said = null;
  let fence = '';
  let blank = true;
  let indented = false;
  /** @type {{ close: RegExp, paragraph: boolean } | null} */
  let hidden = null;
  for (const line of body.split(/\r?\n/)) {
    if (fence !== '') {
      const closer = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (closer !== undefined && closer[0] === fence[0] && closer.length >= fence.length) {
        fence = '';
      }
      continue;
    }
    if (hidden?.paragraph && line.trim() === '') hidden = null;
    if (hidden === null) {
      const opener = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (opener !== undefined) {
        fence = opener;
        continue;
      }
      // An indented code block starts after a blank line and runs while lines stay indented.
      indented = /^( {4}|\t)/.test(line) && line.trim() !== '' ? indented || blank : false;
      blank = line.trim() === '';
      if (indented) continue;
    }
    let rest = line;
    let shown = '';
    for (;;) {
      if (hidden !== null) {
        const end = hidden.close.exec(rest);
        if (end === null) break;
        rest = rest.slice(end.index + end[0].length);
        hidden = null;
      }
      /** @type {{ span: (typeof HIDDEN)[number], m: RegExpExecArray } | undefined} */
      let first;
      for (const span of HIDDEN) {
        const m = span.open.exec(rest);
        if (m && (first === undefined || m.index < first.m.index)) first = { span, m };
      }
      if (first === undefined) {
        shown += rest;
        break;
      }
      shown += rest.slice(0, first.m.index);
      rest = rest.slice(first.m.index + first.m[0].length);
      hidden = { close: first.span.close(first.m), paragraph: first.span.paragraph === true };
    }
    const text = shown
      .replace(/~[^~]*~/g, '')
      .replace(/<[^>]*>/g, '')
      .replace(/[`*_~]/g, '')
      .replace(/^(?:[\s>#+-]|\d+[.)](?=\s))+/, '');
    const m = /^needs clean start\s*:\s*(.*)$/i.exec(text);
    if (!m) continue;
    const word = ((m[1] ?? '').trim().split(/\s+/)[0] ?? '').replace(/^\W+|\W+$/g, '');
    if (word.toLowerCase() !== 'no') return 'yes';
    said = 'no';
  }
  return said;
}

/** The PR a squash or merge commit on `main` came from, by its subject. @param {string} subject */
function prOf(subject) {
  const m = /\(#([1-9][0-9]*)\)\s*$/.exec(subject) ?? /^Merge pull request #([1-9][0-9]*) /.exec(subject);
  return m ? Number(m[1]) : undefined;
}

/**
 * The commits on `main` since this run started (`main=<sha>` on its `run` line), each with
 * its PR and whether that PR needs a clean start: its body says so, or it touches a factory
 * path and its body has no marker line. Throws on anything it can't vouch for, so the run
 * drains: no `main=` on the run line, a git or gh failure, a commit that names no PR, or a PR
 * that isn't the merged PR of that commit.
 * @param {string} log the whole of lanes.log
 * @param {{ git: (args: string[]) => string, gh: (args: string[]) => string }} run
 * @returns {CleanStart}
 */
export function cleanStart(log, { git, gh }) {
  const { run: line } = currentRun(log);
  const main = field(line.detail, 'main');
  if (main === undefined || !SHA.test(main)) {
    throw new Error(`no main=<sha> on the run line (main=${main ?? ''})`);
  }
  const commits = git(['log', '--first-parent', '--format=%H%x09%s', `${main}..HEAD`])
    .split('\n')
    .filter(Boolean)
    .map((head) => {
      const tab = head.indexOf('\t');
      return { sha: head.slice(0, tab), subject: head.slice(tab + 1) };
    });
  const hits = [];
  for (const { sha, subject } of commits) {
    // Raw paths (`-z`: no C-quoting), both sides of a rename, against the first parent.
    const files = git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', `${sha}^`, sha])
      .split('\0')
      .filter(Boolean);
    const number = prOf(subject);
    if (number === undefined) throw new Error(`commit ${sha.slice(0, 7)} names no PR: ${subject}`);
    /** @type {unknown} */
    let pr;
    try {
      pr = JSON.parse(gh(['pr', 'view', String(number), '--json', 'number,state,body,mergeCommit']));
    } catch (error) {
      throw new Error(`PR #${number}: ${/** @type {Error} */ (error).message}`, { cause: error });
    }
    const { number: n, state, body, mergeCommit } = /** @type {Record<string, any>} */ (pr ?? {});
    if (n !== number || state !== 'MERGED' || mergeCommit?.oid !== sha || typeof body !== 'string') {
      throw new Error(`PR #${number} is not the merged PR of commit ${sha.slice(0, 7)}`);
    }
    const said = cleanStartMarker(body);
    if (said === 'yes' || (said === null && files.some((f) => FACTORY_PATH.test(f)))) {
      hits.push(number);
    }
  }
  return { run_main: main, checked: commits.length, clean_start: hits.sort((a, b) => a - b) };
}

/** @param {string[]} args @param {string[]} allowed @returns {Record<string, string> | undefined} */
function options(args, allowed) {
  /** @type {Record<string, string>} */
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i] ?? '';
    const value = args[i + 1];
    if (!allowed.includes(flag) || value === undefined || flag in opts) return undefined;
    opts[flag] = value;
  }
  return opts;
}

/**
 * How long one git or gh call of the clean-start check may take before it fails (and the run
 * drains), in ms: FACTORY_CLEAN_START_TIMEOUT_MS if it's a whole number of ms up to 10 minutes.
 */
const timeout = /^[1-9][0-9]{0,5}$/.test(process.env.FACTORY_CLEAN_START_TIMEOUT_MS ?? '')
  ? Math.min(Number(process.env.FACTORY_CLEAN_START_TIMEOUT_MS), 600000)
  : 60000;

/** @param {string[]} args @returns {{ code: number, out: string }} */
export function cli(args) {
  const usage = { code: 2, out: USAGE };
  try {
    if (args.includes('--clean-start')) {
      const [flag, logFlag, file, ...rest] = args;
      if (flag !== '--clean-start' || logFlag !== '--log' || !file || rest.length > 0) return usage;
      /** @param {string} cmd @returns {(args: string[]) => string} */
      const runner = (cmd) => (a) =>
        execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
      const verdict = cleanStart(readFileSync(file, 'utf8'), { git: runner('git'), gh: runner('gh') });
      return { code: 0, out: JSON.stringify(verdict) };
    }
    const opts = options(args, ['--log', '--triage', '--now']);
    if (opts === undefined) return usage;
    const now = opts['--now'] ?? new Date().toISOString();
    if (!opts['--log'] || !COUNT.test(opts['--triage'] ?? '') || !ISO.test(now)) return usage;
    const verdict = laneClose(readFileSync(opts['--log'], 'utf8'), {
      triage: Number(opts['--triage']),
      now: new Date(now),
    });
    return { code: 0, out: JSON.stringify(verdict) };
  } catch (error) {
    // One line, so the coordinator can quote it in a lanes.log line.
    const message = /** @type {Error} */ (error).message.replace(/\s+/g, ' ').trim();
    return { code: 2, out: `lane-close: ${message}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = cli(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(`${out}\n`);
  process.exitCode = code;
}
