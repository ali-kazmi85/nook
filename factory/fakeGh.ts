import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A stand-in for `gh`, for factory tests (#163): `bin/gh` is a shim that sends its
// arguments to an HTTP server in the test process, which serves and changes in-memory
// repos. So pickers can claim issues and race each other with no network, and each call
// costs a curl rather than a Node start. Requests are handled one at a time, in arrival
// order, as GitHub orders changes.

export interface Issue {
  number: number;
  labels: string[];
  title?: string;
  body?: string;
  state?: 'open' | 'closed';
}
export interface Comment {
  id: number;
  created_at: string;
  body: string;
}
export interface Repo {
  issues: Issue[];
  /** Comments per issue. New ones get the next id, made at `at(id)`. */
  comments?: Record<number, Comment[]>;
  /** Text served instead of that issue's comments. */
  rawComments?: Record<number, string>;
  /** Serves that issue's comments in pages of this many, as `--paginate` prints them. */
  pages?: Record<number, number>;
  /** Hides that comment id from the first read of its issue's comments (a lagging replica). */
  hideOnce?: Record<number, number>;
  /** Label events per issue, for label times. */
  events?: Record<number, { event: string; label: { name: string }; created_at: string }[]>;
  /** The factory:proposals issue list (none when absent). */
  tracker?: { number: number; body: string }[];
  /**
   * Calls that fail: `<kind>` or `<kind>:<issue>`, kinds edit, comment, comments, events
   * and wip (listing the in-progress issues).
   */
  fail?: Record<string, boolean>;
  /** Text printed instead of a new comment's URL. */
  badUrl?: Record<number, string>;
  /** Labelling the key issue in progress also labels these (another picker claiming). */
  alsoLabel?: Record<number, number[]>;
  /** The open-issue list waits until this many callers have asked for it. */
  barrier?: number;
}
export interface State extends Repo {
  issues: Required<Issue>[];
  comments: Record<number, Comment[]>;
  nextId: number;
  /** Every call's arguments, in order. */
  calls: string[][];
}

const CLOCK = '2026-12-18T10:00:00Z';
/** An ISO time `seconds` after a fixed moment, as GitHub writes it. */
export const at = (seconds: number) =>
  new Date(Date.parse(CLOCK) + seconds * 1000).toISOString().replace('.000Z', 'Z');

const SHIM = `#!/bin/bash
out=$(printf '%s\\0' "$@" | curl -sS --data-binary @- "$FAKE_GH_URL") || exit 99
code=\${out%%$'\\n'*}
rest=\${out#*$'\\n'}
[[ "$rest" == "$out" ]] && rest=
if [[ "$code" == 0 ]]; then
  if [[ -n "$rest" ]]; then printf '%s\\n' "$rest"; fi
else
  echo "\${rest:-HTTP 502}" >&2
fi
exit "$code"
`;

interface Answer {
  code: number;
  out?: unknown;
}

/** The one item matching, or a thrown error naming what is missing. */
export function only<T>(item: T | undefined, what: string): T {
  if (item === undefined) throw new Error(`fake gh: no ${what}`);
  return item;
}

function handle(s: State, args: string[]): Answer | 'list-open' {
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const failing = (kind: string, n?: number) =>
    Boolean(s.fail?.[kind] || (n !== undefined && s.fail?.[`${kind}:${n}`]));
  const issue = (n: number) =>
    only(
      s.issues.find((i) => i.number === n),
      `issue #${n}`,
    );
  s.calls.push(args);
  if (args[0] === 'issue' && args[1] === 'list') {
    const label = opt('--label');
    if (label === 'factory:proposals') return { code: 0, out: s.tracker ?? [] };
    if (label === 'factory' && opt('--state') === 'open') return 'list-open';
    if (label === 'factory:in-progress' && failing('wip')) return { code: 1 };
    const issues = s.issues
      .filter((i) => i.state === opt('--state'))
      .filter((i) => label === 'factory' || i.labels.includes(label ?? ''))
      .map((i) => ({ ...i, labels: ['factory', ...i.labels].map((name) => ({ name })) }));
    return { code: 0, out: opt('--jq') ? issues.map((i) => i.number) : issues };
  }
  if (args[0] === 'issue' && args[1] === 'edit') {
    const n = Number(args[2]);
    if (failing('edit', n)) return { code: 1 };
    const add = opt('--add-label');
    const remove = opt('--remove-label');
    const others = add === 'factory:in-progress' ? (s.alsoLabel?.[n] ?? []) : [];
    for (const i of add ? [n, ...others] : []) {
      if (add && !issue(i).labels.includes(add)) issue(i).labels.push(add);
    }
    if (remove) issue(n).labels = issue(n).labels.filter((l) => l !== remove);
    return { code: 0 };
  }
  if (args[0] === 'issue' && args[1] === 'comment') {
    const n = Number(args[2]);
    if (failing('comment', n)) return { code: 1 };
    const id = s.nextId++;
    (s.comments[n] ??= []).push({
      id,
      created_at: at(id),
      body: only(opt('--body'), 'comment body'),
    });
    return {
      code: 0,
      out: s.badUrl?.[n] ?? `https://github.com/o/r/issues/${n}#issuecomment-${id}`,
    };
  }
  const api = args[0] === 'api' ? /\/issues\/(\d+)\/(comments|events)/.exec(args[1] ?? '') : null;
  if (api) {
    const n = Number(api[1]);
    const kind = api[2] ?? '';
    if (failing(kind, n)) return { code: 1 };
    if (kind === 'events') return { code: 0, out: s.events?.[n] ?? [] };
    const raw = s.rawComments?.[n];
    if (raw !== undefined) return { code: 0, out: raw };
    const hidden = s.hideOnce?.[n];
    // Spent: no comment has id -1.
    if (s.hideOnce && hidden !== undefined) s.hideOnce[n] = -1;
    const comments = (s.comments[n] ?? []).filter((c) => c.id !== hidden);
    const size = s.pages?.[n];
    if (size === undefined) return { code: 0, out: comments };
    const pages: string[] = [];
    for (let i = 0; i < comments.length; i += size) {
      pages.push(JSON.stringify(comments.slice(i, i + size)));
    }
    return { code: 0, out: pages.join('') || '[]' };
  }
  return { code: 2, out: `fake gh: unexpected call ${JSON.stringify(args)}` };
}

function openList(s: State): Answer {
  const issues = s.issues
    .filter((i) => i.state === 'open')
    .map((i) => ({ ...i, labels: ['factory', ...i.labels].map((name) => ({ name })) }));
  return { code: 0, out: issues };
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

/** Starts the fake. `repo` adds a repo, and `env` points `gh` at one. */
export async function startFakeGh() {
  const dir = mkdtempSync(join(tmpdir(), 'nook-fake-gh-'));
  writeFileSync(join(dir, 'gh'), SHIM, { mode: 0o755 });
  const repos = new Map<string, State>();
  const waiting = new Map<string, (() => void)[]>();
  const server = createServer((req, res) => {
    const serve = async (raw: string): Promise<Answer> => {
      const id = (req.url ?? '/').slice(1);
      const s = only(repos.get(id), `repo ${id}`);
      let answer = handle(s, raw.split('\0').slice(0, -1));
      if (answer === 'list-open') {
        const parties = s.barrier ?? 0;
        if (parties > 0) {
          const queue = waiting.get(id) ?? [];
          waiting.set(id, queue);
          await new Promise<void>((resolve) => {
            queue.push(resolve);
            if (queue.length >= parties) for (const go of queue) go();
          });
        }
        answer = openList(s);
      }
      return answer;
    };
    // Any error in the fake still answers, so the shim fails at once instead of hanging.
    void body(req)
      .then(serve)
      .catch((error: unknown): Answer => ({ code: 3, out: `fake gh: ${String(error)}` }))
      .then((answer) => {
        const out =
          answer.out === undefined
            ? ''
            : typeof answer.out === 'string'
              ? answer.out
              : JSON.stringify(answer.out);
        res.end(`${answer.code}\n${out}`);
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  let count = 0;
  return {
    /** The folder holding the `gh` shim, for PATH. */
    bin: dir,
    /** Adds a repo with these issues, plus `closed` as closed ones; returns its id. */
    repo(r: Repo, closed: number[]): string {
      const id = String(++count);
      repos.set(id, {
        ...r,
        issues: [
          ...r.issues.map((i) => ({
            title: `t${i.number}`,
            body: '',
            state: 'open' as const,
            ...i,
            labels: [...i.labels],
          })),
          ...closed.map((number) => ({
            number,
            title: `t${number}`,
            labels: [],
            body: '',
            state: 'closed' as const,
          })),
        ],
        comments: structuredClone(r.comments ?? {}),
        nextId: 1000,
        calls: [],
      });
      return id;
    },
    env: (id: string) => ({ FAKE_GH_URL: `http://127.0.0.1:${port}/${id}` }),
    state: (id: string) => only(repos.get(id), `repo ${id}`),
    close() {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
