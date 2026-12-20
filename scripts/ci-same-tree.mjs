// Decides whether main's push CI may skip its checks because the PR's CI already passed
// on the identical tree (#297). A `pull_request` run tests the PR merged into main
// (`refs/pull/<n>/merge`) and, as its last step after every check passed, uploads that
// tree's id as the `tested-tree` artifact. A squash merge onto an unmoved main has the
// same tree, so testing it again proves nothing new.
//
//   node scripts/ci-same-tree.mjs <owner/repo> <pushed commit sha>
// Needs `gh` (with GH_TOKEN) and `git`, run in a checkout of the pushed commit. Writes
// `skip=true` or `skip=false` to $GITHUB_OUTPUT and a line saying why to
// $GITHUB_STEP_SUMMARY (stdout for either when unset).
//
// Fail safe: `skip=true` only when every link holds: exactly one PR merged into main as
// this commit, a successful `pull_request` CI run on that PR's final head, a well-formed
// record from that run, and that record equal to this commit's tree. Anything else (a
// direct push, main moved, no run, no record, an API error, a rate limit, a timeout,
// unparsable JSON) gives `skip=false`, so the full job runs. The workflow also runs the
// full job when this script exits non-zero or never finishes.
import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The branch whose pushes this decides for, and the workflow whose PR runs count. */
export const BRANCH = 'main';
export const WORKFLOW = 'ci.yml';
/** The artifact a successful PR run uploads, and the file in it. */
export const RECORD_ARTIFACT = 'tested-tree';
export const RECORD_FILE = 'tested-tree.txt';
/** Default limit on each `gh` or `git` call; the child is killed when it runs over. */
export const CALL_TIMEOUT_MS = 30_000;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RECORD = /^([0-9a-f]{40}|[0-9a-f]{64})\n?$/;
/** GitHub owners are letters, digits and hyphens; a repository name is never `.` or `..`. */
const REPO = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const TIMEOUT_MS = /^[1-9][0-9]{0,5}$/;

/**
 * @typedef {{
 *   api: (path: string) => Promise<unknown>,
 *   record: (runId: number) => Promise<string>,
 *   tree: (sha: string) => Promise<string>,
 * }} Deps
 * @typedef {{ skip: boolean, reason: string }} Decision
 */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} v @returns {v is string} */
const isSha = (v) => typeof v === 'string' && SHA.test(v);

/** @param {unknown} v @returns {v is string} */
const isUrl = (v) => typeof v === 'string' && /^https:\/\/[\x21-\x7e]+$/.test(v);

/** @param {unknown} v @returns {v is string} */
const isTime = (v) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));

/** @param {unknown} v @returns {v is number} */
const isId = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** @param {string} reason @returns {Decision} */
const full = (reason) => ({ skip: false, reason: `Full run: ${reason}.` });

/**
 * The PR merged into `BRANCH` as exactly this commit, from the commit's PR list.
 * @param {unknown} pulls @param {string} repo @param {string} sha
 */
function mergedPull(pulls, repo, sha) {
  if (!Array.isArray(pulls)) return undefined;
  const merged = pulls.filter(
    (p) =>
      isObject(p) &&
      isId(p.number) &&
      isUrl(p.html_url) &&
      isTime(p.merged_at) &&
      p.merge_commit_sha === sha &&
      isObject(p.base) &&
      p.base.ref === BRANCH &&
      isObject(p.base.repo) &&
      p.base.repo.full_name === repo &&
      isObject(p.head) &&
      isSha(p.head.sha),
  );
  if (merged.length !== 1) return undefined;
  const [pull] = merged;
  return /** @type {{ number: number, html_url: string, head: { sha: string } }} */ (pull);
}

/**
 * The latest successful `pull_request` run of WORKFLOW on `head`, by creation time.
 * @param {unknown} list @param {string} head
 */
function latestRun(list, head) {
  if (!isObject(list) || !Array.isArray(list.workflow_runs)) return undefined;
  const runs = list.workflow_runs
    .filter(
      (r) =>
        isObject(r) &&
        isId(r.id) &&
        isUrl(r.html_url) &&
        r.event === 'pull_request' &&
        r.status === 'completed' &&
        r.conclusion === 'success' &&
        r.head_sha === head &&
        r.path === `.github/workflows/${WORKFLOW}` &&
        isTime(r.created_at),
    )
    .map((r) => /** @type {{ id: number, html_url: string, created_at: string }} */ (r));
  runs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  return runs[0];
}

/**
 * Never throws: any failure is a full run.
 * @param {{ repo: string, sha: string }} push @param {Deps} deps
 * @returns {Promise<Decision>}
 */
export async function decide({ repo, sha }, deps) {
  try {
    if (!REPO.test(repo)) return full(`the repository name ${JSON.stringify(repo)} is invalid`);
    if (!SHA.test(sha)) return full(`the commit ${JSON.stringify(sha)} is not a full sha`);

    const tree = await deps.tree(sha);
    if (!isSha(tree)) return full(`could not read the tree of ${sha}`);

    const pull = mergedPull(await deps.api(`repos/${repo}/commits/${sha}/pulls`), repo, sha);
    if (!pull) return full(`${sha} is not the merge of exactly one PR into ${BRANCH}`);

    const query = `event=pull_request&status=success&head_sha=${pull.head.sha}&per_page=100`;
    const runs = await deps.api(`repos/${repo}/actions/workflows/${WORKFLOW}/runs?${query}`);
    const run = latestRun(runs, pull.head.sha);
    if (!run) return full(`PR #${pull.number} has no successful CI run on its head`);

    const match = RECORD.exec(await deps.record(run.id));
    if (!match) return full(`CI run ${run.html_url} has no well-formed tested-tree record`);
    if (match[1] !== tree) {
      return full(
        `CI run ${run.html_url} for PR #${pull.number} tested tree ${match[1]}, ` +
          `but ${sha} has tree ${tree} (main moved before the merge)`,
      );
    }
    return {
      skip: true,
      reason:
        `Skipped \`pnpm check\`, \`./factory/next.test.sh\` and the e2e suite: tree ${tree} ` +
        `already passed in [CI run ${run.id}](${run.html_url}) for ` +
        `[PR #${pull.number}](${pull.html_url}).`,
    };
  } catch (error) {
    // One line, so the summary and the `::notice::` stay readable.
    const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ');
    return full(`a lookup failed (${message.trim().slice(0, 300)})`);
  }
}

/**
 * Runs a command without a shell; rejects on a non-zero exit or after `timeoutMs`, when
 * the child is killed.
 * @param {string} cmd @param {string[]} args @param {number} timeoutMs
 * @returns {Promise<string>}
 */
export function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/**
 * The real lookups: `gh api` (GET only), `gh run download` and `git rev-parse`.
 * @param {string} repo @param {number} timeoutMs @returns {Deps}
 */
export function realDeps(repo, timeoutMs) {
  return {
    api: async (path) => JSON.parse(await run('gh', ['api', '--method', 'GET', path], timeoutMs)),
    record: async (runId) => {
      const dir = mkdtempSync(join(tmpdir(), 'ci-same-tree-'));
      try {
        await run(
          'gh',
          [
            'run',
            'download',
            String(runId),
            '--repo',
            repo,
            '--name',
            RECORD_ARTIFACT,
            '--dir',
            dir,
          ],
          timeoutMs,
        );
        const file = join(dir, RECORD_FILE);
        // A tree id and a newline; anything bigger isn't a record.
        if (statSync(file).size > 65) return '';
        return readFileSync(file, 'utf8');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    tree: async (sha) => (await run('git', ['rev-parse', `${sha}^{tree}`], timeoutMs)).trim(),
  };
}

/**
 * @param {string[]} argv @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Decision>}
 */
export async function main(argv, env) {
  const [repo = '', sha = ''] = argv;
  const raw = env.CI_SAME_TREE_TIMEOUT_MS ?? '';
  const timeoutMs = TIMEOUT_MS.test(raw) ? Number(raw) : CALL_TIMEOUT_MS;
  const decision =
    argv.length === 2
      ? await decide({ repo, sha }, realDeps(repo, timeoutMs))
      : full('usage: ci-same-tree.mjs <owner/repo> <sha>');
  // The output first: a summary that fails to write then exits non-zero, which the
  // workflow treats as a full run, so the summary never claims a skip that didn't happen.
  appendFileSync(env.GITHUB_OUTPUT || '/dev/stdout', `skip=${decision.skip}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY || '/dev/stdout', `${decision.reason}\n`);
  return decision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const decision = await main(process.argv.slice(2), process.env);
  process.stdout.write(`::notice::${decision.reason}\n`);
}
