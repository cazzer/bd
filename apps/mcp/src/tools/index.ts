import { hangarTools } from "./hangar.js";
import { canvasTools } from "./canvas.js";
import { readTools } from "./read.js";
import { writeTools } from "./write.js";
import type { ToolDef } from "../types.js";

export { hangarTools } from "./hangar.js";
export { readTools } from "./read.js";
export { writeTools } from "./write.js";
export { canvasTools } from "./canvas.js";

/** All twenty-two tools: the store's reads, its writes, hangar's, then the canvas pair. */
export const allTools: ToolDef[] = [...readTools, ...writeTools, ...hangarTools, ...canvasTools];
