// Standalone client build (replaces the Hatch SDK's buildClient):
//   1. Tailwind CLI compiles src/theme.css -> dist/assets/styles.css and
//      the map control's CSS (src/assets/hatch-maps.css) is appended, in
//      the same order main.tsx imported them in the Muse build.
//   2. Bun.build bundles src/main.tsx -> dist/assets/main.js (production).
//   3. index.html is copied into dist/.

import { $ } from "bun";

// All paths below are relative to this folder, wherever the script is
// invoked from.
process.chdir(import.meta.dir);

await $`bun x @tailwindcss/cli -i ./src/theme.css -o ./dist/assets/styles.css`;
const mapsCss = await Bun.file("./src/assets/hatch-maps.css").text();
const styles = await Bun.file("./dist/assets/styles.css").text();
await Bun.write("./dist/assets/styles.css", `${styles}\n${mapsCss}`);

const result = await Bun.build({
  entrypoints: ["./src/main.tsx"],
  outdir: "./dist",
  naming: { entry: "assets/main.js" },
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await $`cp ./index.html ./dist/index.html`;
console.log("[build] client built to client/dist");
