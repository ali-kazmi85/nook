import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE_BUDGETS,
  bundleBudgetPlugin,
  checkBudgets,
  formatBudgets,
  gzipBytes,
} from './bundle-budget.mjs';

type Chunk = Parameters<typeof checkBudgets>[0][number];

/** A chunk of `bytes` of random base64, which gzips to about three quarters of that. */
function chunk(fileName: string, bytes: number, extra: Partial<Chunk> = {}): Chunk {
  const code = randomBytes(bytes).toString('base64').slice(0, bytes);
  return { fileName, code, isEntry: false, facadeModuleId: null, imports: [], ...extra };
}

const BOARD = '/repo/apps/web/src/board/BoardPage.tsx';
const budgets = [
  { name: 'landing page', route: null, maxGzipBytes: 50_000 },
  { name: 'board page', route: '/src/board/BoardPage.tsx', maxGzipBytes: 90_000 },
];

function app({ entry = 30_000, board = 40_000, shared = 5_000 } = {}): Chunk[] {
  return [
    chunk('index.js', entry, { isEntry: true, imports: ['react.js'] }),
    chunk('react.js', shared, { imports: ['index.js'] }),
    chunk('BoardPage.js', board, { facadeModuleId: BOARD, imports: ['react.js', 'konva.js'] }),
    chunk('konva.js', 2_000, { imports: ['BoardPage.js'] }),
    // Lazy chunks nobody loads before rendering are left out.
    chunk('exportBoard.js', 80_000, { facadeModuleId: '/repo/apps/web/src/export/exportBoard.ts' }),
  ];
}

describe('checkBudgets', () => {
  it('counts the entry and its static imports for the landing page, and adds the route’s chunk and its imports for the board, each file once', () => {
    const chunks = app();
    const size = (name: string) => gzipBytes(chunks.find((c) => c.fileName === name)?.code ?? '');

    const { results, errors } = checkBudgets(chunks, budgets);

    expect(errors).toEqual([]);
    expect(results).toEqual([
      {
        name: 'landing page',
        files: ['index.js', 'react.js'],
        gzipBytes: size('index.js') + size('react.js'),
        maxGzipBytes: 50_000,
      },
      {
        name: 'board page',
        files: ['BoardPage.js', 'index.js', 'konva.js', 'react.js'],
        gzipBytes: size('index.js') + size('react.js') + size('BoardPage.js') + size('konva.js'),
        maxGzipBytes: 90_000,
      },
    ]);
  });

  it('reports each route over its budget', () => {
    const { errors } = checkBudgets(app({ entry: 80_000 }), budgets);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^landing page: [\d.]+ KB of JS gzipped is over its 48\.8 KB budget/);
    expect(errors[1]).toMatch(/^board page: .* over its 87\.9 KB budget/);
  });

  it('reports only the route that is over', () => {
    const { errors } = checkBudgets(app({ board: 100_000 }), budgets);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^board page: /);
  });

  it('passes a route right at its budget, and fails it one byte over', () => {
    const chunks = app();
    const [, board] = checkBudgets(chunks, budgets).results;
    const exact = board?.gzipBytes ?? 0;
    const at = [budgets[0], { ...budgets[1], maxGzipBytes: exact }] as typeof budgets;
    const over = [budgets[0], { ...budgets[1], maxGzipBytes: exact - 1 }] as typeof budgets;
    expect(checkBudgets(chunks, at).errors).toEqual([]);
    expect(checkBudgets(chunks, over).errors).toHaveLength(1);
  });

  it('fails when a route’s chunk is missing from the build, so a rename can’t switch it off', () => {
    const chunks = app().filter((c) => c.fileName !== 'BoardPage.js');
    const { results, errors } = checkBudgets(chunks, budgets);
    expect(errors).toEqual(['board page: no chunk for /src/board/BoardPage.tsx in the build']);
    expect(results.map((r) => r.name)).toEqual(['landing page']);
  });

  it.each([0, 2])('fails a build with %i entry chunks', (count) => {
    const chunks = app().map((c) => ({ ...c, isEntry: c.fileName === 'index.js' && count > 0 }));
    if (count === 2) chunks.push(chunk('second.js', 10, { isEntry: true }));
    expect(checkBudgets(chunks, budgets).errors).toEqual([
      `expected one entry chunk, found ${count}`,
    ]);
  });

  it('budgets the landing page and the board page by default', () => {
    expect(BUNDLE_BUDGETS.map((b) => [b.name, b.route])).toEqual([
      ['landing page', null],
      ['board page', '/src/board/BoardPage.tsx'],
    ]);
  });
});

describe('bundleBudgetPlugin', () => {
  function run(chunks: Chunk[]) {
    const lines: string[] = [];
    const plugin = bundleBudgetPlugin(budgets, (line) => lines.push(line));
    const bundle = Object.fromEntries([
      ...chunks.map((c) => [c.fileName, { type: 'chunk' as const, ...c }]),
      ['index.css', { type: 'asset' as const, fileName: 'index.css' }],
    ]);
    const context = {
      error(message: string): never {
        throw new Error(message);
      },
    };
    const generate = () => plugin.generateBundle.call(context, {}, bundle);
    return { plugin, lines, generate };
  }

  it('only runs on builds, logs each budget, and lets a build within them through', () => {
    const { plugin, lines, generate } = run(app());
    expect(plugin.apply).toBe('build');
    generate();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^bundle budget: landing page [\d.]+ KB of 48\.8 KB gzipped \(2 files\)\n/,
    );
    expect(lines[0]).toMatch(
      /\nbundle budget: board page [\d.]+ KB of 87\.9 KB gzipped \(4 files\)$/,
    );
  });

  it('fails the build over budget, naming each route', () => {
    const { generate } = run(app({ entry: 80_000 }));
    expect(generate).toThrow(/^JS bundle budget exceeded:\nlanding page: .*\nboard page: /);
  });

  it('formats nothing for no results', () => {
    expect(formatBudgets([])).toBe('');
  });
});
