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
const lazyWebhookControllerPath = fileURLToPath(new URL("../ui/core/src/webhook-controller.browser.js", import.meta.url));
const lazyWebhookViewPath = fileURLToPath(new URL("../ui/core/src/webhook-view.browser.js", import.meta.url));

const lazySurfacesBrowserPlugin = {
  name: "pilotswarm-lazy-surfaces-browser",
  enforce: "pre",
  resolveId(source, importer) {
    if (source === "./lazy-surfaces.js" && importer && importer.replace(/\\/g, "/").includes("/ui/react/src/")) {
      return lazySurfacesBrowserPath;
    }
    if (source === "./webhook-controller.js" && importer && importer.replace(/\\/g, "/").endsWith("/ui/core/src/controller.js")) {
      return lazyWebhookControllerPath;
    }
    if (source === "./webhook-state.js" && importer && importer.replace(/\\/g, "/").endsWith("/ui/core/src/selectors.js")) {
      return lazyWebhookViewPath;
    }
    return null;
  },
};

export default defineConfig({
  plugins: [
    lazySurfacesBrowserPlugin,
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
