import { canvasTools } from "./canvas.js";
import { readTools } from "./read.js";
import { writeTools } from "./write.js";
import type { ToolDef } from "../types.js";

export { readTools } from "./read.js";
export { writeTools } from "./write.js";
export { canvasTools } from "./canvas.js";

/** Every tool: the read and write tools, then the canvas pair. */
export const allTools: ToolDef[] = [...readTools, ...writeTools, ...canvasTools];
