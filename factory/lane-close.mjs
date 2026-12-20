// What a lanes run does after a lane closes (#277, #305), read from `.claude/lanes/lanes.log`
// (one `<UTC ISO time> [#<n> | -] <event> <detail>` line per event, appended across runs):
//   - the checkpoint: take one once CHECKPOINT_LANES lanes (`checkpoint_lanes=<k>` on the run's
//     `run` line overrides it) have closed, or CHECKPOINT_WALL_MIN minutes have passed, since
//     the run's last `checkpoint` line, or since its `run` line if it has none. A checkpoint
//     never stops refills: it writes the report, digest and reflection, and re-reads the skill;
//   - the digest refresh: post the triage digest again once the open `factory:triage` count
//     has grown by DIGEST_GROWTH or more since the run's last `digest triage=<count>` line,
//     or else since the `triage=<count>` on its `run` line;
//   - the clean-start check: which PRs merged since the run started say in their body that
//     a running coordinator can't pick them up (`Needs clean start: yes`), so it stops refilling.
// The current run starts at the last `run lanes=<N> …` line.
//
//   node factory/lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]
//   node factory/lane-close.mjs --clean-start <prs.json | -> --since <ISO time>
// The second reads `gh pr list --json number,mergedAt,body` output (`-` for stdin).
// Each prints one JSON object. Exit codes: 0 done, 2 a usage error or input it can't trust:
// a log with no `run lanes=` line, or a bad time or `checkpoint_lanes=` on the last one, or a
// bad time on this run's last `checkpoint` line (never an earlier run's or checkpoint's line);
// a PR list that isn't a full, well-formed `gh pr list` answer.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Default lanes closed between checkpoints: merged, awaiting-human and blocked lanes all count. */
export const CHECKPOINT_LANES = 6;
/** Default wall time between checkpoints, from the last `checkpoint` (or the `run`) line, in minutes. */
export const CHECKPOINT_WALL_MIN = 240;
/** Triage growth since the last digest that posts it again at a lane close. */
export const DIGEST_GROWTH = 10;
/** A PR list this long may have been cut short by `gh pr list --limit 1000`. */
const PR_LIST_LIMIT = 1000;

const USAGE = [
  'usage: lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]',
  '       lane-close.mjs --clean-start <prs.json | -> --since <ISO time>',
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
 * @typedef {{ since: string, checked: number, clean_start: number[] }} CleanStart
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
 * @param {string} log the whole of lanes.log
 * @param {{ triage: number, now: Date }} at
 * @returns {Verdict}
 */
export function laneClose(log, { triage, now }) {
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
  const lanesText = field(run?.detail ?? '', 'checkpoint_lanes');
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

/**
 * Whether a PR body asks for a clean start: a line, outside code fences, reading
 * `Needs clean start: <value>` (any case; list, heading, quote or bold markers before it are
 * ignored). Any value but `no` counts, so a typo or an empty value errs towards draining.
 * @param {string} body
 */
export function needsCleanStart(body) {
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const opener = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== '') {
      if (opener !== undefined && opener[0] === fence[0] && opener.length >= fence.length) {
        fence = '';
      }
      continue;
    }
    if (opener !== undefined) {
      fence = opener;
      continue;
    }
    const text = line.replace(/^[\s>#*+-]+/, '').replace(/\*/g, '');
    const m = /^needs clean start\s*:\s*(.*)$/i.exec(text);
    if (m && (m[1] ?? '').trim().toLowerCase() !== 'no') return true;
  }
  return false;
}

/**
 * The PRs merged at or after `since` whose body asks for a clean start.
 * @param {string} json `gh pr list --json number,mergedAt,body` output
 * @param {string} since ISO time
 * @returns {CleanStart}
 */
export function cleanStart(json, since) {
  const sinceMs = Date.parse(since);
  if (!ISO.test(since) || Number.isNaN(sinceMs)) throw new Error(`bad --since: ${since}`);
  /** @type {unknown} */
  let prs;
  try {
    prs = JSON.parse(json);
  } catch {
    throw new Error('the PR list is not JSON (did `gh pr list` fail?)');
  }
  if (!Array.isArray(prs)) throw new Error('the PR list is not a JSON array');
  if (prs.length >= PR_LIST_LIMIT) {
    throw new Error(`the PR list has ${prs.length} entries, so it may be cut short`);
  }
  const hits = [];
  let checked = 0;
  for (const pr of prs) {
    const { number, mergedAt, body } = /** @type {Record<string, unknown>} */ (pr ?? {});
    const mergedMs = typeof mergedAt === 'string' ? Date.parse(mergedAt) : NaN;
    if (
      typeof number !== 'number' ||
      !Number.isInteger(number) ||
      number < 1 ||
      Number.isNaN(mergedMs) ||
      !(typeof body === 'string' || body === null)
    ) {
      throw new Error(`not a merged PR with number, mergedAt and body: ${JSON.stringify(pr)}`);
    }
    if (mergedMs < sinceMs) continue;
    checked += 1;
    if (needsCleanStart(body ?? '')) hits.push(number);
  }
  return { since, checked, clean_start: hits.sort((a, b) => a - b) };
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

/** @param {string[]} args @returns {{ code: number, out: string }} */
export function cli(args) {
  const usage = { code: 2, out: USAGE };
  try {
    if (args.includes('--clean-start')) {
      const opts = options(args, ['--clean-start', '--since']);
      const file = opts?.['--clean-start'];
      const since = opts?.['--since'];
      if (!file || since === undefined || !ISO.test(since)) return usage;
      const json = readFileSync(file === '-' ? 0 : file, 'utf8');
      return { code: 0, out: JSON.stringify(cleanStart(json, since)) };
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
    return { code: 2, out: `lane-close: ${/** @type {Error} */ (error).message}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = cli(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(`${out}\n`);
  process.exitCode = code;
}
