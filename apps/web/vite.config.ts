// Vite dev-proxies the tRPC path to the local server (bd-hmd.3) — the
// browser only ever talks to this dev server's own origin; it never opens
// a second one. `server.host` is left at its default (localhost), not
// `true`/`0.0.0.0`: the client dev server should be as loopback-only as
// the tRPC server it proxies to (the ticket's "not reachable from another
// host on the network" applies to the whole local tool, not just the API).
//
// Every proxy entry sets `xfwd`, so the API server sees the browser's
// address in X-Forwarded-For (tailnet-hosting decision 9): local dev
// forwards 127.0.0.1 and stays tokenless, while `pnpm dev --host` makes a
// phone's request carry a token instead of inheriting the proxy's loopback
// trust.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { cpSync, createReadStream, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Must match server/index.ts's own default — see that file. */
const DEFAULT_SERVER_PORT = 4310;

const serverPort = Number(process.env["WEB_SERVER_PORT"] ?? DEFAULT_SERVER_PORT);

/**
 * Excalidraw's fonts, served by this app (add-live-canvas, design.md
 * decision 9). The canvas sets `window.EXCALIDRAW_ASSET_PATH` to
 * `/excalidraw-assets/`, and a pnpm patch (patches/) points Excalidraw's
 * hard-coded esm.sh fallback at the same path, so a board never fetches
 * from a remote host. In dev the files stream from node_modules; a build
 * copies them next to the bundle.
 */
function excalidrawAssets(): Plugin {
  const fontsDir = join(dirname(createRequire(import.meta.url).resolve("@excalidraw/excalidraw")), "fonts");
  const prefix = "/excalidraw-assets/fonts/";
  return {
    name: "breakdown-excalidraw-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split("?")[0];
        if (!url?.startsWith(prefix)) return next();
        const file = normalize(join(fontsDir, decodeURIComponent(url.slice(prefix.length))));
        if (!file.startsWith(fontsDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "font/woff2");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        createReadStream(file).pipe(res);
      });
    },
    writeBundle(options) {
      if (options.dir) cpSync(fontsDir, join(options.dir, "excalidraw-assets", "fonts"), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), excalidrawAssets()],
  server: {
    // Pinned off Vite's 5173, which other projects' dev servers take first;
    // bin/review-request links to this port. strictPort fails loudly rather
    // than drifting. A second client passes `--port <n> --strictPort` to override.
    port: 5310,
    strictPort: true,
    proxy: {
      "/trpc": {
        target: `http://127.0.0.1:${serverPort}`,
        changeOrigin: true,
        xfwd: true,
      },
      // Review screenshots (board-visual-reviews, design.md decision 4), served by the same server.
      "/review-images": {
        target: `http://127.0.0.1:${serverPort}`,
        changeOrigin: true,
        xfwd: true,
      },
      // Review media uploads: the board uploads a decision's screenshots here (review-decision-images, design.md decision 1).
      "/review-uploads": {
        target: `http://127.0.0.1:${serverPort}`,
        changeOrigin: true,
        xfwd: true,
      },
      // The connect screen's token-for-cookie exchange (tailnet-hosting decision 5).
      "/auth/connect": {
        target: `http://127.0.0.1:${serverPort}`,
        changeOrigin: true,
        xfwd: true,
      },
    },
  },
});
