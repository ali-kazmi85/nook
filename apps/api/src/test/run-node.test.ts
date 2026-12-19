import { describe, expect, it } from 'vitest';
import { CHILD_EXIT_TIMEOUT_MS, CHILD_TEST_TIMEOUT_MS, runNode } from './run-node';

const SHORT_MS = 3_000;

describe(
  'runNode (child-process runner for CLI tests, #203)',
  { timeout: CHILD_TEST_TIMEOUT_MS },
  () => {
    it('leaves room for a slow child inside the Vitest timeout', () => {
      expect(CHILD_EXIT_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
      expect(CHILD_TEST_TIMEOUT_MS).toBeGreaterThan(CHILD_EXIT_TIMEOUT_MS);
    });

    it.each([
      [
        'exits 0',
        'console.log("out"); console.error("err")',
        { code: 0, signal: null, stdout: 'out\n', stderr: 'err\n' },
      ],
      ['exits 1 at once', 'process.exit(1)', { code: 1, signal: null }],
      [
        'exits 7 after a delay',
        'setTimeout(() => process.exit(7), 200)',
        { code: 7, signal: null },
      ],
      ['throws', 'throw new Error("boom")', { code: 1, signal: null }],
      [
        'is killed by its own signal',
        'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)',
        { code: null, signal: 'SIGTERM' },
      ],
      [
        'ends on SIGKILL from outside the runner',
        'process.kill(process.pid, "SIGKILL")',
        { code: null, signal: 'SIGKILL' },
      ],
    ])('resolves with the outcome when the child %s', async (_name, code, expected) => {
      const result = await runNode(['-e', code], {}, { timeoutMs: SHORT_MS });
      expect(result).toMatchObject(expected);
    });

    it('kills a child that never exits and rejects instead of reporting a failure exit', async () => {
      const started = Date.now();
      await expect(
        runNode(
          ['-e', 'console.log("still here"); setInterval(() => {}, 1000)'],
          {},
          { timeoutMs: 500 },
        ),
      ).rejects.toThrow(/did not exit within 500 ms[\s\S]*still here/);
      expect(Date.now() - started).toBeLessThan(SHORT_MS);
    });

    it('kills a child that ignores SIGTERM', async () => {
      await expect(
        runNode(
          ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
          {},
          { timeoutMs: 500 },
        ),
      ).rejects.toThrow(/did not exit within 500 ms/);
    });

    it('rejects when the child floods its output past the buffer', async () => {
      await expect(
        runNode(['-e', 'process.stdout.write("x".repeat(2_000_000))'], {}, { timeoutMs: SHORT_MS }),
      ).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    });

    it('reports exit 1 for a script that does not exist', async () => {
      const result = await runNode(['src/test/no-such-file.mjs'], {}, { timeoutMs: SHORT_MS });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Cannot find module');
    });

    it('passes only PATH and the given env, never the caller’s', async () => {
      process.env.RUN_NODE_TEST_LEAK = 'leaked';
      try {
        const result = await runNode(
          [
            '-e',
            'console.log(JSON.stringify(Object.keys(process.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort()))',
          ],
          { GIVEN: 'yes' },
          { timeoutMs: SHORT_MS },
        );
        expect(JSON.parse(result.stdout)).toEqual(['GIVEN', 'PATH']);
      } finally {
        delete process.env.RUN_NODE_TEST_LEAK;
      }
    });

    it('runs the child as a direct child of this process, with the tsx loader', async () => {
      const result = await runNode(
        ['--import', 'tsx', '-e', 'const n: number = process.ppid; console.log(n)'],
        {},
        { timeoutMs: SHORT_MS * 3 },
      );
      expect(result).toMatchObject({ code: 0 });
      expect(Number(result.stdout)).toBe(process.pid);
    });
  },
);
