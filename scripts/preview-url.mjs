// Prints the Vercel preview URL of a factory branch (#166), for `/next-task`'s preview
// e2e step: `node scripts/preview-url.mjs t/<issue#>-<slug>`. Exits 1, printing only
// the reason (to stderr), for a branch whose preview URL can't be predicted.
import { previewBranchUrl } from './e2e-target.mjs';

try {
  if (process.argv.length !== 3) throw new Error('usage: node scripts/preview-url.mjs <branch>');
  console.log(previewBranchUrl(process.argv[2] ?? '').origin);
} catch (error) {
  console.error(`preview-url: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
