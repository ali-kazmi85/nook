import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const gate = new URL('./smoke-gate.sh', import.meta.url).pathname;
const MAIN = 'a'.repeat(40);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the gate with a fake `gh` that prints `head` (or fails), as the workflow would. */
function runGate(sha: string, gh: { head: string } | { fail: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-gate-'));
  dirs.push(dir);
  const fake =
    'head' in gh
      ? `#!/bin/sh\n[ "$2" = "repos/owner/nook/commits/main" ] && echo "${gh.head}"\n`
      : `#!/bin/sh\necho "${gh.fail}" >&2\nexit 1\n`;
  writeFileSync(join(dir, 'gh'), fake);
  chmodSync(join(dir, 'gh'), 0o755);
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', [gate, 'owner/nook', sha], {
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, output: readFileSync(output, 'utf8') };
}

describe('production smoke gate (status events)', () => {
  it("runs for main's head", () => {
    expect(runGate(MAIN, { head: MAIN })).toMatchObject({ status: 0, output: 'run=true\n' });
  });

  it('skips cleanly, with a notice, for any other commit', () => {
    const older = 'b'.repeat(40);
    const result = runGate(older, { head: MAIN });
    expect(result).toMatchObject({ status: 0, output: 'run=false\n' });
    expect(result.stdout).toContain(`::notice::Skipping the production smoke: ${older}`);
  });

  it("fails loudly, deciding nothing, when main's head can't be read", () => {
    const result = runGate(MAIN, { fail: 'HTTP 502' });
    expect(result.status).not.toBe(0);
    expect(result.output).toBe('');
    expect(result.stdout).toContain('::error::Could not read the head of main');
  });

  it('fails loudly on an empty answer too', () => {
    const result = runGate(MAIN, { head: '' });
    expect(result.status).not.toBe(0);
    expect(result.output).toBe('');
  });
});
