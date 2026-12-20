import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The shape of .github/workflows/ci.yml that main's same-tree skip (#297) relies on. A
// text check, since GitHub Actions can't run locally: each step is the block starting
// at a `      - ` line under `steps:`.
const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const GATE = "if: steps.same-tree.outcome != 'success' || steps.same-tree.outputs.skip != 'true'";

function steps(): string[] {
  const body = workflow.slice(workflow.indexOf('    steps:\n') + '    steps:\n'.length);
  return body
    .split(/^(?= {6}- )/m)
    .map((block) =>
      block
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
        .trim(),
    )
    .filter((block) => block.startsWith('- '));
}

const find = (needle: string) => {
  const matches = steps().filter((s) => s.includes(needle));
  expect(matches, needle).toHaveLength(1);
  return matches[0] ?? '';
};

describe('ci.yml: the same-tree skip (#297)', () => {
  it('keeps one job, check-and-e2e, with no job-level condition', () => {
    expect(workflow).toMatch(/^jobs:\n {2}check-and-e2e:\n {4}runs-on: /m);
    const job = workflow.slice(workflow.indexOf('\njobs:\n'), workflow.indexOf('    steps:\n'));
    expect(job).not.toMatch(/^ {4}if:/m);
    expect(workflow.slice(workflow.indexOf('\njobs:\n')).match(/^ {2}[a-z0-9-]+:$/gm)).toEqual([
      '  check-and-e2e:',
    ]);
  });

  it('grants only the read permissions the lookup and checkout need', () => {
    expect(workflow).toMatch(
      /^permissions:\n {2}contents: read\n {2}actions: read\n {2}pull-requests: read\n\n/m,
    );
    expect(workflow).not.toMatch(/: write/);
  });

  it('decides right after checkout, only on pushes to main, and never fails the job', () => {
    const all = steps();
    expect(all[0]).toBe('- uses: actions/checkout@v4');
    const decide = all[1] ?? '';
    expect(decide).toContain('id: same-tree');
    expect(decide).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(decide).toContain('continue-on-error: true');
    expect(decide).toMatch(/timeout-minutes: \d+/);
    expect(decide).toContain('run: node scripts/ci-same-tree.mjs "$REPO" "$SHA"');
  });

  it('gates exactly the checks, and keeps setup and cache steps running', () => {
    for (const check of [
      '- run: pnpm check',
      '- run: ./factory/next.test.sh',
      'name: Install Playwright system dependencies',
      '- run: pnpm test:e2e',
    ]) {
      expect(find(check), check).toContain(GATE);
    }
    for (const setup of [
      'uses: pnpm/action-setup@v4',
      'uses: actions/setup-node@v4',
      'run: pnpm install --frozen-lockfile',
      'name: Read Playwright version',
      'name: Cache Playwright browsers',
      'name: Install Playwright browsers',
      'name: Upload Playwright report',
    ]) {
      expect(find(setup), setup).not.toContain('same-tree');
    }
    expect(steps().filter((s) => s.includes(GATE))).toHaveLength(4);
  });

  it('records the tested tree last, only on PR runs, without ever failing them', () => {
    const all = steps();
    const [record, upload] = all.slice(-2);
    expect(record).toContain(`run: git rev-parse 'HEAD^{tree}' > "$RUNNER_TEMP/tested-tree.txt"`);
    expect(upload).toContain('uses: actions/upload-artifact@v4');
    expect(upload).toContain('name: tested-tree');
    expect(upload).toContain('path: ${{ runner.temp }}/tested-tree.txt');
    for (const step of [record, upload]) {
      expect(step).toContain("if: github.event_name == 'pull_request'");
      expect(step).toContain('continue-on-error: true');
    }
    // Every check comes before the record, so it exists only once they all passed.
    const e2e = all.findIndex((s) => s.startsWith('- run: pnpm test:e2e'));
    expect(e2e).toBeGreaterThan(0);
    expect(e2e).toBeLessThan(all.length - 2);
  });
});
