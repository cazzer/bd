// Mermaid → element skeletons on the server (add-live-canvas, design.md
// decision 4). `@excalidraw/mermaid-to-excalidraw` renders through pele,
// which produces SVG as a string and then reads it back with `DOMParser`
// (and decodes entities through `document`). Node has neither, so jsdom
// supplies both — installed on `globalThis` only for the length of one
// conversion and restored afterwards, with conversions serialized so two
// never overlap their globals. jsdom has no canvas, so pele uses its own
// text-width estimate; the browser re-measures text on load anyway.
//
// Converting happens before the caller's transaction (it can take a few
// hundred ms the first time, while jsdom loads). A source pele cannot draw
// comes back as a single image element: that is refused, naming the op.

import { InvalidCanvasOpError } from "../errors.js";

/** One skeleton as pele's converter emits it; only what ops.ts reads. */
export interface DiagramSkeleton {
  id?: string;
  type: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  text?: string;
  fontSize?: number;
  points?: [number, number][];
  start?: { id?: string };
  end?: { id?: string };
  label?: { text?: string | null; fontSize?: number; strokeColor?: string; labelPosition?: number };
  strokeColor?: string | null;
  backgroundColor?: string | null;
  strokeStyle?: string | null;
  strokeWidth?: number | null;
  roundness?: { type: number } | null;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  // Line skeletons use start/end coordinates instead of points.
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
}

const SUPPORTED = new Set(["rectangle", "ellipse", "diamond", "arrow", "line", "text"]);

let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

/** Converts mermaid `source` to skeletons. Throws an InvalidCanvasOpError naming `opIndex`/`key` when pele cannot draw it. */
export function convertMermaid(source: string, opIndex: number, key: string): Promise<DiagramSkeleton[]> {
  return serialized(async () => {
    const { JSDOM, VirtualConsole } = await import("jsdom");
    const { window } = new JSDOM("", { virtualConsole: new VirtualConsole() });
    const g = globalThis as Record<string, unknown>;
    const saved = { DOMParser: g["DOMParser"], document: g["document"] };
    const savedError = console.error;
    let peleError: string | undefined;
    g["DOMParser"] = window.DOMParser;
    g["document"] = window.document;
    // The converter reports a failed render on console.error and falls back to an image; keep the message, not the noise.
    console.error = (...args: unknown[]) => {
      peleError ??= args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ");
    };
    try {
      const { parseMermaidToExcalidraw } = await import("@excalidraw/mermaid-to-excalidraw");
      const result = await parseMermaidToExcalidraw(source);
      const elements = result.elements as unknown as DiagramSkeleton[];
      if (elements.length === 0 || elements.some((e) => e.type === "image")) {
        const detail = peleError ? `: ${peleError.replace(/^Error processing Pele diagram:\s*/, "").slice(0, 300)}` : "";
        throw new InvalidCanvasOpError(opIndex, key, "mermaid", `could not be drawn (a syntax error or an unsupported diagram type; flowchart, sequence, class, state and er work)${detail}`);
      }
      return elements
        .filter((e) => SUPPORTED.has(e.type))
        .map((e) => {
          if (e.type === "line" && e.points === undefined && e.startX !== undefined) {
            return { ...e, x: e.startX, y: e.startY ?? 0, points: [[0, 0], [(e.endX ?? e.startX) - e.startX, (e.endY ?? 0) - (e.startY ?? 0)]] as [number, number][] };
          }
          return e;
        });
    } catch (err) {
      if (err instanceof InvalidCanvasOpError) throw err;
      throw new InvalidCanvasOpError(opIndex, key, "mermaid", `could not be drawn: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      console.error = savedError;
      if (saved.DOMParser === undefined) delete g["DOMParser"];
      else g["DOMParser"] = saved.DOMParser;
      if (saved.document === undefined) delete g["document"];
      else g["document"] = saved.document;
      window.close();
    }
  });
}
