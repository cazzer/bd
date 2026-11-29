// The canvas tools (add-live-canvas): brain_canvas_read and
// brain_canvas_apply. Brainstorm mode: the person talks with the recorder
// running, then asks their session to sketch tasks, draft a spec, or draw a
// diagram; the session reads brain_transcript and draws on the meeting's
// board, which the person also edits by hand in the web app. All op
// validation, the ownership rule, and storage live in @breakdown/core
// (canvas/*); these handlers only shape arguments and answers.

import {
  applyCanvasOpsToBoard,
  CANVAS_OP_KINDS,
  COLOR_NAMES,
  MAX_CANVAS_OPS,
  MAX_CARD_BODY_LENGTH,
  MAX_CARD_TITLE_LENGTH,
  MAX_MERMAID_LENGTH,
  MAX_SPEC_MARKDOWN_LENGTH,
  readCanvasSummary,
} from "@breakdown/core";
import { z } from "zod";
import { withAgentIngestRun } from "../attribution.js";
import { boundResponse } from "../budget.js";
import type { ToolContext, ToolDef } from "../types.js";

const uuid = z.string().uuid();
const key = z.string().min(1).max(64).describe("Stable item key you choose, e.g. \"auth-flow\". Re-using a key updates that item.");
const coord = z.number().min(-1_000_000).max(1_000_000);

const targetFields = {
  canvasId: uuid.optional().describe("A canvas node id. Default: the board of meetingId, else of the latest recorder meeting, else the scratch board."),
  meetingId: uuid.optional().describe("A recorder meeting (its id or node id) whose board to use."),
};

const opSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("card"),
      key,
      title: z.string().min(1).max(MAX_CARD_TITLE_LENGTH),
      body: z.string().max(MAX_CARD_BODY_LENGTH).optional(),
      color: z.enum(COLOR_NAMES as [string, ...string[]]).optional(),
      x: coord.optional(),
      y: coord.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("spec"),
      key,
      title: z.string().min(1).max(MAX_CARD_TITLE_LENGTH),
      markdown: z.string().min(1).max(MAX_SPEC_MARKDOWN_LENGTH),
      x: coord.optional(),
      y: coord.optional(),
      width: z.number().min(200).max(4000).optional(),
      height: z.number().min(150).max(4000).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("diagram"),
      key,
      title: z.string().min(1).max(MAX_CARD_TITLE_LENGTH),
      mermaid: z.string().min(1).max(MAX_MERMAID_LENGTH),
      x: coord.optional(),
      y: coord.optional(),
    })
    .strict(),
  z.object({ op: z.literal("connect"), key, from: z.string().min(1).max(64), to: z.string().min(1).max(64), label: z.string().max(MAX_CARD_TITLE_LENGTH).optional() }).strict(),
  z.object({ op: z.literal("remove"), key, force: z.boolean().optional() }).strict(),
]);

// --- brain_canvas_read ----------------------------------------------------------

const readSchema = z.object(targetFields);

export const canvasReadTool: ToolDef<typeof readSchema> = {
  name: "brain_canvas_read",
  description:
    "Read a brainstorm board (the freeform Excalidraw canvas in the breakdown web app) as a summary you can reason over, including the person's own edits. Defaults to the latest " +
    "recorder meeting's board. Returns canvas {id, title, meetingId, version, url}, `items` — what agents drew, by key: cards {text, edited}, specs {title, markdown, edited}, " +
    "diagrams {title, mermaid, labels, edited, personAdded}, connectors {from, to} — where `edited` names the fields the person changed (text, position, size, color, title, " +
    "markdown, path) and `deleted: true` marks an item the person deleted; and `person` — elements the person drew themselves: text notes, shapes with their label, arrows with " +
    "the item keys or element ids they connect. Read before brain_canvas_apply so you build on the person's edits instead of re-sending stale text. Never creates a board " +
    "(exists: false when there is none yet).",
  schema: readSchema,
  isWrite: false,
  async handler(ctx: ToolContext, args) {
    const read = await readCanvasSummary(ctx.db, args, ctx.canvasScope ?? {});
    // One bounded list (items first, then the person's elements), split back into the two fields.
    type Entry = { item: (typeof read.summary.items)[number] } | { person: (typeof read.summary.person)[number] };
    const entries: Entry[] = [...read.summary.items.map((item) => ({ item })), ...read.summary.person.map((person) => ({ person }))];
    return boundResponse(
      entries,
      (e) => ("item" in e ? `item:${e.item.key}` : `person:${e.person.id}`),
      (kept, meta) => ({
        exists: read.exists,
        canvas: { ...read.canvas, version: read.version },
        counts: read.summary.counts,
        items: kept.flatMap((e) => ("item" in e ? [e.item] : [])),
        person: kept.flatMap((e) => ("person" in e ? [e.person] : [])),
        ...(meta.truncated ? { truncated: true, droppedIds: meta.droppedIds, shrunkIds: meta.shrunkIds } : {}),
      }),
      ctx.responseCharBudget,
    );
  },
};

// --- brain_canvas_apply ---------------------------------------------------------

const applySchema = z.object({
  ...targetFields,
  ops: z.array(opSchema).min(1).max(MAX_CANVAS_OPS),
});

export const canvasApplyTool: ToolDef<typeof applySchema> = {
  name: "brain_canvas_apply",
  description:
    `Draw on a brainstorm board (default: the latest recorder meeting's board, created on first use) with a batch of up to ${MAX_CANVAS_OPS} keyed ops, applied in one transaction. ` +
    `Ops (\`op\` is one of ${CANVAS_OP_KINDS.join(", ")}):\n` +
    `- card {key, title, body?, color?: ${COLOR_NAMES.join("|")}, x?, y?}: a sticky-style ticket card (rectangle + text "title\\n\\nbody"), e.g. one per task.\n` +
    "- spec {key, title, markdown, x?, y?, width?, height?}: a markdown document card, for a drafted spec.\n" +
    "- diagram {key, title, mermaid, x?, y?}: mermaid (flowchart, sequence, class, state, er) converted to native, editable boxes and arrows inside a frame named title. Keep mermaid node ids stable across updates: they become element ids, so an update changes boxes in place.\n" +
    "- connect {key, from, to, label?}: an arrow between two items by key.\n" +
    "- remove {key, force?}: delete an item; refused (kept) if the person edited it, unless force.\n" +
    "Re-sending an op with an existing key updates that item. The person's edits always win: a field the person changed is never overwritten (the outcome is `kept` with " +
    "the fields), an item they deleted stays deleted, and what they drew themselves is never touched. Without x/y, new items are placed right of the existing content where " +
    "they overlap nothing. Returns each op's outcome (created, updated, unchanged, kept, removed, skipped with a reason) and the board url to give the person. An op that breaks " +
    "the contract, or mermaid that does not parse, refuses the whole batch and nothing is stored.",
  schema: applySchema,
  isWrite: true,
  async handler(ctx: ToolContext, args) {
    const { ops, ...target } = args;
    const { ingestRunId, result } = await withAgentIngestRun(ctx.db, ctx.actor(), (run) => applyCanvasOpsToBoard(ctx.db, run, target, ops, ctx.canvasScope ?? {}));
    return { ingestRunId, canvas: { ...result.canvas, version: result.version }, created: result.created, outcomes: result.outcomes };
  },
};

export const canvasTools: ToolDef[] = [canvasReadTool, canvasApplyTool];
