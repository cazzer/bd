// The brainstorm canvas (add-live-canvas, design.md decision 6): a
// full-bleed Excalidraw editor on one board. The board is resolved and
// loaded by `canvasOpen`, kept live by the `canvasEvents` subscription (any
// process's write — an agent's ops from the MCP server included — arrives
// as a fresh scene), and the person's edits go back through `canvasSave`,
// debounced, where the server merges them per element by version.
//
// Incoming scenes are normalized with `restoreElements` (text re-measured,
// bindings repaired: the server builds element JSON without Excalidraw) and
// merged with Excalidraw's own `reconcileElements`. A scene that brings
// agent changes is applied as one undoable step and scrolled into view.
//
// Spec cards are embeddables whose link starts with SPEC_LINK_PREFIX; they
// render markdown here (double-click the body to edit it), never an iframe.

import "../lib/canvasClient.js";
import { CaptureUpdateAction, Excalidraw, hashElementsVersion, newElementWith, reconcileElements, restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawElement, ExcalidrawEmbeddableElement, NonDeleted, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { agentChanges, SPEC_LINK_PREFIX, specOf, withSpecField, type SceneElementLike } from "../lib/canvasClient.js";
import { trpc } from "../trpc.js";
import { EvidenceView } from "./EvidenceView.js";

const SAVE_DEBOUNCE_MS = 400;

type El = ExcalidrawElement;

function restore(elements: readonly unknown[], local: readonly El[] | null): El[] {
  return restoreElements(elements as El[], local as OrderedExcalidrawElement[] | null, { refreshDimensions: true, repairBindings: true }) as El[];
}

export function CanvasView({ canvasId: requestedId }: { canvasId: string | null }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState("loading…");
  const canvasId = useRef<string | null>(null);
  const lastSynced = useRef<number | null>(null);
  const lastVersion = useRef(-1);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const save = useCallback(() => {
    if (!api || !canvasId.current) return;
    const latest = api.getSceneElementsIncludingDeleted();
    lastSynced.current = hashElementsVersion(latest);
    setStatus("saving…");
    trpc.canvasSave
      .mutate({ canvasId: canvasId.current, elements: latest as unknown as Record<string, unknown>[] })
      .then((r) => setStatus(`saved · v${r.version}`))
      .catch((err: unknown) => setStatus(`save failed: ${err instanceof Error ? err.message : String(err)}`));
  }, [api]);

  // Dev only: lets a browser test read the scene the person sees.
  useEffect(() => {
    if (api && import.meta.env.DEV) (window as unknown as { __breakdownCanvas?: ExcalidrawImperativeAPI }).__breakdownCanvas = api;
  }, [api]);

  // Load, then follow the live stream.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    const applyIncoming = (version: number, incoming: unknown[], initial: boolean) => {
      if (version <= lastVersion.current) return;
      lastVersion.current = version;
      const local = api.getSceneElementsIncludingDeleted();
      const restored = restore(incoming, local);
      const touched = initial ? [] : agentChanges(local as unknown as SceneElementLike[], restored as unknown as SceneElementLike[]);
      const merged = initial ? restored : reconcileElements(local, restored as never, api.getAppState());
      api.updateScene({ elements: merged, captureUpdate: touched.length > 0 ? CaptureUpdateAction.IMMEDIATELY : CaptureUpdateAction.NEVER });
      // Nothing local is waiting to be saved: what is on screen is what the server has.
      if (!saveTimer.current) lastSynced.current = hashElementsVersion(api.getSceneElementsIncludingDeleted());
      if (initial && merged.length > 0) api.scrollToContent(undefined, { fitToContent: true });
      if (touched.length > 0) {
        const shown = api.getSceneElements().filter((e) => touched.includes(e.id));
        if (shown.length > 0) api.scrollToContent(shown, { fitToContent: true, animate: true, duration: 400 });
      }
      setStatus(`live · v${version}`);
    };

    void (async () => {
      try {
        const opened = await trpc.canvasOpen.query(requestedId ? { canvasId: requestedId } : {});
        if (cancelled) return;
        setTitle(opened.canvas.title);
        if (!opened.canvas.id) {
          setStatus("no board yet (read-only server)");
          return;
        }
        canvasId.current = opened.canvas.id;
        applyIncoming(opened.version, opened.elements, true);
        const sub = trpc.canvasEvents.subscribe(
          { canvasId: opened.canvas.id },
          {
            onData: (ev) => applyIncoming(ev.version, ev.elements, false),
            onError: (err) => setStatus(`live updates stopped: ${err.message}`),
          },
        );
        unsubscribe = () => sub.unsubscribe();
      } catch (err) {
        if (!cancelled) setStatus(`could not open the board: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [api, requestedId]);

  // Flush a pending save when leaving.
  useEffect(
    () => () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
        save();
      }
    },
    [save],
  );

  const onChange = useCallback(() => {
    if (!api || lastSynced.current === null) return;
    if (hashElementsVersion(api.getSceneElementsIncludingDeleted()) === lastSynced.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      save();
    }, SAVE_DEBOUNCE_MS);
  }, [api, save]);

  const renderEmbeddable = useCallback(
    (element: NonDeleted<ExcalidrawEmbeddableElement>, _appState: AppState) => {
      if (!element.link?.startsWith(SPEC_LINK_PREFIX)) return null;
      const spec = specOf(element as unknown as SceneElementLike);
      if (!spec) return null;
      const edit = (field: "title" | "markdown", value: string) => {
        if (!api) return;
        const current = api.getSceneElementsIncludingDeleted().find((e) => e.id === element.id);
        if (!current) return;
        const next = newElementWith(current, { customData: withSpecField(current.customData, field, value) });
        api.updateScene({ elements: api.getSceneElementsIncludingDeleted().map((e) => (e.id === element.id ? next : e)), captureUpdate: CaptureUpdateAction.IMMEDIATELY });
      };
      return <SpecCard title={spec.title} markdown={spec.markdown} onEdit={edit} />;
    },
    [api],
  );

  return (
    <main className="relative h-dvh w-screen" data-testid="canvas-view">
      <Excalidraw
        theme="dark"
        excalidrawAPI={setApi}
        onChange={onChange}
        validateEmbeddable={(link: string) => link.startsWith(SPEC_LINK_PREFIX) || undefined}
        renderEmbeddable={renderEmbeddable}
        initialData={{ appState: { currentItemRoughness: 0, currentItemFontFamily: 2 } }}
      />
      <div className="pointer-events-none absolute bottom-3 right-16 z-10 max-w-[50vw] truncate rounded bg-black/60 px-2 py-1 text-xs text-white/70" data-testid="canvas-status">
        {title ? `${title} · ` : ""}
        {status}
      </div>
    </main>
  );
}

function SpecCard({ title, markdown, onEdit }: { title: string; markdown: string; onEdit: (field: "title" | "markdown", value: string) => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-violet-400/40 bg-zinc-900 text-zinc-100 shadow-lg" data-testid="canvas-spec">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
        <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-300">Spec</span>
        <div
          className="flex-1 rounded-sm text-sm font-semibold outline-none focus:ring-1 focus:ring-sky-400/60"
          contentEditable
          suppressContentEditableWarning
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            const v = e.currentTarget.innerText.replace(/\n/g, " ").trim();
            if (v && v !== title) onEdit("title", v);
          }}
        >
          {title}
        </div>
      </div>
      <div className="flex-1 overflow-auto px-3 py-2 text-[13px]" onWheel={(e) => e.stopPropagation()}>
        {editing ? (
          <textarea
            className="h-full w-full resize-none bg-transparent font-mono text-xs outline-none"
            defaultValue={markdown}
            autoFocus
            onKeyDown={(e) => e.stopPropagation()}
            onBlur={(e) => {
              setEditing(false);
              if (e.currentTarget.value !== markdown) onEdit("markdown", e.currentTarget.value);
            }}
          />
        ) : (
          <div onDoubleClick={() => setEditing(true)}>
            <EvidenceView markdown={markdown} />
          </div>
        )}
      </div>
    </div>
  );
}
