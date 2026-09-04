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
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
