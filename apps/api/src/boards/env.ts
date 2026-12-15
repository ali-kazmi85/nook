import { createDb } from '../db/client';
import { nodeClientIp } from '../http/client-ip';
import {
  BOARD_CREATIONS_PER_IP,
  createRateLimiterFromEnv,
  REST_REQUESTS_PER_IP,
} from '../rate-limit';
import { createDbDirectory } from './directory';
import type { BoardsDeps } from './routes';

/**
 * The boards API wired to `DATABASE_URL` and (optionally) `REDIS_URL`, created on
 * first use so health checks never open database or Redis connections. Null
 * without a database. Limits use Redis when set, falling back to in-process
 * limits when Redis fails, so they never fail open (ADR-007).
 */
export function lazyBoardsFromEnv(
  env: NodeJS.ProcessEnv,
  { trustProxy }: { trustProxy: boolean },
): () => BoardsDeps | null {
  let deps: BoardsDeps | null | undefined;
  return () => {
    if (deps !== undefined) return deps;
    if (!env.DATABASE_URL) {
      console.log(JSON.stringify({ event: 'boards_disabled', reason: 'DATABASE_URL is not set' }));
      deps = null;
      return deps;
    }
    deps = {
      directory: createDbDirectory(createDb(env.DATABASE_URL).db),
      requestLimiter: createRateLimiterFromEnv(REST_REQUESTS_PER_IP, 'rest', env),
      creationLimiter: createRateLimiterFromEnv(BOARD_CREATIONS_PER_IP, 'board_create', env),
      clientIp: nodeClientIp(trustProxy),
    };
    return deps;
  };
}
