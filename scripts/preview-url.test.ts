import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./preview-url.mjs', import.meta.url));

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  return { status, stdout, stderr };
}

describe('node scripts/preview-url.mjs <branch> (#166)', () => {
  it('prints the preview URL of a factory branch, and nothing else', () => {
    expect(run('t/166-builder-preview-e2e')).toEqual({
      status: 0,
      stdout: 'https://nook-git-t-166-builder-preview-e2e-ali-kazmi-s-projects.vercel.app\n',
      stderr: '',
    });
  });

  it.each([
    [[], /usage/],
    [['t/1-a', 't/2-b'], /usage/],
    [[''], /factory branch name/],
    [['$(id)'], /factory branch name/],
    [['t/145-check-merged-state-before-compaction'], /with a hash/],
  ])('prints nothing on stdout and exits 1 for %j', (args, reason) => {
    const { status, stdout, stderr } = run(...args);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toMatch(reason);
  });
});
