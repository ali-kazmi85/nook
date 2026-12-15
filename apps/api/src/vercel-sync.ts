import { createSyncServer } from './sync/http';

/** The Vercel function for `/api/sync/:slug` (ADR-003, ADR-009). */
export default createSyncServer(process.env);
