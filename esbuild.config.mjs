import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import esbuild from "esbuild";
import process from "node:process";
import { builtinModules } from "node:module";

const banner = `/*
本文件由 src/ 下的 TypeScript 源码编译生成，请勿直接修改。
源码：https://github.com/DONGYAO404/obsidian-daily-note-template
*/
`;

const mode = process.argv[2] ?? "dev";
const prod = mode === "production";

/** 测试构建：把纯逻辑模块单独打包成 CommonJS，供 node 直接 require。 */
if (mode === "test") {
  await esbuild.build({
    entryPoints: ["test/logic.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "es2018",
    outfile: "test/.build/logic.cjs",
    logLevel: "info",
  });

  // 用假的 obsidian 模块替换真实依赖，这样可以在 node 里加载并驱动插件。
  await esbuild.build({
    entryPoints: ["test/entry.ts"],
    define: { __DNT_PRIMARY__: "true" },
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "es2018",
    outfile: "test/.build/plugin.cjs",
    alias: { obsidian: "./test/fake-obsidian.mjs" },
    logLevel: "info",
  });

  process.exit(0);
}

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
for (const role of ["primary", "companion"]) {
  const primary = role === "primary";
  const dir = `dist/${role}/${manifest.id}`;
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/manifest.json`, JSON.stringify({
    ...manifest,
    name: primary ? "日记模板 · 主版" : "日记模板 · 子版",
    description: primary ? "统一创建与补建日记，按日期打开归档。" : "只打开已有日记，不自动创建或填充。",
  }, null, 2) + "\n");
  for (const file of ["styles.css", "LICENSE"]) await copyFile(file, `${dir}/${file}`);
  const context = await esbuild.context({
  define: { __DNT_PRIMARY__: JSON.stringify(primary) },
  banner: { js: banner },
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: `${dir}/main.js`,
});

if (prod) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
  console.log("监听中", dir);
}
}
