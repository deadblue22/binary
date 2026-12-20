// Bundles the renderer (page and loader worker) into dist/.
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, "dist");
mkdirSync(out, { recursive: true });
await build({
  entryPoints: { app: join(root, "src/renderer/app.js"), worker: join(root, "src/renderer/worker.js") },
  outdir: out,
  bundle: true,
  format: "esm",
  target: "chrome140",
  minify: true,
  sourcemap: "linked",
  logLevel: "warning",
});
for (const f of ["index.html", "style.css"]) copyFileSync(join(root, "src/renderer", f), join(out, f));
console.log("built", out);
