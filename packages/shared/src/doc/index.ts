export * from './limits';
export * from './schema';
export {
  LOCAL_ORIGIN,
  OBJECTS_KEY,
  META_KEY,
  getObjectsMap,
  getObject,
  getObjectText,
  getObjectsSorted,
  compareObjects,
  type ObjectMap,
} from './read';
export { bringToFront, sendToBack } from './order';
export {
  createObject,
  updateObject,
  updateObjects,
  deleteObjects,
  duplicateObjects,
  BoardDocError,
  DUPLICATE_OFFSET,
  type BoardDocErrorReason,
  type ObjectUpdate,
} from './objects';
export {
  applyValidatedUpdate,
  type ApplyValidatedUpdateOptions,
  type DocUpdateError,
  type ValidateDocUpdateResult,
} from './validateUpdate';
export { diffText, editObjectText, type TextEdit } from './text';
export { setShapeKind, type ShapeKind } from './shapeKind';
