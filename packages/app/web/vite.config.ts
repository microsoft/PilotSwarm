import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import license from "rollup-plugin-license";
import { fileURLToPath } from "node:url";

// Third-party notices for everything the portal's browser bundle includes:
// each package's name, version, license and full license text, written next
// to the bundle (dist/THIRD-PARTY-NOTICES.txt), so it ships with the package.
// The template, the elected licenses and the components another package
// bundles inside its own dist live in third-party-notices.js, where a test
// reads them.
import { thirdPartyNotices } from "./third-party-notices.js";

const workspacePackageAlias = {
  "pilotswarm/ui-core": fileURLToPath(new URL("../ui/core/src/index.js", import.meta.url)),
  "pilotswarm/ui-react": fileURLToPath(new URL("../ui/react/src/index.js", import.meta.url)),
  "pilotswarm-sdk/api": fileURLToPath(new URL("../../sdk/api/index.js", import.meta.url)),
};

const lazySurfacesBrowserPath = fileURLToPath(new URL("../ui/react/src/lazy-surfaces.browser.js", import.meta.url));

const lazySurfacesBrowserPlugin = {
  name: "pilotswarm-lazy-surfaces-browser",
  enforce: "pre",
  resolveId(source, importer) {
    if (source === "./lazy-surfaces.js" && importer && importer.replace(/\\/g, "/").includes("/ui/react/src/")) {
      return lazySurfacesBrowserPath;
    }
    return null;
  },
};

// Canvas comments: the browser loads UI core's comment model on first use.
// The UI core entry exports only the comment basics here, and the model
// loader becomes the browser one (dynamic import), so the model and the
// comment layer stay out of the startup bundle.
const canvasCommentsBasicsPath = fileURLToPath(new URL("../ui/core/src/canvas-comments-basics.js", import.meta.url));
const canvasCommentsModelBrowserPath = fileURLToPath(new URL("../ui/core/src/canvas-comments-model.browser.js", import.meta.url));

const canvasCommentsBrowserPlugin = {
  name: "pilotswarm-canvas-comments-browser",
  enforce: "pre",
  resolveId(source, importer) {
    const from = importer ? importer.replace(/\\/g, "/") : "";
    if (!from.includes("/ui/core/src/")) return null;
    if (source === "./canvas-comments-model.js") return canvasCommentsModelBrowserPath;
    if (source === "./canvas-comments.js" && from.endsWith("/ui/core/src/index.js")) return canvasCommentsBasicsPath;
    return null;
  },
};

export default defineConfig({
  plugins: [
    lazySurfacesBrowserPlugin,
    canvasCommentsBrowserPlugin,
    react(),
    license({
      // The portal's package.json is one level up (packages/app).
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      thirdParty: {
        includePrivate: false,
        output: {
          file: fileURLToPath(new URL("./dist/THIRD-PARTY-NOTICES.txt", import.meta.url)),
          template: thirdPartyNotices,
        },
      },
    }),
  ],
  resolve: {
    alias: workspacePackageAlias,
  },
  server: {
    port: 5173,
    proxy: {
      // ws:true forwards the /api/v1/ws WebSocket upgrade to the portal
      // server; it is harmless for the plain HTTP /api/v1 routes. Without it,
      // live session events and the log tail are dead in `npm run dev`.
      "/api": {
        target: "http://localhost:3001",
        ws: true,
      },
      "/portal-ws": {
        target: "http://localhost:3001",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (
            normalized.includes("/node_modules/react/")
            || normalized.includes("/node_modules/react-dom/")
            || normalized.includes("/node_modules/scheduler/")
          ) {
            return "react";
          }
          return undefined;
        },
      },
    },
  },
});
