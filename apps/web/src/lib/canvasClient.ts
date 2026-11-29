// Browser-side helpers for the brainstorm canvas (add-live-canvas). Pure, so
// they are tested in node; CanvasView.tsx wires them to Excalidraw.
//
// Importing this module sets `window.EXCALIDRAW_ASSET_PATH` — it must be
// imported before `@excalidraw/excalidraw` so the fonts resolve to the app's
// own origin (vite.config.ts serves them; design.md decision 9).

if (typeof window !== "undefined") {
  (window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";
}

/** Must equal `SPEC_LINK_PREFIX` in packages/core/src/canvas/elements.ts (a test pins it). */
export const SPEC_LINK_PREFIX = "https://breakdown.local/spec/";

export interface SceneElementLike {
  id: string;
  version: number;
  isDeleted?: boolean;
  customData?: Record<string, unknown> | null;
}

export interface SpecContent {
  key: string;
  title: string;
  markdown: string;
}

/** The markdown card an embeddable shows, from its `customData.breakdown.spec`. */
export function specOf(el: SceneElementLike): SpecContent | null {
  const bd = el.customData?.["breakdown"] as { key?: unknown; spec?: { title?: unknown; markdown?: unknown } } | undefined;
  if (!bd || typeof bd.key !== "string" || !bd.spec) return null;
  return { key: bd.key, title: typeof bd.spec.title === "string" ? bd.spec.title : "", markdown: typeof bd.spec.markdown === "string" ? bd.spec.markdown : "" };
}

/** The customData with the spec's field replaced, for a person's edit. */
export function withSpecField(customData: Record<string, unknown> | null | undefined, field: "title" | "markdown", value: string): Record<string, unknown> {
  const bd = (customData?.["breakdown"] ?? {}) as Record<string, unknown>;
  const spec = (bd["spec"] ?? {}) as Record<string, unknown>;
  return { ...(customData ?? {}), breakdown: { ...bd, spec: { ...spec, [field]: value } } };
}

/**
 * Ids of agent elements an incoming scene brings that are new or newer than
 * what the board shows: where to scroll so "Claude drew something" is seen.
 */
export function agentChanges(local: readonly SceneElementLike[], incoming: readonly SceneElementLike[]): string[] {
  const byId = new Map(local.map((e) => [e.id, e]));
  return incoming
    .filter((e) => !e.isDeleted && e.customData?.["breakdown"] !== undefined)
    .filter((e) => {
      const cur = byId.get(e.id);
      return !cur || e.version > cur.version;
    })
    .map((e) => e.id);
}
