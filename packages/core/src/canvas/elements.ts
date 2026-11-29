// Excalidraw element JSON, built without Excalidraw (add-live-canvas,
// design.md decision 2). `@excalidraw/excalidraw` does not import in Node,
// so core writes the element shape itself: the fields of Excalidraw 0.18's
// element types, roughness 0, Helvetica (fontFamily 2, a system font, so
// nothing is fetched to render it). Text sizes here are estimates; the
// browser re-measures with `restoreElements(..., { refreshDimensions })`
// when it receives a scene, which fixes width and wrapping without a
// version bump.
//
// Every element an op writes carries `customData.breakdown` — its key, its
// part, and `wrote`, the field values the agent last wrote. That is the
// whole ownership rule's state (ops.ts).

import { randomInt } from "node:crypto";
import { generateKeyBetween } from "fractional-indexing";

/** One Excalidraw element. Loose on purpose: the person's elements are stored as sent, and only the fields read here are typed. */
export interface CanvasElement {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  index?: string | null;
  frameId?: string | null;
  containerId?: string | null;
  boundElements?: { id: string; type: string }[] | null;
  customData?: Record<string, unknown> | null;
  [field: string]: unknown;
}

export type CardPart = "card" | "card-text" | "spec" | "frame" | "node" | "node-label" | "connector" | "connector-label";

export interface BreakdownData {
  key: string;
  part: CardPart;
  /** The value of each tracked field as the agent last wrote it. */
  wrote: Record<string, unknown>;
  /** spec: the markdown card's content (the embeddable renders it). */
  spec?: { title: string; markdown: string };
  /** frame: the mermaid source last applied. */
  mermaid?: string;
  /** connector: the keys it joins. */
  from?: string;
  to?: string;
}

export const FONT_FAMILY_HELVETICA = 2;
export const LINE_HEIGHT = 1.25;
/** Excalidraw's BOUND_TEXT_PADDING. */
export const BOUND_TEXT_PADDING = 5;
/** Average glyph width as a share of the font size; generous for Helvetica so estimated boxes are rarely short. */
const CHAR_WIDTH = 0.6;

export const SPEC_LINK_PREFIX = "https://breakdown.local/spec/";

export const COLORS = {
  blue: { stroke: "#1971c2", background: "#a5d8ff" },
  green: { stroke: "#2f9e44", background: "#b2f2bb" },
  yellow: { stroke: "#f08c00", background: "#ffec99" },
  red: { stroke: "#e03131", background: "#ffc9c9" },
  violet: { stroke: "#6741d9", background: "#d0bfff" },
  gray: { stroke: "#495057", background: "#e9ecef" },
} as const;
export type ColorName = keyof typeof COLORS;
export const COLOR_NAMES = Object.keys(COLORS) as ColorName[];

export function breakdownOf(el: CanvasElement): BreakdownData | undefined {
  const data = el.customData?.["breakdown"];
  if (typeof data !== "object" || data === null) return undefined;
  const bd = data as Partial<BreakdownData>;
  if (typeof bd.key !== "string" || typeof bd.part !== "string" || typeof bd.wrote !== "object" || bd.wrote === null) return undefined;
  return bd as BreakdownData;
}

export function withBreakdown(el: CanvasElement, data: BreakdownData): CanvasElement {
  return { ...el, customData: { ...(el.customData ?? {}), breakdown: data } };
}

/** A fresh `versionNonce`/`seed`: Excalidraw uses 31-bit non-negative integers. */
export function randomNonce(): number {
  return randomInt(1, 2 ** 31 - 1);
}

/** The element with a new version: what every agent change does, so Excalidraw's per-element merge prefers it. */
export function bump(el: CanvasElement, now: number): CanvasElement {
  return { ...el, version: (el.version ?? 0) + 1, versionNonce: randomNonce(), updated: now };
}

/** Width and height of `text` at `fontSize`, estimated (module header). */
export function measureText(text: string, fontSize: number): { width: number; height: number } {
  const lines = text.split("\n");
  const longest = Math.max(1, ...lines.map((l) => l.length));
  return { width: Math.ceil(longest * fontSize * CHAR_WIDTH), height: Math.ceil(lines.length * fontSize * LINE_HEIGHT) };
}

/** Greedy word wrap to `maxWidth`, by estimated width. Long words are broken. */
export function wrapText(text: string, maxWidth: number, fontSize: number): string {
  const maxChars = Math.max(4, Math.floor(maxWidth / (fontSize * CHAR_WIDTH)));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length <= maxChars) {
      out.push(line);
      continue;
    }
    let current = "";
    for (const word of line.split(/(\s+)/)) {
      if (word.length === 0) continue;
      if ((current + word).length <= maxChars) {
        current += word;
        continue;
      }
      if (current.trim().length > 0) out.push(current.trimEnd());
      current = word.trimStart();
      while (current.length > maxChars) {
        out.push(current.slice(0, maxChars));
        current = current.slice(maxChars);
      }
    }
    out.push(current.trimEnd());
  }
  return out.join("\n");
}

interface BaseOptions {
  strokeColor?: string;
  backgroundColor?: string;
  strokeWidth?: number;
  strokeStyle?: string;
  roundness?: { type: number } | null;
  frameId?: string | null;
  now: number;
}

function base(id: string, type: string, x: number, y: number, width: number, height: number, o: BaseOptions): CanvasElement {
  return {
    id,
    type,
    x,
    y,
    width,
    height,
    angle: 0,
    strokeColor: o.strokeColor ?? "#1e1e1e",
    backgroundColor: o.backgroundColor ?? "transparent",
    fillStyle: "solid",
    strokeWidth: o.strokeWidth ?? 2,
    strokeStyle: o.strokeStyle ?? "solid",
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: o.frameId ?? null,
    index: null,
    roundness: o.roundness === undefined ? null : o.roundness,
    seed: randomNonce(),
    version: 1,
    versionNonce: randomNonce(),
    isDeleted: false,
    boundElements: null,
    updated: o.now,
    link: null,
    locked: false,
  };
}

export function shapeElement(
  id: string,
  type: "rectangle" | "ellipse" | "diamond",
  box: { x: number; y: number; width: number; height: number },
  o: BaseOptions,
): CanvasElement {
  return base(id, type, box.x, box.y, box.width, box.height, o);
}

export interface TextOptions extends BaseOptions {
  fontSize?: number;
  textAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
  containerId?: string | null;
}

/** A text element; `text` is the displayed (wrapped) form, `originalText` the unwrapped one. */
export function textElement(id: string, originalText: string, at: { x: number; y: number }, o: TextOptions, wrapped?: string): CanvasElement {
  const fontSize = o.fontSize ?? 20;
  const text = wrapped ?? originalText;
  const size = measureText(text, fontSize);
  return {
    ...base(id, "text", at.x, at.y, size.width, size.height, { ...o, strokeColor: o.strokeColor ?? "#1e1e1e" }),
    text,
    originalText,
    fontSize,
    fontFamily: FONT_FAMILY_HELVETICA,
    textAlign: o.textAlign ?? "left",
    verticalAlign: o.verticalAlign ?? "top",
    containerId: o.containerId ?? null,
    autoResize: true,
    lineHeight: LINE_HEIGHT,
  };
}

/**
 * Positions and wraps a container's bound text the way Excalidraw lays it
 * out: wrapped to the container's inner width, placed by the text's
 * alignment inside the padding. Returns the fields to set.
 */
export function layoutBoundText(container: CanvasElement, originalText: string, fontSize: number, align: { textAlign: string; verticalAlign: string }) {
  const innerWidth = Math.max(10, container.width - BOUND_TEXT_PADDING * 2 - (container.type === "rectangle" ? 0 : container.width * 0.3));
  const text = wrapText(originalText, innerWidth, fontSize);
  const size = measureText(text, fontSize);
  const cx = container.x + container.width / 2;
  const cy = container.y + container.height / 2;
  const x = align.textAlign === "left" ? container.x + BOUND_TEXT_PADDING : cx - size.width / 2;
  const y = align.verticalAlign === "top" ? container.y + BOUND_TEXT_PADDING : cy - size.height / 2;
  return { text, originalText, width: size.width, height: size.height, x, y };
}

export interface LinearOptions extends BaseOptions {
  start?: string | null;
  end?: string | null;
  endArrowhead?: string | null;
  startArrowhead?: string | null;
}

export function linearElement(id: string, type: "arrow" | "line", at: { x: number; y: number }, points: [number, number][], o: LinearOptions): CanvasElement {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  return {
    ...base(id, type, at.x, at.y, width, height, { ...o, roundness: o.roundness === undefined ? (type === "arrow" ? { type: 2 } : null) : o.roundness }),
    points,
    lastCommittedPoint: null,
    startBinding: o.start ? { elementId: o.start, focus: 0, gap: 4 } : null,
    endBinding: o.end ? { elementId: o.end, focus: 0, gap: 4 } : null,
    startArrowhead: o.startArrowhead ?? null,
    endArrowhead: type === "arrow" ? (o.endArrowhead === undefined ? "arrow" : o.endArrowhead) : null,
    elbowed: false,
  };
}

export function frameElement(id: string, name: string, box: { x: number; y: number; width: number; height: number }, o: BaseOptions): CanvasElement {
  return { ...base(id, "frame", box.x, box.y, box.width, box.height, o), name };
}

export function embeddableElement(id: string, link: string, box: { x: number; y: number; width: number; height: number }, o: BaseOptions): CanvasElement {
  return { ...base(id, "embeddable", box.x, box.y, box.width, box.height, { ...o, strokeColor: "transparent", backgroundColor: "transparent" }), link };
}

/** Adds `{ id, type }` to an element's bound elements unless already there. */
export function addBound(el: CanvasElement, bound: { id: string; type: string }): CanvasElement {
  const current = el.boundElements ?? [];
  if (current.some((b) => b.id === bound.id)) return el;
  return { ...el, boundElements: [...current, bound] };
}

/** The largest fractional index in the scene, or null. Indices are base-62 strings whose ASCII order is their order. */
export function maxIndex(elements: readonly CanvasElement[]): string | null {
  let max: string | null = null;
  for (const el of elements) {
    if (typeof el.index === "string" && (max === null || el.index > max)) max = el.index;
  }
  return max;
}

/** Gives every element without an index one after the scene's current maximum, in array order. */
export function assignMissingIndices(elements: CanvasElement[]): CanvasElement[] {
  let last = maxIndex(elements);
  return elements.map((el) => {
    if (typeof el.index === "string") return el;
    last = generateKeyBetween(last, null);
    return { ...el, index: last };
  });
}
