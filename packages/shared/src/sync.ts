/**
 * Wire protocol of the sync gateway (`/api/sync/:slug`, ADR-003). Every frame is
 * binary and starts with a lib0 varuint message type. Sync and awareness frames
 * follow y-protocols, framed the way y-websocket frames them.
 */
export const SyncMessage = {
  /** y-protocols sync: step 1 (state vector), step 2 (missing updates) or an update. */
  sync: 0,
  /** y-protocols awareness update (presence: cursor, selection, name, color). */
  awareness: 1,
  /** Asks the server to send every awareness state it knows. */
  queryAwareness: 3,
  /**
   * Liveness probe (ADR-003 point 7). The client sends the single byte `[4]`
   * every 10 s, and the gateway answers `[4]` on the same socket only.
   */
  heartbeat: 4,
} as const;

export type SyncMessageType = (typeof SyncMessage)[keyof typeof SyncMessage];

/** The heartbeat frame. Sent by the client, and echoed by the gateway to that socket only. */
export const HEARTBEAT_FRAME = Uint8Array.of(SyncMessage.heartbeat);

/**
 * Close codes of sync sockets. The gateway sends all but `deadSocket`; the client
 * sends `deadSocket`, and `invalidMessage` for a frame it can't read.
 * The client reconnects immediately on `rotate`, and with backoff on everything else. The close reason carries detail, e.g. the
 * `DocUpdateError` for `updateRejected`.
 */
export const SyncCloseCode = {
  /** Planned rotation before Vercel's 300 s limit. Not an error. */
  rotate: 4000,
  /** A frame that isn't a valid protocol message. */
  invalidMessage: 4400,
  /** A doc update the server refused (reason: `DocUpdateError`). */
  updateRejected: 4422,
  /** The connection sent more than its message budget. */
  rateLimited: 4429,
  /** The update couldn't be persisted, so it isn't acknowledged. Re-sync on reconnect. */
  persistFailed: 4500,
  /** The board's state couldn't be loaded. */
  loadFailed: 4503,
  /** The frame exceeded the 1 MB message limit (set by the WebSocket library). */
  tooLarge: 1009,
  /** The receiver fell too far behind on outgoing frames. */
  slowConsumer: 1013,
  /** Sent by the client: nothing arrived for 25 s, so it gave up on the socket (ADR-003 point 7). */
  deadSocket: 4408,
} as const;

export type SyncCloseCodeValue = (typeof SyncCloseCode)[keyof typeof SyncCloseCode];
