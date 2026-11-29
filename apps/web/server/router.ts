// The app's whole tRPC surface (bd-hmd.3): four read procedures, six
// write procedures, all thin calls into `@breakdown/core`. `AppRouter` is
// the one thing the client imports — as a type only (see src/trpc.ts) —
// which is what gives end-to-end inference with no code generation step.

import { boardRouter } from "./routers/board.js";
import { boardLiveRouter } from "./routers/board-live.js";
import { hangarRouter } from "./routers/hangar.js";
import { canvasRouter } from "./routers/canvas.js";
import { readRouter } from "./routers/read.js";
import { relayRouter } from "./routers/relay.js";
import { inboxRouter } from "./routers/inbox.js";
import { reviewRouter } from "./routers/review.js";
import { roadmapRouter } from "./routers/roadmap.js";
import { reviewSessionRouter } from "./routers/review-session.js";
import { writeRouter } from "./routers/write.js";
import { mergeRouters } from "./trpc.js";

export const appRouter = mergeRouters(readRouter, writeRouter, boardRouter, boardLiveRouter, roadmapRouter, reviewRouter, reviewSessionRouter, inboxRouter, hangarRouter, relayRouter, canvasRouter);

export type AppRouter = typeof appRouter;
