// What a lanes run does after a lane closes (#277), read from `.claude/lanes/lanes.log`
// (one `<UTC ISO time> [#<n> | -] <event> <detail>` line per event, appended across runs):
//   - the run cap: refill only while the current run has closed fewer than its lane cap
//     (`cap=<k>` on its `run` line, else RUN_LANE_CAP) and is younger than RUN_WALL_CAP_MIN;
//   - the digest refresh: post the triage digest again once the open `factory:triage`
//     count has grown by DIGEST_GROWTH or more since the run's last `digest triage=<count>`
//     line, or else since the `triage=<count>` on its `run` line.
// The current run starts at the last `run lanes=<N> …` line.
//
//   node factory/lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]
// Prints one JSON object. Exit codes: 0 done, 2 a usage error or a log it can't use
// (no `run lanes=` line, or a bad time or `cap=` on the last one: never an earlier run's).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Default lanes closed per run: merged, awaiting-human and blocked lanes all count. */
export const RUN_LANE_CAP = 6;
/** Default wall time per run, from its `run` line, in minutes. */
export const RUN_WALL_CAP_MIN = 240;
/** Triage growth since the last digest that posts it again at a lane close. */
export const DIGEST_GROWTH = 10;

const USAGE = 'usage: lane-close.mjs --log <lanes.log> --triage <count> [--now <ISO time>]';
const COUNT = /^(0|[1-9][0-9]{0,5})$/;
const CAP = /^[1-9][0-9]?$/;
/** A `run lanes=` line, whatever its time (even one split by a space): up to 3 tokens first. */
const RUN_LINE = /^\s*(?:\S+\s+){1,3}run\s+lanes=/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * @typedef {{ time: string, issue: number | undefined, event: string, detail: string }} Line
 * @typedef {{
 *   closed: number, cap: number, elapsed_min: number, wall_cap_min: number,
 *   cap_reached: string | null, refill: boolean,
 *   triage: number, triage_base: number | null, digest: boolean
 * }} Verdict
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
 * @param {string} log the whole of lanes.log
 * @param {{ triage: number, now: Date }} at
 * @returns {Verdict}
 */
export function laneClose(log, { triage, now }) {
  const raw = log.split(/\r?\n/);
  // A line that parses is a run start only as a `run lanes=…` event; one that doesn't (a bad
  // time) is matched on its raw text, so it fails below instead of being skipped in favour
  // of an earlier run's.
  const lines = raw.map(parse);
  const start = lines.findLastIndex((l, i) =>
    l === undefined ? RUN_LINE.test(raw[i] ?? '') : l.event === 'run' && /^lanes=/.test(l.detail),
  );
  if (start === -1) throw new Error('no `run lanes=…` line in the log');
  const run = lines[start];
  const startedMs = run === undefined ? NaN : Date.parse(run.time);
  if (run === undefined || Number.isNaN(startedMs)) {
    throw new Error(`bad time on the run line: ${raw[start]?.trim()}`);
  }
  const capText = field(run.detail, 'cap');
  if (capText !== undefined && !CAP.test(capText)) {
    throw new Error(`bad cap on the run line: cap=${capText} (want 1 to 99)`);
  }
  const cap = capText === undefined ? RUN_LANE_CAP : Number(capText);
  const since = lines.slice(start + 1);
  const closed = new Set(
    since
      .filter((l) => l !== undefined && l.issue !== undefined && /^closed\b/.test(l.event))
      .map((l) => l?.issue),
  ).size;
  const elapsedMin = Math.floor((now.getTime() - startedMs) / 60000);
  const reached = [
    closed >= cap ? `${cap} closed lanes` : '',
    elapsedMin >= RUN_WALL_CAP_MIN ? `${RUN_WALL_CAP_MIN / 60} h wall time` : '',
  ].filter(Boolean);
  const bases = [run, ...since.filter((l) => l?.event === 'digest')]
    .map((l) => field(l?.detail ?? '', 'triage'))
    .filter((t) => t !== undefined && COUNT.test(t));
  const base = bases.length === 0 ? null : Number(bases[bases.length - 1]);
  return {
    closed,
    cap,
    elapsed_min: elapsedMin,
    wall_cap_min: RUN_WALL_CAP_MIN,
    cap_reached: reached.length === 0 ? null : reached.join(' and '),
    refill: reached.length === 0,
    triage,
    triage_base: base,
    digest: base !== null && triage - base >= DIGEST_GROWTH,
  };
}

/** @param {string[]} args @returns {{ code: number, out: string }} */
export function cli(args) {
  /** @type {Record<string, string>} */
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i] ?? '';
    const value = args[i + 1];
    if (!['--log', '--triage', '--now'].includes(flag) || value === undefined || flag in opts) {
      return { code: 2, out: USAGE };
    }
    opts[flag] = value;
  }
  const now = opts['--now'] ?? new Date().toISOString();
  if (!opts['--log'] || !COUNT.test(opts['--triage'] ?? '') || !ISO.test(now)) {
    return { code: 2, out: USAGE };
  }
  try {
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
