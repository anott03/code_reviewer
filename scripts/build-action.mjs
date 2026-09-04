import { build } from "esbuild";
import { mkdir, rm } from "node:fs/promises";

await rm("dist/action", { recursive: true, force: true });
await mkdir("dist/action", { recursive: true });
await build({
  entryPoints: ["apps/action/src/main.ts"],
  outfile: "dist/action/main.mjs",
  bundle: true,
  platform: "node",
  target: "node22.19",
  format: "esm",
  sourcemap: false,
  minify: true,
  legalComments: "none",
  define: {
    // Match Pi's own bundler: without this, Pi's internal-process guard treats
    // our single-file bundle as a directly-invoked coordinator entrypoint and
    // throws at import time.
    PI_BUNDLED_NODE: "true",
  },
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
