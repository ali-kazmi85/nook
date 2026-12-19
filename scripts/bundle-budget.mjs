// The JS bundle budget (#27, PRD §5.1: initial load under 3 s). The web build's Vite
// plugin (`apps/web/vite.config.ts`) checks every production build against it, so CI
// (`pnpm check` builds the web app once, and the e2e step builds it again) and the
// Vercel build both fail when a route's JavaScript outgrows its budget.
import { gzipSync } from 'node:zlib';

/**
 * @typedef {{ fileName: string, code: string, isEntry: boolean, facadeModuleId: string | null, imports: string[] }} BudgetChunk
 * One JS chunk of the build: its static `imports` are other chunks' file names.
 * @typedef {{ name: string, route: string | null, maxGzipBytes: number }} Budget
 * `route` is the end of the module id of the route's lazy chunk (null: the entry alone).
 * @typedef {{ name: string, files: string[], gzipBytes: number, maxGzipBytes: number }} BudgetResult
 */

const KB = 1024;

/**
 * What each route may load before it renders, gzipped. Measured on #27 at 99.3 KB and
 * 261.0 KB; the headroom is about 15 % and 10 %, so a new dependency of any size shows up
 * as a deliberate change to these numbers.
 * @type {Budget[]}
 */
export const BUNDLE_BUDGETS = [
  { name: 'landing page', route: null, maxGzipBytes: 120 * KB },
  { name: 'board page', route: '/src/board/BoardPage.tsx', maxGzipBytes: 300 * KB },
];

/** @param {string} code */
export function gzipBytes(code) {
  return gzipSync(code, { level: 9 }).byteLength;
}

/**
 * The file names of `start` and every chunk it statically imports, transitively.
 * @param {Map<string, BudgetChunk>} byName
 * @param {BudgetChunk} start
 * @param {Set<string>} into
 */
function closure(byName, start, into) {
  const stack = [start];
  while (stack.length > 0) {
    const chunk = stack.pop();
    if (!chunk || into.has(chunk.fileName)) continue;
    into.add(chunk.fileName);
    for (const name of chunk.imports) {
      const next = byName.get(name);
      if (next) stack.push(next);
    }
  }
  return into;
}

/**
 * Each budget's gzipped JS: the entry and its static imports, plus, for a route, its
 * lazy chunk and that chunk's static imports, each file counted once. A route whose chunk
 * isn't in the build is an error, so renaming it can't quietly switch its budget off.
 * @param {BudgetChunk[]} chunks
 * @param {Budget[]} budgets
 * @returns {{ results: BudgetResult[], errors: string[] }}
 */
export function checkBudgets(chunks, budgets = BUNDLE_BUDGETS) {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const entries = chunks.filter((chunk) => chunk.isEntry);
  /** @type {BudgetResult[]} */
  const results = [];
  /** @type {string[]} */
  const errors = [];
  if (entries.length !== 1) {
    return { results, errors: [`expected one entry chunk, found ${entries.length}`] };
  }
  const [entry] = /** @type {[BudgetChunk]} */ (entries);
  for (const { name, route, maxGzipBytes } of budgets) {
    const files = closure(byName, entry, new Set());
    if (route !== null) {
      const chunk = chunks.find((c) => c.facadeModuleId?.endsWith(route));
      if (!chunk) {
        errors.push(`${name}: no chunk for ${route} in the build`);
        continue;
      }
      closure(byName, chunk, files);
    }
    const size = [...files].reduce((sum, file) => sum + gzipBytes(byName.get(file)?.code ?? ''), 0);
    results.push({ name, files: [...files].sort(), gzipBytes: size, maxGzipBytes });
    if (size > maxGzipBytes) {
      errors.push(
        `${name}: ${kb(size)} of JS gzipped is over its ${kb(maxGzipBytes)} budget ` +
          `(scripts/bundle-budget.mjs)`,
      );
    }
  }
  return { results, errors };
}

/** @param {number} bytes */
function kb(bytes) {
  return `${(bytes / KB).toFixed(1)} KB`;
}

/**
 * One line per budget, for the build log.
 * @param {BudgetResult[]} results
 */
export function formatBudgets(results) {
  return results
    .map(
      ({ name, gzipBytes: size, maxGzipBytes, files }) =>
        `bundle budget: ${name} ${kb(size)} of ${kb(maxGzipBytes)} gzipped (${files.length} files)`,
    )
    .join('\n');
}

/**
 * @typedef {{ type: 'chunk' | 'asset', fileName: string, code?: string, isEntry?: boolean, facadeModuleId?: string | null, imports?: string[] }} OutputFile
 * @typedef {{ error(message: string): never }} PluginContext
 */

/**
 * The Vite plugin: checks the finished bundle of every production build, logs each
 * budget, and fails the build when one is over.
 * @param {Budget[]} budgets
 * @param {(line: string) => void} log
 */
export function bundleBudgetPlugin(budgets = BUNDLE_BUDGETS, log = console.log) {
  return {
    name: 'nook-bundle-budget',
    /** @type {'build'} */
    apply: 'build',
    /**
     * @this {PluginContext}
     * @param {unknown} _options
     * @param {Record<string, OutputFile>} bundle
     */
    generateBundle(_options, bundle) {
      /** @type {BudgetChunk[]} */
      const chunks = Object.values(bundle)
        .filter((file) => file.type === 'chunk')
        .map((file) => ({
          fileName: file.fileName,
          code: file.code ?? '',
          isEntry: file.isEntry ?? false,
          facadeModuleId: file.facadeModuleId ?? null,
          imports: file.imports ?? [],
        }));
      const { results, errors } = checkBudgets(chunks, budgets);
      log(formatBudgets(results));
      if (errors.length > 0) this.error(`JS bundle budget exceeded:\n${errors.join('\n')}`);
    },
  };
}
