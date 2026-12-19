export { healthResponseSchema, type HealthResponse } from './health';
export {
  coreColors,
  noteColors,
  participantColors,
  statusColors,
  shadows,
  radii,
  spacing,
  participantColor,
  DEFAULT_NOTE_COLOR,
  type CoreColor,
  type NoteColor,
  type ConnectionStatus,
} from './design';
export {
  normalizeBoardName,
  boardDisplayName,
  validateDisplayName,
  BOARD_NAME_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  type BoardNameError,
  type DisplayNameError,
  type NormalizeBoardNameResult,
  type ValidateDisplayNameResult,
} from './boardName';
export * from './doc';
export * from './boards';
export {
  SyncMessage,
  SyncCloseCode,
  HEARTBEAT_FRAME,
  type SyncMessageType,
  type SyncCloseCodeValue,
} from './sync';
export {
  presenceStateSchema,
  participantIdentitySchema,
  participantIdSchema,
  participantColorSchema,
  cursorSchema,
  drawingSchema,
  selectionSchema,
  editingSchema,
  parsePresenceState,
  MAX_PRESENCE_STATE_BYTES,
  type PresenceState,
  type ParticipantIdentity,
  type ParticipantColor,
  type Drawing,
} from './presence';
export {
  UploadQueue,
  UPLOAD_BURST_BYTES,
  UPLOAD_BYTES_PER_SECOND,
  type Upload,
} from './uploadQueue';
export {
  clientMetricsSchema,
  MAX_METRICS_BODY_BYTES,
  MAX_SYNC_SAMPLES,
  MAX_METRIC_MS,
  MAX_REPORTED_RECONNECTS,
  type ClientMetrics,
} from './metrics';
