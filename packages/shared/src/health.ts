import { z } from 'zod';

/** Response body of `GET /api/health`. */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
