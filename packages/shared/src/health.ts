import { z } from 'zod';

/** Response body of `GET /api/health`. */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  /**
   * The deployment's `VERCEL_ENV` (`production`, `preview`, `development`), or `local`
   * off Vercel. Not sensitive; the realtime e2e reads it to refuse production (#67).
   */
  environment: z.string().min(1),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
