// Live canvas (add-live-canvas): see store.ts for the storage contract, ops.ts for the op contract and the ownership rule.
export {
  CANVAS_NODE_TYPE,
  CANVAS_SOURCE_SYSTEM,
  CANVAS_WEB_ORIGIN,
  SCRATCH_CANVAS_EXTERNAL_ID,
  MAX_SCENE_ELEMENTS,
  MAX_SCENE_BYTES,
  applyCanvasOpsToBoard,
  canvasUrl,
  openCanvas,
  readCanvas,
  readCanvasSummary,
  reconcileScene,
  saveCanvasScene,
  validateSceneElements,
  type ApplyCanvasResult,
  type CanvasInfo,
  type CanvasRead,
  type CanvasStoreOptions,
  type CanvasSummaryRead,
  type CanvasTarget,
  type SaveCanvasResult,
} from "./store.js";
export {
  CANVAS_KEY_PATTERN,
  CANVAS_OP_KINDS,
  CARD_WIDTH,
  MAX_CANVAS_OPS,
  MAX_CARD_BODY_LENGTH,
  MAX_CARD_TITLE_LENGTH,
  MAX_MERMAID_LENGTH,
  MAX_SPEC_MARKDOWN_LENGTH,
  agentId,
  applyCanvasOps,
  validateCanvasOps,
  type CanvasOp,
  type CanvasOpOutcome,
} from "./ops.js";
export { COLOR_NAMES, SPEC_LINK_PREFIX, breakdownOf, type BreakdownData, type CanvasElement, type ColorName } from "./elements.js";
export { convertMermaid, type DiagramSkeleton } from "./mermaid.js";
export { summarizeScene, summaryMarkdown, type CanvasItem, type CanvasSummary, type PersonElement } from "./summary.js";
