import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { vitePlugin as remix } from "@remix-run/dev";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

declare module "@remix-run/node" {
  interface Future {
    v3_singleFetch: true;
  }
}

// Version info baked into the bundle at build time and shown in the app footer.
// The git SHA is the precise "which deploy is live" marker — on Railway it comes
// from RAILWAY_GIT_COMMIT_SHA; locally it falls back to the working tree's HEAD.
const pkg = JSON.parse(readFileSync("./package.json", "utf-8")) as { version?: string };
function resolveGitSha(): string {
  const railway = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (railway) return railway.slice(0, 7);
  try {
    return execSync("git rev-parse --short HEAD").toString().trim();
  } catch {
    return "unknown";
  }
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? "0.0.0"),
    __GIT_SHA__: JSON.stringify(resolveGitSha()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  server: {
    cors: {
      preflightContinue: true,
    },
    port: Number(process.env.PORT || 3000),
    hmr: {
      protocol: "wss",
      clientPort: 443,
    },
    fs: {
      allow: ["app", "node_modules"],
    },
  },
  plugins: [
    remix({
      ignoredRouteFiles: ["**/.*"],
      future: {
        v3_fetcherPersist: true,
        v3_relativeSplatPath: true,
        v3_throwAbortReason: true,
        v3_lazyRouteDiscovery: true,
        v3_singleFetch: true,
      },
    }),
    tsconfigPaths(),
  ],
  build: {
    assetsInlineLimit: 0,
  },
});
