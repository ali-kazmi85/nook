import { z } from 'zod';

/** Longest `POST /api/metrics` body the API reads, in bytes. */
export const MAX_METRICS_BODY_BYTES = 1024;
/** Most time-to-sync samples one beacon carries; a client sends sooner once it has this many. */
export const MAX_SYNC_SAMPLES = 20;
/** Longest duration a beacon reports, in ms: anything slower is clamped to it. */
export const MAX_METRIC_MS = 600_000;
/** Most reconnects one beacon reports. */
export const MAX_REPORTED_RECONNECTS = 1000;

const durationMs = z.number().int().min(0).max(MAX_METRIC_MS);

/**
 * Body of `POST /api/metrics` (#27, PRD §10): what one tab saw of its board connection
 * since its last beacon. The API only logs it. Unknown keys are rejected.
 */
export const clientMetricsSchema = z.strictObject({
  /** From navigation start to the board first going Live, for a tab opened on the board. */
  loadMs: durationMs.optional(),
  /** From opening each socket to its sync step 2, one per connection that synced. */
  syncMs: z.array(durationMs).max(MAX_SYNC_SAMPLES),
  /** Connections that synced after the board's first. */
  reconnects: z.number().int().min(0).max(MAX_REPORTED_RECONNECTS),
});

export type ClientMetrics = z.infer<typeof clientMetricsSchema>;
